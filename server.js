/**
 * Minimal zero-dependency static server for Whispmark Sealed on Railway.
 * Serves the repo root as-is: no bundler, no build step, no dependencies.
 * Respects Railway's $PORT and binds 0.0.0.0.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createReadStream } = require('node:fs');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const ME_LCD_URL = (process.env.ME_LCD_URL || 'http://118.175.0.249:1317').replace(/\/+$/, '');
const LCD_PREFIX = '/me-lcd/';
// Only relay read-only chain queries so the same-origin proxy cannot be used to
// submit signed transactions or reach arbitrary hosts. `metaearth/` covers the
// ME ID (DID) lookup endpoints used to resolve a sender's identity.
const LCD_ALLOWED = [/^cosmwasm\//, /^cosmos\//, /^metaearth\//];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.sol': 'text/plain; charset=utf-8',
  '.abi': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

// Files that must never be served even if present in the deployed tree.
const BLOCKED = [/^\.git(\/|$)/i, /^\.env(\.|$)/i, /^node_modules(\/|$)/i, /^contracts\/cosmwasm\/target(\/|$)/i];

const send = (res, status, body, headers) => {
  res.writeHead(status, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, headers));
  res.end(body);
};

async function resolveFile(urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
  rel = path.posix.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  if (rel === '/' || rel === '') rel = '/index.html';
  if (BLOCKED.some((re) => re.test(rel.replace(/^\//, '')))) return null;

  let abs = path.join(ROOT, rel);
  if (!abs.startsWith(ROOT + path.sep) && abs !== ROOT) return null;

  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch {
    // clean URL fallback: /app -> /app.html
    if (!path.extname(abs)) {
      try {
        const alt = abs + '.html';
        const altStat = await fsp.stat(alt);
        return { abs: alt, stat: altStat };
      } catch {
        return null;
      }
    }
    return null;
  }

  if (stat.isDirectory()) {
    const idx = path.join(abs, 'index.html');
    try {
      return { abs: idx, stat: await fsp.stat(idx) };
    } catch {
      return null;
    }
  }
  return { abs, stat };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    }
    if (req.url === '/healthz' || req.url === '/health') {
      return send(res, 200, 'ok');
    }

    if (req.url.startsWith(LCD_PREFIX)) {
      const rest = req.url.slice(LCD_PREFIX.length);
      const pathOnly = rest.split('?')[0];
      if (!LCD_ALLOWED.some((re) => re.test(pathOnly))) {
        return send(res, 403, 'Forbidden');
      }
      let upstream;
      try {
        upstream = await fetch(`${ME_LCD_URL}/${rest}`, {
          signal: AbortSignal.timeout(20000),
          headers: { accept: 'application/json' },
        });
      } catch (err) {
        return send(res, 502, `LCD upstream unavailable: ${err && err.message}`);
      }
      const body = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(body);
    }

    const hit = await resolveFile(req.url);
    if (!hit) return send(res, 404, 'Not Found');

    const ext = path.extname(hit.abs).toLowerCase();
    const etag = `W/"${hit.stat.size.toString(16)}-${hit.stat.mtimeMs.toString(16)}"`;
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': hit.stat.size,
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      // HTML and JS change on every push; images/fonts are safe to cache.
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css'
        ? 'public, max-age=0, must-revalidate'
        : 'public, max-age=86400',
    };

    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
      return res.end();
    }

    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    createReadStream(hit.abs).pipe(res);
  } catch (err) {
    console.error('request failed', req.url, err && err.message);
    if (!res.headersSent) send(res, 500, 'Internal Server Error');
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`whispmark sealed static server on http://${HOST}:${PORT}`);
});

const shutdown = (sig) => () => {
  console.log(`${sig} received, closing`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', shutdown('SIGTERM'));
process.on('SIGINT', shutdown('SIGINT'));
