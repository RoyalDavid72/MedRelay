"use strict";
const { plus } = require('./data');
const { trainDemandModel } = require('./demand-model');

const sum = xs => xs.reduce((a, b) => a + b, 0);
const mean = xs => (xs.length ? sum(xs) / xs.length : 0);
const weekday = d => new Date(d + 'T00:00:00Z').getUTCDay();
const key = (f, p) => f + '|' + p;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const compareLots = (a, b) => a.expiry.localeCompare(b.expiry) || Number(Boolean(a.trial)) - Number(Boolean(b.trial));

function indexBy(rows, getKey) {
  const index = new Map();
  for (const row of rows) {
    const id = getKey(row);
    const bucket = index.get(id);
    if (bucket) bucket.push(row);
    else index.set(id, [row]);
  }
  return index;
}

function forecast(history, start, { useTrained = true } = {}) {
  const historyStart = plus(start, -90);
  const freshStart = plus(start, -14);
  const observations = history
    .filter(x => x.date < start && x.date >= historyStart)
    .sort((a, b) => a.date.localeCompare(b.date));
  const fresh = observations.filter(x => x.date >= freshStart);
  if (fresh.length < 3) return null;

  const base = rows => mean(rows.slice(-7).map(r => r.quantity));
  const weekly = (rows, day) => {
    const targetWeekday = weekday(day);
    const same = rows.filter(r => weekday(r.date) === targetWeekday).slice(-8);
    return same.length >= 2 ? mean(same.map(r => r.quantity)) : base(rows);
  };

  let models = null;
  let useWeekly = false;
  let learned = null;
  if (observations.length >= 28) {
    const scores = [[], [], []];
    for (let i = observations.length - 7; i < observations.length; i++) {
      const train = observations.slice(0, i);
      const row = observations[i];
      scores[0].push(Math.abs(Math.round(base(train)) - row.quantity));
      scores[1].push(Math.abs(Math.round(weekly(train, row.date)) - row.quantity));
      if (useTrained && observations.length >= 35) {
        const candidate = trainDemandModel(train);
        scores[2].push(Math.abs(candidate(row.date) - row.quantity));
      }
    }
    models = {
      movingAverageMAE: mean(scores[0]),
      weekdayMAE: mean(scores[1]),
      trainedMAE: scores[2].length ? mean(scores[2]) : null,
      holdout: 7
    };
    useWeekly = models.weekdayMAE < models.movingAverageMAE;
    if (models.trainedMAE !== null && models.trainedMAE < Math.min(models.weekdayMAE, models.movingAverageMAE)) {
      learned = trainDemandModel(observations);
    }
  }

  const recent7 = observations.slice(-7).map(r => r.quantity);
  const prior14 = observations.slice(-21, -7).map(r => r.quantity);
  const recentAvg = mean(recent7);
  const priorAvg = prior14.length >= 3 ? mean(prior14) : recentAvg;
  const trendPct = priorAvg > 0 ? Math.round(((recentAvg - priorAvg) / priorAvg) * 100) : 0;

  // The same forecast is reused by donor, recipient and procurement projections.
  const predictions = new Map();
  return {
    method: learned ? 'Regularized trend and weekday model' : useWeekly ? 'Weekday demand model' : '7-observation moving average',
    observations: observations.length,
    models,
    trendPct,
    predict(date) {
      if (!predictions.has(date)) {
        const units = learned ? learned(date) : Math.max(0, Math.round(useWeekly ? weekly(observations, date) : recentAvg));
        predictions.set(date, units);
      }
      return predictions.get(date);
    }
  };
}

