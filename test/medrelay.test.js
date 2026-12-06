"use strict";
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openStore, today, plus } = require('../src/data');
const { analyze, forecast, project } = require('../src/planner');
const { loadScenario, clearStore } = require('../src/scenarios');
const { answerQuestion } = require('../src/copilot');
const { createAuth } = require('../src/auth');
const { createServer } = require('../server');

const start = today();

test('production rejects missing or placeholder credentials before opening storage', () => {
  for (const adminKey of ['', 'change-me-admin-key-is-not-secret']) {
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0',
        MEDRELAY_OPEN_ACCESS: '', MEDRELAY_ADMIN_KEY: adminKey, SESSION_SECRET: 'test-only-credential-not-for-deployment',
        MEDRELAY_DB: path.join(os.tmpdir(), 'medrelay-no-write-' + process.pid + '.sqlite') },
      encoding: 'utf8',
      timeout: 5000
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires MEDRELAY_ADMIN_KEY/);
    assert.equal(fs.existsSync(path.join(os.tmpdir(), 'medrelay-no-write-' + process.pid + '.sqlite')), false);
  }
});

test('MEDRELAY_OPEN_ACCESS=true disables login even when env keys exist', () => {
  const prevOpen = process.env.MEDRELAY_OPEN_ACCESS;
  const prevAdmin = process.env.MEDRELAY_ADMIN_KEY;
  process.env.MEDRELAY_OPEN_ACCESS = 'true';
  process.env.MEDRELAY_ADMIN_KEY = 'some-env-admin-key-that-should-be-ignored';
  try {
    const auth = createAuth();
    assert.equal(auth.enabled, false);
    assert.equal(auth.authenticate({ headers: {} }).role, 'admin');
    assert.equal(createAuth({ adminKey: 'explicit-test-key' }).enabled, true);
    assert.equal(createAuth({ openAccess: true, adminKey: 'explicit-test-key' }).enabled, false);
  } finally {
    if (prevOpen === undefined) delete process.env.MEDRELAY_OPEN_ACCESS; else process.env.MEDRELAY_OPEN_ACCESS = prevOpen;
    if (prevAdmin === undefined) delete process.env.MEDRELAY_ADMIN_KEY; else process.env.MEDRELAY_ADMIN_KEY = prevAdmin;
  }
});

function seed(store) {
  for (const code of ['A', 'B', 'C']) store.save('facilities', { code, name: 'Facility ' + code });
  store.save('products', { code: 'X', name: 'Fictional item', strength: 'Standard', form: 'Pack' });
  for (const [facility, reserve, qty, units] of [['A', 0, 20, 5], ['B', 30, 65, 1], ['C', 15, 20, 1]]) {
    store.save('policies', { facility, product: 'X', reserve, leadDays: 5 });
    store.save('batches', { facility, product: 'X', lot: 'BASE', expiry: plus(start, 30), quantity: qty });
    for (let i = 1; i <= 28; i++) store.save('demand', { facility, product: 'X', date: plus(start, -i), quantity: units });
  }
  store.save('batches', { facility: 'B', product: 'X', lot: 'EARLY', expiry: plus(start, 7), quantity: 20 });
  store.save('routes', { from: 'B', to: 'A', days: 2 });
  store.save('routes', { from: 'C', to: 'A', days: 1 });
  store.save('inbound', { ref: 'P1', facility: 'A', product: 'X', lot: 'NEW', arrival: plus(start, 7), expiry: plus(start, 30), quantity: 35 });
}

test('selects the eligible expiring batch; protects donor reserve', () => {
  const s = openStore(':memory:');
  try {
    seed(s);
    const p = analyze(s.snapshot(), start);
    assert.equal(p.alerts[0].firstShort, plus(start, 4));
    assert.equal(p.alerts[0].unmet, 15);
    assert.equal(p.proposals[0].from, 'B');
    assert.equal(p.proposals[0].lot, 'EARLY');
    assert.equal(p.proposals[0].quantity, 15);
    assert.equal(p.proposals[0].prevented, 15);
    assert.ok(p.proposals[0].donorMinimum >= 30);
    assert.equal(p.alerts[0].procurement.quantity, 0);

    s.save('routes', { from: 'B', to: 'A', days: 6 });
    const delayed = analyze(s.snapshot(), start);
    assert.equal(delayed.proposals.length, 0);
    assert.equal(delayed.alerts[0].procurement.quantity, 10);
    assert.equal(delayed.alerts[0].procurement.uncovered, 5);
    assert.ok(delayed.expiry.some(x => x.lot === 'EARLY'));
    assert.ok(delayed.alerts[0].evaluatedDonors.some(d => d.facility === 'B' && !d.eligible && /arrives after/i.test(d.reason)));
  } finally {
    s.db.close();
  }
});

