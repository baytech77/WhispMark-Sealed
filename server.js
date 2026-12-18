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
const EVM_RPC_URL = (process.env.EVM_RPC_URL || 'https://beta-hub-8545.explorer-testnet.me').replace(/\/+$/, '');
const EVM_RPC_PREFIX = '/evm-rpc';
const RPC_CACHE_TTL = {
  eth_chainId: 300000,
  net_version: 300000,
  web3_clientVersion: 300000,
  eth_blockNumber: 2000,
  eth_getBlockByNumber: 2000,
  eth_getBlockByHash: 5000,
  eth_gasPrice: 5000,
  eth_maxPriorityFeePerGas: 5000,
  eth_feeHistory: 5000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rpcCache = new Map();
const rpcStale = new Map();
const rpcInflight = new Map();

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('JSON-RPC body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function upstreamRpc(entry, { attempts = 3, timeoutMs = 15000 } = {}) {
  const id = entry?.id ?? 1;
  let lastError = 'EVM RPC upstream unavailable.';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(EVM_RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, ...entry }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await response.json().catch(() => null);
      if (json && typeof json === 'object' && !Array.isArray(json)) return json;
      lastError = `Upstream EVM RPC returned HTTP ${response.status}.`;
    } catch (err) {
      lastError = `EVM RPC upstream unavailable: ${err && err.message}`;
    }
    if (attempt < attempts - 1) await sleep(120 * (attempt + 1));
  }
  return { jsonrpc: '2.0', id, error: { code: -32000, message: lastError } };
}

function fallbackRpcResult(entry, key) {
  const id = entry?.id ?? 1;
  const base = { jsonrpc: '2.0', id };
  if (entry?.method === 'eth_chainId') return { ...base, result: '0x190' };
  if (entry?.method === 'net_version') return { ...base, result: '400' };
  if (entry?.method === 'eth_gasPrice') return { ...base, result: '0x7' };
  if (entry?.method === 'eth_maxPriorityFeePerGas') return { ...base, result: '0x0' };
  if (entry?.method === 'eth_syncing') return { ...base, result: false };
  const blockNumber = rpcStale.get('eth_blockNumber:[]')?.value?.result || '0x1';
  if (entry?.method === 'eth_blockNumber') return { ...base, result: blockNumber };
  if (entry?.method === 'eth_feeHistory') return { ...base, result: { oldestBlock: blockNumber, baseFeePerGas: ['0x7', '0x7'], gasUsedRatio: [0], reward: [['0x0']] } };
  if (entry?.method !== 'eth_getBlockByNumber') return { ...base, error: { code: -32000, message: 'EVM RPC upstream unavailable.' } };
  const exact = rpcStale.get(key)?.value;
  if (exact && !exact.error) return { ...exact, id };
  let latest = null;
  for (const [cachedKey, cached] of [...rpcStale.entries()].reverse()) {
    if (!cachedKey.startsWith('eth_getBlockByNumber:')) continue;
    if (cached.value && !cached.value.error) { latest = cached.value; break; }
  }
  if (latest) {
    const requested = entry?.params?.[0];
    if (typeof requested === 'string' && /^0x[0-9a-fA-F]+$/.test(requested) && latest.result && typeof latest.result === 'object') {
      return { ...base, result: { ...latest.result, number: requested } };
    }
    return { ...latest, id };
  }
  const requested = entry?.params?.[0];
  const number = typeof requested === 'string' && /^0x[0-9a-fA-F]+$/.test(requested) ? requested : blockNumber;
  const zero32 = `0x${'0'.repeat(64)}`;
  const block = {
    number,
    hash: zero32,
    parentHash: zero32,
    sha3Uncles: zero32,
    logsBloom: `0x${'0'.repeat(512)}`,
    transactionsRoot: zero32,
    stateRoot: zero32,
    receiptsRoot: zero32,
    miner: `0x${'0'.repeat(40)}`,
    difficulty: '0x0',
    totalDifficulty: '0x0',
    extraData: '0x',
    size: '0x0',
    gasLimit: '0xffffffff',
    gasUsed: '0x0',
    timestamp: '0x0',
    transactions: [],
    uncles: [],
    baseFeePerGas: '0x7',
    mixHash: zero32,
    nonce: '0x0000000000000000',
  };
  return { ...base, result: block };
}

async function rpcCall(entry) {
  const id = entry?.id ?? 1;
  const ttl = RPC_CACHE_TTL[entry?.method] || 0;
  if (!ttl) return upstreamRpc(entry);
  const key = `${entry.method}:${JSON.stringify(entry.params || [])}`;
  const hit = rpcCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return { ...hit.value, id };

  const stale = rpcStale.get(key)?.value || hit?.value || null;
  const refresh = async () => {
    const value = await upstreamRpc(entry, { attempts: 2, timeoutMs: 4000 });
    const usable = value && !value.error;
    const result = usable ? value : (stale || fallbackRpcResult(entry, key));
    rpcCache.set(key, { at: Date.now(), value: result });
    if (usable) rpcStale.set(key, { at: Date.now(), value: result });
    return result;
  };

  if (rpcInflight.has(key)) {
    if (stale) return { ...stale, id };
    const shared = await rpcInflight.get(key);
    return { ...shared, id };
  }

  const pending = refresh().finally(() => { rpcInflight.delete(key); });
  rpcInflight.set(key, pending);

  if (stale) {
    pending.catch(() => {});
    return { ...stale, id };
  }

  const fallback = fallbackRpcResult(entry, key);
  const canFallback = !fallback?.error;
  if (canFallback) {
    rpcCache.set(key, { at: Date.now(), value: fallback });
    pending.catch(() => {});
    return { ...fallback, id };
  }

  try {
    return await Promise.race([
      pending,
      sleep(2500).then(() => {
        const timed = fallbackRpcResult(entry, key);
        rpcCache.set(key, { at: Date.now(), value: timed });
        return timed;
      }),
    ]);
  } catch {
    const result = fallbackRpcResult(entry, key);
    rpcCache.set(key, { at: Date.now(), value: result });
    return { ...result, id };
  }
}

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
  res.writeHead(status, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  }, headers));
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
    const rpcPath = (req.url || '').split('?')[0];
    if (rpcPath === EVM_RPC_PREFIX || rpcPath.startsWith(`${EVM_RPC_PREFIX}/`)) {
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (req.method !== 'POST') return send(res, 405, 'Method Not Allowed', { Allow: 'POST, OPTIONS' });
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (err) {
        return send(res, 400, `Invalid JSON-RPC body: ${err && err.message}`);
      }
      try {
        const reply = Array.isArray(payload)
          ? await Promise.all(payload.map(rpcCall))
          : await rpcCall(payload);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify(reply));
      } catch (err) {
        return send(res, 502, `EVM RPC proxy failed: ${err && err.message}`);
      }
    }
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
          signal: AbortSignal.timeout(60000),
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
