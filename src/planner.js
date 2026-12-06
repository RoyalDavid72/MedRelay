"use strict";
const { plus } = require('./data');
const { trainDemandModel, getDateMeta } = require('./demand-model');

const sum = xs => xs.reduce((a, b) => a + b, 0);
const mean = xs => (xs.length ? sum(xs) / xs.length : 0);
const weekday = d => getDateMeta(d).weekday;
const diffDays = (from, to) => Math.round(getDateMeta(to).dayNum - getDateMeta(from).dayNum);
const key = (f, p) => f + '|' + p;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const pluralUnits = n => n + ' ' + (n === 1 ? 'unit' : 'units');
const compareLots = (a, b) => a.expiry.localeCompare(b.expiry) || (a.trial ? 1 : 0) - (b.trial ? 1 : 0);

const dateWindowCache = new Map();

function getDateWindow(start, days) {
  const cacheKey = start + '|' + days;
  let win = dateWindowCache.get(cacheKey);
  if (!win) {
    if (dateWindowCache.size > 512) dateWindowCache.clear();
    const dates = new Array(days);
    for (let d = 0; d < days; d++) dates[d] = plus(start, d);
    win = { dates, horizonEnd: plus(start, days) };
    dateWindowCache.set(cacheKey, win);
  }
  return win;
}

/**
 * Selects the lowest-holdout-error demand model from recent history and caches predictions per date.
 */
function forecast(history, start, { useTrained = true } = {}) {
  const minDate = plus(start, -90);
  const freshDate = plus(start, -14);
  const observations = history
    .filter(x => x.date < start && x.date >= minDate)
    .sort((a, b) => a.date.localeCompare(b.date));

  let freshCount = 0;
  for (let i = observations.length - 1; i >= 0 && observations[i].date >= freshDate; i--) {
    freshCount++;
  }
  if (freshCount < 3) return null;

  const baseSlice = endIdx => {
    const startIdx = Math.max(0, endIdx - 7);
    let total = 0;
    for (let i = startIdx; i < endIdx; i++) total += observations[i].quantity;
    return total / (endIdx - startIdx);
  };
  const weeklySlice = (endIdx, targetDow) => {
    let total = 0;
    let count = 0;
    for (let i = endIdx - 1; i >= 0 && count < 8; i--) {
      if (weekday(observations[i].date) === targetDow) {
        total += observations[i].quantity;
        count++;
      }
    }
    return count >= 2 ? total / count : baseSlice(endIdx);
  };

  let models = null;
  let useWeekly = false;
  let learned = null;
  if (observations.length >= 28) {
    let maErr = 0;
    let wkErr = 0;
    let trErr = 0;
    const runTrained = useTrained && observations.length >= 35;
    for (let i = observations.length - 7; i < observations.length; i++) {
      const row = observations[i];
      const dow = weekday(row.date);
      maErr += Math.abs(Math.round(baseSlice(i)) - row.quantity);
      wkErr += Math.abs(Math.round(weeklySlice(i, dow)) - row.quantity);
      if (runTrained) {
        const candidate = trainDemandModel(observations.slice(0, i));
        trErr += Math.abs(candidate(row.date) - row.quantity);
      }
    }
    models = {
      movingAverageMAE: maErr / 7,
      weekdayMAE: wkErr / 7,
      trainedMAE: runTrained ? trErr / 7 : null,
      holdout: 7
    };
    useWeekly = models.weekdayMAE < models.movingAverageMAE;
    if (models.trainedMAE !== null && models.trainedMAE < Math.min(models.weekdayMAE, models.movingAverageMAE)) {
      learned = trainDemandModel(observations);
    }
  }

  const len = observations.length;
  const recentAvg = baseSlice(len);
  const priorEnd = Math.max(0, len - 7);
  const priorStart = Math.max(0, len - 21);
  let priorAvg = recentAvg;
  if (priorEnd - priorStart >= 3) {
    let total = 0;
    for (let i = priorStart; i < priorEnd; i++) total += observations[i].quantity;
    priorAvg = total / (priorEnd - priorStart);
  }
  const trendPct = priorAvg > 0 ? Math.round(((recentAvg - priorAvg) / priorAvg) * 100) : 0;

  const baseEstimate = useWeekly ? null : Math.max(0, Math.round(recentAvg));
  const predCache = new Map();
  const predict = d => {
    let val = predCache.get(d);
    if (val === undefined) {
      val = learned
        ? learned(d)
        : useWeekly
          ? Math.max(0, Math.round(weeklySlice(len, weekday(d))))
          : baseEstimate;
      predCache.set(d, val);
    }
    return val;
  };

  return {
    method: learned ? 'Regularized trend and weekday model' : useWeekly ? 'Weekday demand model' : '7-observation moving average',
    observations: len,
    models,
    trendPct,
    predict
  };
}