test('selects weekday patterns using past holdout only; abstains on missing history', () => {
  const pattern = [2, 4, 8, 16, 12, 6, 3];
  const history = Array.from({ length: 42 }, (_, i) => ({ date: plus(start, i - 42), quantity: pattern[i % 7] }));
  const f = forecast(history, start);
  assert.equal(f.method, 'Weekday demand model');
  assert.equal(f.models.weekdayMAE, 0);
  assert.equal(f.predict(start), 2);
  assert.equal(forecast(history.slice(0, 3), start), null);
});

test('trained trend forecast wins when it improves on both baselines', () => {
  const rows = Array.from({ length: 49 }, (_, i) => ({ date: plus(start, i - 49), quantity: 10 + i }));
  const f = forecast(rows, start);
  assert.equal(f.method, 'Regularized trend and weekday model');
  assert.ok(f.models.trainedMAE < Math.min(f.models.movingAverageMAE, f.models.weekdayMAE));
  assert.ok(Math.abs(f.predict(start) - 59) <= 2);
  assert.equal(forecast(rows.slice(-30), start).models.trainedMAE, null);
});

test('projection uses older stock first and does not consume trial lots on an expiry tie', () => {
  const day2 = plus(start, 1);
  const day3 = plus(start, 2);
  const group = {
    stock: [{ lot: 'LATE', expiry: day3, quantity: 3 }, { lot: 'EARLY', expiry: start, quantity: 2 }],
    incoming: [{ lot: 'DELIVERY', arrival: day2, expiry: day2, quantity: 3 }],
    f: { predict: () => 2 }
  };
  const original = JSON.stringify(group);
  const plan = project(group, start, 3, {
    arrival: { lot: 'TRIAL', arrival: day2, expiry: day2, quantity: 2, trial: true }
  });
  assert.deepEqual(plan.rows.map(r => r.remaining), [3, 3, 0]);
  assert.equal(plan.unmet, 0);
  assert.equal(plan.transferUsed, 0);
  assert.deepEqual(plan.expired, [
    { lot: 'DELIVERY', expiry: day2, quantity: 1 },
    { lot: 'TRIAL', expiry: day2, quantity: 2 },
    { lot: 'LATE', expiry: day3, quantity: 1 }
  ]);
  assert.deepEqual(plan.endingLots, []);
  assert.equal(JSON.stringify(group), original);
});

test('future preview consumes stock, ages batches, and counts arrivals only once', () => {
  const store = openStore(':memory:');
  try {
    seed(store);
    const snapshot = store.snapshot();
    const preview = analyze(snapshot, plus(start, 3), 14, null, { asOf: start });
    assert.equal(preview.matrix.find(x => x.facility === 'A').onHand, 5);
    const later = analyze(snapshot, plus(start, 8), 14, null, { asOf: start });
    const a = later.matrix.find(x => x.facility === 'A');
    assert.equal(a.onHand, 30);
    assert.equal(a.inboundQty, 0);
    assert.ok(later.expiry.some(x => x.lot === 'EARLY' && x.severity === 'expired'));
    assert.deepEqual(store.snapshot(), snapshot);
    assert.equal(preview.simulation.readOnly, true);
  } finally { store.db.close(); }
});

test('CSV imports quoted fields and rolls back invalid later rows', () => {
  const s = openStore(':memory:');
  try {
    assert.equal(s.importCsv('facilities', 'code,name\r\nA,"Central, West"')[0].name, 'Central, West');
    assert.throws(() => s.importCsv('facilities', 'code,name\nB,East\nC,'), /row 3/i);
    assert.equal(s.snapshot().facilities.length, 1);
  } finally {
    s.db.close();
  }
});

