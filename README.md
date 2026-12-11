# Evince

Evince is a local-first hash recovery and CTF cryptography workspace. The UI is
a static React app served by the tiny Node server in `scripts/serve.mjs`; the
optional backend is a FastAPI verifier/cracker engine under `backend/`.

## Start The Web UI

```powershell
npm start
```

Open the URL printed in the terminal, usually:

```text
http://127.0.0.1:8124/Evince.html
```

If port `8124` is busy, the server automatically tries the next free port.

## Run Checks

```powershell
npm run check
```

This verifies the app scripts and catches the blank-page failure where
`Evince.html` is missing its root element or app scripts.

## Optional Backend

```powershell
cd backend
python -m pip install -r requirements.txt
cd ..
npm run backend
```

On Windows, use `py -m pip install -r requirements.txt` if `python` is not on
your PATH.

The UI still runs without the backend, but the backend enables live API-backed
hash identification, real cracking jobs, saved sessions, and SSE progress.

## Custom Logos

Place custom tool logos in:

```text
assets/tool-logos/
```

Use the tool name as the filename, for example:

```text
assets/tool-logos/evince.svg
assets/tool-logos/hashcat.png
assets/tool-logos/cryptography.webp
```

Supported formats are `svg`, `png`, `webp`, `jpg`, `jpeg`, `ico`, and `avif`.