/**
 * Simulates daily FEFO batch depletion, scheduled arrivals, and expiries over a planning window.
 */
function project(group, start, days, { remove, arrival, demandMultiplier = 1 } = {}) {
  const { dates, horizonEnd } = getDateWindow(start, days);
  const incomingByDate = new Map();
  for (const x of group.incoming) {
    let list = incomingByDate.get(x.arrival);
    if (!list) { list = []; incomingByDate.set(x.arrival, list); }
    list.push(x);
  }
  if (arrival) {
    let list = incomingByDate.get(arrival.arrival);
    if (!list) { list = []; incomingByDate.set(arrival.arrival, list); }
    list.push(arrival);
  }

  const expired = [];
  const lots = [];
  for (const b of group.stock) {
    const qty = b.quantity - (remove?.lot === b.lot && (!remove.expiry || remove.expiry === b.expiry) ? remove.quantity : 0);
    if (qty <= 0) continue;
    if (b.expiry < start) expired.push({ lot: b.lot, expiry: b.expiry, quantity: qty });
    else lots.push({ ...b, quantity: qty });
  }
  lots.sort(compareLots);

  const rows = new Array(days);
  let transferUsed = 0;
  let totalUnmet = 0;
  let firstShort = null;

  for (let d = 0; d < days; d++) {
    const date = dates[d];
    const arriving = incomingByDate.get(date);
    if (arriving) {
      for (const x of arriving) {
        if (x.quantity > 0 && x.expiry >= date) lots.push({ ...x });
      }
      lots.sort(compareLots);
    }

    const predicted = group.f.predict(date);
    const demand = demandMultiplier === 1 ? predicted : Math.max(0, Math.round(predicted * demandMultiplier));
    let unmet = demand;
    let remaining = 0;

    for (let i = 0; i < lots.length; i++) {
      const b = lots[i];
      if (b.quantity <= 0 || b.expiry < date) continue;
      if (unmet > 0) {
        const use = b.quantity < unmet ? b.quantity : unmet;
        b.quantity -= use;
        unmet -= use;
        if (b.trial) transferUsed += use;
      }
      if (b.expiry === date && b.quantity > 0) {
        expired.push({ lot: b.lot, expiry: b.expiry, quantity: b.quantity });
        b.quantity = 0;
      } else if (b.expiry > date && b.quantity > 0) {
        remaining += b.quantity;
      }
    }

    if (unmet > 0) {
      totalUnmet += unmet;
      if (firstShort === null) firstShort = date;
    }
    rows[d] = { date, demand, unmet, remaining };
  }

  return {
    rows,
    endingLots: lots.filter(b => b.quantity > 0 && b.expiry >= horizonEnd),
    expired,
    transferUsed,
    unmet: totalUnmet,
    firstShort
  };
}

function findMaxFeasibleTransfer(source, targetGroup, lot, arrival, current, baseline, start, days, demandMultiplier) {
  let low = 1;
  let high = Math.min(lot.quantity, current.unmet);
  let best = null;
  const baselineExpired = sum(baseline.expired.map(r => r.quantity));
  const currentExpired = sum(current.expired.map(r => r.quantity));

  while (low <= high) {
    const quantity = (low + high) >> 1;
    const donor = project(source, start, days, { remove: { lot: lot.lot, expiry: lot.expiry, quantity }, demandMultiplier });
    if (donor.unmet || donor.rows.some(r => r.remaining < source.policy.reserve)) {
      high = quantity - 1;
      continue;
    }
    const rec = project(targetGroup, start, days, { arrival: { arrival, lot: lot.lot, expiry: lot.expiry, quantity, trial: true }, demandMultiplier });
    if (rec.transferUsed < quantity) {
      high = quantity - 1;
      continue;
    }
    low = quantity + 1;
    const prevented = current.unmet - rec.unmet;
    if (!prevented) continue;

    best = {
      quantity,
      prevented,
      savedExpiry: baselineExpired + currentExpired - sum(donor.expired.map(r => r.quantity)) - sum(rec.expired.map(r => r.quantity)),
      donorMinimum: Math.min(...donor.rows.map(r => r.remaining))
    };
  }
  return best;
}

function hasLotConflict(targetGroup, lot) {
  return targetGroup.stock.some(ex => ex.lot === lot.lot && ex.expiry !== lot.expiry) ||
    targetGroup.incoming.some(ex => ex.lot === lot.lot && ex.expiry !== lot.expiry);
}

function isBetterOffer(candidate, best) {
  if (!best) return true;
  if (candidate.prevented !== best.prevented) return candidate.prevented > best.prevented;
  if (candidate.savedExpiry !== best.savedExpiry) return candidate.savedExpiry > best.savedExpiry;
  return candidate.arrival < best.arrival;
}