test('three-facility scenario models X/Y/Z balances, expiry rescue, procurement, and copilot', () => {
  const s = openStore(':memory:');
  try {
    loadScenario(s, 'three-facility', start);
    const snap = s.snapshot();
    const total = (fac, prod) => snap.batches.filter(b => b.facility === fac && b.product === prod).reduce((n, b) => n + b.quantity, 0);
    assert.equal(total('FAC-A', 'MED-X'), 5);
    assert.equal(total('FAC-B', 'MED-X'), 100);
    assert.equal(total('FAC-C', 'MED-X'), 20);
    assert.equal(total('FAC-A', 'MED-Y'), 80);
    assert.equal(total('FAC-B', 'MED-Y'), 10);
    assert.equal(total('FAC-C', 'MED-Y'), 15);
    assert.equal(total('FAC-A', 'MED-Z'), 20);
    assert.equal(total('FAC-B', 'MED-Z'), 15);
    assert.equal(total('FAC-C', 'MED-Z'), 120);

    const plan = analyze(snap, start);
    const alertAX = plan.alerts.find(a => a.facility === 'FAC-A' && a.product === 'MED-X');
    assert.ok(alertAX);
    assert.ok(plan.proposals.some(p => p.from === 'FAC-B' && p.to === 'FAC-A' && p.product === 'MED-X' && p.lot === 'XB-EXP'));
    assert.ok(plan.proposals.some(p => p.from === 'FAC-A' && p.to === 'FAC-B' && p.product === 'MED-Y'));
    assert.ok(plan.proposals.some(p => p.from === 'FAC-C' && p.to === 'FAC-B' && p.product === 'MED-Z'));
    assert.ok(plan.matrix.length >= 9);
    assert.ok(plan.procurementPlan.length >= 3);
    assert.ok(plan.decisions.briefs.length >= 3);
    assert.ok(plan.decisions.riskScore > 0);

    // What-if simulation: 1.5x demand surge increases unmet demand
    const stressed = analyze(snap, start, 14, null, { demandMultiplier: 1.5 });
    assert.ok(stressed.decisions.summaryMetrics.totalUnmetUnits > plan.decisions.summaryMetrics.totalUnmetUnits);

    // Supply Q&A answers targeted and general queries
    const q1 = answerQuestion('Why is FAC-A running out of MED-X?', snap, plan);
    assert.match(q1.answer, /FAC-A/);
    assert.match(q1.answer, /FAC-B/);
    const q2 = answerQuestion('Which lots are expiring?', snap, plan);
    assert.match(q2.answer, /XB-EXP|YA-EXP|ZC-EXP/);
  } finally {
    s.db.close();
  }
});

test('reproduces the judging walkthrough at normal transit and a four-day delay', () => {
  const store = openStore(':memory:');
  const referenceDate = '2026-12-05';
  try {
    loadScenario(store, 'three-facility', referenceDate);
    const records = store.snapshot();
    const normal = analyze(records, referenceDate);
    const delayed = analyze(records, referenceDate, 14, null, { transitOffset: 4 });
    assert.equal(normal.decisions.summaryMetrics.totalUnmetUnits, 78);
    assert.equal(normal.decisions.summaryMetrics.unitsPreventedByTransfer, 78);
    assert.equal(delayed.decisions.summaryMetrics.unitsPreventedByTransfer, 16);
    assert.equal(delayed.decisions.summaryMetrics.remainingUncoveredUnits, 62);
    assert.equal(delayed.simulation.readOnly, true);
  } finally { store.db.close(); }
});

test('regional-network scenario loads and supports multi-facility analysis', () => {
  const s = openStore(':memory:');
  try {
    loadScenario(s, 'regional-network', start);
    const plan = analyze(s.snapshot(), start);
    assert.ok(plan.alerts.length >= 3);
    assert.ok(plan.proposals.length >= 2);
    assert.ok(plan.overdue.length >= 1);
    assert.ok(plan.expiry.every(e => e.projectedWaste !== null));
    clearStore(s);
    assert.equal(s.snapshot().facilities.length, 0);
  } finally {
    s.db.close();
  }
});

