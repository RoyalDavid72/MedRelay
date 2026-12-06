"use strict";
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openStore, kinds, today, plus, fail } = require('./src/data');
const { analyze } = require('./src/planner');
const { loadScenario, clearStore } = require('./src/scenarios');
const { answerQuestion } = require('./src/copilot');
const { createAuth } = require('./src/auth');

const webFiles = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['web/app.js', 'text/javascript'],
  '/style.css': ['web/style.css', 'text/css']
};

function matches(p, b) {
  return ['from', 'to', 'product', 'lot', 'arrival', 'quantity', 'expiry'].every(k => p[k] === b[k]);
}

function batchId(f, p, l) {
  return [f, p, l].join('|');
}

function addStock(store, { facility, product, lot, expiry, quantity }) {
  const id = batchId(facility, product, lot);
  const old = store.get('batches', id);
  if (old && old.expiry !== expiry) fail('Destination batch has a different expiry date.', 409);
  return store.save('batches', { facility, product, lot, expiry, quantity: quantity + (old?.quantity ?? 0) });
}

function parsePlanParams(params, clock) {
  const days = Math.max(7, Math.min(30, Math.round(Number(params.get('days') || 14) || 14)));
  const demandMultiplier = Math.max(0.5, Math.min(3, Number(params.get('demandMultiplier') || 1) || 1));
  const transitOffset = Math.max(0, Math.min(14, Math.round(Number(params.get('transitOffset') || 0) || 0)));
  const dayOffset = Math.max(0, Math.min(14, Math.round(Number(params.get('dayOffset') || 0) || 0)));
  const asOf = clock();
  const start = dayOffset ? plus(asOf, dayOffset) : asOf;
  return { start, days, options: { demandMultiplier, transitOffset, asOf }, readOnly: days !== 14 || demandMultiplier !== 1 || transitOffset !== 0 || dayOffset !== 0 };
}