function evaluateDonors(alert, targetGroup, before, groups, facilities, routeMap, baselineCache, start, days, demandMultiplier, transitOffset) {
  const evaluatedDonors = [];
  let bestOffer = null;

  for (const fac of facilities) {
    if (fac.code === alert.facility) continue;
    const source = groups.get(key(fac.code, alert.product));
    const route = routeMap.get(fac.code);
    const onHand = source ? sum(source.stock.filter(b => b.expiry >= start).map(b => b.quantity)) : 0;

    if (!source || onHand === 0) {
      evaluatedDonors.push({ facility: fac.code, onHand: 0, eligible: false, reason: 'No usable stock on hand' });
      continue;
    }
    if (!route) {
      evaluatedDonors.push({ facility: fac.code, onHand, eligible: false, reason: 'No configured transport route to ' + alert.facility });
      continue;
    }
    const transitDays = Math.max(1, route.days + transitOffset);
    const arrival = plus(start, transitDays);
    if (arrival > before.firstShort) {
      evaluatedDonors.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'Transit (' + transitDays + 'd) arrives after first shortage (' + before.firstShort + ')' });
      continue;
    }
    if (!source.f) {
      evaluatedDonors.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'Insufficient demand history (<3 recent observations) to verify safe surplus' });
      continue;
    }
    if (!source.policy) {
      evaluatedDonors.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'No safety reserve policy configured' });
      continue;
    }

    const sourceKey = key(source.facility, source.product);
    let baseline = baselineCache.get(sourceKey);
    if (!baseline) {
      baseline = project(source, start, days, { demandMultiplier });
      baselineCache.set(sourceKey, baseline);
    }
    if (baseline.unmet || baseline.rows.some(r => r.remaining < source.policy.reserve)) {
      evaluatedDonors.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'Projected stock dips below ' + source.policy.reserve + '-unit safety reserve' });
      continue;
    }

    let maxTransfer = 0;
    let lotConflictReason = null;
    for (const lot of source.stock) {
      if (!lot.quantity) continue;
      if (lot.expiry < arrival) {
        lotConflictReason = 'Available lot(s) expire before arrival (' + arrival + ')';
        continue;
      }
      if (hasLotConflict(targetGroup, lot)) {
        lotConflictReason = 'Lot ID collision with different expiry at destination';
        continue;
      }
      const feasible = findMaxFeasibleTransfer(source, targetGroup, lot, arrival, before, baseline, start, days, demandMultiplier);
      if (feasible) {
        maxTransfer = Math.max(maxTransfer, feasible.quantity);
        const offer = {
          from: source.facility,
          to: alert.facility,
          product: alert.product,
          lot: lot.lot,
          expiry: lot.expiry,
          arrival,
          transitDays,
          ...feasible,
          reserve: source.policy.reserve
        };
        if (isBetterOffer(offer, bestOffer)) bestOffer = offer;
      }
    }

    evaluatedDonors.push(
      maxTransfer > 0
        ? { facility: fac.code, onHand, transitDays, arrival, eligible: true, maxTransfer, reserve: source.policy.reserve, reason: 'Eligible: can safely supply up to ' + maxTransfer + ' units above ' + source.policy.reserve + '-unit reserve' }
        : { facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: lotConflictReason || 'Cannot spare units without breaching ' + source.policy.reserve + '-unit reserve or expiry window' }
    );
  }
  return { evaluatedDonors, bestOffer };
}

function initializeGroups(s, start, asOf, demandMultiplier) {
  const dayOffset = Math.max(0, diffDays(asOf, start));
  const groups = new Map();
  const group = (facility, product) => {
    const id = key(facility, product);
    let g = groups.get(id);
    if (!g) {
      g = { facility, product, stock: [], incoming: [], history: [], policy: null, reservedOutbound: 0 };
      groups.set(id, g);
    }
    return g;
  };

  for (const f of s.facilities || []) {
    for (const prod of s.products || []) group(f.code, prod.code);
  }
  for (const p of s.policies) group(p.facility, p.product).policy = p;
  for (const b of s.batches) group(b.facility, b.product).stock.push({ ...b });
  for (const d of s.demand) group(d.facility, d.product).history.push(d);

  const overdue = [];
  for (const x of s.inbound) {
    if (x.arrival < asOf) overdue.push({ ref: x.ref, arrival: x.arrival, facility: x.facility, product: x.product, quantity: x.quantity });
    else group(x.facility, x.product).incoming.push(x);
  }
  for (const t of s.transfers) {
    if (t.status !== 'approved') continue;
    const gFrom = group(t.from, t.product);
    gFrom.reservedOutbound += t.quantity;
    const lot = gFrom.stock.find(b => b.lot === t.lot);
    if (lot) lot.quantity = Math.max(0, lot.quantity - t.quantity);
    if (t.arrival < asOf) overdue.push({ ref: t.id, arrival: t.arrival, facility: t.to, product: t.product, quantity: t.quantity });
    else group(t.to, t.product).incoming.push({ ...t, lot: t.lot });
  }

  // Advance only the preview copy. Consume intervening demand, add scheduled
  // arrivals and remove expired units. Never count a scheduled arrival twice.
  for (const g of groups.values()) {
    g.f = forecast(g.history, asOf);
    if (!dayOffset) continue;
    const projectedStart = project({ ...g, f: g.f ?? { predict: () => 0 } }, asOf, dayOffset, { demandMultiplier });
    g.previewExpired = projectedStart.expired.map(b => ({ ...b, facility: g.facility, product: g.product }));
    const byLot = new Map();
    for (const b of projectedStart.endingLots) {
      const id = b.lot + '|' + b.expiry;
      const old = byLot.get(id);
      byLot.set(id, { ...b, quantity: b.quantity + (old?.quantity ?? 0) });
    }
    g.stock = [...byLot.values()];
    g.incoming = g.incoming.filter(x => x.arrival >= start);
  }

  return { groups, overdue };
}

