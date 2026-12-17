import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import {
  createAlertTicket,
  fetchExistingAlerts,
  fetchResolvedAlertKeys,
  postConfluenceRiskComment,
  postJiraComment,
} from './api/atlassianService';
import { parseContractPage } from './math/contractParser';
import { evaluateContract, summarizePortfolio } from './math/riskEngine';

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function fetchContracts() {
  try {
    const cql = 'type=page AND label="vendor-contract"';
    const response = await api
      .asApp()
      .requestConfluence(
        route`/wiki/rest/api/content/search?cql=${cql}&expand=body.storage,space`
      );

    if (!response.ok) {
      return { error: `Confluence API error (${response.status}): ${await response.text()}` };
    }

    const data = await response.json();
    const contracts = (data.results || []).map((page) => ({
      pageId: page.id,
      title: page.title,
      spaceName: page.space?.name || 'Unknown Space',
      confluencePageUrl: `/wiki${page._links?.webui || ''}`,
      content: stripHtml(page.body?.storage?.value || ''),
    }));

    return { totalFound: contracts.length, contracts };
  } catch (error) {
    return { error: `Failed to fetch Confluence contracts: ${error.message}` };
  }
}

export async function auditContract(payload) {
  try {
    const {
      vendorName,
      annualCost,
      renewalDate,
      noticePeriodDays,
      confluencePageUrl,
      pageId,
      category,
    } = payload;

    const evaluated = evaluateContract({
      vendorName,
      annualCost,
      renewalDate,
      noticeDays: noticePeriodDays,
      confluenceUrl: confluencePageUrl,
      category: category || null,
    });

    const ticket = await createAlertTicket(evaluated);

    // Closed-loop automation: post a warning comment back to the source Confluence page
    let confluenceCommentPosted = false;
    if (ticket.created && ticket.issueKey && pageId) {
      const confComment = await postConfluenceRiskComment(pageId, evaluated, ticket.issueKey);
      confluenceCommentPosted = Boolean(confComment?.commented);
    }

    const audits = (await kvs.get('contract_audits')) || {};
    const existingRecord = audits[evaluated.vendorName] || {};

    audits[evaluated.vendorName] = {
      vendorName: evaluated.vendorName,
      annualCost: evaluated.annualCost,
      renewalDate,
      noticeDays: Number(noticePeriodDays),
      confluenceUrl: confluencePageUrl,
      pageId: pageId || existingRecord.pageId || null,
      category: category || existingRecord.category || null,
      jiraTicketKey: ticket.issueKey || existingRecord.jiraTicketKey || null,
      lastAuditedAt: new Date().toISOString(),
    };
    await kvs.set('contract_audits', audits);

    return {
      status: 'AUDITED',
      vendorName: evaluated.vendorName,
      annualCost: evaluated.annualCost,
      renewalDate,
      cancellationDeadline: evaluated.cutoffDate,
      daysUntilCutoff: evaluated.daysRemaining,
      riskLevel: evaluated.riskLevel,
      urgencyScore: evaluated.urgencyScore,
      urgencyBadge: evaluated.urgencyBadge,
      riskReasons: evaluated.riskReasons,
      message: evaluated.message,
      jiraTicketKey: audits[evaluated.vendorName].jiraTicketKey,
      ticketCreated: !!ticket.created,
      confluenceCommentPosted,
      note: ticket.reason || null,
    };
  } catch (error) {
    return { error: `Audit failed for ${payload?.vendorName}: ${error.message}` };
  }
}

async function runFullPortfolioAudit() {
  const fetched = await fetchContracts();
  if (fetched.error) {
    return { error: fetched.error, auditedCount: 0 };
  }

  const results = [];
  for (const page of fetched.contracts) {
    const parsed = parseContractPage(page);
    if (!parsed.renewalDate) continue;

    const res = await auditContract({
      vendorName: parsed.vendorName,
      annualCost: parsed.annualCost,
      renewalDate: parsed.renewalDate,
      noticePeriodDays: parsed.noticeDays,
      confluencePageUrl: parsed.confluenceUrl,
      pageId: page.pageId,
      category: parsed.category || null,
    });
    results.push(res);
  }

  return {
    auditedCount: results.length,
    ranAt: new Date().toISOString(),
    results,
  };
}

export async function scheduledAudit() {
  const summary = await runFullPortfolioAudit();
  console.log('Scheduled ContractGuard audit completed:', JSON.stringify(summary));
  return summary;
}

