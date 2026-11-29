'use strict';

const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createBareServer } = require('@tomphttp/bare-server-node');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const HOME_TOKEN = process.env.HOME_TOKEN || 'change-me-secret';

let registeredHome = { url: null, updatedAt: 0 };
const HOME_TTL_MS = 10 * 60 * 1000; // 10 minutes heartbeat TTL

const PUBLIC_DIR = path.join(__dirname, 'public-uv');
const UV_DIR = path.join(__dirname, 'node_modules', '@titaniumnetwork-dev', 'ultraviolet', 'dist');
const BAREMUX_DIR = path.join(__dirname, 'node_modules', '@mercuryworkshop', 'bare-mux', 'dist');
const BAREMOD_DIR = path.join(__dirname, 'node_modules', '@mercuryworkshop', 'bare-as-module3', 'dist');

const bare = createBareServer('/bare/', {
  blockLocal: true,
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 64 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 64 }),
  connectionLimiter: {
    maxConnectionsPerIP: 10000,
    windowDuration: 1,
    blockDuration: 0
  }
});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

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

const staticCache = new Map();

function serveFile(res, filePath, extraHeaders = {}, cacheable = false) {
  const send = (data) => {
    const ext = path.extname(filePath).toLowerCase();
    const headers = Object.assign(
      {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': cacheable ? 'public, max-age=3600' : 'no-store'
      },
      extraHeaders
    );
    res.writeHead(200, headers);
    res.end(data);
  };

  if (cacheable && staticCache.has(filePath)) {
    send(staticCache.get(filePath));
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    if (cacheable) staticCache.set(filePath, data);
    send(data);
  });
}

function safeJoin(baseDir, relPath) {
  const cleaned = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const full = path.join(baseDir, cleaned);
  if (!full.startsWith(baseDir)) return null;
  return full;
}

const server = http.createServer((req, res) => {
  if (bare.shouldRoute(req)) {
    bare.routeRequest(req, res);
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token'
  };

  if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }

  // Hybrid auto-registration: Home PC reports its current tunnel URL here
  if (pathname === '/api/register-home' && req.method === 'POST') {
    if (req.headers['x-admin-token'] !== HOME_TOKEN) {
      res.writeHead(403, Object.assign({ 'Content-Type': 'application/json' }, corsHeaders));
      res.end(JSON.stringify({ error: 'Forbidden' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const parsed = new URL(body.url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('Bad protocol');
        registeredHome = { url: parsed.origin, updatedAt: Date.now() };
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, corsHeaders));
        res.end(JSON.stringify({ ok: true, homeUrl: registeredHome.url }));
      } catch {
        res.writeHead(400, Object.assign({ 'Content-Type': 'application/json' }, corsHeaders));
        res.end(JSON.stringify({ error: 'Invalid URL' }));
      }
    });
    return;
  }

  // Hybrid discovery: frontend asks for the live Home PC backend URL
  if (pathname === '/api/backends' && req.method === 'GET') {
    const alive = registeredHome.url && Date.now() - registeredHome.updatedAt < HOME_TTL_MS;
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, corsHeaders));
    res.end(JSON.stringify({ homeUrl: alive ? registeredHome.url : null }));
    return;
  }

  if (pathname === '/api/suggest') {
    const q = (reqUrl.searchParams.get('q') || '').trim();
    if (!q) {
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, corsHeaders));
      res.end('[]');
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    fetch(`https://suggestqueries.google.com/complete/search?client=firefox&q=${encodeURIComponent(q)}`, {
      signal: ctrl.signal
    })
      .then((r) => r.json())
      .then((data) => {
        clearTimeout(timer);
        const list = Array.isArray(data) && Array.isArray(data[1]) ? data[1].slice(0, 8) : [];
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, corsHeaders));
        res.end(JSON.stringify(list));
      })
      .catch(() => {
        clearTimeout(timer);
        res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, corsHeaders));
        res.end('[]');
      });
    return;
  }

  // Custom uv.config.js overrides stock config
  if (pathname === '/uv/uv.config.js') {
    serveFile(res, path.join(PUBLIC_DIR, 'uv.config.js'));
    return;
  }

  // Service worker must allow root scope '/'
  if (pathname === '/sw.js') {
    serveFile(res, path.join(PUBLIC_DIR, 'sw.js'), { 'Service-Worker-Allowed': '/' });
    return;
  }

  if (pathname.startsWith('/uv/')) {
    const file = safeJoin(UV_DIR, pathname.slice(4));
    if (file) return serveFile(res, file, {}, true);
  }

  if (pathname.startsWith('/baremux/')) {
    const file = safeJoin(BAREMUX_DIR, pathname.slice(9));
    if (file) return serveFile(res, file, {}, true);
  }

  if (pathname.startsWith('/baremod/')) {
    const file = safeJoin(BAREMOD_DIR, pathname.slice(9));
    if (file) return serveFile(res, file, {}, true);
  }

  if (pathname === '/' || pathname === '/index.html') {
    serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
    return;
  }

  const publicFile = safeJoin(PUBLIC_DIR, pathname.slice(1));
  if (publicFile && fs.existsSync(publicFile) && fs.statSync(publicFile).isFile()) {
    serveFile(res, publicFile);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.on('upgrade', (req, socket, head) => {
  if (bare.shouldRoute(req)) {
    bare.routeUpgrade(req, socket, head);
  } else {
    socket.end();
  }
});

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err.message));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

server.listen(PORT, HOST, () => {
  console.log('\n=== Ultraviolet Zero-Latency Proxy Running ===');
  console.log(`Local:   http://localhost:${PORT}`);
  for (const u of getLanUrls()) {
    console.log(`Network: ${u}`);
  }
  console.log('Press Ctrl+C to stop.\n');
});
