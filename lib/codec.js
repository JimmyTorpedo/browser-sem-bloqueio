'use strict';

// Simple reversible obfuscation (XOR + Base64URL) so target URLs and search queries
// do not appear in plaintext in iframe src attributes or request paths.
const XOR_KEY = 0x5a;

function encodeUrl(rawUrl) {
  const buf = Buffer.from(String(rawUrl), 'utf8');
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = buf[i] ^ XOR_KEY;
  }
  return out.toString('base64url');
}

function decodeUrl(encoded) {
  try {
    const buf = Buffer.from(String(encoded), 'base64url');
    const out = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i < buf.length; i++) {
      out[i] = buf[i] ^ XOR_KEY;
    }
    const decoded = out.toString('utf8');
    // Validate it's an http/https URL
    const parsed = new URL(decoded);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function toProxyPath(rawUrl, baseUrl) {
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
    trimmed.startsWith('/x/')
  ) {
    return rawUrl;
  }
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return rawUrl;
    }
    return '/x/' + encodeUrl(resolved.href);
  } catch {
    return rawUrl;
  }
}

module.exports = { encodeUrl, decodeUrl, toProxyPath, XOR_KEY };
