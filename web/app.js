"use strict";
const content = document.querySelector('#content');
const notice = document.querySelector('#notice');
const riskBadgeBox = document.querySelector('#risk-badge-box');
const slipDialog = document.querySelector('#slip-dialog');
const slipBody = document.querySelector('#slip-body');
const sessionPill = document.querySelector('#session-pill');
const logoutBtn = document.querySelector('#logout-btn');
const simButtons = [document.querySelector('#load-three'), document.querySelector('#load-regional'), document.querySelector('#reset-db')];
const workspaceToggle = document.querySelector('#workspace-toggle');
const workspacePill = document.querySelector('#workspace-pill');
const viewsNav = document.querySelector('#views');
const themeSwitch = document.querySelector('#theme-switch');
const workspaceMenu = document.querySelector('#workspace-menu');
const themeKey = 'medrelay-theme';

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  themeSwitch.setAttribute('aria-pressed', String(theme === 'light'));
}

try { setTheme(localStorage.getItem(themeKey) === 'light' ? 'light' : 'dark'); }
catch { setTheme('dark'); }
themeSwitch.addEventListener('click', () => {
  const theme = themeSwitch.getAttribute('aria-pressed') === 'true' ? 'dark' : 'light';
  setTheme(theme);
  try { localStorage.setItem(themeKey, theme); } catch { /* Theme still works if storage is blocked. */ }
});

function setMobileMenu(open) {
  workspaceMenu.setAttribute('aria-expanded', String(open));
  viewsNav.classList.toggle('mobile-open', open);
}
workspaceMenu.addEventListener('click', () => setMobileMenu(workspaceMenu.getAttribute('aria-expanded') !== 'true'));
viewsNav.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || workspaceMenu.getAttribute('aria-expanded') !== 'true') return;
  setMobileMenu(false);
  if (workspaceMenu.getClientRects().length) workspaceMenu.focus();
});

const labels = {
  facilities: 'Facilities',
  products: 'Medicines',
  policies: 'Reserve & lead time',
  batches: 'Inventory batches',
  demand: 'Daily demand',
  inbound: 'Incoming orders',
  routes: 'Transfer routes'
};

const examples = {
  facilities: 'Register each hospital, hub, or clinic once.',
  products: 'Use a unique code for each medicine, strength, and form.',
  policies: 'Set a minimum safety reserve and supplier lead time in days for each facility and medicine.',
  batches: 'Track usable and expired lots separately. Quantity is the current physical count, including reserved units.',
  demand: 'Enter historical daily requested units (including zero-demand days).',
  inbound: 'A future arrival date is a planned supplier receipt, not usable inventory on hand yet.',
  routes: 'Transport routes are directional. Enter estimated calendar transit days.'
};

const statusLabel = {
  'stockout-imminent': 'Stockout <=4d',
  critical: 'Stockout',
  low: 'Below reserve',
  'expiring-risk': 'Expiring surplus',
  surplus: 'Surplus',
  healthy: 'Healthy',
  'insufficient-data': 'Needs demand'
};

let workspace = 'simulation';
const sectionLabels = {
  intelligence: ['Dashboard', ''],
  records: ['Inventory', 'Review stock across facilities, manage records, and import CSV data.'],
  predictions: ['Predictions', 'Explore projected stockouts, demand history, and what-if scenarios.'],
  transfers: ['Redistribution', 'Review and track proposed transfers between facilities.'],
  procurement: ['Procurement', 'Review expiring stock, supplier receipts, and reorder recommendations.'],
  reports: ['Reports', 'Review planning outcomes, decision explanations, and activity.'],
  settings: ['Settings', 'Manage simulation controls and operational backups.']
};
let mode = 'intelligence';
let kind = 'facilities';
let data;
let plan;
let lookupMaps = { facilities: new Map(), products: new Map() };
let auditEntries = [];
let sessionInfo = { authEnabled: false, authenticated: true, role: 'admin', actor: 'local-admin' };
let busy = false;
let copilotAnswer = null;
let sim = { days: 14, demandMultiplier: 1, transitOffset: 0, dayOffset: 0 };

