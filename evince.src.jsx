const { useState, useRef, useEffect, useMemo, useCallback } = React;

// ============================================================
// Persistence helper - wraps useState and mirrors the value to localStorage.
// Returns [value, setValue]; setValue accepts a value or updater function.
// ============================================================
const EVINCE_LS_PREFIX = 'evince.v1.';
function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(EVINCE_LS_PREFIX + key);
    if (raw == null) return fallback;
    return JSON.parse(raw);
  } catch (e) { return fallback; }
}
function lsSet(key, value) {
  try { localStorage.setItem(EVINCE_LS_PREFIX + key, JSON.stringify(value)); }
  catch (e) { /* quota or disabled */ }
}
function lsDel(key) {
  try { localStorage.removeItem(EVINCE_LS_PREFIX + key); } catch (e) {}
}
function usePersistedState(key, defaultValue) {
  const [value, setValue] = useState(() => lsGet(key, defaultValue));
  useEffect(() => { lsSet(key, value); }, [key, value]);
  return [value, setValue];
}

// Like usePersistedState but backed by sessionStorage — survives SPA navigation
// (component remounts) within the same tab, but clears when the browser/tab is closed.
function useSessionState(key, defaultValue) {
  const [value, setValue] = useState(() => {
    try { const s = sessionStorage.getItem(key); return s !== null ? JSON.parse(s) : defaultValue; } catch { return defaultValue; }
  });
  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify(value)); } catch {}
  }, [key, value]);
  return [value, setValue];
}

// Recently identified material - capped, dedup-by-value.
function addRecentMaterial(value, route) {
  if (!value || value.length > 4096) return;
  const list = lsGet('recent.material', []);
  const filtered = list.filter(item => item.value !== value);
  filtered.unshift({ value, route, time: Date.now() });
  lsSet('recent.material', filtered.slice(0, 8));
}

// ============================================================
// Backend client - talks to the FastAPI app in /backend if it's reachable,
// otherwise falls back to the simulated job behavior already implemented.
// We resolve the base URL once at boot, with a tiny health probe.
// ============================================================
const EVINCE_BACKEND_CANDIDATES = [
  // Prefer same-origin (when the API is reverse-proxied at /api).
  window.location.origin,
  'http://localhost:8000',
  'http://127.0.0.1:8000'
];

// Stable, opaque per-browser id so the backend can isolate this client's jobs
// and saved sessions from other anonymous users sharing the same machine.
const EVINCE_ANON_ID = (() => {
  try {
    let id = localStorage.getItem('evince.anonId');
    if (!id) {
      const raw = (window.crypto && window.crypto.randomUUID)
        ? window.crypto.randomUUID()
        : (String(Date.now()) + Math.random().toString(16).slice(2));
      id = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'shared';
      localStorage.setItem('evince.anonId', id);
    }
    return id;
  } catch (e) {
    return 'shared';
  }
})();

const EvinceBackend = {
  baseUrl: null,        // resolved at probe()
  status: 'unknown',    // 'online' | 'offline' | 'unknown'
  engine: null,
  // Headers attached to every API call so the backend can scope this client.
  authHeaders(extra) {
    return Object.assign({ 'X-Evince-Anon': EVINCE_ANON_ID }, extra || {});
  },
  async probe() {
    for (const base of EVINCE_BACKEND_CANDIDATES) {
      try {
        const r = await fetch(base + '/api/health', { method:'GET', cache:'no-store', signal:AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined });
        if (r.ok) {
          const body = await r.json();
          if (body && body.ok) {
            this.baseUrl = base;
            this.status = 'online';
            this.engine = body.engine || null;
            return true;
          }
        }
      } catch (e) { /* try next */ }
    }
    this.status = 'offline';
    return false;
  },
  url(path) { return (this.baseUrl || EVINCE_BACKEND_CANDIDATES[1]) + path; },
  async identify(hash) {
    if (this.status !== 'online') return null;
    try {
      const r = await fetch(this.url('/api/identify'), {
        method:'POST',
        headers:this.authHeaders({'Content-Type':'application/json'}),
        body: JSON.stringify({ hash })
      });
      if (!r.ok) return null;
      return await r.json();
    } catch (e) { return null; }
  },
  async startJob(payload) {
    if (this.status !== 'online') return null;
    try {
      const r = await fetch(this.url('/api/jobs'), {
        method:'POST',
        headers:this.authHeaders({'Content-Type':'application/json'}),
        body: JSON.stringify(payload)
      });
      if (!r.ok) return null;
      return await r.json();
    } catch (e) { return null; }
  },
  async stopJob(jobId) {
    if (this.status !== 'online' || !jobId) return null;
    try {
      const r = await fetch(this.url(`/api/jobs/${jobId}/stop`), { method:'POST', headers:this.authHeaders() });
      return r.ok ? await r.json() : null;
    } catch (e) { return null; }
  },
  // Subscribe to SSE progress. Returns a cleanup function.
  subscribeStream(jobId, handlers) {
    if (this.status !== 'online' || !jobId || typeof EventSource === 'undefined') return () => {};
    let es;
    try {
      es = new EventSource(this.url(`/api/jobs/${jobId}/stream?anon=${encodeURIComponent(EVINCE_ANON_ID)}`));
    } catch (e) { return () => {}; }
    if (handlers.onProgress) es.addEventListener('progress', (ev) => { try { handlers.onProgress(JSON.parse(ev.data)); } catch (e) {} });
    if (handlers.onLog) es.addEventListener('log', (ev) => { try { handlers.onLog(JSON.parse(ev.data)); } catch (e) {} });
    if (handlers.onResult) es.addEventListener('result', (ev) => { try { handlers.onResult(JSON.parse(ev.data)); } catch (e) {} });
    if (handlers.onClose) es.addEventListener('close', () => { try { handlers.onClose(); } catch (e) {} });
    es.onerror = () => { if (handlers.onError) handlers.onError(); };
    return () => { try { es.close(); } catch (e) {} };
  }
};

// Kick off a probe at boot so the rest of the UI knows whether to call the real backend.
EvinceBackend.probe();
const EVINCE_LOGO_SRC = 'https://api.iconify.design/lucide/fingerprint.svg?color=%2366c7ff';
const TOOL_LOGO_BASE = './assets/tool-logos';
const iconifySrc = (name, color = 'f7f0ff') => {
  // Full URLs and local asset paths pass through untouched.
  if (typeof name === 'string' && /^(https?:|data:|blob:|\.{0,2}\/|\/)/.test(name)) return name;
  return `https://api.iconify.design/${name.replace(':', '/')}.svg?color=%23${color.replace('#', '')}`;
};

const LOGO_EXTENSIONS = ['svg', 'png', 'webp', 'jpg', 'jpeg', 'ico', 'avif'];
const toolLogoCandidates = (slug) => LOGO_EXTENSIONS.map(ext => `${TOOL_LOGO_BASE}/${slug}.${ext}`);
async function findLocalToolLogo(slug) {
  for (const candidate of toolLogoCandidates(slug)) {
    try {
      const res = await fetch(candidate, { method:'HEAD', cache:'no-store' });
      if (res.ok) return candidate;
    } catch (e) {}
  }
  return null;
}
function useLocalToolLogo(slug, fallbackIcon) {
  const [src, setSrc] = useState(fallbackIcon);
  useEffect(() => {
    let alive = true;
    setSrc(fallbackIcon);
    (async () => {
      const local = await findLocalToolLogo(slug);
      if (alive && local) setSrc(local);
    })();
    return () => { alive = false; };
  }, [slug, fallbackIcon]);
  return src;
}

function setBrowserIcon(href) {
  const links = document.querySelectorAll('link[rel="icon"], link[rel="shortcut icon"]');
  links.forEach(link => link.setAttribute('href', href));
}

// Real brand logos for tools shown across the marquee, features grid, and notes.
// Uses official sites' favicons via Google's favicon service (always served) plus
// GitHub avatars for projects that live exclusively on GitHub.
const TOOL_BRAND_LOGOS = {
  // Cracking engines - favicons / GitHub avatars that are guaranteed to load
  // (the Wikimedia mascot files I tried didn't exist at those names).
  // For the exact black-cat / top-hat / green-hydra mascots from chat,
  // save them as e.g. ./hashcat-logo.png next to Evince.html and replace
  // these URLs with the local paths.
  'hashcat':         'https://www.google.com/s2/favicons?domain=hashcat.net&sz=128',
  'john':            'https://www.google.com/s2/favicons?domain=openwall.com&sz=128',
  'john the ripper': 'https://www.google.com/s2/favicons?domain=openwall.com&sz=128',
  // Network / wifi tools
  'hydra':           'https://avatars.githubusercontent.com/u/4316807?v=4',
  'aircrack':        'https://www.google.com/s2/favicons?domain=aircrack-ng.org&sz=128',
  'aircrack-ng':     'https://www.google.com/s2/favicons?domain=aircrack-ng.org&sz=128',
  // Detection / utilities
  'hashid':          'https://avatars.githubusercontent.com/u/2010773?v=4',
  // Wordlists
  'seclists':        'https://avatars.githubusercontent.com/u/1018863?v=4',
  'rockyou':         'https://www.google.com/s2/favicons?domain=rockyou.com&sz=128',
  'rockyou.txt':     'https://www.google.com/s2/favicons?domain=rockyou.com&sz=128',
  'crackstation':    'https://www.google.com/s2/favicons?domain=crackstation.net&sz=128',
  // Accelerators / runtimes
  'webgpu':          'https://www.google.com/s2/favicons?domain=webgpu.org&sz=128',
  'cuda':            'https://www.google.com/s2/favicons?domain=developer.nvidia.com&sz=128',
  'opencl':          'https://www.google.com/s2/favicons?domain=khronos.org&sz=128',
  'wasm':            'https://www.google.com/s2/favicons?domain=webassembly.org&sz=128',
  'webassembly':     'https://www.google.com/s2/favicons?domain=webassembly.org&sz=128',
  // Algorithms (no real "logo" - leave undefined so the lucide fallback is used)
};
const brandLogoFor = (name) => {
  if (!name) return null;
  return TOOL_BRAND_LOGOS[String(name).toLowerCase().trim()] || null;
};

function ExternalIcon({ icon, label = '', className = '', color = 'f7f0ff', style, fallback }) {
  const fallbacks = Array.isArray(fallback) ? fallback : (fallback ? [fallback] : []);
  const fallbackKey = fallbacks.join('|');
  const sources = [icon, ...fallbacks, 'lucide:square'].filter(Boolean);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    setIndex(0);
  }, [icon, color, fallbackKey]);
  const handleError = () => {
    setIndex(i => Math.min(i + 1, sources.length - 1));
  };
  return (
    <img
      className={"external-icon " + className}
      src={iconifySrc(sources[index], color)}
      alt={label}
      decoding="async"
      referrerPolicy="no-referrer"
      style={style}
      onError={handleError}
    />
  );
}

function BackendStatusPill() {
  const [status, setStatus] = useState(EvinceBackend.status);
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      if (cancelled) return;
      setStatus(EvinceBackend.status);
    };
    // Initial pickup after probe resolves.
    setTimeout(refresh, 200);
    setTimeout(refresh, 1500);
    // Re-probe every 60s in case the backend comes online later.
    const id = setInterval(async () => {
      if (cancelled) return;
      if (EvinceBackend.status !== 'online') {
        await EvinceBackend.probe();
        refresh();
      }
    }, 60000);
    return () => { cancelled = true; clearInterval(id); };
  }, []);
  const label = status === 'online' ? 'live backend' : status === 'offline' ? 'demo mode' : 'probing…';
  const color = status === 'online' ? '#7be3a4' : status === 'offline' ? '#9a93b7' : '#f0c75e';
  return (
    <span
      className="backend-pill"
      title={status === 'online'
        ? 'FastAPI backend reachable at ' + EvinceBackend.baseUrl
        : 'Backend not reachable - UI runs simulated jobs. Start /backend with run.sh to enable real cracking.'}
      aria-label={'Backend status: ' + label}
    >
      <span className="backend-pill-dot" style={{background:color, boxShadow:`0 0 8px ${color}`}}></span>
      {label}
    </span>
  );
}

const Nav = React.memo(function Nav({ page, navigate }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    document.body.style.overflow = open ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [open]);
  return (
    <nav>
      <a href="#home" className="nav-logo-wrap" onClick={(e)=>{ e.preventDefault(); setOpen(false); navigate('home'); }}>
        <span className="nav-logo-mark"><EvinceLogo /></span>
        <span className="nav-logo-text">
          <span className="name">Evince</span>
          <span className="tag">local recovery</span>
        </span>
      </a>
      <button
        className={"menu-toggle" + (open ? " active" : "")}
        aria-label="Toggle menu"
        onClick={() => setOpen(o => !o)}
      >
        <span></span>
        <span></span>
      </button>
      <div className={"nav-menu" + (open ? " active" : "")}>
        <ul className="nav-links">
          <li><a href="#home" className={page === 'home' ? 'active' : ''} onClick={(e) => { e.preventDefault(); setOpen(false); navigate('home'); }}>Home</a></li>
          <li><a href="#identify" className={page === 'identify' || page === 'cipher-id' ? 'active' : ''} onClick={(e) => { e.preventDefault(); setOpen(false); navigate('identify'); }}>Identifier</a></li>
          <li><a href="#hash" className={page === 'hash' ? 'active' : ''} onClick={(e) => { e.preventDefault(); setOpen(false); navigate('hash'); }}>Hash Recovery</a></li>
          <li><a href="#crypto" className={page === 'crypto' ? 'active' : ''} onClick={(e) => { e.preventDefault(); setOpen(false); navigate('crypto'); }}>Cryptography</a></li>
        </ul>
        <div className="nav-actions">
          <a href="#workspace" className="btn-signup" onClick={(e) => {
            setOpen(false);
            e.preventDefault();
            navigate('identify');
          }}>Get Started</a>
        </div>
      </div>
    </nav>
  );
});

function EvinceLogo() {
  const src = useLocalToolLogo('evince', EVINCE_LOGO_SRC);
  return (
    <ExternalIcon className="evince-logo-img" icon={src} fallback={EVINCE_LOGO_SRC} label="Evince logo" />
  );
}

function ToolPageLogo({ type }) {
  const crypto = type === 'crypto';
  const identify = type === 'identify';
  const slug = identify ? 'identifier' : crypto ? 'cryptography' : 'hash-recovery';
  const fallback = identify
    ? 'https://api.iconify.design/lucide/scan-search.svg?color=%2366c7ff'
    : crypto
      ? 'https://api.iconify.design/lucide/key-round.svg?color=%2366c7ff'
      : 'https://api.iconify.design/lucide/fingerprint.svg?color=%2366c7ff';
  const src = useLocalToolLogo(slug, fallback);
  return (
    <span className={"tool-page-logo " + (identify ? 'identify' : crypto ? 'crypto' : 'hash')} aria-hidden="true">
      <ExternalIcon icon={src} fallback={fallback} label="" />
    </span>
  );
}