export async function draftVendorNotice(payload) {
  try {
    const queryName = String(payload?.vendorName || '').trim().toLowerCase();
    const mode = String(payload?.noticeType || 'cancellation').toLowerCase().includes('renegot')
      ? 'renegotiation'
      : 'cancellation';

    const audits = (await kvs.get('contract_audits')) || {};
    const match = Object.values(audits).find(
      (c) =>
        c.vendorName.toLowerCase() === queryName ||
        c.vendorName.toLowerCase().includes(queryName)
    );

    if (!match) {
      return {
        error: `No audited contract found for "${payload?.vendorName}". Run a contract audit first.`,
      };
    }

    const evaluated = evaluateContract(match);
    const today = new Date().toISOString().split('T')[0];
    const costFormatted = `$${Number(evaluated.annualCost || 0).toLocaleString('en-US')}`;

    const subject =
      mode === 'renegotiation'
        ? `Request for Commercial Term Review & Renewal Pricing — ${evaluated.vendorName}`
        : `Formal Notice of Non-Renewal & Auto-Renewal Cancellation — ${evaluated.vendorName}`;

    const noticeText =
      mode === 'renegotiation'
        ? `Date: ${today}\nTo: Account Management & Billing Team, ${evaluated.vendorName}\nSubject: ${subject}\n\nDear ${evaluated.vendorName} Team,\n\nWe are reviewing our upcoming Master Services Agreement renewal scheduled for ${evaluated.renewalDate} (current annual commitment: ${costFormatted}, subject to a ${evaluated.noticeDays}-day notice period ending ${evaluated.cutoffDate}).\n\nWhile we value our partnership, we are currently benchmarking vendor spend across our infrastructure stack. Please provide revised multi-year or volume-adjusted renewal pricing and confirm removal of automatic renewal clauses prior to ${evaluated.cutoffDate} so we can complete our internal procurement review.\n\nSincerely,\nProcurement & Legal Operations`
        : `Date: ${today}\nTo: Legal & Billing Notices, ${evaluated.vendorName}\nSubject: ${subject}\n\nDear ${evaluated.vendorName} Team,\n\nPursuant to the termination and renewal provisions of our Agreement (scheduled renewal date: ${evaluated.renewalDate}; required notice period: ${evaluated.noticeDays} days; cancellation cutoff: ${evaluated.cutoffDate}), please accept this letter as formal written notice that we elect NOT to renew our subscription (${costFormatted}/year) upon expiration of the current term.\n\nPlease confirm receipt of this non-renewal notice in writing and ensure no automatic renewal invoice is generated after ${evaluated.renewalDate}.\n\nSincerely,\nProcurement & Legal Operations`;

    let commentPosted = false;
    if (evaluated.jiraTicketKey) {
      const commentRes = await postJiraComment(
        evaluated.jiraTicketKey,
        `ContractGuard Drafted ${mode === 'renegotiation' ? 'Renegotiation' : 'Cancellation'} Notice`,
        noticeText
      );
      commentPosted = commentRes.commented;
    }

    return {
      vendorName: evaluated.vendorName,
      noticeType: mode,
      subject,
      noticeText,
      jiraTicketKey: evaluated.jiraTicketKey || null,
      commentPostedToJira: commentPosted,
    };
  } catch (error) {
    return { error: `Failed to draft vendor notice: ${error.message}` };
  }
}

async function buildDashboardPayload() {
  const audits = (await kvs.get('contract_audits')) || {};
  const auditList = Object.values(audits);
  const ticketKeys = auditList.map((item) => item.jiraTicketKey).filter(Boolean);

  const [alerts, resolvedLookup] = await Promise.all([
    fetchExistingAlerts(),
    fetchResolvedAlertKeys(ticketKeys),
  ]);

  const resolvedKeys = resolvedLookup?.resolved || new Set();
  const debugDetails = resolvedLookup?.debugDetails || [];

  const normalizedResolvedKeys = new Set(
    [...(resolvedKeys || [])].map((k) => String(k).trim().toUpperCase())
  );

  const contracts = auditList.map((item) => {
    const evaluated = evaluateContract(item);
    const normalizedKey = item.jiraTicketKey
      ? String(item.jiraTicketKey).trim().toUpperCase()
      : null;
    const isResolved = Boolean(normalizedKey && normalizedResolvedKeys.has(normalizedKey));

    return {
      ...evaluated,
      resolved: isResolved,
      effectiveRiskLevel: isResolved ? 'RESOLVED' : evaluated.riskLevel,
    };
  });

  const activeContracts = contracts.filter((c) => !c.resolved);
  const summary = summarizePortfolio(activeContracts);
  summary.totalContracts = contracts.length;
  summary.totalSpend = contracts.reduce((sum, c) => sum + (Number(c.annualCost) || 0), 0);
  summary.resolvedCount = contracts.filter((c) => c.resolved).length;

  return {
    summary,
    contracts,
    alerts,
    _debug: {
      ticketKeys,
      resolvedKeys: [...normalizedResolvedKeys],
      lookupDebug: debugDetails,
    },
  };
}

const resolver = new Resolver();

resolver.define('getDashboard', async () => {
  return buildDashboardPayload();
});

resolver.define('runFullAudit', async () => {
  const auditSummary = await runFullPortfolioAudit();
  const dashboard = await buildDashboardPayload();
  return { ...dashboard, auditSummary };
});

export const handler = resolver.getDefinitions();

