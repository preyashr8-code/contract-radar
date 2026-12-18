const MS_PER_DAY = 86400000;
const JIRA_PRIORITY = {
  CRITICAL: 'Highest',
  WARNING: 'High',
  SAFE: 'Low',
  UNKNOWN: 'Medium',
};

const formatDays = (n) => `${n} day${n === 1 ? '' : 's'}`;

function parseCost(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, value) : 0;
  const n = Number(String(value ?? '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function parseDateUtc(value) {
  if (!value) return null;
  const str = String(value).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(str)
    ? new Date(`${str}T00:00:00Z`)
    : new Date(str);
  if (isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Computes a weighted 0–100 Urgency Score and plain-English reasons.
 * Breakdown:
 *  - Deadline Proximity: 0–50 pts
 *  - Annual Financial Exposure: 0–35 pts
 *  - Notice-Window Friction / Auto-Renew Penalty: 0–15 pts
 */
function calculateUrgency(daysRemaining, cost, noticeDays, isOverdue) {
  const reasons = [];

  // 1. Deadline Proximity (0–50 pts)
  let timePts = 0;
  if (isOverdue) {
    timePts = 50;
    reasons.push(`Cancellation window closed ${formatDays(Math.abs(daysRemaining))} ago.`);
  } else if (daysRemaining <= 7) {
    timePts = 46;
    reasons.push(`Extreme deadline pressure: only ${formatDays(daysRemaining)} left to cancel.`);
  } else if (daysRemaining <= 14) {
    timePts = 38;
    reasons.push(`Warning window: ${formatDays(daysRemaining)} until auto-renewal lock-in.`);
  } else if (daysRemaining <= 30) {
    timePts = 26;
    reasons.push(`Upcoming deadline in ${formatDays(daysRemaining)}.`);
  } else if (daysRemaining <= 45) {
    timePts = 18;
    reasons.push(`Review recommended soon (${formatDays(daysRemaining)} remaining).`);
  } else if (daysRemaining <= 90) {
    timePts = 8;
  } else {
    timePts = 2;
  }

  // 2. Financial Exposure (0–35 pts)
  let costPts = 0;
  if (cost >= 50000) {
    costPts = 35;
    reasons.push(`High annual spend exposure ($${cost.toLocaleString('en-US')}/yr).`);
  } else if (cost >= 25000) {
    costPts = 26;
    reasons.push(`Material annual spend ($${cost.toLocaleString('en-US')}/yr).`);
  } else if (cost >= 10000) {
    costPts = 17;
  } else if (cost >= 3000) {
    costPts = 10;
  } else {
    costPts = 4;
  }

  // 3. Notice-Window Friction (0–15 pts)
  let noticePts = 0;
  if (noticeDays >= 60) {
    noticePts = 15;
    reasons.push(`Strict ${noticeDays}-day cancellation notice requirement.`);
  } else if (noticeDays >= 30) {
    noticePts = 10;
    if (daysRemaining <= 45) {
      reasons.push(`Requires ${noticeDays}-day advance notice.`);
    }
  } else if (noticeDays >= 14) {
    noticePts = 5;
  }

  const urgencyScore = Math.min(100, Math.round(timePts + costPts + noticePts));
  return { urgencyScore, riskReasons: reasons };
}

export function evaluateContract(contract) {
  const renewalObj = parseDateUtc(contract.renewalDate);
  const rawNotice = contract.noticeDays;
  const noticeDays =
    rawNotice === null || rawNotice === undefined || String(rawNotice).trim() === ''
      ? NaN
      : Number(rawNotice);

  const cost = parseCost(contract.annualCost);
  const vendor = contract.vendorName || contract.vendor || 'This vendor';

  if (!renewalObj || isNaN(noticeDays) || noticeDays < 0) {
    return {
      ...contract,
      vendorName: vendor,
      annualCost: cost,
      cutoffDate: 'UNKNOWN',
      daysRemaining: null,
      riskLevel: 'UNKNOWN',
      isOverdue: false,
      message: `${vendor}: missing or invalid renewal date / notice period.`,
      urgencyBadge: 'Needs Review',
      riskScore: 0,
      urgencyScore: 0,
      riskReasons: ['Missing or invalid renewal date or notice period in Confluence page.'],
      jiraPriority: JIRA_PRIORITY.UNKNOWN,
    };
  }

  const cutoffObj = new Date(renewalObj.getTime() - noticeDays * MS_PER_DAY);
  const cutoffDate = cutoffObj.toISOString().split('T')[0];

  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysRemaining = Math.round((cutoffObj.getTime() - todayUtc) / MS_PER_DAY);

  // Updated threshold: <= 7 days is CRITICAL, 8–45 days is WARNING, > 45 days is SAFE
  let riskLevel = 'SAFE';
  if (daysRemaining <= 7) riskLevel = 'CRITICAL';
  else if (daysRemaining <= 45) riskLevel = 'WARNING';

  const isOverdue = daysRemaining < 0;
  const costText = `$${cost.toLocaleString('en-US')}`;

  let message;
  let urgencyBadge;
  if (isOverdue) {
    message = `${vendor}: cancellation window closed ${formatDays(Math.abs(daysRemaining))} ago. ${costText} will auto-renew unless you negotiate.`;
    urgencyBadge = `OVERDUE ${Math.abs(daysRemaining)}d`;
  } else if (daysRemaining === 0) {
    message = `${vendor}: cancel TODAY (${cutoffDate}) or ${costText} will auto-renew.`;
    urgencyBadge = 'DUE TODAY';
  } else {
    message = `${vendor}: cancel by ${cutoffDate} (${formatDays(daysRemaining)} left) or ${costText} will auto-renew.`;
    urgencyBadge = riskLevel === 'SAFE' ? `Safe (${daysRemaining}d)` : `Cancel in ${daysRemaining}d`;
  }

  const riskScore = Math.round(cost / Math.max(daysRemaining, 1));
  const { urgencyScore, riskReasons } = calculateUrgency(daysRemaining, cost, noticeDays, isOverdue);

  return {
    ...contract,
    vendorName: vendor,
    annualCost: cost,
    cutoffDate,
    daysRemaining,
    riskLevel,
    isOverdue,
    message,
    urgencyBadge,
    riskScore,
    urgencyScore,
    riskReasons,
    jiraPriority: JIRA_PRIORITY[riskLevel],
  };
}

export function summarizePortfolio(evaluatedContracts) {
  let totalSpend = 0;
  let atRiskSpend = 0;
  let criticalCount = 0;
  let overdueCount = 0;
  let urgencyTotal = 0;
  let scoredCount = 0;

  const spendByTier = {
    Critical: 0,
    Warning: 0,
    Safe: 0,
  };

  const categoryMap = new Map();

  for (const item of evaluatedContracts) {
    const cost = parseCost(item.annualCost);
    totalSpend += cost;

    if (item.isOverdue) overdueCount += 1;
    if (typeof item.urgencyScore === 'number' && item.riskLevel !== 'UNKNOWN') {
      urgencyTotal += item.urgencyScore;
      scoredCount += 1;
    }

    if (item.riskLevel === 'CRITICAL') {
      atRiskSpend += cost;
      criticalCount += 1;
      spendByTier.Critical += cost;
    } else if (item.riskLevel === 'WARNING') {
      atRiskSpend += cost;
      spendByTier.Warning += cost;
    } else if (item.riskLevel === 'SAFE') {
      spendByTier.Safe += cost;
    }

    if (item.category) {
      const key = String(item.category).trim().toLowerCase();
      if (!categoryMap.has(key)) categoryMap.set(key, []);
      categoryMap.get(key).push(item.vendorName || item.vendor || 'Unknown');
    }
  }

  const overlappingCategories = [...categoryMap.entries()]
    .filter(([, vendors]) => vendors.length > 1)
    .map(([category, vendors]) => ({ category, vendors }));

  const topRisks = [...evaluatedContracts]
    .filter((c) => c.riskLevel === 'CRITICAL' || c.riskLevel === 'WARNING')
    .sort((a, b) => (b.urgencyScore ?? 0) - (a.urgencyScore ?? 0) || b.riskScore - a.riskScore)
    .slice(0, 3);

  const next90Spend = evaluatedContracts
    .filter((c) => c.daysRemaining !== null && c.daysRemaining >= 0 && c.daysRemaining <= 90)
    .reduce((sum, c) => sum + parseCost(c.annualCost), 0);

  return {
    totalSpend,
    atRiskSpend,
    criticalCount,
    overdueCount,
    totalContracts: evaluatedContracts.length,
    next90Spend,
    averageUrgencyScore: scoredCount > 0 ? Math.round(urgencyTotal / scoredCount) : 0,
    overlappingCategories,
    topRisks,
    pieData: [
      { type: 'Critical', value: spendByTier.Critical },
      { type: 'Warning', value: spendByTier.Warning },
      { type: 'Safe', value: spendByTier.Safe },
    ],
  };
}

function matchScenarioForVendor(vendorName, scenarios) {
  const target = String(vendorName || '').trim().toLowerCase();
  if (!target || !Array.isArray(scenarios)) return null;

  // 1. Exact match first
  const exact = scenarios.find(
    (s) => String(s?.vendorName || '').trim().toLowerCase() === target
  );
  if (exact) return exact;

  // 2. Substring match in either direction (e.g., "Cloud Scale" matches "Cloud Scale Hosting")
  return (
    scenarios.find((s) => {
      const q = String(s?.vendorName || '').trim().toLowerCase();
      return q && (target.includes(q) || q.includes(target));
    }) || null
  );
}

/**
 * Simulates "what-if" renewal actions (cancel or percentage discount) across contracts.
 * Does not mutate the input contracts or live data.
 */
export function simulatePortfolioImpact(contracts, scenarios = []) {
  const baselineEvaluated = (contracts || []).map((c) => evaluateContract(c));
  const baselineSummary = summarizePortfolio(baselineEvaluated);

  const simulatedEvaluated = [];
  const breakdown = [];
  let totalDollarsSaved = 0;

  for (const base of baselineEvaluated) {
    const scenario = matchScenarioForVendor(base.vendorName, scenarios);
    const currentCost = parseCost(base.annualCost);
    const shouldCancel = Boolean(scenario?.cancel);
    const rawDiscount = Number(scenario?.discountPercent);
    const discountPercent =
      !shouldCancel && Number.isFinite(rawDiscount)
        ? Math.min(100, Math.max(0, rawDiscount))
        : 0;

    if (shouldCancel) {
      totalDollarsSaved += currentCost;
      breakdown.push({
        vendorName: base.vendorName,
        action: 'CANCEL',
        discountPercent: 0,
        previousAnnualCost: currentCost,
        simulatedAnnualCost: 0,
        dollarsSaved: currentCost,
        previousRiskLevel: base.riskLevel,
        simulatedRiskLevel: 'CANCELLED',
        previousUrgencyScore: base.urgencyScore,
        simulatedUrgencyScore: 0,
      });
      continue;
    }

    const discountedCost = Math.round(currentCost * (1 - discountPercent / 100));
    const saved = Math.max(0, currentCost - discountedCost);
    totalDollarsSaved += saved;

    const reEvaluated = evaluateContract({
      ...base,
      annualCost: discountedCost,
    });

    simulatedEvaluated.push(reEvaluated);
    breakdown.push({
      vendorName: base.vendorName,
      action: discountPercent > 0 ? `DISCOUNT_${discountPercent}%` : 'NO_CHANGE',
      discountPercent,
      previousAnnualCost: currentCost,
      simulatedAnnualCost: discountedCost,
      dollarsSaved: saved,
      previousRiskLevel: base.riskLevel,
      simulatedRiskLevel: reEvaluated.riskLevel,
      previousUrgencyScore: base.urgencyScore,
      simulatedUrgencyScore: reEvaluated.urgencyScore,
    });
  }

  const simulatedSummary = summarizePortfolio(simulatedEvaluated);
  const newAnnualSpend = simulatedEvaluated.reduce(
    (sum, c) => sum + parseCost(c.annualCost),
    0
  );

  return {
    scenariosApplied: scenarios || [],
    baseline: {
      annualSpend: baselineSummary.totalSpend,
      atRiskSpend: baselineSummary.atRiskSpend,
      criticalCount: baselineSummary.criticalCount,
      averageUrgencyScore: baselineSummary.averageUrgencyScore,
      activeContractCount: baselineEvaluated.length,
    },
    simulated: {
      annualSpend: newAnnualSpend,
      totalDollarsSaved,
      savingsPercent:
        baselineSummary.totalSpend > 0
          ? Number(((totalDollarsSaved / baselineSummary.totalSpend) * 100).toFixed(1))
          : 0,
      atRiskSpend: simulatedSummary.atRiskSpend,
      atRiskReduction: Math.max(0, baselineSummary.atRiskSpend - simulatedSummary.atRiskSpend),
      criticalCount: simulatedSummary.criticalCount,
      averageUrgencyScore: simulatedSummary.averageUrgencyScore,
      urgencyScoreDelta: simulatedSummary.averageUrgencyScore - baselineSummary.averageUrgencyScore,
      remainingContractCount: simulatedEvaluated.length,
    },
    breakdown,
  };
}




