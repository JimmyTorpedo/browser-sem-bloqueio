'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const OUT = path.join(ROOT, 'dist-pages');
const CLOUD_URL = (process.env.CLOUD_URL || process.argv[2] || '').trim().replace(/\/$/, '');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else if (!entry.name.endsWith('.map')) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 1. Copy frontend UI + sw.js
copyDir(path.join(ROOT, 'public-uv'), OUT);

// 2. Copy Ultraviolet, BareMux, and Bare-as-Module3 assets
copyDir(path.join(ROOT, 'node_modules', '@titaniumnetwork-dev', 'ultraviolet', 'dist'), path.join(OUT, 'uv'));
copyDir(path.join(ROOT, 'node_modules', '@mercuryworkshop', 'bare-mux', 'dist'), path.join(OUT, 'baremux'));
copyDir(path.join(ROOT, 'node_modules', '@mercuryworkshop', 'bare-as-module3', 'dist'), path.join(OUT, 'baremod'));

// 3. Ensure our custom uv.config.js overrides the stock one in /uv/
fs.copyFileSync(path.join(ROOT, 'public-uv', 'uv.config.js'), path.join(OUT, 'uv', 'uv.config.js'));
fs.rmSync(path.join(OUT, 'uv.config.js'), { force: true });

// 4. Write backends.json with the configured Cloud fallback URL
fs.writeFileSync(
  path.join(OUT, 'backends.json'),
  JSON.stringify({ cloudUrl: CLOUD_URL }, null, 2) + '\n'
);

// 5. Write Cloudflare Pages _headers file so Service Worker works on root scope '/'
fs.writeFileSync(
  path.join(OUT, '_headers'),
  `/sw.js\n  Service-Worker-Allowed: /\n  Cache-Control: no-store\n\n/backends.json\n  Cache-Control: no-store\n`
);

console.log(`Built Cloudflare Pages bundle in: ${OUT}`);
console.log(`Configured cloudUrl: ${CLOUD_URL || '(empty - edit dist-pages/backends.json before uploading)'}`);
