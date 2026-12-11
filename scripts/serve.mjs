import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8124);
const maxPort = Number(process.env.MAX_PORT || port + 20);

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' https://unpkg.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' http://127.0.0.1:* http://localhost:* https://api.openai.com https://api.anthropic.com https://generativelanguage.googleapis.com https://api.iconify.design",
    "font-src 'self' data: https://fonts.gstatic.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join('; ')
};

function isInsideRoot(filePath) {
  const rel = relative(root, filePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { ...securityHeaders, 'content-type': type });
  res.end(body);
}

const server = createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method not allowed');
    return;
  }
  const url = new URL(req.url || '/', `http://${host}:${port}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname === '/' ? '/Evince.html' : url.pathname);
  } catch {
    send(res, 400, 'Bad request');
    return;
  }
  const filePath = normalize(join(root, pathname));

  if (!isInsideRoot(filePath)) {
    send(res, 403, 'Forbidden');
    return;
  }

  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    send(res, 404, 'Not found');
    return;
  }

  const type = mime[extname(filePath).toLowerCase()] || 'application/octet-stream';
  const cacheControl = type.startsWith('text/html') ? 'no-store' : 'public, max-age=3600';
  res.writeHead(200, { ...securityHeaders, 'content-type': type, 'cache-control': cacheControl });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
});

function listen(currentPort) {
  server.once('error', (error) => {
    if (error.code === 'EADDRINUSE' && currentPort < maxPort) {
      const nextPort = currentPort + 1;
      console.log(`Port ${currentPort} is busy, trying ${nextPort}...`);
      listen(nextPort);
      return;
    }

    console.error(error.message);
    process.exit(1);
  });

  server.listen(currentPort, host, () => {
    console.log(`Evince UI running at http://${host}:${currentPort}/Evince.html`);
  });
}

listen(port);
