"use strict";

function answerQuestion(question, snapshot, plan) {
  const q = String(question || '').trim();
  if (!q) return { answer: 'Ask about predicted shortages, donor transfers, expiring lots, procurement plans, or a specific facility or medicine.', citations: [] };

  const lower = q.toLowerCase();
  const facMatches = (snapshot.facilities || []).filter(f =>
    lower.includes(f.code.toLowerCase()) || lower.includes(f.name.toLowerCase())
  );
  const prodMatches = (snapshot.products || []).filter(p =>
    lower.includes(p.code.toLowerCase()) || lower.includes(p.name.toLowerCase())
  );

  // Specific facility or medicine query
  if (facMatches.length || prodMatches.length) {
    const fCodes = new Set(facMatches.map(f => f.code));
    const pCodes = new Set(prodMatches.map(p => p.code));

    const matchAlerts = plan.alerts.filter(a =>
      (!fCodes.size || fCodes.has(a.facility)) && (!pCodes.size || pCodes.has(a.product))
    );
    const matchProposals = plan.proposals.filter(p =>
      (!fCodes.size || fCodes.has(p.to) || fCodes.has(p.from)) && (!pCodes.size || pCodes.has(p.product))
    );
    const matchExpiry = plan.expiry.filter(e =>
      (!fCodes.size || fCodes.has(e.facility)) && (!pCodes.size || pCodes.has(e.product))
    );
    const matchCells = plan.matrix.filter(m =>
      (!fCodes.size || fCodes.has(m.facility)) && (!pCodes.size || pCodes.has(m.product))
    );

    const lines = [];
    if (matchCells.length) {
      lines.push(
        'Inventory snapshot: ' +
        matchCells.map(m => `${m.facility} · ${m.product}: ${m.onHand} units (${m.daysOfCover ?? '?'}d cover, status: ${m.status})`).join('; ') + '.'
      );
    }
    if (matchAlerts.length) {
      for (const a of matchAlerts) {
        const brief = plan.decisions.briefs.find(b => b.facility === a.facility && b.product === a.product);
        if (brief) {
          lines.push(`Why ${a.facility} runs short of ${a.product}: ${brief.why}`);
          lines.push(`Donor evaluation: ${brief.affected}`);
          lines.push(`Recommended action: ${brief.action}`);
        }
      }
    } else if (matchProposals.length) {
      for (const p of matchProposals) {
        lines.push(`Proposed transfer: ${p.quantity} units of ${p.product} from ${p.from} to ${p.to} (lot ${p.lot}, arrives ${p.arrival}, prevents ${p.prevented} unmet units, saves ${p.savedExpiry} expiries).`);
      }
    }
    if (matchExpiry.length) {
      lines.push(
        'Expiry watch: ' +
        matchExpiry.map(e => `${e.facility} ${e.product} lot ${e.lot} (${e.quantity} units, expires ${e.expiry}, projected unused: ${e.wasteAfterProposals ?? 'N/A'}) — ${e.recommendedAction}`).join('; ') + '.'
      );
    }
    if (!lines.length) {
      return { answer: 'No active alerts, expiring batches, or inventory records match that facility or medicine filter.', citations: [] };
    }
    return {
      answer: lines.join('\n\n'),
      citations: [
        ...matchAlerts.map(a => `Alert:${a.facility}/${a.product}`),
        ...matchProposals.map(p => `Transfer:${p.from}->${p.to}/${p.lot}`)
      ]
    };
  }

  // Expiry questions
  if (/expir|waste|wastage|spoil|fefo/.test(lower)) {
    if (!plan.expiry.length) {
      return { answer: 'No unreserved inventory batches are expiring within the next 30 days.', citations: [] };
    }
    const atRisk = plan.expiry.filter(e => (e.wasteAfterProposals ?? e.projectedWaste ?? 0) > 0 || e.daysToExpiry <= 14);
    const list = (atRisk.length ? atRisk : plan.expiry).slice(0, 6);
    const totalSaved = plan.decisions.summaryMetrics.wasteSavedByTransfer;
    const remainingWaste = plan.decisions.summaryMetrics.totalProjectedWaste;
    return {
      answer:
        `${plan.expiry.length} batch(es) expire within 30 days. Proposed redistributions save ${totalSaved} expiring units, leaving ${remainingWaste} projected unused units.\n\n` +
        list.map(e => `• ${e.facility} · ${e.product} (lot ${e.lot}): ${e.quantity} units expiring ${e.expiry} (${e.daysToExpiry}d left). Action: ${e.recommendedAction}.`).join('\n'),
      citations: list.map(e => `Expiry:${e.facility}/${e.lot}`)
    };
  }

  // Procurement / ordering questions
  if (/procur|order|buy|purchas|replenish|lead/.test(lower)) {
    const urgent = plan.procurementPlan.filter(p => p.urgency !== 'healthy');
    if (!urgent.length) {
      return { answer: 'All facility–medicine pairs with policies currently have sufficient stock and inbound coverage through the replenishment horizon.', citations: [] };
    }
    return {
      answer:
        `${urgent.length} facility–medicine pair(s) need procurement attention:\n\n` +
        urgent.slice(0, 8).map(p =>
          `• ${p.facility} · ${p.product} [${p.urgency.toUpperCase()}]: order ${p.recommendedQty} units by ${p.orderByDate} (ETA ${p.deliveryDate}; ${p.onHand} on hand, reorder point ${p.reorderPoint}${p.uncoveredGap ? ', ' + p.uncoveredGap + ' units uncovered before supplier arrival' : ''}).`
        ).join('\n'),
      citations: urgent.slice(0, 8).map(p => `Procurement:${p.facility}/${p.product}`)
    };
  }

  // Transfer / redistribution questions
  if (/transfer|redistrib|move|donor|proposal|route/.test(lower)) {
    if (!plan.proposals.length) {
      return {
        answer: plan.alerts.length
          ? 'Shortages are projected, but no inter-facility transfer can arrive before the stockout date without breaching donor safety reserves. Check route transit times or place urgent procurement orders.'
          : 'No transfers are needed because there are no projected stockouts in the current horizon.',
        citations: []
      };
    }
    return {
      answer:
        `${plan.proposals.length} smart transfer proposal(s) prevent ${plan.decisions.summaryMetrics.unitsPreventedByTransfer} unmet units and save ${plan.decisions.summaryMetrics.wasteSavedByTransfer} expiring units:\n\n` +
        plan.proposals.map(p =>
          `• ${p.from} → ${p.to}: ${p.quantity} units of ${p.product} (lot ${p.lot}, arrives ${p.arrival}, expires ${p.expiry}). Donor retains at least ${p.donorMinimum} units (reserve: ${p.reserve}).`
        ).join('\n'),
      citations: plan.proposals.map(p => `Transfer:${p.from}->${p.to}/${p.lot}`)
    };
  }

  // Default: Executive decision support brief
  const m = plan.decisions.summaryMetrics;
  const topBriefs = plan.decisions.briefs.slice(0, 3);
  return {
    answer:
      `Network Risk: ${plan.decisions.riskLevel} (${plan.decisions.riskScore}/100). ${plan.decisions.headline}\n\n` +
      `Key numbers: ${m.totalAlerts} shortage alert(s), ${m.unitsPreventedByTransfer}/${m.totalUnmetUnits} unmet units covered by proposed transfers, ${m.expiringLotsCount} lot(s) expiring within 30 days, ${m.urgentProcurementCount} urgent procurement order(s).\n\n` +
      (topBriefs.length ? 'Top priorities:\n' + topBriefs.map(b => `• ${b.title}: ${b.action}`).join('\n') : ''),
    citations: topBriefs.map(b => b.id)
  };
}

module.exports = { answerQuestion };
