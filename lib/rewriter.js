'use strict';

const { toProxyPath } = require('./codec');

function rewriteCss(css, baseUrl) {
  if (!css) return css;

  // Rewrite @import "..." and @import '...'
  let out = css.replace(/@import\s+(?:url\()?(['"])([^'"]+)\1\)?/gi, (match, quote, url) => {
    const rewritten = toProxyPath(url, baseUrl);
    return match.replace(url, rewritten);
  });

  // Rewrite url(...)
  out = out.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, url) => {
    const trimmed = url.trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('#') || trimmed.startsWith('/x/')) {
      return match;
    }
    const rewritten = toProxyPath(trimmed, baseUrl);
    return `url(${quote}${rewritten}${quote})`;
  });

  return out;
}

function rewriteSrcset(srcset, baseUrl) {
  return srcset
    .split(',')
    .map((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return trimmed;
      const spaceIdx = trimmed.search(/\s/);
      if (spaceIdx === -1) {
        return toProxyPath(trimmed, baseUrl);
      }
      const url = trimmed.slice(0, spaceIdx);
      const descriptor = trimmed.slice(spaceIdx);
      return toProxyPath(url, baseUrl) + descriptor;
    })
    .join(', ');
}

function rewriteHtml(html, targetUrl) {
  if (!html) return html;

  let effectiveBase = targetUrl;

  // Detect <base href="..."> and strip it so relative /x/... paths stay intact
  html = html.replace(/<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi, (m, d, s, u) => {
    const href = d || s || u;
    if (href) {
      try {
        effectiveBase = new URL(href, targetUrl).href;
      } catch {
        // ignore invalid base
      }
    }
    return '';
  });

  // Strip meta CSP headers that would block our proxy helper script
  html = html.replace(
    /<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi,
    ''
  );

  // Rewrite <meta http-equiv="refresh" content="0;url=...">
  html = html.replace(
    /(<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'])([^"']*)(["'][^>]*>)/gi,
    (m, before, content, after) => {
      const updated = content.replace(/(url\s*=\s*)([^;]+)/i, (_, prefix, u) => {
        return prefix + toProxyPath(u.trim().replace(/^['"]|['"]$/g, ''), effectiveBase);
      });
      return before + updated + after;
    }
  );

  // Remove integrity and nonce attributes so proxied scripts/styles execute cleanly
  html = html.replace(/\s+(?:integrity|nonce)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Rewrite standard URL attributes (quoted)
  html = html.replace(
    /\b(href|src|action|poster|data-src|data-href|formaction|background|cite)\s*=\s*(["'])([^"']*)\2/gi,
    (match, attr, quote, val) => {
      const rewritten = toProxyPath(val, effectiveBase);
      return `${attr}=${quote}${rewritten}${quote}`;
    }
  );

  // Rewrite unquoted URL attributes
  html = html.replace(
    /\b(href|src|action|poster|formaction)\s*=\s*([^\s"'=<>`]+)/gi,
    (match, attr, val) => {
      const rewritten = toProxyPath(val, effectiveBase);
      return `${attr}="${rewritten}"`;
    }
  );

  // Rewrite srcset attributes
  html = html.replace(/\bsrcset\s*=\s*(["'])([^"']*)\1/gi, (match, quote, val) => {
    return `srcset=${quote}${rewriteSrcset(val, effectiveBase)}${quote}`;
  });

  // Rewrite inline <style> blocks
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, open, css, close) => {
    return open + rewriteCss(css, effectiveBase) + close;
  });

  // Rewrite inline style="..." url(...)
  html = html.replace(/\bstyle\s*=\s*(["'])([^"']*url\([^"']*)\1/gi, (m, quote, css) => {
    return `style=${quote}${rewriteCss(css, effectiveBase)}${quote}`;
  });

  // Inject our proxy client hook as early as possible
  const safeUrlJson = JSON.stringify(targetUrl).replace(/<\//g, '<\\/');
  const safeBaseJson = JSON.stringify(effectiveBase).replace(/<\//g, '<\\/');
  const injection = `<script data-proxy-injected="1">window.__PROXY_URL__=${safeUrlJson};window.__PROXY_BASE__=${safeBaseJson};</script><script data-proxy-injected="1" src="/__proxy_client.js"></script>`;

  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, (m) => m + injection);
  } else if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, (m) => m + '<head>' + injection + '</head>');
  } else {
    html = injection + html;
  }

  return html;
}

module.exports = { rewriteHtml, rewriteCss };
