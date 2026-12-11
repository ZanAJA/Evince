"""Async job manager with SSE fan-out for the Evince backend.

The actual cracking is CPU-bound (hashlib / bcrypt / argon2) and runs in a
worker thread via the event loop's executor, so a long-running job no longer
blocks health checks, SSE heartbeats, or other requests. The worker throttles
progress events on its own side and bridges them back to the loop through an
``asyncio.Queue``; cancellation is cooperative via a ``threading.Event``.
"""
from __future__ import annotations

import asyncio
import secrets
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from .config import MAX_CANDIDATES_PER_JOB, PROGRESS_EVERY
from .cracker import attack_keyspace, crack


_TERMINAL_STATUSES = {"success", "exhausted", "stopped", "error"}


def _new_id() -> str:
    return f"crack_{secrets.token_hex(5)}"


@dataclass
class Job:
    id: str
    target_hash: str
    algorithm: str
    algorithm_code: str
    config: Dict[str, Any]
    actor_key: str = "anon:shared"
    user_id: Optional[int] = None
    status: str = "pending"
    tried: int = 0
    total: int = 0
    speed: float = 0.0
    elapsed: float = 0.0
    started_at: float = 0.0
    finished_at: float = 0.0
    plaintext: Optional[str] = None
    last_candidates: List[str] = field(default_factory=list)
    error: Optional[str] = None
    log: List[Dict[str, str]] = field(default_factory=list)
    subscribers: List[asyncio.Queue] = field(default_factory=list)
    task: Optional[asyncio.Task] = None
    stop_event: Optional[threading.Event] = None

    def snapshot(self) -> dict:
        return {
            "id": self.id,
            "target_hash": self.target_hash,
            "algorithm": self.algorithm,
            "algorithm_code": self.algorithm_code,
            "config": self.config,
            "status": self.status,
            "tried": self.tried,
            "total": self.total,
            "speed": self.speed,
            "elapsed": self.elapsed,
            "plaintext": self.plaintext,
            "error": self.error,
            "log_tail": self.log[-25:],
            "last_candidates": self.last_candidates[-10:],
        }


