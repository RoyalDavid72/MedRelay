"use strict";

const dateMetaCache = new Map();

function getDateMeta(iso) {
  let meta = dateMetaCache.get(iso);
  if (!meta) {
    if (dateMetaCache.size > 4096) dateMetaCache.clear();
    const ms = Date.parse(iso + 'T00:00:00Z');
    meta = { dayNum: ms / 86400000, weekday: new Date(ms).getUTCDay() };
    dateMetaCache.set(iso, meta);
  }
  return meta;
}

// Ridge regression: intercept, time trend and six weekday indicators.
// Predict from the forecast origin without feeding future observed demand back in.
function trainDemandModel(rows) {
  const origin = getDateMeta(rows[rows.length - 1].date).dayNum;
  const n = 8;
  const augmented = Array.from({ length: n }, () => new Float64Array(n + 1));
  let max = 1;
  for (let r = 0; r < rows.length; r++) {
    if (rows[r].quantity > max) max = rows[r].quantity;
  }

  for (let r = 0; r < rows.length; r++) {
    const { date, quantity } = rows[r];
    const { dayNum, weekday } = getDateMeta(date);
    const trend = Math.min(21, dayNum - origin) / 28;
    const target = quantity / max;

    // Accumulate outer product directly for sparse indicator vector [1, trend, w1..w6].
    augmented[0][0] += 1;
    augmented[0][1] += trend;
    augmented[1][0] += trend;
    augmented[1][1] += trend * trend;
    augmented[0][n] += target;
    augmented[1][n] += trend * target;

    if (weekday >= 1 && weekday <= 6) {
      const col = weekday + 1;
      augmented[0][col] += 1;
      augmented[col][0] += 1;
      augmented[1][col] += trend;
      augmented[col][1] += trend;
      augmented[col][col] += 1;
      augmented[col][n] += target;
    }
  }

  for (let i = 1; i < n; i++) augmented[i][i] += 0.25;

  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let j = i + 1; j < n; j++) {
      if (Math.abs(augmented[j][i]) > Math.abs(augmented[pivot][i])) pivot = j;
    }
    [augmented[i], augmented[pivot]] = [augmented[pivot], augmented[i]];
    const scale = augmented[i][i];
    for (let j = i; j <= n; j++) augmented[i][j] /= scale;
    for (let k = 0; k < n; k++) {
      if (k === i) continue;
      const factor = augmented[k][i];
      if (!factor) continue;
      for (let j = i; j <= n; j++) augmented[k][j] -= factor * augmented[i][j];
    }
  }

  const weights = Float64Array.from(augmented, row => row[n]);
  return iso => {
    const { dayNum, weekday } = getDateMeta(iso);
    const trend = Math.min(21, dayNum - origin) / 28;
    let estimate = weights[0] + weights[1] * trend;
    if (weekday >= 1 && weekday <= 6) estimate += weights[weekday + 1];
    return Math.round(Math.max(0, Math.min(3 * max, estimate * max)));
  };
}

module.exports = { trainDemandModel, getDateMeta };