function collectExpiriesAndAlerts(groups, start, days, expiryHorizon, demandMultiplier) {
  const expiry = [];
  const unforecast = [];
  const alerts = [];
  const projected = new Map();
  const expiryCutoff = plus(start, 30);

  for (const g of groups.values()) {
    const groupExpiries = [];
    for (const b of [...g.stock, ...(g.previewExpired ?? [])]) {
      if (!b.quantity || b.expiry > expiryCutoff) continue;
      const dExp = diffDays(start, b.expiry);
      const row = {
        facility: g.facility,
        product: g.product,
        lot: b.lot,
        expiry: b.expiry,
        daysToExpiry: dExp,
        quantity: b.quantity,
        projectedWaste: dExp < 0 ? b.quantity : null,
        wasteAfterProposals: dExp < 0 ? b.quantity : null,
        severity: dExp < 0 ? 'expired' : dExp <= 7 ? 'critical' : dExp <= 14 ? 'warning' : 'watch',
        recommendedAction: dExp < 0 ? 'Quarantine & write off expired stock immediately' : 'Monitor consumption'
      };
      expiry.push(row);
      if (dExp >= 0) groupExpiries.push(row);
    }

    const hasAnyData = g.stock.length || g.history.length || g.policy || g.incoming.length;
    if (!g.f) {
      if (hasAnyData) unforecast.push({ facility: g.facility, product: g.product });
      continue;
    }

    const p = project(g, start, days, { demandMultiplier });
    projected.set(key(g.facility, g.product), p);

    if (groupExpiries.length) {
      const needsLongerHorizon = days < expiryHorizon && groupExpiries.some(row => row.daysToExpiry >= days);
      const pExp = needsLongerHorizon ? project(g, start, expiryHorizon, { demandMultiplier }) : p;
      for (const row of groupExpiries) {
        row.projectedWaste = sum(pExp.expired.filter(x => x.lot === row.lot && x.expiry === row.expiry).map(x => x.quantity));
        row.wasteAfterProposals = row.projectedWaste;
      }
    }

    if (p.unmet) {
      alerts.push({
        facility: g.facility,
        product: g.product,
        firstShort: p.firstShort,
        unmet: p.unmet,
        timeline: p.rows,
        method: g.f.method,
        observations: g.f.observations,
        backtest: g.f.models,
        trendPct: g.f.trendPct,
        avgDailyDemand: Number(mean(p.rows.map(r => r.demand)).toFixed(2)),
        onHand: sum(g.stock.filter(b => b.expiry >= start).map(b => b.quantity))
      });
    }
  }

  return { expiry, unforecast, alerts, projected };
}

