"""Pydantic models for request/response shapes."""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from pydantic import BaseModel, EmailStr, Field


# ---- identify ----

class IdentifyRequest(BaseModel):
    hash: str = Field(
        ...,
        min_length=1,
        max_length=20000,
        description="Hash text to inspect",
    )


class IdentifyCandidate(BaseModel):
    name: str
    code: str
    conf: int


class IdentifyResponse(BaseModel):
    candidates: List[IdentifyCandidate]
    primary: Optional[IdentifyCandidate]
    validation: Dict[str, Any]


# ---- jobs ----

class CharsetFlags(BaseModel):
    l: bool = True
    u: bool = False
    d: bool = True
    s: bool = False


class JobConfig(BaseModel):
    attack_mode: str = "dictionary"  # dictionary | mask | bruteforce | hybrid
    engine: str = "auto"
    wordlist: Optional[str] = None
    rules: Optional[str] = "best64"
    mask: Optional[str] = Field(default="?l?l?l?l?d?d", max_length=256)
    chars: Optional[CharsetFlags] = None
    hybrid_enabled: bool = True
    gpu: bool = True
    safe_mode: bool = False
    kernel_tune: str = "balanced"
    thread_count: int = Field(default=4096, ge=1, le=65536)
    memory_cap: int = Field(default=4096, ge=128, le=262144)
    custom_args: str = Field(default="", max_length=512)


class StartJobRequest(BaseModel):
    hash: str = Field(..., min_length=1, max_length=20000)
    algorithm_override: Optional[str] = Field(default=None, max_length=120)
    config: JobConfig


class StartJobResponse(BaseModel):
    job_id: str
    algorithm: str
    algorithm_code: str
    keyspace: int
    command_preview: str


class JobStatusResponse(BaseModel):
    id: str
    status: str
    tried: int
    total: int
    speed: float
    elapsed: float
    plaintext: Optional[str]
    algorithm: str
    config: Dict[str, Any]
    log_tail: List[Dict[str, str]]
    last_candidates: List[str]


# ---- wordlists ----

class WordlistEntry(BaseModel):
    name: str
    entries: str
    ram: str
    fit: str


# ---- sessions ----

class SaveSessionRequest(BaseModel):
    job_id: str
    name: Optional[str] = Field(default=None, max_length=120)
    status: Optional[str] = None
    note: Optional[str] = Field(default=None, max_length=240)


class SessionRow(BaseModel):
    id: str
    name: Optional[str]
    status: Optional[str]
    meta: Optional[str]
    saved_at: Optional[str]


# ---- auth ----

class SignupRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=6, max_length=256)


class LoginRequest(BaseModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=256)


class TokenResponse(BaseModel):
    token: str
    email: str


# ---- AI proxy ----

class AiChatMessage(BaseModel):
    role: str = Field(pattern="^(user|assistant)$")
    content: str = Field(min_length=1, max_length=20000)


class AiChatRequest(BaseModel):
    provider: str = Field(pattern="^(openai|google|anthropic)$")
    api_key: str = Field(min_length=1, max_length=400)
    model: str = Field(min_length=1, max_length=120)
    messages: List[AiChatMessage] = Field(min_length=1, max_length=60)


class AiChatResponse(BaseModel):
    reply: str