const esc = x => String(x ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const panel = (title, body) => '<section class="panel"><h2>' + esc(title) + '</h2>' + body + '</section>';
const table = (cols, rows, rowHeader = false) =>
  '<div class="scroll" role="region" tabindex="0" aria-label="' + esc(cols.slice(0, 2).join(' / ') + ' table') + '"><table><thead><tr>' +
  cols.map(c => '<th scope="col">' + esc(c) + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows.map(row => '<tr>' + row.map((c, idx) => (rowHeader && idx === 0 ? '<th scope="row">' + c + '</th>' : '<td>' + c + '</td>')).join('') + '</tr>').join('') +
  '</tbody></table></div>';

const button = (title, action, idx, cls = '') =>
  '<button type="button" data-action="' + action + '" data-index="' + idx + '"' + (cls ? ' class="' + cls + '"' : '') + '>' + esc(title) + '</button>';

const isAdmin = () => sessionInfo.role === 'admin';
const isOperator = () => sessionInfo.role === 'operator' || sessionInfo.role === 'admin';

async function api(url, body, target = workspace) {
  const endpoint = new URL('/api/' + url, window.location.origin);
  if (target === 'simulation') endpoint.searchParams.set('workspace', target);
  const response = await fetch(endpoint, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) {
    const err = new Error(result.error || 'Request failed.');
    err.status = response.status;
    throw err;
  }
  return result;
}

function planQuery() {
  const p = new URLSearchParams({
    days: String(sim.days),
    demandMultiplier: String(sim.demandMultiplier),
    transitOffset: String(sim.transitOffset),
    dayOffset: String(sim.dayOffset)
  });
  return 'plan?' + p.toString();
}

function updateSessionChrome() {
  if (!sessionInfo.authEnabled) {
    sessionPill.textContent = 'Open local mode';
    sessionPill.className = 'badge badge-muted';
    logoutBtn.classList.add('hidden');
  } else if (!sessionInfo.authenticated) {
    sessionPill.textContent = 'Sign in required';
    sessionPill.className = 'badge badge-warn';
    logoutBtn.classList.add('hidden');
  } else {
    sessionPill.textContent = 'Role: ' + sessionInfo.role;
    sessionPill.className = 'badge';
    logoutBtn.classList.remove('hidden');
  }

  workspacePill.className = 'badge ' + (workspace === 'simulation' ? 'badge-info' : 'badge-muted');
  workspacePill.classList.toggle('hidden', !sessionInfo.authenticated);
  const workspaceText = workspace === 'simulation' ? 'Simulation: synthetic data' : 'Operations: saved records';
  if (workspacePill.textContent !== workspaceText) workspacePill.textContent = workspaceText;

  const showAdminSim = sessionInfo.authenticated && isAdmin();
  workspaceToggle.classList.toggle('hidden', !showAdminSim);
  workspaceToggle.textContent = workspace === 'simulation' ? 'Turn off simulation' : 'Turn on simulation';
  for (const b of simButtons) b.classList.toggle('hidden', !showAdminSim || (b.id === 'reset-db' && workspace !== 'simulation'));
  const signedOut = sessionInfo.authEnabled && !sessionInfo.authenticated;
  viewsNav.classList.toggle('hidden', signedOut);
  workspaceMenu.classList.toggle('hidden', signedOut);
  if (signedOut) setMobileMenu(false);
}

async function load() {
  sessionInfo = await api('auth/status');
  if (!sessionInfo.authenticated || !isAdmin()) workspace = 'operations';
  updateSessionChrome();
  if (sessionInfo.authEnabled && !sessionInfo.authenticated) {
    data = null;
    plan = null;
    auditEntries = [];
    render();
    return;
  }
  const [recRes, planRes, auditRes] = await Promise.all([api('records'), api(planQuery()), api('audit?limit=25')]);
  data = recRes;
  plan = planRes;
  lookupMaps = {
    facilities: new Map((data.records.facilities || []).map(x => [x.code, x.name + ' (' + x.code + ')'])),
    products: new Map((data.records.products || []).map(x => [x.code, x.name + ' (' + x.code + ')']))
  };
  auditEntries = auditRes.entries || [];
  render();
}

function label(group, code) {
  return lookupMaps[group]?.get(code) ?? code;
}

const fb = c => esc(label('facilities', c));
const pb = c => esc(label('products', c));

function renderHeroBadge() {
  if (sessionInfo.authEnabled && !sessionInfo.authenticated) {
    riskBadgeBox.innerHTML = '<div class="risk-label">Access control</div><div class="risk-value">Protected</div><div class="risk-sub">Sign in to view supply data</div>';
    return;
  }
  if (!plan || !data?.records?.facilities?.length) {
    riskBadgeBox.innerHTML = '<div class="risk-label">Workspace status</div><div class="risk-value">Empty DB</div><div class="risk-sub">Load a scenario or import CSV</div>';
    return;
  }
  const d = plan.decisions;
  riskBadgeBox.innerHTML =
    '<div class="risk-label">Network Risk Index</div>' +
    '<div class="risk-value">' + esc(d.riskLevel) + ' · ' + d.riskScore + '/100</div>' +
    '<div class="risk-sub">' + data.records.facilities.length + ' facilities · ' + data.records.products.length + ' medicines</div>';
}

function renderLogin() {
  return panel(
    'Sign in to MedRelay',
    '<p class="muted">This deployment is protected by role-based access keys (Admin, Operator, or Viewer).</p>' +
    '<form id="login-form" class="copilot-form">' +
    '<label class="sr-only" for="login-access-key">Access key</label>' +
    '<input id="login-access-key" name="accessKey" type="password" placeholder="Enter access key…" autocomplete="current-password" required>' +
    '<button type="submit" class="primary">Sign in</button>' +
    '</form>'
  );
}

function renderChart(alert) {
  const before = alert.timeline;
  const after = alert.afterTimeline || before;
  const w = 520;
  const h = 165;
  const padL = 36;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const pol = data.records.policies.find(p => p.facility === alert.facility && p.product === alert.product);
  const reserve = pol ? pol.reserve : 0;
  const maxY = Math.max(10, reserve, ...before.map(r => r.remaining), ...after.map(r => r.remaining));
  const xAt = i => padL + (before.length <= 1 ? 0 : (i / (before.length - 1)) * plotW);
  const yAt = val => padT + plotH - (val / maxY) * plotH;

  const linePath = rows => rows.map((r, i) => (i === 0 ? 'M' : 'L') + xAt(i).toFixed(1) + ',' + yAt(r.remaining).toFixed(1)).join(' ');
  const reserveY = yAt(reserve).toFixed(1);

  return (
    '<div class="chart-wrap">' +
    '<div class="chart-legend">' +
    '<span><span class="legend-dot dot-before"></span>Stock before transfer</span>' +
    '<span><span class="legend-dot dot-after"></span>Stock after proposed transfer</span>' +
    (reserve > 0 ? '<span><span class="legend-dot dot-reserve"></span>Safety reserve (' + reserve + ')</span>' : '') +
    '</div>' +
    '<svg class="chart-svg" viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="Projected stock trajectory">' +
    '<line x1="' + padL + '" y1="' + (padT + plotH) + '" x2="' + (w - padR) + '" y2="' + (padT + plotH) + '" stroke="#cbdcd9" stroke-width="1"/>' +
    '<line x1="' + padL + '" y1="' + padT + '" x2="' + padL + '" y2="' + (padT + plotH) + '" stroke="#cbdcd9" stroke-width="1"/>' +
    (reserve > 0
      ? '<line x1="' + padL + '" y1="' + reserveY + '" x2="' + (w - padR) + '" y2="' + reserveY + '" stroke="#9c5700" stroke-width="1.3" stroke-dasharray="4 4"/>'
      : '') +
    '<path d="' + linePath(before) + '" fill="none" stroke="#c0392b" stroke-width="2.4" stroke-dasharray="5 4"/>' +
    '<path d="' + linePath(after) + '" fill="none" stroke="#076852" stroke-width="2.8"/>' +
    before.map((r, i) => '<circle cx="' + xAt(i).toFixed(1) + '" cy="' + yAt(r.remaining).toFixed(1) + '" r="3" fill="#c0392b"/>').join('') +
    after.map((r, i) => '<circle cx="' + xAt(i).toFixed(1) + '" cy="' + yAt(r.remaining).toFixed(1) + '" r="3" fill="#076852"/>').join('') +
    '<text x="4" y="' + (padT + 10) + '" font-size="11" fill="#4a666b">' + maxY + '</text>' +
    '<text x="4" y="' + (padT + plotH) + '" font-size="11" fill="#4a666b">0</text>' +
    '<text x="' + padL + '" y="' + (h - 6) + '" font-size="11" fill="#4a666b">' + esc(before[0]?.date || '') + '</text>' +
    '<text x="' + (w - padR - 68) + '" y="' + (h - 6) + '" font-size="11" fill="#4a666b">' + esc(before[before.length - 1]?.date || '') + '</text>' +
    '</svg></div>'
  );
}

function renderMatrix() {
  const facilities = data.records.facilities;
  const products = data.records.products;
  const map = new Map(plan.matrix.map(m => [m.facility + '|' + m.product, m]));

  const cols = ['Medicine', ...facilities.map(f => f.name + ' (' + f.code + ')')];
  const rows = products.map(p => {
    const cells = facilities.map(f => {
      const m = map.get(f.code + '|' + p.code);
      if (!m) return '<div class="matrix-cell"><span class="muted">No record</span></div>';
      const cover = m.daysOfCover === null ? 'No demand' : m.daysOfCover >= 99 ? '99+d cover' : m.daysOfCover + 'd cover';
      const moveNote =
        (m.proposedInQty ? '<span class="ok">+' + m.proposedInQty + ' in</span> ' : '') +
        (m.proposedOutQty ? '<span class="muted">-' + m.proposedOutQty + ' out</span> ' : '') +
        (m.inboundQty ? '<span class="muted">PO +' + m.inboundQty + '</span>' : '');
      return (
        '<div class="matrix-cell status-' + esc(m.status) + '">' +
        '<div class="rowtop"><span class="matrix-qty">' + m.onHand + ' units</span><span class="badge">' + esc(statusLabel[m.status] || m.status) + '</span></div>' +
        '<div class="matrix-meta">' + esc(cover) + (m.avgDailyDemand !== null ? ' · ~' + m.avgDailyDemand + '/day' : '') + '</div>' +
        (moveNote ? '<div class="matrix-meta">' + moveNote + '</div>' : '') +
        '</div>'
      );
    });
    return ['<strong>' + esc(p.name) + '</strong><br><small>' + esc(p.code) + ' · ' + esc(p.strength) + ' ' + esc(p.form) + '</small>', ...cells];
  });

  return panel(
    'Cross-facility inventory & risk matrix',
    '<p class="muted">Real-time stock visibility across all healthcare facilities, showing usable unreserved units, days of cover, and planned movements.</p>' +
    table(cols, rows, true)
  );
}

function renderSimBar() {
  const isDefault = sim.days === 14 && sim.demandMultiplier === 1 && sim.transitOffset === 0 && sim.dayOffset === 0;
  return (
    '<section class="sim-bar" aria-label="What-If Supply Chain Simulator">' +
    '<label>Forecast horizon<select id="sim-days">' +
    [7, 14, 21, 30].map(v => '<option value="' + v + '"' + (sim.days === v ? ' selected' : '') + '>' + v + ' days</option>').join('') +
    '</select></label>' +
    '<label>Demand surge / stress<select id="sim-demand">' +
    [[0.8, '0.8x (-20% calm)'], [1, '1.0x (Baseline)'], [1.25, '1.25x (+25% surge)'], [1.5, '1.5x (+50% outbreak)'], [2, '2.0x (+100% crisis)']]
      .map(([v, t]) => '<option value="' + v + '"' + (sim.demandMultiplier === v ? ' selected' : '') + '>' + t + '</option>').join('') +
    '</select></label>' +
    '<label>Transport delay<select id="sim-transit">' +
    [[0, '+0 days (Normal)'], [1, '+1 day delay'], [2, '+2 days delay'], [4, '+4 days disruption']]
      .map(([v, t]) => '<option value="' + v + '"' + (sim.transitOffset === v ? ' selected' : '') + '>' + t + '</option>').join('') +
    '</select></label>' +
    '<label>Future start date<select id="sim-offset">' +
    [[0, 'Today (Day 0)'], [1, '+1 day forward'], [2, '+2 days forward'], [3, '+3 days forward'], [5, '+5 days forward']]
      .map(([v, t]) => '<option value="' + v + '"' + (sim.dayOffset === v ? ' selected' : '') + '>' + t + '</option>').join('') +
    '</select></label>' +
    (isDefault ? '<div class="muted"><small>Baseline planning assumptions</small></div>' : button('Reset simulator', 'reset-sim', 0, 'btn-subtle')) +
    '</section>'
  );
}

function dashboardKpis() {
  const m = plan.decisions.summaryMetrics;
  const items = [
    ['blue', '✚', 'Medicines tracked', data.records.products.length, data.records.facilities.length + ' facilities in this workspace'],
    ['red', '!', 'Projected stockout alerts', m.totalAlerts, 'Next ' + plan.days + ' calendar days'],
    ['amber', '◷', 'Expiring lots', m.expiringLotsCount, 'Within the next 30 days'],
    ['teal', '⇄', 'Suggested transfers', plan.proposals.length, m.unitsPreventedByTransfer + ' unmet units potentially covered']
  ];
  return '<div class="dashboard-kpis" aria-label="Supply overview">' + items.map(([color, icon, title, value, detail]) =>
    '<section class="dashboard-kpi tone-' + color + '"><span class="kpi-icon" aria-hidden="true">' + icon + '</span><div>' +
    '<span class="kpi-label">' + esc(title) + '</span><div class="number">' + esc(value) + '</div><small>' + esc(detail) + '</small></div></section>'
  ).join('') + '</div>';
}

function dashboardOverview() {
  const first = [...plan.alerts].sort((a, b) => a.firstShort.localeCompare(b.firstShort))[0];
  const forecast = first
    ? '<div class="rowtop"><strong>' + pb(first.product) + '</strong><span class="badge badge-crit">' + esc(first.firstShort) + '</span></div>' +
      '<p class="muted">' + fb(first.facility) + ' · Earliest projected stockout</p>' + renderChart(first) +
      button('See all forecasts', 'dashboard-predictions', 0, 'btn-sm')
    : '<p class="muted">No projected stockouts for facility and medicine pairs with demand history.</p>';

  const facilityRows = data.records.facilities.slice(0, 4).map(f => {
    const risks = plan.alerts.filter(a => a.facility === f.code).length;
    const hasDemand = plan.matrix.some(x => x.facility === f.code && x.avgDailyDemand !== null && x.avgDailyDemand !== undefined);
    const note = risks ? risks + ' projected stockout alert' + (risks === 1 ? '' : 's') : hasDemand ? 'No projected stockout alerts' : 'Needs demand history';
    return '<li><span class="facility-dot ' + (risks ? 'dot-red' : hasDemand ? 'dot-teal' : 'dot-neutral') + '" aria-hidden="true"></span>' +
      '<div><strong>' + esc(f.name) + '</strong><small>' + esc(note) + '</small></div></li>';
  }).join('');
  const facilities = '<ul class="facility-list">' + facilityRows + '</ul>' + button('View inventory matrix', 'records', 0, 'btn-sm');

  const actionRow = (tone, name, detail, label, action) =>
    '<article class="action-row action-' + tone + '"><strong>' + esc(name) + '</strong><small>' + esc(detail) + '</small>' +
    button(label, action, 0, 'btn-sm') + '</article>';
  const m = plan.decisions.summaryMetrics;
  const actions = (plan.proposals.length
    ? actionRow('teal', 'Review proposed transfers', plan.proposals.length + ' available · ' + m.unitsPreventedByTransfer + ' unmet units potentially covered', 'Review transfers', 'dashboard-transfers')
    : '') + (m.urgentProcurementCount || m.expiringLotsCount
    ? actionRow('amber', 'Review expiry and reorders', m.expiringLotsCount + ' expiring lots · ' + m.urgentProcurementCount + ' urgent reorders', 'Review recommendations', 'dashboard-procurement')
    : '') + (first
    ? '<p class="risk-link">' + button('Review earliest shortage', 'dashboard-predictions', 0, 'btn-sm') + '</p>'
    : '');
  return '<div class="dashboard-overview">' + panel('Stockout forecast', forecast) + panel('Facility inventory overview', facilities) +
    panel('Recommended actions', actions || '<p class="muted">No transfer, expiry, or urgent reorder actions in the current plan.</p>') + '</div>';
}

function intelligence() {
  if (!data.records.facilities.length || !data.records.products.length) {
    return dashboardKpis() + panel(
      'Get started with MedRelay',
      '<p>Your supply database is currently empty. ' +
      (isAdmin() ? 'Load one of the built-in healthcare simulations below or import CSV data under <strong>Inventory</strong>.' : 'Ask an administrator to load data or import CSV inventory.') +
      '</p>' +
      '<div class="actions">' +
      (isAdmin() ? button('Load 3-Facility Scenario (Medicine X / Y / Z)', 'load-three', 0, 'primary') + ' ' + button('Load Regional 5-Hospital Network', 'load-regional', 0, 'btn-subtle') + ' ' : '') +
      button('Open inventory', 'records', 0) +
      '</div>'
    );
  }
  return dashboardKpis() + dashboardOverview();
}

function decisionReport() {
  const briefsHtml = plan.decisions.briefs.length
    ? plan.decisions.briefs.map(b =>
      '<article class="brief-card sev-' + esc(b.severity) + '">' +
      '<div class="rowtop"><h3>' + esc(b.title) + '</h3><span class="badge ' + (b.severity === 'high' ? 'badge-crit' : 'badge-warn') + '">' + esc(b.severity.toUpperCase()) + '</span></div>' +
      '<div class="brief-grid">' +
      '<div><strong>Why it occurs:</strong> ' + esc(b.why) + '</div>' +
      '<div><strong>Facility &amp; donor scan:</strong> ' + esc(b.affected) + '</div>' +
      '<div><strong>Recommended action:</strong> ' + esc(b.action) + '</div>' +
      '<div class="ok"><strong>Expected impact:</strong> ' + esc(b.impact) + '</div>' +
      '</div></article>'
    ).join('')
    : '<p class="ok">No active shortage or expiry wastage risks detected under current simulation settings.</p>';

  return panel(
    'Decision Support & Supply Q&A',
    '<p><strong>Executive assessment:</strong> ' + esc(plan.decisions.headline) + '</p>' +
    '<p class="muted">Answers are based on inventory records and planning rules for this workspace.</p>' +
    '<div class="chip-row">' +
    ['Why is a shortage happening?', 'Which batches are expiring soon?', 'What should we procure today?', 'Summarize transfer proposals']
      .map((q, i) => '<button type="button" class="chip" data-action="ask-chip" data-index="' + i + '" data-question="' + esc(q) + '">' + esc(q) + '</button>').join('') +
    '</div>' +
    '<form id="copilot-form" class="copilot-form">' +
    '<label class="question-field" for="supply-question">Supply question<input id="supply-question" name="question" type="text" placeholder="Ask about a facility, medicine, expiry lot, or transfer decision…" maxlength="240" required></label>' +
    '<button type="submit" class="primary">Check inventory data</button>' +
    '</form>' +
    (copilotAnswer ? '<div class="copilot-reply">' + esc(copilotAnswer.answer) + '</div>' : '') +
    briefsHtml
  );
}

function predictions() {
  const forecastsPanel = panel(
    'Predictive stockout forecasts',
    '<p class="muted">Horizon: ' + plan.days + ' calendar days from ' + esc(plan.start) + ' (UTC). Demand multiplier: ' + plan.simulation.demandMultiplier + 'x; transit offset: +' + plan.simulation.transitOffset + 'd.</p>' +
    (plan.alerts.length
      ? plan.alerts.map(a =>
        '<article class="subpanel">' +
        '<div class="rowtop"><h3>' + pb(a.product) + ' at ' + fb(a.facility) + '</h3><span class="badge badge-crit">First short: ' + esc(a.firstShort) + '</span></div>' +
        '<p><strong>' + a.unmet + ' unmet units projected</strong> across ' + plan.days + ' days (' + a.onHand + ' usable unreserved units on hand; ~' + a.avgDailyDemand + '/day via ' + esc(a.method) + ' from ' + a.observations + ' obs). ' +
        (a.remainingAfterProposal !== undefined ? '<span class="' + (a.remainingAfterProposal === 0 ? 'ok' : 'warn') + '">' + a.remainingAfterProposal + ' unmet units remain after proposed transfers.</span>' : '') +
        '</p>' +
        (a.backtest ? '<p class="muted">7-day holdout MAE: moving average ' + a.backtest.movingAverageMAE.toFixed(2) + ', weekday model ' + a.backtest.weekdayMAE.toFixed(2) + (a.backtest.trainedMAE === null || a.backtest.trainedMAE === undefined ? '' : ', trained model ' + a.backtest.trainedMAE.toFixed(2)) + ' units.</p>' : '') +
        renderChart(a) +
        (a.evaluatedDonors?.length
          ? '<div class="donor-list">' + a.evaluatedDonors.map(d =>
            '<span class="donor-pill ' + (d.eligible ? 'eligible' : '') + '"><strong>' + esc(d.facility) + '</strong>: ' + esc(d.reason) + '</span>'
          ).join('') + '</div>'
          : '') +
        (a.procurement
          ? '<p><strong>Procurement fallback:</strong> ' + a.procurement.quantity + ' units for post-lead-time gap (ETA ' + esc(a.procurement.arrival) + '). ' + a.procurement.uncovered + ' units remain uncovered before supplier delivery.</p>'
          : '<p class="muted">Add a reserve and lead-time policy for procurement guidance.</p>') +
        '<details><summary>Daily projection table</summary>' +
        table(
          ['Date', 'Demand', 'Unmet before', 'Unmet after transfer', 'End stock before', 'End stock after'],
          a.timeline.map((x, i) => [
            esc(x.date),
            x.demand,
            x.unmet,
            a.afterTimeline?.[i]?.unmet ?? x.unmet,
            x.remaining,
            a.afterTimeline?.[i]?.remaining ?? x.remaining
          ])
        ) +
        '</details></article>'
      ).join('')
      : '<p>No projected shortages among facility–medicine pairs with demand history.</p>')
  );

  const previewNotice = plan.simulation.readOnly === undefined && isWhatIf()
    ? '<p class="warn">Restart the MedRelay server to apply the updated what-if calculations. Restarting clears the temporary simulation only.</p>'
    : plan.simulation.dayOffset > 0
    ? '<p class="muted">Starting stock is projected using expected demand and scheduled arrivals between today and the preview date. Pairs without enough demand history cannot project consumption.</p>' : '';
  const missingHistory = plan.unforecast.length
    ? panel('Needs demand history', '<p>These facility and medicine pairs do not have enough recent demand history to forecast.</p><ul>' +
      plan.unforecast.map(x => '<li>' + fb(x.facility) + ' / ' + pb(x.product) + '</li>').join('') + '</ul>') : '';
  return renderSimBar() + previewNotice + forecastsPanel + missingHistory;
}

const isWhatIf = () => sim.days !== 14 || sim.demandMultiplier !== 1 || sim.transitOffset !== 0 || sim.dayOffset !== 0;

function transfers() {
  const preview = plan.simulation.readOnly ?? isWhatIf();
  const canOperate = isOperator() && !preview;
  const propHtml = plan.proposals.length
    ? plan.proposals.map((p, i) =>
      '<article class="proposal-card">' +
      '<div class="rowtop"><h3>' + fb(p.from) + ' → ' + fb(p.to) + '</h3><span class="badge">Arrives ' + esc(p.arrival) + ' (' + p.transitDays + 'd transit)</span></div>' +
      '<p><strong>' + p.quantity + ' units</strong> of ' + pb(p.product) + ' · Lot <code>' + esc(p.lot) + '</code> · Expires ' + esc(p.expiry) + '</p>' +
      '<p class="muted">Prevents <strong>' + p.prevented + '</strong> unmet units and avoids <strong>' + p.savedExpiry + '</strong> projected expiries. Donor keeps at least <strong>' + p.donorMinimum + '</strong> units (safety reserve: ' + p.reserve + ').</p>' +
      '<div class="actions">' +
      (canOperate ? button('Approve & reserve stock', 'approve', i, 'primary') : '') +
      (preview ? '' : button('Authorization slip', 'slip-proposal', i, 'btn-subtle')) +
      '</div></article>'
    ).join('')
    : '<p>No eligible transfer proposals under the current simulation settings. Check routes, transit times, demand history, or donor reserves.</p>';

  const histRows = data.records.transfers.map((t, i) => [
    fb(t.from),
    fb(t.to),
    pb(t.product),
    esc(t.lot),
    t.quantity,
    esc(t.arrival),
    '<span class="badge ' + (t.status === 'received' ? '' : t.status === 'cancelled' ? 'badge-muted' : 'badge-info') + '">' + esc(t.status) + '</span>',
    (canOperate && t.status === 'approved'
      ? button('Record receipt', 'receive', i, 'primary btn-sm') + ' ' + button('Cancel', 'cancel', i, 'btn-sm') + ' '
      : '') + button('Slip', 'slip-transfer', i, 'btn-subtle btn-sm')
  ]);

  return (
    panel(
      'Smart redistribution proposals',
      (preview ? '<p class="muted">What-if preview is read-only. Return to baseline assumptions to approve or update a transfer.</p>' + button('Return to baseline', 'reset-sim', 0, 'btn-subtle')
        : '<p class="muted">Approving reserves the donor batch. Recording receipt updates inventory records for both facilities.</p>') + propHtml
    ) +
    panel(
      'Transfer reservations & history',
      data.records.transfers.length
        ? table(['From', 'To', 'Medicine', 'Lot', 'Units', 'Arrival', 'Status', 'Actions'], histRows)
        : '<p>No approved or completed transfers yet.</p>'
    )
  );
}

function procurement() {
  const expiryHtml = plan.expiry.length
    ? table(
      ['Facility', 'Medicine', 'Lot', 'Expiry', 'Days left', 'Unreserved', '30d waste (before → after)', 'Severity', 'Recommended action'],
      plan.expiry.map(x => [
        fb(x.facility),
        pb(x.product),
        '<code>' + esc(x.lot) + '</code>',
        esc(x.expiry),
        x.daysToExpiry < 0 ? 'Expired' : x.daysToExpiry + 'd',
        x.quantity,
        (x.projectedWaste ?? '—') + ' → ' + (x.wasteAfterProposals ?? '—'),
        '<span class="badge ' + (x.severity === 'expired' || x.severity === 'critical' ? 'badge-crit' : x.severity === 'warning' ? 'badge-warn' : 'badge-info') + '">' + esc(x.severity) + '</span>',
        esc(x.recommendedAction)
      ])
    )
    : '<p>No unreserved batches expiring within the next 30 days or already expired.</p>';

  const procHtml = plan.procurementPlan.length
    ? table(
      ['Facility', 'Medicine', 'On hand', 'Inbound', 'Proposed in', 'Daily demand', 'Cover', 'Reorder pt', 'Lead time', 'Order by', 'Order qty', 'Uncovered gap', 'Urgency'],
      plan.procurementPlan.map(p => [
        fb(p.facility),
        pb(p.product),
        p.onHand,
        p.inboundQty,
        p.proposedInQty,
        p.avgDailyDemand,
        p.daysOfCover + 'd',
        p.reorderPoint,
        p.leadDays + 'd',
        esc(p.orderByDate),
        '<strong>' + p.recommendedQty + '</strong>',
        p.uncoveredGap ? '<span class="warn">' + p.uncoveredGap + '</span>' : '0',
        '<span class="badge ' + (p.urgency === 'critical' ? 'badge-crit' : p.urgency === 'order-now' ? 'badge-warn' : p.urgency === 'upcoming' ? 'badge-info' : '') + '">' + esc(p.urgency) + '</span>'
      ])
    )
    : '<p>Add reserve &amp; lead-time policies and 3+ recent demand observations to generate procurement plans.</p>';

  return (
    panel('Medicine expiry intelligence (30-day watch)', expiryHtml) +
    panel('Intelligent procurement planning', '<p class="muted">Calculates reorder points, order-by dates, and suggested purchase quantities accounting for safety reserves, supplier lead times, confirmed POs, and proposed inter-facility transfers.</p>' + procHtml) +
    (plan.overdue.length
      ? panel('Overdue receipts excluded from on-hand stock', '<p>Confirm arrival before counting these shipments. ' + button('Manage incoming orders', 'incoming-orders', 0, 'btn-sm') + '</p><ul>' + plan.overdue.map(x => '<li><code>' + esc(x.ref) + '</code> · ' + fb(x.facility) + ' (' + pb(x.product) + ', ' + x.quantity + ' units) · expected ' + esc(x.arrival) + '</li>').join('') + '</ul>')
      : '')
  );
}

function records() {
  const fields = data.kinds[kind];
  const rows = data.records[kind];
  const canOperate = isOperator();
  const canAdmin = isAdmin();

  const input = k => {
    const lookup = ['facility', 'from', 'to'].includes(k) ? 'facilities' : k === 'product' ? 'products' : null;
    if (lookup) {
      return '<select name="' + k + '" required><option value="">Select ' + k + '</option>' +
        data.records[lookup].map(x => '<option value="' + esc(x.code) + '">' + esc(x.name) + ' (' + esc(x.code) + ')</option>').join('') +
        '</select>';
    }
    const type = ['expiry', 'arrival', 'date'].includes(k) ? 'date' : ['quantity', 'days', 'reserve', 'leadDays'].includes(k) ? 'number' : 'text';
    return '<input name="' + k + '" type="' + type + '" required ' + (type === 'number' ? 'min="0" step="1"' : 'maxlength="120"') + '>';
  };

  const formsHtml = canOperate
    ? '<div class="grid-2">' +
      panel(
        'Add or update a record',
        '<form id="record"><div class="fields">' + fields.map(k => '<label>' + esc(k) + input(k) + '</label>').join('') + '</div>' +
        '<button type="submit" class="primary">Save record</button></form><p class="muted">Saving an existing key updates that record.</p>'
      ) +
      panel(
        'Import CSV',
        '<p>Expected header: <code>' + fields.join(',') + '</code></p>' +
        '<form id="import"><label>Choose a CSV file<input name="file" type="file" accept=".csv,text/csv" required></label>' +
        '<div class="actions"><button type="submit" class="primary">Import records</button>' + button('Download CSV template', 'template', 0) + '</div></form>'
      ) +
      '</div>'
    : '<p class="muted">Signed in as Viewer (read-only). Operator or Admin role required to edit or import inventory data.</p>';

  return (
    (data.records.facilities.length && data.records.products.length ? renderMatrix() : '') +
    panel(
      'Inventory records',
      '<label for="kind">Record type</label><select id="kind">' +
      Object.entries(labels).map(([k, l]) => '<option value="' + k + '"' + (kind === k ? ' selected' : '') + '>' + esc(l) + '</option>').join('') +
      '</select><p class="muted">' + esc(examples[kind]) + '</p>'
    ) +
    formsHtml +
    panel(
      'Saved records (' + rows.length + ')',
      rows.length
        ? table(
          [...fields, ...(canOperate ? ['Actions'] : [])],
          rows.map((r, i) => [
            ...fields.map(k => esc(r[k])),
            ...(canOperate
              ? ['<div class="actions">' +
                button('Edit', 'edit', i, 'btn-sm') +
                (kind === 'inbound' ? button('Receive PO', 'receive-order', i, 'primary btn-sm') : '') +
                (canAdmin ? button('Delete', 'delete-record', i, 'btn-danger') : '') +
                '</div>']
              : [])
          ])
        )
        : '<p>No records saved for this table yet.</p>'
    )
  );
}

function backupSettings() {
  return isAdmin() && workspace === 'operations'
    ? panel(
      'Database backup & restore',
      '<p class="muted">Export or restore the complete SQLite inventory state as JSON.</p>' +
      '<div class="actions">' + button('Download JSON backup', 'download-backup', 0, 'btn-subtle') + '</div>' +
      '<form id="restore-form" class="copilot-form"><label>Restore from JSON backup<input name="backup" type="file" accept=".json,application/json" required></label>' +
      '<button type="submit" class="btn-danger">Restore backup</button></form>'
    )
    : '';
}

function auditReport() {
  return panel(
    'Audit trail (recent 25 actions)',
    auditEntries.length
      ? table(['Timestamp (UTC)', 'Actor', 'Role', 'Action', 'Detail'], auditEntries.map(e => [esc(e.ts), esc(e.actor), esc(e.role), '<code>' + esc(e.action) + '</code>', esc(e.detail)]))
      : '<p class="muted">No audit events recorded yet.</p>'
  );
}

function reports() {
  const m = plan.decisions.summaryMetrics;
  const summary = '<section class="panel report-summary"><h2>Supply planning summary</h2>' +
    '<p>Forecast from ' + esc(plan.start) + ' for ' + esc(plan.days) + ' days (UTC) · ' +
    (workspace === 'simulation' ? 'Simulation data' : 'Operations data') + '</p>' +
    '<p>' + esc(plan.decisions.headline) + '</p>' +
    '<dl><dt>Projected stockout alerts</dt><dd>' + esc(m.totalAlerts) + '</dd>' +
    '<dt>Unmet units potentially covered by transfers</dt><dd>' + esc(m.unitsPreventedByTransfer) + '</dd>' +
    '<dt>Unmet units remaining after proposed transfers</dt><dd>' + esc(m.remainingUncoveredUnits) + '</dd>' +
    '<dt>Expiring lots within 30 days</dt><dd>' + esc(m.expiringLotsCount) + '</dd></dl>' +
    button('Print summary', 'print-report', 0, 'btn-subtle') + '</section>';
  return summary + decisionReport() + auditReport();
}

function settings() {
  const scenarioActions = isAdmin()
    ? '<div class="actions">' + button(workspace === 'simulation' ? 'Turn off simulation' : 'Turn on simulation', 'settings-workspace', 0) +
      button('Load 3-Facility preset', 'load-three', 0) + button('Load Regional preset', 'load-regional', 0) +
      (workspace === 'simulation' ? button('Clear simulation records', 'settings-reset', 0, 'btn-danger') : '') + '</div>'
    : '<p class="muted">Simulation controls are available to admins only.</p>';
  return panel('Simulation workspace',
    '<p>Presets load into a temporary workspace without changing operational inventory. Simulation records are cleared when the server restarts.</p>' + scenarioActions) +
    backupSettings();
}


function openSlip(item, isApproved) {
  slipBody.innerHTML =
    '<div class="rowtop"><h2 id="slip-title">' + (workspace === 'simulation' ? 'SIMULATION ONLY: Not a transfer authorization' : 'MedRelay Transfer Authorization Slip') + '</h2><span class="badge">' + esc(isApproved ? item.status.toUpperCase() : 'PROPOSAL') + '</span></div>' +
    '<p class="muted">Generated ' + esc(plan.start) + ' · Decision-support transfer record for authorized pharmacy &amp; logistics personnel.</p>' +
    '<div class="subpanel">' +
    '<p><strong>Source facility (Donor):</strong> ' + fb(item.from) + '</p>' +
    '<p><strong>Destination facility (Receiver):</strong> ' + fb(item.to) + '</p>' +
    '<p><strong>Medicine:</strong> ' + pb(item.product) + '</p>' +
    '<p><strong>Lot / Batch:</strong> <code>' + esc(item.lot) + '</code> (Expires ' + esc(item.expiry) + ')</p>' +
    '<p><strong>Quantity to transfer:</strong> <strong>' + item.quantity + ' units</strong></p>' +
    '<p><strong>Estimated arrival:</strong> ' + esc(item.arrival) + '</p>' +
    '<p><strong>Safety &amp; impact check:</strong> Prevents ' + item.prevented + ' unmet units, avoids ' + item.savedExpiry + ' expiring units, donor maintains >= ' + item.donorMinimum + ' units (policy reserve: ' + item.reserve + ').</p>' +
    (item.id ? '<p><strong>Transfer ID:</strong> <code>' + esc(item.id) + '</code></p>' : '') +
    '</div>' +
    '<div class="actions">' +
    button('Print slip', 'print-slip', 0, 'primary') +
    button('Close', 'close-slip', 0) +
    '</div>';
  slipDialog.showModal();
}

function render() {
  renderHeroBadge();
  const signedIn = sessionInfo.authenticated;
  document.querySelector('#hero').classList.toggle('hidden', signedIn && mode !== 'intelligence');
  document.querySelector('#section-heading').classList.toggle('hidden', !signedIn || mode === 'intelligence');
  document.querySelector('#section-title').textContent = sectionLabels[mode][0];
  document.querySelector('#section-subtitle').textContent = sectionLabels[mode][1];
  if (sessionInfo.authEnabled && !sessionInfo.authenticated) {
    content.innerHTML = renderLogin();
  } else if (!data || !plan) {
    content.innerHTML = '<p>Workspace data is not loaded.</p>';
  } else {
    content.innerHTML = ({
      intelligence, records, predictions, transfers, procurement, reports, settings
    })[mode]();
  }
  content.setAttribute('aria-busy', 'false');
  for (const b of document.querySelectorAll('[data-view]')) {
    b.setAttribute('aria-pressed', String(b.dataset.view === mode));
  }
}

async function run(fn, message) {
  if (busy) return;
  busy = true;
  content.setAttribute('aria-busy', 'true');
  notice.className = '';
  notice.textContent = 'Processing…';
  try {
    const result = await fn();
    await load();
    notice.textContent = typeof message === 'function' ? message(result) : message;
  } catch (e) {
    notice.textContent = e.message;
    notice.className = 'warn';
  } finally {
    busy = false;
    content.setAttribute('aria-busy', 'false');
  }
}

function navigate(next, focusHeading = false) {
  mode = next;
  render();
  window.scrollTo(0, 0);
  if (focusHeading) {
    document.querySelector(next === 'intelligence' ? '#main' : '#section-title').focus();
  }
}

document.querySelector('#views').addEventListener('click', e => {
  const v = e.target.closest('[data-view]');
  if (v && data && !busy) {
    const isMobile = workspaceMenu.getClientRects().length > 0;
    setMobileMenu(false);
    navigate(v.dataset.view, isMobile);
  }
});

function selectWorkspace(target) {
  workspace = target;
  data = null;
  plan = null;
  auditEntries = [];
  copilotAnswer = null;
  if (mode !== 'settings') mode = 'intelligence';
  sim = { days: 14, demandMultiplier: 1, transitOffset: 0, dayOffset: 0 };
  updateSessionChrome();
  render();
  content.setAttribute('aria-busy', 'true');
}

workspaceToggle.addEventListener('click', () => {
  void run(() => selectWorkspace(workspace === 'simulation' ? 'operations' : 'simulation'),
    () => workspace === 'simulation' ? 'Simulation turned on. Operational inventory is unchanged.' : 'Simulation turned off. Viewing operational inventory.');
});

function loadPreset(scenario, name) {
  void run(async () => {
    await api('simulate/load', { scenario }, 'simulation');
    selectWorkspace('simulation');
  }, 'Loaded ' + name + ' in simulation only.');
}

document.querySelector('#load-three').addEventListener('click', () => loadPreset('three-facility', '3-Facility Scenario'));
document.querySelector('#load-regional').addEventListener('click', () => loadPreset('regional-network', 'Regional Network'));
document.querySelector('#reset-db').addEventListener('click', () => {
  if (workspace !== 'simulation' || busy || !window.confirm('Clear all simulation records? Operational inventory will not change.')) return;
  void run(async () => {
    await api('simulate/reset', {});
    selectWorkspace('simulation');
  }, 'Simulation cleared. Operational inventory is unchanged.');
});

logoutBtn.addEventListener('click', () => {
  copilotAnswer = null;
  void run(() => api('auth/logout', {}), 'Signed out.');
});

content.addEventListener('change', e => {
  if (busy) return;
  if (e.target.id === 'kind') {
    kind = e.target.value;
    render();
  } else if (['sim-days', 'sim-demand', 'sim-transit', 'sim-offset'].includes(e.target.id)) {
    sim.days = Number(document.querySelector('#sim-days').value);
    sim.demandMultiplier = Number(document.querySelector('#sim-demand').value);
    sim.transitOffset = Number(document.querySelector('#sim-transit').value);
    sim.dayOffset = Number(document.querySelector('#sim-offset').value);
    void run(() => Promise.resolve(), 'Simulation updated.');
  }
});

content.addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target;
  const formData = new FormData(form);
  if (form.id === 'login-form') {
    void run(() => api('auth/login', { accessKey: formData.get('accessKey') }), r => 'Signed in as ' + r.role + '.');
  } else if (form.id === 'record') {
    const selected = kind;
    void run(() => api('record', { kind: selected, record: Object.fromEntries(formData) }), 'Record saved.');
  } else if (form.id === 'import') {
    const selected = kind;
    void run(async () => {
      const file = formData.get('file');
      if (file.size > 1000000) throw new Error('CSV must be under 1 MB.');
      return api('import', { kind: selected, csv: await file.text() });
    }, r => r.saved + ' records imported.');
  } else if (form.id === 'restore-form') {
    void run(async () => {
      const file = formData.get('backup');
      if (file.size > 1000000) throw new Error('Backup JSON must be under 1 MB.');
      const payload = JSON.parse(await file.text());
      return api('backup/restore', payload);
    }, r => r.restored + ' records restored.');
  } else if (form.id === 'copilot-form') {
    const question = formData.get('question');
    void run(async () => {
      copilotAnswer = await api('ask', { question, ...sim });
    }, 'Inventory answer updated.');
  }
});