function matchTransfersForAlerts(alerts, groups, projected, facilities, routes, start, days, demandMultiplier, transitOffset) {
  const proposals = [];
  const routesByDestination = new Map();
  for (const r of routes) {
    if (!routesByDestination.has(r.to)) routesByDestination.set(r.to, new Map());
    routesByDestination.get(r.to).set(r.from, r);
  }
  const baselineCache = new Map();

  for (const a of alerts) {
    const g = groups.get(key(a.facility, a.product));
    const before = projected.get(key(a.facility, a.product));
    const routeMap = routesByDestination.get(a.facility) || new Map();
    const { evaluatedDonors, bestOffer } = evaluateDonors(a, g, before, groups, facilities, routeMap, baselineCache, start, days, demandMultiplier, transitOffset);
    a.evaluatedDonors = evaluatedDonors;

    let current = before;
    for (let pass = 0; current.unmet > 0 && pass < 10; pass++) {
      let best = pass === 0 ? bestOffer : null;
      if (pass > 0) {
        for (const route of routeMap.values()) {
          const source = groups.get(key(route.from, a.product));
          const transitDays = Math.max(1, route.days + transitOffset);
          const arrival = plus(start, transitDays);
          if (!source?.f || !source.policy || arrival > current.firstShort) continue;

          const sourceKey = key(source.facility, source.product);
          let baseline = baselineCache.get(sourceKey);
          if (!baseline) {
            baseline = project(source, start, days, { demandMultiplier });
            baselineCache.set(sourceKey, baseline);
          }
          if (baseline.unmet || baseline.rows.some(r => r.remaining < source.policy.reserve)) continue;

          for (const lot of source.stock) {
            if (lot.expiry < arrival || !lot.quantity || hasLotConflict(g, lot)) continue;
            const feasible = findMaxFeasibleTransfer(source, g, lot, arrival, current, baseline, start, days, demandMultiplier);
            if (!feasible) continue;

            const offer = {
              from: source.facility,
              to: a.facility,
              product: a.product,
              lot: lot.lot,
              expiry: lot.expiry,
              arrival,
              transitDays,
              ...feasible,
              reserve: source.policy.reserve
            };
            if (isBetterOffer(offer, best)) best = offer;
          }
        }
      }
      if (!best) break;
      proposals.push(best);
      const donorGroup = groups.get(key(best.from, best.product));
      donorGroup.stock.find(b => b.lot === best.lot && b.expiry === best.expiry).quantity -= best.quantity;
      baselineCache.delete(key(best.from, best.product));
      g.incoming.push(best);
      current = project(g, start, days, { demandMultiplier });
    }

    const after = current;
    a.remainingAfterProposal = after.unmet;
    a.afterTimeline = after.rows;
    a.procurement = g.policy
      ? (() => {
        const arrival = plus(start, g.policy.leadDays);
        return {
          arrival,
          quantity: sum(after.rows.filter(r => r.date >= arrival).map(r => r.unmet)),
          uncovered: sum(after.rows.filter(r => r.date < arrival).map(r => r.unmet))
        };
      })()
      : null;
  }

  return proposals;
}

function annotateExpiryActions(expiry, groups, proposals, start, expiryHorizon, demandMultiplier) {
  const touchedKeys = new Set();
  const proposalsByLot = new Map();
  for (const p of proposals) {
    touchedKeys.add(key(p.from, p.product));
    touchedKeys.add(key(p.to, p.product));
    const lotKey = [p.from, p.product, p.lot, p.expiry].join('|');
    if (!proposalsByLot.has(lotKey)) proposalsByLot.set(lotKey, []);
    proposalsByLot.get(lotKey).push(p);
  }

  const afterCache = new Map();
  for (const row of expiry) {
    if (row.daysToExpiry < 0) continue;
    const gKey = key(row.facility, row.product);
    const g = groups.get(gKey);
    if (g?.f && touchedKeys.has(gKey)) {
      let p30After = afterCache.get(gKey);
      if (!p30After) {
        p30After = project(g, start, expiryHorizon, { demandMultiplier });
        afterCache.set(gKey, p30After);
      }
      row.wasteAfterProposals = sum(p30After.expired.filter(x => x.lot === row.lot && x.expiry === row.expiry).map(x => x.quantity));
    }

    const matching = proposalsByLot.get([row.facility, row.product, row.lot, row.expiry].join('|')) || [];
    if (matching.length) {
      const totalMoved = sum(matching.map(p => p.quantity));
      const targets = matching.map(p => p.to).join(', ');
      row.recommendedAction =
        'Redistribute ' + pluralUnits(totalMoved) + ' to ' + targets +
        (row.wasteAfterProposals > 0
          ? '; prioritize FEFO dispensing for remaining ' + pluralUnits(row.wasteAfterProposals)
          : ' (eliminates projected waste)');
    } else if ((row.wasteAfterProposals ?? 0) > 0) {
      row.recommendedAction =
        row.daysToExpiry <= 7
          ? 'Urgent: prioritize FEFO clinical rotation or transfer to nearby demand center'
          : 'Schedule inter-facility swap or FEFO dispensing priority';
    } else if (row.projectedWaste === 0) {
      row.recommendedAction = 'Expected to be consumed before expiry under current demand';
    } else {
      row.recommendedAction = 'Add 3+ recent demand records to estimate expiry waste';
    }
  }
}