async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail('Expected JSON.', 415);
  const parts = [];
  let length = 0;
  for await (const b of req) {
    length += b.length;
    if (length > 1_250_000) fail('Upload too large.', 413);
    parts.push(b);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(parts));
  } catch {
    fail('Invalid JSON.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('Expected an object.');
  return data;
}

function validateHostAndOrigin(req) {
  const host = req.headers.host || '';
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) fail('Invalid Host header.', 403);
  const allowedHosts = (process.env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (allowedHosts.length) {
    const hostname = host.split(':')[0].toLowerCase();
    if (!allowedHosts.includes(hostname) && !allowedHosts.includes(host.toLowerCase())) {
      fail('Host not permitted.', 403);
    }
  }
  if (req.method === 'POST' && req.headers.origin) {
    const allowedOrigins = new Set([
      'http://' + host,
      'https://' + host,
      ...(process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
    ]);
    if (!allowedOrigins.has(req.headers.origin)) {
      fail('Cross-origin POST rejected.', 403);
    }
  }
}

function loadStaticAssets() {
  const cache = new Map();
  for (const [route, [file, type]] of Object.entries(webFiles)) {
    cache.set(route, {
      contentType: type + '; charset=utf-8',
      body: fs.readFileSync(path.join(__dirname, file))
    });
  }
  return cache;
}

function createServer(operationalStore, { clock = today, auth = createAuth(), sandboxSeed } = {}) {
  const simulationStore = openStore(':memory:');
  if (sandboxSeed) loadScenario(simulationStore, sandboxSeed, clock());
  const staticAssets = loadStaticAssets();
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

    const json = (code, value, extraHeaders = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(value));
    };

    try {
      const url = new URL(req.url, 'http://localhost');
      const route = url.pathname;

      if (req.method === 'GET' && route === '/healthz') {
        operationalStore.db.prepare('SELECT 1').get();
        return json(200, { status: 'ok', uptimeSeconds: Math.round(process.uptime()), db: 'sqlite', authEnabled: auth.enabled });
      }

      validateHostAndOrigin(req);

      if (req.method === 'GET' && staticAssets.has(route)) {
        const asset = staticAssets.get(route);
        res.writeHead(200, { 'Content-Type': asset.contentType });
        return res.end(asset.body);
      }

      if (req.method === 'GET' && route === '/api/auth/status') {
        const s = auth.authenticate(req);
        return json(200, {
          authEnabled: auth.enabled,
          authenticated: Boolean(s),
          role: s?.role ?? null,
          actor: s?.actor ?? null
        });
      }

      if (req.method === 'POST' && route === '/api/auth/login') {
        const b = await readJson(req);
        if (!auth.enabled) {
          return json(200, { authEnabled: false, authenticated: true, role: 'admin', actor: 'local-admin' });
        }
        const clientKey = req.socket?.remoteAddress || 'unknown';
        const limit = auth.checkLoginRateLimit(clientKey);
        if (!limit.allowed) {
          return json(429, { error: 'Too many failed login attempts. Try again later.' }, {
            'Retry-After': String(limit.retryAfterSeconds)
          });
        }
        const matched = auth.matchKey(typeof b.accessKey === 'string' ? b.accessKey.trim() : '');
        if (!matched) {
          auth.recordLoginFailure(clientKey);
          fail('Invalid access key.', 401);
        }
        auth.clearLoginFailures(clientKey);
        const token = auth.signSession(matched);
        operationalStore.logAudit({ actor: matched.actor, role: matched.role, action: 'auth.login', detail: 'Session authenticated' });
        return json(200, { authEnabled: true, authenticated: true, ...matched }, {
          'Set-Cookie': auth.cookieHeader(token, req)
        });
      }

      if (req.method === 'POST' && route === '/api/auth/logout') {
        return json(200, { authenticated: false }, {
          'Set-Cookie': auth.cookieHeader('', req, 0)
        });
      }

      const session = auth.authenticate(req);
      if (!session) {
        return json(401, { error: 'Authentication required.', authRequired: true });
      }

      const requireRole = role => {
        if (!auth.hasRole(session, role)) fail('Insufficient permissions (' + role + ' role required).', 403);
      };

      const workspace = url.searchParams.get('workspace') ?? 'operations';
      if (workspace !== 'operations' && workspace !== 'simulation') fail('Unknown workspace.', 400);
      const isSimulation = workspace === 'simulation';
      if (isSimulation) requireRole('admin');
      const store = isSimulation ? simulationStore : operationalStore;
      if (route.startsWith('/api/simulate/') && !isSimulation) {
        requireRole('admin');
        fail('Scenario actions require the simulation workspace.', 400);
      }
      if (route.startsWith('/api/backup') && isSimulation) fail('Backups are for operational inventory only.', 400);

      if (req.method === 'GET' && route === '/api/records') {
        requireRole('viewer');
        return json(200, { kinds, workspace, records: store.snapshot(), session: { authEnabled: auth.enabled, role: session.role, actor: session.actor } });
      }
      if (req.method === 'GET' && route === '/api/plan') {
        requireRole('viewer');
        const { start, days, options } = parsePlanParams(url.searchParams, clock);
        return json(200, analyze(store.snapshot(), start, days, null, options));
      }
      if (req.method === 'GET' && route === '/api/audit') {
        requireRole('viewer');
        return json(200, { entries: store.listAudit(url.searchParams.get('limit') || 50) });
      }
      if (req.method === 'GET' && route === '/api/backup') {
        requireRole('admin');
        const backup = store.exportBackup();
        store.logAudit({ actor: session.actor, role: session.role, action: 'backup.export', detail: 'Exported JSON backup' });
        return json(200, backup, { 'Content-Disposition': 'attachment; filename="medrelay-backup.json"' });
      }

      if (req.method !== 'POST') fail('Not found.', 404);

      const b = await readJson(req);

      if (route === '/api/ask') {
        requireRole('viewer');
        const snapshot = store.snapshot();
        const params = new URLSearchParams(Object.entries(b).filter(([key]) =>
          ['days', 'demandMultiplier', 'transitOffset', 'dayOffset'].includes(key)));
        const { start, days, options } = parsePlanParams(params, clock);
        const plan = analyze(snapshot, start, days, null, options);
        return json(200, answerQuestion(b.question, snapshot, plan));
      }

      if (route === '/api/record') {
        requireRole('operator');
        const saved = store.transaction(() => store.save(b.kind, b.record));
        store.logAudit({ actor: session.actor, role: session.role, action: 'record.save', detail: b.kind + ' saved' });
        return json(200, saved);
      }
      if (route === '/api/record/delete') {
        requireRole('admin');
        const removed = store.remove(b.kind, b.record);
        store.logAudit({ actor: session.actor, role: session.role, action: 'record.delete', detail: b.kind + ' ' + removed.id });
        return json(200, removed);
      }
      if (route === '/api/import') {
        requireRole('operator');
        const saved = store.importCsv(b.kind, b.csv).length;
        store.logAudit({ actor: session.actor, role: session.role, action: 'csv.import', detail: b.kind + ' (' + saved + ' rows)' });
        return json(200, { saved });
      }
      if (route === '/api/simulate/load') {
        requireRole('admin');
        loadScenario(store, b.scenario, clock());
        store.logAudit({ actor: session.actor, role: session.role, action: 'simulate.load', detail: String(b.scenario) });
        return json(200, { loaded: b.scenario, records: store.snapshot() });
      }
      if (route === '/api/simulate/reset') {
        requireRole('admin');
        clearStore(store);
        store.logAudit({ actor: session.actor, role: session.role, action: 'simulate.reset', detail: 'Simulation cleared' });
        return json(200, { reset: true });
      }
      if (route === '/api/backup/restore') {
        requireRole('admin');
        const result = store.restoreBackup(b);
        store.logAudit({ actor: session.actor, role: session.role, action: 'backup.restore', detail: result.restored + ' records restored' });
        return json(200, result);
      }
      if (route === '/api/transfer/approve') {
        requireRole('operator');
        if (parsePlanParams(url.searchParams, clock).readOnly) fail('What-if forecasts are read-only. Return to the baseline before approving.', 409);
        const transfer = store.transaction(() => {
          const snapshot = store.snapshot();
          const plan = analyze(snapshot, clock(), 14, b);
          const p = plan.proposals.find(p => matches(p, b));
          if (!p) fail('This proposal is no longer available. Refresh the plan.', 409);
          const id = crypto.randomUUID();
          return store.put('transfers', id, { ...p, id, status: 'approved', approvedBy: session.actor, approvedAt: new Date().toISOString() });
        });
        store.logAudit({ actor: session.actor, role: session.role, action: 'transfer.approve', detail: `${transfer.from}->${transfer.to} ${transfer.product} x${transfer.quantity}` });
        return json(201, transfer);
      }
      if (route === '/api/transfer/receive' || route === '/api/transfer/cancel') {
        requireRole('operator');
        const result = store.transaction(() => {
          const t = typeof b.id === 'string' && store.get('transfers', b.id);
          if (!t || t.status !== 'approved') fail('No approved transfer with that ID.', 409);
          if (route.endsWith('/receive')) {
            if (clock() > t.expiry) fail('Cannot receive an expired batch. Review the transfer.', 409);
            const donor = store.get('batches', batchId(t.from, t.product, t.lot));
            if (!donor || donor.quantity < t.quantity || donor.expiry !== t.expiry) {
              fail('Donor batch no longer matches the transfer.', 409);
            }
            store.put('transfers', t.id, { ...t, status: 'received', receivedBy: session.actor, closedAt: new Date().toISOString() });
            store.save('batches', { ...donor, quantity: donor.quantity - t.quantity });
            addStock(store, { facility: t.to, product: t.product, lot: t.lot, expiry: t.expiry, quantity: t.quantity });
            return { id: t.id, status: 'received' };
          }
          return store.put('transfers', t.id, { ...t, status: 'cancelled', cancelledBy: session.actor, closedAt: new Date().toISOString() });
        });
        store.logAudit({ actor: session.actor, role: session.role, action: route.endsWith('/receive') ? 'transfer.receive' : 'transfer.cancel', detail: String(b.id) });
        return json(200, result);
      }
      if (route === '/api/inbound/receive') {
        requireRole('operator');
        const saved = store.transaction(() => {
          const x = typeof b.ref === 'string' && store.get('inbound', b.ref);
          if (!x) fail('Incoming order not found.', 404);
          if (clock() > x.expiry) fail('Cannot receive an expired batch.', 409);
          const { facility, product, lot, expiry, quantity } = x;
          const s = addStock(store, { facility, product, lot, expiry, quantity });
          store.db.prepare("DELETE FROM records WHERE kind='inbound' AND id=?").run(x.ref);
          return s;
        });
        store.logAudit({ actor: session.actor, role: session.role, action: 'inbound.receive', detail: String(b.ref) });
        return json(200, saved);
      }

      fail('Not found.', 404);
    } catch (e) {
      if (!e.status) console.error(e);
      if (!res.headersSent) json(e.status || 500, { error: e.status ? e.message : 'Unexpected server error.' });
      else res.end();
    }
  });
  server.once('close', () => simulationStore.db.close());
  return server;
}

