"use strict";
const crypto = require('node:crypto');

const ROLE_LEVEL = { viewer: 1, operator: 2, admin: 3 };
const COOKIE_NAME = 'medrelay_session';

function sha256(v) {
  return crypto.createHash('sha256').update(String(v)).digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function createAuth(config = {}) {
  const openAccess = config.openAccess ?? process.env.MEDRELAY_OPEN_ACCESS === 'true';
  const adminKey = openAccess ? (config.adminKey ?? '').trim() : (config.adminKey ?? process.env.MEDRELAY_ADMIN_KEY ?? '').trim();
  const operatorKey = openAccess ? (config.operatorKey ?? '').trim() : (config.operatorKey ?? process.env.MEDRELAY_OPERATOR_KEY ?? '').trim();
  const viewerKey = openAccess ? (config.viewerKey ?? '').trim() : (config.viewerKey ?? process.env.MEDRELAY_VIEWER_KEY ?? '').trim();
  const enabled = Boolean(adminKey || operatorKey || viewerKey);
  const secret = (config.sessionSecret ?? process.env.SESSION_SECRET ?? '').trim() ||
    crypto.createHash('sha256').update([adminKey, operatorKey, viewerKey, 'medrelay-session'].join('|')).digest('hex');

  function matchKey(candidate) {
    if (!candidate) return null;
    if (adminKey && safeEqual(candidate, adminKey)) return { role: 'admin', actor: 'admin' };
    if (operatorKey && safeEqual(candidate, operatorKey)) return { role: 'operator', actor: 'operator' };
    if (viewerKey && safeEqual(candidate, viewerKey)) return { role: 'viewer', actor: 'viewer' };
    return null;
  }

  function signSession(session, ttlSeconds = 43200) {
    const payload = Buffer.from(JSON.stringify({
      role: session.role,
      actor: session.actor,
      exp: Date.now() + ttlSeconds * 1000
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    return payload + '.' + sig;
  }

  function verifySession(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
    if (!safeEqual(sig, expected)) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data.role || !ROLE_LEVEL[data.role] || typeof data.exp !== 'number' || data.exp < Date.now()) return null;
      return { role: data.role, actor: data.actor || data.role };
    } catch {
      return null;
    }
  }

  function authenticate(req) {
    if (!enabled) return { role: 'admin', actor: 'local-admin', authEnabled: false };
    const authHeader = req.headers.authorization || '';
    if (/^Bearer\s+/i.test(authHeader)) {
      const matched = matchKey(authHeader.replace(/^Bearer\s+/i, '').trim());
      if (matched) return { ...matched, authEnabled: true };
    }
    const cookies = parseCookies(req.headers.cookie);
    const session = verifySession(cookies[COOKIE_NAME]);
    if (session) return { ...session, authEnabled: true };
    return null;
  }

  function hasRole(session, requiredRole) {
    return Boolean(session && ROLE_LEVEL[session.role] >= ROLE_LEVEL[requiredRole]);
  }

  function cookieHeader(token, req, maxAge = 43200) {
    const isHttps = req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true';
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
  }

  return { enabled, authenticate, matchKey, signSession, hasRole, cookieHeader };
}

module.exports = { createAuth };