function buildMatrixAndProcurement(groups, projected, proposals, expiry, start, days, demandMultiplier) {
  const matrix = [];
  const procurementPlan = [];
  const expiryCutoff = plus(start, 30);

  const proposedInByKey = new Map();
  const proposedOutByKey = new Map();
  for (const p of proposals) {
    const toKey = key(p.to, p.product);
    const fromKey = key(p.from, p.product);
    proposedInByKey.set(toKey, (proposedInByKey.get(toKey) ?? 0) + p.quantity);
    proposedOutByKey.set(fromKey, (proposedOutByKey.get(fromKey) ?? 0) + p.quantity);
  }

  const expiryRiskKeys = new Set();
  for (const e of expiry) {
    if ((e.wasteAfterProposals ?? 0) > 0) expiryRiskKeys.add(key(e.facility, e.product));
  }

  for (const g of groups.values()) {
    const gKey = key(g.facility, g.product);
    const usableLots = g.stock.filter(b => b.expiry >= start && b.quantity > 0).sort((a, b) => a.expiry.localeCompare(b.expiry));
    const onHand = sum(usableLots.map(b => b.quantity));
    const inboundQty = sum(g.incoming.filter(x => !x.from).map(x => x.quantity));
    const proposedInQty = proposedInByKey.get(gKey) ?? 0;
    const proposedOutQty = proposedOutByKey.get(gKey) ?? 0;
    const earliestExpiry = usableLots[0]?.expiry ?? null;
    const expiringWithin30 = sum(usableLots.filter(b => b.expiry <= expiryCutoff).map(b => b.quantity));

    let avgDailyDemand = null;
    let daysOfCover = null;
    let status = 'insufficient-data';
    let firstShort = null;

    if (g.f) {
      const baseProj = projected.get(gKey);
      avgDailyDemand = Number(mean(baseProj.rows.map(r => r.demand)).toFixed(2));
      daysOfCover = avgDailyDemand > 0 ? Number((onHand / avgDailyDemand).toFixed(1)) : onHand > 0 ? 99 : 0;
      firstShort = baseProj.firstShort;

      if (firstShort) status = diffDays(start, firstShort) <= 4 ? 'stockout-imminent' : 'critical';
      else if (g.policy && onHand <= g.policy.reserve) status = 'low';
      else if (expiryRiskKeys.has(gKey)) status = 'expiring-risk';
      else if (daysOfCover !== null && daysOfCover >= 21 && (!g.policy || onHand > g.policy.reserve * 2)) status = 'surplus';
      else status = 'healthy';

      if (g.policy) {
        const procHorizon = Math.max(days, g.policy.leadDays + 7);
        const afterProj = procHorizon === days && proposedInQty === 0 && proposedOutQty === 0
          ? baseProj
          : project(g, start, procHorizon, { demandMultiplier });
        const deliveryDate = plus(start, g.policy.leadDays);
        const unmetBeforeDelivery = sum(afterProj.rows.filter(r => r.date < deliveryDate).map(r => r.unmet));
        const unmetFromDelivery = sum(afterProj.rows.filter(r => r.date >= deliveryDate).map(r => r.unmet));
        const endRemaining = afterProj.rows[afterProj.rows.length - 1]?.remaining ?? 0;
        const reserveDeficit = Math.max(0, g.policy.reserve - endRemaining);
        const reorderPoint = Math.round(g.policy.reserve + avgDailyDemand * g.policy.leadDays);

        let recommendedQty = unmetFromDelivery + reserveDeficit;
        if (recommendedQty === 0 && daysOfCover !== null && daysOfCover <= g.policy.leadDays + 3) {
          recommendedQty = Math.max(0, Math.round(avgDailyDemand * 7 + g.policy.reserve - endRemaining));
        }
        const orderByOffset = daysOfCover !== null ? Math.max(0, Math.floor(daysOfCover - g.policy.leadDays)) : 0;
        const orderByDate = plus(start, orderByOffset);
        const urgency =
          unmetBeforeDelivery > 0 || unmetFromDelivery > 0
            ? 'critical'
            : recommendedQty > 0 && orderByOffset === 0
              ? 'order-now'
              : recommendedQty > 0
                ? 'upcoming'
                : 'healthy';

        procurementPlan.push({
          facility: g.facility,
          product: g.product,
          onHand,
          inboundQty,
          proposedInQty,
          avgDailyDemand,
          daysOfCover,
          reserve: g.policy.reserve,
          leadDays: g.policy.leadDays,
          reorderPoint,
          deliveryDate,
          orderByDate,
          recommendedQty,
          uncoveredGap: unmetBeforeDelivery,
          urgency
        });
      }
    }

    if (onHand > 0 || g.f || g.policy || inboundQty > 0) {
      matrix.push({
        facility: g.facility,
        product: g.product,
        onHand,
        reservedOutbound: g.reservedOutbound,
        inboundQty,
        proposedInQty,
        proposedOutQty,
        avgDailyDemand,
        daysOfCover,
        reserve: g.policy?.reserve ?? null,
        leadDays: g.policy?.leadDays ?? null,
        earliestExpiry,
        expiringWithin30,
        firstShort,
        status
      });
    }
  }

  const urgencyRank = { critical: 0, 'order-now': 1, upcoming: 2, healthy: 3 };
  procurementPlan.sort((a, b) => urgencyRank[a.urgency] - urgencyRank[b.urgency] || b.recommendedQty - a.recommendedQty);
  return { matrix, procurementPlan };
}

