'use strict';

// Per-session in-memory cookie jar so proxied domains keep their own cookies
// without polluting or colliding inside the user's browser cookie store.
class SessionCookieJar {
  constructor() {
    // Map<sessionId, Map<cookieKey, CookieRecord>>
    this.sessions = new Map();
  }

  _getStore(sessionId) {
    let store = this.sessions.get(sessionId);
    if (!store) {
      store = new Map();
      this.sessions.set(sessionId, store);
    }
    return store;
  }

  clearSession(sessionId) {
    this.sessions.delete(sessionId);
  }

  storeFromResponse(sessionId, targetUrl, setCookieHeaders) {
    if (!setCookieHeaders || setCookieHeaders.length === 0) return;
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      return;
    }

    const store = this._getStore(sessionId);
    const defaultHost = parsedUrl.hostname.toLowerCase();
    const defaultPath = parsedUrl.pathname.substring(0, parsedUrl.pathname.lastIndexOf('/') + 1) || '/';

    for (const raw of setCookieHeaders) {
      const parts = raw.split(';').map((p) => p.trim()).filter(Boolean);
      if (parts.length === 0) continue;

      const eqIdx = parts[0].indexOf('=');
      if (eqIdx <= 0) continue;

      const name = parts[0].slice(0, eqIdx).trim();
      const value = parts[0].slice(eqIdx + 1).trim();

      let domain = defaultHost;
      let hostOnly = true;
      let path = defaultPath;
      let expires = null;
      let secure = false;

      for (let i = 1; i < parts.length; i++) {
        const [kRaw, ...vParts] = parts[i].split('=');
        const k = kRaw.trim().toLowerCase();
        const v = vParts.join('=').trim();

        if (k === 'domain' && v) {
          domain = v.replace(/^\./, '').toLowerCase();
          hostOnly = false;
        } else if (k === 'path' && v) {
          path = v.startsWith('/') ? v : '/';
        } else if (k === 'max-age') {
          const secs = parseInt(v, 10);
          if (!Number.isNaN(secs)) {
            expires = Date.now() + secs * 1000;
          }
        } else if (k === 'expires' && expires === null) {
          const ts = Date.parse(v);
          if (!Number.isNaN(ts)) {
            expires = ts;
          }
        } else if (k === 'secure') {
          secure = true;
        }
      }

      const key = `${domain}|${path}|${name}`;
      if (expires !== null && expires <= Date.now()) {
        store.delete(key);
      } else {
        store.set(key, { name, value, domain, hostOnly, path, expires, secure });
      }
    }
  }

  getCookieHeader(sessionId, targetUrl) {
    const store = this.sessions.get(sessionId);
    if (!store || store.size === 0) return '';

    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch {
      return '';
    }

    const host = parsedUrl.hostname.toLowerCase();
    const pathname = parsedUrl.pathname || '/';
    const isHttps = parsedUrl.protocol === 'https:';
    const now = Date.now();
    const matched = [];

    for (const [key, cookie] of store.entries()) {
      if (cookie.expires !== null && cookie.expires <= now) {
        store.delete(key);
        continue;
      }
      if (cookie.secure && !isHttps) continue;

      const domainMatch = cookie.hostOnly
        ? host === cookie.domain
        : host === cookie.domain || host.endsWith('.' + cookie.domain);
      if (!domainMatch) continue;

      const pathMatch =
        pathname === cookie.path ||
        pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : cookie.path + '/');
      if (!pathMatch) continue;

      matched.push(`${cookie.name}=${cookie.value}`);
    }

    return matched.join('; ');
  }
}

module.exports = { SessionCookieJar };
