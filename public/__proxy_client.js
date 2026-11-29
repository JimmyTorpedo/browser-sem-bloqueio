(function () {
  'use strict';

  if (window.__PROXY_CLIENT_READY__) return;
  window.__PROXY_CLIENT_READY__ = true;

  const XOR_KEY = 0x5a;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function encodeUrl(rawUrl) {
    const bytes = encoder.encode(String(rawUrl));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i] ^ XOR_KEY);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function decodeUrl(encoded) {
    try {
      let b64 = String(encoded).replace(/-/g, '+').replace(/_/g, '/');
      while (b64.length % 4) b64 += '=';
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i) ^ XOR_KEY;
      }
      return decoder.decode(bytes);
    } catch {
      return null;
    }
  }

  function getBase() {
    return window.__PROXY_BASE__ || window.__PROXY_URL__ || location.href;
  }

  function isProxyPath(url) {
    if (!url) return false;
    const s = String(url).trim();
    return s.startsWith('/x/') || s.startsWith(location.origin + '/x/');
  }

  function unwrapProxyUrl(url) {
    if (!url) return url;
    const s = String(url).trim();
    const match = s.match(/\/x\/([A-Za-z0-9_-]+)/);
    if (match) {
      return decodeUrl(match[1]) || url;
    }
    return url;
  }

  function toProxyPath(rawUrl, base) {
    if (!rawUrl) return rawUrl;
    const trimmed = String(rawUrl).trim();
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('data:') ||
      trimmed.startsWith('blob:') ||
      trimmed.startsWith('javascript:') ||
      trimmed.startsWith('mailto:') ||
      trimmed.startsWith('tel:') ||
      trimmed.startsWith('about:') ||
      isProxyPath(trimmed) ||
      trimmed.startsWith('/__proxy_')
    ) {
      return rawUrl;
    }
    try {
      const resolved = new URL(trimmed, base || getBase());
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        return rawUrl;
      }
      return '/x/' + encodeUrl(resolved.href);
    } catch {
      return rawUrl;
    }
  }

  function notifyParent(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(Object.assign({ type }, payload), '*');
      }
    } catch {
      // ignore cross-origin parent errors
    }
  }

  function syncState() {
    notifyParent('proxy:state', {
      url: window.__PROXY_URL__ || unwrapProxyUrl(location.pathname),
      title: document.title || ''
    });
  }

  // Save original history methods before patching
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;

  // CRITICAL FOR NEXT.JS / REACT / VUE / SPAs:
  // Immediately restore the real target pathname/search/hash inside the iframe via replaceState
  // so client-side routers see "/" (or "/movies/123") instead of "/x/<encoded>".
  // This does NOT reload the iframe and does NOT touch the parent browser's address bar or history.
  if (window.__PROXY_URL__ && typeof origReplaceState === 'function') {
    try {
      const parsed = new URL(window.__PROXY_URL__);
      const realRel = parsed.pathname + parsed.search + parsed.hash;
      origReplaceState.call(history, history.state, '', realRel);
    } catch {
      // ignore
    }
  }

  // Patch history.pushState / replaceState so SPA client-side routing works naturally
  function wrapHistory(origFn) {
    if (typeof origFn !== 'function') return origFn;
    return function (state, title, url) {
      if (url !== undefined && url !== null && url !== '') {
        try {
          const resolved = isProxyPath(url)
            ? new URL(unwrapProxyUrl(url))
            : new URL(String(url), getBase());
          window.__PROXY_URL__ = resolved.href;
          window.__PROXY_BASE__ = resolved.href;
          const rel = resolved.pathname + resolved.search + resolved.hash;
          syncState();
          return origFn.call(this, state, title, rel);
        } catch {
          // fallback
        }
      }
      try {
        return origFn.call(this, state, title, url);
      } catch {
        return undefined;
      }
    };
  }

  history.pushState = wrapHistory(origPushState);
  history.replaceState = wrapHistory(origReplaceState);

  // Patch fetch()
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string') {
          input = toProxyPath(input);
        } else if (input instanceof URL) {
          input = toProxyPath(input.href);
        } else if (input && typeof input === 'object' && typeof input.url === 'string') {
          const rewritten = toProxyPath(input.url);
          if (rewritten !== input.url) {
            input = new Request(rewritten, input);
          }
        }
      } catch {
        // fallback to original
      }
      return origFetch.call(this, input, init);
    };
  }

  // Patch XMLHttpRequest.open()
  const origXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    const args = Array.prototype.slice.call(arguments);
    if (typeof url === 'string' || url instanceof URL) {
      args[1] = toProxyPath(String(url));
    }
    return origXhrOpen.apply(this, args);
  };

  // Synchronously patch Element.prototype.setAttribute for URL attributes
  const URL_ATTRS = new Set(['src', 'href', 'action', 'poster', 'data-src', 'formaction']);
  const origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if (
      typeof name === 'string' &&
      URL_ATTRS.has(name.toLowerCase()) &&
      !this.hasAttribute('data-proxy-injected')
    ) {
      const tag = this.tagName;
      // Don't rewrite <a href> if SPA router inspects it; click handler intercepts navigation
      if (tag !== 'A' || name.toLowerCase() !== 'href') {
        value = toProxyPath(value);
      }
    }
    return origSetAttribute.call(this, name, value);
  };

  // Synchronously patch .src / .href property setters on media/script/link/iframe elements
  function patchPropSetter(proto, prop) {
    if (!proto) return;
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || !desc.set || !desc.configurable) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (val) {
        if (this.hasAttribute && this.hasAttribute('data-proxy-injected')) {
          return desc.set.call(this, val);
        }
        return desc.set.call(this, toProxyPath(val));
      }
    });
  }

  patchPropSetter(window.HTMLScriptElement && HTMLScriptElement.prototype, 'src');
  patchPropSetter(window.HTMLLinkElement && HTMLLinkElement.prototype, 'href');
  patchPropSetter(window.HTMLImageElement && HTMLImageElement.prototype, 'src');
  patchPropSetter(window.HTMLIFrameElement && HTMLIFrameElement.prototype, 'src');
  patchPropSetter(window.HTMLSourceElement && HTMLSourceElement.prototype, 'src');
  patchPropSetter(window.HTMLMediaElement && HTMLMediaElement.prototype, 'src');

  // Patch window.open() so popups / target=_blank open inside proxy tabs
  window.open = function (url) {
    if (url) {
      try {
        const realUrl = isProxyPath(url)
          ? unwrapProxyUrl(url)
          : new URL(String(url), getBase()).href;
        notifyParent('proxy:open-tab', { url: realUrl });
      } catch {
        // ignore
      }
    }
    return null;
  };

  // Intercept link clicks (in bubble phase so SPA routers like Next.js <Link> can handle
  // internal client-side navigation first; if not prevented, route through the proxy!)
  document.addEventListener(
    'click',
    function (e) {
      if (e.defaultPrevented) return;
      const link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!link) return;

      const rawHref = link.getAttribute('href');
      if (
        !rawHref ||
        rawHref.startsWith('#') ||
        rawHref.startsWith('javascript:') ||
        rawHref.startsWith('mailto:') ||
        rawHref.startsWith('tel:')
      ) {
        return;
      }

      const realUrl = isProxyPath(rawHref)
        ? unwrapProxyUrl(rawHref)
        : (function () {
            try {
              return new URL(rawHref, getBase()).href;
            } catch {
              return null;
            }
          })();

      if (!realUrl) return;

      const openInNewTab =
        link.target === '_blank' || e.ctrlKey || e.metaKey || e.button === 1;

      e.preventDefault();
      if (openInNewTab) {
        notifyParent('proxy:open-tab', { url: realUrl });
      } else {
        location.replace('/x/' + encodeUrl(realUrl));
      }
    },
    false
  );

  // Intercept form submissions (GET & POST) so search bars (Google, DDG, etc.) and consent forms work cleanly
  document.addEventListener(
    'submit',
    function (e) {
      if (e.defaultPrevented) return;
      const form = e.target;
      if (!form || form.tagName !== 'FORM') return;

      const submitter = e.submitter || null;
      const method = (
        (submitter && submitter.getAttribute && submitter.getAttribute('formmethod')) ||
        form.getAttribute('method') ||
        form.method ||
        'GET'
      ).toUpperCase();

      const rawAction =
        (submitter && submitter.getAttribute && submitter.getAttribute('formaction')) ||
        form.getAttribute('action') ||
        window.__PROXY_URL__ ||
        '';

      const realAction = isProxyPath(rawAction)
        ? unwrapProxyUrl(rawAction)
        : (function () {
            try {
              return new URL(rawAction, getBase()).href;
            } catch {
              return window.__PROXY_URL__;
            }
          })();

      if (!realAction) return;

      if (method === 'GET') {
        e.preventDefault();
        const urlObj = new URL(realAction);
        const formData = new FormData(form);
        for (const [k, v] of formData.entries()) {
          if (typeof v === 'string') {
            urlObj.searchParams.set(k, v);
          }
        }
        const proxied = '/x/' + encodeUrl(urlObj.href);
        if (form.target === '_blank') {
          notifyParent('proxy:open-tab', { url: urlObj.href });
        } else {
          location.replace(proxied);
        }
      } else {
        const proxiedAction = '/x/' + encodeUrl(realAction);
        if (submitter && submitter.hasAttribute && submitter.hasAttribute('formaction')) {
          submitter.setAttribute('formaction', proxiedAction);
        } else {
          form.setAttribute('action', proxiedAction);
        }
      }
    },
    false
  );

  // Sync title/url when DOM is ready and whenever title changes
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncState);
  } else {
    syncState();
  }
  window.addEventListener('load', syncState);

  const observer = new MutationObserver(syncState);
  if (document.head) {
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  }
})();