test('record deletion protects reserved batches and referenced facilities', () => {
  const s = openStore(':memory:');
  try {
    seed(s);
    assert.throws(() => s.remove('facilities', { code: 'A' }), /dependent records/i);
    s.remove('routes', { from: 'C', to: 'A' });
    assert.equal(s.snapshot().routes.length, 1);
  } finally {
    s.db.close();
  }
});

test('HTTP app, simulation endpoints, supply Q&A, reservation and receipt persist', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medrelay-tests-'));
  const file = path.join(dir, 'inventory.sqlite');
  const store = openStore(file);
  seed(store);
  const server = createServer(store, {
    clock: () => start,
    auth: createAuth({ adminKey: '', operatorKey: '', viewerKey: '' })
  });
  try {
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    const url = 'http://127.0.0.1:' + server.address().port;
    const call = (endpoint, value, simulation = false) => fetch(url + '/api/' + endpoint + (simulation ? (endpoint.includes('?') ? '&' : '?') + 'workspace=simulation' : ''), value === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value)
    });

    const page = await fetch(url);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.deepEqual([...html.matchAll(/data-view="([^"]+)"/g)].map(x => x[1]),
      ['intelligence', 'records', 'predictions', 'transfers', 'procurement', 'reports', 'settings']);
    assert.match(html, /Prevent essential medicine <span>stockouts<\/span>/);
    for (const asset of ['/app.js', '/style.css']) assert.equal((await fetch(url + asset)).status, 200);

    const p = (await (await call('plan')).json()).proposals[0];
    const whatIfApproval = await call('transfer/approve?demandMultiplier=1.5', p);
    assert.equal(whatIfApproval.status, 409);
    assert.match((await whatIfApproval.json()).error, /read-only/);
    const approval = await call('transfer/approve', p);
    assert.equal(approval.status, 201);
    const transfer = await approval.json();
    assert.equal(transfer.status, 'approved');
    assert.equal(store.get('batches', 'B|X|EARLY').quantity, 20);
    assert.equal((await call('transfer/approve', p)).status, 409);
    assert.equal((await call('transfer/receive', { id: transfer.id })).status, 200);
    assert.equal((await call('transfer/receive', { id: transfer.id })).status, 409);
    assert.equal(store.get('batches', 'B|X|EARLY').quantity, 5);

    // Both workspaces use the same HTTP server, but no simulation action may alter operations.
    const operationalBefore = store.snapshot();
    const operationalAudit = store.listAudit(25);
    assert.equal((await call('simulate/load', { scenario: 'regional-network' })).status, 400);
    assert.equal((await call('simulate/reset', {})).status, 400);
    const loaded = await call('simulate/load', { scenario: 'three-facility' }, true);
    assert.equal(loaded.status, 200);
    const simPlan = await (await call('plan?days=21&demandMultiplier=1.25&transitOffset=1', undefined, true)).json();
    assert.equal(simPlan.days, 21);
    assert.equal(simPlan.simulation.demandMultiplier, 1.25);

    const asked = await call('ask', { question: 'What should we procure?' }, true);
    assert.equal(asked.status, 200);
    const askedBody = await asked.json();
    assert.ok(askedBody.answer.length > 20);

    const sandboxRecords = await (await call('records', undefined, true)).json();
    assert.equal(sandboxRecords.workspace, 'simulation');
    assert.ok(sandboxRecords.records.facilities.some(f => f.code === 'FAC-A'));
    assert.equal((await call('record', { kind: 'facilities', record: { code: 'TEST', name: 'Test clinic' } }, true)).status, 200);
    const sandboxPlan = await (await call('plan', undefined, true)).json();
    assert.ok(sandboxPlan.proposals.length);
    const simApproval = await call('transfer/approve', sandboxPlan.proposals[0], true);
    assert.equal(simApproval.status, 201);
    const simTransfer = await simApproval.json();
    assert.equal((await call('transfer/receive', { id: simTransfer.id }, true)).status, 200);
    assert.equal((await call('backup', undefined, true)).status, 400);
    assert.equal((await call('backup/restore', {}, true)).status, 400);
    assert.deepEqual((await (await call('records')).json()).records, operationalBefore);
    const reset = await call('simulate/reset', {}, true);
    assert.equal(reset.status, 200);
    assert.equal((await (await call('records', undefined, true)).json()).records.facilities.length, 0);
    assert.deepEqual(store.snapshot(), operationalBefore);
    assert.deepEqual(store.listAudit(25), operationalAudit);

    // Verify operational persistence on reopen.
    const reopened = openStore(file);
    try {
      assert.equal(reopened.get('facilities', 'A').name, 'Facility A');
    } finally {
      reopened.db.close();
    }
  } finally {
    if (server.listening) await new Promise(r => server.close(r));
    store.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('healthz, role-based auth, audit log, and backup/restore work end-to-end', async () => {
  const store = openStore(':memory:');
  seed(store);
  const auth = createAuth({
    adminKey: 'adm-secret-1',
    operatorKey: 'ops-secret-2',
    viewerKey: 'view-secret-3',
    sessionSecret: 'test-signing-secret'
  });
  const server = createServer(store, { clock: () => start, auth });

  try {
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    const url = 'http://127.0.0.1:' + server.address().port;

    // /healthz works without auth
    const health = await fetch(url + '/healthz');
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.authEnabled, true);

    // Unauthenticated API access is rejected
    assert.equal((await fetch(url + '/api/records')).status, 401);

    // Viewer Bearer token: can read, cannot mutate
    const viewHeaders = { Authorization: 'Bearer view-secret-3' };
    assert.equal((await fetch(url + '/api/records', { headers: viewHeaders })).status, 200);
    const viewerWrite = await fetch(url + '/api/record', {
      method: 'POST',
      headers: { ...viewHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'facilities', record: { code: 'D', name: 'Fac D' } })
    });
    assert.equal(viewerWrite.status, 403);

    // Operator Bearer token: can save record, cannot reset DB
    const opsHeaders = { Authorization: 'Bearer ops-secret-2', 'Content-Type': 'application/json' };
    const opsWrite = await fetch(url + '/api/record', {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({ kind: 'facilities', record: { code: 'D', name: 'Fac D' } })
    });
    assert.equal(opsWrite.status, 200);
    const opsReset = await fetch(url + '/api/simulate/reset', {
      method: 'POST',
      headers: opsHeaders,
      body: JSON.stringify({})
    });
    assert.equal(opsReset.status, 403);

    // Admin login sets session cookie, supports backup/restore & audit log
    const badLogin = await fetch(url + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: 'wrong' })
    });
    assert.equal(badLogin.status, 401);

    const loginRes = await fetch(url + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: 'adm-secret-1' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    const backupRes = await fetch(url + '/api/backup', { headers: { Cookie: cookie } });
    assert.equal(backupRes.status, 200);
    const backup = await backupRes.json();
    assert.equal(backup.records.facilities.length, 4);

    assert.equal((await fetch(url + '/api/records?workspace=simulation', { headers: viewHeaders })).status, 403);
    // Change operations explicitly, then restore the operational backup.
    const resetRes = await fetch(url + '/api/record/delete', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'facilities', record: { code: 'D' } })
    });
    assert.equal(resetRes.status, 200);
    assert.equal(store.snapshot().facilities.length, 3);

    const restoreRes = await fetch(url + '/api/backup/restore', {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(backup)
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(store.snapshot().facilities.length, 4);

    // Audit trail captured all actions
    const auditRes = await fetch(url + '/api/audit?limit=10', { headers: { Cookie: cookie } });
    assert.equal(auditRes.status, 200);
    const auditJson = await auditRes.json();
    assert.ok(auditJson.entries.some(e => e.action === 'backup.restore'));
    assert.ok(auditJson.entries.some(e => e.action === 'record.save' && e.actor === 'operator'));

    // Repeated failed logins trigger rate limiting (429 + Retry-After)
    for (let attempt = 0; attempt < 10; attempt++) {
      const r = await fetch(url + '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessKey: 'wrong-key' })
      });
      assert.equal(r.status, 401);
    }
    const throttled = await fetch(url + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessKey: 'adm-secret-1' })
    });
    assert.equal(throttled.status, 429);
    assert.ok(Number(throttled.headers.get('retry-after')) >= 1);
  } finally {
    if (server.listening) await new Promise(r => server.close(r));
    store.db.close();
  }
});
