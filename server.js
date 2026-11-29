'use strict';

const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');

const { encodeUrl, decodeUrl } = require('./lib/codec');
const { SessionCookieJar } = require('./lib/cookieJar');
const { rewriteHtml, rewriteCss } = require('./lib/rewriter');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const cookieJar = new SessionCookieJar();
const lastOriginBySession = new Map();
const lastUrlBySession = new Map();

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  '/__proxy_client.js': { file: '__proxy_client.js', type: 'application/javascript; charset=utf-8' }
};

const HOP_BY_HOP_AND_RESTRICTIVE = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'set-cookie',
  'x-frame-options',
  'content-security-policy',
  'content-security-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'strict-transport-security',
  'x-content-type-options',
  'referrer-policy',
  'report-to',
  'reporting-endpoints',
  'nel',
  'alt-svc',
  'permissions-policy',
  'origin-trial'
]);

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.message);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.message ? err.message : err);
});

function getLanUrls() {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    }
  }
  return urls;
}

function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      map[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
    }
  }
  return map;
}

function getOrCreateSessionId(req, res) {
  const cookies = parseCookies(req.headers.cookie);
  let sid = cookies.proxy_sid;
  if (!sid || !/^[a-f0-9]{32}$/.test(sid)) {
    sid = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', `proxy_sid=${sid}; Path=/; HttpOnly; SameSite=Lax`);
  }
  return sid;
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function renderErrorPage(title, detail, targetUrl) {
  const safeTitle = String(title).replace(/</g, '&lt;');
  const safeDetail = String(detail).replace(/</g, '&lt;');
  const safeUrl = String(targetUrl || '').replace(/</g, '&lt;');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${safeTitle}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #e6edf3; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; box-sizing: border-box; }
  .card { max-width: 520px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px; }
  h2 { margin: 0 0 8px; font-size: 18px; color: #f85149; }
  p { margin: 8px 0; color: #8b949e; font-size: 14px; line-height: 1.5; word-break: break-word; }
  code { background: #0d1117; padding: 2px 6px; border-radius: 4px; color: #c9d1d9; }
  button { margin-top: 14px; background: #238636; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; cursor: pointer; font-size: 14px; }
  button:hover { background: #2ea043; }
</style>
</head>
<body>
  <div class="card">
    <h2>${safeTitle}</h2>
    <p>${safeDetail}</p>
    ${safeUrl ? `<p>URL: <code>${safeUrl}</code></p>` : ''}
    <button onclick="location.reload()">Try Again</button>
  </div>
</body>
</html>`;
}

async function handleProxy(req, res, targetUrl, sid) {
  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderErrorPage('Invalid URL', 'The requested address is not a valid HTTP/HTTPS URL.', targetUrl));
    return;
  }

  // Prevent accidental infinite loops back to this proxy server
  if (
    (parsedTarget.hostname === 'localhost' || parsedTarget.hostname === '127.0.0.1') &&
    String(parsedTarget.port || (parsedTarget.protocol === 'https:' ? '443' : '80')) === String(PORT)
  ) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderErrorPage('Loop Blocked', 'Cannot proxy requests back to the proxy server itself.', targetUrl));
    return;
  }

  const headers = {
    'user-agent':
      req.headers['user-agent'] ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    accept: req.headers.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': req.headers['accept-language'] || 'en-US,en;q=0.9'
  };

  if (req.headers['content-type']) {
    headers['content-type'] = req.headers['content-type'];
  }
  if (req.headers.range) {
    headers.range = req.headers.range;
  }

  // Reconstruct Referer to the real target origin if present
  if (req.headers.referer) {
    const refMatch = req.headers.referer.match(/\/x\/([A-Za-z0-9_-]+)/);
    if (refMatch) {
      const realRef = decodeUrl(refMatch[1]);
      if (realRef) headers.referer = realRef;
    } else if (lastOriginBySession.get(sid) === parsedTarget.origin && lastUrlBySession.has(sid)) {
      headers.referer = lastUrlBySession.get(sid);
    }
  }

  // Spoof Origin header to match target origin so API POSTs/CORS checks pass upstream
  if (req.headers.origin) {
    headers.origin = parsedTarget.origin;
  }

  // Forward Next.js / SPA custom headers if present
  for (const h of ['rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-url', 'x-requested-with']) {
    if (req.headers[h]) {
      headers[h] = req.headers[h];
    }
  }

  // Attach stored cookies for this session + domain
  const cookieHeader = cookieJar.getCookieHeader(sid, targetUrl);
  if (cookieHeader) {
    headers.cookie = cookieHeader;
  }

  const method = req.method || 'GET';
  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await readRequestBody(req);
  }

  let upstream;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
      upstream = await fetch(targetUrl, {
        method,
        headers,
        body: body && body.length > 0 ? body : undefined,
        redirect: 'manual',
        signal: controller.signal
      });
      clearTimeout(timeout);
      lastErr = null;
      break;
    } catch (err) {
      clearTimeout(timeout);
      lastErr = err;
      if (attempt === 0 && method === 'GET' && err.name !== 'AbortError') {
        continue;
      }
      break;
    }
  }

  if (lastErr || !upstream) {
    const causeMsg = lastErr && lastErr.cause ? ` (${lastErr.cause.code || lastErr.cause.message || lastErr.cause})` : '';
    console.error(`[proxy error] ${targetUrl}:`, lastErr ? lastErr.message + causeMsg : 'unknown');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(
      renderErrorPage(
        'Could not load page',
        lastErr && lastErr.name === 'AbortError'
          ? 'The website took too long to respond.'
          : (lastErr ? lastErr.message + causeMsg : 'Network error'),
        targetUrl
      )
    );
    return;
  }

  // Store any Set-Cookie headers in our server-side per-session jar
  if (typeof upstream.headers.getSetCookie === 'function') {
    const setCookies = upstream.headers.getSetCookie();
    cookieJar.storeFromResponse(sid, targetUrl, setCookies);
  }

  // Handle redirects by rewriting Location through /x/...
  if (upstream.status >= 300 && upstream.status < 400 && upstream.headers.get('location')) {
    const rawLoc = upstream.headers.get('location');
    try {
      const resolvedLoc = new URL(rawLoc, targetUrl).href;
      res.writeHead(upstream.status, {
        Location: '/x/' + encodeUrl(resolvedLoc),
        'Cache-Control': 'no-store'
      });
      res.end();
      return;
    } catch {
      // fall through if location is malformed
    }
  }

  const outHeaders = {};
  for (const [k, v] of upstream.headers.entries()) {
    if (!HOP_BY_HOP_AND_RESTRICTIVE.has(k.toLowerCase())) {
      outHeaders[k] = v;
    }
  }

  const contentType = (upstream.headers.get('content-type') || '').toLowerCase();

  try {
    if (contentType.includes('text/html') || contentType.includes('application/xhtml+xml')) {
      lastOriginBySession.set(sid, parsedTarget.origin);
      lastUrlBySession.set(sid, targetUrl);
      const html = await upstream.text();
      const rewritten = rewriteHtml(html, targetUrl);
      outHeaders['content-type'] = 'text/html; charset=utf-8';
      outHeaders['cache-control'] = 'no-store';
      res.writeHead(upstream.status, outHeaders);
      res.end(rewritten);
    } else if (contentType.includes('text/css')) {
      const css = await upstream.text();
      const rewritten = rewriteCss(css, targetUrl);
      outHeaders['content-type'] = 'text/css; charset=utf-8';
      res.writeHead(upstream.status, outHeaders);
      res.end(rewritten);
    } else {
      res.writeHead(upstream.status, outHeaders);
      if (upstream.body) {
        Readable.fromWeb(upstream.body).pipe(res);
      } else {
        res.end();
      }
    }
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderErrorPage('Stream Error', err.message, targetUrl));
    } else {
      res.end();
    }
  }
}

const server = http.createServer(async (req, res) => {
  const sid = getOrCreateSessionId(req, res);
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  // API endpoints
  if (pathname === '/api/info' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ port: PORT, lanUrls: getLanUrls() }));
    return;
  }

  if (pathname === '/api/clear-session' && req.method === 'POST') {
    cookieJar.clearSession(sid);
    lastOriginBySession.delete(sid);
    lastUrlBySession.delete(sid);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // If an iframe reloads '/' directly (because our client script masked location.pathname to '/'),
  // proxy the session's last active URL instead of nesting the proxy shell.
  if (pathname === '/' && req.headers['sec-fetch-dest'] === 'iframe' && lastUrlBySession.has(sid)) {
    await handleProxy(req, res, lastUrlBySession.get(sid), sid);
    return;
  }

  // Static shell files
  if (STATIC_FILES[pathname] && req.method === 'GET') {
    const info = STATIC_FILES[pathname];
    const filePath = path.join(PUBLIC_DIR, info.file);
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': info.type, 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }

  // Encoded proxy route: /x/<encoded>
  if (pathname.startsWith('/x/')) {
    const encoded = pathname.slice(3).split('/')[0];
    const targetUrl = decodeUrl(encoded);
    if (!targetUrl) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderErrorPage('Invalid Proxy Request', 'The encoded target URL could not be decoded.', ''));
      return;
    }
    // If the browser appended query params directly (e.g. from a plain GET form), merge them
    let finalUrl = targetUrl;
    if (reqUrl.search) {
      try {
        const merged = new URL(targetUrl);
        for (const [k, v] of reqUrl.searchParams.entries()) {
          merged.searchParams.set(k, v);
        }
        finalUrl = merged.href;
      } catch {
        // keep targetUrl
      }
    }
    await handleProxy(req, res, finalUrl, sid);
    return;
  }

  // Fallback 1: resolve root-relative requests against Referer's decoded origin
  if (req.headers.referer) {
    const refMatch = req.headers.referer.match(/\/x\/([A-Za-z0-9_-]+)/);
    if (refMatch) {
      const refRealUrl = decodeUrl(refMatch[1]);
      if (refRealUrl) {
        try {
          const fallbackTarget = new URL(req.url, refRealUrl).href;
          await handleProxy(req, res, fallbackTarget, sid);
          return;
        } catch {
          // ignore
        }
      }
    }
  }

  // Fallback 2: resolve root-relative requests (e.g. /_next/static/..., /api/...)
  // against the session's last active proxied origin when Referer is missing/stripped
  if (lastOriginBySession.has(sid)) {
    try {
      const fallbackTarget = new URL(req.url, lastOriginBySession.get(sid)).href;
      await handleProxy(req, res, fallbackTarget, sid);
      return;
    } catch {
      // ignore
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  console.log('\n=== Web Proxy Server Running ===');
  console.log(`Local:   http://localhost:${PORT}`);
  const lanUrls = getLanUrls();
  if (lanUrls.length > 0) {
    for (const u of lanUrls) {
      console.log(`Network: ${u}  <-- open this on your other PC`);
    }
  }
  console.log('Press Ctrl+C to stop.\n');
});