function project(group, start, days, { remove, arrival, demandMultiplier = 1 } = {}) {
  const lots = group.stock.map(b => ({
    ...b,
    quantity: b.quantity - (remove?.lot === b.lot && (!remove.expiry || remove.expiry === b.expiry) ? remove.quantity : 0)
  }));
  const incoming = indexBy(arrival ? [...group.incoming, arrival] : group.incoming, x => x.arrival);
  // FEFO order only changes when a shipment adds new lots. Keep original lot
  // order separately for the expiry report and the returned inventory snapshot.
  const fefo = [...lots].sort(compareLots);
  const expired = lots
    .filter(b => b.expiry < start && b.quantity > 0)
    .map(b => ({ lot: b.lot, expiry: b.expiry, quantity: b.quantity }));
  const rows = [];
  let transferUsed = 0;

  for (let d = 0; d < days; d++) {
    const date = plus(start, d);
    const arrivals = incoming.get(date);
    if (arrivals) {
      const newLots = arrivals.map(x => ({ ...x }));
      lots.push(...newLots);
      fefo.push(...newLots);
      fefo.sort(compareLots);
    }
    let unmet = Math.max(0, Math.round(group.f.predict(date) * demandMultiplier));
    const demand = unmet;

    for (const b of fefo) {
      if (b.expiry < date) continue;
      const use = Math.min(b.quantity, unmet);
      b.quantity -= use;
      unmet -= use;
      if (b.trial) transferUsed += use;
    }

    let remaining = 0;
    for (const b of lots) {
      if (b.expiry > date) remaining += b.quantity;
      else if (b.expiry === date && b.quantity > 0) {
        expired.push({ lot: b.lot, expiry: b.expiry, quantity: b.quantity });
        b.quantity = 0;
      }
    }

    rows.push({
      date,
      demand,
      unmet,
      remaining
    });
  }

  return {
    rows,
    endingLots: lots.filter(b => b.quantity > 0 && b.expiry >= plus(start, days)),
    expired,
    transferUsed,
    unmet: sum(rows.map(r => r.unmet)),
    firstShort: rows.find(r => r.unmet)?.date ?? null
  };
}

function diffDays(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
}

