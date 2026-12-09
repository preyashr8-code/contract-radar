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
      riskScore: 0,
      jiraPriority: JIRA_PRIORITY.UNKNOWN,
    };
  }

  const cutoffObj = new Date(renewalObj.getTime() - noticeDays * MS_PER_DAY);
  const cutoffDate = cutoffObj.toISOString().split('T')[0];

  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const daysRemaining = Math.round((cutoffObj.getTime() - todayUtc) / MS_PER_DAY);

  let riskLevel = 'SAFE';
  if (daysRemaining <= 14) riskLevel = 'CRITICAL';
  else if (daysRemaining <= 45) riskLevel = 'WARNING';

  const isOverdue = daysRemaining < 0;
  const costText = `$${cost.toLocaleString('en-US')}`;

  let message;
  if (isOverdue) {
    message = `${vendor}: cancellation window closed ${formatDays(Math.abs(daysRemaining))} ago. ${costText} will auto-renew unless you negotiate.`;
  } else if (daysRemaining === 0) {
    message = `${vendor}: cancel TODAY (${cutoffDate}) or ${costText} will auto-renew.`;
  } else {
    message = `${vendor}: cancel by ${cutoffDate} (${formatDays(daysRemaining)} left) or ${costText} will auto-renew.`;
  }

  const riskScore = Math.round(cost / Math.max(daysRemaining, 1));

  return {
    ...contract,
    vendorName: vendor,
    annualCost: cost,
    cutoffDate,
    daysRemaining,
    riskLevel,
    isOverdue,
    message,
    riskScore,
    jiraPriority: JIRA_PRIORITY[riskLevel],
  };
}

export function summarizePortfolio(evaluatedContracts) {
  let totalSpend = 0;
  let atRiskSpend = 0;
  let criticalCount = 0;

  const spendByTier = {
    Critical: 0,
    Warning: 0,
    Safe: 0,
  };

  for (const item of evaluatedContracts) {
    const cost = parseCost(item.annualCost);
    totalSpend += cost;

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
  }

  const topRisks = [...evaluatedContracts]
    .filter((c) => c.riskLevel === 'CRITICAL' || c.riskLevel === 'WARNING')
    .sort((a, b) => b.riskScore - a.riskScore)
    .slice(0, 3);

  const next90Spend = evaluatedContracts
    .filter((c) => c.daysRemaining !== null && c.daysRemaining >= 0 && c.daysRemaining <= 90)
    .reduce((sum, c) => sum + parseCost(c.annualCost), 0);

  return {
    totalSpend,
    atRiskSpend,
    criticalCount,
    totalContracts: evaluatedContracts.length,
    next90Spend,
    topRisks,
    pieData: [
      { type: 'Critical', value: spendByTier.Critical },
      { type: 'Warning', value: spendByTier.Warning },
      { type: 'Safe', value: spendByTier.Safe },
    ],
  };
}

