"use strict";
const { openStore, plus } = require('../src/data');
const { forecast } = require('../src/planner');
const { loadScenario } = require('../src/scenarios');
const { trainDemandModel } = require('../src/demand-model');

const total = xs => xs.reduce((a, b) => a + b, 0);
const firstShort = (series, stock) => series.findIndex(q => (stock -= q) < 0);
const avg = (x, n) => n ? Number((x / n).toFixed(3)) : null;
const end = '2026-12-05';
const holdoutStart = plus(end, -7);

function benchmark(title, series) {
  const summaries = ['Legacy selector', 'Trained model', 'Updated selector'].map(model =>
    ({ model, selectedTrained: 0, absoluteError: 0, days: 0, cases: 0, hits: 0, missed: 0, falseAlarms: 0, noAlert: 0, lead: 0, dateError: 0 }));
  let seriesCount = 0;
  for (const rows of series) {
    const train = rows.filter(r => r.date < holdoutStart).sort((a, b) => a.date.localeCompare(b.date));
    const test = rows.filter(r => r.date >= holdoutStart && r.date < end).sort((a, b) => a.date.localeCompare(b.date));
    if (train.length < 28 || test.length !== 7 || test.some((r, i) => r.date !== plus(holdoutStart, i))) continue;
    const legacy = forecast(train, holdoutStart, { useTrained: false });
    const selected = forecast(train, holdoutStart);
    if (!legacy || !selected) continue;
    const predictors = [legacy.predict, trainDemandModel(train), selected.predict];
    const actual = test.map(r => r.quantity);
    const mean = total(train.slice(-14).map(r => r.quantity)) / 14;
    const budgets = [3, 6, 7, 8].map(d => Math.round(mean * d));
    seriesCount++;
    for (let i = 0; i < summaries.length; i++) {
      const s = summaries[i];
      if (i === 1 || (i === 2 && selected.method === 'Regularized trend and weekday model')) s.selectedTrained++;
      const predictions = test.map(r => predictors[i](r.date));
      s.absoluteError += total(predictions.map((v, j) => Math.abs(v - actual[j])));
      s.days += test.length;
      for (const stock of budgets) {
        s.cases++;
        const observed = firstShort(actual, stock);
        const predicted = firstShort(predictions, stock);
        if (observed < 0 && predicted < 0) s.noAlert++;
        else if (observed < 0) s.falseAlarms++;
        else if (predicted < 0) s.missed++;
        else {
          s.hits++;
          // Alerts are raised at the origin. Lead is days until observed shortfall.
          s.lead += observed;
          s.dateError += Math.abs(predicted - observed);
        }
      }
    }
  }
  if (!seriesCount) throw new Error('No complete benchmark series');
  return { title, seriesCount, models: summaries.map(s => ({
    model: s.model, selectedTrained: s.selectedTrained, demandMAE: avg(s.absoluteError, s.days), cases: s.cases,
    hits: s.hits, missed: s.missed, falseAlarms: s.falseAlarms, noAlert: s.noAlert,
    averageWarningLeadDaysOnHits: avg(s.lead, s.hits),
    averageStockoutDateErrorDaysOnHits: avg(s.dateError, s.hits)
  })) };
}

const bundled = [];
const store = openStore(':memory:');
try {
  for (const scenario of ['three-facility', 'regional-network']) {
    loadScenario(store, scenario, end);
    const bySeries = new Map();
    for (const r of store.snapshot().demand) {
      const key = r.facility + '|' + r.product;
      if (!bySeries.has(key)) bySeries.set(key, []);
      bySeries.get(key).push(r);
    }
    bundled.push(...bySeries.values());
  }
} finally { store.db.close(); }

// Separate stress fixtures, not submissions of real facility demand.
// Fixed slopes, weekday patterns and bounded noise, including flat controls.
const stress = Array.from({ length: 12 }, (_, series) => {
  const slope = [0.35, 0.8, -0.35, -0.65, 0, 0][series % 6];
  return Array.from({ length: 56 }, (_, i) => ({
    date: plus(end, i - 56),
    quantity: Math.max(0, Math.round(47 + series + slope * i +
      [0, -2, 0, 3, 0, -3, 1][(i + series) % 7] + ((i * 13 + series * 7) % 5 - 2)))
  }));
});

console.log(JSON.stringify({
  data: 'Synthetic only. Four historical-demand-derived starting-stock budgets per series. No arrivals, expiry or transfers in these stockout metrics.',
  holdoutStart, holdoutDays: 7,
  suites: [benchmark('Bundled scenarios', bundled), benchmark('Trend and flat stress fixtures', stress)]
}, null, 2));

