# Private Web Proxy

A zero-dependency Node.js web proxy with a built-in tabbed browser UI.

## How it works
- Your browser's address bar always stays on the proxy's URL (e.g., `http://192.168.1.50:3000/`).
- Websites load inside an internal tabbed viewport using obfuscated `/x/...` paths, so the real URLs and search queries do not appear in your device's browser history.
- Cookies are isolated in an in-memory per-session cookie jar on the proxy server and can be wiped anytime with **Clear Session**.

## Quick Start

1. Open a terminal in this folder and run:
   ```bash
   node server.js
   ```
   (Optional: set a custom port with `PORT=8080 node server.js` or in PowerShell `$env:PORT=8080; node server.js`.)

2. The terminal will print your local and network addresses, for example:
   - Local: `http://localhost:3000`
   - Network: `http://192.168.1.x:3000`

3. On your **other PC** (connected to the same Wi-Fi/router), open a browser and go to the **Network** URL shown.

## If the other PC cannot connect (Windows Firewall)
Windows Firewall may block incoming connections on port 3000 by default. To allow it on your private/home network, run PowerShell **as Administrator** on the host PC:
```powershell
New-NetFirewallRule -DisplayName "Private Web Proxy 3000" -Direction Inbound -Protocol TCP -LocalPort 3000 -Action Allow -Profile Private
```

## Notes & Limitations
- **Google Search**: Google sometimes triggers a CAPTCHA or bot check on proxied requests. If that happens, switch the search engine dropdown in the top bar to **DuckDuckGo** or **Bing**.
- **Complex web apps**: Most news sites, wikis, forums, and standard web pages work well, though some sites with strict WebSocket/ServiceWorker/anti-iframe protections may have limited functionality.
