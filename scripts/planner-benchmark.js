'use strict';

const { performance } = require('node:perf_hooks');
const { openStore } = require('../src/data');
const { analyze } = require('../src/planner');
const { loadScenario } = require('../src/scenarios');

const START = '2026-12-05';

function fixture(scenario, copies = 1) {
  const store = openStore(':memory:');
  try {
    loadScenario(store, scenario, START);
    const snapshot = store.snapshot();
    if (copies === 1) return snapshot;

    // Replicate the network with unique facility IDs and the same medicine catalog.
    // This increases planning work without inventing cross-network routes.
    const dataset = { products: snapshot.products };
    for (const [kind, rows] of Object.entries(snapshot)) {
      if (kind === 'products') continue;
      dataset[kind] = [];
      for (let i = 0; i < copies; i++) {
        for (const row of rows) {
          const record = { ...row };
          for (const field of ['facility', 'from', 'to', 'ref', 'id']) {
            if (typeof record[field] === 'string') record[field] = i + '-' + record[field];
          }
          if (kind === 'facilities') record.code = i + '-' + record.code;
          dataset[kind].push(record);
        }
      }
    }
    return dataset;
  } finally {
    store.db.close();
  }
}

function measure(run, snapshot, iterations = 7) {
  run(snapshot, START);
  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    run(snapshot, START);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return Number(times[Math.floor(times.length / 2)].toFixed(1));
}

if (require.main === module) {
  for (const [scenario, copies] of [['three-facility', 1], ['regional-network', 1], ['regional-network', 5]]) {
    const snapshot = fixture(scenario, copies);
    console.log(JSON.stringify({
      scenario, facilities: snapshot.facilities.length, demandRows: snapshot.demand.length,
      iterations: 7, medianMs: measure(analyze, snapshot)
    }));
  }
}

module.exports = { fixture, START };