if (require.main === module) {
  const dbPath = path.resolve(process.env.MEDRELAY_DB || path.join(__dirname, '.data', 'inventory.sqlite'));
  const port = Number(process.env.PORT || 4177);
  const host = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  const openAccess = String(process.env.MEDRELAY_OPEN_ACCESS || '').trim().toLowerCase() === 'true';
  if (!openAccess && (process.env.NODE_ENV === 'production' || !['127.0.0.1', '::1', 'localhost'].includes(host))) {
    const adminKey = (process.env.MEDRELAY_ADMIN_KEY || '').trim();
    const sessionSecret = (process.env.SESSION_SECRET || '').trim();
    if (adminKey.length < 24 || /^(change-me|replace-with)/i.test(adminKey) ||
        sessionSecret.length < 32 || /^(change-me|replace-with)/i.test(sessionSecret)) {
      console.error('Production or non-loopback binding requires MEDRELAY_ADMIN_KEY (24+ characters) and SESSION_SECRET (32+ characters). Do not use placeholders.');
      process.exit(1);
    }
  }
  const auth = createAuth();
  const store = openStore(dbPath);
  const sandboxSeed = (process.env.MEDRELAY_AUTO_SEED || '').trim() || undefined;
  const server = createServer(store, { auth, sandboxSeed });

  server.listen(port, host, () => {
    console.log(`MedRelay listening on http://${host}:${port} (auth: ${auth.enabled ? 'enabled' : 'open-local'}, db: ${dbPath})`);
  });

  const shutdown = signal => {
    console.log(`Received ${signal}, shutting down cleanly...`);
    server.close(() => {
      try { store.db.close(); } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { createServer };