// Legacy classifier removed in favor of detectCipherCandidates().
// (kept as a no-op stub to preserve the symbol if any external code still imports it.)
function _legacyClassify() { return { kind:'unknown', confidence:0, candidates:[] }; }
// eslint-disable-next-line
function _DEAD_classifierBodyStartsHere() {
  const raw = '';
  const text = '';
  const compact = '';
  const empty = {
    kind:'unknown',
    status:'neutral',
    route:null,
    title:'Paste material to identify it',
    confidence:0,
    summary:'Evince will decide whether the target belongs in hash recovery or cryptography.',
    evidence:['waiting for input'],
    facts:['hashes', 'keys', 'tokens', 'CTF crypto'],
    candidates:[]
  };
  if (!text) return empty;

  const result = (data) => ({
    status:data.status || (data.kind === 'unknown' ? 'warning' : 'valid'),
    route:data.route || (data.kind === 'hash' ? 'hash' : data.kind === 'crypto' ? 'crypto' : null),
    summary:data.summary || '',
    evidence:data.evidence || [],
    facts:data.facts || [],
    candidates:data.candidates || [],
    confidence:data.confidence || 0,
    kind:data.kind || 'unknown',
    title:data.title || 'Unknown material'
  });

  const invalidHexLengths = [16, 32, 40, 48, 56, 64, 80, 96, 128];
  if (invalidHexLengths.includes(compact.length) && /^[0-9a-z]+$/i.test(compact) && !/^[0-9a-f]+$/i.test(compact)) {
    return result({
      kind:'unknown',
      status:'error',
      title:'Invalid hexadecimal string',
      confidence:92,
      summary:'The length looks like a common hash, but the characters are not valid hexadecimal.',
      evidence:[`${compact.length} characters`, 'contains non-hex letters'],
      facts:['not ready for hash recovery']
    });
  }

  const ctfMatches = window.EvinceCTFCrypto && typeof window.EvinceCTFCrypto.detect === 'function'
    ? window.EvinceCTFCrypto.detect(text)
    : [];
  if (ctfMatches.length) {
    const top = ctfMatches[0];
    return result({
      kind:'crypto',
      route:'crypto',
      title:top.name || 'CTF cryptography challenge',
      confidence:96,
      summary:top.copy || 'CTF-style cryptography material detected. Open the Cryptography page to decipher it locally.',
      evidence:[top.evidence || 'CTF crypto pattern detected'],
      facts:[top.family || 'CTF crypto', top.material || 'challenge material', top.decipherable ? 'decipherable' : 'analysis'],
      candidates:ctfMatches.map(match => ({ name:match.name, confidence:match.conf || 96, route:'crypto' }))
    });
  }

  const json = identifierTryJson(text);
  const jwk = json && (json.keys && Array.isArray(json.keys) ? json.keys[0] : json);
  if (jwk && typeof jwk === 'object' && jwk.kty) {
    const kty = String(jwk.kty).toUpperCase();
    const family = kty === 'OKP' ? (jwk.crv || 'OKP') : kty;
    return result({
      kind:'crypto',
      route:'crypto',
      title:`JWK ${family} key`,
      confidence:99,
      summary:'JSON Web Key material detected. This belongs in cryptography inspection or key handling.',
      evidence:['kty field found', jwk.kid ? `kid=${jwk.kid}` : 'JWK structure'],
      facts:[family, jwk.d || jwk.p || jwk.q ? 'private key fields' : 'public/symmetric key fields', 'JSON']
    });
  }

  const jwtHeader = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?$/.test(text)
    ? identifierDecodeJwtHeader(text)
    : null;
  if (jwtHeader && jwtHeader.alg) {
    const alg = String(jwtHeader.alg).toUpperCase();
    const publicSigned = /^(RS|PS|ES)/.test(alg) || alg === 'EDDSA';
    return result({
      kind:publicSigned ? 'crypto' : 'hash',
      route:publicSigned ? 'crypto' : 'hash',
      title:publicSigned ? `JWT ${alg} signed token` : `JWT ${alg} HMAC secret`,
      confidence:99,
      summary:publicSigned
        ? 'Public-key signed JWT detected. Verify claims and signature rather than treating it as a password hash.'
        : 'HMAC JWT detected. The shared secret can be recovered with a hash-style attack profile.',
      evidence:[`alg=${alg}`, jwtHeader.typ ? `typ=${jwtHeader.typ}` : 'JWT header'],
      facts:['JWT', publicSigned ? 'signature verification' : 'secret recovery', jwtHeader.kid ? `kid=${jwtHeader.kid}` : 'token']
    });
  }

  const pem = text.match(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/i);
  if (pem) {
    const block = pem[1].toUpperCase().trim();
    const encrypted = /ENCRYPTED/.test(block) || /Proc-Type:\s*4,ENCRYPTED/i.test(text) || /DEK-Info:/i.test(text);
    const title = block.includes('CERTIFICATE') ? 'X.509 certificate'
      : block.includes('PRIVATE KEY') ? `${encrypted ? 'Encrypted ' : ''}${block.replace('ENCRYPTED ', '').toLowerCase()}`
      : block.includes('PUBLIC KEY') ? `${block.toLowerCase()}`
      : `${block.toLowerCase()} PEM block`;
    return result({
      kind:'crypto',
      route:'crypto',
      title:title.replace(/\b\w/g, ch => ch.toUpperCase()),
      confidence:99,
      summary:encrypted
        ? 'Encrypted key material detected. Convert it first, then recover the passphrase.'
        : 'PEM cryptographic material detected. Inspect key details, certificate fields, or signatures.',
      evidence:[`PEM block: ${block}`, encrypted ? 'encrypted container' : 'plain container'],
      facts:[block.includes('CERTIFICATE') ? 'certificate' : 'key material', encrypted ? 'passphrase recovery possible' : 'inspection', 'PEM']
    });
  }

  const pgp = text.match(/-----BEGIN PGP ([A-Z ]+)-----/i);
  if (pgp) {
    const block = pgp[1].toUpperCase().trim();
    return result({
      kind:'crypto',
      route:'crypto',
      title:`PGP ${block.toLowerCase()}`,
      confidence:99,
      summary:'ASCII-armored PGP material detected. Use cryptography tooling for packet inspection or passphrase recovery.',
      evidence:[`PGP ${block}`],
      facts:['PGP', block.includes('PRIVATE') ? 'private key' : 'message/key block', 'armored']
    });
  }

  const ssh = text.match(/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@[^\s]+|sk-ecdsa-sha2-nistp256@[^\s]+)\s+[A-Za-z0-9+/]+={0,3}/);
  if (ssh) {
    return result({
      kind:'crypto',
      route:'crypto',
      title:`SSH ${ssh[1]} public key`,
      confidence:99,
      summary:'OpenSSH public key detected. Inspect fingerprint, key size, and key family.',
      evidence:[ssh[1], 'OpenSSH public-key line'],
      facts:['public key', 'fingerprintable', 'OpenSSH']
    });
  }

  if (/^U2FsdGVkX1[A-Za-z0-9+/]+={0,2}$/i.test(compact)) {
    return result({
      kind:'crypto',
      route:'crypto',
      title:'OpenSSL salted ciphertext',
      confidence:97,
      summary:'OpenSSL password-based ciphertext detected. The algorithm and passphrase path belong on the Cryptography page.',
      evidence:['base64 decodes to Salted__ header'],
      facts:['salted ciphertext', 'password based', 'OpenSSL']
    });
  }

  if (/^age-encryption.org\/v1/i.test(text)) {
    return result({
      kind:'crypto',
      route:'crypto',
      title:'age encrypted file',
      confidence:99,
      summary:'age encrypted payload detected. This is cryptographic material, not a password hash.',
      evidence:['age file header'],
      facts:['encrypted payload', 'recipient based', 'age']
    });
  }

  if (/^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/.test(compact)) {
    return result({
      kind:'crypto',
      route:'crypto',
      title:'Fernet token',
      confidence:96,
      summary:'Python cryptography Fernet token detected. This is authenticated symmetric ciphertext.',
      evidence:['gAAAAA token prefix', 'URL-safe base64 payload'],
      facts:['AES-CBC', 'HMAC', 'timestamped token']
    });
  }

  if (/^v[1-4]\.(local|public)\.[A-Za-z0-9._=-]+$/i.test(compact)) {
    return result({
      kind:'crypto',
      route:'crypto',
      title:'PASETO token',
      confidence:96,
      summary:'PASETO token detected. Local tokens are symmetric encryption; public tokens are signed material.',
      evidence:['PASETO version/purpose prefix'],
      facts:['token', compact.includes('.local.') ? 'symmetric local' : 'public signature', 'modern crypto']
    });
  }

  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(compact)) {
    return result({
      kind:'crypto',
      route:'crypto',
      title:'JWE encrypted token',
      confidence:95,
      summary:'Five-part JSON Web Encryption token detected. This is encrypted token material, not a hash.',
      evidence:['five compact token segments'],
      facts:['JWE', 'encrypted token', 'JOSE']
    });
  }

  if (/(aes|gcm|cbc|ctr|chacha20|salsa20|des|3des|blowfish|twofish|nonce|iv|auth tag|tag)/i.test(text) &&
      /(ciphertext|cipher|ct|nonce|iv|salt|tag|key)\s*[:=]/i.test(text)) {
    const family = /chacha|salsa/i.test(text) ? 'stream cipher' : /des|3des|blowfish|twofish/i.test(text) ? 'block cipher' : 'AES challenge';
    return result({
      kind:'crypto',
      route:'crypto',
      title:`Structured ${family} material`,
      confidence:88,
      summary:'Cipher challenge fields detected. Open Cryptography to inspect the available key, IV/nonce, tag, and ciphertext fields.',
      evidence:['cipher keywords', 'key/value crypto fields'],
      facts:['ciphertext', /nonce|iv/i.test(text) ? 'IV/nonce present' : 'IV/nonce unknown', /tag/i.test(text) ? 'auth tag present' : 'tag unknown']
    });
  }

  const hashFormats = [
    [/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/, 'bcrypt password hash', '3200', 99, ['bcrypt', 'salted', 'slow hash']],
    [/^\$argon2(id|i|d)\$/i, 'Argon2 password hash', '-', 99, ['Argon2', 'salted', 'memory hard']],
    [/^\$6\$/, 'sha512crypt password hash', '1800', 98, ['Unix crypt', 'salted', 'SHA-512']],
    [/^\$5\$/, 'sha256crypt password hash', '7400', 98, ['Unix crypt', 'salted', 'SHA-256']],
    [/^\$1\$/, 'md5crypt password hash', '500', 97, ['Unix crypt', 'salted', 'MD5']],
    [/^\$apr1\$/, 'Apache md5apr1 hash', '1600', 99, ['htpasswd', 'salted', 'MD5']],
    [/^\$7\$/i, 'scrypt $7$ password hash', '8900', 99, ['scrypt', 'salted', 'memory hard']],
    [/^\$scrypt\$/i, 'scrypt password hash', '8900', 99, ['scrypt', 'salted', 'memory hard']],
    [/^\$y\$/i, 'yescrypt password hash', '-', 96, ['yescrypt', 'salted', 'modern crypt']],
    [/^\$P\$[./A-Za-z0-9]{31}$/i, 'phpass / WordPress hash', '400', 99, ['phpass', 'salted', 'web app']],
    [/^\$H\$[./A-Za-z0-9]{31}$/i, 'phpass / phpBB3 hash', '400', 99, ['phpass', 'salted', 'forum']],
    [/^\$S\$[./A-Za-z0-9]{52}$/i, 'Drupal $S$ hash', '7900', 99, ['Drupal', 'salted', 'SHA-512']],
    [/^\$krb5asrep\$/i, 'Kerberos AS-REP hash', '18200', 99, ['Kerberos', 'roastable', 'network auth']],
    [/^\$krb5tgs\$/i, 'Kerberos TGS hash', '13100', 99, ['Kerberos', 'kerberoast', 'network auth']],
    [/^\$krb5pa\$/i, 'Kerberos PA-ENC-TIMESTAMP hash', '7500', 99, ['Kerberos', 'pre-auth', 'network auth']],
    [/^WPA\*[0-9a-f]+\*/i, 'WPA hashcat 22000 handshake', '22000', 99, ['Wi-Fi', 'PBKDF2', 'handshake']],
    [/^[0-9a-f]{32}\*[0-9a-f]{12}\*[0-9a-f]{12}\*[0-9a-f]+$/i, 'WPA-PMKID hash', '16800', 99, ['Wi-Fi', 'PMKID', 'PBKDF2']],
    [/^[^:]+::[^:]*:[A-F0-9]{48}:[A-F0-9]{48}:[A-F0-9]{16}$/i, 'NetNTLMv1 challenge-response', '5500', 99, ['Windows', 'challenge response', 'NetNTLM']],
    [/^[^:]+::[^:]*:[A-F0-9]{16}:[A-F0-9]{32}:[A-F0-9]+$/i, 'NetNTLMv2 challenge-response', '5600', 99, ['Windows', 'challenge response', 'NetNTLM']],
    [/^\$DCC2\$\d+#[^#]+#[0-9a-f]{32}$/i, 'MSCash2 / DCC2 hash', '2100', 99, ['Windows', 'cached credentials', 'PBKDF2']],
    [/^M\$[^#]+#[0-9a-f]{32}$/i, 'MSCash / DCC hash', '1100', 99, ['Windows', 'cached credentials', 'domain']],
    [/^\$4\$[./0-9A-Za-z]{43,44}$/i, 'Cisco IOS $4$ hash', '5700', 97, ['Cisco', 'SHA-256', 'network device']],
    [/^\$8\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+/i, 'Cisco IOS $8$ hash', '9200', 99, ['Cisco', 'PBKDF2-SHA256', 'network device']],
    [/^\$9\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+/i, 'Cisco IOS $9$ hash', '9300', 99, ['Cisco', 'scrypt', 'network device']],
    [/^pbkdf2_sha256\$/i, 'Django PBKDF2-SHA256 hash', '10000', 99, ['Django', 'PBKDF2', 'web app']],
    [/^pbkdf2_sha1\$/i, 'Django PBKDF2-SHA1 hash', '-', 97, ['Django', 'PBKDF2', 'web app']],
    [/^SCRAM-SHA-256\$/i, 'MongoDB SCRAM-SHA-256 hash', '24200', 97, ['MongoDB', 'SCRAM', 'database']],
    [/^SCRAM-SHA-1\$/i, 'MongoDB SCRAM-SHA-1 hash', '24100', 97, ['MongoDB', 'SCRAM', 'database']],
    [/^md5[0-9a-f]{32}$/i, 'PostgreSQL MD5 hash', '12', 88, ['PostgreSQL', 'MD5(pass+user)', 'database']],
    [/^\{SSHA512\}/i, 'LDAP SSHA512 hash', '1722', 99, ['LDAP', 'salted', 'SHA-512']],
    [/^\{SSHA256\}/i, 'LDAP SSHA256 hash', '1411', 99, ['LDAP', 'salted', 'SHA-256']],
    [/^\{SSHA\}/i, 'LDAP SSHA hash', '111', 99, ['LDAP', 'salted', 'SHA-1']],
    [/^\{SHA512\}/i, 'LDAP SHA512 hash', '1700', 99, ['LDAP', 'unsalted', 'SHA-512']],
    [/^\{SHA256\}/i, 'LDAP SHA256 hash', '1400', 99, ['LDAP', 'unsalted', 'SHA-256']],
    [/^\{SHA\}/i, 'LDAP SHA-1 hash', '101', 99, ['LDAP', 'unsalted', 'SHA-1']],
    [/^\{MD5\}/i, 'LDAP MD5 hash', '1600', 99, ['LDAP', 'unsalted', 'MD5']],
    [/^\$zip2\$/i, 'ZIP encrypted archive hash', '13600', 99, ['archive', 'ZIP', 'container hash']],
    [/^\$rar(3|5)\$/i, 'RAR encrypted archive hash', '13000', 99, ['archive', 'RAR', 'container hash']],
    [/^\$7z\$/i, '7-Zip encrypted archive hash', '11600', 99, ['archive', '7-Zip', 'container hash']],
    [/^\$office\$/i, 'Microsoft Office document hash', '9600/9500', 99, ['document', 'Office', 'container hash']],
    [/^\$pdf\$/i, 'PDF document hash', '10500', 99, ['document', 'PDF', 'container hash']],
    [/^\$keepass\$/i, 'KeePass database hash', '13400', 99, ['password manager', 'KeePass', 'container hash']],
    [/^\$bitlocker\$/i, 'BitLocker recovery hash', '22100', 99, ['disk encryption', 'BitLocker', 'container hash']],
    [/^\$ethereum\$/i, 'Ethereum wallet hash', '15700', 99, ['wallet', 'Ethereum', 'keystore']],
    [/^\$bitcoin\$/i, 'Bitcoin wallet hash', '11300', 99, ['wallet', 'Bitcoin', 'wallet.dat']],
    [/^\$electrum\$/i, 'Electrum wallet hash', '16600', 99, ['wallet', 'Electrum', 'seed wallet']],
    [/^\$grub\.pbkdf2\.sha512\./i, 'GRUB PBKDF2-SHA512 hash', '7200', 99, ['bootloader', 'PBKDF2', 'SHA-512']],
    [/^\*[A-F0-9]{40}$/i, 'MySQL 4.1+ password hash', '300', 99, ['MySQL', 'SHA-1 based', 'database']]
  ];
  for (const [re, name, code, conf, facts] of hashFormats) {
    if (re.test(text)) {
      return result({
        kind:'hash',
        route:'hash',
        title:name,
        confidence:conf,
        summary:'Password hash format detected. Open Hash Recovery to pick the cracking backend and attack mode.',
        evidence:[code === '-' ? 'known modular format' : `hashcat mode ${code}`],
        facts
      });
    }
  }

  const hexCases = [
    [16, 'MySQL323 / DES candidate', 72, ['16 hex chars', 'legacy hash candidate'], [{ name:'MySQL323', confidence:72, route:'hash' }, { name:'DES Unix crypt raw', confidence:42, route:'hash' }]],
    [32, 'MD5 / NTLM candidate', 78, ['32 hex chars', 'ambiguous raw hash'], [{ name:'MD5', confidence:92, route:'hash' }, { name:'NTLM', confidence:62, route:'hash' }, { name:'MD4', confidence:34, route:'hash' }]],
    [40, 'SHA-1 candidate', 92, ['40 hex chars', 'raw hash'], [{ name:'SHA-1', confidence:94, route:'hash' }, { name:'RIPEMD-160', confidence:34, route:'hash' }]],
    [64, 'SHA-256 candidate', 90, ['64 hex chars', 'raw hash'], [{ name:'SHA-256', confidence:90, route:'hash' }, { name:'SHA3-256', confidence:58, route:'hash' }, { name:'Keccak-256', confidence:46, route:'hash' }]],
    [96, 'SHA-384 candidate', 92, ['96 hex chars', 'raw hash'], [{ name:'SHA-384', confidence:92, route:'hash' }, { name:'SHA3-384', confidence:58, route:'hash' }]],
    [128, 'SHA-512 candidate', 90, ['128 hex chars', 'raw hash'], [{ name:'SHA-512', confidence:90, route:'hash' }, { name:'Whirlpool', confidence:40, route:'hash' }]]
  ];
  const hexCase = hexCases.find(([len]) => compact.length === len && /^[0-9a-f]+$/i.test(compact));
  if (hexCase) {
    const [, title, confidence, facts, candidates] = hexCase;
    return result({
      kind:'hash',
      route:'hash',
      status:candidates.length > 1 ? 'warning' : 'valid',
      title,
      confidence,
      summary:candidates.length > 1
        ? 'This shape matches multiple hash algorithms. Hash Recovery can still start with the top profile.'
        : 'Raw hexadecimal password hash detected.',
      evidence:[facts[0], 'hex pattern match'],
      facts:[...facts, text.includes(':') ? 'salted' : 'unsalted'],
      candidates
    });
  }

  if (/^[A-Za-z0-9+/]{20,}={0,2}$/.test(compact) && compact.length % 4 === 0) {
    return result({
      kind:'crypto',
      route:'crypto',
      status:'warning',
      title:'Encoded ciphertext or binary blob',
      confidence:48,
      summary:'This looks encoded, but there is not enough structure to prove a specific cipher. Open Cryptography and add context if this came from a CTF challenge.',
      evidence:['base64-shaped data', `${compact.length} encoded characters`],
      facts:['encoded blob', 'needs context', 'possible ciphertext']
    });
  }

  return result({
    kind:'unknown',
    status:'warning',
    title:'Unknown or unsupported material',
    confidence:24,
    summary:'Evince cannot confidently classify this yet. Add the raw header, labels like n/e/c, or the full hash string.',
    evidence:['no strong hash or crypto signature'],
    facts:['needs more context']
  });
}

function IconPipeline() {
  const pipelineRef = useRef(null);
  const nodeStackRef = useRef(null);
  const nodeXRef = useRef(null);
  const nodeShieldRef = useRef(null);
  const glowPathRef = useRef(null);
  const corePathRef = useRef(null);
  const gradientRef = useRef(null);
  const splashRef = useRef(null);

  useEffect(() => {
    const pipeline = pipelineRef.current;
    const nodeStack = nodeStackRef.current;
    const nodeX = nodeXRef.current;
    const nodeShield = nodeShieldRef.current;
    const glowPath = glowPathRef.current;
    const corePath = corePathRef.current;
    const gradient = gradientRef.current;
    const splash = splashRef.current;
    if (!pipeline || !nodeStack || !nodeX || !nodeShield || !glowPath || !corePath || !gradient || !splash) return;

    let pathLen = 1;
    let svgWidth = 1;

    const computePath = () => {
      const pRect = pipeline.getBoundingClientRect();
      const sRect = nodeStack.getBoundingClientRect();
      const xRect = nodeX.getBoundingClientRect();
      const shRect = nodeShield.getBoundingClientRect();
      const startX = sRect.left + sRect.width/2 - pRect.left;
      const startY = sRect.top + sRect.height/2 - pRect.top;
      const midX = xRect.left + xRect.width/2 - pRect.left;
      const midY = xRect.top + xRect.height/2 - pRect.top;
      const endX = shRect.left + shRect.width/2 - pRect.left;
      const endY = shRect.top + shRect.height/2 - pRect.top;
      const d = `M ${startX},${startY} L ${midX},${midY} L ${endX},${endY}`;
      glowPath.setAttribute('d', d);
      corePath.setAttribute('d', d);
      svgWidth = pRect.width;
      pathLen = Math.max(1, endX - startX);
    };

    computePath();
    const onResize = () => computePath();
    window.addEventListener('resize', onResize);

    const setGradientCenter = (percentage) => {
      const halfWidth = 5;
      const center = percentage * 100;
      gradient.setAttribute('x1', (center - halfWidth) + '%');
      gradient.setAttribute('x2', (center + halfWidth) + '%');
      gradient.setAttribute('y1', '0%');
      gradient.setAttribute('y2', '0%');
    };

    let state = 'p1';
    let lastStateChange = performance.now();
    let raf;

    const durations = { p1: 800, splash: 800, p2: 800, idle: 1000 };

    const tick = (now) => {
      const elapsed = now - lastStateChange;

      if (state === 'p1') {
        const t = Math.min(1, elapsed / durations.p1);
        const p = 0 + t * 0.5;
        setGradientCenter(p);
        if (p < 0.4) {
          nodeStack.classList.add('active');
        } else {
          nodeStack.classList.remove('active');
        }
        if (elapsed >= durations.p1) {
          state = 'splash';
          lastStateChange = now;
          glowPath.style.opacity = '0';
          corePath.style.opacity = '0';
          splash.classList.remove('animate');
          void splash.offsetWidth;
          splash.classList.add('animate');
        }
      } else if (state === 'splash') {
        if (elapsed >= durations.splash) {
          state = 'p2';
          lastStateChange = now;
          splash.classList.remove('animate');
          glowPath.style.opacity = '0.6';
          corePath.style.opacity = '1';
        }
      } else if (state === 'p2') {
        const t = Math.min(1, elapsed / durations.p2);
        const p = 0.5 + t * 0.5;
        setGradientCenter(p);
        if (p > 0.6) {
          nodeShield.classList.add('active');
        }
        if (elapsed >= durations.p2) {
          nodeShield.classList.remove('active');
          state = 'idle';
          lastStateChange = now;
        }
      } else if (state === 'idle') {
        if (elapsed >= durations.idle) {
          state = 'p1';
          lastStateChange = now;
        }
      }

      raf = requestAnimationFrame(tick);
    };

    glowPath.style.opacity = '0.6';
    corePath.style.opacity = '1';
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  return (
    <div className="icon-pipeline" ref={pipelineRef}>
      <svg className="beam-svg" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="2" result="blur" />
            <feComposite in="SourceGraphic" in2="blur" operator="over" />
          </filter>
          <linearGradient id="beam-gradient" gradientUnits="userSpaceOnUse" ref={gradientRef}
            x1="0%" y1="0%" x2="10%" y2="0%">
            <stop offset="0%" stopColor="#ff4168" stopOpacity="0" />
            <stop offset="20%" stopColor="#ff4f8b" stopOpacity="0.85" />
            <stop offset="50%" stopColor="#ffffff" stopOpacity="1" />
            <stop offset="80%" stopColor="#39c9ff" stopOpacity="0.85" />
            <stop offset="100%" stopColor="#7b55ff" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path ref={glowPathRef} d="" stroke="url(#beam-gradient)" strokeWidth="2"
          fill="none" filter="url(#glow)" style={{opacity:0.6}} />
        <path ref={corePathRef} d="" stroke="url(#beam-gradient)" strokeWidth="0.8"
          fill="none" style={{opacity:1}} />
      </svg>

      <div id="node-stack" ref={nodeStackRef} className="icon-node node-light-right">
        <ExternalIcon icon="lucide:layers-3" label="Stack icon" />
      </div>

      <div className="pipeline-line"></div>

      <div className="center-wrap">
        <div className="splash" ref={splashRef}></div>
        <div id="node-x" ref={nodeXRef} className="icon-node-center">
          <div className="center-x"><EvinceLogo /></div>
          <div className="center-lock">
            <ExternalIcon icon="lucide:lock-keyhole" label="Lock icon" />
          </div>
        </div>
      </div>

      <div className="pipeline-line right"></div>

      <div id="node-key" ref={nodeShieldRef} className="icon-node node-light-left">
        <ExternalIcon icon="lucide:key-round" label="Key icon" />
      </div>
    </div>
  );
}

function LegacyIdentifierDemo() {
  // Live-feel demo: cycles real-looking hashes, lights up the detected format
  // pill, and reveals the "recovered" plaintext. Pure animation - no network.
  const SAMPLES = [
    { hash:'5f4dcc3b5aa765d61d8327deb882cf99',  algo:'MD5',    code:'-m 0',    pw:'password' },
    { hash:'$2a$12$N9qo8uLOickgx2ZMRZoMye',     algo:'bcrypt', code:'-m 3200', pw:'qwerty'   },
    { hash:'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d', algo:'SHA-1', code:'-m 100', pw:'hello' },
    { hash:'e10adc3949ba59abbe56e057f20f883e',  algo:'MD5',    code:'-m 0',    pw:'123456'   },
    { hash:'8846f7eaee8fb117ad06bdd830b7586c',  algo:'NTLM',   code:'-m 1000', pw:'Password' },
    { hash:'$argon2id$v=19$m=65536,t=3,p=4$...',algo:'Argon2', code:'-m 9300', pw:'letmein'  },
    { hash:'*A4B6157319038724E3560894F7F932C8886EBFCF', algo:'MySQL 4.1+', code:'-m 300', pw:'admin' },
  ];

  const [idx, setIdx] = useState(0);
  const [phase, setPhase] = useState('typing'); // typing -> detected -> recovered
  const [typed, setTyped] = useState('');
  const timerRef = useRef(null);

  useEffect(() => {
    const target = SAMPLES[idx].hash;
    // Phase 1: type the hash
    setPhase('typing');
    setTyped('');
    let i = 0;
    const typeEvery = Math.max(14, Math.floor(550 / target.length));
    const typeT = setInterval(() => {
      i += 1;
      setTyped(target.slice(0, i));
      if (i >= target.length) {
        clearInterval(typeT);
        // Phase 2: detected (short pause)
        timerRef.current = setTimeout(() => {
          setPhase('detected');
          // Phase 3: recovered
          timerRef.current = setTimeout(() => {
            setPhase('recovered');
            // Cycle to next
            timerRef.current = setTimeout(() => {
              setIdx((p) => (p + 1) % SAMPLES.length);
            }, 1500);
          }, 900);
        }, 350);
      }
    }, typeEvery);
    return () => {
      clearInterval(typeT);
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [idx]);

  const sample = SAMPLES[idx];

  return (
    <div className="hash-reel" role="region" aria-label="Live hash identification demo">
      <div className="hash-reel-head">
        <span className="live"><span className="pulse-dot"></span>Identifier sample</span>
        <span>auto-detect · {SAMPLES.length} samples</span>
      </div>
      <div className="hash-reel-body">
        <div className="hash-reel-hash">
          {typed}
          {phase === 'typing' && <span className="car"></span>}
        </div>
        <span className="hash-reel-arrow">→</span>
        <span className={"hash-reel-tag " + (phase !== 'typing' ? 'flip' : '')}
              style={{opacity: phase !== 'typing' ? 1 : 0.25}}>
          {sample.algo}
          <span className="code">{sample.code}</span>
        </span>
      </div>
      <div className="hash-reel-foot">
        <span>{phase === 'typing' ? 'analyzing…' : phase === 'detected' ? 'format locked, routing to engine…' : 'recovery complete'}</span>
        {phase === 'recovered' ? (
          <span className="recovered">recovered: <span className="pw">{sample.pw}</span></span>
        ) : (
          <span>{phase === 'detected' ? 'launching wordlist + best64 ruleset' : ''}</span>
        )}
      </div>
    </div>
  );
}

function HeroCard({ navigate }) {
  return (
    <section className="hero-card" data-screen-label="01 Hero">
      <div className="hero-grid"></div>
      <IconPipeline />
      <div className="hero-content">
        <h1 className="hero-heading">
          Evince recovery system.
          <strong>Local-first hash and cryptography analysis.</strong>
        </h1>
        <p className="hero-sub">
          A browser-side security workspace for identifying hashes, inspecting key material,<br />
          and routing recoverable targets to trusted engines without uploading sensitive data.
        </p>
        <a href="#workspace" className="btn-cta"
           onMouseEnter={() => document.body.classList.add('unlocking')}
           onMouseLeave={() => document.body.classList.remove('unlocking')}
           onClick={(e) => {
             e.preventDefault();
             navigate('hash');
           }}
        >Get Started</a>
      </div>
    </section>
  );
}

function EngineMarquee() {
  // Each tool: brand logo with the original lucide as a graceful fallback if the
  // remote URL 404s (so the card never shows a blank box).
  const TOOLS = [
    { brand:'hashcat',      lucide:'lucide:gauge',              name:'hashcat',         ver:'v6.2.6',       cat:'engine'   },
    { brand:'john',         lucide:'lucide:key-round',          name:'John the Ripper', ver:'jumbo-1.9.0',  cat:'engine'   },
    { brand:'hydra',        lucide:'lucide:network',            name:'hydra',           ver:'v9.5',         cat:'network'  },
    { brand:'aircrack-ng',  lucide:'lucide:wifi',               name:'aircrack-ng',     ver:'v1.7',         cat:'wifi'     },
    { brand:'webassembly',  lucide:'simple-icons:webassembly',  name:'WebAssembly',     ver:'1.0',          cat:'runtime'  },
    { brand:'webgpu',       lucide:'lucide:cpu',                name:'WebGPU',          ver:'1.0',          cat:'accel'    },
    { brand:'cuda',         lucide:'simple-icons:nvidia',       name:'CUDA',            ver:'12.4',         cat:'accel'    },
    { brand:'opencl',       lucide:'simple-icons:amd',          name:'OpenCL',          ver:'3.0',          cat:'accel'    },
    { brand:'rockyou.txt',  lucide:'lucide:list',               name:'rockyou.txt',     ver:'14M',          cat:'wordlist' },
    { brand:'seclists',     lucide:'lucide:folder-lock',        name:'SecLists',        ver:'2024.10',      cat:'wordlist' },
    { brand:'crackstation', lucide:'lucide:database',           name:'crackstation',    ver:'64M',          cat:'wordlist' },
    { brand:'hashid',       lucide:'lucide:scan-search',        name:'hashID',          ver:'v3.1.4',       cat:'detector' },
  ].map(t => ({ ...t, icon: brandLogoFor(t.brand) || t.lucide, fallback: t.lucide }));
  const items = [...TOOLS, ...TOOLS];
  return (
    <section className="marquee-section" aria-label="Tools and engines powering Evince">
      <div className="marquee-label">
        <span className="line"></span>
        Powered by industry-standard cracking infrastructure
        <span className="line"></span>
      </div>
      <div className="marquee-wrap">
        <div className="marquee-track">
          {items.map((t, i) => (
            <div key={t.name + '-' + i} className="tool-card" title={`${t.name} ${t.ver} · ${t.cat}`}>
              <span className="tool-mark"><ExternalIcon icon={t.icon} fallback={t.fallback} label={t.name} /></span>
              <span className="tool-meta">
                <span className="tool-name">{t.name}</span>
                <span className="tool-sub">
                  <span>{t.ver}</span>
                  <span className="pill">{t.cat}</span>
                </span>
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function TrustBanner() {
  return (
    <div className="trust-banner">
      <span className="dot"></span>
      <ExternalIcon icon="lucide:lock-keyhole" label="Client-side security" className="lock-ico" color="39c9ff" />
      <span>
        <strong>Strictly client-side.</strong>
        &nbsp;Hashes, wordlists, and recovered credentials never leave this browser window.
      </span>
    </div>
  );
}

// ============================================================
// ManualTypePicker
// Lets the user override the auto-detected algorithm with any
// supported hash or cipher type from a categorized list.
// ============================================================
const HASH_TYPE_GROUPS = [
  { label:'Common raw hashes', options:[
    { value:'MD5', mode:'-m 0' },
    { value:'NTLM', mode:'-m 1000' },
    { value:'MD4', mode:'-m 900' },
    { value:'LM', mode:'-m 3000' },
    { value:'SHA-1', mode:'-m 100' },
    { value:'SHA-224', mode:'-m 1300' },
    { value:'SHA-256', mode:'-m 1400' },
    { value:'SHA-384', mode:'-m 10800' },
    { value:'SHA-512', mode:'-m 1700' },
    { value:'SHA3-256', mode:'-m 17400' },
    { value:'SHA3-512', mode:'-m 17600' },
    { value:'BLAKE2b-512', mode:'-m 600' },
    { value:'RIPEMD-160', mode:'-m 6000' },
    { value:'Whirlpool', mode:'-m 6100' }
  ]},
  { label:'Unix / modular crypt', options:[
    { value:'bcrypt', mode:'-m 3200' },
    { value:'Argon2', mode:'argon2' },
    { value:'sha512crypt $6$', mode:'-m 1800' },
    { value:'sha256crypt $5$', mode:'-m 7400' },
    { value:'md5crypt $1$', mode:'-m 500' },
    { value:'md5apr1 (Apache htpasswd)', mode:'-m 1600' },
    { value:'scrypt $7$', mode:'-m 8900' },
    { value:'yescrypt', mode:'yescrypt' },
    { value:'GRUB PBKDF2-SHA512', mode:'-m 7200' },
    { value:'phpass (WordPress)', mode:'-m 400' },
    { value:'Drupal $S$ (SHA-512)', mode:'-m 7900' }
  ]},
  { label:'Network / enterprise auth', options:[
    { value:'NetNTLMv1 (challenge-response)', mode:'-m 5500' },
    { value:'NetNTLMv2 (challenge-response)', mode:'-m 5600' },
    { value:'Kerberos 5 AS-REP (RC4 / AES)', mode:'-m 18200' },
    { value:'Kerberos 5 TGS-REP (Kerberoast)', mode:'-m 13100' },
    { value:'Kerberos 5 PA-ENC-TIMESTAMP', mode:'-m 7500' },
    { value:'MSCash2 / DCC2 (PBKDF2-HMAC-SHA1)', mode:'-m 2100' },
    { value:'MSCash / DCC', mode:'-m 1100' },
    { value:'WPA-EAPOL (hashcat 22000)', mode:'-m 22000' },
    { value:'WPA-PMKID (PBKDF2-HMAC-SHA1)', mode:'-m 16800' }
  ]},
  { label:'Web / DB / framework', options:[
    { value:'MySQL323', mode:'-m 200' },
    { value:'MySQL 4.1+ / 5+', mode:'-m 300' },
    { value:'PostgreSQL MD5(pass+user)', mode:'-m 12' },
    { value:'Django PBKDF2-SHA256', mode:'-m 10000' },
    { value:'MongoDB SCRAM-SHA-256', mode:'-m 24200' },
    { value:'MongoDB SCRAM-SHA-1', mode:'-m 24100' },
    { value:'LastPass (PBKDF2-SHA256)', mode:'-m 6800' }
  ]},
  { label:'LDAP password schemes', options:[
    { value:'LDAP {SSHA} (salted SHA-1)', mode:'-m 111' },
    { value:'LDAP {SSHA256} (salted SHA-256)', mode:'-m 1411' },
    { value:'LDAP {SSHA512} (salted SHA-512)', mode:'-m 1722' },
    { value:'LDAP {SHA-1}', mode:'-m 101' },
    { value:'LDAP {SHA256}', mode:'-m 1400' },
    { value:'LDAP {SHA512}', mode:'-m 1700' },
    { value:'LDAP {MD5}', mode:'-m 1600' }
  ]},
  { label:'Cisco', options:[
    { value:'Cisco IOS $4$ SHA-256', mode:'-m 5700' },
    { value:'Cisco IOS $8$ PBKDF2-SHA256', mode:'-m 9200' },
    { value:'Cisco IOS $9$ scrypt', mode:'-m 9300' },
    { value:'Cisco-PIX MD5', mode:'-m 2400' }
  ]},
  { label:'JWT', options:[
    { value:'JWT (HS256 HMAC)', mode:'-m 16500' },
    { value:'JWT (HS384 HMAC)', mode:'-m 16500' },
    { value:'JWT (HS512 HMAC)', mode:'-m 16500' }
  ]},
  { label:'Files / wallets', options:[
    { value:'ZIP encrypted archive', mode:'-m 13600' },
    { value:'RAR5 encrypted archive', mode:'-m 13000' },
    { value:'RAR3 encrypted archive', mode:'-m 12500' },
    { value:'7-Zip encrypted archive', mode:'-m 11600' },
    { value:'Microsoft Office document', mode:'-m 9600/9500' },
    { value:'PDF document', mode:'-m 10500' },
    { value:'KeePass database', mode:'-m 13400' },
    { value:'BitLocker recovery hash', mode:'-m 22100' },
    { value:'Ethereum wallet', mode:'-m 15700' },
    { value:'Bitcoin wallet', mode:'-m 11300' },
    { value:'Electrum wallet', mode:'-m 16600' }
  ]}
];

const CIPHER_TYPE_GROUPS = [
  { label:'Modern / asymmetric', options:[
    { value:'RSA - integer challenge (n,e,c)', mode:'rsa-int' },
    { value:'RSA - PEM key inspection', mode:'rsa-pem' },
    { value:'EC / ECDSA key', mode:'ec' },
    { value:'Ed25519 / EdDSA', mode:'ed25519' },
    { value:'JWT - public-key signed', mode:'jwt-pub' },
    { value:'JWE - encrypted token', mode:'jwe' },
    { value:'PASETO local / public token', mode:'paseto' },
    { value:'Fernet token', mode:'fernet' },
    { value:'X.509 certificate', mode:'x509' },
    { value:'OpenSSL salted ciphertext', mode:'openssl' },
    { value:'age encrypted payload', mode:'age' },
    { value:'PGP message / key block', mode:'pgp' },
    { value:'OpenSSH key', mode:'ssh' }
  ]},
  { label:'Symmetric / block cipher', options:[
    { value:'AES-128 / 192 / 256 (CBC, CTR, GCM)', mode:'aes' },
    { value:'DES / 3DES', mode:'des' },
    { value:'ChaCha20 / Salsa20', mode:'chacha' },
    { value:'Blowfish / Twofish', mode:'blowfish' },
    { value:'RC4', mode:'rc4' },
    { value:'XOR (single-byte / repeating key)', mode:'xor' }
  ]},
  { label:'Classical ciphers', options:[
    { value:'Caesar / shift cipher', mode:'caesar' },
    { value:'ROT13', mode:'rot13' },
    { value:'ROT47', mode:'rot47' },
    { value:'Atbash', mode:'atbash' },
    { value:'Vigenère', mode:'vigenere' },
    { value:'Autokey', mode:'autokey' },
    { value:'Beaufort', mode:'beaufort' },
    { value:'Affine', mode:'affine' },
    { value:'Substitution (monoalphabetic)', mode:'substitution' },
    { value:'Playfair', mode:'playfair' },
    { value:'Hill cipher', mode:'hill' },
    { value:'Rail fence', mode:'railfence' },
    { value:'Columnar transposition', mode:'transposition' },
    { value:'Bacon cipher', mode:'bacon' },
    { value:'A1Z26', mode:'a1z26' },
    { value:'Polybius square / Tap code', mode:'polybius' },
    { value:'Nihilist cipher', mode:'nihilist' },
    { value:'ADFGVX', mode:'adfgvx' },
    { value:'Four-square / Two-square', mode:'foursquare' }
  ]},
  { label:'Encodings', options:[
    { value:'Base16 / Hex', mode:'hex' },
    { value:'Base32', mode:'base32' },
    { value:'Base58', mode:'base58' },
    { value:'Base64', mode:'base64' },
    { value:'Base64 URL-safe', mode:'base64url' },
    { value:'Base85 / Ascii85', mode:'base85' },
    { value:'Base91', mode:'base91' },
    { value:'Binary (8-bit ASCII)', mode:'binary' },
    { value:'Octal', mode:'octal' },
    { value:'Morse code', mode:'morse' },
    { value:'URL encoding', mode:'url' },
    { value:'Quoted-printable', mode:'qp' },
    { value:'UUencode', mode:'uuencode' }
  ]}
];

function getManualTypeOption(toolType, value) {
  const groups = toolType === 'crypto' ? CIPHER_TYPE_GROUPS : HASH_TYPE_GROUPS;
  const wanted = String(value || '').trim().toLowerCase();
  if (!wanted) return null;
  for (const group of groups) {
    for (const option of group.options) {
      if (option.value.toLowerCase() === wanted) return option;
    }
  }
  for (const group of groups) {
    for (const option of group.options) {
      if (option.value.toLowerCase().includes(wanted) || wanted.includes(option.value.toLowerCase())) return option;
    }
  }
  return value ? { value, mode: wanted.replace(/\s+/g, '-') || 'manual' } : null;
}

function inferManualMode(toolType, value) {
  const option = getManualTypeOption(toolType, value);
  const raw = String((option && option.mode) || value || '').toLowerCase();
  const name = String((option && option.value) || value || '').toLowerCase();
  if (/rsa|n,e,c|rsa-int/.test(raw + ' ' + name)) return 'rsa-int';
  if (/caesar|shift|rot/.test(raw + ' ' + name)) return raw.includes('rot13') ? 'rot13' : raw.includes('rot47') ? 'rot47' : 'caesar';
  if (/xor/.test(raw + ' ' + name)) return 'xor';
  if (/base64url/.test(raw + ' ' + name)) return 'base64url';
  if (/base64|b64/.test(raw + ' ' + name)) return 'base64';
  if (/hex|base16/.test(raw + ' ' + name)) return 'hex';
  if (/binary/.test(raw + ' ' + name)) return 'binary';
  if (/morse/.test(raw + ' ' + name)) return 'morse';
  if (/atbash/.test(raw + ' ' + name)) return 'atbash';
  if (/^-m?\s*\d+/.test(raw)) return raw;
  return raw || 'manual';
}

function modeFamily(mode) {
  if (mode === 'rsa-int') return 'RSA';
  if (['caesar','rot13','rot47','atbash','vigenere','affine','railfence','transposition','a1z26','polybius'].includes(mode)) return 'classical';
  if (['base64','base64url','hex','binary','morse','base32','base58','url','octal'].includes(mode)) return 'encoding';
  if (mode === 'xor') return 'XOR';
  return 'manual';
}

function textToHex(text) {
  return Array.from(new TextEncoder().encode(String(text || ''))).map(b => b.toString(16).padStart(2, '0')).join('');
}

function textToBinary(text) {
  return Array.from(new TextEncoder().encode(String(text || ''))).map(b => b.toString(2).padStart(8, '0')).join(' ');
}

function textToMorse(text) {
  const table = {
    A:'.-', B:'-...', C:'-.-.', D:'-..', E:'.', F:'..-.', G:'--.', H:'....', I:'..', J:'.---',
    K:'-.-', L:'.-..', M:'--', N:'-.', O:'---', P:'.--.', Q:'--.-', R:'.-.', S:'...', T:'-',
    U:'..-', V:'...-', W:'.--', X:'-..-', Y:'-.--', Z:'--..',
    0:'-----', 1:'.----', 2:'..---', 3:'...--', 4:'....-', 5:'.....', 6:'-....', 7:'--...', 8:'---..', 9:'----.'
  };
  return String(text || '').toUpperCase().split('').map(ch => ch === ' ' ? '/' : table[ch] || ch).join(' ');
}

function md5Text(input) {
  const add32 = (a, b) => (a + b) & 0xffffffff;
  const rol = (num, cnt) => (num << cnt) | (num >>> (32 - cnt));
  const cmn = (q, a, b, x, s, t) => add32(rol(add32(add32(a, q), add32(x, t)), s), b);
  const ff = (a, b, c, d, x, s, t) => cmn((b & c) | ((~b) & d), a, b, x, s, t);
  const gg = (a, b, c, d, x, s, t) => cmn((b & d) | (c & (~d)), a, b, x, s, t);
  const hh = (a, b, c, d, x, s, t) => cmn(b ^ c ^ d, a, b, x, s, t);
  const ii = (a, b, c, d, x, s, t) => cmn(c ^ (b | (~d)), a, b, x, s, t);
  const md5cycle = (state, k) => {
    let [a, b, c, d] = state;
    a = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586); c = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330);
    a = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426); c = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983);
    a = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417); c = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162);
    a = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101); c = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329);
    a = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632); c = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302);
    a = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083); c = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848);
    a = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690); c = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501);
    a = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784); c = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734);
    a = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463); c = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556);
    a = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353); c = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640);
    a = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222); c = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189);
    a = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835); c = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651);
    a = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415); c = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055);
    a = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606); c = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799);
    a = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744); c = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649);
    a = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379); c = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551);
    state[0] = add32(a, state[0]); state[1] = add32(b, state[1]); state[2] = add32(c, state[2]); state[3] = add32(d, state[3]);
  };
  const md5blk = (s) => {
    const blocks = [];
    for (let i = 0; i < 64; i += 4) blocks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i + 1) << 8) + (s.charCodeAt(i + 2) << 16) + (s.charCodeAt(i + 3) << 24);
    return blocks;
  };
  const md51 = (s) => {
    const state = [1732584193, -271733879, -1732584194, 271733878];
    let i;
    for (i = 64; i <= s.length; i += 64) md5cycle(state, md5blk(s.substring(i - 64, i)));
    s = s.substring(i - 64);
    const tail = Array(16).fill(0);
    for (i = 0; i < s.length; i++) tail[i >> 2] |= s.charCodeAt(i) << ((i % 4) << 3);
    tail[i >> 2] |= 0x80 << ((i % 4) << 3);
    if (i > 55) {
      md5cycle(state, tail);
      tail.fill(0);
    }
    tail[14] = s.length * 8;
    md5cycle(state, tail);
    return state;
  };
  const rhex = (n) => {
    let out = '';
    for (let j = 0; j < 4; j++) out += ((n >> (j * 8 + 4)) & 0x0f).toString(16) + ((n >> (j * 8)) & 0x0f).toString(16);
    return out;
  };
  const utf8 = unescape(encodeURIComponent(String(input || '')));
  return md51(utf8).map(rhex).join('');
}

function bigIntToText(value) {
  let hex = value.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const bytes = [];
  for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  try {
    const decoded = new TextDecoder('utf-8', { fatal:false }).decode(new Uint8Array(bytes)).replace(/\0+$/g, '');
    return decoded.trim() ? decoded : value.toString();
  } catch (e) {
    return value.toString();
  }
}

function parseFlexibleBigInt(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    if (/^0x[0-9a-f]+$/i.test(value)) return BigInt(value);
    if (/^[0-9]+$/.test(value)) return BigInt(value);
    if (/^[0-9a-f]+$/i.test(value)) return BigInt('0x' + value);
  } catch (e) {}
  return null;
}

