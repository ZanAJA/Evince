"""Tests for the async job manager: threaded crack + stale-job eviction."""
import asyncio
import hashlib
import time

from app.jobs import JobManager


def test_threaded_crack_finds_hit_without_blocking():
    target = hashlib.md5(b"ab").hexdigest()
    mgr = JobManager()
    job = mgr.create(
        target_hash=target,
        algorithm="MD5",
        algorithm_code="0",
        config={"attack_mode": "mask", "mask": "?l?l"},
        actor_key="anon:test",
        user_id=None,
    )

    async def run():
        await mgr.start(job)
        # The crack runs in an executor thread; the loop stays free to await.
        await asyncio.wait_for(job.task, timeout=30)

    asyncio.run(run())
    assert job.status == "success"
    assert job.plaintext == "ab"
    assert job.finished_at > 0


def test_jobs_are_actor_scoped():
    mgr = JobManager()
    a = mgr.create("h", "MD5", "0", {}, actor_key="anon:a", user_id=None)
    b = mgr.create("h", "MD5", "0", {}, actor_key="user:1", user_id=1)
    assert a.actor_key != b.actor_key


def test_evict_stale_drops_old_finished_jobs():
    mgr = JobManager()
    job = mgr.create("h", "MD5", "0", {}, actor_key="anon:t", user_id=None)
    job.status = "exhausted"
    job.finished_at = time.time() - 10_000
    assert mgr.evict_stale(3600) == 1
    assert mgr.get(job.id) is None


def test_evict_stale_keeps_recent_and_running_jobs():
    mgr = JobManager()
    recent = mgr.create("h", "MD5", "0", {}, actor_key="anon:t", user_id=None)
    recent.status = "success"
    recent.finished_at = time.time()
    running = mgr.create("h", "MD5", "0", {}, actor_key="anon:t", user_id=None)
    running.status = "running"
    assert mgr.evict_stale(3600) == 0
    assert mgr.get(recent.id) is not None
    assert mgr.get(running.id) is not None