function buildDecisions(start, days, alerts, expiry, proposals, procurementPlan, overdue) {
  const totalUnmetUnits = sum(alerts.map(a => a.unmet));
  const unitsPreventedByTransfer = sum(proposals.map(p => p.prevented));
  const remainingUncoveredUnits = sum(alerts.map(a => a.remainingAfterProposal ?? a.unmet));
  const wasteSavedByTransfer = sum(proposals.map(p => p.savedExpiry));
  const totalProjectedWaste = sum(expiry.map(e => e.wasteAfterProposals ?? e.projectedWaste ?? 0));
  const urgentProcurementCount = procurementPlan.filter(p => p.urgency === 'critical' || p.urgency === 'order-now').length;
  const imminentCount = alerts.filter(a => diffDays(start, a.firstShort) <= 4).length;

  const rawRisk =
    alerts.length * 14 +
    imminentCount * 15 +
    Math.min(35, remainingUncoveredUnits * 1.2) +
    Math.min(20, expiry.filter(e => (e.wasteAfterProposals ?? 0) > 0).length * 7) +
    overdue.length * 5;
  const riskScore = clamp(Math.round(rawRisk), 0, 100);
  const riskLevel = riskScore >= 65 ? 'Critical' : riskScore >= 35 ? 'Elevated' : riskScore > 0 ? 'Moderate' : 'Healthy';

  let headline = 'All monitored facility inventories are stable across the next ' + days + ' days.';
  if (alerts.length > 0) {
    headline =
      alerts.length + ' shortage alert' + (alerts.length > 1 ? 's' : '') + ' detected (' + totalUnmetUnits + ' units at risk). ' +
      (unitsPreventedByTransfer > 0
        ? 'Smart redistribution can prevent ' + unitsPreventedByTransfer + ' unmet units and rescue ' + wasteSavedByTransfer + ' expiring units.'
        : 'No eligible inter-facility transfer can arrive in time; immediate procurement action is needed.');
  } else if (totalProjectedWaste > 0) {
    headline = 'No immediate stockouts projected, but ' + totalProjectedWaste + ' units are at risk of expiring unused within 30 days.';
  }

  const briefs = alerts.map(a => {
    const matched = proposals.filter(p => p.to === a.facility && p.product === a.product);
    const leadDaysLeft = diffDays(start, a.firstShort);
    const trendNote =
      a.trendPct >= 15
        ? ' Demand is trending +' + a.trendPct + '% above the prior 2-week baseline.'
        : a.trendPct <= -15
          ? ' Demand has cooled ' + a.trendPct + '% recently.'
          : '';
    const why =
      a.facility + ' holds ' + a.onHand + ' usable units of ' + a.product + ' against ~' + a.avgDailyDemand + ' units/day projected demand (' + a.method + ').' +
      trendNote + ' Stock depletes on ' + a.firstShort + ' (' + (leadDaysLeft === 0 ? 'today' : 'in ' + leadDaysLeft + ' day' + (leadDaysLeft === 1 ? '' : 's')) + '), leaving ' + a.unmet + ' unmet units over the ' + days + '-day horizon.';

    const eligibleList = a.evaluatedDonors.filter(d => d.eligible).map(d => d.facility + ' (up to ' + d.maxTransfer + ' units, arrives ' + d.arrival + ')');
    const rejectedList = a.evaluatedDonors.filter(d => !d.eligible && d.onHand > 0).map(d => d.facility + ' (' + d.onHand + ' on hand: ' + d.reason + ')');
    const affected =
      (eligibleList.length ? 'Eligible donors: ' + eligibleList.join('; ') + '. ' : 'No eligible donor facility can arrive before ' + a.firstShort + '. ') +
      (rejectedList.length ? 'Excluded facilities: ' + rejectedList.join('; ') + '.' : '');

    const actions = matched.map(p =>
      'Approve transfer of ' + pluralUnits(p.quantity) + ' from ' + p.from + ' (lot ' + p.lot + ', arrives ' + p.arrival + ', saves ' + p.savedExpiry + ' expiring units)'
    );
    if (a.procurement && (a.procurement.quantity > 0 || a.procurement.uncovered > 0)) {
      actions.push('Place emergency procurement order for ' + a.procurement.quantity + ' units (ETA ' + a.procurement.arrival + '; ' + a.procurement.uncovered + ' units uncovered prior to supplier arrival)');
    }
    if (!actions.length) actions.push('Configure a safety reserve / lead-time policy and initiate emergency supplier replenishment.');

    const prevented = sum(matched.map(m => m.prevented));
    const savedExp = sum(matched.map(m => m.savedExpiry));
    const impact = matched.length
      ? 'Prevents ' + prevented + ' of ' + a.unmet + ' unmet units' + (savedExp > 0 ? ' and avoids ' + savedExp + ' expiring units' : '') + '.'
      : 'Unmitigated gap of ' + a.unmet + ' units until replenishment arrives.';

    return {
      id: key(a.facility, a.product),
      facility: a.facility,
      product: a.product,
      severity: leadDaysLeft <= 3 || (a.remainingAfterProposal ?? a.unmet) > 0 ? 'high' : 'medium',
      title: a.product + ' stockout risk at ' + a.facility + ' (' + a.firstShort + ')',
      why,
      affected,
      action: actions.join(' • '),
      impact
    };
  });

  for (const e of expiry) {
    if ((e.wasteAfterProposals ?? 0) > 0 && !briefs.some(b => b.product === e.product && b.facility === e.facility)) {
      briefs.push({
        id: 'EXP|' + e.facility + '|' + e.product + '|' + e.lot,
        facility: e.facility,
        product: e.product,
        severity: e.daysToExpiry <= 7 ? 'high' : 'medium',
        title: 'Expiry wastage alert: ' + e.product + ' lot ' + e.lot + ' at ' + e.facility,
        why: pluralUnits(e.quantity) + ' expire on ' + e.expiry + ' (' + (e.daysToExpiry < 0 ? 'already expired' : 'in ' + e.daysToExpiry + ' days') + '). Current local consumption will leave ~' + e.wasteAfterProposals + ' units unused.',
        affected: 'Facility ' + e.facility + ' holds surplus lot ' + e.lot + '.',
        action: e.recommendedAction,
        impact: 'Recovering or rotating this stock prevents up to ' + pluralUnits(e.wasteAfterProposals) + ' of medicine wastage.'
      });
    }
  }

  return {
    riskScore,
    riskLevel,
    headline,
    summaryMetrics: {
      totalAlerts: alerts.length,
      totalUnmetUnits,
      unitsPreventedByTransfer,
      remainingUncoveredUnits,
      expiringLotsCount: expiry.length,
      totalProjectedWaste,
      wasteSavedByTransfer,
      urgentProcurementCount
    },
    briefs
  };
}

