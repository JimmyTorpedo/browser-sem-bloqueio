'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const CDP_PORT = parseInt(process.env.CDP_PORT || '9223', 10);
const PUBLIC_DIR = path.join(__dirname, 'public-browser');

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' }
};

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Could not find Chrome or Edge binary.');
}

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

// Lightweight CDP Client supporting flattened sessionIds
class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl, { maxPayload: 50 * 1024 * 1024 });
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
      this.ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg.id) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
            else entry.resolve(msg.result);
          }
        } else if (msg.method) {
          const handlers = this.listeners.get(msg.method);
          if (handlers) {
            for (const fn of handlers) fn(msg.params, msg.sessionId);
          }
        }
      });
    });
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error('CDP socket not open'));
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
  }
}

let chromeProc = null;
let cdp = null;
let userDataDir = null;

// Tab registry: targetId -> { targetId, sessionId, title, url }
const tabs = new Map();
let activeTargetId = null;
let viewport = { width: 1280, height: 720 };
let streamQuality = 45;
let blockPopups = true;
let lastFrameBuf = null;
const clients = new Set();

const REAL_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function broadcastJson(obj) {
  const str = JSON.stringify(obj);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(str);
    }
  }
}

function broadcastFrame(jpegBuf) {
  lastFrameBuf = jpegBuf;
  for (const ws of clients) {
    // Strict backpressure: never let more than ~64KB queue up in the socket buffer
    // so latency stays near-zero instead of piling up old frames.
    if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 65536) {
      ws.send(jpegBuf, { binary: true });
    }
  }
}

function broadcastTabs() {
  const list = [];
  for (const t of tabs.values()) {
    list.push({
      id: t.targetId,
      title: t.title || 'New Tab',
      url: t.url || ''
    });
  }
  broadcastJson({
    type: 'tabs',
    activeId: activeTargetId,
    tabs: list
  });
}