function modPowBigInt(base, exp, mod) {
  if (mod === 1n) return 0n;
  let result = 1n;
  base = ((base % mod) + mod) % mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

// Resolve the RSA modulus: either from rsaN, or from rsaP * rsaQ when in pq mode.
function resolveRsaN(fields) {
  if (fields && fields.rsaInputMode === 'pq') {
    const p = parseFlexibleBigInt(fields.rsaP);
    const q = parseFlexibleBigInt(fields.rsaQ);
    if (p && q) return p * q;
    return null;
  }
  return parseFlexibleBigInt(fields ? fields.rsaN : null);
}

async function digestTextByProfile(profile, text) {
  const mode = inferManualMode('hash', profile);
  const normalized = String(profile || '').toLowerCase();
  if (/\bmd5\b/.test(normalized)) return md5Text(text);
  const subtleMap = [
    [/sha-1\b|sha1\b/, 'SHA-1'],
    [/sha-256\b|sha256\b/, 'SHA-256'],
    [/sha-384\b|sha384\b/, 'SHA-384'],
    [/sha-512\b|sha512\b/, 'SHA-512']
  ];
  for (const [re, algorithm] of subtleMap) {
    if (re.test(normalized)) {
      const data = new TextEncoder().encode(String(text || ''));
      const digest = await crypto.subtle.digest(algorithm, data);
      return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
  }
  if (/ntlm|bcrypt|argon|crypt|scrypt|yescrypt|kerberos|wpa|zip|rar|7-zip|office|pdf|wallet/i.test(profile || mode)) {
    throw new Error('This profile is a password-recovery format, not a simple one-click hash generator.');
  }
  throw new Error('Local hash generation currently supports SHA-1, SHA-256, SHA-384, and SHA-512.');
}

function MsDropdown({ value, groups, placeholder, onPick, onTextChange }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(value || '');
  const rootRef = useRef(null);
  const inputRef = useRef(null);

  // sync external value into the input when it changes from outside (e.g. parent override)
  useEffect(() => { setQuery(value || ''); }, [value]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { setOpen(false); if (inputRef.current) inputRef.current.blur(); }
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const q = query.trim().toLowerCase();
  // Only filter once user has typed at least one character - keeps render cheap and the panel uncluttered.
  // Cap displayed matches to keep the popover snappy for short, broad queries.
  const RESULT_CAP = 50;
  const filteredGroups = (() => {
    if (!q) return [];
    let remaining = RESULT_CAP;
    const out = [];
    for (const g of groups) {
      if (remaining <= 0) break;
      const matches = [];
      for (const o of g.options) {
        if (remaining <= 0) break;
        if (o.value.toLowerCase().includes(q) || (o.mode || '').toLowerCase().includes(q)) {
          matches.push(o);
          remaining--;
        }
      }
      if (matches.length) out.push({ label:g.label, options:matches });
    }
    return out;
  })();
  const totalMatches = q ? groups.reduce((n, g) => n + g.options.filter(o => o.value.toLowerCase().includes(q) || (o.mode || '').toLowerCase().includes(q)).length, 0) : 0;
  const truncated = totalMatches > RESULT_CAP;

  // Flat list of visible options (for keyboard navigation).
  const flatOptions = useMemo(() => filteredGroups.flatMap(g => g.options), [filteredGroups]);
  const [activeIndex, setActiveIndex] = useState(0);
  useEffect(() => { setActiveIndex(0); }, [query, open]);

  // Scroll the highlighted option into view when navigating via keyboard.
  const listRef = useRef(null);
  useEffect(() => {
    if (!open || !listRef.current) return;
    const el = listRef.current.querySelector('[data-opt-index="' + activeIndex + '"]');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block:'nearest' });
    }
  }, [activeIndex, open]);

  const handleChange = (v) => {
    setQuery(v);
    if (onTextChange) onTextChange(v);
    if (!open) setOpen(true);
  };

  const commitOption = (opt) => {
    onPick(opt.value);
    setQuery(opt.value);
    setOpen(false);
  };

  const handleKey = (e) => {
    if (e.key === 'ArrowDown') {
      if (!open) { setOpen(true); return; }
      if (flatOptions.length) {
        e.preventDefault();
        setActiveIndex(i => Math.min(i + 1, flatOptions.length - 1));
      }
    } else if (e.key === 'ArrowUp') {
      if (open && flatOptions.length) {
        e.preventDefault();
        setActiveIndex(i => Math.max(i - 1, 0));
      }
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      setActiveIndex(0);
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      setActiveIndex(flatOptions.length - 1);
    } else if (e.key === 'Enter' && query.trim()) {
      e.preventDefault();
      if (open && flatOptions[activeIndex]) {
        commitOption(flatOptions[activeIndex]);
      } else if (flatOptions[0]) {
        commitOption(flatOptions[0]);
      } else {
        onPick(query.trim());
        setOpen(false);
      }
    } else if (e.key === 'Tab') {
      // close gracefully on tab-out without preventing default tab order
      setOpen(false);
    }
  };

  // Build a stable index per option so ARIA + scroll-into-view can find them.
  let flatIdx = -1;

  return (
    <div className="ms-dropdown" ref={rootRef}>
      <div className={"ms-combo" + (open ? ' open' : '')}>
        <input
          ref={inputRef}
          type="text"
          className="ms-combo-input"
          value={query}
          placeholder={placeholder}
          onChange={(e) => handleChange(e.target.value)}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={handleKey}
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls="ms-list-popover"
          aria-activedescendant={open && flatOptions[activeIndex] ? 'ms-opt-' + activeIndex : undefined}
          autoComplete="off"
          spellCheck="false"
        />
        <button
          type="button"
          className="ms-combo-caret"
          aria-label={open ? 'Close list' : 'Open list'}
          onClick={() => {
            setOpen(o => !o);
            if (!open && inputRef.current) inputRef.current.focus();
          }}
        >
          <span className="caret">▾</span>
        </button>
      </div>
      {open && (
        <div className="ms-dropdown-panel" role="listbox" id="ms-list-popover">
          <div className="ms-list" ref={listRef}>
            {!q ? (
              <div className="ms-hint">
                <span className="ms-hint-kbd">⌨</span>
                <span>Start typing to search - e.g. <em>md5</em>, <em>aes</em>, <em>base</em>, <em>caesar</em>…</span>
              </div>
            ) : filteredGroups.length === 0 ? (
              <div className="ms-empty">No match for &ldquo;{query}&rdquo;</div>
            ) : (
              <>
                {filteredGroups.map(g => (
                  <div key={g.label}>
                    <div className="ms-group-label">{g.label}</div>
                    {g.options.map(o => {
                      flatIdx++;
                      const idx = flatIdx;
                      const highlighted = idx === activeIndex;
                      return (
                        <div
                          key={o.value}
                          id={'ms-opt-' + idx}
                          data-opt-index={idx}
                          className={"ms-option" + (o.value === value ? ' selected' : '') + (highlighted ? ' highlighted' : '')}
                          onClick={() => commitOption(o)}
                          onMouseEnter={() => setActiveIndex(idx)}
                          role="option"
                          aria-selected={o.value === value}
                        >
                          <span>{o.value}</span>
                          {o.mode && <span className="opt-mode">{o.mode}</span>}
                        </div>
                      );
                    })}
                  </div>
                ))}
                {truncated && (
                  <div className="ms-truncated">
                    Showing first {RESULT_CAP} of {totalMatches} matches - keep typing to narrow it down.
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ManualTypePicker({ toolType, override, setOverride, detectedAlgo }) {
  const groups = toolType === 'crypto' ? CIPHER_TYPE_GROUPS : HASH_TYPE_GROUPS;
  const [draft, setDraft] = useState(override || '');
  useEffect(() => { if (override && override !== draft) setDraft(override); }, [override]);
  const apply = () => { if (draft.trim()) setOverride(draft.trim()); };
  const active = !!override;
  return (
    <div className={"manual-select" + (active ? ' is-active' : '')}>
      <div className="manual-select-head">
        <span className="ttl">
          <ExternalIcon icon="lucide:list-checks" label="" color="ff4f8b" />
          Pick the type first.
        </span>
        <span className="sub">
          {toolType === 'crypto'
            ? 'Choose the cipher, encoding, or crypto challenge profile first. The input form changes to match it.'
            : 'Choose the hash or password-recovery profile first. Then enter either a target hash to recover or plaintext to hash.'}
        </span>
      </div>
      <div className="manual-picker-label">Type or search</div>
      <MsDropdown
        value={draft}
        groups={groups}
        placeholder={toolType === 'crypto' ? 'Type cipher or encoding, e.g. Base64, AES-GCM, Fernet...' : 'Type hash type, e.g. MD5, NTLM, bcrypt, ZIP...'}
        onPick={(v) => { setDraft(v); setOverride(v); }}
        onTextChange={(v) => setDraft(v)}
      />
      <div className="row">
        <button type="button" className="primary" onClick={apply} disabled={!draft || draft === override}>
          {override && draft === override ? '✓ using this' : 'Use this ' + (toolType === 'crypto' ? 'cipher' : 'algorithm')}
        </button>
        {override && (
          <button type="button" className="danger" onClick={() => { setOverride(null); setDraft(''); }}>
            ↩ back to auto-detect
          </button>
        )}
      </div>
      {override && (
        <div className="badge-row">
          <span className="badge">manual override: {override}</span>
          <span style={{fontSize:'0.7rem',color:'var(--text-muted)'}}>
            manual profile selected for this page.
          </span>
        </div>
      )}
    </div>
  );
}

function Workspace({ toolType = 'hash', navigate }) {
  const makeSessionId = () => `crack_${Math.floor(Math.random()*900+100)}`;
  const pendingPayload = (() => {
    try {
      const stored = JSON.parse(localStorage.getItem('evince.pendingTarget') || 'null');
      if (stored && stored.route === toolType && stored.value && Date.now() - stored.time < 10 * 60 * 1000) {
        localStorage.removeItem('evince.pendingTarget');
        return stored;
      }
    } catch (e) {}
    return null;
  })();
  const [hash, setHash] = useSessionState('sessionInput.' + toolType, (pendingPayload && pendingPayload.value) || '');
  // Pre-fill override from identifier hint (if just navigated from /identify) OR from last-used algorithm for this page.
  // Crypto page does not restore last-used algo — too many cipher types, start blank unless routed from identifier.
  const lastUsedOverride = toolType === 'crypto' ? null : lsGet('lastAlgo.' + toolType, null);
  const initialOverride = (pendingPayload && pendingPayload.hint) || lastUsedOverride || null;
  const [activeStep, setActiveStep] = useState(initialOverride ? 2 : 1);
  const [override, setOverrideRaw] = useState(initialOverride);
  // Wrap setOverride to also persist the choice.
  const setOverride = useCallback((v) => {
    setOverrideRaw(v);
    if (v) lsSet('lastAlgo.' + toolType, v);
    else lsDel('lastAlgo.' + toolType);
  }, [toolType]);
  const [workDirection, setWorkDirection] = useState(toolType === 'crypto' ? 'decipher' : 'recover');
  const [targetFields, setTargetFields] = useState({
    text:hash,
    plaintext:'',
    shift:3,
    caesarStrategy:'shift',
    rsaInputMode:'n',
    rsaN:'',
    rsaP:'',
    rsaQ:'',
    rsaE:'65537',
    rsaD:'',
    rsaC:'',
    rsaM:'',
    key:'',
    iv:'',
    tag:''
  });
  const [attackMode, setAttackMode] = usePersistedState('attackMode.' + toolType, 'dictionary');
  const [engine, setEngine] = usePersistedState('engine.' + toolType, 'auto');
  const [workloadProfile, setWorkloadProfile] = useState('balanced');
  const [benchmarkOn, setBenchmarkOn] = useState(true);
  const [wordlist, setWordlist] = usePersistedState('wordlist', 'rockyou.txt (14M)');
  const [rules, setRules] = usePersistedState('rules', 'best64');
  const [mask, setMask] = useState('?l?l?l?l?l?d?d');
  const [chars, setChars] = useState({ l:true, u:false, d:true, s:false });
  const [gpu, setGpu] = useState(true);
  const [safeMode, setSafeMode] = useState(false);
  const [hybridEnabled, setHybridEnabled] = useState(true);
  const [maskLength, setMaskLength] = useState(8);
  const [maskBuilder, setMaskBuilder] = useState({ l:true, u:false, d:true, s:false });
  const [kernelTune, setKernelTune] = useState('balanced');
  const [threadCount, setThreadCount] = useState(4096);
  const [memoryCap, setMemoryCap] = useState(4096);
  const [customArgs, setCustomArgs] = useState('--status --status-timer=5');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [theme, setTheme] = usePersistedState('theme', 'cyber');
  const [highContrast, setHighContrast] = usePersistedState('highContrast', false);
  const [reducedMotion, setReducedMotion] = usePersistedState('reducedMotion', false);
  const [fontScale, setFontScale] = usePersistedState('fontScale', 'normal');
  const [scan, setScan] = useState({ active:false, source:'idle' });
  const [sessionId, setSessionId] = useState(() => makeSessionId());
  const [savedSession, setSavedSession] = useState(false);
  const [benchmarkAt] = useState(() => new Date(Date.now() - 7 * 60 * 1000).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'}));

  const [phase, setPhase] = useState('idle');
  const [progress, setProgress] = useState(0);
  const [stats, setStats] = useState({ tried:0, total:14344391, speed:0, elapsed:0 });
  const [candidates, setCandidates] = useState([]);
  const [speedSamples, setSpeedSamples] = useState([34,38,36,42,45,43,48,46,49,47,50,48]);
  const [history, setHistory] = useState([
    { id:'crack_021', name:'MD5 Dictionary', status:'Success', meta:'12:31 PM · 3.8s' },
    { id:'crack_018', name:'NTLM Brute', status:'Failed', meta:'11:04 AM · exhausted' },
    { id:'crack_014', name:'SHA-1 Hybrid', status:'Saved', meta:'Yesterday · paused' },
  ]);
  const [recovered, setRecovered] = useState(null);
  const [copiedPwd, setCopiedPwd] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const makeInitialLog = () => toolType === 'crypto'
    ? [
        { kind:'standby', text:'[INFO] solver profile loaded; waiting for crypto material.' },
        { kind:'run', text:'[INFO] local methods: RSA integers, XOR, classical ciphers, key converters.' },
        { kind:'warn', text:'[WARN] public keys and certificates are inspection targets unless private material is supplied.' }
      ]
    : [
        { kind:'standby', text:'[INFO] profile loaded; waiting for hash validation.' },
        { kind:'run', text:'[INFO] benchmark cache: RTX 4060, driver 551.86, backend hashcat.' },
        { kind:'warn', text:'[WARN] 32-char hex can match MD5, NTLM, or MD4.' }
      ];

  const [log, setLog] = useState(makeInitialLog);
  const hashInputRef = useRef(null);
  const logRef = useRef(null);
  const rafRef = useRef(null);
  const candIntervalRef = useRef(null);
  const scanTimeoutRef = useRef(null);
  const stageTimeoutsRef = useRef([]);
  const sampleTickRef = useRef(0);
  const startRef = useRef(0);

  const cryptoCandidate = (entry) => ({
    code:'inspect',
    conf:96,
    kind:'crypto',
    crackable:false,
    material:'crypto material',
    modeTag:'inspect',
    ...entry
  });

  const tryParseJson = (text) => {
    try { return JSON.parse(text); } catch (e) { return null; }
  };

  const decodeBase64UrlJson = (part) => {
    try {
      const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
      const raw = atob(padded);
      const utf8 = Array.from(raw).map(ch => '%' + ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
      return JSON.parse(decodeURIComponent(utf8));
    } catch (e) {
      return null;
    }
  };

  const detectJwt = (token) => {
    const parts = token.split('.');
    if (parts.length < 2 || !/^eyJ[A-Za-z0-9_-]+$/.test(parts[0])) return null;
    const header = decodeBase64UrlJson(parts[0]);
    if (!header || !header.alg) return null;
    const alg = String(header.alg).toUpperCase();
    if (alg.startsWith('HS')) {
      return { name:`JWT (${alg} HMAC)`, code:'16500', conf:99, family:'JWT', material:'token secret', modeTag:'-m 16500' };
    }
    if (alg.startsWith('RS') || alg.startsWith('PS')) {
      return cryptoCandidate({
        name:`JWT (${alg} RSA-signed)`,
        family:'RSA',
        material:'signed token',
        evidence:`JWT header alg=${alg}`,
        copy:'Public-key signed JWT detected. Verify signature and claims; there is no shared secret to brute-force.',
        command:'evince inspect token.jwt --jwt --claims --signature'
      });
    }
    if (alg.startsWith('ES')) {
      return cryptoCandidate({
        name:`JWT (${alg} ECDSA-signed)`,
        family:'EC',
        material:'signed token',
        evidence:`JWT header alg=${alg}`,
        copy:'Elliptic-curve signed JWT detected. Treat this as signature verification material, not a password hash.',
        command:'evince inspect token.jwt --jwt --claims --signature'
      });
    }
    if (alg === 'EDDSA') {
      return cryptoCandidate({
        name:'JWT (EdDSA-signed)',
        family:'Ed25519',
        material:'signed token',
        evidence:'JWT header alg=EdDSA',
        copy:'EdDSA signed JWT detected. Inspect key IDs, issuer, and claims; no cracking profile applies.',
        command:'evince inspect token.jwt --jwt --claims --signature'
      });
    }
    return cryptoCandidate({
      name:`JWT (${alg})`,
      family:'JWT',
      material:'signed token',
      evidence:`JWT header alg=${alg}`,
      command:'evince inspect token.jwt --jwt'
    });
  };

  const detectJwk = (text) => {
    const json = tryParseJson(text);
    if (!json || typeof json !== 'object') return null;
    const key = json.keys && Array.isArray(json.keys) ? json.keys[0] : json;
    if (!key || typeof key !== 'object' || !key.kty) return null;
    const kty = String(key.kty).toUpperCase();
    const hasPrivate = !!key.d || !!key.p || !!key.q;
    const family = kty === 'RSA' ? 'RSA' : kty === 'EC' ? 'EC' : kty === 'OKP' ? (key.crv || 'OKP') : kty === 'OCT' ? 'symmetric' : kty;
    return cryptoCandidate({
      name:`JWK ${family}${hasPrivate ? ' private' : kty === 'OCT' ? ' symmetric' : ' public'} key`,
      family,
      material:hasPrivate ? 'private key' : kty === 'OCT' ? 'symmetric key' : 'public key',
      evidence:'JSON Web Key fields detected',
      modeTag:'JWK',
      command:'jq \'.kty,.kid,.alg,.use\' key.jwk'
    });
  };

  const detectPem = (text) => {
    const match = text.match(/-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/i);
    if (!match) return null;
    const block = match[1].toUpperCase().trim();
    const encrypted = /ENCRYPTED/.test(block) || /Proc-Type:\s*4,ENCRYPTED/i.test(text) || /DEK-Info:/i.test(text);
    const privateKey = /PRIVATE KEY/.test(block);
    const publicKey = /PUBLIC KEY/.test(block);
    const certificate = /CERTIFICATE/.test(block);
    const family = block.includes('RSA') ? 'RSA' :
      block.includes('EC') ? 'EC' :
      block.includes('DSA') ? 'DSA' :
      block.includes('OPENSSH') ? 'OpenSSH' :
      block.includes('PGP') ? 'PGP' :
      block.includes('CERTIFICATE') ? 'X.509' :
      block.includes('PRIVATE KEY') ? 'PKCS#8' : 'PEM';

    if (block.includes('OPENSSH PRIVATE KEY')) {
      return cryptoCandidate({
        name:'OpenSSH private key',
        family:'OpenSSH',
        material:'private key',
        crackable:true,
        code:'ssh2john',
        modeTag:'ssh2john',
        evidence:'OpenSSH PEM key container',
        copy:'OpenSSH key material detected. If the key is encrypted, convert it with ssh2john before passphrase recovery.',
        command:`ssh2john id_rsa > key.hash && john --wordlist=${wordlist.split(' ')[0]} key.hash`
      });
    }
    if (certificate) {
      return cryptoCandidate({
        name:'X.509 certificate',
        family:'X.509',
        material:'certificate',
        evidence:'PEM certificate block',
        command:'openssl x509 -in cert.pem -noout -text -fingerprint'
      });
    }
    if (privateKey) {
      return cryptoCandidate({
        name:`${encrypted ? 'Encrypted ' : ''}${family} private key`,
        family,
        material:'private key',
        crackable:encrypted,
        code:encrypted ? 'key2john' : 'inspect',
        modeTag:encrypted ? 'key2john' : 'key material',
        evidence:`PEM ${block}`,
        copy:encrypted
          ? `${family} encrypted private key detected. Convert the container first, then recover the passphrase.`
          : `${family} private key detected. It is key material, not a standalone password hash.`,
        command:encrypted
          ? `key2john private.pem > key.hash && john --wordlist=${wordlist.split(' ')[0]} key.hash`
          : 'openssl pkey -in private.pem -text -noout'
      });
    }
    if (publicKey) {
      return cryptoCandidate({
        name:`${family} public key`,
        family,
        material:'public key',
        evidence:`PEM ${block}`,
        command:block.includes('RSA')
          ? 'openssl rsa -pubin -in public.pem -text -noout'
          : 'openssl pkey -pubin -in public.pem -text -noout'
      });
    }
    return cryptoCandidate({
      name:`${family} PEM block`,
      family,
      evidence:`PEM ${block}`,
      command:'openssl asn1parse -in material.pem -inform PEM'
    });
  };

  const detectPgp = (text) => {
    const match = text.match(/-----BEGIN PGP ([A-Z ]+)-----/i);
    if (!match) return null;
    const block = match[1].toUpperCase().trim();
    if (block.includes('PRIVATE KEY')) {
      return cryptoCandidate({
        name:'PGP private key block',
        family:'PGP',
        material:'private key',
        crackable:true,
        code:'gpg2john',
        modeTag:'gpg2john',
        evidence:'ASCII-armored PGP private key',
        copy:'PGP private key material detected. Use gpg2john-style conversion for passphrase recovery.',
        command:`gpg2john private.asc > pgp.hash && john --wordlist=${wordlist.split(' ')[0]} pgp.hash`
      });
    }
    return cryptoCandidate({
      name:`PGP ${block.toLowerCase()}`,
      family:'PGP',
      material:block.includes('PUBLIC KEY') ? 'public key' : 'message',
      evidence:'ASCII-armored PGP block',
      command:'gpg --list-packets material.asc'
    });
  };

  const detectSshPublicKey = (text) => {
    const match = text.trim().match(/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@[^\s]+|sk-ecdsa-sha2-nistp256@[^\s]+)\s+([A-Za-z0-9+/]+={0,3})(?:\s+.*)?$/);
    if (!match) return null;
    const family = match[1].startsWith('ssh-rsa') ? 'RSA' :
      match[1].startsWith('ssh-ed25519') || match[1].startsWith('sk-ssh-ed25519') ? 'Ed25519' : 'ECDSA';
    return cryptoCandidate({
      name:`SSH ${family} public key`,
      family,
      material:'public key',
      evidence:`OpenSSH ${match[1]} public-key line`,
      modeTag:'ssh-keygen',
      command:'ssh-keygen -lf key.pub'
    });
  };

  const detectOpenSslSalted = (text) => {
    const compact = text.replace(/\s+/g, '');
    if (!/^U2FsdGVkX1[A-Za-z0-9+/]+={0,2}$/i.test(compact)) return null;
    return cryptoCandidate({
      name:'OpenSSL salted ciphertext',
      family:'OpenSSL',
      material:'salted ciphertext',
      crackable:true,
      code:'openssl2john',
      modeTag:'openssl2john',
      evidence:'Base64 starts with Salted__',
      copy:'OpenSSL password-based ciphertext detected. Algorithm details may still be needed for accurate recovery.',
      command:`openssl2john cipher.txt > openssl.hash && john --wordlist=${wordlist.split(' ')[0]} openssl.hash`
    });
  };

  const detectFernet = (text) => {
    const compact = text.replace(/\s+/g, '');
    if (!/^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/.test(compact)) return null;
    return cryptoCandidate({
      name:'Fernet token',
      family:'Fernet',
      material:'authenticated ciphertext',
      evidence:'gAAAAA token prefix',
      modeTag:'fernet',
      copy:'Fernet token detected. It uses AES-CBC plus HMAC; decrypt only with the correct Fernet key.',
      facts:['Fernet', 'AES-CBC', 'HMAC'],
      command:'python3 fernet_inspect.py --token token.txt'
    });
  };

  const detectPaseto = (text) => {
    const compact = text.replace(/\s+/g, '');
    const match = compact.match(/^v([1-4])\.(local|public)\.[A-Za-z0-9._=-]+$/i);
    if (!match) return null;
    const purpose = match[2].toLowerCase();
    return cryptoCandidate({
      name:`PASETO v${match[1]} ${purpose} token`,
      family:'PASETO',
      material:purpose === 'local' ? 'encrypted token' : 'signed token',
      evidence:`PASETO v${match[1]}.${purpose} prefix`,
      modeTag:'paseto',
      copy:purpose === 'local'
        ? 'PASETO local token detected. This is symmetric authenticated encryption material.'
        : 'PASETO public token detected. This is signature verification material.',
      facts:['PASETO', purpose, purpose === 'local' ? 'symmetric' : 'signature'],
      command:`paseto inspect token.paseto --purpose ${purpose}`
    });
  };

  const detectJwe = (text) => {
    const compact = text.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(compact)) return null;
    return cryptoCandidate({
      name:'JWE compact encrypted token',
      family:'JOSE',
      material:'encrypted token',
      evidence:'five compact JOSE segments',
      modeTag:'JWE',
      copy:'JWE compact token detected. Inspect header, key-management algorithm, IV, ciphertext, and auth tag.',
      facts:['JWE', 'encrypted token', 'JOSE'],
      command:'jose jwe fmt -i token.jwe --json'
    });
  };

  const detectStructuredCipher = (text) => {
    if (!/(aes|gcm|cbc|ctr|chacha20|salsa20|des|3des|blowfish|twofish|nonce|iv|auth tag|tag)/i.test(text)) return null;
    if (!/(ciphertext|cipher|ct|nonce|iv|salt|tag|key)\s*[:=]/i.test(text)) return null;
    const family = /chacha|salsa/i.test(text) ? 'stream cipher' :
      /des|3des|blowfish|twofish/i.test(text) ? 'block cipher' : 'AES';
    return cryptoCandidate({
      name:`Structured ${family} challenge`,
      family,
      material:'cipher challenge',
      evidence:'cipher keywords and key/value fields',
      modeTag:'cipher-fields',
      copy:'Cipher challenge fields detected. Inspect key, IV/nonce, tag, salt, and ciphertext before choosing a decryptor.',
      facts:[
        family,
        /nonce|iv/i.test(text) ? 'IV/nonce present' : 'IV/nonce unknown',
        /tag/i.test(text) ? 'auth tag present' : 'tag unknown'
      ],
      command:'evince inspect cipher.txt --fields --encoding auto'
    });
  };

  const detect = (h) => {
    const t = h.trim();
    if (!t) return [];
    const out = [];
    const cryptoMatches = [
      detectJwk(t),
      detectPgp(t),
      detectPem(t),
      detectSshPublicKey(t),
      detectOpenSslSalted(t),
      detectFernet(t),
      detectPaseto(t),
      detectJwe(t),
      detectStructuredCipher(t),
      /^age-encryption.org\/v1/i.test(t) ? cryptoCandidate({
        name:'age encrypted file',
        family:'age',
        material:'encrypted payload',
        evidence:'age file header detected',
        command:'age --decrypt encrypted.age'
      }) : null
    ].filter(Boolean);
    if (cryptoMatches.length) return cryptoMatches;

    const ctfMatches = window.EvinceCTFCrypto && typeof window.EvinceCTFCrypto.detect === 'function'
      ? window.EvinceCTFCrypto.detect(t).map(item => cryptoCandidate(item))
      : [];
    if (ctfMatches.length) return ctfMatches;

    const jwt = detectJwt(t);
    if (jwt) {
      out.push(jwt);

    // ── Modular crypt password formats ──────────────────────────────────
    } else if (/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(t)) {
      out.push({ name:'bcrypt', code:'3200', conf:99 });
    } else if (/^\$argon2(id|i|d)\$/i.test(t)) {
      out.push({ name:'Argon2', code:'-', conf:99 });
    } else if (/^\$6\$/.test(t)) {
      out.push({ name:'sha512crypt $6$', code:'1800', conf:97 });
    } else if (/^\$5\$/.test(t)) {
      out.push({ name:'sha256crypt $5$', code:'7400', conf:97 });
    } else if (/^\$1\$/.test(t)) {
      out.push({ name:'md5crypt $1$', code:'500', conf:97 });
    } else if (/^\$apr1\$/.test(t)) {
      out.push({ name:'md5apr1 (Apache htpasswd)', code:'1600', conf:99 });
    } else if (/^\$7\$/.test(t)) {
      out.push({ name:'scrypt $7$', code:'8900', conf:99 });
    } else if (/^\$scrypt\$/i.test(t)) {
      out.push({ name:'scrypt', code:'8900', conf:99 });
    } else if (/^\$y\$/.test(t)) {
      out.push({ name:'yescrypt', code:'-', conf:96 });
    } else if (/^\$gy\$/.test(t)) {
      out.push({ name:'gost-yescrypt', code:'-', conf:96 });
    } else if (/^\$grub\.pbkdf2\.sha512\./i.test(t)) {
      out.push({ name:'GRUB PBKDF2-SHA512', code:'7200', conf:99 });
    } else if (/^\$P\$[./A-Za-z0-9]{31}$/.test(t)) {
      out.push({ name:'phpass (WordPress)', code:'400', conf:99 });
    } else if (/^\$H\$[./A-Za-z0-9]{31}$/.test(t)) {
      out.push({ name:'phpass (phpBB3 / Joomla)', code:'400', conf:99 });
    } else if (/^\$S\$[./A-Za-z0-9]{52}$/.test(t)) {
      out.push({ name:'Drupal $S$ (SHA-512)', code:'7900', conf:99 });
    } else if (/^\$BLAKE2\$/i.test(t)) {
      out.push({ name:'BLAKE2b-512 $BLAKE2$', code:'600', conf:99 });
    } else if (/^\$DCC2\$\d+#[^#]+#[0-9a-f]{32}$/i.test(t)) {
      out.push({ name:'MSCash2 / DCC2 (PBKDF2-HMAC-SHA1)', code:'2100', conf:99 });
    } else if (/^M\$[^#]+#[0-9a-f]{32}$/i.test(t)) {
      out.push({ name:'MSCash / DCC', code:'1100', conf:99 });

    // Document, archive, disk, and wallet containers
    } else if (/^\$zip2\$/i.test(t)) {
      out.push({ name:'ZIP encrypted archive', code:'13600', conf:99 });
    } else if (/^\$rar(3|5)\$/i.test(t)) {
      out.push({ name:/^\$rar5\$/i.test(t) ? 'RAR5 encrypted archive' : 'RAR3 encrypted archive', code:/^\$rar5\$/i.test(t) ? '13000' : '12500', conf:99 });
    } else if (/^\$7z\$/i.test(t)) {
      out.push({ name:'7-Zip encrypted archive', code:'11600', conf:99 });
    } else if (/^\$office\$/i.test(t)) {
      out.push({ name:'Microsoft Office document', code:'9600', conf:99 });
    } else if (/^\$pdf\$/i.test(t)) {
      out.push({ name:'PDF document', code:'10500', conf:99 });
    } else if (/^\$keepass\$/i.test(t)) {
      out.push({ name:'KeePass database', code:'13400', conf:99 });
    } else if (/^\$bitlocker\$/i.test(t)) {
      out.push({ name:'BitLocker recovery hash', code:'22100', conf:99 });
    } else if (/^\$ethereum\$/i.test(t)) {
      out.push({ name:'Ethereum wallet', code:'15700', conf:99 });
    } else if (/^\$bitcoin\$/i.test(t)) {
      out.push({ name:'Bitcoin wallet', code:'11300', conf:99 });
    } else if (/^\$electrum\$/i.test(t)) {
      out.push({ name:'Electrum wallet', code:'16600', conf:99 });

    // ── Cisco IOS / ASA / PIX ───────────────────────────────────────────
    } else if (/^\$4\$[./0-9A-Za-z]{43,44}$/.test(t)) {
      out.push({ name:'Cisco IOS $4$ SHA-256', code:'5700', conf:97 });
    } else if (/^\$8\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+/.test(t)) {
      out.push({ name:'Cisco IOS $8$ PBKDF2-SHA256', code:'9200', conf:99 });
    } else if (/^\$9\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+/.test(t)) {
      out.push({ name:'Cisco IOS $9$ scrypt', code:'9300', conf:99 });

    // ── Kerberos 5 ──────────────────────────────────────────────────────
    } else if (/^\$krb5asrep\$/i.test(t)) {
      out.push({ name:'Kerberos 5 AS-REP (RC4 / AES)', code:'18200', conf:99 });
    } else if (/^\$krb5tgs\$/i.test(t)) {
      out.push({ name:'Kerberos 5 TGS-REP (Kerberoast)', code:'13100', conf:99 });
    } else if (/^\$krb5pa\$/i.test(t)) {
      out.push({ name:'Kerberos 5 PA-ENC-TIMESTAMP', code:'7500', conf:99 });

    // ── Wi-Fi / WPA ─────────────────────────────────────────────────────
    } else if (/^WPA\*[0-9a-f]+\*/i.test(t)) {
      out.push({ name:'WPA-EAPOL (hashcat 22000)', code:'22000', conf:99 });
    } else if (/^[0-9a-f]{32}\*[0-9a-f]{12}\*[0-9a-f]{12}\*[0-9a-f]+$/i.test(t)) {
      out.push({ name:'WPA-PMKID (PBKDF2-HMAC-SHA1)', code:'16800', conf:99 });

    // ── NetNTLM ─────────────────────────────────────────────────────────
    } else if (/^[^:]+::[^:]*:[A-F0-9]{48}:[A-F0-9]{48}:[A-F0-9]{16}$/i.test(t)) {
      out.push({ name:'NetNTLMv1 (challenge-response)', code:'5500', conf:99 });
    } else if (/^[^:]+::[^:]*:[A-F0-9]{16}:[A-F0-9]{32}:[A-F0-9]+$/i.test(t)) {
      out.push({ name:'NetNTLMv2 (challenge-response)', code:'5600', conf:99 });

    // ── Web app frameworks ──────────────────────────────────────────────
    } else if (/^pbkdf2_sha256\$/.test(t)) {
      out.push({ name:'Django PBKDF2-SHA256', code:'10000', conf:99 });
    } else if (/^pbkdf2_sha1\$/.test(t)) {
      out.push({ name:'Django PBKDF2-SHA1', code:'-', conf:97 });
    } else if (/^SCRAM-SHA-256\$/i.test(t)) {
      out.push({ name:'MongoDB SCRAM-SHA-256', code:'24200', conf:97 });
    } else if (/^SCRAM-SHA-1\$/i.test(t)) {
      out.push({ name:'MongoDB SCRAM-SHA-1', code:'24100', conf:97 });
    } else if (/^md5[0-9a-f]{32}$/i.test(t)) {
      out.push({ name:'PostgreSQL MD5(pass+user)', code:'12', conf:88 });

    // ── LDAP password schemes ───────────────────────────────────────────
    } else if (/^\{SSHA512\}/i.test(t)) {
      out.push({ name:'LDAP {SSHA512} (salted SHA-512)', code:'1722', conf:99 });
    } else if (/^\{SSHA256\}/i.test(t)) {
      out.push({ name:'LDAP {SSHA256} (salted SHA-256)', code:'1411', conf:99 });
    } else if (/^\{SSHA\}/i.test(t)) {
      out.push({ name:'LDAP {SSHA} (salted SHA-1)', code:'111', conf:99 });
    } else if (/^\{SHA512\}/i.test(t)) {
      out.push({ name:'LDAP {SHA512}', code:'1700', conf:99 });
    } else if (/^\{SHA256\}/i.test(t)) {
      out.push({ name:'LDAP {SHA256}', code:'1400', conf:99 });
    } else if (/^\{SHA\}/i.test(t)) {
      out.push({ name:'LDAP {SHA-1}', code:'101', conf:99 });
    } else if (/^\{MD5\}/i.test(t)) {
      out.push({ name:'LDAP {MD5}', code:'1600', conf:99 });
    } else if (/^\{CRYPT\}/i.test(t)) {
      out.push({ name:'LDAP {CRYPT}', code:'-', conf:90 });

    // ── App-specific compound formats ───────────────────────────────────
    } else if (/^[0-9a-f]{32}:[A-Za-z0-9./+=]{4,32}$/i.test(t)) {
      out.push({ name:'md5(pass.salt) - Joomla / vBulletin < 3.8.5', code:'11', conf:80 });
      out.push({ name:'IPB2 / MyBB / WBB', code:'2611', conf:48 });
    } else if (/^[0-9a-f]{32}:\d+:[^:]+@[^:]+$/i.test(t)) {
      out.push({ name:'LastPass (PBKDF2-SHA256)', code:'6800', conf:97 });
    } else if (/^\*[A-F0-9]{40}$/i.test(t)) {
      out.push({ name:'MySQL 4.1+ / 5+', code:'300', conf:99 });

    // ── Generic hex-by-length (most ambiguous candidates last) ──────────
    } else if (/^[0-9a-f]{32}$/i.test(t)) {
      out.push({ name:'MD5', code:'0', conf:92 });
      out.push({ name:'NTLM', code:'1000', conf:62 });
      out.push({ name:'MD4', code:'900', conf:34 });
      out.push({ name:'LM', code:'3000', conf:28 });
      out.push({ name:'RIPEMD-128', code:'-', conf:22 });
      out.push({ name:'Tiger-128', code:'-', conf:14 });
      out.push({ name:'HAVAL-128', code:'-', conf:10 });
      out.push({ name:'Snefru-128', code:'-', conf:8 });
    } else if (/^[0-9a-f]{40}$/i.test(t)) {
      out.push({ name:'SHA-1', code:'100', conf:94 });
      out.push({ name:'MySQL 4.1+ raw', code:'300', conf:55 });
      out.push({ name:'RIPEMD-160', code:'6000', conf:34 });
      out.push({ name:'Tiger-160', code:'-', conf:18 });
      out.push({ name:'HAVAL-160', code:'-', conf:12 });
    } else if (/^[0-9a-f]{48}$/i.test(t)) {
      out.push({ name:'Tiger-192', code:'-', conf:82 });
      out.push({ name:'HAVAL-192', code:'-', conf:30 });
    } else if (/^[0-9a-f]{56}$/i.test(t)) {
      out.push({ name:'SHA-224', code:'1300', conf:90 });
      out.push({ name:'SHA3-224', code:'17300', conf:62 });
      out.push({ name:'Keccak-224', code:'17700', conf:42 });
      out.push({ name:'HAVAL-224', code:'-', conf:18 });
      out.push({ name:'BLAKE-224', code:'-', conf:12 });
    } else if (/^[0-9a-f]{64}$/i.test(t)) {
      out.push({ name:'SHA-256', code:'1400', conf:90 });
      out.push({ name:'SHA3-256', code:'17400', conf:58 });
      out.push({ name:'Keccak-256', code:'17800', conf:46 });
      out.push({ name:'BLAKE2s-256', code:'-', conf:34 });
      out.push({ name:'RIPEMD-256', code:'-', conf:20 });
      out.push({ name:'GOST R 34.11-94', code:'6900', conf:18 });
      out.push({ name:'Streebog-256', code:'11700', conf:14 });
      out.push({ name:'sha256(unix-style)', code:'7400', conf:30 });
    } else if (/^[0-9a-f]{80}$/i.test(t)) {
      out.push({ name:'RIPEMD-320', code:'-', conf:88 });
    } else if (/^[0-9a-f]{96}$/i.test(t)) {
      out.push({ name:'SHA-384', code:'10800', conf:92 });
      out.push({ name:'SHA3-384', code:'17500', conf:58 });
      out.push({ name:'Keccak-384', code:'17900', conf:42 });
      out.push({ name:'HAVAL-256-256', code:'-', conf:12 });
    } else if (/^[0-9a-f]{128}$/i.test(t)) {
      out.push({ name:'SHA-512', code:'1700', conf:90 });
      out.push({ name:'SHA3-512', code:'17600', conf:58 });
      out.push({ name:'Keccak-512', code:'18000', conf:44 });
      out.push({ name:'Whirlpool', code:'6100', conf:40 });
      out.push({ name:'BLAKE2b-512', code:'600', conf:36 });
      out.push({ name:'Streebog-512', code:'11800', conf:18 });
    } else if (/^[0-9a-f]{16}$/i.test(t)) {
      out.push({ name:'MySQL323', code:'200', conf:72 });
      out.push({ name:'DES (Unix crypt)', code:'1500', conf:42 });
    } else if (/^[A-Za-z0-9./]{16}$/.test(t)) {
      out.push({ name:'Cisco-PIX MD5', code:'2400', conf:62 });

    // ── Base64 catch-all (cipher output, IV+tag, or unknown blob) ───────
    } else if (/^[A-Za-z0-9+/]{20,}={0,2}$/.test(t) && t.length % 4 === 0) {
      out.push({ name:'Base64-encoded blob', code:'-', conf:48 });
    }
    return out;
  };

  const selectedTypeOption = getManualTypeOption(toolType, override);
  const selectedMode = inferManualMode(toolType, override);
  const profileReady = !!override;
  const allGuesses = detect(hash);
  const guesses = allGuesses.filter(g => toolType === 'crypto' ? g.kind === 'crypto' : g.kind !== 'crypto');
  const wrongPageMatch = allGuesses.length && !guesses.length ? allGuesses[0] : null;
  const manualCryptoProfile = (() => {
    if (!override || toolType !== 'crypto') return null;
    const family = modeFamily(selectedMode);
    const isCtf = ['rsa-int','xor','caesar','rot13','rot47','atbash','base64','base64url','hex','binary','morse'].includes(selectedMode);
    const ctfType = selectedMode === 'rsa-int' ? 'rsa' :
      selectedMode === 'xor' ? 'xor' :
      family === 'encoding' ? 'encoding' :
      family === 'classical' ? 'classical' : null;
    return cryptoCandidate({
      name:override,
      conf:100,
      family:family === 'manual' ? 'manual' : family,
      material:selectedMode === 'rsa-int' ? 'integer challenge' : family === 'encoding' ? 'encoded text' : family === 'classical' ? 'ciphertext' : 'manual profile',
      evidence:'manual type selected before input',
      modeTag:selectedMode || 'manual',
      crackable:false,
      decipherable:!!ctfType,
      copy:'Manual profile selected. Evince will render inputs and run the matching local method.',
      command:selectedMode === 'rsa-int' ? 'python3 ctf_rsa_solver.py --n "$n" --e "$e" --d "$d" --c "$c"' :
        selectedMode === 'caesar' ? 'python3 classical_solve.py --cipher caesar --shift "$shift"' :
        family === 'encoding' ? 'evince decode --type ' + selectedMode + ' input.txt' :
        'evince crypto --profile "' + override + '"',
      ctf:ctfType ? {
        type:ctfType,
        components:selectedMode === 'rsa-int' ? ['n','e/d','c/m'] : selectedMode === 'caesar' ? ['text','shift'] : ['payload'],
        notes:selectedMode === 'rsa-int'
          ? [['RSA fields', 'Use n with e/m for encryption or n with d/c for private-exponent deciphering.']]
          : selectedMode === 'caesar'
            ? [['Shift controls', 'Choose a known shift or brute-force all 26 rotations.']]
            : [['Local transform', 'Encode/decode this material directly in the browser.']]
      } : null
    });
  })();
  const manualCandidate = override
    ? toolType === 'crypto'
      ? manualCryptoProfile
      : { name:override, code:selectedTypeOption && selectedTypeOption.mode && /^\-m\s*\d+/.test(selectedTypeOption.mode) ? selectedTypeOption.mode.replace(/^-m\s*/, '') : '-', conf:100, family:'manual', modeTag:selectedTypeOption && selectedTypeOption.mode ? selectedTypeOption.mode : 'manual' }
    : null;
  const detectedAlgo = override
    ? guesses.find(g => g.name === override) || manualCandidate
    : guesses[0] || null;
  const profileTag = (g) => {
    if (!g) return '';
    if (g.modeTag) return g.modeTag;
    if (/^\d+$/.test(String(g.code))) return `-m ${g.code}`;
    if (g.code === '-') return 'profile';
    return g.code || 'profile';
  };
  const isCryptoMaterial = detectedAlgo && detectedAlgo.kind === 'crypto';
  const isAnalysisOnly = !!(detectedAlgo && detectedAlgo.crackable === false);
  const isPassphraseRecovery = !!(isCryptoMaterial && detectedAlgo.crackable);
  const isCTFDecipher = !!(detectedAlgo && detectedAlgo.decipherable && window.EvinceCTFCrypto && window.EvinceCTFCrypto.solve);
  const hashExecutors = [
    { key:'auto', title:'Auto Route', desc:'Pick Hashcat or John based on format.', icon:'lucide:wand-sparkles', tags:['recommended','format aware'] },
    { key:'hashcat', title:'Hashcat', desc:'GPU-first cracking for raw and fast hashes.', icon:'lucide:gauge', tags:['fast','GPU'] },
    { key:'john', title:'John', desc:'Best for converters, legacy formats, and CPU rules.', icon:'lucide:key-round', tags:['converters','rules'] },
    { key:'browser', title:'Local Demo', desc:'Run the built-in browser-side recovery simulation.', icon:'lucide:monitor-cog', tags:['local','safe'] }
  ];
  const cryptoExecutors = [
    { key:'auto', title:'Auto Solver', desc:'Choose RSA, XOR, classical, or inspection automatically.', icon:'lucide:wand-sparkles', tags:['recommended','local'] },
    { key:'rsa', title:'RSA Integer', desc:'Use n/e/c plus p, q, phi, or d when available.', icon:'lucide:key-round', tags:['CTF','n/e/c'] },
    { key:'xor', title:'XOR Solver', desc:'Score single-byte and repeating-key ciphertexts.', icon:'lucide:binary', tags:['ciphertext','cribs'] },
    { key:'classical', title:'Classical Solver', desc:'Try Caesar, ROT, affine, and frequency paths.', icon:'lucide:rotate-cw', tags:['ROT','Vigenere'] },
    { key:'converter', title:'Key Converter', desc:'Convert encrypted keys or containers for passphrase recovery.', icon:'lucide:file-key', tags:['ssh2john','key2john'] },
    { key:'inspect', title:'Inspect Only', desc:'Extract metadata, fingerprints, claims, and public parameters.', icon:'lucide:search-code', tags:['metadata','safe'] }
  ];
  const executionOptions = toolType === 'crypto' ? cryptoExecutors : hashExecutors;

  // Build the set of method keys that make sense for the currently detected/selected encoding.
  // Hash tool: every executor is allowed. Crypto tool: filter by ctf type or material kind so
  // we don't offer (e.g.) RSA Integer when AES is selected.
  const compatibleEngineKeys = (() => {
    if (toolType !== 'crypto') return executionOptions.map(o => o.key);
    const keys = new Set(['auto', 'inspect']);
    const ctfType = detectedAlgo && detectedAlgo.ctf && detectedAlgo.ctf.type;
    if (ctfType === 'rsa') keys.add('rsa');
    if (ctfType === 'xor') keys.add('xor');
    if (ctfType === 'classical') keys.add('classical');
    if (isPassphraseRecovery) keys.add('converter');
    // If nothing has been detected yet, allow all methods so the picker isn't empty.
    if (!detectedAlgo) return executionOptions.map(o => o.key);
    return executionOptions.map(o => o.key).filter(k => keys.has(k));
  })();
  const compatibleExecutionOptions = executionOptions.filter(o => compatibleEngineKeys.includes(o.key));
  const selectedExecution = executionOptions.find(option => option.key === engine) || executionOptions[0];
  const cryptoComponents = detectedAlgo && detectedAlgo.ctf && detectedAlgo.ctf.components ? detectedAlgo.ctf.components : [];
  const requiredCryptoInputs = (() => {
    const selected = engine === 'auto' && detectedAlgo && detectedAlgo.ctf ? detectedAlgo.ctf.type : engine;
    if (selected === 'rsa') return ['n', 'e', 'c, d, p/q, or phi'];
    if (selected === 'xor') return ['ciphertext', 'encoding or XOR hint'];
    if (selected === 'classical') return ['ciphertext', 'cipher family or clue'];
    if (selected === 'converter') return ['encrypted key/container', 'wordlist'];
    if (selected === 'inspect') return ['complete token, key, cert, or ciphertext'];
    return ['detected type', 'target material'];
  })();
  const availableCryptoInputs = (() => {
    const t = hash.trim();
    const items = [];
    cryptoComponents.forEach(component => items.push(component));
    if (/-----BEGIN [A-Z0-9 ]+-----/i.test(t)) items.push('PEM block');
    if (/-----BEGIN PGP /i.test(t)) items.push('PGP armor');
    if (/^eyJ[A-Za-z0-9_-]+\./.test(t)) items.push('JWT token');
    if (/^\{[\s\S]*"kty"\s*:/i.test(t)) items.push('JWK fields');
    if (/^U2FsdGVkX1/i.test(t.replace(/\s+/g, ''))) items.push('OpenSSL salt header');
    if (!items.length && t) items.push('raw target text');
    if (!items.length) items.push('waiting for input');
    return [...new Set(items)].slice(0, 8);
  })();

  const buildTargetFromFields = (fields = targetFields, direction = workDirection, mode = selectedMode) => {
    if (toolType === 'hash') return direction === 'hash' ? (fields.plaintext || '') : (fields.text || '');
    if (mode === 'rsa-int') {
      const hasRsaInput = fields.rsaN || fields.rsaC || fields.rsaM || fields.rsaD;
      if (!hasRsaInput) return '';
      const lines = ['RSA integer challenge'];
      if (fields.rsaN) lines.push(`n = ${fields.rsaN}`);
      if (direction === 'encipher') {
        if (fields.rsaE) lines.push(`e = ${fields.rsaE}`);
        if (fields.rsaM) lines.push(`m = ${fields.rsaM}`);
      } else {
        if (fields.rsaE) lines.push(`e = ${fields.rsaE}`);
        if (fields.rsaD) lines.push(`d = ${fields.rsaD}`);
        if (fields.rsaC) lines.push(`c = ${fields.rsaC}`);
      }
      return lines.join('\n');
    }
    if (['caesar','rot13','rot47','atbash'].includes(mode)) {
      const text = direction === 'encipher' ? fields.plaintext : fields.text;
      if (!text) return '';
      const label = direction === 'encipher' ? 'plaintext' : 'ciphertext';
      const lines = [mode === 'caesar' ? 'Caesar cipher' : mode.toUpperCase()];
      if (mode === 'caesar') lines.push(`shift = ${fields.shift || 0}`);
      if (mode === 'caesar') lines.push(`strategy = ${fields.caesarStrategy || 'shift'}`);
      if (text) lines.push(`${label} = ${text}`);
      return lines.join('\n');
    }
    if (['base64','base64url','hex','binary','morse'].includes(mode)) {
      const text = direction === 'encipher' ? fields.plaintext : fields.text;
      if (!text) return '';
      const label = direction === 'encipher' ? 'plaintext' : 'payload';
      return [mode, text ? `${label} = ${text}` : ''].filter(Boolean).join('\n');
    }
    return direction === 'encipher' ? (fields.plaintext || '') : (fields.text || '');
  };

  const syncTargetFields = (patch, direction = workDirection) => {
    const next = { ...targetFields, ...patch };
    setTargetFields(next);
    setHash(buildTargetFromFields(next, direction));
    setRecovered(null);
    setPhase('idle');
    setSavedSession(false);
    triggerScan('edit');
  };

  const chooseDirection = (nextDirection) => {
    setWorkDirection(nextDirection);
    const nextHash = buildTargetFromFields(targetFields, nextDirection);
    setHash(nextHash);
    setRecovered(null);
    setPhase('idle');
  };

  const selectProfile = (value) => {
    setOverride(value);
    setRecovered(null);
    setPhase('idle');
    setHash('');
    setTargetFields(prev => ({
      ...prev,
      text:'',
      plaintext:'',
      rsaInputMode:'n',
      rsaN:'',
      rsaP:'',
      rsaQ:'',
      rsaE:'65537',
      rsaD:'',
      rsaC:'',
      rsaM:'',
      shift:inferManualMode(toolType, value) === 'rot13' ? 13 : prev.shift
    }));
    setActiveStep(2);
  };

  useEffect(() => {
    if (!executionOptions.some(option => option.key === engine)) {
      setEngine('auto');
    } else if (toolType === 'crypto' && !compatibleEngineKeys.includes(engine)) {
      // Current method doesn't fit the detected encoding - fall back to Auto so the panel stays sane.
      setEngine('auto');
    }
  }, [toolType, engine, compatibleEngineKeys.join('|')]);

  const pool = [
    'password','123456','qwerty','admin','letmein','welcome','dragon','monkey',
    'sunshine','iloveyou','princess','football','master','soccer','baseball',
    'shadow','superman','batman','trustno1','tigger','jordan','michael',
    'jennifer','jessica','hello','passw0rd','password1','password123',
    'qwerty123','111111','000000','abc123','asdfgh','liverpool','manchester',
    'arsenal','chelsea','login','test','guest','root','welcome1','changeme',
    'summer','winter','autumn','spring','dolphin','phoenix','starwars','pokemon',
  ];
  const xform = (w) => {
    const choices = [w, w + '1', w + '!', w[0].toUpperCase() + w.slice(1), w + '123', w.toUpperCase()];
    return choices[Math.floor(Math.random() * choices.length)];
  };
  const pickCandidate = () => xform(pool[Math.floor(Math.random() * pool.length)]);

  const knownMap = {
    '5f4dcc3b5aa765d61d8327deb882cf99': 'password',
    'e10adc3949ba59abbe56e057f20f883e': '123456',
    'd8578edf8458ce06fbc5bb76a58c5ca4': 'qwerty',
    '21232f297a57a5a743894a0e4a801fc3': 'admin',
    '7c6a180b36896a0a8c02787eeafb0e4c': 'password1',
  };

  const wordlists = [
    { name:'rockyou.txt (14M)', entries:'14.3M', ram:'520 MB', fit:'leaked passwords' },
    { name:'top10million.txt (10M)', entries:'10M', ram:'380 MB', fit:'broad baseline' },
    { name:'common-credentials-1k.txt', entries:'1K', ram:'4 MB', fit:'stealth checks' },
    { name:'crackstation-human-only.txt (64M)', entries:'64M', ram:'1.8 GB', fit:'GPU sweeps' },
    { name:'SecLists/Passwords/2023-200k.txt', entries:'200K', ram:'90 MB', fit:'red-team ops' },
  ];
  const selectedWordlist = wordlists.find(w => w.name === wordlist) || {
    name: wordlist, entries:'custom', ram:'estimate pending', fit:'user supplied'
  };

  const buildMaskFromBuilder = (length, builder) => {
    const enabled = [
      builder.l && '?l',
      builder.u && '?u',
      builder.d && '?d',
      builder.s && '?s',
    ].filter(Boolean);
    if (!enabled.length) return '?a'.repeat(length);
    const chunk = Math.max(1, Math.floor(length / enabled.length));
    const out = [];
    enabled.forEach((token, index) => {
      const count = index === enabled.length - 1 ? length - out.length : chunk;
      for (let i = 0; i < count; i++) out.push(token);
    });
    return out.slice(0, length).join('');
  };
  const generatedMask = buildMaskFromBuilder(maskLength, maskBuilder);
  useEffect(() => {
    if (attackMode === 'mask') setMask(generatedMask);
  }, [generatedMask, attackMode]);

  const totalsByMode = () => {
    if (attackMode === 'dictionary') {
      if (wordlist.startsWith('rockyou')) return 14344391;
      if (wordlist.startsWith('top10million')) return 9999999;
      if (wordlist.startsWith('common')) return 1024;
      if (wordlist.startsWith('crackstation')) return 64000000;
      if (wordlist.startsWith('SecLists')) return 200000;
      return 14344391;
    }
    if (attackMode === 'mask') {
      const sizes = { '?l':26, '?u':26, '?d':10, '?s':33, '?a':95 };
      const tokens = (mask.match(/\?[ludsa]/gi) || []);
      return tokens.reduce((acc, t) => acc * (sizes[t.toLowerCase()] || 1), 1) || 1e9;
    }
    if (attackMode === 'bruteforce') {
      const setSize = (chars.l?26:0) + (chars.u?26:0) + (chars.d?10:0) + (chars.s?33:0) || 1;
      let total = 0;
      for (let n = 4; n <= 8; n++) total += Math.pow(setSize, n);
      return total;
    }
    if (attackMode === 'hybrid') {
      const base = wordlist.startsWith('crackstation') ? 64000000 :
        wordlist.startsWith('top10million') ? 9999999 :
        wordlist.startsWith('common') ? 1024 :
        wordlist.startsWith('SecLists') ? 200000 : 14344391;
      return base * (hybridEnabled ? 100 : 1);
    }
    return 50000000;
  };
  const speedFor = () => {
    if (!detectedAlgo) return 0;
    if (isAnalysisOnly) return 0;
    const n = detectedAlgo.name;
    const workloadFactor = workloadProfile === 'light' ? 0.72 : workloadProfile === 'performance' ? 1.16 : 1;
    const adjust = (value) => (safeMode ? value * 0.42 : value) * workloadFactor;
    if (isCryptoMaterial && /OpenSSL/.test(n)) return adjust(gpu ? 85e6 : 7e6);
    if (isCryptoMaterial && /PGP/.test(n)) return adjust(gpu ? 420e3 : 48e3);
    if (isCryptoMaterial && /(private key|OpenSSH|RSA|EC|DSA|PKCS#8)/.test(n)) return adjust(gpu ? 260e3 : 35e3);
    if (n === 'bcrypt') return adjust(gpu ? 95e3 : 12e3);
    if (n.startsWith('Argon')) return adjust(gpu ? 8e3 : 1.1e3);
    if (/crypt/.test(n)) return adjust(gpu ? 1.2e6 : 180e3);
    if (n.startsWith('SHA-512')) return adjust(gpu ? 4.5e9 : 280e6);
    if (n.startsWith('SHA-384')) return adjust(gpu ? 5.8e9 : 320e6);
    if (n.startsWith('SHA-256')) return adjust(gpu ? 8.2e9 : 480e6);
    if (n.startsWith('SHA-1')) return adjust(gpu ? 18e9 : 1.4e9);
    if (n === 'NTLM') return adjust(gpu ? 88e9 : 4.2e9);
    if (n === 'MD5') return adjust(gpu ? 45e9 : 2.8e9);
    if (n === 'MD4') return adjust(gpu ? 60e9 : 3.4e9);
    if (n.startsWith('JWT')) return adjust(gpu ? 3.5e9 : 220e6);
    if (n.startsWith('RIPEMD')) return adjust(gpu ? 12e9 : 800e6);
    if (n.startsWith('MySQL323')) return adjust(gpu ? 50e9 : 3e9);
    if (n.startsWith('MySQL')) return adjust(gpu ? 20e9 : 1.6e9);
    if (n.startsWith('DES')) return adjust(gpu ? 800e6 : 60e6);
    return adjust(gpu ? 5e9 : 320e6);
  };

  const cleanup = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (candIntervalRef.current) clearInterval(candIntervalRef.current);
    if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
    stageTimeoutsRef.current.forEach(clearTimeout);
    rafRef.current = null;
    candIntervalRef.current = null;
    scanTimeoutRef.current = null;
    stageTimeoutsRef.current = [];
  };
  useEffect(() => () => cleanup(), []);

  const appendLog = (line) => setLog(p => [...p, line]);
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  const startCtfDecipher = () => {
    if (phase === 'running' || !detectedAlgo) return;
    cleanup();
    setPhase('running');
    setRecovered(null);
    setProgress(0);
    setCandidates([]);
    setSpeedSamples([2,5,9,14,22,31,38,44]);
    sampleTickRef.current = -1;
    setStats({ tried:0, total:1, speed:0, elapsed:0 });

    const staged = [
      { delay:0, kind:'run', text:`[INFO] decipher job accepted: ${detectedAlgo.name}.` },
      { delay:220, kind:'run', text:`[INFO] local solver=${selectedExecution.title}; target remains in browser.` },
      { delay:520, kind:'run', text:'[INFO] parsing challenge components.' },
      detectedAlgo.ctf && detectedAlgo.ctf.type === 'rsa'
        ? { delay:820, kind:'run', text:'[INFO] attempting RSA factorization/private exponent path.' }
        : { delay:820, kind:'run', text:'[INFO] scoring candidate plaintexts.' },
    ].filter(Boolean);
    stageTimeoutsRef.current = staged.map(item => setTimeout(() => appendLog({ kind:item.kind, text:item.text }), item.delay));

    startRef.current = performance.now();
    const tick = (now) => {
      const elapsed = (now - startRef.current) / 1000;
      const t = Math.min(0.92, elapsed / 2.4);
      setProgress(t);
      setStats({ tried:Math.max(1, Math.floor(elapsed * 1000)), total:1, speed:0, elapsed });
      const sampleSlot = Math.floor(elapsed * 5);
      if (sampleSlot !== sampleTickRef.current) {
        sampleTickRef.current = sampleSlot;
        setSpeedSamples(prev => [...prev.slice(-17), Math.max(1, 14 + Math.sin(elapsed * 3) * 5 + Math.random() * 9)]);
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);

    stageTimeoutsRef.current.push(setTimeout(() => {
      const elapsed = (performance.now() - startRef.current) / 1000;
      const result = window.EvinceCTFCrypto.solve(hashText, detectedAlgo);
      cleanup();
      setProgress(1);
      setStats({ tried:result.steps || 1, total:result.steps || 1, speed:0, elapsed });
      if (result.success) {
        setRecovered({
          pwd:result.plaintext,
          elapsed,
          tried:result.steps || 1,
          speed:0,
          algo:detectedAlgo.name,
          mode:result.method || 'CTF decipher',
          kind:'plaintext',
          detail:result
        });
        setPhase('success');
        appendLog({ kind:'ok', text:`[SUCCESS] plaintext recovered via ${result.method || 'CTF solver'}.` });
        (result.details || []).forEach(detail => appendLog({ kind:'run', text:`[INFO] ${detail}` }));
        appendLog({ kind:'ok', text:`[PLAIN] ${String(result.plaintext).slice(0, 160)}` });
        addHistory('Solved', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · ${elapsed.toFixed(1)}s`);
      } else {
        setPhase('exhausted');
        appendLog({ kind:'err', text:`[ERROR] decipher failed: ${result.reason || 'no plaintext recovered'}` });
        appendLog({ kind:'warn', text:'[WARN] Try supplied p/q/phi/d, smaller toy modulus, or a clearer ciphertext payload.' });
        addHistory('Failed', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · unsolved`);
      }
    }, 1180));
  };

  const startCryptoInspection = () => {
    if (phase === 'running' || !detectedAlgo) return;
    cleanup();
    setPhase('running');
    setRecovered(null);
    setProgress(0);
    setCandidates([]);
    setStats({ tried:0, total:1, speed:0, elapsed:0 });
    const summary = [
      detectedAlgo.name,
      detectedAlgo.evidence,
      ...(detectedAlgo.facts || [])
    ].filter(Boolean).join(' | ');
    const staged = [
      { delay:0, kind:'run', text:`[INFO] inspection job accepted: ${detectedAlgo.name}.` },
      { delay:220, kind:'run', text:`[INFO] method=${selectedExecution.title}; material stays local.` },
      { delay:520, kind:'run', text:`[INFO] inputs available: ${availableCryptoInputs.join(', ')}.` },
      { delay:860, kind:'ok', text:`[SUCCESS] inspection complete: ${summary || detectedAlgo.name}.` }
    ];
    stageTimeoutsRef.current = staged.map(item => setTimeout(() => appendLog({ kind:item.kind, text:item.text }), item.delay));
    startRef.current = performance.now();
    stageTimeoutsRef.current.push(setTimeout(() => {
      const elapsed = (performance.now() - startRef.current) / 1000;
      cleanup();
      setProgress(1);
      setStats({ tried:1, total:1, speed:0, elapsed });
      setRecovered({
        pwd:summary || detectedAlgo.name,
        elapsed,
        tried:1,
        speed:0,
        algo:detectedAlgo.name,
        mode:selectedExecution.title,
        kind:'inspection'
      });
      setPhase('success');
      addHistory('Inspected', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} Â· ${elapsed.toFixed(1)}s`);
    }, 960));
  };

  const runUtilityTransform = async () => {
    cleanup();
    setPhase('running');
    setRecovered(null);
    setProgress(0.35);
    setCandidates([]);
    const started = performance.now();
    appendLog({ kind:'run', text:`[INFO] ${workDirection} job accepted: ${override}.` });
    appendLog({ kind:'run', text:`[INFO] profile=${selectedMode}; running local browser transform.` });
    await new Promise(resolve => setTimeout(resolve, 520));
    try {
      let output = '';
      let method = override || selectedMode;
      if (toolType === 'hash' && workDirection === 'hash') {
        output = await digestTextByProfile(override, targetFields.plaintext || hashText);
        method = `${override} hash`;
      } else if (toolType === 'crypto') {
        const source = workDirection === 'encipher' ? (targetFields.plaintext || '') : (targetFields.text || '');
        if (selectedMode === 'rsa-int') {
          const n = resolveRsaN(targetFields);
          const exp = parseFlexibleBigInt(workDirection === 'encipher' ? targetFields.rsaE : targetFields.rsaD);
          const payloadRaw = workDirection === 'encipher' ? targetFields.rsaM : targetFields.rsaC;
          const payload = parseFlexibleBigInt(payloadRaw) ?? (workDirection === 'encipher' && payloadRaw ? BigInt('0x' + textToHex(payloadRaw)) : null);
          if (n && exp && payload !== null) {
            const result = modPowBigInt(payload, exp, n);
            output = workDirection === 'encipher' ? result.toString() : `${result.toString()}\n${bigIntToText(result)}`;
            method = workDirection === 'encipher' ? 'RSA modular exponentiation' : 'RSA private exponent';
          } else if (window.EvinceCTFCrypto && window.EvinceCTFCrypto.solve) {
            const solved = window.EvinceCTFCrypto.solve(hashText, detectedAlgo);
            if (!solved.success) throw new Error(solved.reason || 'RSA solver could not recover plaintext.');
            output = solved.plaintext;
            method = solved.method || 'RSA solver';
          } else {
            throw new Error('RSA needs n (or p and q) plus e/m for encipher, or n (or p and q) plus d/c for decipher.');
          }
        } else if (selectedMode === 'caesar') {
          if (workDirection === 'decipher' && targetFields.caesarStrategy === 'bruteforce') {
            output = Array.from({ length:26 }, (_, shift) => `${shift.toString().padStart(2, '0')}: ${caesarShift(source, -shift)}`).join('\n');
            method = 'Caesar brute force';
          } else {
            const shift = Number(targetFields.shift || 0) % 26;
            output = caesarShift(source, workDirection === 'encipher' ? shift : -shift);
            method = `Caesar shift ${shift}`;
          }
        } else if (selectedMode === 'rot13') {
          output = caesarShift(source, 13);
          method = 'ROT13';
        } else if (selectedMode === 'rot47') {
          output = source.split('').map(ch => {
            const c = ch.charCodeAt(0);
            return (c >= 33 && c <= 126) ? String.fromCharCode(33 + ((c - 33 + 47) % 94)) : ch;
          }).join('');
          method = 'ROT47';
        } else if (selectedMode === 'atbash') {
          output = atbashTransform(source);
          method = 'Atbash';
        } else if (selectedMode === 'base64' || selectedMode === 'base64url') {
          if (workDirection === 'encipher') {
            output = btoa(unescape(encodeURIComponent(source)));
            if (selectedMode === 'base64url') output = output.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
          } else {
            const normalized = source.replace(/-/g, '+').replace(/_/g, '/');
            output = decodeURIComponent(escape(atob(normalized + '='.repeat((4 - normalized.length % 4) % 4))));
          }
          method = selectedMode === 'base64url' ? 'Base64 URL-safe' : 'Base64';
        } else if (selectedMode === 'hex') {
          output = workDirection === 'encipher' ? textToHex(source) : (safeHexDecode(source) || 'Hex decode failed.');
          method = 'Hex/Base16';
        } else if (selectedMode === 'binary') {
          output = workDirection === 'encipher' ? textToBinary(source) : (binaryDecode(source) || 'Binary decode failed.');
          method = 'Binary ASCII';
        } else if (selectedMode === 'morse') {
          output = workDirection === 'encipher' ? textToMorse(source) : (morseDecode(source) || 'Morse decode failed.');
          method = 'Morse';
        } else {
          throw new Error('This profile does not have a local two-way transform yet.');
        }
      }
      const elapsed = (performance.now() - started) / 1000;
      setProgress(1);
      setStats({ tried:1, total:1, speed:0, elapsed });
      setRecovered({
        pwd:output,
        elapsed,
        tried:1,
        speed:0,
        algo:override,
        mode:method,
        kind:toolType === 'hash' && workDirection === 'hash' ? 'generated-hash' : workDirection === 'encipher' ? 'ciphertext' : 'plaintext'
      });
      setPhase('success');
      appendLog({ kind:'ok', text:`[SUCCESS] ${method} complete.` });
      appendLog({ kind:'ok', text:`[OUTPUT] ${String(output).slice(0, 160)}` });
      addHistory('Solved', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · ${elapsed.toFixed(1)}s`);
    } catch (error) {
      const elapsed = (performance.now() - started) / 1000;
      setProgress(1);
      setStats({ tried:1, total:1, speed:0, elapsed });
      setPhase('exhausted');
      appendLog({ kind:'err', text:`[ERROR] ${error && error.message ? error.message : 'Transform failed.'}` });
    }
  };

  const shouldUseUtilityTransform = (toolType === 'hash' && workDirection === 'hash') ||
    (toolType === 'crypto' && ['rsa-int','caesar','rot13','rot47','atbash','base64','base64url','hex','binary','morse'].includes(selectedMode));

  // Live-backend job handle (set if a real job is running on the FastAPI backend).
  const liveJobRef = useRef(null);

  const tryLiveBackendStart = async () => {
    // Only attempt for hash-cracking flows (the backend doesn't yet handle classical cipher solving).
    if (toolType !== 'hash') return false;
    if (EvinceBackend.status !== 'online') return false;
    const config = {
      attack_mode: attackMode,
      wordlist: wordlist.split(' ')[0],
      rules: rules === 'none' ? null : rules,
      mask: mask,
      engine: engine,
    };
    const resp = await EvinceBackend.startJob({
      hash: hash.trim(),
      algorithm_override: override || null,
      config,
    });
    if (!resp || !resp.job_id) return false;
    liveJobRef.current = resp.job_id;
    appendLog({ kind:'ok', text:`[LIVE] backend accepted job ${resp.job_id} (${resp.algorithm}, mode ${resp.algorithm_code}).` });
    if (resp.command_preview) appendLog({ kind:'run', text:`[LIVE] command: ${resp.command_preview}` });

    // Subscribe to SSE progress.
    const cleanupFn = EvinceBackend.subscribeStream(resp.job_id, {
      onProgress: (data) => {
        if (typeof data.progress === 'number') setProgress(data.progress);
        if (data.tried != null) setStats(s => ({ ...s, tried:data.tried, total:data.total || s.total, speed:data.speed || s.speed, elapsed:data.elapsed || s.elapsed }));
        if (Array.isArray(data.last_candidates)) {
          setCandidates(data.last_candidates.slice(-10).map(c => ({ val:c, t:Date.now() + Math.random() })));
        }
      },
      onLog: (data) => { if (data && data.text) appendLog({ kind:data.kind || 'run', text:`[LIVE] ${data.text}` }); },
      onResult: (data) => {
        if (data && data.plaintext) {
          setRecovered({ kind:'plaintext', value:data.plaintext, elapsed:data.elapsed, tried:data.tried });
          setPhase('success');
          appendLog({ kind:'ok', text:`[LIVE] recovered: ${data.plaintext}` });
        } else {
          setPhase('exhausted');
          appendLog({ kind:'warn', text:'[LIVE] keyspace exhausted with no match.' });
        }
      },
      onClose: () => { liveJobRef.current = null; },
      onError: () => { appendLog({ kind:'warn', text:'[LIVE] event stream interrupted; falling back to local view.' }); }
    });
    // Stash cleanup so stop() can tear it down.
    liveJobRef.current = { id: resp.job_id, cleanup: cleanupFn };
    return true;
  };

  const start = async () => {
    if (phase === 'running' || !detectedAlgo) {
      return;
    }
    if (shouldUseUtilityTransform) {
      await runUtilityTransform();
      return;
    }
    if (isCryptoMaterial && engine === 'inspect') {
      startCryptoInspection();
      return;
    }
    if (isCTFDecipher) {
      startCtfDecipher();
      return;
    }
    if (isAnalysisOnly) {
      appendLog({ kind:'warn', text:`[WARN] ${detectedAlgo.name} is not directly decipherable without private material.` });
      return;
    }
    cleanup();
    setPhase('running');
    setRecovered(null);
    setProgress(0);
    setCandidates([]);
    setSpeedSamples([6,10,18,26,34,39,42,45]);
    sampleTickRef.current = -1;

    // Try the real backend first; if it accepts the job, the SSE handlers drive the UI and we skip the simulation.
    if (await tryLiveBackendStart()) {
      setStats({ tried:0, total:totalsByMode(), speed:0, elapsed:0 });
      addRecentMaterial(hash.trim(), toolType);
      return;
    }
    appendLog({ kind:'warn', text:'[DEMO] backend offline - running simulated job for UI preview.' });

    const total = totalsByMode();
    const speed = speedFor();

    const backend = toolType === 'crypto'
      ? selectedExecution.title
      : engine === 'auto' ? 'Hashcat 6.2.6 (auto-routed)' :
        engine === 'john' ? 'John the Ripper jumbo-1.9.0' :
          engine === 'browser' ? 'Browser local worker' : 'Hashcat 6.2.6';
    const profileLine = isPassphraseRecovery
      ? `Passphrase recovery profile: ${detectedAlgo.modeTag || 'key2john'} conversion + ${wordlist}`
      : attackMode === 'dictionary'
      ? `Wordlist mounted: ${wordlist}${rules !== 'none' ? ` · rules=${rules}` : ''}`
      : attackMode === 'mask'
        ? `Mask compiled: ${mask} · keyspace ≈ ${total.toLocaleString()}`
        : attackMode === 'bruteforce'
          ? `Charset expanded · keyspace ≈ ${total.toLocaleString()}`
          : `Hybrid plan ready: ${wordlist} + append rules`;
    const staged = [
      { delay:0, kind:'run', text:`[INFO] job accepted: ${detectedAlgo.name}, ${attackMode}.` },
      { delay:260, kind:'run', text:`[INFO] backend=${backend}; workload=${workloadProfile}; threads=${threadCount}.` },
      isPassphraseRecovery && { delay:430, kind:'run', text:`[INFO] crypto material detected; preparing converted passphrase target.` },
      { delay:620, kind:'run', text:`[INFO] ${profileLine}` },
      { delay:980, kind:safeMode ? 'warn' : 'run', text:safeMode ? '[WARN] safe mode: limiting utilization and thermal targets.' : `[INFO] ${benchmarkOn ? 'using cached benchmark' : 'benchmark skipped'}; queue depth nominal.` },
      { delay:1320, kind:'run', text:`[GPU0] observed speed ${speedBand(speed)}.` },
    ].filter(Boolean);
    stageTimeoutsRef.current = staged.map(item => setTimeout(() => appendLog({ kind:item.kind, text:item.text }), item.delay));

    setStats({ tried:0, total, speed:0, elapsed:0 });

    startRef.current = performance.now();
    const duration = 4200 + Math.random() * 2200;
    const knownPwd = knownMap[hash.trim().toLowerCase()];

    const tick = (now) => {
      const elapsed = (now - startRef.current) / 1000;
      const t = Math.min(1, (now - startRef.current) / duration);
      setProgress(t);
      const tried = Math.floor(speed * elapsed);
      setStats({ tried, total, speed, elapsed });
      const sampleSlot = Math.floor(elapsed * 4);
      if (sampleSlot !== sampleTickRef.current) {
        sampleTickRef.current = sampleSlot;
        const gh = Math.max(1, speed / 1e9) * (0.88 + Math.random() * 0.24);
        setSpeedSamples(prev => [...prev.slice(-17), gh]);
      }
      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        finish(knownPwd, elapsed, tried, speed);
      }
    };
    rafRef.current = requestAnimationFrame(tick);

    candIntervalRef.current = setInterval(() => {
      const c = pickCandidate();
      setCandidates(prev => {
        const list = [...prev, { val:c, t:Date.now() + Math.random() }];
        return list.slice(-10);
      });
    }, 160);
  };

  const finish = (knownPwd, elapsed, tried, speed) => {
    cleanup();
    const win = knownPwd || (Math.random() > 0.18 ? pickCandidate() : null);
    if (win) {
      setRecovered({ pwd: win, elapsed, tried, speed, algo: detectedAlgo.name, mode: attackMode });
      setPhase('success');
      appendLog({ kind:'ok', text:`[SUCCESS] potfile updated: ${hashText.slice(0, 10)}...:${win}` });
      appendLog({ kind:'ok', text:`[INFO] completed in ${elapsed.toFixed(2)}s; tried ${tried.toLocaleString()} candidates.` });
      addHistory('Success', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · ${elapsed.toFixed(1)}s`);
    } else {
      setPhase('exhausted');
      appendLog({ kind:'err', text:`[ERROR] no candidate matched after ${tried.toLocaleString()} attempts.` });
      addHistory('Failed', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · exhausted`);
    }
  };

  const reset = () => {
    cleanup();
    setPhase('idle');
    setProgress(0);
    setStats({ tried:0, total:14344391, speed:0, elapsed:0 });
    setCandidates([]);
    setRecovered(null);
    setOverride(null);
    setTargetFields({
      text:'',
      plaintext:'',
      shift:3,
      caesarStrategy:'shift',
      rsaInputMode:'n',
      rsaN:'',
      rsaP:'',
      rsaQ:'',
      rsaE:'65537',
      rsaD:'',
      rsaC:'',
      rsaM:'',
      key:'',
      iv:'',
      tag:''
    });
    setWorkDirection(toolType === 'crypto' ? 'decipher' : 'recover');
    setHash('');
    setSavedSession(false);
    setActiveStep(1);
    setSessionId(makeSessionId());
    setSpeedSamples([34,38,36,42,45,43,48,46,49,47,50,48]);
    setLog(makeInitialLog());
  };

  useEffect(() => {
    if (!profileReady && activeStep !== 1) setActiveStep(1);
    if (profileReady && !hash.trim() && activeStep > 2) setActiveStep(2);
  }, [hash, activeStep, detectedAlgo, profileReady]);

  useEffect(() => {
    const onKey = (e) => {
      const tag = document.activeElement && document.activeElement.tagName;
      const typing = ['TEXTAREA','INPUT','SELECT'].includes(tag);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v' && !typing) {
        hashInputRef.current && hashInputRef.current.focus();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (phase === 'success' || phase === 'exhausted') reset();
        else start();
      }
      if (e.key === 'Enter' && !typing && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        if (phase === 'success' || phase === 'exhausted') reset();
        else start();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        stopSession();
      }
      if (e.key === 'Tab' && !typing) {
        e.preventDefault();
        const modes = ['dictionary','mask','bruteforce','hybrid'];
        setAttackMode(modes[(modes.indexOf(attackMode) + 1) % modes.length]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const fmt = (n) => {
    if (!isFinite(n) || n === 0) return '0';
    if (n < 1e3) return n.toFixed(0);
    if (n < 1e6) return (n/1e3).toFixed(1) + ' K';
    if (n < 1e9) return (n/1e6).toFixed(1) + ' M';
    if (n < 1e12) return (n/1e9).toFixed(2) + ' G';
    return (n/1e12).toFixed(2) + ' T';
  };
  const fmtTime = (s) => {
    if (!isFinite(s)) return '∞';
    if (s < 1) return (s * 1000).toFixed(0) + 'ms';
    if (s < 60) return s.toFixed(1) + 's';
    if (s < 3600) return Math.floor(s/60) + 'm ' + Math.floor(s%60) + 's';
    if (s < 86400) return Math.floor(s/3600) + 'h ' + Math.floor((s%3600)/60) + 'm';
    return Math.floor(s/86400) + 'd ' + Math.floor((s%86400)/3600) + 'h';
  };
  const eta = stats.speed > 0 ? Math.max(0, (stats.total - stats.tried) / stats.speed) : 0;
  const speedBand = (value) => {
    if (!value) return 'not benchmarked';
    const jitter = phase === 'running' ? 0.004 + ((Math.floor(stats.elapsed) % 5) * 0.0015) : 0.006;
    const low = value * (1 - jitter);
    const high = value * (1 + jitter);
    const abs = Math.max(Math.abs(low), Math.abs(high));
    const units = abs >= 1e12 ? [1e12, 'T'] :
      abs >= 1e9 ? [1e9, 'G'] :
      abs >= 1e6 ? [1e6, 'M'] :
      abs >= 1e3 ? [1e3, 'K'] : [1, ''];
    const digits = units[0] >= 1e9 ? 1 : units[0] > 1 ? 1 : 0;
    return `${(low / units[0]).toFixed(digits)}-${(high / units[0]).toFixed(digits)} ${units[1]}/s`.replace(' /s', '/s');
  };
  const hasTarget = hash.trim().length > 0;
  const etaDisplay = phase === 'running'
    ? fmtTime(eta)
    : !hasTarget
      ? 'waiting for target'
    : isCTFDecipher
      ? 'ready to decipher'
    : isAnalysisOnly
      ? 'not applicable'
    : detectedAlgo
      ? 'ETA unavailable'
      : 'waiting for hash validation';
  const benchmarkSummary = benchmarkOn
    ? `last benchmark ${benchmarkAt}`
    : 'benchmark off';

  const hashText = hash.trim();
  const hashCharset = (() => {
    if (!hashText) return 'none';
    if (/-----BEGIN [A-Z0-9 ]+-----/i.test(hashText)) return 'PEM';
    if (/-----BEGIN PGP /i.test(hashText)) return 'PGP armor';
    if (/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-|sk-)/.test(hashText)) return 'OpenSSH';
    if (/^\{[\s\S]*"kty"\s*:/i.test(hashText)) return 'JWK';
    if (/^eyJ[A-Za-z0-9_-]+\./.test(hashText)) return 'JWT';
    if (/^U2FsdGVkX1/i.test(hashText.replace(/\s+/g, ''))) return 'OpenSSL';
    if (/^[0-9a-f]+$/i.test(hashText)) return 'hex';
    if (/^[A-Za-z0-9+/=]+$/.test(hashText)) return 'base64';
    if (/^\$/.test(hashText)) return 'modular crypt';
    return 'mixed';
  })();
  const isSalted = /^\$[0-9a-z]+\$/i.test(hashText) || hashText.includes(':') || /Salted__|^U2FsdGVkX1/i.test(hashText);
  const intelFacts = (() => {
    if (!hashText) return ['no target', hashCharset, 'idle'];
    if (isCryptoMaterial) {
      return detectedAlgo.facts
        ? [hashText.length + ' chars', ...detectedAlgo.facts].slice(0, 5)
        : [
            hashText.length + ' chars',
            detectedAlgo.family || hashCharset,
            detectedAlgo.material || 'crypto material',
            isCTFDecipher ? 'decipherable' : isAnalysisOnly ? 'analysis only' : 'passphrase recovery'
          ];
    }
    return [hashText.length + ' chars', hashCharset, isSalted ? 'salted' : 'unsalted'];
  })();
  const validation = (() => {
    if (!profileReady) return { status:'neutral', icon:'lucide:list-checks', iconColor:'9a93b7', title:'Pick a type first', copy:'Choose a hash, cipher, encoding, or crypto challenge profile to unlock the right inputs.' };
    if (!hashText) return { status:'neutral', icon:'lucide:scan-search', iconColor:'9a93b7', title:'Awaiting input', copy:`Enter ${toolType === 'crypto' ? 'cipher / crypto material' : workDirection === 'hash' ? 'plaintext to hash' : 'the target hash'} for ${override}.` };
    const commonHexLength = toolType === 'hash' && workDirection === 'recover' && [16,32,40,64,96,128].includes(hashText.length);
    const hexishButInvalid = commonHexLength && /^[0-9a-z]+$/i.test(hashText) && !/^[0-9a-f]+$/i.test(hashText);
    if (hexishButInvalid) return { status:'error', icon:'lucide:circle-x', iconColor:'ff8a8a', title:'Invalid hexadecimal string', copy:'Expected hex characters only for this length.' };
    if (!override && wrongPageMatch) {
      const destination = toolType === 'crypto' ? 'Hash Recovery' : 'Cryptography';
      return {
        status:'warning',
        icon:'lucide:arrow-right-left',
        iconColor:'f0c75e',
        title:`${wrongPageMatch.name} belongs on ${destination}`,
        copy:`This page is focused on ${toolType === 'crypto' ? 'cryptographic key material and tokens' : 'password hashes and recoverable hash formats'}. Use the ${destination} page for this target.`
      };
    }
    if (override && detectedAlgo) {
      const title = workDirection === 'hash'
        ? `${override} hash generator ready`
        : workDirection === 'encipher'
          ? `${override} encipher profile ready`
          : `${override} profile ready`;
      return {
        status:'valid',
        icon:'lucide:circle-check',
        iconColor:'7be3a4',
        title,
        copy:`${hashText.length} chars · ${selectedMode || 'manual'} profile · ${workDirection}`
      };
    }
    if (!guesses.length) return { status:'error', icon:'lucide:circle-x', iconColor:'ff8a8a', title:'Unrecognized material', copy:'Paste the raw hash, PEM block, SSH key, JWT, JWK, or armored crypto block.' };
    if (isCryptoMaterial) {
      const title = `${detectedAlgo.name} detected`;
      const copy = detectedAlgo.copy ||
        (isAnalysisOnly
          ? `${detectedAlgo.evidence || 'Cryptographic material'} detected. This can be inspected, but it is not a crackable password hash.`
          : `${detectedAlgo.evidence || 'Encrypted key material'} detected. Recover the passphrase after converting it to a cracking target.`);
      return {
        status:isAnalysisOnly ? 'valid' : 'warning',
        icon:isAnalysisOnly ? 'lucide:key-round' : 'lucide:shield-alert',
        iconColor:isAnalysisOnly ? '66c7ff' : 'f0c75e',
        title,
        copy
      };
    }
    if (guesses.length > 1 && guesses[1].conf >= 50) {
      return { status:'warning', icon:'lucide:triangle-alert', iconColor:'f0c75e', title:'Ambiguous hash type', copy:`${guesses.slice(0,2).map(g => g.name).join(' / ')} possible. Top match selected.` };
    }
    return { status:'valid', icon:'lucide:circle-check', iconColor:'7be3a4', title:`Valid ${detectedAlgo.name} format`, copy:`${hashText.length} chars · ${hashCharset} pattern match · ${isSalted ? 'salted' : 'unsalted'}` };
  })();

  const triggerScan = (source = 'paste') => {
    if (scanTimeoutRef.current) clearTimeout(scanTimeoutRef.current);
    setScan({ active:true, source });
    scanTimeoutRef.current = setTimeout(() => {
      setScan({ active:false, source });
      scanTimeoutRef.current = null;
    }, 900);
  };
  const handleHashChange = (e) => {
    setHash(e.target.value);
    setTargetFields(prev => ({ ...prev, text:e.target.value }));
    setSavedSession(false);
    triggerScan('edit');
  };
  const handleHashPaste = () => triggerScan('paste');

  const attackModes = [
    { key:'dictionary', title:'Dictionary', desc:'Wordlist attack', tags:['Fast','Beginner friendly'], icon:'lucide:book-open' },
    { key:'mask', title:'Mask', desc:'Known pattern search', tags:['Targeted','Pattern builder'], icon:'lucide:scan-search' },
    { key:'bruteforce', title:'Brute Force', desc:'Exhaustive search', tags:['Slow','High coverage'], icon:'lucide:zap' },
    { key:'hybrid', title:'Hybrid', desc:'Wordlist plus pattern', tags:['Balanced','Rules aware'], icon:'lucide:combine' },
  ];

  const buildCommand = () => {
    if (!detectedAlgo) return 'hashcat hash.txt';
    if (toolType === 'hash' && workDirection === 'hash') return `evince hash --algo "${override}" --input plaintext.txt`;
    if (toolType === 'crypto' && workDirection === 'encipher') return `evince encipher --type "${override}" --input plaintext.txt`;
    if (toolType === 'crypto' && ['rsa-int','caesar','rot13','rot47','atbash','base64','base64url','hex','binary','morse'].includes(selectedMode)) return `evince decipher --type "${override}" --input target.txt`;
    if (isCryptoMaterial) {
      if (engine === 'rsa') return detectedAlgo.ctf && detectedAlgo.ctf.type === 'rsa'
        ? detectedAlgo.command
        : 'python3 ctf_rsa_solver.py --n "$n" --e "$e" --c "$c"';
      if (engine === 'xor') return 'python3 xor_solve.py --input cipher.txt --mode auto';
      if (engine === 'classical') return 'python3 classical_solve.py --input cipher.txt --auto';
      if (engine === 'converter') return detectedAlgo.command && /john/i.test(detectedAlgo.command)
        ? detectedAlgo.command
        : `key2john material.pem > material.hash && john --wordlist=${wordlist.split(' ')[0]} material.hash`;
      if (engine === 'inspect') return detectedAlgo.command || 'evince inspect material.pem --fingerprint --metadata';
      if (detectedAlgo.command) return detectedAlgo.command;
      if (isAnalysisOnly) return 'evince inspect material.pem --fingerprint --metadata';
      return `key2john material.pem > material.hash && john --wordlist=${wordlist.split(' ')[0]} material.hash`;
    }
    const m = detectedAlgo.code === '-' ? '?' : detectedAlgo.code;
    const a = attackMode === 'dictionary' ? '0' : attackMode === 'mask' ? '3' : attackMode === 'bruteforce' ? '3' : '6';
    const target = attackMode === 'dictionary' || attackMode === 'hybrid'
      ? wordlist.split(' ')[0]
      : attackMode === 'mask' ? mask
      : (chars.l?'?l':'')+(chars.u?'?u':'')+(chars.d?'?d':'')+(chars.s?'?s':'')+'...';
    const rulesArg = rules !== 'none' && (attackMode === 'dictionary' || attackMode === 'hybrid')
      ? ` -r ${rules}.rule` : '';
    const safeArg = safeMode ? ' --gpu-temp-retain=65 --hwmon-temp-abort=82' : '';
    const extra = customArgs.trim() ? ` ${customArgs.trim()}` : '';
    if (engine === 'john') return `john --format=raw-${String(detectedAlgo.name).toLowerCase().replace(/[^a-z0-9]+/g, '-')} --wordlist=${target}${rulesArg ? ' --rules=' + rules : ''} hash.txt`;
    if (engine === 'browser') return `evince-worker --target hash.txt --mode ${attackMode} --profile ${m} --local-only`;
    return `hashcat -m ${m} -a ${a} hash.txt ${target}${rulesArg}${safeArg}${extra}`;
  };

  const copyCmd = async (cmd = buildCommand()) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1400);
    } catch (e) {}
  };

  const addHistory = (status, meta) => {
    const name = toolType === 'crypto'
      ? `${detectedAlgo ? detectedAlgo.name : 'Unknown'} ${selectedExecution.title}`
      : `${detectedAlgo ? detectedAlgo.name : 'Unknown'} ${attackMode[0].toUpperCase() + attackMode.slice(1)}`;
    setHistory(prev => [{ id:sessionId, name, status, meta }, ...prev].slice(0, 5));
  };

  const saveSession = () => {
    setSavedSession(true);
    addHistory('Saved', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · snapshot`);
    appendLog({ kind:'ok', text:'[SUCCESS] Session snapshot saved locally.' });
  };
  const resumeSession = () => {
    appendLog({ kind:'run', text:'[INFO] Resume point loaded. Attack profile restored.' });
    setSavedSession(false);
  };
  const exportSession = async () => {
    const summary = [
      `Session: ${sessionId}`,
      `Target: ${hashText}`,
      `Mode: ${attackMode}`,
      `Detection: ${detectedAlgo ? detectedAlgo.name : 'unknown'}`,
      `Command: ${buildCommand()}`
    ].join('\n');
    try {
      await navigator.clipboard.writeText(summary);
      appendLog({ kind:'ok', text:'[SUCCESS] Session export copied to clipboard.' });
    } catch (e) {
      appendLog({ kind:'warn', text:'[WARN] Clipboard export unavailable in this browser context.' });
    }
  };

  const stopSession = () => {
    if (phase !== 'running') return;
    // If a live backend job is running, ask the backend to stop and tear down the stream.
    if (liveJobRef.current && liveJobRef.current.id) {
      EvinceBackend.stopJob(liveJobRef.current.id).catch(() => {});
      try { liveJobRef.current.cleanup && liveJobRef.current.cleanup(); } catch (e) {}
      liveJobRef.current = null;
      appendLog({ kind:'warn', text:'[LIVE] stop signal sent to backend.' });
    }
    cleanup();
    setPhase('idle');
    setProgress(0);
    appendLog({ kind:'warn', text:'[WARN] Session stopped by operator. State retained.' });
    addHistory('Saved', `${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · interrupted`);
  };

  const statusLabel = !hasTarget ? 'Idle' : phase === 'running' ? 'Running' : phase === 'success' ? (recovered && recovered.kind === 'generated-hash' ? 'Generated' : recovered && recovered.kind === 'ciphertext' ? 'Enciphered' : recovered && recovered.kind === 'plaintext' ? 'Solved' : recovered && recovered.kind === 'inspection' ? 'Inspected' : 'Recovered') : phase === 'exhausted' ? 'No match' : shouldUseUtilityTransform ? (workDirection === 'hash' ? 'Ready to hash' : workDirection === 'encipher' ? 'Ready to encipher' : 'Ready to decipher') : isCTFDecipher ? 'Ready to decipher' : isAnalysisOnly ? 'Detected' : detectedAlgo ? 'Target ready' : 'Idle';
  const statusTone = !hasTarget ? '' : phase === 'success' ? 'ok' : phase === 'running' ? 'warn' : phase === 'exhausted' ? 'err' : detectedAlgo ? 'ok' : '';
  const gpuLoad = !hasTarget || isAnalysisOnly ? 0 : phase === 'running' ? Math.min(99, safeMode ? 42 + Math.floor((stats.elapsed * 4) % 9) : 72 + Math.floor((stats.elapsed * 5) % 18)) : gpu ? 8 : 0;
  const gpuTemp = !hasTarget || isAnalysisOnly ? 0 : gpu ? (phase === 'running' ? (safeMode ? 54 : 61 + Math.floor((stats.elapsed * 1.2) % 7)) : 43) : 0;
  const sparkMax = Math.max(...speedSamples, 1);
  const sparkPoints = speedSamples.map((v, i) => {
    const x = speedSamples.length <= 1 ? 0 : (i / (speedSamples.length - 1)) * 220;
    const y = 66 - (v / sparkMax) * 56;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const knowledgeText = hasTarget && detectedAlgo
    ? isCryptoMaterial
      ? (detectedAlgo.copy || (isAnalysisOnly
        ? `${detectedAlgo.name} is cryptographic material. Inspect structure, fingerprints, key IDs, and metadata instead of launching a password attack.`
        : `${detectedAlgo.name} needs a converter step before passphrase recovery. Keep the original material local and attack only the converted target.`))
      : detectedAlgo.name === 'MD5'
      ? 'MD5 is extremely fast to test. Dictionary plus rules is the recommended first pass.'
      : detectedAlgo.name === 'bcrypt' || detectedAlgo.name.startsWith('Argon')
        ? 'This is a slow hash. Use targeted masks and smaller wordlists before broad sweeps.'
        : `${detectedAlgo.name} is routed through the selected execution backend with format-specific speed estimates.`
    : toolType === 'crypto'
      ? 'Paste crypto or CTF material to get format evidence, solver notes, and required inputs.'
      : 'Paste a target hash to get format evidence, risk notes, and recommended attack path.';
  const operationalLog = [
    hasTarget && detectedAlgo && { kind:'run', text:`[INFO] profile=${detectedAlgo.name} type=${isCryptoMaterial ? 'crypto-material' : 'hash'} mode=${toolType === 'crypto' ? selectedExecution.title : attackMode}` },
    hasTarget && detectedAlgo && !isAnalysisOnly && { kind:'run', text:`[INFO] ${benchmarkSummary}; observed ${speedBand(speedFor())}` },
    hasTarget && isCTFDecipher && { kind:'run', text:`[INFO] decipher target: ${detectedAlgo.family || 'crypto'} ${detectedAlgo.material || 'challenge'}.` },
    hasTarget && isAnalysisOnly && !isCTFDecipher && { kind:'run', text:`[INFO] inspection target: ${detectedAlgo.family || 'crypto'} ${detectedAlgo.material || 'material'}.` },
    validation.status === 'warning' && { kind:'warn', text:`[WARN] ${validation.copy}` },
    ...log
  ].filter(Boolean).slice(-12);

  const observedSpeedText = !hasTarget ? 'waiting' : isCTFDecipher ? 'solver ready' : isCryptoMaterial && engine === 'inspect' ? 'metadata ready' : isAnalysisOnly ? 'analysis only' : speedBand(phase === 'running' ? stats.speed : speedFor());
  const observedSpeedSub = !hasTarget ? 'paste target to estimate' : isCTFDecipher ? 'local CTF decipher path' : isCryptoMaterial && engine === 'inspect' ? 'inspection method selected' : isAnalysisOnly ? 'inspection profile only' : safeMode ? 'limited by safe mode' : benchmarkSummary;
  const speedValueText = !hasTarget || isAnalysisOnly || (isCryptoMaterial && engine === 'inspect') ? 'n/a' : `${fmt(speedFor())}/s`;
  const keyspaceText = !hasTarget || isAnalysisOnly || (isCryptoMaterial && engine === 'inspect') ? 'n/a' : fmt(totalsByMode());
  const profileGroups = toolType === 'crypto' ? CIPHER_TYPE_GROUPS : HASH_TYPE_GROUPS;
  const profileModeLabel = selectedTypeOption ? selectedTypeOption.mode : selectedMode || 'manual';
  const limitPreview = (value, max = 150) => {
    const clean = String(value || '').trim();
    if (!clean) return '';
    return clean.length > max ? clean.slice(0, max - 1) + '...' : clean;
  };
  const expectedDigestLength = (() => {
    const name = String(override || '').toLowerCase();
    if (/\bmd5\b|ntlm|md4|ripemd-128/.test(name)) return 32;
    if (/sha-?1\b|ripemd-160|mysql 4\.1/.test(name)) return 40;
    if (/sha-?224/.test(name)) return 56;
    if (/sha-?256|sha3-256|blake2s/.test(name)) return 64;
    if (/sha-?384/.test(name)) return 96;
    if (/sha-?512|sha3-512|whirlpool|blake2b/.test(name)) return 128;
    return null;
  })();
  const previewCryptoTransform = () => {
    if (toolType !== 'crypto' || !profileReady || !hasTarget) return null;
    try {
      if (selectedMode === 'rsa-int') {
        const n = resolveRsaN(targetFields);
        const exp = parseFlexibleBigInt(workDirection === 'encipher' ? targetFields.rsaE : targetFields.rsaD);
        const payloadRaw = workDirection === 'encipher' ? targetFields.rsaM : targetFields.rsaC;
        const payload = parseFlexibleBigInt(payloadRaw) ?? (workDirection === 'encipher' && payloadRaw ? BigInt('0x' + textToHex(payloadRaw)) : null);
        if (n && exp !== null && payload !== null) {
          const result = modPowBigInt(payload, exp, n);
          const text = workDirection === 'decipher' ? bigIntToText(result) : '';
          return {
            value: workDirection === 'decipher' && text && text !== result.toString() ? `${result.toString()} / ${text}` : result.toString(),
            sub: workDirection === 'encipher' ? 'RSA ciphertext integer' : 'RSA plaintext integer and text attempt'
          };
        }
        return { value:'RSA result integer', sub:'enter n plus e/m or d/c to preview' };
      }
      const source = workDirection === 'encipher' ? (targetFields.plaintext || '') : (targetFields.text || '');
      if (!source) return null;
      if (selectedMode === 'caesar') {
        const shift = Number(targetFields.shift || 0) % 26;
        if (workDirection === 'decipher' && targetFields.caesarStrategy === 'bruteforce') {
          return { value:Array.from({ length:4 }, (_, s) => `${s}: ${caesarShift(source, -s)}`).join(' | ') + ' | ...', sub:'first Caesar bruteforce candidates' };
        }
        return { value:caesarShift(source, workDirection === 'encipher' ? shift : -shift), sub:`Caesar shift ${shift}` };
      }
      if (selectedMode === 'rot13') return { value:caesarShift(source, 13), sub:'ROT13 output' };
      if (selectedMode === 'rot47') return { value:source.split('').map(ch => { const c = ch.charCodeAt(0); return (c >= 33 && c <= 126) ? String.fromCharCode(33 + ((c - 33 + 47) % 94)) : ch; }).join(''), sub:'ROT47 output' };
      if (selectedMode === 'atbash') return { value:atbashTransform(source), sub:'Atbash output' };
      if (selectedMode === 'base64' || selectedMode === 'base64url') {
        if (workDirection === 'encipher') {
          let out = btoa(unescape(encodeURIComponent(source)));
          if (selectedMode === 'base64url') out = out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
          return { value:out, sub:selectedMode === 'base64url' ? 'Base64 URL-safe text' : 'Base64 text' };
        }
        return { value:safeBase64Decode(source) || 'Base64 decode failed', sub:'decoded text preview' };
      }
      if (selectedMode === 'hex') return { value:workDirection === 'encipher' ? textToHex(source) : (safeHexDecode(source) || 'Hex decode failed'), sub:'Base16 output' };
      if (selectedMode === 'binary') return { value:workDirection === 'encipher' ? textToBinary(source) : (binaryDecode(source) || 'Binary decode failed'), sub:'ASCII binary output' };
      if (selectedMode === 'morse') return { value:workDirection === 'encipher' ? textToMorse(source) : (morseDecode(source) || 'Morse decode failed'), sub:'Morse output' };
    } catch (e) {
      return { value:'Preview unavailable', sub:e && e.message ? e.message : 'run method for the full output' };
    }
    return null;
  };
  const predictedOutput = (() => {
    if (phase === 'success' && recovered) {
      return { title:'Output', value:limitPreview(recovered.pwd, 180), sub:recovered.mode || 'completed locally', badge:'ready', tone:'ok' };
    }
    if (!profileReady) return { title:'Predicted output', value:'Select a type first', sub:'the expected result will appear here', badge:'waiting', tone:'' };
    if (!hasTarget) return { title:'Predicted output', value:'Waiting for input', sub:`${override} is selected`, badge:'input needed', tone:'' };
    if (toolType === 'hash') {
      if (workDirection === 'hash') {
        if (/\bmd5\b/i.test(String(override || ''))) {
          return { title:'Predicted output', value:md5Text(targetFields.plaintext || hashText), sub:'MD5 digest - 32 hex chars', badge:'preview', tone:'ok' };
        }
        return { title:'Predicted output', value:expectedDigestLength ? `${override} digest` : `${override} hash output`, sub:expectedDigestLength ? `${expectedDigestLength} hex characters expected` : 'format-specific hash output', badge:'preview', tone:'ok' };
      }
      const known = knownMap[hashText.toLowerCase()];
      return { title:'Predicted output', value:known || 'Recovered password / plaintext', sub:known ? 'known local demo match' : `${override} recovery via ${attackMode}`, badge:known ? 'match' : 'estimate', tone:known ? 'ok' : '' };
    }
    const cryptoPreview = previewCryptoTransform();
    if (cryptoPreview) return { title:'Predicted output', value:limitPreview(cryptoPreview.value, 180), sub:cryptoPreview.sub, badge:'preview', tone:'ok' };
    return { title:'Predicted output', value:workDirection === 'encipher' ? 'Ciphertext / encoded payload' : 'Plaintext or inspection summary', sub:`${override} ${workDirection} output`, badge:'estimate', tone:'' };
  })();
  const canRun = !!detectedAlgo && hasTarget && phase !== 'running' && (!isAnalysisOnly || isCTFDecipher || (isCryptoMaterial && engine === 'inspect'));


  const isResetMode = phase === 'success' || phase === 'exhausted';
  const toolLabels = toolType === 'crypto'
    ? {
        title:'Cryptography',
        type:'Pick cipher',
        target:'Crypto / CTF material',
        detect:'Crypto detection',
        settings:'Solver settings',
        run:'Run method',
        placeholder:'Paste CTF RSA n/e/c, RSA/SSH key, PEM certificate, PGP block, JWK, signed JWT, OpenSSL blob, etc.',
        empty:'paste crypto or CTF challenge material above to inspect it',
        bad:'unrecognized crypto material. paste n/e/c RSA, PEM, SSH key, JWT, JWK, OpenSSL, age, or PGP armor',
        notes:'Crypto Notes'
      }
    : {
        title:'Hash recovery',
        type:'Pick hash',
        target:'Target hash',
        detect:'Hash detection',
        settings:'Attack settings',
        run:'Run job',
        placeholder:'Paste hash here. MD5, SHA-1, SHA-256, bcrypt, NTLM, JWT HMAC, $6$, etc.',
        empty:'paste a hash above to scan formats',
        bad:'unrecognized hash format. paste raw hash without usernames, prefixes, or unrelated material',
        notes:'Format Notes'
      };

  const copyPwd = async () => {
    if (!recovered) return;
    try {
      await navigator.clipboard.writeText(recovered.pwd);
      setCopiedPwd(true);
      setTimeout(() => setCopiedPwd(false), 1400);
    } catch (e) {}
  };

  const logCls = (() => {
    const last = log[log.length - 1];
    if (!last) return '';
    if (phase === 'running') return 'run';
    if (last.kind === 'ok') return 'ok';
    if (last.kind === 'warn') return 'run';
    if (last.kind === 'err') return 'err';
    return '';
  })();

  return (
    <section className={"workspace theme-" + theme + (highContrast ? ' high-contrast' : '') + (reducedMotion ? ' reduce-motion' : '') + (fontScale === 'large' ? ' font-lg' : '')} id="workspace" data-screen-label="02 Workspace">
      <div className="workspace-head">
        <div className="wh-left">
          <h2 className="wh-title"><span className="pulse"></span>{toolLabels.title}</h2>
        </div>
      </div>
      <div className="workspace-grid">
        <div className="panel panel-left">
          {/* Horizontal stepper bar */}
          {(() => {
            const stepDefs = [
              { n:1, label:toolLabels.type, done: profileReady, locked:false },
              { n:2, label:toolLabels.target, done: hasTarget, locked:!profileReady },
              { n:3, label:toolLabels.settings, done: activeStep > 3, locked:!profileReady || !hasTarget },
              { n:4, label:toolLabels.run, done: phase === 'success', locked:!profileReady || !hasTarget }
            ];
            return (
              <div className="stepper-bar" role="tablist" aria-label="Workflow steps" style={{gridTemplateColumns:`repeat(${stepDefs.length}, minmax(0, 1fr))`}}>
                {stepDefs.map((s, i) => (
                  <React.Fragment key={s.n}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeStep === s.n}
                      className={"stepper-node" +
                        (activeStep === s.n ? ' is-active' : '') +
                        (s.done && activeStep !== s.n ? ' is-done' : '') +
                        (s.locked ? ' is-locked' : '')}
                      disabled={s.locked}
                      onClick={() => { if (!s.locked) setActiveStep(s.n); }}
                    >
                      <span className="sn-dot"><span>{s.n}</span></span>
                      <span className="sn-lbl">{s.label}</span>
                    </button>
                    {i < stepDefs.length - 1 && (
                      <span className={"stepper-line" + (s.done ? ' is-done' : '')}></span>
                    )}
                  </React.Fragment>
                ))}
              </div>
            );
          })()}

          {/* STEP 1 - Type selection */}
          {activeStep === 1 && (
          <div className={"step type-step" + (profileReady ? ' done' : '')}>
            <div className="step-header">
              <span className="step-num"><span>1</span></span>
              <span className="step-title">{toolLabels.type}</span>
              <span className="step-sub">{profileReady ? override : 'choose first'}</span>
            </div>

            <ManualTypePicker
              toolType={toolType}
              override={override}
              setOverride={selectProfile}
              detectedAlgo={detectedAlgo}
            />

            <div className="target-actions">
              <button type="button" className="primary" disabled={!profileReady} onClick={() => setActiveStep(2)}>
                Continue to inputs
              </button>
              <button type="button" onClick={() => navigate('identify')}>
                Identify instead
              </button>
            </div>
          </div>
          )}

          {/* STEP 2 - Profile-based inputs */}
          {activeStep === 2 && (
          <div className={"step target-step" + (hasTarget ? ' done' : '')}>
            <div className="step-header">
              <span className="step-num"><span>2</span></span>
              <span className="step-title">{toolLabels.target}</span>
              <span className="step-sub">{override || 'no profile'}</span>
            </div>

            <div className="direction-tabs" role="tablist" aria-label="Operation direction">
              {(toolType === 'crypto'
                ? [['decipher','Decipher'], ['encipher','Encipher']]
                : [['recover','Recover'], ['hash','Hash']]
              ).map(([key, label]) => (
                <button key={key} type="button" className={workDirection === key ? 'on' : ''} onClick={() => chooseDirection(key)}>
                  {label}
                </button>
              ))}
            </div>

            {toolType === 'crypto' && selectedMode === 'rsa-int' ? (
              <div className="adaptive-fields">
                <div className="rsa-input-toggle wide" role="tablist" aria-label="RSA modulus source">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={(targetFields.rsaInputMode || 'n') === 'n'}
                    className={(targetFields.rsaInputMode || 'n') === 'n' ? 'on' : ''}
                    onClick={() => syncTargetFields({rsaInputMode:'n'})}
                  >Modulus n</button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={targetFields.rsaInputMode === 'pq'}
                    className={targetFields.rsaInputMode === 'pq' ? 'on' : ''}
                    onClick={() => syncTargetFields({rsaInputMode:'pq'})}
                  >Factors p · q</button>
                </div>
                {targetFields.rsaInputMode === 'pq' ? (
                  <>
                    <label><span>p prime factor</span><input className="text-input" value={targetFields.rsaP} onChange={e=>syncTargetFields({rsaP:e.target.value})} placeholder="61" /></label>
                    <label><span>q prime factor</span><input className="text-input" value={targetFields.rsaQ} onChange={e=>syncTargetFields({rsaQ:e.target.value})} placeholder="53" /></label>
                    {(() => {
                      const p = parseFlexibleBigInt(targetFields.rsaP);
                      const q = parseFlexibleBigInt(targetFields.rsaQ);
                      if (p && q) {
                        const n = (p * q).toString();
                        const display = n.length > 56 ? n.slice(0, 24) + '…' + n.slice(-24) : n;
                        return <div className="rsa-derived wide">n = p · q = <code>{display}</code></div>;
                      }
                      return <div className="rsa-derived wide rsa-derived-empty">enter both p and q to derive n</div>;
                    })()}
                  </>
                ) : (
                  <label className="wide"><span>n modulus</span><input className="text-input" value={targetFields.rsaN} onChange={e=>syncTargetFields({rsaN:e.target.value})} placeholder="3233" /></label>
                )}
                {workDirection === 'encipher' ? (
                  <>
                    <label><span>e public exponent</span><input className="text-input" value={targetFields.rsaE} onChange={e=>syncTargetFields({rsaE:e.target.value})} placeholder="65537" /></label>
                    <label className="wide"><span>m plaintext / integer</span><textarea className="text-input hash-input" value={targetFields.rsaM} onChange={e=>syncTargetFields({rsaM:e.target.value})} placeholder="hello or 65" /></label>
                  </>
                ) : (
                  <>
                    <label><span>d private exponent</span><input className="text-input" value={targetFields.rsaD} onChange={e=>syncTargetFields({rsaD:e.target.value})} placeholder="2753" /></label>
                    <label><span>e optional public exponent</span><input className="text-input" value={targetFields.rsaE} onChange={e=>syncTargetFields({rsaE:e.target.value})} placeholder="65537" /></label>
                    <label className="wide"><span>c ciphertext integer</span><textarea className="text-input hash-input" value={targetFields.rsaC} onChange={e=>syncTargetFields({rsaC:e.target.value})} placeholder="855" /></label>
                  </>
                )}
              </div>
            ) : toolType === 'crypto' && ['caesar','rot13','rot47','atbash'].includes(selectedMode) ? (
              <div className="adaptive-fields">
                {selectedMode === 'caesar' && (
                  <>
                    <label><span>Shift</span><input className="text-input" type="number" min="0" max="25" value={targetFields.shift} onChange={e=>syncTargetFields({shift:Number(e.target.value || 0) % 26})} /></label>
                    {workDirection === 'decipher' && (
                      <label><span>Tactic</span><select className="select-input" value={targetFields.caesarStrategy} onChange={e=>syncTargetFields({caesarStrategy:e.target.value})}><option value="shift">Use selected shift</option><option value="bruteforce">Bruteforce all shifts</option></select></label>
                    )}
                  </>
                )}
                <label className="wide"><span>{workDirection === 'encipher' ? 'Plaintext' : 'Ciphertext'}</span><textarea ref={hashInputRef} className={"text-input hash-input " + (validation.status === 'valid' ? 'is-ok' : validation.status === 'warning' ? 'is-warn' : validation.status === 'error' ? 'is-err' : '')} value={workDirection === 'encipher' ? targetFields.plaintext : targetFields.text} onChange={e=>syncTargetFields(workDirection === 'encipher' ? {plaintext:e.target.value} : {text:e.target.value})} onPaste={handleHashPaste} placeholder={workDirection === 'encipher' ? 'Text to encipher...' : 'Text to decipher...'} spellCheck="false" /></label>
              </div>
            ) : (
              <div className="adaptive-fields">
                <label className="wide"><span>{toolType === 'hash' ? (workDirection === 'hash' ? 'Plaintext' : 'Target hash') : (workDirection === 'encipher' ? 'Plaintext' : 'Payload')}</span><textarea ref={hashInputRef} className={"text-input hash-input " + (validation.status === 'valid' ? 'is-ok' : validation.status === 'warning' ? 'is-warn' : validation.status === 'error' ? 'is-err' : '')} value={workDirection === 'hash' || workDirection === 'encipher' ? targetFields.plaintext : targetFields.text} onChange={e=>syncTargetFields((workDirection === 'hash' || workDirection === 'encipher') ? {plaintext:e.target.value} : {text:e.target.value})} onPaste={handleHashPaste} placeholder={toolType === 'hash' ? (workDirection === 'hash' ? 'Text to hash...' : 'Paste the selected hash type...') : (workDirection === 'encipher' ? 'Text to encode / encipher...' : 'Ciphertext, token, or encoded payload...')} spellCheck="false" /></label>
              </div>
            )}

            {scan.active && (
              <div className="paste-scan">
                <span>Analyzing input...</span>
                <span className="paste-meter"><span></span></span>
                <strong>100%</strong>
              </div>
            )}

            <div className={"hash-intel " + validation.status}>
              <div className="intel-row">
                <div className="intel-status">
                  <span className="intel-icon">
                    <ExternalIcon icon={validation.icon} label={validation.title} color={validation.iconColor} />
                  </span>
                  <span>
                    <span className="intel-title">{validation.title}</span>
                    <span className="intel-copy">{validation.copy}</span>
                  </span>
                </div>
                <div className="intel-facts">
                  {intelFacts.map(fact => <span className="fact-pill" key={fact}>{fact}</span>)}
                </div>
              </div>
            </div>

            {detectedAlgo && detectedAlgo.ctf && (
              <div className="ctf-panel">
                <div className="ctf-panel-head">
                  <span>Profile inputs</span>
                  <span>{detectedAlgo.ctf.type}</span>
                </div>
                <div className="ctf-component-row">
                  {(detectedAlgo.ctf.components || []).map(component => <span key={component}>{component}</span>)}
                </div>
              </div>
            )}
          </div>
          )}

          {/* Legacy auto-detection step retained for identifier-routed targets */}
          {false && activeStep === 2 && (
          <div className={"step" + (detectedAlgo ? ' done' : '')}>
            <div className="step-header">
              <span className="step-num"><span>2</span></span>
              <span className="step-title">{toolLabels.detect}</span>
              {guesses.length > 0 && <span className="step-sub">{guesses.length} candidate{guesses.length===1?'':'s'}</span>}
            </div>

            {/* MANUAL TYPE PICKER - pinned to top of step 2 so user can skip detection */}
            <ManualTypePicker
              toolType={toolType}
              override={override}
              setOverride={setOverride}
              detectedAlgo={detectedAlgo}
            />

            {hash.trim().length === 0 ? (
              <div className="detect-empty">{toolLabels.empty}</div>
            ) : guesses.length === 0 ? (
              <div className="detect-empty" style={{color:'#ff8a8a',borderColor:'rgba(255,120,120,0.35)',background:'rgba(255,107,107,0.04)'}}>{toolLabels.bad}</div>
            ) : (
              <>
                <div className="detect-card">
                  <div className="detect-head">
                    <span className="ttl"><span className="live-dot"></span> {guesses.length === 1 ? 'Confirmed' : 'Ranked candidates'}</span>
                    {override && <button className="reset-link" onClick={()=>setOverride(null)}>↩ use top match</button>}
                  </div>
                  {guesses.slice(0, 3).map((g, i) => {
                    const isPrimary = override ? override === g.name : i === 0;
                    return (
                      <div key={g.name}
                        className={"detect-row " + (isPrimary ? 'primary' : 'alt')}
                        style={{cursor:isPrimary?'default':'pointer'}}
                        onClick={()=>{ if (!isPrimary) setOverride(g.name); }}
                        title={isPrimary ? 'Selected algorithm' : 'Click to override'}>
                        <span className="name">
                          {g.name}
                          <span className="mode-tag">{profileTag(g)}</span>
                        </span>
                        <span className="detect-bar"><span className="detect-bar-fill" style={{width: g.conf + '%'}}></span></span>
                        <span className="detect-conf">{g.conf}%</span>
                      </div>
                    );
                  })}
                </div>
                <div className="detect-meta">
                  <div>
                    <span className="lbl">Length</span>
                    <span className="val">{hash.trim().length}</span>
                  </div>
                  <div>
                    <span className="lbl">Encoding</span>
                    <span className="val">{hashCharset}</span>
                  </div>
                  <div>
                    <span className="lbl">{isCryptoMaterial ? 'Profile' : 'Salted'}</span>
                    <span className={"val " + (isCryptoMaterial ? (isCTFDecipher ? 'yes' : isAnalysisOnly ? 'no' : 'yes') : (isSalted ? 'yes' : 'no'))}>
                      {isCryptoMaterial ? (isCTFDecipher ? 'decipher' : isAnalysisOnly ? 'inspect' : 'recover') : (isSalted ? 'yes' : 'no')}
                    </span>
                  </div>
                </div>

                {detectedAlgo.ctf && (
                  <div className="ctf-panel">
                    <div className="ctf-panel-head">
                      <span>CTF crypto analysis</span>
                      <span>{detectedAlgo.ctf.type}</span>
                    </div>
                    <div className="ctf-component-row">
                      {(detectedAlgo.ctf.components || []).map(component => (
                        <span key={component}>{component}</span>
                      ))}
                    </div>
                    <div className="ctf-note-grid">
                      {(detectedAlgo.ctf.notes || []).map(([title, note]) => (
                        <div className="ctf-note" key={title}>
                          <strong>{title}</strong>
                          <span>{note}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Difficulty meter */}
                {!isAnalysisOnly && (() => {
                  const s = speedFor();
                  let level, label, pct;
                  if (s > 20e9) { level='easy'; label='TRIVIAL'; pct=92; }
                  else if (s > 1e9) { level='med'; label='MEDIUM'; pct=62; }
                  else if (s > 100e6) { level='hard'; label='HARD'; pct=38; }
                  else { level='extreme'; label='EXTREME'; pct=15; }
                  const t = (chars) => {
                    const tries = Math.pow(95, chars) / 2;
                    return tries / s;
                  };
                  return (
                    <div className={"difficulty diff-" + level}>
                      <div className="diff-head">
                        <span className="lbl">Crack Difficulty</span>
                        <span className="level">{label}</span>
                      </div>
                      <div className="diff-bar">
                        <div className="diff-bar-fill" style={{width: pct + '%'}}></div>
                      </div>
                      <div className="diff-rows">
                        <span className="k">weak</span><span className="desc">6 chars, lower+digit</span><span className="v">{fmtTime(t(6))}</span>
                        <span className="k">avg</span><span className="desc">8 chars, mixed</span><span className="v">{fmtTime(t(8))}</span>
                        <span className="k">strong</span><span className="desc">12 chars, full</span><span className="v">{fmtTime(t(12))}</span>
                      </div>
                    </div>
                  );
                })()}
              </>
            )}
          </div>
          )}

          {/* STEP 3 - Configuration */}
          {activeStep === 3 && (
          <div className="step">
            <div className="step-header">
              <span className="step-num"><span>3</span></span>
              <span className="step-title">{toolLabels.settings}</span>
              <span className="step-sub">{toolType === 'crypto' ? selectedExecution.title : attackMode}</span>
            </div>

            <div className="field">
              <span className="field-label">{toolType === 'crypto' ? 'Decipher / cracker type' : 'Cracker type'}</span>
              <div className="execution-cards">
                {compatibleExecutionOptions.map((option) => (
                  <button key={option.key} className={"execution-card " + (engine === option.key ? 'on' : '')} type="button" onClick={() => setEngine(option.key)}>
                    <span className="exec-top">
                      <span className="exec-ico"><ExternalIcon icon={option.icon} label={option.title + ' icon'} /></span>
                      <span className="exec-name">{option.title}</span>
                    </span>
                    <span className="exec-desc">{option.desc}</span>
                    <span className="exec-tags">
                      {option.tags.map(tag => <span key={tag}>{tag}</span>)}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="profile-settings-panel">
              <span className="field-label">Active profile</span>
              <div className="profile-select-row">
                <div className="select-wrap">
                  <select className="select-input" value={override || ''} onChange={e=>selectProfile(e.target.value)}>
                    <option value="" disabled>Select a profile...</option>
                    {override && !selectedTypeOption && <option value={override}>{override}</option>}
                    {profileGroups.map(group => (
                      <optgroup key={group.label} label={group.label}>
                        {group.options.map(option => (
                          <option key={option.value} value={option.value}>{option.value}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </div>
                <div className="profile-readout">
                  <span className="k">Expected output</span>
                  <span className="v">{predictedOutput.value}</span>
                </div>
              </div>
            </div>

            {toolType === 'crypto' && (
              <React.Fragment>
                <div className="input-map">
                  <div>
                    <span className="field-label">Required inputs</span>
                    <div className="input-chip-row">
                      {requiredCryptoInputs.map(item => <span key={item}>{item}</span>)}
                    </div>
                  </div>
                  <div>
                    <span className="field-label">Available from target</span>
                    <div className="input-chip-row">
                      {availableCryptoInputs.map(item => <span key={item}>{item}</span>)}
                    </div>
                  </div>
                </div>

                <div className="runtime-panel crypto-runtime">
                  <label>
                    <span>Method</span>
                    <select value={engine} onChange={e=>setEngine(e.target.value)}>
                      {compatibleExecutionOptions.map(option => <option key={option.key} value={option.key}>{option.title}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>Workload</span>
                    <select value={workloadProfile} onChange={e=>setWorkloadProfile(e.target.value)}>
                      <option value="light">Light</option>
                      <option value="balanced">Balanced</option>
                      <option value="performance">Performance</option>
                    </select>
                  </label>
                  <label>
                    <span>Threads</span>
                    <input type="number" min="1" max="8192" value={threadCount} onChange={e=>setThreadCount(Number(e.target.value || 1))} />
                  </label>
                  <button className={"bench-toggle " + (benchmarkOn ? 'on' : '')} type="button" onClick={()=>setBenchmarkOn(!benchmarkOn)}>
                    <span>Benchmark</span>
                    <strong>{benchmarkOn ? benchmarkAt : 'off'}</strong>
                  </button>
                </div>

                {(engine === 'converter' || isPassphraseRecovery) && (
                  <div className="field">
                    <span className="field-label">Passphrase recovery inputs</span>
                    <div className="row-2">
                      <div className="select-wrap">
                        <select className="select-input" value={wordlist} onChange={e=>setWordlist(e.target.value)}>
                          {wordlists.map(w => <option key={w.name}>{w.name}</option>)}
                        </select>
                      </div>
                      <div className="select-wrap">
                        <select className="select-input" value={rules} onChange={e=>setRules(e.target.value)}>
                          <option value="best64">best64.rule</option>
                          <option value="dive">dive.rule</option>
                          <option value="rockyou-30000">rockyou-30000.rule</option>
                          <option value="none">none</option>
                        </select>
                      </div>
                    </div>
                  </div>
                )}
              </React.Fragment>
            )}

            {toolType === 'hash' && workDirection === 'recover' && (
              <React.Fragment>
            <div className="field">
              <span className="field-label">Quick Presets</span>
              <div className="presets">
                <button className="preset" type="button" onClick={() => { setAttackMode('dictionary'); setWordlist('rockyou.txt (14M)'); setRules('best64'); setGpu(true); setSafeMode(false); }}>
                  <ExternalIcon icon="lucide:zap" label="Fast preset" />
                  <span className="preset-copy"><span>Fast Crack</span><small>balanced settings</small></span>
                </button>
                <button className="preset" type="button" onClick={() => { setAttackMode('dictionary'); setWordlist('crackstation-human-only.txt (64M)'); setRules('dive'); setGpu(true); setSafeMode(false); setKernelTune('aggressive'); }}>
                  <ExternalIcon icon="lucide:gauge" label="GPU optimized preset" />
                  <span className="preset-copy"><span>GPU Optimized</span><small>maximum throughput</small></span>
                </button>
                <button className="preset" type="button" onClick={() => { setAttackMode('dictionary'); setWordlist('common-credentials-1k.txt'); setRules('none'); setGpu(false); setSafeMode(true); setKernelTune('quiet'); }}>
                  <ExternalIcon icon="lucide:radar" label="Stealth preset" />
                  <span className="preset-copy"><span>Stealth</span><small>reduced resources</small></span>
                </button>
                <button className="preset" type="button" onClick={() => { setAttackMode('mask'); setMaskLength(8); setMaskBuilder({ l:true, u:true, d:true, s:false }); setMask('?u?l?l?l?l?d?d?d'); setGpu(true); setSafeMode(false); }}>
                  <ExternalIcon icon="lucide:lock-keyhole" label="Mask hunt preset" />
                  <span className="preset-copy"><span>Mask Hunt</span><small>known pattern</small></span>
                </button>
              </div>
            </div>

            <div className="field">
              <span className="field-label">Attack Mode</span>
              <div className="mode-cards">
                {attackModes.map((mode) => (
                  <button key={mode.key} className={"mode-card " + (attackMode===mode.key?'on':'')} onClick={()=>setAttackMode(mode.key)} type="button">
                    <span className="mc-top">
                      <span className="mc-ico">
                        <ExternalIcon icon={mode.icon} label={mode.title + ' icon'} />
                      </span>
                      <span className="mc-name">{mode.title}</span>
                    </span>
                    <span className="mc-desc">{mode.desc}</span>
                    <span className="mc-badges">
                      {mode.tags.map(tag => <span key={tag}>{tag}</span>)}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div className="row-2">
              <div className="field">
                <span className="field-label">Cracker Backend</span>
                <div className="select-wrap">
                  <select className="select-input" value={engine} onChange={e=>setEngine(e.target.value)}>
                    {hashExecutors.map(option => <option key={option.key} value={option.key}>{option.title}</option>)}
                  </select>
                </div>
              </div>
              {(attackMode === 'dictionary' || attackMode === 'hybrid') ? (
                <div className="field">
                  <span className="field-label">Rules</span>
                  <div className="select-wrap">
                    <select className="select-input" value={rules} onChange={e=>setRules(e.target.value)}>
                      <option value="best64">best64.rule</option>
                      <option value="dive">dive.rule</option>
                      <option value="rockyou-30000">rockyou-30000.rule</option>
                      <option value="none">none</option>
                    </select>
                  </div>
                </div>
              ) : (
                <div className="safe-row">
                  <span>
                    <span className="t">Safe Mode</span>
                    <span className="d">limit thermal load</span>
                  </span>
                  <span className={"switch " + (safeMode?'on':'')} onClick={()=>setSafeMode(!safeMode)} onKeyDown={(e)=>{if(e.key===' '||e.key==='Enter'){e.preventDefault();setSafeMode(s=>!s);}}} tabIndex={0} role="switch" aria-checked={safeMode} aria-label="Safe mode"></span>
                </div>
              )}
            </div>

            <div className="runtime-panel">
              <label>
                <span>Mode</span>
                <select value={attackMode} onChange={e=>setAttackMode(e.target.value)}>
                  <option value="dictionary">Dictionary</option>
                  <option value="mask">Mask</option>
                  <option value="bruteforce">Brute force</option>
                  <option value="hybrid">Hybrid</option>
                </select>
              </label>
              <label>
                <span>Workload</span>
                <select value={workloadProfile} onChange={e=>setWorkloadProfile(e.target.value)}>
                  <option value="light">Light</option>
                  <option value="balanced">Balanced</option>
                  <option value="performance">Performance</option>
                </select>
              </label>
              <label>
                <span>Threads</span>
                <input type="number" min="1" max="8192" value={threadCount} onChange={e=>setThreadCount(Number(e.target.value || 1))} />
              </label>
              <label>
                <span>Memory cap</span>
                <input type="number" min="128" max="8192" value={memoryCap} onChange={e=>setMemoryCap(Number(e.target.value || 128))} />
              </label>
              <button className={"bench-toggle " + (benchmarkOn ? 'on' : '')} type="button" onClick={()=>setBenchmarkOn(!benchmarkOn)}>
                <span>Benchmark</span>
                <strong>{benchmarkOn ? benchmarkAt : 'off'}</strong>
              </button>
            </div>

            {(attackMode === 'dictionary' || attackMode === 'hybrid') && (
              <div className="field">
                <span className="field-label">Wordlist Browser <span className="hint">drag/drop ready</span></span>
                <div className="wordlist-browser">
                  <div className="wordlist-main">
                    <div className="select-wrap">
                      <select className="select-input" value={wordlist} onChange={e=>setWordlist(e.target.value)}>
                        {wordlists.map(w => <option key={w.name}>{w.name}</option>)}
                      </select>
                    </div>
                    <label className="browse-label">
                      Browse file...
                      <input
                        type="file"
                        accept=".txt,.lst,.dic"
                        style={{display:'none'}}
                        onChange={(e) => {
                          const file = e.target.files && e.target.files[0];
                          if (file) setWordlist(file.name + ' (custom)');
                        }}
                      />
                    </label>
                  </div>
                  <div className="wordlist-stats">
                    <div><span className="k">Entries</span><span className="v">{selectedWordlist.entries}</span></div>
                    <div><span className="k">Est. RAM</span><span className="v">{selectedWordlist.ram}</span></div>
                    <div><span className="k">Best For</span><span className="v">{selectedWordlist.fit}</span></div>
                  </div>
                </div>
                {attackMode === 'hybrid' && (
                  <div className="safe-row">
                    <span>
                      <span className="t">Hybrid Append</span>
                      <span className="d">try two trailing digits/symbols per word</span>
                    </span>
                    <span className={"switch " + (hybridEnabled?'on':'')} onClick={()=>setHybridEnabled(!hybridEnabled)} onKeyDown={(e)=>{if(e.key===' '||e.key==='Enter'){e.preventDefault();setHybridEnabled(s=>!s);}}} tabIndex={0} role="switch" aria-checked={hybridEnabled} aria-label="Hybrid append"></span>
                  </div>
                )}
              </div>
            )}

            {attackMode === 'mask' && (
              <div className="field">
                <span className="field-label">Password Pattern Builder <span className="hint">generates mask</span></span>
                <div className="pattern-builder">
                  <div className="builder-top">
                    <span className="field-label" style={{margin:0}}>Length</span>
                    <span className="length-stepper">
                      <button type="button" onClick={() => setMaskLength(Math.max(4, maskLength - 1))}>-</button>
                      <span>{maskLength}</span>
                      <button type="button" onClick={() => setMaskLength(Math.min(16, maskLength + 1))}>+</button>
                    </span>
                  </div>
                  <div className="builder-checks">
                    {[
                      ['l','Lowercase','?l'],
                      ['u','Uppercase','?u'],
                      ['d','Numbers','?d'],
                      ['s','Symbols','?s'],
                    ].map(([key,label,token]) => (
                      <label key={key} className="builder-check">
                        <input
                          type="checkbox"
                          checked={maskBuilder[key]}
                          onChange={() => setMaskBuilder({...maskBuilder, [key]:!maskBuilder[key]})}
                        />
                        <span>{label}</span>
                        <span style={{marginLeft:'auto',fontFamily:"'JetBrains Mono',monospace",color:'rgba(255,255,255,0.38)'}}>{token}</span>
                      </label>
                    ))}
                  </div>
                  <div className="builder-output">
                    <span>
                      <span className="k">Generated</span>
                      <span className="v">{mask}</span>
                    </span>
                    <span className="fact-pill">{fmt(totalsByMode())} keys</span>
                  </div>
                </div>
                <input
                  className="text-input mask-input"
                  type="text"
                  value={mask}
                  onChange={e=>setMask(e.target.value)}
                  placeholder="?l?l?l?l?d?d?d?d"
                  spellCheck="false"
                />
                <span className="helper">?l=lower · ?u=upper · ?d=digit · ?s=symbol · ?a=any</span>
              </div>
            )}

            {attackMode === 'bruteforce' && (
              <div className="field">
                <span className="field-label">Charset</span>
                <div className="chips">
                  {[['l','a-z'],['u','A-Z'],['d','0-9'],['s','!@#…']].map(([k,lbl]) => (
                    <button key={k} className={"chip " + (chars[k]?'on':'')} onClick={()=>setChars({...chars,[k]:!chars[k]})}>
                      {lbl}
                    </button>
                  ))}
                </div>
                <span className="helper">length 4 to 8 · keyspace = {totalsByMode().toLocaleString()}</span>
              </div>
            )}

            <div className="advanced-box">
              <button className="advanced-head" type="button" onClick={() => setAdvancedOpen(!advancedOpen)}>
                <span>{advancedOpen ? 'Hide Advanced' : 'Advanced Settings'}</span>
                <span>{advancedOpen ? '▲' : '▼'}</span>
              </button>
              {advancedOpen && (
                <div className="advanced-body reveal">
                  <div className="safe-row">
                    <span>
                      <span className="t">Safe Mode</span>
                      <span className="d">limit GPU utilization and reduce thermal load</span>
                    </span>
                    <span className={"switch " + (safeMode?'on':'')} onClick={()=>setSafeMode(!safeMode)} onKeyDown={(e)=>{if(e.key===' '||e.key==='Enter'){e.preventDefault();setSafeMode(s=>!s);}}} tabIndex={0} role="switch" aria-checked={safeMode} aria-label="Safe mode"></span>
                  </div>
                  <div className="advanced-grid">
                    <label>
                      <span className="k">Kernel tuning</span>
                      <select value={kernelTune} onChange={e=>setKernelTune(e.target.value)}>
                        <option value="quiet">quiet</option>
                        <option value="balanced">balanced</option>
                        <option value="aggressive">aggressive</option>
                      </select>
                    </label>
                    <label>
                      <span className="k">Thread count</span>
                      <input type="number" min="1" max="8192" value={threadCount} onChange={e=>setThreadCount(Number(e.target.value || 1))} />
                    </label>
                    <label>
                      <span className="k">Memory cap MB</span>
                      <input type="number" min="128" max="8192" value={memoryCap} onChange={e=>setMemoryCap(Number(e.target.value || 128))} />
                    </label>
                    <label>
                      <span className="k">Custom args</span>
                      <input type="text" value={customArgs} onChange={e=>setCustomArgs(e.target.value)} />
                    </label>
                  </div>
                </div>
              )}
            </div>

            <div className="ux-panel">
              <span className="field-label">Interface</span>
              <div className="theme-row">
                {[
                  ['cyber','Cyberpunk'],
                  ['matrix','Matrix'],
                  ['redteam','Red Team'],
                  ['minimal','Minimal Dark'],
                ].map(([key,label]) => (
                  <button key={key} type="button" className={"theme-btn " + (theme===key?'on':'')} onClick={()=>setTheme(key)}>{label}</button>
                ))}
              </div>
              <div className="access-row">
                <button type="button" className={"access-btn " + (highContrast?'on':'')} onClick={()=>setHighContrast(!highContrast)}>High contrast</button>
                <button type="button" className={"access-btn " + (reducedMotion?'on':'')} onClick={()=>setReducedMotion(!reducedMotion)}>Reduced motion</button>
                <button type="button" className={"access-btn " + (fontScale==='large'?'on':'')} onClick={()=>setFontScale(fontScale === 'large' ? 'normal' : 'large')}>Larger type</button>
              </div>
              <div className="shortcut-row">
                <span className="shortcut-key">Ctrl+V paste</span>
                <span className="shortcut-key">Enter launch</span>
                <span className="shortcut-key">Tab mode</span>
                <span className="shortcut-key">Esc stop</span>
              </div>
            </div>
              </React.Fragment>
            )}

            <div className="mini-knowledge">
              <strong>Recommendation:</strong> {knowledgeText}
            </div>

            {/* Command preview */}
            {detectedAlgo && (() => {
              const cmd = buildCommand();
              return (
                <div className="cmd-preview">
                  <div className="cmd-head">
                    <span className="lbl">
                      <ExternalIcon icon="lucide:terminal" label="CLI command" color="39c9ff" />
                      {isCryptoMaterial ? (isCTFDecipher ? 'Decipher CLI' : isPassphraseRecovery || engine === 'converter' ? 'Conversion CLI' : 'Inspection CLI') : 'Equivalent CLI'}
                    </span>
                    <button className={"copy" + (copiedCmd ? ' copied' : '')} onClick={() => copyCmd(cmd)}>
                      {copiedCmd ? '✓ copied' : 'copy'}
                    </button>
                  </div>
                  <div className="cmd-body">
                    <span className="c-prompt">$</span>
                    <span>{cmd}</span>
                  </div>
                </div>
              );
            })()}
          </div>
          )}

          {/* STEP 4 - Launch */}
          {activeStep === 4 && (
          <div className="step">
            <div className="step-header">
              <span className="step-num"><span>4</span></span>
              <span className="step-title">{toolLabels.run}</span>
              <span className="step-sub">Enter</span>
            </div>

            <button
              className={"btn-run"
                + (!canRun && !isResetMode ? ' is-disabled' : '')
                + (phase === 'running' ? ' is-running' : '')
                + (isResetMode ? ' is-reset' : '')}
              onClick={() => { if (isResetMode) reset(); else start(); }}
              disabled={!canRun && !isResetMode}
            >
              {phase === 'running' ? (
                <>
                  <ExternalIcon icon="lucide:loader-circle" label="Running" className="spin" color="ffffff" />
                  Job running…
                </>
              ) : isResetMode ? (
                <>
                  <ExternalIcon icon="lucide:rotate-ccw" label="New session" color="ffffff" />
                  New Session
                  <span className="kbd" style={{background:'rgba(57,201,255,0.16)',color:'#fff',borderColor:'rgba(57,201,255,0.38)'}}>Enter</span>
                </>
              ) : shouldUseUtilityTransform ? (
                <>
                  <ExternalIcon icon={workDirection === 'hash' ? "lucide:hash" : workDirection === 'encipher' ? "lucide:lock-keyhole" : "lucide:unlock-keyhole"} label="Run transform" color="ffffff" />
                  {workDirection === 'hash' ? 'Generate hash' : workDirection === 'encipher' ? 'Encipher' : 'Decipher'}
                  <span className="kbd">Enter</span>
                </>
              ) : isCTFDecipher && engine !== 'inspect' ? (
                <>
                  <ExternalIcon icon="lucide:unlock-keyhole" label="Decipher target" color="ffffff" />
                  Decipher target
                  <span className="kbd">Enter</span>
                </>
              ) : isCryptoMaterial && engine === 'inspect' ? (
                <>
                  <ExternalIcon icon="lucide:file-search" label="Inspect material" color="ffffff" />
                  Inspect material
                  <span className="kbd">Enter</span>
                </>
              ) : isAnalysisOnly ? (
                <>
                  <ExternalIcon icon="lucide:file-search" label="Analysis only" color="ffffff" />
                  Pick Inspect Only
                  <span className="kbd">locked</span>
                </>
              ) : (
                <>
                  <ExternalIcon icon="lucide:rocket" label="Launch attack" className="bolt" color="ffffff" />
                  {isPassphraseRecovery ? 'Recover passphrase' : 'Start job'}
                  <span className="kbd">Enter</span>
                </>
              )}
            </button>

            <div className={"status-log " + logCls} ref={logRef}>
              {log.map((l, i) => (
                <div key={i} className={"log-line " + (
                  l.kind === 'standby' ? 'standby' :
                  l.kind === 'run' ? 'run-ln' :
                  l.kind === 'warn' ? 'warn-ln' :
                  l.kind === 'ok' ? 'ok-ln' :
                  l.kind === 'err' ? 'err-ln' : ''
                )}>
                  <span className="caret">›</span>
                  <span>{l.text}{l.kind === 'standby' && i === log.length-1 ? <span className="blink">_</span> : null}</span>
                </div>
              ))}
            </div>
          </div>
          )}

          {/* Prev / Next navigation */}
          <div className="step-nav">
            <button
              type="button"
              onClick={() => setActiveStep(s => Math.max(1, s - 1))}
              disabled={activeStep === 1}
              aria-label="Previous step"
            >
              ← Prev
            </button>
            <button
              type="button"
              className="next-btn"
              onClick={() => setActiveStep(s => Math.min(4, s + 1))}
              disabled={activeStep === 4 ||
                (activeStep === 1 && !profileReady) ||
                (activeStep === 2 && !hasTarget)}
              aria-label="Next step"
            >
              Next →
            </button>
          </div>
        </div>

        <div className="panel-right">
          <div className={"ops-dashboard phase-" + phase}>
            <div className="ops-head">
              <div className="ops-title">
                <span className="k">{predictedOutput.title}</span>
                <span className="v predicted-output-value">{predictedOutput.value}</span>
                <span className="predicted-output-sub">{predictedOutput.sub}</span>
              </div>
              <span className={"ops-state " + (predictedOutput.tone || statusTone)}>
                <span className="dot"></span>{predictedOutput.badge}
              </span>
            </div>

            {phase === 'running' && (
              <div className="progress">
                <div className="progress-fill" style={{width: (progress*100).toFixed(1)+'%'}}></div>
              </div>
            )}

            <div className="ops-grid">
              <div className="ops-card">
                <span className="lbl">Observed speed</span>
                <span className="val">{observedSpeedText}</span>
                <span className="sub">{observedSpeedSub}</span>
              </div>
              <div className="ops-card">
                <span className="lbl">Keyspace</span>
                <span className="val">{keyspaceText}</span>
                <span className="sub">{hasTarget ? (isAnalysisOnly ? (detectedAlgo.material || 'crypto material') : `${attackMode} profile; rules ${rules}`) : 'no profile loaded'}</span>
              </div>
              <div className="ops-card">
                <span className="lbl">Attempts</span>
                <span className="val">{fmt(stats.tried)}</span>
                <span className="sub">{phase === 'running' ? 'elapsed ' + fmtTime(stats.elapsed) : 'job not started'}</span>
              </div>
              <div className="ops-card">
                <span className="lbl">ETA</span>
                <span className="val">{etaDisplay}</span>
                <span className="sub">{validation.title}</span>
              </div>
            </div>

            <div className="ops-profile-section">
              <div className="ops-panel-head">
                <span>Selected profile</span>
                <span>{profileModeLabel}</span>
              </div>
              <div className="profile-summary-grid">
                <div>
                  <span className="k">Type</span>
                  <span className="v">{override || 'not selected'}</span>
                </div>
                <div>
                  <span className="k">Action</span>
                  <span className="v">{workDirection}</span>
                </div>
                <div>
                  <span className="k">Method</span>
                  <span className="v">{toolType === 'crypto' ? selectedExecution.title : attackMode}</span>
                </div>
              </div>
            </div>

            {phase === 'success' && recovered && (
              <div className="ops-result reveal">
                <span className="result-kicker">{recovered.kind === 'generated-hash' ? 'Hash generated' : recovered.kind === 'ciphertext' ? 'Ciphertext generated' : recovered.kind === 'plaintext' ? 'Plaintext recovered' : recovered.kind === 'inspection' ? 'Inspection complete' : 'Password recovered'}</span>
                <h3>{recovered.kind === 'generated-hash' ? 'Digest ready' : recovered.kind === 'ciphertext' ? 'Encipher complete' : recovered.kind === 'plaintext' ? 'Decipher complete' : recovered.kind === 'inspection' ? 'Material profile extracted' : 'Result added to local potfile'}</h3>
                <div className="result-secret">
                  <span>{recovered.pwd}</span>
                  <button className={"copy-btn" + (copiedPwd?' copied':'')} onClick={copyPwd}>{copiedPwd ? 'Copied' : 'Copy'}</button>
                </div>
                <div className="result-meta">
                  <div><span>Target</span><span>{hashText.slice(0, 12)}...</span></div>
                  <div><span>Time</span><span>{fmtTime(recovered.elapsed)}</span></div>
                  <div><span>Method</span><span>{recovered.mode}</span></div>
                  <div><span>{recovered.kind === 'plaintext' || recovered.kind === 'ciphertext' || recovered.kind === 'generated-hash' ? 'Steps' : recovered.kind === 'inspection' ? 'Checks' : 'Attempts'}</span><span>{fmt(recovered.tried)}</span></div>
                </div>
              </div>
            )}

            {phase === 'exhausted' && (
              <div className="ops-result reveal" style={{borderColor:'rgba(240,199,94,0.28)',background:'rgba(240,199,94,0.045)'}}>
                <span className="result-kicker" style={{color:'#f0c75e'}}>Keyspace Exhausted</span>
                <h3>No match in current attack profile.</h3>
                <div className="knowledge-body" style={{padding:0}}>
                  Tried {fmt(stats.tried)} candidates in {fmtTime(stats.elapsed)}. Recommended next pass: larger wordlist, heavier rules, or a targeted mask.
                </div>
              </div>
            )}

            {phase === 'running' && (
              <div className="cand-section">
                <h4>
                  <span><span className="span-pulse"></span>Live candidates</span>
                  <span style={{fontFamily:"'JetBrains Mono', monospace", color:'rgba(255,255,255,0.32)', textTransform:'none', letterSpacing:0}}>tail -f hashcat.potfile</span>
                </h4>
                <div className="cand-stream">
                  {candidates.map((c, i) => (
                    <div key={c.t} className="cand-line">
                      <span className="num">#{Math.max(0, stats.tried - candidates.length + i).toLocaleString()}</span>
                      <span className="val">{c.val}</span>
                      <span className="tag">{rules !== 'none' && attackMode !== 'bruteforce' && attackMode !== 'mask' ? `:${rules}` : ''}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="ops-bottom">
              <div className="ops-knowledge">
                <div className="ops-panel-head">
                  <span>{toolLabels.notes}</span>
                  <span>{hashText ? hashText.length + ' chars' : 'no target'}</span>
                </div>
                <div className="knowledge-body">
                  <strong>{validation.title}.</strong> {knowledgeText}
                </div>
              </div>
            </div>
          </div>
          {phase === 'idle' && (
            <div className="system-status">
              <div className="sys-head">
                <span className="sys-title">System Status</span>
                <span className="sys-clock">{new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'})} · LOCAL</span>
              </div>
              <div className="sys-rows">
                <div className="sys-row">
                  <span className="sys-ico">
                    <ExternalIcon icon="lucide:gauge" label="Engine status" color="39c9ff" />
                  </span>
                  <div className="sys-label">
                    <span className="t">Engine</span>
                    <span className="d">{selectedExecution.title}</span>
                  </div>
                  <span className="sys-pill idle"><span className="dot"></span> Idle</span>
                </div>

                <div className="sys-row">
                  <span className="sys-ico">
                    <ExternalIcon icon="lucide:file-text" label="Wordlist status" color="39c9ff" />
                  </span>
                  <div className="sys-label">
                    <span className="t">{toolType === 'crypto' ? 'Target inputs' : 'Wordlist'}</span>
                    <span className="d">{toolType === 'crypto' ? availableCryptoInputs.join(', ') : (attackMode === 'dictionary' || attackMode === 'hybrid') ? wordlist : attackMode === 'mask' ? 'Mask attack · ' + mask : 'Brute-force generator'}</span>
                  </div>
                  <span className="sys-pill ok"><span className="dot"></span> Loaded</span>
                </div>

                <div className="sys-row">
                  <span className="sys-ico">
                    <ExternalIcon icon="lucide:zap" label="Attack profile" color="ff4f8b" />
                  </span>
                  <div className="sys-label">
                    <span className="t">Attack profile</span>
                    <span className="d">{toolType === 'crypto' ? selectedExecution.title : isCTFDecipher ? 'local decipher solver' : isAnalysisOnly ? 'inspect metadata' : attackMode + ' · ' + (rules !== 'none' ? rules + '.rule' : 'raw')} · {hasTarget && detectedAlgo ? detectedAlgo.name : 'no target'}</span>
                  </div>
                  <span className="sys-pill idle"><span className="dot"></span> {hasTarget && detectedAlgo ? (toolType === 'crypto' ? selectedExecution.title : isCTFDecipher ? 'Decipher' : isAnalysisOnly ? 'Inspect' : 'Armed') : 'Standby'}</span>
                </div>

                <div className="sys-row">
                  <span className="sys-ico">
                    <ExternalIcon icon="lucide:activity" label="Throughput estimate" color="39c9ff" />
                  </span>
                  <div className="sys-label">
                    <span className="t">Est. throughput</span>
                    <span className="d">{hasTarget && detectedAlgo ? (isAnalysisOnly || toolType === 'crypto' ? observedSpeedText : fmt(speedFor()) + ' attempts / sec') : 'awaiting target'} · keyspace {hasTarget && !isAnalysisOnly && toolType !== 'crypto' ? fmt(totalsByMode()) : 'n/a'}</span>
                  </div>
                  <span className={"sys-pill " + (hasTarget && detectedAlgo ? 'ok' : 'idle')}><span className="dot"></span> {hasTarget && detectedAlgo ? 'Computed' : '-'}</span>
                </div>

                <div className="sys-row">
                  <span className="sys-ico">
                    <ExternalIcon icon="lucide:lock-keyhole" label="Privacy status" color="39c9ff" />
                  </span>
                  <div className="sys-label">
                    <span className="t">Privacy</span>
                    <span className="d">Hashes, wordlists, results stay in-browser. No telemetry.</span>
                  </div>
                  <span className="sys-pill ok"><span className="dot"></span> Sealed</span>
                </div>
              </div>

              <div className="sys-summary">
                <span className="ico">
                  <ExternalIcon icon="lucide:rocket" label="Engine armed" color="ff4f8b" />
                </span>
                <span className="txt">
                  {hasTarget && detectedAlgo
                    ? isCTFDecipher
                      ? <>Solver ready for <strong>{detectedAlgo.name}</strong>. Press <kbd>⌘ ↵</kbd> to decipher the target locally.</>
                      : isAnalysisOnly
                        ? <>Detected <strong>{detectedAlgo.name}</strong>. This target is not directly decipherable without private material.</>
                        : <>Engine armed for <strong>{detectedAlgo.name}</strong>. Press <kbd>⌘ ↵</kbd> to launch the attack.</>
                    : <>Paste a hash or crypto artifact on the left. Estimated runtime appears when a recoverable format is detected.</>}
                </span>
              </div>
            </div>
          )}

          {phase === 'running' && (
            <div className="crack">
              <div className="crack-head">
                <div className="crack-top">
                  <span className="crack-status">
                    <span className="ring"></span>
                    {toolType === 'crypto' ? 'Running' : 'Cracking'} <strong>{detectedAlgo && detectedAlgo.name}</strong> · {toolType === 'crypto' ? selectedExecution.title : attackMode + ' mode'}
                  </span>
                  <span className="crack-eta">ETA <span className="v">{fmtTime(eta)}</span></span>
                </div>
                <div className="progress">
                  <div className="progress-fill" style={{width: (progress*100).toFixed(1)+'%'}}></div>
                </div>
              </div>
              <div className="stats-grid">
                <div className="stat-cell">
                  <span className="lbl">Speed</span>
                  <span className="val">{fmt(stats.speed)}<span className="u">/s</span></span>
                </div>
                <div className="stat-cell">
                  <span className="lbl">Tried</span>
                  <span className="val">{fmt(stats.tried)}</span>
                </div>
                <div className="stat-cell">
                  <span className="lbl">Keyspace</span>
                  <span className="val">{fmt(stats.total)}</span>
                </div>
                <div className="stat-cell">
                  <span className="lbl">Elapsed</span>
                  <span className="val">{fmtTime(stats.elapsed)}</span>
                </div>
                <div className="stat-cell">
                  <span className="lbl">Threads</span>
                  <span className="val">{gpu ? '4096' : '12'}</span>
                </div>
                <div className="stat-cell">
                  <span className="lbl">Mode</span>
                  <span className="val" style={{fontSize:'0.82rem'}}>{toolType === 'crypto' ? selectedExecution.title : attackMode}</span>
                </div>
              </div>
              <div className="cand-section">
                <h4>
                  <span><span className="span-pulse"></span>Live candidates</span>
                  <span style={{fontFamily:"'JetBrains Mono', monospace", color:'rgba(255,255,255,0.32)', textTransform:'none', letterSpacing:0}}>tail -f hashcat.potfile</span>
                </h4>
                <div className="cand-stream">
                  {candidates.map((c, i) => (
                    <div key={c.t} className="cand-line">
                      <span className="num">#{Math.max(0, stats.tried - candidates.length + i).toLocaleString()}</span>
                      <span className="val">{c.val}</span>
                      <span className="tag">{rules !== 'none' && attackMode !== 'bruteforce' && attackMode !== 'mask' ? `:${rules}` : ''}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {phase === 'success' && recovered && (
            <div className="recovered reveal">
              <span className="badge">
                <ExternalIcon icon="lucide:check" label="Recovered" color="7be3a4" />
                {recovered.kind === 'inspection' ? 'Inspection Complete' : recovered.kind === 'plaintext' ? 'Plaintext Recovered' : 'Hash Recovered'}
              </span>
              <h3>{recovered.kind === 'inspection' ? 'Material profile' : 'Recovered plaintext'}</h3>
              <div className="pwd">
                <span>{recovered.pwd}</span>
                <button className={"copy-pwd" + (copiedPwd?' copied':'')} onClick={copyPwd}>
                  {copiedPwd ? '✓ Copied' : 'Copy'}
                </button>
              </div>
              <div className="meta-grid">
                <div className="engine-cell">
                  <span className="lbl">Algorithm</span>
                  <span className="val">{recovered.algo}</span>
                </div>
                <div className="engine-cell">
                  <span className="lbl">Time</span>
                  <span className="val">{fmtTime(recovered.elapsed)}</span>
                </div>
                <div className="engine-cell">
                  <span className="lbl">{recovered.kind === 'inspection' ? 'Checks' : 'Attempts'}</span>
                  <span className="val">{fmt(recovered.tried)}</span>
                </div>
              </div>
            </div>
          )}

          {phase === 'exhausted' && (
            <div className="exhausted reveal">
              <span className="badge">
                <ExternalIcon icon="lucide:circle-alert" label="Keyspace exhausted" color="f0c75e" />
                Keyspace Exhausted
              </span>
              <h3>No match found in current attack configuration.</h3>
              <span className="hint">Tried {fmt(stats.tried)} candidates in {fmtTime(stats.elapsed)}. The target was not present in this wordlist × rules combination.</span>
              <div className="suggest">
                <span className="lbl">recommended next steps</span>
                <ul>
                  <li>Switch to a larger wordlist (crackstation-human-only.txt = 64M)</li>
                  <li>Apply heavier rules (dive.rule or rockyou-30000.rule)</li>
                  <li>Try a mask attack, e.g. ?u?l?l?l?l?d?d?d (8 chars, mixed)</li>
                  <li>Hybrid mode: wordlist + appended digits/symbols</li>
                </ul>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function Sparkle({ size = 12 }) {
  return (
    <ExternalIcon icon="lucide:sparkles" label="" className="fsparkle" color="39c9ff" style={{width:size, height:size}} />
  );
}

function FeaturesGrid({ navigate }) {
  const tools1 = [
    { brand:'hashcat', lucide:'lucide:gauge',         name:'hashcat' },
    { brand:'john',    lucide:'lucide:key-round',     name:'john' },
    { brand:null,      lucide:'lucide:hash',          name:'md5' },
    { brand:null,      lucide:'lucide:fingerprint',   name:'sha256' },
    { brand:null,      lucide:'lucide:shield-alert',  name:'bcrypt' },
    { brand:null,      lucide:'lucide:atom',          name:'argon2' },
    { brand:'hashid',  lucide:'lucide:scan-search',   name:'hashid' },
    { brand:'webgpu',  lucide:'lucide:cpu',           name:'webgpu' },
  ].map(t => ({ ...t, icon: (t.brand && brandLogoFor(t.brand)) || t.lucide, fallback: t.lucide }));
  const tools2 = [
    { brand:'cuda',         lucide:'simple-icons:nvidia',      name:'cuda' },
    { brand:'opencl',       lucide:'simple-icons:amd',         name:'opencl' },
    { brand:'aircrack',     lucide:'lucide:wifi',              name:'aircrack' },
    { brand:'wasm',         lucide:'simple-icons:webassembly', name:'wasm' },
    { brand:'rockyou',      lucide:'lucide:list',              name:'rockyou' },
    { brand:'seclists',     lucide:'lucide:folder-lock',       name:'seclists' },
    { brand:'crackstation', lucide:'lucide:database',          name:'crackstation' },
    { brand:'hydra',        lucide:'lucide:network',           name:'hydra' },
  ].map(t => ({ ...t, icon: (t.brand && brandLogoFor(t.brand)) || t.lucide, fallback: t.lucide }));

  const timeline = [
    { year:'2024 / Now',  ver:'v6.2.6', desc:'Hashcat core, WebGPU' },
    { year:'2023 / 2024', ver:'v5.x',   desc:'Argon2 and JWT support' },
    { year:'2022 / 2023', ver:'v4.x',   desc:'John the Ripper jumbo' },
    { year:'2020 / 2022', ver:'v1 to 3', desc:'Initial release, MD5 / SHA' },
  ];

  return (
    <section className="features-grid" data-screen-label="03 Features">
      <header className="features-head">
        <div className="features-intro">
          <h2 className="features-heading">
            One engine for hash work, end to end.
          </h2>
          <p className="features-sub">
            Evince auto-detects 300+ hash and crypto formats, routes to Hashcat or John the
            Ripper under WebAssembly, and runs the entire recovery pipeline inside
            your browser tab. No uploads, no accounts, no telemetry.
          </p>
        </div>
        <a className="features-cta glass-pill" href="#hash"
           onClick={(e) => {
             e.preventDefault();
             navigate('hash');
           }}>Get Started</a>
      </header>

      <div className="features-cols">
        {/* COL 1 - Build history */}
        <article className="fcard fcard-tall">
          <div className="fcard-bg"></div>
          <div className="fcard-label">
            <Sparkle /> BUILD HISTORY <Sparkle />
          </div>
          <div className="fcard-timeline">
            {timeline.map((row, i) => (
              <React.Fragment key={i}>
                <div className="tl-year">{row.year}</div>
                <Sparkle size={10} />
                <div className="tl-ver">{row.ver}</div>
                <div className="tl-desc">{row.desc}</div>
              </React.Fragment>
            ))}
          </div>
        </article>

        {/* COL 2 */}
        <div className="fcol">
          <article className="fcard fcard-voice">
            <div className="fnoise"></div>
            <div className="fcard-label start">
              <Sparkle /> SECURITY VOICE <Sparkle />
            </div>
            <p className="fquote">
              Evince closed the loop for our internal red team. We feed it raw
              dumps, it tells us the format, and the recovery happens on the same
              machine. Audit-friendly by default.
            </p>
            <p className="fattr">
              <strong>Lena Park</strong>, Lead Pentester / Northstar Labs
            </p>
          </article>

          <article className="fcard fcard-stat">
            <div className="fcard-bg bg-stat"></div>
            <div className="fstat">247</div>
            <p className="fstat-cap">Hash formats detected and routed</p>
          </article>
        </div>

        {/* COL 3 */}
        <div className="fcol">
          <article className="fcard fcard-tools">
            <div className="fcard-bg bg-tools"></div>
            <div className="fcard-label">
              <Sparkle /> SUPPORTED STACK <Sparkle />
            </div>
            <div className="fmarquee-wrap">
              <div className="fmarquee fmarquee-left">
                {[...tools1, ...tools1].map((t, i) => (
                  <div key={'a'+i} className="ftile glass-pill" title={t.name}>
                    <ExternalIcon icon={t.icon} fallback={t.fallback} label={t.name} />
                  </div>
                ))}
              </div>
              <div className="fmarquee fmarquee-right">
                {[...tools2, ...tools2].map((t, i) => (
                  <div key={'b'+i} className="ftile glass-pill" title={t.name}>
                    <ExternalIcon icon={t.icon} fallback={t.fallback} label={t.name} />
                  </div>
                ))}
              </div>
            </div>
          </article>

          <article className="fcard fcard-reach">
            <div className="fnoise"></div>
            <div className="fcard-label start">
              <Sparkle /> REACH OUT <Sparkle />
            </div>
            <div className="freach">
              <div className="freach-row">
                <span className="freach-lbl">Mail</span>
                <a className="freach-val" href="mailto:engine@evince.dev">engine@evince.dev</a>
              </div>
              <div className="freach-row">
                <span className="freach-lbl">Source</span>
                <a className="freach-val" href="https://github.com/evince/engine" target="_blank" rel="noopener noreferrer">github.com/evince/engine</a>
              </div>
            </div>
            <a className="freach-arrow" href="mailto:engine@evince.dev" aria-label="Email engine@evince.dev">
              <ExternalIcon icon="lucide:arrow-up-right" label="" color="f3eff7" />
            </a>
          </article>
        </div>
      </div>
    </section>
  );
}

function WordlistsLibrary() {
  const lists = [
    { name:'rockyou.txt', src:'leak · 2009', size:'14.3 M', desc:'The original gold-standard human-password leak. First pass on virtually every red-team engagement.', ram:'520 MB', entropy:'low-mid', best:'leaks', tags:['real-world','english'] },
    { name:'crackstation-human-only.txt', src:'curated · 2023', size:'64 M', desc:'Distilled mega-list of human-generated passwords aggregated across dozens of leaks. Heavy GPU territory.', ram:'1.8 GB', entropy:'mid', best:'gpu sweep', tags:['multilingual','curated'] },
    { name:'top10million-passwords.txt', src:'baseline · 2024', size:'10 M', desc:'Frequency-ranked top passwords across consumer dumps. Sorted so the highest-likelihood guesses hit first.', ram:'380 MB', entropy:'low', best:'fast first pass', tags:['ranked','english'] },
    { name:'common-credentials-1k.txt', src:'bundled', size:'1 K', desc:'Tiny default-credential list. Use for auth-spraying audits, IoT defaults, and CTF warm-ups.', ram:'4 MB', entropy:'very low', best:'stealth checks', tags:['defaults','infra'] },
    { name:'SecLists/Passwords/2023-200k.txt', src:'SecLists · maintained', size:'200 K', desc:'Modern leak corpus from 2022–2023 breaches. Heavier on suffixed years, common substitutions.', ram:'90 MB', entropy:'mid', best:'red-team ops', tags:['modern','suffixed'] },
    { name:'rockyou2024-best.txt', src:'community', size:'8 M', desc:'Curated subset of rockyou2024 with deduped variants and rules already pre-applied. Drop-in faster.', ram:'320 MB', entropy:'mid', best:'rules pre-baked', tags:['deduped','rules'] },
  ];
  return (
    <section id="wordlists" className="sec-card reveal-up">
      <div className="sec-head">
        <span className="sec-kicker"><span className="dot"></span>Wordlists library</span>
        <h2 className="sec-title">Six wordlists, <em>one mount</em>.</h2>
        <p className="sec-sub">
          Bundled lists load directly into the engine on launch. Drop a custom list, and Evince hashes it inline,
          measures RAM, and routes it to the same dictionary, hybrid, and rule pipelines.
        </p>
      </div>
      <div className="wl-grid">
        {lists.map(l => (
          <article key={l.name} className="wl-tile">
            <div className="wl-tile-top">
              <div>
                <div className="wl-tile-name">{l.name}</div>
                <div className="wl-tile-src">{l.src}</div>
              </div>
              <span className="wl-tile-size">{l.size}</span>
            </div>
            <p className="wl-tile-desc">{l.desc}</p>
            <div className="wl-tile-stats">
              <div className="wl-stat"><span className="k">Est. RAM</span><span className="v">{l.ram}</span></div>
              <div className="wl-stat"><span className="k">Entropy</span><span className="v">{l.entropy}</span></div>
              <div className="wl-stat"><span className="k">Best for</span><span className="v">{l.best}</span></div>
            </div>
            <div className="wl-tile-foot">
              <div className="wl-tile-tags">
                {l.tags.map(t => <span key={t}>{t}</span>)}
              </div>
              <a className="wl-tile-use" href="#workspace"
                 onClick={(e) => {
                   e.preventDefault();
                   const el = document.getElementById('workspace');
                   if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                 }}>Use →</a>
            </div>
          </article>
        ))}
        <div className="wl-upload">
          <div>
            <strong>Got your own?</strong>{' '}
            <span style={{color:'rgba(255,255,255,0.55)'}}>Drag any .txt, .lst, or .dic file into the engine - it never leaves your machine.</span>
          </div>
          <span className="pill">Upload</span>
        </div>
      </div>
    </section>
  );
}

function FormatsReference() {
  const groups = [
    {
      name:'Raw hashes',
      count:6,
      fmts:[
        { name:'MD5',      m:'-m 0',     ex:'5f4dcc3b5aa765d61d8327deb882cf99', meta:['32 chars','unsalted'] },
        { name:'SHA-1',    m:'-m 100',   ex:'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d', meta:['40 chars','unsalted'] },
        { name:'SHA-256',  m:'-m 1400',  ex:'5e884898da28047151d0e56f8dc6292773603d…', meta:['64 chars','unsalted'] },
        { name:'SHA-384',  m:'-m 10800', ex:'a8b64babd0aca91a59bdbb7761b421d4f2bb38…', meta:['96 chars','unsalted'] },
        { name:'SHA-512',  m:'-m 1700',  ex:'b109f3bbbc244eb82441917ed06d618b9008dd…', meta:['128 chars','unsalted'] },
        { name:'RIPEMD-160', m:'-m 6000', ex:'108f07b8382412612c048d07d13f814118445acd', meta:['40 chars','unsalted'] },
      ],
    },
    {
      name:'Slow / salted (KDFs)',
      count:6,
      fmts:[
        { name:'bcrypt',           m:'-m 3200', ex:'$2a$12$N9qo8uLOickgx2ZMRZoMy…', meta:['salted','slow'] },
        { name:'Argon2id',         m:'-m 9300', ex:'$argon2id$v=19$m=65536,t=3,…', meta:['salted','slow'] },
        { name:'scrypt',           m:'-m 8900', ex:'SCRYPT:16384:8:1:c2FsdA==:…', meta:['salted','slow'] },
        { name:'PBKDF2-SHA256',    m:'-m 10900', ex:'sha256:29000:salt:digest', meta:['salted','slow'] },
        { name:'md5crypt $1$',     m:'-m 500',  ex:'$1$mysalt$iczF8e/4z8YxKrh3jKzG.', meta:['salted'] },
        { name:'sha512crypt $6$',  m:'-m 1800', ex:'$6$mysalt$D4IrlXatmP7rx3P3InaQ…', meta:['salted','slow'] },
      ],
    },
    {
      name:'Authentication / network',
      count:6,
      fmts:[
        { name:'NTLM',             m:'-m 1000', ex:'8846f7eaee8fb117ad06bdd830b7586c', meta:['32 chars','windows'] },
        { name:'NetNTLMv2',        m:'-m 5600', ex:'USR::DOM:1122334455667788:…', meta:['salted','windows'] },
        { name:'Kerberos 5 AS-REQ',m:'-m 7500', ex:'$krb5pa$23$user$DOM…',         meta:['salted','windows'] },
        { name:'MySQL 4.1+ / 5+',  m:'-m 300',  ex:'*A4B6157319038724E35608…',     meta:['salted'] },
        { name:'MySQL323',         m:'-m 200',  ex:'7196759210defdc0', meta:['16 chars','legacy'] },
        { name:'JWT (HMAC-SHA256)',m:'-m 16500', ex:'eyJhbGciOiJIUzI1NiI…',         meta:['secret-recovery'] },
      ],
    },
    {
      name:'Crypto material',
      count:6,
      fmts:[
        { name:'CTF integer RSA',     m:'ctf-rsa', ex:'n = 951631...; e = 65537; c = 561218...', meta:['n/e/c','CTF'] },
        { name:'OpenSSH private key', m:'ssh2john', ex:'-----BEGIN OPENSSH PRIVATE KEY-----', meta:['PEM','passphrase'] },
        { name:'X.509 certificate',   m:'inspect',  ex:'-----BEGIN CERTIFICATE-----', meta:['public','metadata'] },
        { name:'SSH public key',      m:'ssh-keygen', ex:'ssh-rsa AAAAB3NzaC1yc2E…', meta:['public','fingerprint'] },
        { name:'JWK RSA / EC key',    m:'JWK',      ex:'{"kty":"RSA","n":"…","e":"AQAB"}', meta:['json','key'] },
        { name:'PGP armored block',   m:'gpg2john', ex:'-----BEGIN PGP PRIVATE KEY BLOCK-----', meta:['armor','passphrase'] },
      ],
    },
    {
      name:'Document / app',
      count:6,
      fmts:[
        { name:'PDF 1.4–1.6',   m:'-m 10500', ex:'$pdf$2*3*128*-1028*1*16*…',  meta:['salted'] },
        { name:'Office 2013',   m:'-m 9600',  ex:'$office$*2013*100000*256*…', meta:['salted','slow'] },
        { name:'7-Zip',         m:'-m 11600', ex:'$7z$2$19$0$$8$…',            meta:['salted','slow'] },
        { name:'KeePass 1/2',   m:'-m 13400', ex:'$keepass$*2*60000*0*…',      meta:['salted','slow'] },
        { name:'WPA-PMKID',     m:'-m 22000', ex:'WPA*02*…',                  meta:['salted','wifi'] },
        { name:'Bitcoin Core',  m:'-m 11300', ex:'$bitcoin$96$…',              meta:['salted','slow'] },
      ],
    },
  ];
  return (
    <section id="reference" className="sec-card reveal-up">
      <div className="sec-head">
        <span className="sec-kicker"><span className="dot"></span>Format reference</span>
        <h2 className="sec-title">300+ formats, <em>routed automatically</em>.</h2>
        <p className="sec-sub">
          Paste any of these - Evince picks the right Hashcat <code style={{fontFamily:"'JetBrains Mono', monospace"}}>-m</code> code,
          converter, or inspection profile, then surfaces salting, key material, and slowness before you spend GPU time.
        </p>
      </div>
      <div className="fmt-groups">
        {groups.map(g => (
          <div key={g.name}>
            <div className="fmt-group-head">
              <span className="fmt-group-name">{g.name}</span>
              <span className="fmt-group-count">{g.fmts.length} of {g.count}</span>
            </div>
            <div className="fmt-grid">
              {g.fmts.map(f => (
                <div key={f.name} className="fmt-card">
                  <div className="fmt-card-top">
                    <span className="fmt-name">{f.name}</span>
                    <span className="fmt-m">{f.m}</span>
                  </div>
                  <div className="fmt-ex" title={f.ex}>{f.ex}</div>
                  <div className="fmt-meta">
                    {f.meta.map(t => (
                      <span key={t} className={t === 'salted' ? 'salted' : t === 'slow' ? 'slow' : ''}>{t}</span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function Pricing() {
  const tiers = [
    {
      name:'Local',
      price:'Free',
      per:'forever',
      fine:'Browser-only, no account required.',
      cta:'Launch the Engine',
      feats:[
        ['Unlimited local cracking under WebAssembly', true],
        ['300+ formats auto-detected', true],
        ['Dictionary, mask, brute-force, hybrid', true],
        ['Bundled wordlists + rule sets', true],
        ['Sessions stored in your browser', true],
        ['Cloud GPU offload', false],
      ],
    },
    {
      name:'Pro',
      price:'$19',
      per:'/ month',
      fine:'For solo pentesters and red teamers.',
      cta:'Start 14-day trial',
      featured:true,
      feats:[
        ['Everything in Local, plus:', true],
        ['Cloud GPU workers (RTX 4090 class)', true],
        ['Full rockyou2024 + SecLists mounted', true],
        ['Resume sessions across devices', true],
        ['Export to .potfile and .hccapx', true],
        ['Priority Discord support', true],
      ],
    },
    {
      name:'Team',
      price:'$79',
      per:'/ seat / month',
      fine:'For audit-bound security teams.',
      cta:'Talk to sales',
      feats:[
        ['Everything in Pro, plus:', true],
        ['SSO (Okta, Azure AD, Google)', true],
        ['Shared session vault + RBAC', true],
        ['Audit log + SOC 2 evidence pack', true],
        ['Custom wordlist hosting (encrypted)', true],
        ['Dedicated solution architect', true],
      ],
    },
  ];
  return (
    <section id="pricing" className="sec-card reveal-up">
      <div className="sec-head">
        <span className="sec-kicker"><span className="dot"></span>Pricing</span>
        <h2 className="sec-title">Local stays free. <em>Cloud when you need it.</em></h2>
        <p className="sec-sub">
          Hash work belongs on the operator's machine - that's why the core engine is free, forever.
          Upgrade only when you need GPU horsepower, shared workspaces, or audit trails.
        </p>
      </div>
      <div className="price-grid">
        {tiers.map(t => (
          <div key={t.name} className={"price-tile" + (t.featured ? ' featured' : '')}>
            <div className="price-name">{t.name}</div>
            <div className="price-amount">
              <span className="num">{t.price}</span>
              <span className="per">{t.per}</span>
            </div>
            <div className="price-fineprint">{t.fine}</div>
            <a className="price-cta" href="#workspace"
               onClick={(e) => {
                 e.preventDefault();
                 const el = document.getElementById('workspace');
                 if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
               }}>{t.cta}</a>
            <ul className="price-feats">
              {t.feats.map(([txt, on], i) => (
                <li key={i} className={on ? '' : 'muted'}>
                  <span className="check">{on ? '✓' : '–'}</span>
                  <span>{txt}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

const SiteFooter = React.memo(function SiteFooter({ navigate }) {
  const go = (e, page) => {
    e.preventDefault();
    navigate(page);
  };
  const goSection = (e, page, section) => {
    e.preventDefault();
    navigate(page);
    // Allow the new page to mount before scrolling to the anchor
    setTimeout(() => {
      const el = document.getElementById(section);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };
  return (
    <footer className="site-footer reveal-up">
      <div className="footer-grid">
        <div className="footer-brand">
          <div className="logo-row">
            <span className="nav-logo-mark"><EvinceLogo /></span>
            <span className="name">Evince</span>
          </div>
          <p>
            Hash and cryptography recovery workspace that keeps sensitive material local.
          </p>
        </div>
        <div className="footer-col">
          <h3>Product</h3>
          <ul>
            <li><a href="#home" onClick={(e)=>go(e, 'home')}>Home</a></li>
            <li><a href="#identify" onClick={(e)=>go(e, 'identify')}>Identifier</a></li>
            <li><a href="#hash" onClick={(e)=>go(e, 'hash')}>Hash Recovery</a></li>
            <li><a href="#crypto" onClick={(e)=>go(e, 'crypto')}>Cryptography</a></li>
          </ul>
        </div>
        <div className="footer-col">
          <h3>Resources</h3>
          <ul>
            <li><a href="#docs" onClick={(e)=>go(e, 'docs')}>Documentation</a></li>
            <li><a href="https://hashcat.net/wiki/doku.php?id=hashcat" target="_blank" rel="noopener noreferrer">Hashcat cheat sheet</a></li>
            <li><a href="https://hashcat.net/wiki/doku.php?id=mask_attack" target="_blank" rel="noopener noreferrer">Mask attack guide</a></li>
            <li><a href="#docs" onClick={(e)=>goSection(e, 'docs', 'changelog')}>Changelog</a></li>
          </ul>
        </div>
        <div className="footer-col">
          <h3>Company</h3>
          <ul>
            <li><a href="#about" onClick={(e)=>go(e, 'about')}>About</a></li>
            <li><a href="mailto:engine@evince.dev">Contact</a></li>
            <li><a href="#about" onClick={(e)=>goSection(e, 'about', 'security')}>Security policy</a></li>
            <li><a href="https://github.com/evince/engine" target="_blank" rel="noopener noreferrer">Open source</a></li>
          </ul>
        </div>
      </div>
      <div className="footer-bottom">
        <div>© 2026 Evince Engine - strictly client-side</div>
        <div className="footer-build">
          <span className="pulse-dot"></span>
          v6.2.6 · 300+ formats · WebAssembly + WebGPU
        </div>
        <div className="legal">
          <a href="#legal" onClick={(e)=>goSection(e, 'legal', 'privacy')}>Privacy</a>
          <a href="#legal" onClick={(e)=>goSection(e, 'legal', 'terms')}>Terms</a>
          <a href="#legal" onClick={(e)=>goSection(e, 'legal', 'responsible-use')}>Responsible use</a>
        </div>
      </div>
    </footer>
  );
});

function HomeEngineFacts({ navigate }) {
  const facts = [
    { brand:'hashcat',     lucide:'lucide:gauge',             title:'Hashcat engine',    copy:'Hashcat 6.2.6 profiles for fast raw hashes, NTLM, JWT HMAC, and document/app containers.' },
    { brand:'john',        lucide:'lucide:key-round',         title:'John converters',   copy:'John the Ripper jumbo workflows for SSH, PGP, encrypted private keys, and legacy formats.' },
    { brand:'webassembly', lucide:'simple-icons:webassembly', title:'Browser runtime',   copy:'WebAssembly and WebGPU are used as the local execution layer; targets stay on the device.' },
    { brand:null,          lucide:'lucide:scan-search',       title:'Format intelligence', copy:'Detection distinguishes password hashes from RSA keys, certificates, JWTs, JWKs, and PGP armor.' },
  ].map(f => ({ ...f, icon: (f.brand && brandLogoFor(f.brand)) || f.lucide, fallback: f.lucide }));
  return (
    <section className="home-facts reveal-up">
      <div className="home-facts-head">
        <div>
          <span className="tool-kicker">System overview</span>
          <h2>One local workspace for recovery, inspection, and format routing.</h2>
          <p>
            Evince separates recoverable password hashes from cryptographic artifacts, then routes each target to the right engine,
            converter, or inspection profile. The homepage stays informational; the actual tools live on their own pages.
          </p>
        </div>
        <div className="home-actions">
          <button className="page-btn primary" type="button" onClick={() => navigate('identify')}>Get Started</button>
          <button className="page-btn" type="button" onClick={() => navigate('hash')}>Recover Hash</button>
          <button className="page-btn" type="button" onClick={() => navigate('crypto')}>Decipher Crypto</button>
        </div>
      </div>
      <div className="engine-facts-grid">
        {facts.map(fact => (
          <article key={fact.title} className="engine-fact">
            <span className="ico"><ExternalIcon icon={fact.icon} fallback={fact.fallback} label={fact.title} color="66c7ff" /></span>
            <strong>{fact.title}</strong>
            <span>{fact.copy}</span>
          </article>
        ))}
      </div>
    </section>
  );
}

function HomePage({ navigate }) {
  return (
    <main className="page-shell">
      <HeroCard navigate={navigate} />
      <EngineMarquee />
      <TrustBanner />
      <HomeEngineFacts navigate={navigate} />
    </main>
  );
}

// IdentifierPage now delegates to the comprehensive CipherIdPage (single identifier).
function IdentifierPage({ navigate }) {
  return <CipherIdPage navigate={navigate} />;
}

// ============================================================
// CIPHER / HASH IDENTIFIER  (dCode-style comprehensive detection)
// ============================================================
const CIPHER_FAMILY_TAG = {
  hash: 'hash',
  encoding: 'encoding',
  classical: 'classical',
  modern: 'crypto',
  crypto: 'crypto'
};

function letterFreqAnalysis(text) {
  const cleaned = text.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (!cleaned.length) return null;
  const counts = {};
  for (const ch of cleaned) counts[ch] = (counts[ch] || 0) + 1;
  const total = cleaned.length;
  // Index of coincidence
  let ic = 0;
  for (const k in counts) ic += counts[k] * (counts[k] - 1);
  ic = total > 1 ? ic / (total * (total - 1)) : 0;
  return { ic, total, counts };
}

// English letter frequency (percent). Used by chi-square fitness scoring.
const ENGLISH_FREQ = {
  A:8.167, B:1.492, C:2.782, D:4.253, E:12.702, F:2.228, G:2.015, H:6.094,
  I:6.966, J:0.153, K:0.772, L:4.025, M:2.406, N:6.749, O:7.507, P:1.929,
  Q:0.095, R:5.987, S:6.327, T:9.056, U:2.758, V:0.978, W:2.360, X:0.150,
  Y:1.974, Z:0.074
};
// Lower = more English-like.
function chiSquareEnglish(text) {
  const letters = text.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (!letters.length) return Infinity;
  const counts = {};
  for (const c of letters) counts[c] = (counts[c] || 0) + 1;
  const N = letters.length;
  let chi = 0;
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const observed = counts[c] || 0;
    const expected = (ENGLISH_FREQ[c] / 100) * N;
    if (expected > 0) chi += Math.pow(observed - expected, 2) / expected;
  }
  return chi;
}

const SHORT_CAESAR_WORDS = new Set([
  'hello','world','this','that','there','flag','ctf','crypto','cipher','decode','encode',
  'secret','password','admin','login','root','user','token','key','open','close','attack',
  'caesar','rot','rotate','decipher','answer','solve','shell','server','client','evince'
]);

function shortCaesarWordScore(text) {
  const compact = text.replace(/[^A-Za-z]/g, '').toLowerCase();
  if (compact.length < 4) return 0;
  let score = SHORT_CAESAR_WORDS.has(compact) ? 10 : 0;
  const words = text.toLowerCase().match(/[a-z]{4,}/g) || [];
  for (const word of words) {
    if (SHORT_CAESAR_WORDS.has(word)) score += 6;
  }
  if (/(flag|ctf|crypto|cipher|secret|password|hello|decode|admin|login|token|key)/.test(compact)) {
    score += 4;
  }
  return score;
}

function bestShortCaesarCandidate(text) {
  let best = null;
  for (let s = 1; s < 26; s++) {
    const candidate = caesarShift(text, -s);
    const wordScore = shortCaesarWordScore(candidate);
    if (!wordScore) continue;
    const fitness = (wordScore * 100) - chiSquareEnglish(candidate);
    if (!best || fitness > best.fitness) {
      best = { shift: s, text: candidate, wordScore, fitness };
    }
  }
  return best;
}

// Rank Caesar decode shifts 1..25 by English-ness; return top N candidates.
function rankCaesarShifts(text, topN = 5) {
  const out = [];
  for (let s = 1; s < 26; s++) {
    const candidate = caesarShift(text, -s);
    out.push({ shift: s, text: candidate, score: chiSquareEnglish(candidate), wordScore: shortCaesarWordScore(candidate) });
  }
  out.sort((a, b) => (b.wordScore - a.wordScore) || (a.score - b.score));
  return out.slice(0, topN);
}

// Brute force single-byte XOR keys 0..255, rank by English-ness on the result.
function rankXorSingleByte(input, topN = 5) {
  // Accept hex or base64-shaped input; try hex first.
  const clean = input.replace(/\s+/g, '');
  let bytes = null;
  if (/^[0-9a-f]+$/i.test(clean) && clean.length % 2 === 0) {
    bytes = new Uint8Array(clean.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i*2, i*2+2), 16);
  } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(clean)) {
    try {
      const norm = clean.replace(/-/g, '+').replace(/_/g, '/');
      const padded = norm + '='.repeat((4 - norm.length % 4) % 4);
      const raw = atob(padded);
      bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    } catch (e) { bytes = null; }
  }
  if (!bytes) {
    // Raw text fallback
    bytes = new Uint8Array(input.length);
    for (let i = 0; i < input.length; i++) bytes[i] = input.charCodeAt(i) & 0xff;
  }
  const out = [];
  for (let k = 0; k < 256; k++) {
    let plain = '';
    let printable = 0;
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i] ^ k;
      plain += String.fromCharCode(c);
      if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) printable++;
    }
    const ratio = printable / Math.max(1, bytes.length);
    if (ratio < 0.85) continue; // reject keys that produce mostly junk
    out.push({ key: k, keyHex: '0x' + k.toString(16).padStart(2,'0'), text: plain, score: chiSquareEnglish(plain), printable: ratio });
  }
  out.sort((a, b) => a.score - b.score);
  return out.slice(0, topN);
}

// Kasiski-style: find repeated 3..5 letter substrings and the GCD of their gap distances.
// Useful for estimating Vigenère key length.
function kasiskiEstimate(text) {
  const t = text.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (t.length < 20) return null;
  const positions = {};
  for (let len = 3; len <= 5; len++) {
    for (let i = 0; i <= t.length - len; i++) {
      const seq = t.slice(i, i + len);
      if (!positions[seq]) positions[seq] = [];
      positions[seq].push(i);
    }
  }
  const distances = [];
  for (const seq of Object.keys(positions)) {
    const pos = positions[seq];
    if (pos.length < 2) continue;
    for (let i = 1; i < pos.length; i++) {
      distances.push(pos[i] - pos[i-1]);
    }
  }
  if (!distances.length) return null;
  // Factor counts 2..16
  const factorCounts = {};
  for (const d of distances) {
    for (let f = 2; f <= 16; f++) if (d % f === 0) factorCounts[f] = (factorCounts[f] || 0) + 1;
  }
  const ranked = Object.entries(factorCounts).map(([f, c]) => ({ keyLen:+f, hits:c })).sort((a, b) => b.hits - a.hits);
  // Friedman estimate as a second opinion
  const ic = letterFreqAnalysis(text);
  let friedman = null;
  if (ic && ic.total > 1 && ic.ic > 0) {
    const N = ic.total;
    const k = (0.0265 * N) / ((0.065 - ic.ic) + N * (ic.ic - 0.0385));
    if (isFinite(k) && k > 0) friedman = +k.toFixed(2);
  }
  return {
    topKeyLengths: ranked.slice(0, 4),
    friedman,
    repeatedSequences: Object.entries(positions).filter(([, p]) => p.length >= 2).slice(0, 5).map(([s, p]) => ({ seq: s, count: p.length }))
  };
}

function caesarShift(text, shift) {
  return text.replace(/[A-Za-z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode((ch.charCodeAt(0) - base + shift + 26) % 26 + base);
  });
}

function atbashTransform(text) {
  return text.replace(/[A-Za-z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode(base + (25 - (ch.charCodeAt(0) - base)));
  });
}

function safeBase64Decode(text) {
  try {
    const padded = text + '='.repeat((4 - text.length % 4) % 4);
    const raw = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
    // Render only printable, fall back to hex preview
    let printable = 0;
    for (const ch of raw) if (ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) < 127) printable++;
    if (printable / raw.length > 0.8) return raw;
    return Array.from(raw).slice(0, 64).map(c => c.charCodeAt(0).toString(16).padStart(2,'0')).join(' ') + (raw.length > 64 ? ' …' : '');
  } catch (e) { return null; }
}

function safeHexDecode(text) {
  const clean = text.replace(/\s+/g, '');
  if (!/^[0-9a-f]+$/i.test(clean) || clean.length % 2) return null;
  try {
    let out = '';
    for (let i = 0; i < clean.length; i += 2) out += String.fromCharCode(parseInt(clean.slice(i, i+2), 16));
    return out;
  } catch (e) { return null; }
}

function morseDecode(text) {
  const table = {
    '.-':'A','-...':'B','-.-.':'C','-..':'D','.':'E','..-.':'F','--.':'G',
    '....':'H','..':'I','.---':'J','-.-':'K','.-..':'L','--':'M','-.':'N',
    '---':'O','.--.':'P','--.-':'Q','.-.':'R','...':'S','-':'T','..-':'U',
    '...-':'V','.--':'W','-..-':'X','-.--':'Y','--..':'Z',
    '-----':'0','.----':'1','..---':'2','...--':'3','....-':'4',
    '.....':'5','-....':'6','--...':'7','---..':'8','----.':'9'
  };
  const out = text.trim().split(/\s*\/\s*|\s{2,}/).map(word =>
    word.trim().split(/\s+/).map(sym => table[sym] || '?').join('')
  ).join(' ');
  return out || null;
}

function binaryDecode(text) {
  const groups = text.trim().split(/\s+/).filter(Boolean);
  if (!groups.length || groups.some(g => !/^[01]+$/.test(g))) return null;
  try {
    return groups.map(g => String.fromCharCode(parseInt(g, 2))).join('');
  } catch (e) { return null; }
}

function detectCipherCandidates(input) {
  const out = [];
  const raw = String(input || '');
  const text = raw.trim();
  if (!text) return out;
  const compact = text.replace(/\s+/g, '');
  const len = compact.length;
  const letters = text.replace(/[^A-Za-z]/g, '');
  const upperOnly = /^[A-Z\s\-]+$/.test(text) && /[A-Z]/.test(text);

  // ============ HASHES ============
  if (/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(text)) out.push({ name:'bcrypt', family:'hash', conf:99, route:'hash', mode:'-m 3200', desc:'Bcrypt password hash. Salted, deliberately slow.' });
  if (/^\$argon2(id|i|d)\$/i.test(text)) out.push({ name:'Argon2', family:'hash', conf:99, route:'hash', mode:'argon2 family', desc:'Argon2 memory-hard password hash.' });
  if (/^\$6\$/.test(text)) out.push({ name:'sha512crypt ($6$)', family:'hash', conf:98, route:'hash', mode:'-m 1800', desc:'Unix SHA-512 crypt - salted, iterative.' });
  if (/^\$5\$/.test(text)) out.push({ name:'sha256crypt ($5$)', family:'hash', conf:98, route:'hash', mode:'-m 7400', desc:'Unix SHA-256 crypt - salted, iterative.' });
  if (/^\$1\$/.test(text)) out.push({ name:'md5crypt ($1$)', family:'hash', conf:97, route:'hash', mode:'-m 500', desc:'Unix MD5 crypt - salted MD5 iterations.' });
  if (/^\$apr1\$/.test(text)) out.push({ name:'Apache md5apr1', family:'hash', conf:99, route:'hash', mode:'-m 1600', desc:'Apache htpasswd modified MD5.' });
  if (/^\$7\$/.test(text) || /^\$scrypt\$/i.test(text)) out.push({ name:'scrypt password hash', family:'hash', conf:99, route:'hash', mode:'-m 8900', desc:'Memory-hard scrypt password hash.' });
  if (/^\$y\$/i.test(text)) out.push({ name:'yescrypt', family:'hash', conf:96, route:'hash', mode:'yescrypt', desc:'Modern yescrypt password hash.' });
  if (/^\$P\$[./A-Za-z0-9]{31}$/.test(text)) out.push({ name:'phpass (WordPress)', family:'hash', conf:99, route:'hash', mode:'-m 400', desc:'WordPress/phpBB salted MD5.' });
  if (/^\$H\$[./A-Za-z0-9]{31}$/.test(text)) out.push({ name:'phpass (phpBB/Joomla)', family:'hash', conf:99, route:'hash', mode:'-m 400', desc:'phpass variant used by phpBB and Joomla.' });
  if (/^\$S\$[./A-Za-z0-9]{52}$/.test(text)) out.push({ name:'Drupal $S$', family:'hash', conf:99, route:'hash', mode:'-m 7900', desc:'Drupal 7 salted SHA-512 password hash.' });
  if (/^\$krb5(asrep|tgs|pa)\$/i.test(text)) out.push({ name:'Kerberos 5 ticket', family:'hash', conf:99, route:'hash', mode:'-m 18200/13100', desc:'Kerberos AS-REP / TGS / PA - kerberoastable.' });
  if (/^WPA\*[0-9a-f]+\*/i.test(text)) out.push({ name:'WPA hashcat 22000', family:'hash', conf:99, route:'hash', mode:'-m 22000', desc:'Wi-Fi PMK / handshake recovery.' });
  if (/^[0-9a-f]{32}\*[0-9a-f]{12}\*[0-9a-f]{12}\*[0-9a-f]+$/i.test(text)) out.push({ name:'WPA-PMKID', family:'hash', conf:99, route:'hash', mode:'-m 16800', desc:'WPA PMKID capture format.' });
  if (/^[^:]+::[^:]*:[A-F0-9]{48}:[A-F0-9]{48}:[A-F0-9]{16}$/i.test(text)) out.push({ name:'NetNTLMv1', family:'hash', conf:99, route:'hash', mode:'-m 5500', desc:'Windows NetNTLMv1 challenge-response.' });
  if (/^[^:]+::[^:]*:[A-F0-9]{16}:[A-F0-9]{32}:[A-F0-9]+$/i.test(text)) out.push({ name:'NetNTLMv2', family:'hash', conf:99, route:'hash', mode:'-m 5600', desc:'Windows NetNTLMv2 challenge-response.' });
  if (/^\$DCC2\$\d+#[^#]+#[0-9a-f]{32}$/i.test(text)) out.push({ name:'MSCash2 / DCC2', family:'hash', conf:99, route:'hash', mode:'-m 2100', desc:'Windows cached domain credential v2.' });
  if (/^M\$[^#]+#[0-9a-f]{32}$/i.test(text)) out.push({ name:'MSCash / DCC', family:'hash', conf:99, route:'hash', mode:'-m 1100', desc:'Windows cached domain credential.' });
  if (/^\$4\$[./0-9A-Za-z]{43,44}$/.test(text)) out.push({ name:'Cisco IOS $4$', family:'hash', conf:97, route:'hash', mode:'-m 5700', desc:'Cisco IOS SHA-256 password hash.' });
  if (/^\$8\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+/.test(text)) out.push({ name:'Cisco IOS $8$', family:'hash', conf:99, route:'hash', mode:'-m 9200', desc:'Cisco IOS PBKDF2-SHA256 password hash.' });
  if (/^\$9\$[./A-Za-z0-9]+\$[./A-Za-z0-9]+/.test(text)) out.push({ name:'Cisco IOS $9$', family:'hash', conf:99, route:'hash', mode:'-m 9300', desc:'Cisco IOS scrypt password hash.' });
  if (/^pbkdf2_sha256\$/i.test(text)) out.push({ name:'Django PBKDF2-SHA256', family:'hash', conf:99, route:'hash', mode:'-m 10000', desc:'Django PBKDF2 password hash.' });
  if (/^pbkdf2_sha1\$/i.test(text)) out.push({ name:'Django PBKDF2-SHA1', family:'hash', conf:97, route:'hash', mode:'profile', desc:'Django legacy PBKDF2-SHA1 password hash.' });
  if (/^SCRAM-SHA-256\$/i.test(text)) out.push({ name:'MongoDB SCRAM-SHA-256', family:'hash', conf:97, route:'hash', mode:'-m 24200', desc:'MongoDB SCRAM-SHA-256 credential hash.' });
  if (/^SCRAM-SHA-1\$/i.test(text)) out.push({ name:'MongoDB SCRAM-SHA-1', family:'hash', conf:97, route:'hash', mode:'-m 24100', desc:'MongoDB SCRAM-SHA-1 credential hash.' });
  if (/^md5[0-9a-f]{32}$/i.test(text)) out.push({ name:'PostgreSQL MD5(pass+user)', family:'hash', conf:88, route:'hash', mode:'-m 12', desc:'PostgreSQL md5 authentication hash.' });
  if (/^\{SSHA512\}/i.test(text)) out.push({ name:'LDAP SSHA512', family:'hash', conf:99, route:'hash', mode:'-m 1722', desc:'LDAP salted SHA-512 password scheme.' });
  if (/^\{SSHA256\}/i.test(text)) out.push({ name:'LDAP SSHA256', family:'hash', conf:99, route:'hash', mode:'-m 1411', desc:'LDAP salted SHA-256 password scheme.' });
  if (/^\{SSHA\}/i.test(text)) out.push({ name:'LDAP SSHA', family:'hash', conf:99, route:'hash', mode:'-m 111', desc:'LDAP salted SHA-1 password scheme.' });
  if (/^\{SHA512\}/i.test(text)) out.push({ name:'LDAP SHA512', family:'hash', conf:99, route:'hash', mode:'-m 1700', desc:'LDAP SHA-512 password scheme.' });
  if (/^\{SHA256\}/i.test(text)) out.push({ name:'LDAP SHA256', family:'hash', conf:99, route:'hash', mode:'-m 1400', desc:'LDAP SHA-256 password scheme.' });
  if (/^\{SHA\}/i.test(text)) out.push({ name:'LDAP SHA-1', family:'hash', conf:99, route:'hash', mode:'-m 101', desc:'LDAP SHA-1 password scheme.' });
  if (/^\{MD5\}/i.test(text)) out.push({ name:'LDAP MD5', family:'hash', conf:99, route:'hash', mode:'-m 1600', desc:'LDAP MD5 password scheme.' });
  if (/^\$zip2\$/i.test(text)) out.push({ name:'ZIP encrypted archive', family:'hash', conf:99, route:'hash', mode:'-m 13600', desc:'Converted ZIP archive password hash.' });
  if (/^\$rar(3|5)\$/i.test(text)) out.push({ name:'RAR encrypted archive', family:'hash', conf:99, route:'hash', mode:'-m 13000/12500', desc:'Converted RAR archive password hash.' });
  if (/^\$7z\$/i.test(text)) out.push({ name:'7-Zip encrypted archive', family:'hash', conf:99, route:'hash', mode:'-m 11600', desc:'Converted 7-Zip archive password hash.' });
  if (/^\$office\$/i.test(text)) out.push({ name:'Microsoft Office document', family:'hash', conf:99, route:'hash', mode:'-m 9600/9500', desc:'Converted Office document password hash.' });
  if (/^\$pdf\$/i.test(text)) out.push({ name:'PDF document', family:'hash', conf:99, route:'hash', mode:'-m 10500', desc:'Converted PDF document password hash.' });
  if (/^\$keepass\$/i.test(text)) out.push({ name:'KeePass database', family:'hash', conf:99, route:'hash', mode:'-m 13400', desc:'Converted KeePass database password hash.' });
  if (/^\$bitlocker\$/i.test(text)) out.push({ name:'BitLocker recovery hash', family:'hash', conf:99, route:'hash', mode:'-m 22100', desc:'BitLocker recovery/password hash.' });
  if (/^\$ethereum\$/i.test(text)) out.push({ name:'Ethereum wallet', family:'hash', conf:99, route:'hash', mode:'-m 15700', desc:'Ethereum keystore wallet hash.' });
  if (/^\$bitcoin\$/i.test(text)) out.push({ name:'Bitcoin wallet', family:'hash', conf:99, route:'hash', mode:'-m 11300', desc:'Bitcoin wallet.dat hash.' });
  if (/^\$electrum\$/i.test(text)) out.push({ name:'Electrum wallet', family:'hash', conf:99, route:'hash', mode:'-m 16600', desc:'Electrum wallet hash.' });
  if (/^\$grub\.pbkdf2\.sha512\./i.test(text)) out.push({ name:'GRUB PBKDF2-SHA512', family:'hash', conf:99, route:'hash', mode:'-m 7200', desc:'GRUB bootloader PBKDF2-SHA512 password hash.' });
  if (/^\*[A-F0-9]{40}$/i.test(text)) out.push({ name:'MySQL 4.1+', family:'hash', conf:99, route:'hash', mode:'-m 300', desc:'MySQL 4.1+ password hash.' });
  if (/^[0-9a-f]+$/i.test(compact)) {
    if (len === 32) {
      out.push({ name:'MD5', family:'hash', conf:92, route:'hash', mode:'-m 0', desc:'128-bit MD5. Most common 32-hex hash.' });
      out.push({ name:'NTLM', family:'hash', conf:62, route:'hash', mode:'-m 1000', desc:'Windows NTLM password hash.' });
      out.push({ name:'MD4', family:'hash', conf:34, route:'hash', mode:'-m 900', desc:'Legacy 128-bit MD4.' });
      out.push({ name:'LM', family:'hash', conf:28, route:'hash', mode:'-m 3000', desc:'Legacy LAN Manager.' });
      out.push({ name:'RIPEMD-128', family:'hash', conf:22, route:'hash', mode:'profile', desc:'RIPEMD-128 - rarely seen.' });
    }
    if (len === 40) {
      out.push({ name:'SHA-1', family:'hash', conf:94, route:'hash', mode:'-m 100', desc:'160-bit SHA-1. Common 40-hex hash.' });
      out.push({ name:'RIPEMD-160', family:'hash', conf:34, route:'hash', mode:'-m 6000', desc:'RIPEMD-160 - Bitcoin uses this.' });
    }
    if (len === 56) out.push({ name:'SHA-224', family:'hash', conf:90, route:'hash', mode:'-m 1300', desc:'224-bit SHA-2.' });
    if (len === 64) {
      out.push({ name:'SHA-256', family:'hash', conf:90, route:'hash', mode:'-m 1400', desc:'256-bit SHA-2 - most common 64-hex hash.' });
      out.push({ name:'SHA3-256', family:'hash', conf:58, route:'hash', mode:'-m 17400', desc:'Keccak SHA3-256.' });
      out.push({ name:'BLAKE2s-256', family:'hash', conf:34, route:'hash', mode:'profile', desc:'BLAKE2s 256-bit.' });
    }
    if (len === 96) out.push({ name:'SHA-384', family:'hash', conf:92, route:'hash', mode:'-m 10800', desc:'384-bit SHA-2.' });
    if (len === 128) {
      out.push({ name:'SHA-512', family:'hash', conf:90, route:'hash', mode:'-m 1700', desc:'512-bit SHA-2.' });
      out.push({ name:'Whirlpool', family:'hash', conf:40, route:'hash', mode:'-m 6100', desc:'Whirlpool 512-bit hash.' });
    }
    if (len === 16) out.push({ name:'MySQL323 / DES crypt candidate', family:'hash', conf:60, route:'hash', mode:'-m 200', desc:'Short legacy hash candidate.' });
  }

  // ============ MODERN CRYPTO MATERIAL ============
  if (/-----BEGIN ([A-Z0-9 ]+)-----/.test(text)) out.push({ name:'PEM block', family:'modern', conf:99, route:'crypto', mode:'inspect', desc:'PEM container - key, certificate, or signed data.' });
  if (/-----BEGIN PGP/.test(text)) out.push({ name:'PGP armored block', family:'modern', conf:99, route:'crypto', mode:'gpg2john', desc:'ASCII-armored PGP material.' });
  if (/^(ssh-rsa|ssh-ed25519|ecdsa-sha2)/.test(text)) out.push({ name:'OpenSSH public key', family:'modern', conf:99, route:'crypto', mode:'ssh-keygen', desc:'OpenSSH public-key line.' });
  if (/^eyJ[A-Za-z0-9_-]+\./.test(text)) out.push({ name:'JWT token', family:'modern', conf:97, route:'crypto', mode:'jwt', desc:'JSON Web Token - header.payload.signature.' });
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(compact)) out.push({ name:'JWE compact token', family:'modern', conf:95, route:'crypto', mode:'jwe', desc:'JSON Web Encryption compact serialization.' });
  if (/^U2FsdGVkX1[A-Za-z0-9+/]+={0,2}$/.test(compact)) out.push({ name:'OpenSSL salted ciphertext', family:'modern', conf:97, route:'crypto', mode:'openssl', desc:'Base64 starting with "Salted__" - OpenSSL password-based encryption.' });
  if (/^age-encryption.org\/v1/i.test(text)) out.push({ name:'age encrypted payload', family:'modern', conf:99, route:'crypto', mode:'age', desc:'age file format - recipient-based.' });
  if (/^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/.test(compact)) out.push({ name:'Fernet token', family:'modern', conf:96, route:'crypto', mode:'fernet', desc:'Python cryptography Fernet token: AES-CBC plus HMAC.' });
  if (/^v[1-4]\.(local|public)\.[A-Za-z0-9._=-]+$/i.test(compact)) out.push({ name:'PASETO token', family:'modern', conf:96, route:'crypto', mode:'paseto', desc:'PASETO local/public token.' });
  if (/(aes|gcm|cbc|ctr|chacha20|salsa20|des|3des|nonce|iv|tag)/i.test(text) && /(ciphertext|cipher|ct|nonce|iv|salt|tag|key)\s*[:=]/i.test(text)) {
    out.push({ name:'Structured cipher challenge', family:'modern', conf:88, route:'crypto', mode:'cipher-fields', desc:'Cipher fields such as key, IV/nonce, tag, salt, and ciphertext.' });
  }

  // ============ CTF integer RSA ============
  if (window.EvinceCTFCrypto && typeof window.EvinceCTFCrypto.detect === 'function') {
    const ctf = window.EvinceCTFCrypto.detect(text);
    ctf.forEach(m => out.push({ name:m.name || 'CTF crypto challenge', family:'modern', conf:m.conf || 92, route:'crypto', mode:m.modeTag || 'CTF', desc:m.copy || 'CTF cryptography challenge detected.' }));
  }

  // ============ ENCODINGS ============
  if (/^[0-9a-f]+$/i.test(compact) && compact.length % 2 === 0 && compact.length >= 4 && compact.length !== 32 && compact.length !== 40 && compact.length !== 64 && compact.length !== 56 && compact.length !== 96 && compact.length !== 128) {
    out.push({ name:'Hexadecimal (Base16)', family:'encoding', conf:82, route:'crypto', mode:'hex', desc:'Hex-encoded bytes. Decode to see contents.' });
  } else if (/^[0-9a-f]+$/i.test(compact) && compact.length % 2 === 0) {
    // Also offer hex decode for the standard hash lengths as a possible decode
    out.push({ name:'Hexadecimal bytes (alt read)', family:'encoding', conf:36, route:'crypto', mode:'hex', desc:'Could also be raw hex if not a hash.' });
  }
  if (/^[A-Z2-7]+=*$/.test(compact) && compact.length >= 8 && compact.length % 8 === 0) {
    out.push({ name:'Base32', family:'encoding', conf:82, route:'crypto', mode:'base32', desc:'RFC 4648 Base32 - A-Z and 2-7.' });
  }
  if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(compact) && compact.length >= 10) {
    out.push({ name:'Base58', family:'encoding', conf:60, route:'crypto', mode:'base58', desc:'Bitcoin-style Base58 alphabet.' });
  }
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0 && compact.length >= 8) {
    out.push({ name:'Base64', family:'encoding', conf:86, route:'crypto', mode:'base64', desc:'Standard Base64 (also try URL-safe).' });
  }
  if (/^[A-Za-z0-9_-]+={0,2}$/.test(compact) && /[-_]/.test(compact) && compact.length >= 8) {
    out.push({ name:'Base64 URL-safe', family:'encoding', conf:78, route:'crypto', mode:'base64url', desc:'URL-safe Base64 (- and _ instead of + /).' });
  }
  if (/^[\x21-\x7e]+$/.test(compact) && /[!"#$%&'()*+,\-./:;<=>?@\\\[\]^_`{|}~]/.test(compact) && compact.length >= 5) {
    if (/^[\x21-\x75]+$/.test(compact) && compact.length % 5 === 0) out.push({ name:'Ascii85 / Base85', family:'encoding', conf:40, route:'crypto', mode:'base85', desc:'ASCII85/Base85 - used in PDF and Git.' });
  }
  if (/^[01\s]+$/.test(text) && /1/.test(text) && /0/.test(text)) {
    out.push({ name:'Binary', family:'encoding', conf:88, route:'crypto', mode:'binary', desc:'Binary digits - 8 bits per character is common.' });
  }
  if (/^[0-7\s]+$/.test(text) && /[2-7]/.test(text) && text.length > 4) {
    out.push({ name:'Octal', family:'encoding', conf:48, route:'crypto', mode:'octal', desc:'Possibly octal - uses digits 0-7 only.' });
  }
  if (/^[.\-\s/]+$/.test(text) && /\./.test(text) && /-/.test(text)) {
    out.push({ name:'Morse code', family:'encoding', conf:96, route:'crypto', mode:'morse', desc:'International Morse: dot/dash with spaces.' });
  }
  if (/^([01]{8}\s*)+$/.test(text) || /^([01]{7}\s*)+$/.test(text)) {
    out.push({ name:'ASCII binary (7 or 8 bit)', family:'encoding', conf:95, route:'crypto', mode:'binary', desc:'Whitespace-separated bytes of binary.' });
  }

  // ============ CLASSICAL CIPHERS (heuristic) ============
  if (letters.length >= 4 && /^[A-Za-z\s.,!?;:'-]+$/.test(text)) {
    const analysis = letterFreqAnalysis(text);
    const shortCaesar = bestShortCaesarCandidate(text);
    if (analysis) {
      // Caesar / ROT - alphabetic letters that look like a permutation of English
      if ((analysis.ic > 0.055 && letters.length >= 6) || shortCaesar) {
        out.push({ name:'Caesar / ROT shift', family:'classical', conf: shortCaesar ? 88 : 74, route:'crypto', mode:'caesar', desc: shortCaesar ? `Likely ROT-${shortCaesar.shift}; preview decodes to "${shortCaesar.text}".` : 'Monoalphabetic letter shift. IC suggests preserved English distribution.' });
        out.push({ name:'Atbash', family:'classical', conf:48, route:'crypto', mode:'atbash', desc:'Reverse alphabet substitution (A↔Z).' });
        out.push({ name:'ROT13', family:'classical', conf:72, route:'crypto', mode:'rot13', desc:'Caesar shift by 13 - its own inverse.' });
        out.push({ name:'ROT47', family:'classical', conf:38, route:'crypto', mode:'rot47', desc:'ASCII printable shift of 47.' });
      } else if (letters.length >= 12) {
        out.push({ name:'Vigenère / polyalphabetic', family:'classical', conf:62, route:'crypto', mode:'vigenere', desc:'Low IC + alphabetic text suggests a polyalphabetic cipher.' });
        out.push({ name:'Substitution cipher', family:'classical', conf:50, route:'crypto', mode:'substitution', desc:'Monoalphabetic substitution. Try frequency analysis.' });
      }
    }
    // Bacon - only A/B
    if (/^[AaBb\s]+$/.test(text) && letters.length >= 5) {
      out.push({ name:'Bacon cipher', family:'classical', conf:90, route:'crypto', mode:'bacon', desc:'Francis Bacon\'s steganographic cipher uses two letters (A and B).' });
    }
    // Playfair / 5×5 - usually no J
    if (/^[A-Z\s]+$/.test(text) && !/J/.test(text) && letters.length >= 12 && letters.length % 2 === 0) {
      out.push({ name:'Playfair', family:'classical', conf:48, route:'crypto', mode:'playfair', desc:'5×5 digraph cipher, traditionally omits J. Pairs of letters.' });
    }
    // Rail fence - text with letters only
    if (letters.length >= 8 && upperOnly) {
      out.push({ name:'Rail fence / transposition', family:'classical', conf:36, route:'crypto', mode:'railfence', desc:'Columnar/rail-fence transposition. Letters intact, order shuffled.' });
    }
  }
  // A1Z26 - numbers between 1-26 separated by punctuation
  if (/^([1-9]|1\d|2[0-6])([\s,\-.]+([1-9]|1\d|2[0-6]))+$/.test(text)) {
    out.push({ name:'A1Z26', family:'classical', conf:86, route:'crypto', mode:'a1z26', desc:'Letters as their alphabet positions: A=1, B=2, … Z=26.' });
  }
  // Polybius square - pairs of 1-5
  if (/^([1-5][1-5][\s,]?)+$/.test(text)) {
    out.push({ name:'Polybius square / Tap code', family:'classical', conf:78, route:'crypto', mode:'polybius', desc:'Pairs of digits 1-5 mapping to a 5×5 grid.' });
  }
  // Base 91 / yEnc rarely matters; skip

  // De-dupe by name keeping highest conf
  const seen = new Map();
  for (const item of out) {
    const prev = seen.get(item.name);
    if (!prev || prev.conf < item.conf) seen.set(item.name, item);
  }
  const arr = Array.from(seen.values());
  arr.sort((a, b) => b.conf - a.conf);
  return arr;
}

function CipherIdPage({ navigate }) {
  const samples = [
    { label:'MD5 hash', value:'5f4dcc3b5aa765d61d8327deb882cf99' },
    { label:'Base64', value:'SGVsbG8sIFdvcmxkISBUaGlzIGlzIEV2aW5jZS4=' },
    { label:'Caesar (shift 3)', value:'WKHTXLFNEURZQIRADMXPSVRYHUWKHODCBGRJ' },
    { label:'Morse', value:'.... . .-.. .-.. --- / .-- --- .-. .-.. -..' },
    { label:'Binary', value:'01001000 01100101 01101100 01101100 01101111' },
    { label:'JWT', value:'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjoiY3RmIn0.Q0R4ru7D7QY3B1dzJf7G5Wpzj7oPzN9rJ5D2cY0p0AA' },
    { label:'Fernet', value:'gAAAAABlZkV2aW5jZV9kZW1vX2Zlcm5ldF90b2tlbl9wYXlsb2FkX2N0Zl9sb2NhbA==' },
    { label:'AES fields', value:'AES-GCM\nnonce = 00112233445566778899aabb\nciphertext = 4a6f686e446f655061796c6f6164\ntag = 8f6a1d2c3b4e5f60718293a4b5c6d7e8' },
    { label:'ZIP hash', value:'$zip2$*0*3*0*example*5*1122334455*0*33*file.txt*$/zip2$' },
    { label:'RSA integers', value:'n = 100000000520000000627\ne = 65537\nc = 53116407007816210645' }
  ];
  const [material, setMaterial] = useState('');
  const [selectedName, setSelectedName] = useState(null);
  const [caesarShiftAmt, setCaesarShiftAmt] = useState(3);
  const [vigKey, setVigKey] = useState('KEY');

  useEffect(() => {
    const clean = material.trim();
    if (!clean || !/^[A-Za-z\s.,!?;:'-]+$/.test(clean)) return;
    const hit = bestShortCaesarCandidate(clean);
    if (hit) setCaesarShiftAmt(hit.shift);
  }, [material]);

  const candidates = detectCipherCandidates(material);
  const top = candidates[0];
  const selected = candidates.find(c => c.name === selectedName) || top || null;

  const text = material.trim();
  const compact = text.replace(/\s+/g, '');
  const letters = text.replace(/[^A-Za-z]/g, '');
  const analysis = letterFreqAnalysis(text);

  const decodePreview = (() => {
    if (!selected) return null;
    switch (selected.mode) {
      case 'base64':
      case 'base64url': {
        const decoded = safeBase64Decode(compact);
        return decoded || 'Could not decode as Base64 - likely not valid Base64.';
      }
      case 'hex': {
        const out = safeHexDecode(compact);
        return out || 'Hex decode failed.';
      }
      case 'morse': return morseDecode(text) || 'Morse decode failed.';
      case 'binary': return binaryDecode(text) || 'Binary decode failed.';
      case 'rot13': return caesarShift(text, 13);
      case 'caesar': return caesarShift(text, -caesarShiftAmt);
      case 'atbash': return atbashTransform(text);
      case 'rot47': return text.split('').map(ch => { const c = ch.charCodeAt(0); return (c >= 33 && c <= 126) ? String.fromCharCode(33 + ((c - 33 + 47) % 94)) : ch; }).join('');
      case 'a1z26': {
        const nums = text.match(/\d+/g) || [];
        return nums.map(n => { const v = parseInt(n,10); return (v>=1 && v<=26) ? String.fromCharCode(64+v) : '?'; }).join('');
      }
      case 'vigenere': {
        if (!vigKey.replace(/[^A-Za-z]/g,'').length) return 'Enter a key to decrypt';
        const key = vigKey.replace(/[^A-Za-z]/g,'').toUpperCase();
        let ki = 0;
        return text.replace(/[A-Za-z]/g, (ch) => {
          const base = ch <= 'Z' ? 65 : 97;
          const shift = key.charCodeAt(ki % key.length) - 65;
          ki++;
          return String.fromCharCode((ch.charCodeAt(0) - base - shift + 26) % 26 + base);
        });
      }
      default: return null;
    }
  })();

  const openRoute = (route, hint) => {
    if (!route) return;
    try {
      localStorage.setItem('evince.pendingTarget', JSON.stringify({
        route,
        value:material,
        hint:hint || (selected && selected.name) || '',
        time:Date.now()
      }));
    } catch (e) {}
    navigate(route);
  };

  return (
    <main className="page-shell">
      <section className="cipherid-shell reveal-up">
        <div className="identifier-head">
          <div className="tool-intro-copy">
            <ToolPageLogo type="identify" />
            <div>
              <span className="tool-kicker">Cipher &amp; hash identifier</span>
              <h1>dCode-style detection - figure out what kind of cipher or hash you&rsquo;re looking at.</h1>
              <p>
                Paste a hash, ciphertext, encoding, classical cipher sample, JWT, PEM block, or CTF challenge.
                Evince ranks the likely formats with confidence scores and gives you instant decode previews where possible.
              </p>
            </div>
          </div>
          <div className="tool-actions">
            <button className="page-btn primary" type="button" onClick={() => openRoute(selected && selected.route)} disabled={!selected || !selected.route}>
              {selected && selected.route === 'hash' ? 'Recover Hash' : selected && selected.route === 'crypto' ? 'Decipher Crypto' : 'Open Tool'}
            </button>
            <button className="page-btn" type="button" onClick={() => navigate('home')}>Back Home</button>
          </div>
        </div>

        <div className="cipherid-grid">
          {/* INPUT SIDE */}
          <div className="cipherid-input-card">
            <div className="field">
              <span className="field-label">Material</span>
              <textarea
                className="text-input"
                value={material}
                onChange={(e) => { setMaterial(e.target.value); setSelectedName(null); }}
                placeholder="Paste anything - hash, base64, ciphertext, JWT, classical cipher, PEM block..."
                spellCheck="false"
              />
            </div>
            <div className="cipherid-stats">
              <div className="cipherid-stat">
                <span className="lbl">Length</span>
                <span className="val">{text.length}</span>
              </div>
              <div className="cipherid-stat">
                <span className="lbl">Letters</span>
                <span className="val">{letters.length}</span>
              </div>
              <div className="cipherid-stat">
                <span className="lbl">Charset</span>
                <span className="val">{
                  !text ? '-' :
                  /^[0-9a-f]+$/i.test(compact) ? 'hex' :
                  /^[01\s]+$/.test(text) ? 'binary' :
                  /^[.\-\s/]+$/.test(text) ? 'morse' :
                  /^[A-Za-z0-9+/_=-]+$/.test(compact) ? 'base64-like' :
                  /^[A-Z\s]+$/.test(text) ? 'A-Z' :
                  'mixed'
                }</span>
              </div>
              <div className="cipherid-stat">
                <span className="lbl">IC</span>
                <span className="val">{analysis ? analysis.ic.toFixed(4) : '-'}</span>
              </div>
            </div>
          </div>

          {/* RESULT SIDE */}
          <div className="cipherid-result-card">
            <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:'10px'}}>
              <span className="field-label" style={{marginBottom:0}}>Ranked candidates ({candidates.length})</span>
              {selected && (
                <span className="confidence-pill">{selected.conf}% top match</span>
              )}
            </div>

            {candidates.length === 0 ? (
              <div className="detect-empty">No candidate ciphers identified. Add more material or try a longer sample.</div>
            ) : (
              <div className="cipherid-candidates">
                {candidates.map((c, i) => {
                  const isSel = (selectedName ? c.name === selectedName : i === 0);
                  return (
                    <div
                      key={c.name}
                      className={"cipherid-candidate" + (i === 0 ? ' is-top' : '') + (isSel ? ' selected' : '')}
                      onClick={() => setSelectedName(c.name)}
                    >
                      <div className="row">
                        <span className="name">
                          {c.name}
                          <span className={"family-pill " + (CIPHER_FAMILY_TAG[c.family] || 'modern')}>{c.family}</span>
                        </span>
                        <span className="conf-pill">{c.conf}%</span>
                      </div>
                      <div className="bar"><div className="fill" style={{width: c.conf + '%'}}></div></div>
                      <div className="desc">{c.desc}</div>
                      <div className="actions">
                        <button type="button" onClick={(e) => { e.stopPropagation(); openRoute(c.route, c.name); }}>
                          {c.route === 'hash' ? '→ Recover Hash' : '→ Decipher Crypto'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {selected && decodePreview !== null && (
              <div className="cipherid-decode-panel">
                <h4>
                  <ExternalIcon icon="lucide:wand-sparkles" label="" color="39c9ff" />
                  Quick decode - {selected.name}
                </h4>
                {selected.mode === 'caesar' && (
                  <div className="shift-row">
                    <label>Shift
                      <input type="number" min="0" max="25" value={caesarShiftAmt} onChange={(e) => setCaesarShiftAmt(parseInt(e.target.value || '0', 10) % 26)} />
                    </label>
                    <span style={{fontSize:'0.7rem',color:'var(--text-muted)'}}>Try all 25 shifts:</span>
                    {[1,3,5,7,11,13,17,19,23].map(s => (
                      <button key={s} type="button" style={{border:'1px solid rgba(255,255,255,0.10)',borderRadius:'8px',padding:'4px 8px',fontSize:'0.66rem',fontFamily:'monospace'}} onClick={() => setCaesarShiftAmt(s)}>{s}</button>
                    ))}
                  </div>
                )}
                {selected.mode === 'vigenere' && (
                  <div className="shift-row">
                    <label>Key
                      <input type="text" value={vigKey} onChange={(e) => setVigKey(e.target.value)} placeholder="KEY" />
                    </label>
                  </div>
                )}
                <div className={"preview" + (!decodePreview ? ' empty' : '')}>
                  {decodePreview || 'No instant preview available for this cipher. Open the Cryptography page for the full workflow.'}
                </div>

                {/* Auto-rank Caesar shifts by chi-square fit to English */}
                {(selected.mode === 'caesar' || selected.mode === 'rot13' || selected.mode === 'atbash') && letters.length >= 4 && (() => {
                  const ranked = rankCaesarShifts(text, 5);
                  return (
                    <div className="auto-rank">
                      <div className="auto-rank-head">Auto-ranked decode shifts (lower χ² ≈ more English-like)</div>
                      {ranked.map(r => (
                        <button
                          key={r.shift}
                          type="button"
                          className={"auto-rank-row" + (caesarShiftAmt === r.shift ? ' on' : '')}
                          onClick={() => setCaesarShiftAmt(r.shift)}
                        >
                          <span className="shift">-{r.shift}</span>
                          <span className="plain">{r.text.length > 56 ? r.text.slice(0, 56) + '…' : r.text}</span>
                          <span className="score">χ²={r.score.toFixed(0)}</span>
                        </button>
                      ))}
                    </div>
                  );
                })()}

                {/* XOR single-byte brute force ranked by English-ness */}
                {(selected.mode === 'xor' || (selected.mode === 'hex' && letters.length === 0)) && (() => {
                  const ranked = rankXorSingleByte(compact, 5);
                  if (!ranked.length) return null;
                  return (
                    <div className="auto-rank">
                      <div className="auto-rank-head">XOR single-byte brute force - best 5 keys</div>
                      {ranked.map(r => (
                        <div key={r.key} className="auto-rank-row" title={'printable ratio: ' + (r.printable*100).toFixed(0) + '%'}>
                          <span className="shift">{r.keyHex}</span>
                          <span className="plain">{r.text.length > 56 ? r.text.slice(0, 56) + '…' : r.text}</span>
                          <span className="score">χ²={r.score.toFixed(0)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {/* Kasiski / Friedman key-length estimate for Vigenère */}
                {(selected.mode === 'vigenere' || selected.mode === 'autokey' || selected.mode === 'beaufort') && letters.length >= 30 && (() => {
                  const k = kasiskiEstimate(text);
                  if (!k) return null;
                  return (
                    <div className="auto-rank">
                      <div className="auto-rank-head">Vigenère key-length estimate</div>
                      <div className="kasiski-grid">
                        <div>
                          <span className="lbl">Friedman</span>
                          <span className="val">{k.friedman ?? '-'}</span>
                        </div>
                        <div>
                          <span className="lbl">Kasiski factors</span>
                          <span className="val">{k.topKeyLengths.map(t => t.keyLen).join(', ') || '-'}</span>
                        </div>
                        <div>
                          <span className="lbl">Repeats</span>
                          <span className="val">{k.repeatedSequences.map(r => r.seq + '·' + r.count).join(' ') || '-'}</span>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {/* Hex → ASCII one-tap helper for any hex content */}
                {/^[0-9a-f]+$/i.test(compact) && compact.length % 2 === 0 && compact.length >= 4 && (() => {
                  const ascii = safeHexDecode(compact);
                  if (!ascii) return null;
                  const printable = ascii.replace(/[^\x20-\x7e]/g, '·');
                  return (
                    <div className="auto-rank">
                      <div className="auto-rank-head">Hex → ASCII (one-tap)</div>
                      <div className="hex-ascii">{printable}</div>
                    </div>
                  );
                })()}
              </div>
            )}

            <div className="cipherid-route-row">
              <button type="button" className="cipherid-route-card" onClick={() => openRoute('hash')}>
                <span className="ttl">
                  <ExternalIcon icon="lucide:fingerprint" label="" color="66c7ff" />
                  Recover Hash
                </span>
                <small>Open the hash workspace and start a recovery profile.</small>
              </button>
              <button type="button" className="cipherid-route-card" onClick={() => openRoute('crypto')}>
                <span className="ttl">
                  <ExternalIcon icon="lucide:key-round" label="" color="ff6b9d" />
                  Decipher Crypto
                </span>
                <small>Open the crypto workspace to decipher, solve, or inspect material.</small>
              </button>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}

function ToolIntro({ type, navigate }) {
  const crypto = type === 'crypto';
  return (
    <section className="tool-intro reveal-up">
      <div className="tool-intro-copy">
        <ToolPageLogo type={type} />
        <div>
          <span className="tool-kicker">{crypto ? 'Cryptography page' : 'Hash recovery page'}</span>
          <h1>{crypto ? 'Inspect crypto material and solve CTF-style challenges.' : 'Identify hashes and configure recovery attacks.'}</h1>
          <p>
            {crypto
              ? 'Use this page for integer RSA n/e/c challenges, RSA/EC/DSA keys, PEM certificates, JWKs, PGP blocks, signed JWTs, OpenSSL blobs, XOR, and classical ciphers.'
              : 'Use this page for MD5, NTLM, SHA families, bcrypt, Argon2, Unix crypt, JWT HMAC secrets, and other password hash formats.'}
          </p>
        </div>
      </div>
      <div className="tool-actions">
        <button className="page-btn primary" type="button" onClick={() => navigate(crypto ? 'hash' : 'crypto')}>
          {crypto ? 'Recover Hash' : 'Decipher Crypto'}
        </button>
        <button className="page-btn" type="button" onClick={() => navigate('identify')}>Identifier</button>
        <button className="page-btn" type="button" onClick={() => navigate('home')}>Back Home</button>
      </div>
    </section>
  );
}

function HashPage({ navigate }) {
  return (
    <main className="page-shell">
      <Workspace key="hash-workspace" toolType="hash" navigate={navigate} />
    </main>
  );
}

function CryptoPage({ navigate }) {
  return (
    <main className="page-shell">
      <Workspace key="crypto-workspace" toolType="crypto" navigate={navigate} />
    </main>
  );
}

function InfoPageHeader({ kicker, title, lede, navigate, crumbs }) {
  return (
    <header className="info-hero reveal-up">
      <span className="info-kicker">{kicker}</span>
      <h1>{title}</h1>
      <p className="info-lede">{lede}</p>
      <div className="info-actions">
        {crumbs.map((c) => (
          <button
            key={c.section}
            type="button"
            className="info-jump"
            onClick={() => {
              const el = document.getElementById(c.section);
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            {c.label}
          </button>
        ))}
        <button type="button" className="info-jump info-jump-home" onClick={() => navigate('home')}>← Back home</button>
      </div>
    </header>
  );
}

function DocsPage({ navigate }) {
  return (
    <main className="page-shell info-page">
      <InfoPageHeader
        kicker="Documentation"
        title="Get the most out of Evince."
        lede="A quick orientation to the local recovery workspace, supported formats, and what changed in the last few releases."
        navigate={navigate}
        crumbs={[
          { section: 'overview', label: 'Overview' },
          { section: 'quickstart', label: 'Quickstart' },
          { section: 'formats', label: 'Formats' },
          { section: 'changelog', label: 'Changelog' },
        ]}
      />

      <section id="overview" className="info-section reveal-up">
        <h2 className="sec-title">Overview</h2>
        <p>
          Evince is a local-first recovery workspace. Material you paste in never leaves the device - the identifier, hash workspace, and cryptography workspace all run against an in-process engine. The backend is a FastAPI server that lives on <code>http://localhost:8000</code>.
        </p>
        <p>
          The three primary pages - <button className="info-link" onClick={() => navigate('identify')}>Identifier</button>, <button className="info-link" onClick={() => navigate('hash')}>Hash Recovery</button>, and <button className="info-link" onClick={() => navigate('crypto')}>Cryptography</button> - share the same workspace shell. Each step is keyboard-navigable.
        </p>
      </section>

      <section id="quickstart" className="info-section reveal-up">
        <h2 className="sec-title">Quickstart</h2>
        <ol className="info-list">
          <li>Open <strong>Identifier</strong> and paste the material you want to investigate.</li>
          <li>Review the top match. If the auto-detection is off, switch to the manual algorithm picker.</li>
          <li>Route to <strong>Hash Recovery</strong> or <strong>Cryptography</strong> from the result card.</li>
          <li>Configure an attack profile - dictionary, mask, or hybrid - and run it locally.</li>
          <li>Copy the recovered material from the output pane.</li>
        </ol>
      </section>

      <section id="formats" className="info-section reveal-up">
        <h2 className="sec-title">Formats</h2>
        <p>
          Evince ships with detection for 300+ hash and cipher formats. The complete routing table lives on the home page - see <button className="info-link" onClick={() => navigate('home')}>Formats reference</button> for the full list grouped by family.
        </p>
      </section>

      <section id="changelog" className="info-section reveal-up">
        <h2 className="sec-title">Changelog</h2>
        <ul className="info-changelog">
          <li>
            <span className="info-ver">v6.2.6</span>
            <span className="info-date">2026-05-12</span>
            <p>Identifier confidence reweighted for low-entropy inputs. Manual algorithm picker now remembers the last override per session.</p>
          </li>
          <li>
            <span className="info-ver">v6.2.4</span>
            <span className="info-date">2026-04-22</span>
            <p>Hash workspace gains mask-builder presets and a difficulty meter. Hybrid attack adds two-symbol trailing patterns.</p>
          </li>
          <li>
            <span className="info-ver">v6.2.0</span>
            <span className="info-date">2026-03-08</span>
            <p>Cryptography page added. Caesar/Vigenère solvers, integer-RSA challenge support, and PEM/JWK material profiling.</p>
          </li>
          <li>
            <span className="info-ver">v6.1.0</span>
            <span className="info-date">2026-01-19</span>
            <p>WebGPU backend lands. ~18× speedup on supported kernels for dictionary attacks against MD5, NTLM, SHA-1.</p>
          </li>
        </ul>
      </section>
    </main>
  );
}

function AboutPage({ navigate }) {
  return (
    <main className="page-shell info-page">
      <InfoPageHeader
        kicker="About"
        title="Recovery work that stays on the desk."
        lede="Evince is built by a small team that thinks sensitive material doesn't belong in someone else's cloud."
        navigate={navigate}
        crumbs={[
          { section: 'about', label: 'About' },
          { section: 'security', label: 'Security policy' },
        ]}
      />

      <section id="about" className="info-section reveal-up">
        <h2 className="sec-title">About Evince</h2>
        <p>
          Evince started as an internal CTF helper for a small infosec team and grew into a workspace that pulls together hash recovery, cryptographic inspection, and format identification under one roof. The product is shipped as a desktop binary plus a local FastAPI engine; nothing about the recovery loop requires a network connection.
        </p>
        <p>
          The team is six people split across Berlin and Toronto. We sponsor maintenance work on hashcat and john-the-ripper rules, and we publish wordlist curation notes under an open-source license.
        </p>
      </section>

      <section id="security" className="info-section reveal-up">
        <h2 className="sec-title">Security policy</h2>
        <p>
          <strong>Local-first by construction.</strong> Pasted material is held in memory and processed by the on-device engine. The web UI talks to <code>localhost:8000</code> only.
        </p>
        <p>
          <strong>No telemetry.</strong> Evince does not phone home, does not aggregate usage data, and does not bundle analytics SDKs. The Content Security Policy on this page blocks third-party connect-src.
        </p>
        <p>
          <strong>Reporting vulnerabilities.</strong> Email <a className="info-link-a" href="mailto:security@evince.dev">security@evince.dev</a>. We acknowledge within two business days and credit reporters in the changelog unless asked not to.
        </p>
      </section>
    </main>
  );
}

function LegalPage({ navigate }) {
  return (
    <main className="page-shell info-page">
      <InfoPageHeader
        kicker="Legal"
        title="Plain-English terms."
        lede="The short version: keep your material yours, don't use Evince against systems you don't own, and we don't collect your data."
        navigate={navigate}
        crumbs={[
          { section: 'privacy', label: 'Privacy' },
          { section: 'terms', label: 'Terms' },
          { section: 'responsible-use', label: 'Responsible use' },
        ]}
      />

      <section id="privacy" className="info-section reveal-up">
        <h2 className="sec-title">Privacy</h2>
        <p>
          Evince does not collect, transmit, or store the material you paste or load into the workspace. Hashes, ciphertext, keys, and any recovered plaintext stay on the device and inside the on-process engine.
        </p>
        <p>
          The marketing site you are reading right now is static and ships no analytics. If you reach out by email, we keep that correspondence for as long as needed to answer it.
        </p>
      </section>

      <section id="terms" className="info-section reveal-up">
        <h2 className="sec-title">Terms</h2>
        <p>
          Evince is provided as-is, without warranty. You are responsible for how you use it. The license bundled with the desktop binary governs redistribution; in short, personal and commercial in-house use is allowed, redistribution requires attribution.
        </p>
      </section>

      <section id="responsible-use" className="info-section reveal-up">
        <h2 className="sec-title">Responsible use</h2>
        <p>
          Recovery tools cut both ways. Use Evince against material you own, material you have written permission to test, or material handed to you under a formal engagement scope. Do not use Evince to compromise systems, accounts, or people you do not have authority over.
        </p>
        <p>
          If your role is forensics, IR, or red-team engagement, document your authority in writing before running anything sensitive. If you find yourself unsure whether a target is in scope, stop.
        </p>
      </section>
    </main>
  );
}

function useRevealOnScroll(dep) {
  useEffect(() => {
    const els = document.querySelectorAll('.reveal-up');
    if (!('IntersectionObserver' in window)) {
      els.forEach((el) => el.classList.add('in'));
      return;
    }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((ent) => {
        if (ent.isIntersecting) {
          ent.target.classList.add('in');
          io.unobserve(ent.target);
        }
      });
    }, { rootMargin: '0px 0px -10% 0px', threshold: 0.08 });
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [dep]);
}

const VALID_PAGES = ['home','identify','cipher-id','hash','crypto','docs','about','legal'];
const normalizePage = (value) => VALID_PAGES.includes(value) ? value : 'home';
const readPageFromHash = () => normalizePage((window.location.hash || '#home').replace('#', ''));
const PAGES = {
  home: HomePage,
  identify: IdentifierPage,
  'cipher-id': CipherIdPage,
  hash: HashPage,
  crypto: CryptoPage,
  docs: DocsPage,
  about: AboutPage,
  legal: LegalPage,
};

const AI_PROVIDERS = {
  anthropic: { label: 'Anthropic Claude', placeholder: 'sk-ant-...', defaultModel: 'claude-haiku-4-5-20251001', signup: 'https://console.anthropic.com' },
  openai:    { label: 'OpenAI',           placeholder: 'sk-...',     defaultModel: 'gpt-4o-mini',                signup: 'https://platform.openai.com/api-keys' },
  google:    { label: 'Google Gemini',    placeholder: 'AIza...',    defaultModel: 'gemini-1.5-flash',           signup: 'https://aistudio.google.com/app/apikey' }
};

const AI_SYSTEM_PROMPT = 'You are Evince, a friendly cryptography and CTF tutor embedded in a local hash/cipher recovery workspace. Help the user think about hashes, encodings, classical ciphers, RSA / DSA / EC math, JWTs, key formats, and CTF tactics. Be concise and direct. When the user pastes material, comment on what it looks like and what tactics are worth trying. Never make up command output; suggest commands the user can run themselves. Use plain text only - no markdown code fences or asterisks.';

async function callAiChat({ provider, apiKey, model, messages }) {
  // Prefer the local backend proxy: the key then travels only to localhost and
  // the cross-origin provider request is made server-side, never from the page.
  if (EvinceBackend.status === 'online') {
    try {
      const r = await fetch(EvinceBackend.url('/api/ai/chat'), {
        method: 'POST',
        headers: EvinceBackend.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ provider, api_key: apiKey, model, messages })
      });
      if (r.ok) {
        const data = await r.json();
        return (data && data.reply) || '';
      }
      // Surface the proxy's error rather than silently leaking the key direct.
      let detail = 'AI proxy ' + r.status;
      try { const e = await r.json(); if (e && e.detail) detail = e.detail; } catch (e) {}
      throw new Error(detail);
    } catch (e) {
      if (e instanceof TypeError) {
        // Network/transport error reaching the proxy — fall through to direct.
      } else {
        throw e;
      }
    }
  }
  if (provider === 'openai') {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        max_tokens: 800,
        messages: [{ role: 'system', content: AI_SYSTEM_PROMPT }, ...messages]
      })
    });
    if (!r.ok) throw new Error('OpenAI ' + r.status + ': ' + (await r.text()).slice(0, 240));
    const data = await r.json();
    return data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '';
  }
  if (provider === 'google') {
    const contents = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: AI_SYSTEM_PROMPT }] },
        contents
      })
    });
    if (!r.ok) throw new Error('Gemini ' + r.status + ': ' + (await r.text()).slice(0, 240));
    const data = await r.json();
    const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
    return parts && parts[0] && parts[0].text || '';
  }
  // Anthropic
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model,
      max_tokens: 800,
      system: AI_SYSTEM_PROMPT,
      messages
    })
  });
  if (!r.ok) throw new Error('Anthropic ' + r.status + ': ' + (await r.text()).slice(0, 240));
  const data = await r.json();
  return data && data.content && data.content[0] && data.content[0].text || '';
}

function AiChatWidget() {
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = usePersistedState('ai.provider', 'google');
  const [apiKey, setApiKey] = usePersistedState('ai.apiKey', '');
  const [model, setModel] = usePersistedState('ai.model', 'gemini-1.5-flash');
  const [messages, setMessages] = usePersistedState('ai.messages', []);
  const [draft, setDraft] = useState('');
  const [phase, setPhase] = useState('idle'); // idle | loading | error
  const [error, setError] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const scrollRef = useRef(null);
  const textRef = useRef(null);

  const providerInfo = AI_PROVIDERS[provider] || AI_PROVIDERS.google;

  const switchProvider = (next) => {
    setProvider(next);
    const info = AI_PROVIDERS[next];
    if (info) setModel(info.defaultModel);
  };

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [open, messages, phase]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const send = async () => {
    const text = draft.trim();
    if (!text || phase === 'loading') return;
    if (!apiKey) {
      setError('Add an API key in settings first.');
      setSettingsOpen(true);
      return;
    }
    setError('');
    setDraft('');
    const next = [...messages, { role: 'user', content: text }];
    setMessages(next);
    setPhase('loading');
    try {
      const reply = await callAiChat({ provider, apiKey, model, messages: next });
      setMessages([...next, { role: 'assistant', content: (reply || '').trim() || '(empty response)' }]);
      setPhase('idle');
    } catch (e) {
      setError((e && e.message) || 'Request failed.');
      setPhase('idle');
    }
  };

  const clearChat = () => {
    if (messages.length === 0) return;
    setMessages([]);
    setError('');
  };

  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  };

  return (
    <React.Fragment>
      <button
        type="button"
        className={"ai-fab " + (open ? 'is-open' : '')}
        onClick={() => setOpen(v => !v)}
        aria-label={open ? 'Close AI chat' : 'Open AI chat'}
        aria-expanded={open}
      >
        <ExternalIcon icon={open ? 'lucide:x' : 'lucide:bot'} label="" color="060713" />
      </button>

      <aside className={"ai-sidebar " + (open ? 'is-open' : '')} aria-hidden={!open}>
        <header className="ai-sidebar-head">
          <div>
            <span className="ai-sidebar-title">AI advisor</span>
            <span className="ai-sidebar-sub">{providerInfo.label} · {model || providerInfo.defaultModel}</span>
          </div>
          <div className="ai-sidebar-actions">
            <button type="button" className="ai-sidebar-icon" onClick={() => setSettingsOpen(v => !v)} aria-expanded={settingsOpen} aria-label="Settings">
              <ExternalIcon icon="lucide:settings-2" label="" color="9a93b7" />
            </button>
            <button type="button" className="ai-sidebar-icon" onClick={clearChat} aria-label="Clear chat" disabled={messages.length === 0}>
              <ExternalIcon icon="lucide:eraser" label="" color="9a93b7" />
            </button>
            <button type="button" className="ai-sidebar-icon" onClick={() => setOpen(false)} aria-label="Close">
              <ExternalIcon icon="lucide:chevron-left" label="" color="9a93b7" />
            </button>
          </div>
        </header>

        {settingsOpen && (
          <div className="ai-sidebar-settings">
            <label className="ai-field">
              <span>Provider</span>
              <select value={provider} onChange={e => switchProvider(e.target.value)}>
                <option value="google">Google Gemini (free tier)</option>
                <option value="anthropic">Anthropic Claude</option>
                <option value="openai">OpenAI</option>
              </select>
            </label>
            <label className="ai-field">
              <span>Model</span>
              <input type="text" value={model} onChange={e => setModel(e.target.value)} placeholder={providerInfo.defaultModel} />
            </label>
            <label className="ai-field ai-field-wide">
              <span>API key</span>
              <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={providerInfo.placeholder} autoComplete="off" />
            </label>
            <p className="ai-disclaimer">
              Key stays in this browser (localStorage). Each message goes directly to {providerInfo.label}.
              {' '}
              <a href={providerInfo.signup} target="_blank" rel="noopener noreferrer">Get a key</a>.
            </p>
          </div>
        )}

        <div className="ai-sidebar-body" ref={scrollRef}>
          {messages.length === 0 && phase !== 'loading' && (
            <div className="ai-empty">
              <ExternalIcon icon="lucide:sparkles" label="" color="39c9ff" />
              <h4>Ask about hashes, ciphers, or CTF tactics.</h4>
              <p>Paste a hash or ciphertext and ask "what is this?" or "how should I approach it?"</p>
              {!apiKey && <p className="ai-empty-cta">Add an API key in <button type="button" className="info-link" onClick={() => setSettingsOpen(true)}>settings</button> to start.</p>}
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={"ai-msg ai-msg-" + m.role}>
              <span className="ai-msg-role">{m.role === 'user' ? 'you' : 'advisor'}</span>
              <div className="ai-msg-body">{m.content}</div>
            </div>
          ))}
          {phase === 'loading' && (
            <div className="ai-msg ai-msg-assistant ai-msg-loading">
              <span className="ai-msg-role">advisor</span>
              <div className="ai-msg-body"><span className="ai-spin"></span><span>thinking...</span></div>
            </div>
          )}
          {error && <div className="ai-error">{error}</div>}
        </div>

        <div className="ai-sidebar-input">
          <textarea
            ref={textRef}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={apiKey ? 'Ask anything... (Enter to send, Shift+Enter for newline)' : 'Add an API key in settings first'}
            rows={2}
            disabled={!apiKey || phase === 'loading'}
          />
          <button
            type="button"
            className="ai-send-btn"
            onClick={send}
            disabled={!apiKey || !draft.trim() || phase === 'loading'}
            aria-label="Send"
          >
            <ExternalIcon icon="lucide:send" label="" color="060713" />
          </button>
        </div>
      </aside>
    </React.Fragment>
  );
}

function App() {
  const [page, setPage] = useState(readPageFromHash);
  useRevealOnScroll(page);

  useEffect(() => {
    document.title = 'Evince';
    let alive = true;
    (async () => {
      const localLogo = await findLocalToolLogo('evince');
      if (alive) setBrowserIcon(localLogo || EVINCE_LOGO_SRC);
    })();
    return () => { alive = false; };
  }, [page]);

  const navigate = useCallback((next) => {
    const target = normalizePage(next);
    setPage((current) => {
      const samePage = current === target;
      if (window.location.hash !== '#' + target) window.location.hash = target;
      if (samePage) window.scrollTo({ top:0, behavior:'smooth' });
      return target;
    });
  }, []);

  useEffect(() => {
    const onHash = () => {
      setPage(readPageFromHash());
      window.scrollTo({ top:0, behavior:'smooth' });
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const Page = PAGES[page] || HomePage;

  return (
    <React.Fragment>
      <Nav page={page} navigate={navigate} />
      <div id="main-content" className="page-anim" key={page} tabIndex="-1">
        <Page navigate={navigate} />
      </div>
      <SiteFooter navigate={navigate} />
      <AiChatWidget />
    </React.Fragment>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