class JobManager:
    def __init__(self) -> None:
        self._jobs: Dict[str, Job] = {}

    def get(self, job_id: str) -> Optional[Job]:
        return self._jobs.get(job_id)

    def list(self) -> List[Job]:
        return list(self._jobs.values())

    def create(
        self,
        target_hash: str,
        algorithm: str,
        algorithm_code: str,
        config: Dict[str, Any],
        actor_key: str,
        user_id: Optional[int],
    ) -> Job:
        while True:
            jid = _new_id()
            if jid not in self._jobs:
                break
        job = Job(
            id=jid,
            target_hash=target_hash.strip(),
            algorithm=algorithm,
            algorithm_code=algorithm_code,
            config=config,
            actor_key=actor_key,
            user_id=user_id,
        )
        self._jobs[jid] = job
        return job

    async def start(self, job: Job) -> None:
        job.status = "running"
        job.started_at = time.time()
        job.total = attack_keyspace(job.config)
        job.stop_event = threading.Event()
        job.task = asyncio.create_task(self._run(job))
        self._emit(job, {"event": "log", "kind": "run", "text": f"[INFO] Initializing recovery for {job.algorithm}."})
        self._emit(job, {"event": "log", "kind": "run", "text": f"[INFO] Python verifier engine engaged. Keyspace ≈ {job.total:,}"})

    async def stop(self, job: Job) -> None:
        if job.status != "running":
            return
        job.status = "stopped"
        self._emit(job, {"event": "log", "kind": "warn", "text": "[WARN] Session stopped by operator."})
        if job.stop_event:
            job.stop_event.set()
        # _run observes the cancellation, finalizes state, emits the terminal
        # status, and closes subscribers in its `finally` block.
        if job.task and not job.task.done():
            try:
                await job.task
            except asyncio.CancelledError:
                pass

    def subscribe(self, job: Job) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=1000)
        job.subscribers.append(q)
        q.put_nowait({"event": "snapshot", **job.snapshot()})
        return q

    def unsubscribe(self, job: Job, q: asyncio.Queue) -> None:
        try:
            job.subscribers.remove(q)
        except ValueError:
            pass

    def evict_stale(self, retention_seconds: float) -> int:
        """Drop finished jobs older than the retention window.

        Jobs that still have a live SSE subscriber are kept so an in-flight
        stream never has its job yanked out from under it.
        """
        now = time.time()
        drop = [
            jid
            for jid, j in self._jobs.items()
            if j.status in _TERMINAL_STATUSES
            and j.finished_at
            and (now - j.finished_at) > retention_seconds
            and not j.subscribers
        ]
        for jid in drop:
            self._jobs.pop(jid, None)
        return len(drop)

    # ----- internals -----

    def _emit(self, job: Job, payload: dict) -> None:
        if payload.get("event") == "log":
            job.log.append({"kind": payload.get("kind", "info"), "text": payload.get("text", "")})
        if payload.get("event") == "candidate":
            job.last_candidates.append(payload["candidate"])
            job.last_candidates = job.last_candidates[-50:]
        for q in list(job.subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                pass

    def _close_subscribers(self, job: Job) -> None:
        for q in list(job.subscribers):
            try:
                q.put_nowait({"event": "close"})
            except asyncio.QueueFull:
                pass

    async def _run(self, job: Job) -> None:
        loop = asyncio.get_running_loop()
        bridge: asyncio.Queue = asyncio.Queue()
        stop_event = job.stop_event or threading.Event()

        def worker() -> None:
            """Runs in a thread; iterates the (blocking) crack generator."""
            last_tick = time.time()
            try:
                for ev in crack(job.target_hash, job.algorithm, job.config):
                    if stop_event.is_set():
                        loop.call_soon_threadsafe(bridge.put_nowait, {"kind": "cancelled"})
                        return
                    etype = ev["event"]
                    if etype == "progress":
                        tried = ev["tried"]
                        now = time.time()
                        # Throttle on the worker side so we don't flood the loop
                        # with one cross-thread hop per candidate.
                        if tried % PROGRESS_EVERY == 0 or (now - last_tick) > 0.25:
                            last_tick = now
                            loop.call_soon_threadsafe(
                                bridge.put_nowait,
                                {"kind": "progress", "tried": tried, "candidate": ev["candidate"]},
                            )
                        if tried >= MAX_CANDIDATES_PER_JOB:
                            loop.call_soon_threadsafe(bridge.put_nowait, {"kind": "cap", "tried": tried})
                            return
                    elif etype == "hit":
                        loop.call_soon_threadsafe(
                            bridge.put_nowait,
                            {"kind": "hit", "plaintext": ev["plaintext"], "tried": ev["tried"]},
                        )
                        return
                    elif etype == "exhausted":
                        loop.call_soon_threadsafe(
                            bridge.put_nowait,
                            {"kind": "exhausted", "tried": ev["tried"], "reason": ev.get("reason")},
                        )
                        return
                loop.call_soon_threadsafe(bridge.put_nowait, {"kind": "exhausted", "tried": job.tried, "reason": None})
            except Exception as exc:  # noqa: BLE001 — surfaced to the operator
                loop.call_soon_threadsafe(bridge.put_nowait, {"kind": "error", "error": repr(exc)})

        worker_future = loop.run_in_executor(None, worker)
        try:
            while True:
                msg = await bridge.get()
                kind = msg["kind"]
                if kind == "progress":
                    job.tried = msg["tried"]
                    now = time.time()
                    job.elapsed = now - job.started_at
                    if job.elapsed > 0:
                        job.speed = job.tried / job.elapsed
                    self._emit(job, {
                        "event": "progress",
                        "tried": job.tried,
                        "total": job.total,
                        "speed": job.speed,
                        "elapsed": job.elapsed,
                    })
                    self._emit(job, {"event": "candidate", "candidate": msg["candidate"], "tried": job.tried})
                elif kind == "cap":
                    job.tried = msg["tried"]
                    job.elapsed = time.time() - job.started_at
                    job.status = "exhausted"
                    self._emit(job, {"event": "log", "kind": "warn", "text": f"[WARN] Hit candidate cap ({MAX_CANDIDATES_PER_JOB:,})."})
                    self._emit(job, {"event": "exhausted", "tried": job.tried})
                    break
                elif kind == "hit":
                    job.plaintext = msg["plaintext"]
                    job.tried = msg["tried"]
                    job.elapsed = time.time() - job.started_at
                    job.status = "success"
                    self._emit(job, {"event": "log", "kind": "ok", "text": f"[+] HIT. Recovered plaintext: \"{msg['plaintext']}\""})
                    self._emit(job, {"event": "log", "kind": "ok", "text": f"Cracked in {job.elapsed:.2f}s · {msg['tried']:,} candidates tried"})
                    self._emit(job, {"event": "hit", "plaintext": msg["plaintext"], "tried": msg["tried"], "elapsed": job.elapsed})
                    break
                elif kind == "exhausted":
                    job.tried = msg["tried"]
                    job.elapsed = time.time() - job.started_at
                    job.status = "exhausted"
                    reason = msg.get("reason")
                    if reason:
                        self._emit(job, {"event": "log", "kind": "err", "text": f"[ERROR] {reason}"})
                    self._emit(job, {"event": "log", "kind": "err", "text": f"Keyspace exhausted. No match in {msg['tried']:,} candidates."})
                    self._emit(job, {"event": "exhausted", "tried": msg["tried"]})
                    break
                elif kind == "cancelled":
                    # stop() already flipped status to "stopped" and logged it.
                    break
                elif kind == "error":
                    job.status = "error"
                    job.error = msg["error"]
                    self._emit(job, {"event": "log", "kind": "err", "text": f"[ERROR] {msg['error']}"})
                    self._emit(job, {"event": "error", "error": msg["error"]})
                    break
        finally:
            # Make sure the worker thread is fully drained before we finalize.
            try:
                await worker_future
            except Exception:
                pass
            if job.status == "running":
                job.status = "exhausted"
            job.finished_at = time.time()
            self._emit(job, {"event": "status", "status": job.status})
            self._close_subscribers(job)


manager = JobManager()
