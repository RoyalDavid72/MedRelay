"use strict";

// Ridge regression: intercept, time trend and six weekday indicators.
// Predict from the forecast origin without feeding future observed demand back in.
function trainDemandModel(rows) {
  const day = iso => Date.parse(iso + 'T00:00:00Z') / 86400000;
  const origin = day(rows[rows.length - 1].date);
  const features = iso => {
    const weekday = new Date(iso + 'T00:00:00Z').getUTCDay();
    return [1, Math.min(21, day(iso) - origin) / 28,
      ...Array.from({ length: 6 }, (_, i) => Number(weekday === i + 1))];
  };
  const n = 8;
  const augmented = Array.from({ length: n }, () => Array(n + 1).fill(0));
  const max = Math.max(1, ...rows.map(r => r.quantity));
  for (const { date, quantity } of rows) {
    const x = features(date);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) augmented[i][j] += x[i] * x[j];
      augmented[i][n] += x[i] * quantity / max;
    }
  }
  for (let i = 1; i < n; i++) augmented[i][i] += 0.25;
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(augmented[j][i]) > Math.abs(augmented[pivot][i])) pivot = j;
    [augmented[i], augmented[pivot]] = [augmented[pivot], augmented[i]];
    const scale = augmented[i][i];
    for (let j = i; j <= n; j++) augmented[i][j] /= scale;
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const factor = augmented[k][i];
      for (let j = i; j <= n; j++) augmented[k][j] -= factor * augmented[i][j];
    }
  }
  return iso => {
    const estimate = features(iso).reduce((sum, x, i) => sum + x * augmented[i][n], 0) * max;
    return Math.round(Math.max(0, Math.min(3 * max, estimate)));
  };
}

module.exports = { trainDemandModel };