async function waitForCdpEndpoint(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (r.ok) {
        const info = await r.json();
        if (info.webSocketDebuggerUrl) return info.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Timed out waiting for Chrome CDP endpoint');
}

async function attachAndConfigureTab(targetId, initialInfo = {}) {
  if (tabs.has(targetId)) return tabs.get(targetId);

  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: true
  });

  const tab = {
    targetId,
    sessionId,
    title: initialInfo.title || 'New Tab',
    url: initialInfo.url || ''
  };
  tabs.set(targetId, tab);

  await cdp.send('Page.enable', {}, sessionId).catch(() => {});
  await cdp.send('Network.enable', {}, sessionId).catch(() => {});
  await cdp.send('Network.setUserAgentOverride', {
    userAgent: REAL_USER_AGENT,
    acceptLanguage: 'en-US,en;q=0.9,pt-PT;q=0.8',
    platform: 'Win32'
  }, sessionId).catch(() => {});
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      if (!window.chrome) window.chrome = { runtime: {} };
    `
  }, sessionId).catch(() => {});
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: false
  }, sessionId).catch(() => {});

  return tab;
}

async function restartScreencast(tab) {
  if (!tab) return;
  await cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => {});
  await cdp.send('Page.startScreencast', {
    format: 'jpeg',
    quality: streamQuality,
    maxWidth: Math.min(viewport.width, 1280),
    maxHeight: Math.min(viewport.height, 720),
    everyNthFrame: 1
  }, tab.sessionId).catch(() => {});
}

async function setActiveTab(targetId) {
  if (!tabs.has(targetId)) return;

  // Stop screencast on previous tab
  if (activeTargetId && activeTargetId !== targetId && tabs.has(activeTargetId)) {
    const prev = tabs.get(activeTargetId);
    await cdp.send('Page.stopScreencast', {}, prev.sessionId).catch(() => {});
  }

  activeTargetId = targetId;
  const tab = tabs.get(targetId);

  await cdp.send('Target.activateTarget', { targetId }).catch(() => {});
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    mobile: false
  }, tab.sessionId).catch(() => {});

  await restartScreencast(tab);
  broadcastTabs();
}

async function createNewTab(url = 'https://www.google.com') {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  await attachAndConfigureTab(targetId, { url, title: 'Loading...' });
  await setActiveTab(targetId);
  return targetId;
}

async function closeTab(targetId) {
  if (!tabs.has(targetId)) return;
  const tab = tabs.get(targetId);
  await cdp.send('Page.stopScreencast', {}, tab.sessionId).catch(() => {});
  tabs.delete(targetId);
  await cdp.send('Target.closeTarget', { targetId }).catch(() => {});

  if (tabs.size === 0) {
    await createNewTab('https://www.google.com');
    return;
  }

  if (activeTargetId === targetId) {
    const firstId = tabs.keys().next().value;
    await setActiveTab(firstId);
  } else {
    broadcastTabs();
  }
}

async function startChrome() {
  const chromeBin = findChromeBinary();
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-browser-'));

  chromeProc = spawn(
    chromeBin,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${userDataDir}`,
      `--user-agent=${REAL_USER_AGENT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1280,720',
      'https://www.google.com'
    ],
    { stdio: 'ignore' }
  );

  chromeProc.on('exit', (code) => {
    console.error(`[chrome] exited with code ${code}`);
  });

  const wsUrl = await waitForCdpEndpoint();
  cdp = new CDPClient(wsUrl);
  await cdp.connect();

  await cdp.send('Target.setDiscoverTargets', { discover: true });

  // Handle screencast frames
  cdp.on('Page.screencastFrame', (params, sessionId) => {
    cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
    const active = activeTargetId ? tabs.get(activeTargetId) : null;
    if (active && active.sessionId === sessionId && params.data) {
      broadcastFrame(Buffer.from(params.data, 'base64'));
    }
  });

  // Track new popup tabs opened by websites (target="_blank", window.open)
  cdp.on('Target.targetCreated', async (params) => {
    const info = params.targetInfo;
    if (!info || info.type !== 'page') return;
    if (!tabs.has(info.targetId)) {
      if (blockPopups && tabs.size >= 1 && info.openerId) {
        // Close unwanted ad popups automatically when popup blocker is enabled
        await cdp.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
        return;
      }
      try {
        await attachAndConfigureTab(info.targetId, info);
        await setActiveTab(info.targetId);
      } catch {
        // ignore transient targets
      }
    }
  });

  cdp.on('Target.targetInfoChanged', (params) => {
    const info = params.targetInfo;
    if (!info || !tabs.has(info.targetId)) return;
    const tab = tabs.get(info.targetId);
    tab.title = info.title || tab.title;
    tab.url = info.url || tab.url;
    broadcastTabs();
  });

  cdp.on('Target.targetDestroyed', async (params) => {
    if (!tabs.has(params.targetId)) return;
    tabs.delete(params.targetId);
    if (tabs.size === 0) {
      await createNewTab('https://www.google.com').catch(() => {});
    } else if (activeTargetId === params.targetId) {
      const nextId = tabs.keys().next().value;
      await setActiveTab(nextId).catch(() => {});
    } else {
      broadcastTabs();
    }
  });

  // Attach to initial page target
  const { targetInfos } = await cdp.send('Target.getTargets');
  const pageTarget = targetInfos.find((t) => t.type === 'page');
  if (pageTarget) {
    await attachAndConfigureTab(pageTarget.targetId, pageTarget);
    await setActiveTab(pageTarget.targetId);
  } else {
    await createNewTab('https://www.google.com');
  }
}

async function handleClientMessage(msg) {
  const active = activeTargetId ? tabs.get(activeTargetId) : null;

  switch (msg.type) {
    case 'navigate': {
      if (!active || !msg.url) return;
      await cdp.send('Page.navigate', { url: msg.url }, active.sessionId).catch(() => {});
      break;
    }
    case 'back': {
      if (!active) return;
      const hist = await cdp.send('Page.getNavigationHistory', {}, active.sessionId).catch(() => null);
      if (hist && hist.currentIndex > 0) {
        const entry = hist.entries[hist.currentIndex - 1];
        await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, active.sessionId).catch(() => {});
      }
      break;
    }
    case 'forward': {
      if (!active) return;
      const hist = await cdp.send('Page.getNavigationHistory', {}, active.sessionId).catch(() => null);
      if (hist && hist.currentIndex < hist.entries.length - 1) {
        const entry = hist.entries[hist.currentIndex + 1];
        await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, active.sessionId).catch(() => {});
      }
      break;
    }
    case 'reload': {
      if (!active) return;
      await cdp.send('Page.reload', {}, active.sessionId).catch(() => {});
      break;
    }
    case 'new-tab': {
      await createNewTab(msg.url || 'https://www.google.com').catch(() => {});
      break;
    }
    case 'switch-tab': {
      if (msg.id) await setActiveTab(msg.id).catch(() => {});
      break;
    }
    case 'close-tab': {
      if (msg.id) await closeTab(msg.id).catch(() => {});
      break;
    }
    case 'clear-session': {
      const ids = Array.from(tabs.keys());
      if (active) {
        await cdp.send('Network.clearBrowserCookies', {}, active.sessionId).catch(() => {});
        await cdp.send('Network.clearBrowserCache', {}, active.sessionId).catch(() => {});
      }
      const newId = await createNewTab('https://www.google.com').catch(() => null);
      for (const id of ids) {
        if (id !== newId) {
          tabs.delete(id);
          await cdp.send('Target.closeTarget', { targetId: id }).catch(() => {});
        }
      }
      broadcastTabs();
      break;
    }
    case 'set-quality': {
      streamQuality = msg.quality === 'hd' ? 75 : 40;
      if (active) await restartScreencast(active);
      break;
    }
    case 'set-block-popups': {
      blockPopups = Boolean(msg.enabled);
      break;
    }
    case 'resize': {
      const w = Math.max(400, Math.min(1280, Math.round(Number(msg.width) || 1280)));
      const h = Math.max(300, Math.min(800, Math.round(Number(msg.height) || 720)));
      if (w === viewport.width && h === viewport.height) return;
      viewport = { width: w, height: h };
      if (active) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: w,
          height: h,
          deviceScaleFactor: 1,
          mobile: false
        }, active.sessionId).catch(() => {});
        await restartScreencast(active);
      }
      break;
    }
    case 'mouse': {
      if (!active) return;
      const params = {
        type: msg.action,
        x: Math.round(msg.x || 0),
        y: Math.round(msg.y || 0),
        modifiers: msg.modifiers || 0
      };
      if (msg.action === 'mousePressed' || msg.action === 'mouseReleased') {
        params.button = msg.button || 'left';
        params.clickCount = msg.clickCount || 1;
      } else if (msg.action === 'mouseWheel') {
        params.deltaX = msg.deltaX || 0;
        params.deltaY = msg.deltaY || 0;
      }
      await cdp.send('Input.dispatchMouseEvent', params, active.sessionId).catch(() => {});
      break;
    }
    case 'key': {
      if (!active) return;
      if (msg.action === 'insertText' && typeof msg.text === 'string') {
        await cdp.send('Input.insertText', { text: msg.text }, active.sessionId).catch(() => {});
      } else {
        const params = {
          type: msg.action,
          key: msg.key || '',
          code: msg.code || '',
          windowsVirtualKeyCode: msg.keyCode || 0,
          nativeVirtualKeyCode: msg.keyCode || 0,
          modifiers: msg.modifiers || 0
        };
        if (msg.text) params.text = msg.text;
        await cdp.send('Input.dispatchKeyEvent', params, active.sessionId).catch(() => {});
      }
      break;
    }
  }
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ port: PORT, lanUrls: getLanUrls() }));
    return;
  }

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

  res.writeHead(404);
  res.end('Not found');
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  clients.add(ws);

  // Send current tabs + last frame immediately
  const list = Array.from(tabs.values()).map((t) => ({
    id: t.targetId,
    title: t.title || 'New Tab',
    url: t.url || ''
  }));
  ws.send(JSON.stringify({ type: 'tabs', activeId: activeTargetId, tabs: list }));
  if (lastFrameBuf) {
    ws.send(lastFrameBuf, { binary: true });
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      handleClientMessage(msg);
    } catch {
      // ignore invalid messages
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
  });
});

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err.message));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

function cleanup() {
  if (chromeProc) {
    try { chromeProc.kill(); } catch {}
  }
  if (userDataDir) {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(0);
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

startChrome()
  .then(() => {
    server.listen(PORT, HOST, () => {
      console.log('\n=== Remote Cloud Browser Running ===');
      console.log(`Local:   http://localhost:${PORT}`);
      for (const u of getLanUrls()) {
        console.log(`Network: ${u}`);
      }
      console.log('Press Ctrl+C to stop.\n');
    });
  })
  .catch((err) => {
    console.error('Failed to start Chrome:', err);
    process.exit(1);
  });