/**
 * Analyzes network stock, forecasts demand, matches inter-facility transfers, and builds procurement & decision plans.
 */
function analyze(s, start, days = 14, focus, options = {}) {
  const demandMultiplier = clamp(Number(options.demandMultiplier ?? 1) || 1, 0.5, 3);
  const transitOffset = clamp(Math.round(Number(options.transitOffset ?? 0) || 0), 0, 30);
  const asOf = options.asOf ?? start;
  const dayOffset = Math.max(0, diffDays(asOf, start));
  const expiryHorizon = Math.max(days, 30);

  const { groups, overdue } = initializeGroups(s, start, asOf, demandMultiplier);
  const { expiry, unforecast, alerts, projected } = collectExpiriesAndAlerts(groups, start, days, expiryHorizon, demandMultiplier);

  const favored = a => (focus && a.facility === focus.to && a.product === focus.product ? 0 : 1);
  alerts.sort((a, b) => favored(a) - favored(b) || a.firstShort.localeCompare(b.firstShort) || b.unmet - a.unmet || a.facility.localeCompare(b.facility));

  const proposals = matchTransfersForAlerts(alerts, groups, projected, s.facilities || [], s.routes, start, days, demandMultiplier, transitOffset);
  annotateExpiryActions(expiry, groups, proposals, start, expiryHorizon, demandMultiplier);
  expiry.sort((a, b) => a.daysToExpiry - b.daysToExpiry || (b.projectedWaste ?? 0) - (a.projectedWaste ?? 0));

  const { matrix, procurementPlan } = buildMatrixAndProcurement(groups, projected, proposals, expiry, start, days, demandMultiplier);
  const decisions = buildDecisions(start, days, alerts, expiry, proposals, procurementPlan, overdue);

  return {
    start,
    days,
    simulation: {
      demandMultiplier,
      transitOffset,
      dayOffset,
      asOf,
      readOnly: dayOffset !== 0 || demandMultiplier !== 1 || transitOffset !== 0 || days !== 14
    },
    alerts,
    expiry,
    unforecast,
    proposals,
    overdue,
    matrix,
    procurementPlan,
    decisions
  };
}

module.exports = { analyze, forecast, project };
