(function () {
  const LABELS = {
    n: 'n', N: 'n', modulus: 'n', mod: 'n',
    e: 'e', E: 'e', exponent: 'e', pub: 'e',
    c: 'c', C: 'c', ct: 'c', CT: 'c', ciphertext: 'c', cipher: 'c',
    m: 'm', M: 'm', message: 'm', plaintext: 'm',
    p: 'p', P: 'p',
    q: 'q', Q: 'q',
    d: 'd', D: 'd',
    phi: 'phi', PHI: 'phi', totient: 'phi',
    dp: 'dp', dP: 'dp',
    dq: 'dq', dQ: 'dq',
    qinv: 'qinv', qInv: 'qinv', iqmp: 'qinv',
    g: 'g', G: 'g', generator: 'g', base: 'g',
    A: 'A', pubA: 'A', publicA: 'A', alice: 'A',
    B: 'B', pubB: 'B', publicB: 'B', bob: 'B',
    signature: 'sig', sig: 'sig', s: 'sig'
  };

  const numberPattern = '0x[0-9a-fA-F]+|[0-9]+|[A-Fa-f0-9]{16,}';
  const assignmentPattern = new RegExp(
    String.raw`(?:^|[\s,{(\[])([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|:)\s*(\[[^\]]+\]|${numberPattern})`,
    'g'
  );

  function normalizeLabel(label) {
    return LABELS[label] || LABELS[label.toLowerCase()] || null;
  }

  function cleanNumber(raw) {
    return String(raw || '').trim().replace(/[,;]+$/g, '');
  }

  function parseBigInt(raw) {
    const value = cleanNumber(raw);
    if (!value) return null;
    try {
      if (/^0x/i.test(value)) return BigInt(value);
      if (/^[0-9]+$/.test(value)) return BigInt(value);
      if (/^[a-f0-9]+$/i.test(value)) return BigInt('0x' + value);
    } catch (e) {}
    return null;
  }

  function abs(n) {
    return n < 0n ? -n : n;
  }

  function gcd(a, b) {
    a = abs(a);
    b = abs(b);
    while (b) {
      const t = a % b;
      a = b;
      b = t;
    }
    return a;
  }

  function modPow(base, exp, mod) {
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

  function egcd(a, b) {
    let x = 0n, lastX = 1n;
    let y = 1n, lastY = 0n;
    while (b !== 0n) {
      const q = a / b;
      [a, b] = [b, a % b];
      [x, lastX] = [lastX - q * x, x];
      [y, lastY] = [lastY - q * y, y];
    }
    return { g: a, x: lastX, y: lastY };
  }

  function modInv(a, m) {
    const { g, x } = egcd(((a % m) + m) % m, m);
    if (g !== 1n) return null;
    return ((x % m) + m) % m;
  }

  function integerRoot(value, degree) {
    if (value < 0n || degree <= 0) return null;
    if (value < 2n) return value;
    let low = 1n;
    let high = 1n << BigInt(Math.ceil(value.toString(2).length / degree) + 1);
    while (low <= high) {
      const mid = (low + high) >> 1n;
      let p = 1n;
      for (let i = 0; i < degree; i++) p *= mid;
      if (p === value) return mid;
      if (p < value) low = mid + 1n;
      else high = mid - 1n;
    }
    return high;
  }

  function isProbablePrime(n) {
    if (n < 2n) return false;
    const small = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];
    for (const p of small) {
      if (n === p) return true;
      if (n % p === 0n) return false;
    }
    let d = n - 1n;
    let s = 0n;
    while ((d & 1n) === 0n) {
      d >>= 1n;
      s++;
    }
    for (const a of small) {
      if (a >= n - 2n) continue;
      let x = modPow(a, d, n);
      if (x === 1n || x === n - 1n) continue;
      let composite = true;
      for (let r = 1n; r < s; r++) {
        x = (x * x) % n;
        if (x === n - 1n) {
          composite = false;
          break;
        }
      }
      if (composite) return false;
    }
    return true;
  }

  function pollardRho(n) {
    if (n % 2n === 0n) return 2n;
    if (n % 3n === 0n) return 3n;
    for (let seed = 1n; seed <= 24n; seed++) {
      let x = 2n + seed;
      let y = x;
      const c = seed * 2n + 1n;
      let d = 1n;
      for (let i = 0; i < 60000 && d === 1n; i++) {
        x = (x * x + c) % n;
        y = (y * y + c) % n;
        y = (y * y + c) % n;
        d = gcd(abs(x - y), n);
      }
      if (d > 1n && d < n) return d;
    }
    return null;
  }

  function factor(n, factors, meta) {
    if (n === 1n) return true;
    if (isProbablePrime(n)) {
      factors.push(n);
      return true;
    }
    if (n.toString(2).length > 320) {
      meta.reason = 'Modulus is too large for the in-browser CTF factorizer.';
      return false;
    }
    const smallPrimes = [2n,3n,5n,7n,11n,13n,17n,19n,23n,29n,31n,37n,41n,43n,47n,53n,59n,61n,67n,71n,73n,79n,83n,89n,97n];
    for (const p of smallPrimes) {
      if (n % p === 0n) {
        factors.push(p);
        return factor(n / p, factors, meta);
      }
    }
    const d = pollardRho(n);
    if (!d) {
      meta.reason = 'Pollard Rho did not find a factor within the local iteration limit.';
      return false;
    }
    return factor(d, factors, meta) && factor(n / d, factors, meta);
  }

  function uniqueFactors(list) {
    return Array.from(new Set(list.map(String))).map(BigInt).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  }

  function bytesFromBigInt(n) {
    let hex = n.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const bytes = [];
    for (let i = 0; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
    while (bytes.length > 1 && bytes[0] === 0) bytes.shift();
    return bytes;
  }

  function textFromBytes(bytes) {
    if (!bytes.length) return '';
    const printable = bytes.filter(b => b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)).length / bytes.length;
    let decoded = '';
    try {
      decoded = new TextDecoder('utf-8', { fatal:false }).decode(new Uint8Array(bytes));
    } catch (e) {
      decoded = bytes.map(b => String.fromCharCode(b)).join('');
    }
    const clean = decoded.replace(/\0+$/g, '');
    if (printable >= 0.7 && clean.trim()) return clean;
    return '0x' + bytes.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function solveRsa(text) {
    const { components } = parseComponents(text);
    const n = parseBigInt(first(components, 'n'));
    const e = parseBigInt(first(components, 'e'));
    const cValues = has(components, 'c') ? components.c : [];
    if (!e || !cValues.length) {
      return { success:false, method:'RSA', reason:'Need at least e and c to decrypt RSA ciphertext.' };
    }

    const lowExpBlocks = [];
    if (e > 1n && e <= 7n) {
      for (const rawC of cValues) {
        const c = parseBigInt(rawC);
        if (!c) continue;
        const root = integerRoot(c, Number(e));
        let exact = 1n;
        for (let i = 0; i < Number(e); i++) exact *= root;
        if (exact === c) lowExpBlocks.push(root);
      }
      if (lowExpBlocks.length === cValues.length) {
        const plain = lowExpBlocks.map(m => textFromBytes(bytesFromBigInt(m))).join('');
        return {
          success:true,
          method:`low exponent e=${e.toString()} integer-root`,
          plaintext:plain,
          steps:cValues.length,
          details:['No-padding RSA integer root matched exactly.']
        };
      }
    }

    if (!n) {
      return { success:false, method:'RSA', reason:'Need n, or a no-padding low-exponent ciphertext, to decrypt.' };
    }

    let d = parseBigInt(first(components, 'd'));
    let phi = parseBigInt(first(components, 'phi'));
    let factors = [];
    const meta = {};

    if (!phi && has(components, 'p') && has(components, 'q')) {
      factors = [parseBigInt(first(components, 'p')), parseBigInt(first(components, 'q'))].filter(Boolean);
    }
    if (!phi && !factors.length) {
      const ok = factor(n, factors, meta);
      if (!ok) {
        return {
          success:false,
          method:'Pollard Rho factorization',
          reason:meta.reason || 'Could not factor n locally.',
          steps:0
        };
      }
    }
    if (!phi) {
      const primes = uniqueFactors(factors);
      if (primes.reduce((acc, p) => acc * p, 1n) !== n) {
        return { success:false, method:'RSA factorization', reason:'Recovered factors do not multiply back to n.' };
      }
      phi = primes.reduce((acc, p) => acc * (p - 1n), 1n);
      factors = primes;
    }
    if (!d) d = modInv(e, phi);
    if (!d) return { success:false, method:'RSA modular inverse', reason:'e has no inverse modulo phi.' };

    const messages = cValues.map(rawC => {
      const c = parseBigInt(rawC);
      if (c === null) return null;
      return modPow(c, d, n);
    }).filter(m => m !== null);
    if (!messages.length) return { success:false, method:'RSA', reason:'No parseable ciphertext blocks were found.' };
    const plaintext = messages.map(m => textFromBytes(bytesFromBigInt(m))).join(messages.length > 1 ? '' : '');
    return {
      success:true,
      method:factors.length ? 'RSA factorization + private exponent' : 'RSA private exponent',
      plaintext,
      steps:factors.length || 1,
      factors:factors.map(String),
      details:[
        factors.length ? `factored n into ${factors.map(String).join(' × ')}` : 'used supplied private exponent/totient',
        `d=${compactValue(d.toString())}`
      ]
    };
  }

  function extractEncodedPayload(text) {
    const quoted = text.match(/["'`](.{8,})["'`]/);
    if (quoted) return quoted[1].trim();
    const assigned = text.match(/(?:cipher|ciphertext|ct|data|message)\s*(?:=|:)\s*([A-Za-z0-9+/=_-]{12,}|[0-9a-fA-F]{12,})/i);
    if (assigned) return assigned[1].trim();
    const hex = text.match(/\b(?:0x)?[0-9a-fA-F]{24,}\b/);
    if (hex) return hex[0].replace(/^0x/i, '');
    const b64 = text.match(/\b[A-Za-z0-9+/]{24,}={0,2}\b/);
    return b64 ? b64[0] : '';
  }

  function bytesFromEncoded(payload) {
    if (/^[0-9a-f]+$/i.test(payload) && payload.length % 2 === 0) {
      const out = [];
      for (let i = 0; i < payload.length; i += 2) out.push(parseInt(payload.slice(i, i + 2), 16));
      return out;
    }
    try {
      return Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    } catch (e) {
      return Array.from(payload).map(ch => ch.charCodeAt(0));
    }
  }

  function englishScore(text) {
    const lower = text.toLowerCase();
    let score = 0;
    for (const ch of lower) {
      if (' etaoinshrdlu'.includes(ch)) score += 2;
      else if (/[a-z0-9{}_.,!?:;'"\-\s]/.test(ch)) score += 1;
      else if (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) > 126) score -= 6;
      else score -= 1;
    }
    if (/flag|ctf|crypto|password|secret|the|you|this/.test(lower)) score += 18;
    return score;
  }

  function solveXor(text) {
    const payload = extractEncodedPayload(text);
    const bytes = bytesFromEncoded(payload);
    if (!bytes.length) return { success:false, method:'XOR', reason:'No hex/base64 ciphertext payload found.' };
    let best = { score:-Infinity, key:0, plain:'' };
    for (let key = 0; key < 256; key++) {
      const plain = bytes.map(b => String.fromCharCode(b.charCodeAt ? b.charCodeAt(0) ^ key : b ^ key)).join('');
      const score = englishScore(plain);
      if (score > best.score) best = { score, key, plain };
    }
    if (best.score < bytes.length * 0.45) {
      return { success:false, method:'single-byte XOR', reason:'No English-looking single-byte XOR plaintext found.' };
    }
    return {
      success:true,
      method:'single-byte XOR brute force',
      plaintext:best.plain,
      steps:256,
      details:[`key=0x${best.key.toString(16).padStart(2, '0')}`]
    };
  }

  function extractLettersPayload(text) {
    const quoted = text.match(/["'`]([A-Za-z0-9_{} ,.!?:;\-]{8,})["'`]/);
    if (quoted) return quoted[1];
    const assigned = text.match(/(?:cipher|ciphertext|ct|message)\s*(?:=|:)\s*([A-Za-z0-9_{} ,.!?:;\-]{8,})/i);
    if (assigned) return assigned[1].trim();
    const letters = text.match(/[A-Za-z][A-Za-z0-9_{} ,.!?:;\-]{12,}/);
    return letters ? letters[0].trim() : '';
  }

  function caesar(text, shift) {
    return Array.from(text).map(ch => {
      const code = ch.charCodeAt(0);
      if (code >= 65 && code <= 90) return String.fromCharCode(((code - 65 - shift + 2600) % 26) + 65);
      if (code >= 97 && code <= 122) return String.fromCharCode(((code - 97 - shift + 2600) % 26) + 97);
      return ch;
    }).join('');
  }

  function solveClassical(text) {
    const payload = extractLettersPayload(text);
    if (!payload) return { success:false, method:'Caesar/ROT', reason:'No classical ciphertext payload found.' };
    let best = { score:-Infinity, shift:0, plain:payload };
    for (let shift = 0; shift < 26; shift++) {
      const plain = caesar(payload, shift);
      const score = englishScore(plain);
      if (score > best.score) best = { score, shift, plain };
    }
    return {
      success:true,
      method:`Caesar/ROT shift ${best.shift}`,
      plaintext:best.plain,
      steps:26,
      details:['scored all ROT shifts with English frequency']
    };
  }

  function bytesToText(bytes) {
    return bytes.map(b => String.fromCharCode(Number(b) & 255)).join('');
  }

  function decodeBase32(value) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const clean = String(value || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
    if (!/^[A-Z2-7]+$/.test(clean)) return null;
    let bits = '';
    for (const ch of clean) {
      const index = alphabet.indexOf(ch);
      if (index < 0) return null;
      bits += index.toString(2).padStart(5, '0');
    }
    const out = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
    return bytesToText(out);
  }

  function decodeBinaryText(text) {
    const groups = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (!groups.length || groups.some(group => !/^[01]{7,8}$/.test(group))) return null;
    return groups.map(group => String.fromCharCode(parseInt(group, 2))).join('');
  }

  function decodeMorseText(text) {
    const table = {
      '.-':'A','-...':'B','-.-.':'C','-..':'D','.':'E','..-.':'F','--.':'G',
      '....':'H','..':'I','.---':'J','-.-':'K','.-..':'L','--':'M','-.':'N',
      '---':'O','.--.':'P','--.-':'Q','.-.':'R','...':'S','-':'T','..-':'U',
      '...-':'V','.--':'W','-..-':'X','-.--':'Y','--..':'Z',
      '-----':'0','.----':'1','..---':'2','...--':'3','....-':'4',
      '.....':'5','-....':'6','--...':'7','---..':'8','----.':'9'
    };
    if (!/^[.\-\s/]+$/.test(text) || !/\./.test(text) || !/-/.test(text)) return null;
    return text.trim().split(/\s*\/\s*|\s{2,}/).map(word =>
      word.trim().split(/\s+/).map(symbol => table[symbol] || '?').join('')
    ).join(' ');
  }

  function solveEncoding(text) {
    const raw = String(text || '').trim();
    const lower = raw.toLowerCase();
    const compact = raw.replace(/\s+/g, '');
    try {
      if (/morse/.test(lower) || /^[.\-\s/]+$/.test(raw)) {
        const decoded = decodeMorseText(raw.replace(/morse|code|cipher|message|text|[:=]/ig, '').trim());
        if (decoded) return { success:true, method:'Morse decode', plaintext:decoded, steps:1, details:['decoded dot/dash groups'] };
      }
      if (/binary/.test(lower) || /^([01]{7,8}\s*)+$/.test(raw)) {
        const decoded = decodeBinaryText(raw.replace(/binary|bits|message|text|[:=]/ig, '').trim());
        if (decoded) return { success:true, method:'Binary ASCII decode', plaintext:decoded, steps:1, details:['decoded 7/8-bit groups'] };
      }
      const payload = extractEncodedPayload(raw) || compact;
      if ((/base32/.test(lower) || /^[A-Z2-7]+=*$/i.test(compact)) && compact.length >= 8) {
        const decoded = decodeBase32(payload);
        if (decoded) return { success:true, method:'Base32 decode', plaintext:decoded, steps:1, details:['RFC 4648 alphabet'] };
      }
      if ((/hex|base16/.test(lower) || /^[0-9a-f]+$/i.test(payload)) && payload.length % 2 === 0) {
        const bytes = bytesFromEncoded(payload.replace(/^0x/i, ''));
        const decoded = bytesToText(bytes);
        return { success:true, method:'Hex/Base16 decode', plaintext:decoded, steps:1, details:['decoded byte pairs'] };
      }
      if (/url.?encod|percent.?encod/i.test(lower) || /%[0-9a-f]{2}/i.test(raw)) {
        const decoded = decodeURIComponent(raw.replace(/^.*?[:=]\s*/, ''));
        return { success:true, method:'URL percent decode', plaintext:decoded, steps:1, details:['decoded percent escapes'] };
      }
      if (/base64|b64/i.test(lower) || /^[A-Za-z0-9+/_-]{12,}={0,2}$/.test(payload)) {
        const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
        const decoded = atob(padded);
        return { success:true, method:'Base64 decode', plaintext:decoded, steps:1, details:['decoded standard/url-safe Base64'] };
      }
      return { success:false, method:'Encoding decode', reason:'No supported encoding payload found.' };
    } catch (e) {
      return { success:false, method:'Encoding decode', reason:e && e.message ? e.message : 'Decode failed.' };
    }
  }

  function solve(text, detected) {
    const type = detected && detected.ctf && detected.ctf.type;
    try {
      if (type === 'rsa') return solveRsa(text);
      if (type === 'xor') return solveXor(text);
      if (type === 'classical') return solveClassical(text);
      if (type === 'encoding') return solveEncoding(text);
      return { success:false, method:'CTF solve', reason:'No local solver exists for this challenge type yet.' };
    } catch (e) {
      return { success:false, method:'CTF solve', reason:e && e.message ? e.message : 'Unexpected solver failure.' };
    }
  }

  function bitLength(raw) {
    const n = parseBigInt(raw);
    if (n === null || n <= 0n) return null;
    return n.toString(2).length;
  }

  function compactValue(raw) {
    const value = cleanNumber(raw);
    if (value.length <= 18) return value;
    return value.slice(0, 10) + '...' + value.slice(-6);
  }

  function parseList(raw) {
    const text = String(raw || '');
    if (!/^\[/.test(text.trim())) return [cleanNumber(text)];
    const matches = text.match(new RegExp(numberPattern, 'g')) || [];
    return matches.map(cleanNumber).filter(Boolean);
  }

  function parseComponents(text) {
    const components = {};
    const evidence = [];
    let match;
    assignmentPattern.lastIndex = 0;

    while ((match = assignmentPattern.exec(text))) {
      const key = normalizeLabel(match[1]);
      if (!key) continue;
      const values = parseList(match[2]);
      if (!values.length) continue;
      if (!components[key]) components[key] = [];
      components[key].push(...values);
      evidence.push(match[1] + '=' + compactValue(values[0]));
    }

    return { components, evidence };
  }

  function has(obj, key) {
    return obj[key] && obj[key].length > 0;
  }

  function first(obj, key) {
    return has(obj, key) ? obj[key][0] : '';
  }

  function rsaFacts(components) {
    const facts = ['CTF', 'RSA'];
    const nBits = bitLength(first(components, 'n'));
    const e = first(components, 'e');
    if (nBits) facts.push(nBits + '-bit n');
    if (e) facts.push('e=' + compactValue(e));
    if (has(components, 'p') && has(components, 'q')) facts.push('p/q known');
    if (has(components, 'd')) facts.push('d known');
    if (has(components, 'c') && components.c.length > 1) facts.push(components.c.length + ' blocks');
    return facts.slice(0, 5);
  }

  function rsaNotes(components) {
    const notes = [];
    const nBits = bitLength(first(components, 'n'));
    const e = first(components, 'e');
    if (nBits && nBits < 512) notes.push(['Toy modulus', 'n is small enough that factorization is usually the first CTF path.']);
    if (e === '3') notes.push(['Low exponent', 'Check cube-root attack, Hastad broadcast, and missing padding.']);
    if (has(components, 'p') && has(components, 'q')) notes.push(['Factors supplied', 'Compute phi, derive d, then decrypt c directly.']);
    if (has(components, 'd')) notes.push(['Private exponent supplied', 'Use d with n to decrypt or recover CRT parameters.']);
    if (has(components, 'c') && components.c.length > 1) notes.push(['Multiple ciphertexts', 'Check common modulus, CRT broadcast, or repeated-message weakness.']);
    if (has(components, 'phi')) notes.push(['Totient supplied', 'Derive d = inverse(e, phi) and decrypt c.']);
    if (!notes.length) notes.push(['RSA components', 'Try factorization, common modulus, padding mistakes, or oracle hints from the challenge text.']);
    return notes;
  }

  function rsaCommand(components) {
    const parts = [];
    ['n', 'e', 'c', 'p', 'q', 'd', 'phi'].forEach((key) => {
      if (has(components, key)) parts.push('--' + key + ' "$' + key + '"');
    });
    return 'python3 ctf_rsa_solver.py ' + parts.join(' ');
  }

  function detectRsa(text) {
    const { components, evidence } = parseComponents(text);
    const hasNE = has(components, 'n') && has(components, 'e');
    const hasCipher = has(components, 'c') || has(components, 'sig');
    const hasFactors = has(components, 'p') && has(components, 'q');
    const hasPrivate = has(components, 'd') || has(components, 'phi') || has(components, 'dp') || has(components, 'dq');

    if (!((hasNE && (hasCipher || hasPrivate)) || (hasFactors && has(components, 'e')))) return null;

    let name = 'CTF RSA integer challenge';
    if (hasFactors && hasCipher) name = 'CTF RSA factored-modulus challenge';
    else if (hasPrivate && hasCipher) name = 'CTF RSA private-component challenge';
    else if (has(components, 'sig')) name = 'CTF RSA signature challenge';

    return {
      name,
      family: 'RSA',
      material: 'integer challenge',
      modeTag: 'ctf-rsa',
      decipherable: true,
      evidence: evidence.slice(0, 4).join(', '),
      copy: 'Raw RSA integers detected. Analyze n/e/c style components for factorization, low exponent, common modulus, CRT, or padding weaknesses.',
      command: rsaCommand(components),
      facts: rsaFacts(components),
      ctf: {
        type: 'rsa',
        components: Object.keys(components).sort(),
        notes: rsaNotes(components)
      }
    };
  }

  function detectXor(text) {
    const lower = text.toLowerCase();
    if (!/xor|single[-_\s]?byte|repeating[-_\s]?key/.test(lower)) return null;
    if (!/(?:0x)?[0-9a-f]{24,}/i.test(text) && !/[A-Za-z0-9+/]{24,}={0,2}/.test(text)) return null;
    return {
      name: 'CTF XOR cipher challenge',
      family: 'XOR',
      material: 'ciphertext',
      modeTag: 'xor',
      decipherable: true,
      evidence: 'XOR wording with encoded ciphertext',
      copy: 'XOR-style CTF material detected. Try single-byte scoring, repeating-key XOR, known plaintext, or crib dragging.',
      command: 'python3 xor_solve.py --input cipher.txt --mode auto',
      facts: ['CTF', 'XOR', 'encoded text'],
      ctf: {
        type: 'xor',
        components: ['ciphertext'],
        notes: [
          ['Single-byte XOR', 'Score all 256 keys against English frequency.'],
          ['Repeating key', 'Estimate key length with normalized Hamming distance.'],
          ['Known plaintext', 'Use common flag prefixes or file headers as cribs.']
        ]
      }
    };
  }

  function detectEncoding(text) {
    const lower = text.toLowerCase();
    const compact = text.replace(/\s+/g, '');
    const hasKeyword = /base64|b64|base32|base16|hex|binary|morse|url.?encod|percent.?encod/.test(lower);
    const pureHex = /^[0-9a-f]+$/i.test(compact);
    const commonHashHex = [16, 32, 40, 48, 56, 64, 80, 96, 128].includes(compact.length);
    const looksBinary = /^([01]{7,8}\s*)+$/.test(text.trim());
    const looksMorse = /^[.\-\s/]+$/.test(text.trim()) && /\./.test(text) && /-/.test(text);
    const looksBase32 = /^[A-Z2-7]+=*$/i.test(compact) && compact.length >= 8 && compact.length % 8 === 0;
    const looksBase64 = /^[A-Za-z0-9+/_-]{16,}={0,2}$/.test(compact) && compact.length % 4 === 0 && !(pureHex && commonHashHex);
    const looksHex = /^[0-9a-f]{12,}$/i.test(compact) && compact.length % 2 === 0 && (!commonHashHex || /hex|base16/i.test(lower));
    if (!(hasKeyword || looksBinary || looksMorse || looksBase32 || looksBase64 || looksHex)) return null;
    const family = looksMorse ? 'Morse' :
      looksBinary ? 'binary' :
      /base32/.test(lower) || looksBase32 ? 'Base32' :
      /hex|base16/.test(lower) || looksHex ? 'hex' :
      /url|percent/.test(lower) ? 'URL encoding' : 'Base64';
    return {
      name:`CTF ${family} encoding challenge`,
      family:'encoding',
      conf:hasKeyword ? 90 : 72,
      material:'encoded text',
      modeTag:'encoding',
      decipherable:true,
      evidence:hasKeyword ? 'encoding keyword detected' : `${family} shape detected`,
      copy:'Encoding-style CTF material detected. Decode locally before trying heavier cryptanalysis.',
      command:'python3 decode_payload.py --input payload.txt --auto',
      facts:['CTF', family, 'decodable'],
      ctf: {
        type:'encoding',
        components:['payload'],
        notes:[
          ['Fast path', 'Try direct decoding first; many CTF crypto clues are layered encodings.'],
          ['Layering', 'If output is still encoded, feed it back through the identifier.']
        ]
      }
    };
  }

  function detectClassical(text) {
    const lower = text.toLowerCase();
    if (!/caesar|rot13|rot47|vigenere|affine|substitution|rail.?fence|atbash|playfair|hill|bacon|a1z26|polybius|tap.?code|columnar|transposition/.test(lower)) return null;
    return {
      name: 'CTF classical cipher challenge',
      family: 'classical',
      material: 'ciphertext',
      modeTag: 'classical',
      decipherable: true,
      evidence: 'classical cipher keywords detected',
      copy: 'Classical-cipher CTF material detected. Try ROT/Caesar, Vigenere key search, affine parameters, or frequency analysis.',
      command: 'python3 classical_solve.py --input cipher.txt --auto',
      facts: ['CTF', 'classical', 'ciphertext'],
      ctf: {
        type: 'classical',
        components: ['ciphertext'],
        notes: [
          ['Caesar/ROT', 'Brute-force all 26 shifts and inspect likely plaintext.'],
          ['Vigenere', 'Estimate key length, then solve each column as Caesar.'],
          ['Substitution', 'Use frequency analysis and known flag format.']
        ]
      }
    };
  }

  function detectDiffieHellman(text) {
    const lower = text.toLowerCase();
    const { components, evidence } = parseComponents(text);
    const hasCore = has(components, 'p') && has(components, 'g') && (has(components, 'A') || has(components, 'B'));
    if (!hasCore && !/diffie|hellman|dh key|shared secret|generator/i.test(text)) return null;
    return {
      name:'CTF Diffie-Hellman challenge',
      family:'Diffie-Hellman',
      material:'key exchange parameters',
      modeTag:'dh',
      evidence:evidence.slice(0, 4).join(', ') || 'Diffie-Hellman wording detected',
      copy:'Diffie-Hellman parameters detected. Check small primes, reused exponents, smooth p-1, subgroup issues, and supplied public values.',
      command:'python3 dh_analyze.py --p "$p" --g "$g" --A "$A" --B "$B"',
      facts:['CTF', 'DH', has(components, 'p') ? 'p supplied' : 'p missing', has(components, 'g') ? 'g supplied' : 'g missing'],
      ctf: {
        type:'dh',
        components:Object.keys(components).sort(),
        notes:[
          ['Weak groups', 'Small or smooth primes can make discrete logs feasible.'],
          ['Public values', 'Use A and B to recover the shared secret only if the private exponent is weak or leaked.']
        ]
      }
    };
  }

  function detectStructuredCipher(text) {
    if (!/(aes|gcm|cbc|ctr|chacha20|salsa20|des|3des|nonce|iv|auth tag|tag)/i.test(text)) return null;
    if (!/(ciphertext|cipher|ct|nonce|iv|salt|tag|key)\s*[:=]/i.test(text)) return null;
    return {
      name:'CTF symmetric cipher challenge',
      family:/chacha|salsa/i.test(text) ? 'stream cipher' : 'symmetric cipher',
      material:'cipher challenge',
      modeTag:'cipher-fields',
      evidence:'cipher keywords and key/value fields',
      copy:'Symmetric cipher fields detected. Inspect key, IV/nonce, mode, tag, salt, and ciphertext before decrypting.',
      command:'python3 cipher_fields.py --input cipher.txt --inspect',
      facts:['CTF', /aes/i.test(text) ? 'AES' : 'cipher fields', /nonce|iv/i.test(text) ? 'IV/nonce' : 'no IV shown'],
      ctf: {
        type:'symmetric',
        components:['ciphertext', /nonce|iv/i.test(text) ? 'iv/nonce' : 'unknown iv', /tag/i.test(text) ? 'tag' : 'no tag'],
        notes:[
          ['Mode matters', 'CBC, CTR, and GCM need different inputs and different attack paths.'],
          ['Auth tags', 'GCM/ChaCha20-Poly1305 require the tag to verify plaintext.']
        ]
      }
    };
  }

  function detectEcc(text) {
    if (!/(ecdsa|elliptic|curve|secp256k1|p-256|ed25519|edwards|nonce reuse|signature)/i.test(text)) return null;
    if (!/(r|s|pub|public|curve|hash|message|signature)\s*[:=]/i.test(text) && !/(nonce reuse|biased nonce|same k)/i.test(text)) return null;
    return {
      name:'CTF ECC / signature challenge',
      family:'ECC',
      material:'signature or curve parameters',
      modeTag:'ecc',
      evidence:'ECC/signature wording detected',
      copy:'ECC signature material detected. Check nonce reuse, biased k, curve parameters, and malformed signatures.',
      command:'python3 ecc_analyze.py --input signature.txt',
      facts:['CTF', 'ECC', /nonce reuse|same k/i.test(text) ? 'nonce reuse hint' : 'signature fields'],
      ctf: {
        type:'ecc',
        components:['signature', 'curve'],
        notes:[
          ['ECDSA nonce reuse', 'Same k across signatures can recover the private key.'],
          ['Curve checks', 'Validate curve, public point, and message hash format.']
        ]
      }
    };
  }

  function detect(text) {
    const out = [];
    const rsa = detectRsa(text);
    if (rsa) out.push(rsa);
    const dh = detectDiffieHellman(text);
    if (dh) out.push(dh);
    const ecc = detectEcc(text);
    if (ecc) out.push(ecc);
    const symmetric = detectStructuredCipher(text);
    if (symmetric) out.push(symmetric);
    const xor = detectXor(text);
    if (xor) out.push(xor);
    const encoding = detectEncoding(text);
    if (encoding) out.push(encoding);
    const classical = detectClassical(text);
    if (classical) out.push(classical);
    return out;
  }

  window.EvinceCTFCrypto = { detect, parseComponents, solve };
})();
