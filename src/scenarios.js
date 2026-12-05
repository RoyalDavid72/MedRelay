"use strict";
const { plus } = require('./data');

function seedDemand(store, facility, product, start, pattern, days = 35) {
  for (let i = 1; i <= days; i++) {
    const d = plus(start, -i);
    const dow = new Date(d + 'T00:00:00Z').getUTCDay();
    const qty = Array.isArray(pattern) ? pattern[dow] : pattern;
    store.save('demand', { facility, product, date: d, quantity: qty });
  }
}

function clearStore(store) {
  store.transaction(() => {
    store.db.exec('DELETE FROM records');
  });
}

function loadScenario(store, scenarioId, start) {
  if (scenarioId !== 'three-facility' && scenarioId !== 'regional-network') {
    const err = new Error('Unknown scenario: ' + scenarioId);
    err.status = 400;
    throw err;
  }

  store.transaction(() => {
    store.db.exec('DELETE FROM records');

    if (scenarioId === 'three-facility') {
      const facilities = [
        { code: 'FAC-A', name: 'Facility A · District Hospital' },
        { code: 'FAC-B', name: 'Facility B · Regional Hub' },
        { code: 'FAC-C', name: 'Facility C · Community Clinic' }
      ];
      const products = [
        { code: 'MED-X', name: 'Medicine X · Essential Antibiotic', strength: '500mg', form: 'Tablet Pack' },
        { code: 'MED-Y', name: 'Medicine Y · Insulin Glargine', strength: '100U/mL', form: 'Vial' },
        { code: 'MED-Z', name: 'Medicine Z · Oral Rehydration Salts', strength: '20.5g', form: 'Sachet' }
      ];
      for (const f of facilities) store.save('facilities', f);
      for (const p of products) store.save('products', p);

      // Policies (reserve & supplier lead time)
      const policies = [
        { facility: 'FAC-A', product: 'MED-X', reserve: 6, leadDays: 6 },
        { facility: 'FAC-B', product: 'MED-X', reserve: 30, leadDays: 5 },
        { facility: 'FAC-C', product: 'MED-X', reserve: 10, leadDays: 5 },
        { facility: 'FAC-A', product: 'MED-Y', reserve: 15, leadDays: 5 },
        { facility: 'FAC-B', product: 'MED-Y', reserve: 12, leadDays: 6 },
        { facility: 'FAC-C', product: 'MED-Y', reserve: 5, leadDays: 5 },
        { facility: 'FAC-A', product: 'MED-Z', reserve: 8, leadDays: 4 },
        { facility: 'FAC-B', product: 'MED-Z', reserve: 12, leadDays: 6 },
        { facility: 'FAC-C', product: 'MED-Z', reserve: 20, leadDays: 4 }
      ];
      for (const pol of policies) store.save('policies', pol);

      // Exact totals from the realistic example:
      // Med X: A=5, B=100 (40 expiring + 60 standard), C=20
      // Med Y: A=80 (30 expiring + 50 standard), B=10, C=15
      // Med Z: A=20, B=15, C=120 (45 expiring + 75 standard)
      const batches = [
        { facility: 'FAC-A', product: 'MED-X', lot: 'XA-101', expiry: plus(start, 45), quantity: 5 },
        { facility: 'FAC-B', product: 'MED-X', lot: 'XB-EXP', expiry: plus(start, 7), quantity: 40 },
        { facility: 'FAC-B', product: 'MED-X', lot: 'XB-202', expiry: plus(start, 60), quantity: 60 },
        { facility: 'FAC-C', product: 'MED-X', lot: 'XC-101', expiry: plus(start, 35), quantity: 20 },

        { facility: 'FAC-A', product: 'MED-Y', lot: 'YA-EXP', expiry: plus(start, 9), quantity: 30 },
        { facility: 'FAC-A', product: 'MED-Y', lot: 'YA-201', expiry: plus(start, 55), quantity: 50 },
        { facility: 'FAC-B', product: 'MED-Y', lot: 'YB-101', expiry: plus(start, 40), quantity: 10 },
        { facility: 'FAC-C', product: 'MED-Y', lot: 'YC-101', expiry: plus(start, 40), quantity: 15 },

        { facility: 'FAC-A', product: 'MED-Z', lot: 'ZA-101', expiry: plus(start, 45), quantity: 20 },
        { facility: 'FAC-B', product: 'MED-Z', lot: 'ZB-101', expiry: plus(start, 45), quantity: 15 },
        { facility: 'FAC-C', product: 'MED-Z', lot: 'ZC-EXP', expiry: plus(start, 8), quantity: 45 },
        { facility: 'FAC-C', product: 'MED-Z', lot: 'ZC-201', expiry: plus(start, 75), quantity: 75 }
      ];
      for (const b of batches) store.save('batches', b);

      // Historical daily consumption (35 days)
      seedDemand(store, 'FAC-A', 'MED-X', start, [1, 2, 1, 2, 1, 1, 2]); // 5 units runs out on day 4
      seedDemand(store, 'FAC-B', 'MED-X', start, [2, 2, 2, 2, 2, 2, 2]);
      seedDemand(store, 'FAC-C', 'MED-X', start, [2, 2, 2, 2, 2, 2, 2]);

      seedDemand(store, 'FAC-A', 'MED-Y', start, [2, 2, 2, 2, 2, 2, 2]);
      seedDemand(store, 'FAC-B', 'MED-Y', start, [3, 3, 3, 3, 3, 2, 2]); // 10 units runs out on day 4
      seedDemand(store, 'FAC-C', 'MED-Y', start, [1, 1, 1, 1, 1, 1, 1]);

      seedDemand(store, 'FAC-A', 'MED-Z', start, [2, 2, 2, 2, 2, 2, 2]);
      seedDemand(store, 'FAC-B', 'MED-Z', start, [3, 3, 3, 3, 3, 3, 3]); // 15 units runs out on day 6
      seedDemand(store, 'FAC-C', 'MED-Z', start, [2, 2, 2, 2, 2, 2, 2]);

      const routes = [
        { from: 'FAC-B', to: 'FAC-A', days: 1 },
        { from: 'FAC-A', to: 'FAC-B', days: 1 },
        { from: 'FAC-C', to: 'FAC-B', days: 2 },
        { from: 'FAC-B', to: 'FAC-C', days: 2 },
        { from: 'FAC-C', to: 'FAC-A', days: 2 },
        { from: 'FAC-A', to: 'FAC-C', days: 2 }
      ];
      for (const r of routes) store.save('routes', r);

      store.save('inbound', {
        ref: 'PO-AX-08',
        facility: 'FAC-A',
        product: 'MED-X',
        lot: 'XA-INB',
        arrival: plus(start, 8),
        expiry: plus(start, 90),
        quantity: 30
      });
      return;
    }

    // Scenario 2: Regional Essential Medicine Network (5 facilities, 6 medicines)
    const facilities = [
      { code: 'CGH', name: 'Central General Hospital' },
      { code: 'NRC', name: 'North Rural Clinic' },
      { code: 'EMC', name: 'East Maternal Health Center' },
      { code: 'SDP', name: 'South District Pharmacy' },
      { code: 'WED', name: 'West Emergency Depot' }
    ];
    const products = [
      { code: 'AMOX', name: 'Amoxicillin', strength: '500mg', form: 'Capsule Pack' },
      { code: 'INSU', name: 'Insulin Regular', strength: '100IU/mL', form: 'Vial' },
      { code: 'OXYT', name: 'Oxytocin', strength: '10IU/mL', form: 'Ampoule' },
      { code: 'EPIN', name: 'Epinephrine', strength: '1mg/mL', form: 'Ampoule' },
      { code: 'CEFT', name: 'Ceftriaxone', strength: '1g', form: 'Powder Vial' },
      { code: 'ALUM', name: 'Artemether-Lumefantrine', strength: '20/120mg', form: 'Blister Pack' }
    ];
    for (const f of facilities) store.save('facilities', f);
    for (const p of products) store.save('products', p);

    const polDefs = [
      ['CGH', 'AMOX', 30, 5], ['NRC', 'AMOX', 12, 6], ['SDP', 'AMOX', 25, 5],
      ['CGH', 'INSU', 20, 6], ['NRC', 'INSU', 8, 7], ['WED', 'INSU', 25, 5],
      ['EMC', 'OXYT', 15, 7], ['SDP', 'OXYT', 18, 5], ['CGH', 'OXYT', 15, 5],
      ['NRC', 'EPIN', 8, 6], ['CGH', 'EPIN', 15, 5], ['WED', 'EPIN', 12, 5],
      ['CGH', 'CEFT', 20, 5], ['EMC', 'CEFT', 10, 6], ['WED', 'CEFT', 20, 5],
      ['NRC', 'ALUM', 15, 6], ['SDP', 'ALUM', 20, 5]
    ];
    for (const [facility, product, reserve, leadDays] of polDefs) {
      store.save('policies', { facility, product, reserve, leadDays });
    }

    const batchDefs = [
      ['NRC', 'AMOX', 'AMX-N1', plus(start, 45), 14],
      ['SDP', 'AMOX', 'AMX-SEXP', plus(start, 9), 55],
      ['SDP', 'AMOX', 'AMX-S2', plus(start, 75), 90],
      ['CGH', 'AMOX', 'AMX-C1', plus(start, 60), 75],

      ['NRC', 'INSU', 'INS-N1', plus(start, 35), 9],
      ['WED', 'INSU', 'INS-WEXP', plus(start, 11), 35],
      ['WED', 'INSU', 'INS-W2', plus(start, 80), 80],
      ['CGH', 'INSU', 'INS-C1', plus(start, 50), 48],

      ['EMC', 'OXYT', 'OXY-E1', plus(start, 30), 10],
      ['SDP', 'OXYT', 'OXY-SEXP', plus(start, 8), 42],
      ['SDP', 'OXYT', 'OXY-S2', plus(start, 65), 60],
      ['CGH', 'OXYT', 'OXY-C1', plus(start, 45), 36],

      ['NRC', 'EPIN', 'EPI-N1', plus(start, 28), 6],
      ['CGH', 'EPIN', 'EPI-C1', plus(start, 60), 50],
      ['WED', 'EPIN', 'EPI-W1', plus(start, 18), 32],

      ['CGH', 'CEFT', 'CEF-C1', plus(start, 40), 42],
      ['EMC', 'CEFT', 'CEF-E1', plus(start, 35), 16],
      ['WED', 'CEFT', 'CEF-WEXP', plus(start, 12), 50],

      ['NRC', 'ALUM', 'ALU-N1', plus(start, 50), 38],
      ['SDP', 'ALUM', 'ALU-S1', plus(start, 22), 70]
    ];
    for (const [facility, product, lot, expiry, quantity] of batchDefs) {
      store.save('batches', { facility, product, lot, expiry, quantity });
    }

    // Demand patterns with weekday clinic surges
    seedDemand(store, 'NRC', 'AMOX', start, [2, 6, 4, 6, 4, 6, 3]);
    seedDemand(store, 'SDP', 'AMOX', start, [2, 3, 2, 3, 2, 3, 2]);
    seedDemand(store, 'CGH', 'AMOX', start, [4, 6, 5, 6, 5, 6, 4]);

    seedDemand(store, 'NRC', 'INSU', start, [2, 3, 2, 3, 2, 3, 2]);
    seedDemand(store, 'WED', 'INSU', start, [1, 2, 1, 2, 1, 2, 1]);
    seedDemand(store, 'CGH', 'INSU', start, [2, 3, 3, 3, 3, 3, 2]);

    seedDemand(store, 'EMC', 'OXYT', start, [3, 4, 4, 4, 4, 4, 3]);
    seedDemand(store, 'SDP', 'OXYT', start, [1, 2, 1, 2, 1, 2, 1]);
    seedDemand(store, 'CGH', 'OXYT', start, [2, 2, 2, 2, 2, 2, 2]);

    seedDemand(store, 'NRC', 'EPIN', start, [2, 3, 2, 3, 2, 3, 2]);
    seedDemand(store, 'CGH', 'EPIN', start, [2, 2, 2, 2, 2, 2, 2]);
    seedDemand(store, 'WED', 'EPIN', start, [1, 1, 1, 1, 1, 1, 1]);

    seedDemand(store, 'CGH', 'CEFT', start, [3, 4, 3, 4, 3, 4, 3]);
    seedDemand(store, 'EMC', 'CEFT', start, [2, 3, 2, 3, 2, 3, 2]);
    seedDemand(store, 'WED', 'CEFT', start, [1, 2, 1, 2, 1, 2, 1]);

    seedDemand(store, 'NRC', 'ALUM', start, [2, 3, 2, 3, 2, 3, 2]);
    seedDemand(store, 'SDP', 'ALUM', start, [2, 2, 2, 2, 2, 2, 2]);

    const routes = [
      { from: 'CGH', to: 'NRC', days: 2 },
      { from: 'SDP', to: 'NRC', days: 2 },
      { from: 'WED', to: 'NRC', days: 5 }, // Too slow for immediate epinephrine crisis, good for insulin!
      { from: 'SDP', to: 'EMC', days: 1 },
      { from: 'CGH', to: 'EMC', days: 2 },
      { from: 'WED', to: 'EMC', days: 2 },
      { from: 'CGH', to: 'SDP', days: 1 },
      { from: 'SDP', to: 'CGH', days: 1 },
      { from: 'WED', to: 'CGH', days: 2 }
    ];
    for (const r of routes) store.save('routes', r);

    store.save('inbound', {
      ref: 'PO-NRC-AMX9',
      facility: 'NRC',
      product: 'AMOX',
      lot: 'AMX-NEW',
      arrival: plus(start, 9),
      expiry: plus(start, 180),
      quantity: 80
    });
    store.save('inbound', {
      ref: 'PO-EMC-DELAY',
      facility: 'EMC',
      product: 'OXYT',
      lot: 'OXY-LATE',
      arrival: plus(start, -1),
      expiry: plus(start, 120),
      quantity: 40
    });
  });
}

module.exports = { loadScenario, clearStore };