content.addEventListener('click', e => {
  const b = e.target.closest('[data-action]');
  if (!b || busy) return;
  const i = Number(b.dataset.index);
  const action = b.dataset.action;

  const destination = {
    'dashboard-transfers': 'transfers', 'dashboard-procurement': 'procurement',
    'dashboard-predictions': 'predictions', 'records': 'records', 'incoming-orders': 'records'
  }[action];
  if (destination) {
    if (action === 'incoming-orders') kind = 'inbound';
    navigate(destination, true);
    return;
  }
  if (action === 'print-report') { window.print(); return; }
  if (action === 'settings-workspace') { workspaceToggle.click(); return; }
  if (action === 'settings-reset') { document.querySelector('#reset-db').click(); return; }
  if (action === 'load-three') { document.querySelector('#load-three').click(); return; }
  if (action === 'load-regional') { document.querySelector('#load-regional').click(); return; }
  if (action === 'download-backup') { window.location.assign('/api/backup'); return; }
  if (action === 'reset-sim') {
    sim = { days: 14, demandMultiplier: 1, transitOffset: 0, dayOffset: 0 };
    void run(() => Promise.resolve(), 'Simulator reset to baseline.');
    return;
  }
  if (action === 'ask-chip') {
    const question = b.dataset.question;
    void run(async () => {
      copilotAnswer = await api('ask', { question, ...sim });
    }, 'Inventory answer updated.');
    return;
  }
  if (action === 'edit') {
    const form = document.querySelector('#record');
    for (const [k, v] of Object.entries(data.records[kind][i])) form.elements.namedItem(k).value = v;
    form.querySelector('input,select')?.focus();
    return;
  }
  if (action === 'delete-record') {
    const selected = kind;
    const record = data.records[selected][i];
    void run(() => api('record/delete', { kind: selected, record }), 'Record deleted.');
    return;
  }
  if (action === 'template') {
    const url = URL.createObjectURL(new Blob([data.kinds[kind].join(',') + '\n'], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = kind + '.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (action === 'slip-proposal') { openSlip(plan.proposals[i], false); return; }
  if (action === 'slip-transfer') { openSlip(data.records.transfers[i], true); return; }
  if (action === 'approve' && !(plan.simulation.readOnly ?? isWhatIf())) void run(() => api('transfer/approve' + planQuery().slice(4), plan.proposals[i]), 'Transfer approved and donor batch reserved.');
  if (action === 'receive' || action === 'cancel') {
    void run(
      () => api('transfer/' + action, { id: data.records.transfers[i].id }),
      action === 'receive' ? 'Transfer receipt recorded.' : 'Reservation cancelled.'
    );
  }
  if (action === 'receive-order') void run(() => api('inbound/receive', { ref: data.records.inbound[i].ref }), 'Incoming supplier order received into inventory.');
});

slipBody.addEventListener('click', e => {
  const b = e.target.closest('[data-action]');
  if (!b) return;
  if (b.dataset.action === 'close-slip') slipDialog.close();
  if (b.dataset.action === 'print-slip') window.print();
});

load().catch(e => {
  notice.textContent = e.message;
  notice.className = 'warn';
  content.setAttribute('aria-busy', 'false');
});
