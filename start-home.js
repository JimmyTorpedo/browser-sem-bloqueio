'use strict';

// One-command Home PC launcher for Hybrid Mode:
// Starts uv-server.js + cloudflared, then registers the tunnel URL with your 24/7 cloud server every 3 minutes.
// Usage (PowerShell):
//   $env:CLOUD_URL="https://your-app.onrender.com"; $env:HOME_TOKEN="your-secret"; node start-home.js

const { spawn } = require('child_process');
const path = require('path');

const CLOUD_URL = (process.env.CLOUD_URL || '').trim().replace(/\/$/, '');
const HOME_TOKEN = process.env.HOME_TOKEN || 'change-me-secret';
const PORT = process.env.PORT || '3000';

const uvProc = spawn(process.execPath, ['--max-http-header-size=131072', path.join(__dirname, 'uv-server.js')], {
  env: { ...process.env, PORT, HOME_TOKEN },
  stdio: 'inherit'
});

const cfBin = path.join(__dirname, 'cloudflared.exe');
const cfProc = spawn(cfBin, ['tunnel', '--url', `http://127.0.0.1:${PORT}`], {
  stdio: ['ignore', 'pipe', 'pipe']
});

let currentTunnelUrl = null;
let heartbeatTimer = null;

async function registerWithCloud(url) {
  if (!CLOUD_URL || !url) return;
  try {
    const r = await fetch(CLOUD_URL + '/api/register-home', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': HOME_TOKEN
      },
      body: JSON.stringify({ url })
    });
    if (r.ok) {
      console.log(`[hybrid] Registered Home PC (${url}) with ${CLOUD_URL}`);
    } else {
      console.error(`[hybrid] Registration failed: HTTP ${r.status}`);
    }
  } catch (err) {
    console.error(`[hybrid] Could not reach ${CLOUD_URL}:`, err.message);
  }
}

function onCfOutput(chunk) {
  const text = chunk.toString();
  const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
  if (match && match[0] !== currentTunnelUrl) {
    currentTunnelUrl = match[0];
    console.log(`\n[hybrid] Home PC tunnel online: ${currentTunnelUrl}`);
    if (CLOUD_URL) {
      registerWithCloud(currentTunnelUrl);
      clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => registerWithCloud(currentTunnelUrl), 3 * 60 * 1000);
    } else {
      console.log('[hybrid] Tip: set CLOUD_URL and HOME_TOKEN env vars to auto-link with your cloud fallback.');
    }
  }
}

cfProc.stdout.on('data', onCfOutput);
cfProc.stderr.on('data', onCfOutput);

function shutdown() {
  clearInterval(heartbeatTimer);
  try { uvProc.kill(); } catch {}
  try { cfProc.kill(); } catch {}
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
