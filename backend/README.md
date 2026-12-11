# Evince Backend

Real hash-identification + verification API powering the Evince hash-recovery UI.

## What it does

- **Identifies hashes** — MD5, SHA-1/256/384/512, NTLM, MD4, bcrypt, Argon2,
  JWT (HS256/384/512), MySQL 4.1+ and MySQL323, `$1$` / `$5$` / `$6$` crypt.
  Returns ranked candidates with Hashcat `-m` codes.
- **Cracks for real** — Uses `hashlib`, `bcrypt`, `argon2-cffi`, `passlib`,
  `pyjwt`, and `pycryptodome` to verify candidates from a wordlist. No
  shelling out, no mock. Dictionary, mask, brute-force, and hybrid attacks
  are all implemented. Rule files (`best64`, `dive`, `rockyou-30000`) are
  interpreted by a small built-in token engine.
- **Streams progress live** — Each job runs as an async task; the SSE
  endpoint pushes `progress`, `candidate`, `log`, `hit`, and `exhausted`
  events to the browser.
- **Sessions + auth** — SQLite-backed user accounts (signup/login + JWT) and
  saved session history.

## Run it

```bash
cd backend
./run.sh
```

The API serves on http://localhost:8000 with interactive docs at /docs.

## Endpoints

| Method | Path                          | What                                |
| ------ | ----------------------------- | ----------------------------------- |
| GET    | /api/health                   | Engine status pill data             |
| GET    | /api/engine                   | Detailed engine info                |
| POST   | /api/identify                 | Detect hash format(s)               |
| GET    | /api/wordlists                | Catalog                             |
| POST   | /api/wordlists                | Upload a custom wordlist            |
| POST   | /api/jobs                     | Start a cracking job                |
| GET    | /api/jobs                     | List in-memory jobs                 |
| GET    | /api/jobs/{id}                | Job status snapshot                 |
| POST   | /api/jobs/{id}/stop           | Cancel a running job                |
| GET    | /api/jobs/{id}/stream         | SSE progress stream                 |
| POST   | /api/sessions/save            | Persist a job snapshot to history   |
| GET    | /api/sessions                 | Recent session history              |
| GET    | /api/sessions/{id}/export     | Plain-text export                   |
| POST   | /api/auth/signup              | Create account                      |
| POST   | /api/auth/login               | Log in, get JWT                     |
| GET    | /api/auth/me                  | Echo current user from bearer token |

## Try it from curl

```bash
# Identify
curl -s http://localhost:8000/api/identify \
  -H 'content-type: application/json' \
  -d '{"hash":"5f4dcc3b5aa765d61d8327deb882cf99"}' | jq

# Start a job
curl -s http://localhost:8000/api/jobs \
  -H 'content-type: application/json' \
  -d '{
        "hash":"5f4dcc3b5aa765d61d8327deb882cf99",
        "config":{"attack_mode":"dictionary","wordlist":"common-credentials-1k.txt","rules":"best64"}
      }' | jq

# Subscribe to its SSE stream
curl -N http://localhost:8000/api/jobs/<job_id>/stream
```

The pre-filled hash in the UI (`5f4dcc3b5aa765d61d8327deb882cf99`) is MD5 of
`password` — the bundled `common-credentials-1k.txt` will hit on the first
line, end to end through the real verifier.

## Wiring the React UI

The `<Workspace />` component currently runs a mock pipeline inside the
browser. Replace the `start()` / `detect()` / `saveSession()` etc. functions
with `fetch`/`EventSource` calls against the endpoints above. The response
shapes were designed to slot in directly — e.g. `identify` returns the same
`{name, code, conf}` candidates the UI already ranks, and the SSE
`event: candidate` payload matches the UI's live-candidate stream.

## Layout

```
backend/
  app/
    main.py        FastAPI app + routes
    identify.py    Regex-based format detection (mirrors the UI)
    verifier.py    One verifier per algorithm
    cracker.py     Dictionary/mask/brute/hybrid candidate generators + crack loop
    rules.py       Hashcat-rule subset interpreter
    wordlists.py   Catalog + iterator + upload handler
    jobs.py        Async job manager with SSE fan-out
    auth.py        JWT-based signup/login
    db.py          aiosqlite store for users + saved sessions
    schemas.py     Pydantic request/response models
    config.py      Paths, secrets, caps
  data/
    wordlists/     Bundled stand-ins for the lists the UI advertises
    rules/         best64 / dive / rockyou-30000 subsets
  requirements.txt
  run.sh
```