function evaluateDonors(alert, targetGroup, before, groups, facilities, routes, start, days, demandMultiplier, transitOffset) {
  const results = [];
  const routeMap = new Map(routes.map(r => [r.from, r]));

  for (const fac of facilities) {
    if (fac.code === alert.facility) continue;
    const source = groups.get(key(fac.code, alert.product));
    const route = routeMap.get(fac.code);
    const onHand = source ? sum(source.stock.filter(b => b.expiry >= start).map(b => b.quantity)) : 0;

    if (!source || onHand === 0) {
      results.push({ facility: fac.code, onHand: 0, eligible: false, reason: 'No usable stock on hand' });
      continue;
    }
    if (!route) {
      results.push({ facility: fac.code, onHand, eligible: false, reason: 'No configured transport route to ' + alert.facility });
      continue;
    }
    const transitDays = Math.max(1, route.days + transitOffset);
    const arrival = plus(start, transitDays);
    if (arrival > before.firstShort) {
      results.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'Transit (' + transitDays + 'd) arrives after first shortage (' + before.firstShort + ')' });
      continue;
    }
    if (!source.f) {
      results.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'Insufficient demand history (<3 recent observations) to verify safe surplus' });
      continue;
    }
    if (!source.policy) {
      results.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'No safety reserve policy configured' });
      continue;
    }

    const baseline = project(source, start, days, { demandMultiplier });
    if (baseline.unmet || baseline.rows.some(r => r.remaining < source.policy.reserve)) {
      results.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: 'Projected stock dips below ' + source.policy.reserve + '-unit safety reserve' });
      continue;
    }

    let maxTransfer = 0;
    let lotConflictReason = null;
    for (const b of source.stock) {
      if (!b.quantity) continue;
      if (b.expiry < arrival) {
        lotConflictReason = 'Available lot(s) expire before arrival (' + arrival + ')';
        continue;
      }
      if ([...targetGroup.stock, ...targetGroup.incoming].some(ex => ex.lot === b.lot && ex.expiry !== b.expiry)) {
        lotConflictReason = 'Lot ID collision with different expiry at destination';
        continue;
      }
      let low = 1;
      let high = Math.min(b.quantity, before.unmet);
      while (low <= high) {
        const q = Math.floor((low + high) / 2);
        const donor = project(source, start, days, { remove: { lot: b.lot, quantity: q }, demandMultiplier });
        const rec = project(targetGroup, start, days, { arrival: { arrival, lot: b.lot, expiry: b.expiry, quantity: q, trial: true }, demandMultiplier });
        if (donor.unmet || donor.rows.some(r => r.remaining < source.policy.reserve) || rec.transferUsed < q) {
          high = q - 1;
        } else {
          maxTransfer = Math.max(maxTransfer, q);
          low = q + 1;
        }
      }
    }

    if (maxTransfer > 0) {
      results.push({ facility: fac.code, onHand, transitDays, arrival, eligible: true, maxTransfer, reserve: source.policy.reserve, reason: 'Eligible: can safely supply up to ' + maxTransfer + ' units above ' + source.policy.reserve + '-unit reserve' });
    } else {
      results.push({ facility: fac.code, onHand, transitDays, arrival, eligible: false, reason: lotConflictReason || 'Cannot spare units without breaching ' + source.policy.reserve + '-unit reserve or expiry window' });
    }
  }
  return results;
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

  const briefs = [];
  for (const a of alerts) {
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

    const actions = [];
    for (const p of matched) {
      actions.push('Approve transfer of ' + p.quantity + ' units from ' + p.from + ' (lot ' + p.lot + ', arrives ' + p.arrival + ', saves ' + p.savedExpiry + ' expiring units)');
    }
    if (a.procurement && (a.procurement.quantity > 0 || a.procurement.uncovered > 0)) {
      actions.push('Place emergency procurement order for ' + a.procurement.quantity + ' units (ETA ' + a.procurement.arrival + '; ' + a.procurement.uncovered + ' units uncovered prior to supplier arrival)');
    }
    if (!actions.length) {
      actions.push('Configure a safety reserve / lead-time policy and initiate emergency supplier replenishment.');
    }

    const prevented = sum(matched.map(m => m.prevented));
    const savedExp = sum(matched.map(m => m.savedExpiry));
    const impact = matched.length
      ? 'Prevents ' + prevented + ' of ' + a.unmet + ' unmet units' + (savedExp > 0 ? ' and avoids ' + savedExp + ' expiring units' : '') + '.'
      : 'Unmitigated gap of ' + a.unmet + ' units until replenishment arrives.';

    briefs.push({
      id: key(a.facility, a.product),
      facility: a.facility,
      product: a.product,
      severity: leadDaysLeft <= 3 || (a.remainingAfterProposal ?? a.unmet) > 0 ? 'high' : 'medium',
      title: a.product + ' stockout risk at ' + a.facility + ' (' + a.firstShort + ')',
      why,
      affected,
      action: actions.join(' • '),
      impact
    });
  }

  for (const e of expiry) {
    if ((e.wasteAfterProposals ?? 0) > 0 && !briefs.some(b => b.product === e.product && b.facility === e.facility)) {
      briefs.push({
        id: 'EXP|' + e.facility + '|' + e.product + '|' + e.lot,
        facility: e.facility,
        product: e.product,
        severity: e.daysToExpiry <= 7 ? 'high' : 'medium',
        title: 'Expiry wastage alert: ' + e.product + ' lot ' + e.lot + ' at ' + e.facility,
        why: e.quantity + ' unreserved units expire on ' + e.expiry + ' (' + (e.daysToExpiry < 0 ? 'already expired' : 'in ' + e.daysToExpiry + ' days') + '). Current local consumption will leave ~' + e.wasteAfterProposals + ' units unused.',
        affected: 'Facility ' + e.facility + ' holds surplus lot ' + e.lot + '.',
        action: e.recommendedAction,
        impact: 'Recovering or rotating this stock prevents up to ' + e.wasteAfterProposals + ' units of medicine wastage.'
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

function analyze(s, start, days = 14, focus, options = {}) {
  const demandMultiplier = clamp(Number(options.demandMultiplier ?? 1) || 1, 0.5, 3);
  const transitOffset = clamp(Math.round(Number(options.transitOffset ?? 0) || 0), 0, 30);

  const asOf = options.asOf ?? start;
  const dayOffset = Math.max(0, diffDays(asOf, start));
  const groups = new Map();
  const group = (facility, product) => {
    const id = key(facility, product);
    if (!groups.has(id)) {
      groups.set(id, { facility, product, stock: [], incoming: [], history: [], policy: null, reservedOutbound: 0 });
    }
    return groups.get(id);
  };

  for (const f of s.facilities || []) {
    for (const prod of s.products || []) {
      group(f.code, prod.code);
    }
  }
  for (const p of s.policies) group(p.facility, p.product).policy = p;
  for (const b of s.batches) group(b.facility, b.product).stock.push({ ...b });
  for (const d of s.demand) group(d.facility, d.product).history.push(d);

  const overdue = [];
  for (const x of s.inbound) {
    if (x.arrival < asOf) overdue.push({ ref: x.ref, arrival: x.arrival, facility: x.facility, product: x.product, quantity: x.quantity });
    else group(x.facility, x.product).incoming.push(x);
  }
  for (const t of s.transfers.filter(t => t.status === 'approved')) {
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
    if (dayOffset) {
      const projectedStart = project({ ...g, f: g.f ?? { predict: () => 0 } }, asOf, dayOffset, { demandMultiplier });
      // Retain already-expired and newly-expired residuals for the expiry report.
      const expired = projectedStart.expired.map(b => ({ ...b, facility: g.facility, product: g.product }));
      g.previewExpired = expired;
      const byLot = new Map();
      for (const b of projectedStart.endingLots) {
        const id = b.lot + '|' + b.expiry;
        const old = byLot.get(id);
        byLot.set(id, { ...b, quantity: b.quantity + (old?.quantity ?? 0) });
      }
      g.stock = [...byLot.values()];
      g.incoming = g.incoming.filter(x => x.arrival >= start);
    }
  }

  const expiry = [];
  const unforecast = [];
  const alerts = [];
  const proposals = [];
  const projected = new Map();
  const routesByTarget = indexBy(s.routes, r => r.to);
  const expiryHorizon = Math.max(days, 30);
  const expiryCutoff = plus(start, 30);

  for (const g of groups.values()) {
    const firstExpiryRow = expiry.length;
    for (const b of [...g.stock, ...(g.previewExpired ?? [])]) {
      if (b.quantity && b.expiry <= expiryCutoff) {
        const dExp = diffDays(start, b.expiry);
        expiry.push({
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
        });
      }
    }

    const hasAnyData = g.stock.length || g.history.length || g.policy || g.incoming.length;
    if (!g.f) {
      if (hasAnyData) unforecast.push({ facility: g.facility, product: g.product });
      continue;
    }

    const p = project(g, start, days, { demandMultiplier });
    projected.set(key(g.facility, g.product), p);

    const expiryRows = expiry.slice(firstExpiryRow).filter(row => row.daysToExpiry >= 0);
    if (expiryRows.length) {
      const p30 = days === expiryHorizon ? p : project(g, start, expiryHorizon, { demandMultiplier });
      for (const row of expiryRows) {
        row.projectedWaste = sum(p30.expired.filter(x => x.lot === row.lot && x.expiry === row.expiry).map(x => x.quantity));
        row.wasteAfterProposals = row.projectedWaste;
      }
    }

    const avgDailyDemand = Number(mean(p.rows.map(r => r.demand)).toFixed(2));
    const onHand = sum(g.stock.filter(b => b.expiry >= start).map(b => b.quantity));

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
        avgDailyDemand,
        onHand
      });
    }
  }

  const favored = a => (focus && a.facility === focus.to && a.product === focus.product ? 0 : 1);
  alerts.sort((a, b) => favored(a) - favored(b) || a.firstShort.localeCompare(b.firstShort) || b.unmet - a.unmet || a.facility.localeCompare(b.facility));

  for (const a of alerts) {
    const g = group(a.facility, a.product);
    const before = project(g, start, days, { demandMultiplier });
    const routes = routesByTarget.get(a.facility) ?? [];
    a.evaluatedDonors = evaluateDonors(a, g, before, groups, s.facilities || [], routes, start, days, demandMultiplier, transitOffset);
    if (!before.unmet) continue;

    // Iteratively match best donor lots until shortage is closed or no eligible transfer exists
    let current = before;
    let safety = 0;
    while (current.unmet > 0 && safety < 10) {
      safety++;
      let best = null;
      for (const route of routes) {
        const source = groups.get(key(route.from, a.product));
        const transitDays = Math.max(1, route.days + transitOffset);
        const arrival = plus(start, transitDays);
        if (!source?.f || !source.policy || arrival > current.firstShort) continue;
        const baseline = project(source, start, days, { demandMultiplier });
        if (baseline.unmet || baseline.rows.some(r => r.remaining < source.policy.reserve)) continue;

        for (const b of source.stock) {
          if (b.expiry < arrival || !b.quantity) continue;
          if ([...g.stock, ...g.incoming].some(existing => existing.lot === b.lot && existing.expiry !== b.expiry)) continue;

          let low = 1;
          let high = Math.min(b.quantity, current.unmet);
          while (low <= high) {
            const quantity = Math.floor((low + high) / 2);
            const donor = project(source, start, days, { remove: { lot: b.lot, expiry: b.expiry, quantity }, demandMultiplier });
            const rec = project(g, start, days, { arrival: { arrival, lot: b.lot, expiry: b.expiry, quantity, trial: true }, demandMultiplier });
            if (donor.unmet || donor.rows.some(r => r.remaining < source.policy.reserve) || rec.transferUsed < quantity) {
              high = quantity - 1;
              continue;
            }
            low = quantity + 1;
            const prevented = current.unmet - rec.unmet;
            if (!prevented) continue;

            const saved =
              sum(baseline.expired.map(r => r.quantity)) +
              sum(current.expired.map(r => r.quantity)) -
              sum(donor.expired.map(r => r.quantity)) -
              sum(rec.expired.map(r => r.quantity));
            const offer = {
              from: source.facility,
              to: a.facility,
              product: a.product,
              lot: b.lot,
              expiry: b.expiry,
              arrival,
              transitDays,
              quantity,
              prevented,
              savedExpiry: saved,
              donorMinimum: Math.min(...donor.rows.map(r => r.remaining)),
              reserve: source.policy.reserve
            };
            if (
              !best ||
              offer.prevented > best.prevented ||
              (offer.prevented === best.prevented &&
                (offer.savedExpiry > best.savedExpiry || (offer.savedExpiry === best.savedExpiry && offer.arrival < best.arrival)))
            ) {
              best = offer;
            }
          }
        }
      }
      if (!best) break;
      proposals.push(best);
      group(best.from, best.product).stock.find(b => b.lot === best.lot && b.expiry === best.expiry).quantity -= best.quantity;
      g.incoming.push(best);
      current = project(g, start, days, { demandMultiplier });
    }

    const after = current;
    a.remainingAfterProposal = after.unmet;
    a.afterTimeline = after.rows;
    if (g.policy) {
      const arrival = plus(start, g.policy.leadDays);
      a.procurement = {
        arrival,
        quantity: sum(after.rows.filter(r => r.date >= arrival).map(r => r.unmet)),
        uncovered: sum(after.rows.filter(r => r.date < arrival).map(r => r.unmet))
      };
    } else {
      a.procurement = null;
    }
  }

  // Reuse the same final expiry projection for every lot in a facility/product pair.
  const finalExpiry = new Map();
  for (const row of expiry) {
    if (row.daysToExpiry < 0) continue;
    const g = groups.get(key(row.facility, row.product));
    if (g?.f) {
      if (!finalExpiry.has(g)) finalExpiry.set(g, project(g, start, expiryHorizon, { demandMultiplier }).expired);
      row.wasteAfterProposals = sum(finalExpiry.get(g).filter(x => x.lot === row.lot && x.expiry === row.expiry).map(x => x.quantity));
    }
    const matchingProposals = proposals.filter(p => p.from === row.facility && p.product === row.product && p.lot === row.lot);
    if (matchingProposals.length) {
      const totalMoved = sum(matchingProposals.map(p => p.quantity));
      const targets = matchingProposals.map(p => p.to).join(', ');
      row.recommendedAction =
        'Redistribute ' + totalMoved + ' units to ' + targets +
        (row.wasteAfterProposals > 0 ? '; prioritize FEFO dispensing for remaining ' + row.wasteAfterProposals + ' unused units' : ' (eliminates projected waste)');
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

  // Build full cross-facility Inventory Matrix & network-wide Procurement Plan
  const matrix = [];
  const procurementPlan = [];

  for (const g of groups.values()) {
    const usableLots = g.stock.filter(b => b.expiry >= start && b.quantity > 0).sort((a, b) => a.expiry.localeCompare(b.expiry));
    const onHand = sum(usableLots.map(b => b.quantity));
    const inboundQty = sum(g.incoming.filter(x => !x.from).map(x => x.quantity));
    const proposedInQty = sum(proposals.filter(p => p.to === g.facility && p.product === g.product).map(p => p.quantity));
    const proposedOutQty = sum(proposals.filter(p => p.from === g.facility && p.product === g.product).map(p => p.quantity));
    const earliestExpiry = usableLots[0]?.expiry ?? null;
    const expiringWithin30 = sum(usableLots.filter(b => b.expiry <= expiryCutoff).map(b => b.quantity));

    let avgDailyDemand = null;
    let daysOfCover = null;
    let status = 'insufficient-data';
    let firstShort = null;

    if (g.f) {
      const baseProj = projected.get(key(g.facility, g.product));
      avgDailyDemand = Number(mean(baseProj.rows.map(r => r.demand)).toFixed(2));
      daysOfCover = avgDailyDemand > 0 ? Number((onHand / avgDailyDemand).toFixed(1)) : onHand > 0 ? 99 : 0;
      firstShort = baseProj.firstShort;

      const hasExpiryRisk = expiry.some(e => e.facility === g.facility && e.product === g.product && (e.wasteAfterProposals ?? 0) > 0);
      if (firstShort) {
        status = diffDays(start, firstShort) <= 4 ? 'stockout-imminent' : 'critical';
      } else if (g.policy && onHand <= g.policy.reserve) {
        status = 'low';
      } else if (hasExpiryRisk) {
        status = 'expiring-risk';
      } else if (daysOfCover !== null && daysOfCover >= 21 && (!g.policy || onHand > g.policy.reserve * 2)) {
        status = 'surplus';
      } else {
        status = 'healthy';
      }

      if (g.policy) {
        const procHorizon = Math.max(days, g.policy.leadDays + 7);
        const afterProj = project(g, start, procHorizon, { demandMultiplier });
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
  expiry.sort((a, b) => a.daysToExpiry - b.daysToExpiry || (b.projectedWaste ?? 0) - (a.projectedWaste ?? 0));

  const decisions = buildDecisions(start, days, alerts, expiry, proposals, procurementPlan, overdue);

  return {
    start,
    days,
    simulation: { demandMultiplier, transitOffset, dayOffset, asOf, readOnly: dayOffset !== 0 || demandMultiplier !== 1 || transitOffset !== 0 || days !== 14 },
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
