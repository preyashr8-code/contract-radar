import crypto from 'crypto';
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
import {
  evaluateContract,
  simulatePortfolioImpact,
  summarizePortfolio,
} from './math/riskEngine';

const WAR_ROOM_MARKER = '[ContractGuard War-Room]';

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const fmtMoney = (n) => `$${Number(n || 0).toLocaleString('en-US')}`;

// Seeded v1 benchmark oracle (Runs on Atlassian; no external egress)
const BENCHMARKS = {
  'data dog': { label: 'Data Dog Monitoring', medianCost: 24500, peers: 14 },
  datadog: { label: 'Data Dog Monitoring', medianCost: 24500, peers: 14 },
  'cloud scale': { label: 'Cloud Scale Hosting', medianCost: 34000, peers: 11 },
  linear: { label: 'Linear Enterprise MSA', medianCost: 19800, peers: 19 },
};

function getBenchmarkInsight(vendorName, annualCost) {
  const key = String(vendorName || '').toLowerCase();
  const entry = Object.entries(BENCHMARKS).find(([token]) => key.includes(token));
  if (!entry) return null;

  const { label, medianCost, peers } = entry[1];
  const cost = Number(annualCost) || 0;
  const diff = cost - medianCost;

  if (diff > 0) {
    return `Benchmark Alert: Market median for ${label} (${peers} anonymized peers) is ${fmtMoney(medianCost)}/yr — you're currently ${fmtMoney(diff)}/yr over market.`;
  }
  return `Benchmark Status: At ${fmtMoney(cost)}/yr, you are ${fmtMoney(Math.abs(diff))}/yr below the ${label} market median (${fmtMoney(medianCost)}/yr across ${peers} anonymized peers).`;
}

function computeAuditSeal({ issueKey, vendorName, lockedRate, timestamp, accountId }) {
  const payload = `${issueKey}|${vendorName}|${lockedRate}|${timestamp}|${accountId || 'system'}`;
  const fullHash = crypto.createHash('sha256').update(payload).digest('hex');
  return {
    fullHash,
    shortSeal: `sha256:${fullHash.slice(0, 6)}...${fullHash.slice(-4)}`,
  };
}

function extractAdfText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.text === 'string') return node.text;
  if (Array.isArray(node.content)) {
    return node.content.map(extractAdfText).join(' ');
  }
  return '';
}

function normalizeVendorToken(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b(hosting|monitoring|enterprise|msa|platform|software|cloud|inc|llc|ltd|corp|corporation)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function resolveCanonicalVendorName(rawName, candidateNames = []) {
  const cleaned = String(rawName || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Unknown Vendor';

  const lowerCleaned = cleaned.toLowerCase();
  for (const existing of candidateNames) {
    if (String(existing).trim().toLowerCase() === lowerCleaned) {
      return String(existing).trim();
    }
  }

  const targetCore = normalizeVendorToken(cleaned);
  if (!targetCore) return cleaned;

  for (const existing of candidateNames) {
    const existingStr = String(existing).trim();
    const existingCore = normalizeVendorToken(existingStr);
    if (!existingCore) continue;

    if (
      existingCore === targetCore ||
      (existingCore.length >= 4 && targetCore.startsWith(existingCore)) ||
      (targetCore.length >= 4 && existingCore.startsWith(targetCore))
    ) {
      return existingStr;
    }
  }

  return cleaned;
}

async function resolveConfluenceSpaceId(preferredPageId = null) {
  if (preferredPageId) {
    const pageRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${preferredPageId}`);
    if (pageRes.ok) {
      const pageData = await pageRes.json();
      if (pageData.spaceId) return pageData.spaceId;
    }
  }

  const audits = (await kvs.get('contract_audits')) || {};
  const fallbackPageId = Object.values(audits).find((c) => c.pageId)?.pageId || null;
  if (fallbackPageId) {
    const pageRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${fallbackPageId}`);
    if (pageRes.ok) {
      const pageData = await pageRes.json();
      if (pageData.spaceId) return pageData.spaceId;
    }
  }

  return null;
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
      spaceKey: page.space?.key || null,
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

    const audits = (await kvs.get('contract_audits')) || {};
    const canonicalVendorName = resolveCanonicalVendorName(vendorName, Object.keys(audits));
    const existingRecord = audits[canonicalVendorName] || {};

    const evaluated = evaluateContract({
      vendorName: canonicalVendorName,
      annualCost,
      renewalDate,
      noticeDays: noticePeriodDays,
      confluenceUrl: confluencePageUrl,
      category: category || null,
    });

    const ticket = existingRecord.jiraTicketKey
      ? { created: false, issueKey: existingRecord.jiraTicketKey, reason: 'Existing ticket linked' }
      : await createAlertTicket(evaluated);

    // Closed-loop automation: post a warning comment back to the source Confluence page
    let confluenceCommentPosted = false;
    if (ticket.created && ticket.issueKey && pageId) {
      const confComment = await postConfluenceRiskComment(pageId, evaluated, ticket.issueKey);
      confluenceCommentPosted = Boolean(confComment?.commented);
    }

    // Remove any older variant keys that normalize to this same canonical vendor
    const targetCore = normalizeVendorToken(evaluated.vendorName);
    for (const existingKey of Object.keys(audits)) {
      if (existingKey === evaluated.vendorName) continue;
      const existingCore = normalizeVendorToken(existingKey);
      if (
        targetCore &&
        existingCore &&
        (existingCore === targetCore ||
          (existingCore.length >= 4 && targetCore.startsWith(existingCore)) ||
          (targetCore.length >= 4 && existingCore.startsWith(targetCore)))
      ) {
        delete audits[existingKey];
      }
    }

    const resolvedTicketKey = existingRecord.jiraTicketKey || ticket.issueKey || null;

    audits[evaluated.vendorName] = {
      ...existingRecord,
      vendorName: evaluated.vendorName,
      annualCost: evaluated.annualCost,
      renewalDate,
      noticeDays: Number(noticePeriodDays),
      confluenceUrl: confluencePageUrl || existingRecord.confluenceUrl || null,
      pageId: pageId || existingRecord.pageId || null,
      category: category || existingRecord.category || null,
      jiraTicketKey: resolvedTicketKey,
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
      jiraTicketKey: resolvedTicketKey,
      ticketCreated: !!ticket.created,
      confluenceCommentPosted,
      note: ticket.reason || null,
    };
  } catch (error) {
    return { error: `Audit failed for ${payload?.vendorName}: ${error.message}` };
  }
}

export async function onConfluencePageUpdated(event) {
  try {
    const pageId = event?.content?.id;
    if (!pageId) return { skipped: true, reason: 'Missing content ID in event.' };

    const response = await api
      .asApp()
      .requestConfluence(
        route`/wiki/api/v2/pages/${pageId}?body-format=storage&include-labels=true`
      );

    if (!response.ok) {
      console.error(`Failed to fetch updated page ${pageId}: ${response.status}`);
      return { skipped: true, reason: `HTTP ${response.status}` };
    }

    const page = await response.json();
    const labels = (page.labels?.results || []).map((l) =>
      String(l.name || '').toLowerCase()
    );

    // Ignore regular pages and generated Executive Briefs
    if (!labels.includes('vendor-contract')) {
      return { skipped: true, reason: 'Not labeled vendor-contract.' };
    }

    const contractObj = {
      pageId: page.id,
      title: page.title,
      spaceName: 'Confluence',
      spaceKey: null,
      confluencePageUrl: `/wiki${page._links?.webui || ''}`,
      content: stripHtml(page.body?.storage?.value || ''),
    };

    const parsed = parseContractPage(contractObj);
    if (!parsed.renewalDate) {
      return { skipped: true, reason: 'No renewalDate found on updated page.' };
    }

    const result = await auditContract({
      vendorName: parsed.vendorName,
      annualCost: parsed.annualCost,
      renewalDate: parsed.renewalDate,
      noticePeriodDays: parsed.noticeDays,
      confluencePageUrl: parsed.confluenceUrl,
      pageId: page.id,
      category: parsed.category || null,
    });

    console.log(
      `Real-time Confluence event re-audited ${parsed.vendorName}:`,
      JSON.stringify(result)
    );
    return result;
  } catch (error) {
    console.error('onConfluencePageUpdated error:', error);
    return { error: error.message };
  }
}

async function appendNegotiatedRateToConfluence(
  pageId,
  vendorName,
  oldCost,
  newCost,
  savingsPct,
  issueKey,
  auditSeal = null
) {
  if (!pageId) return false;
  try {
    const getRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${pageId}?body-format=storage`);
    if (!getRes.ok) return false;

    const page = await getRes.json();
    const currentVersion = page.version?.number || 1;
    const existingBody = page.body?.storage?.value || '';
    const today = new Date().toISOString().split('T')[0];

    const sealLine = auditSeal
      ? ` | 🔒 <strong>Audit Seal:</strong> <code>${escapeHtml(auditSeal)}</code>`
      : '';

    const bannerHtml = `
      <p><strong>${WAR_ROOM_MARKER} Negotiated Rate Updated (${escapeHtml(today)})</strong> — Via Jira alert <strong>${escapeHtml(issueKey)}</strong>: ${escapeHtml(vendorName)} updated from ${escapeHtml(fmtMoney(oldCost))}/yr to <strong>${escapeHtml(fmtMoney(newCost))}/yr</strong> (${escapeHtml(String(savingsPct))}% reduction, saving ${escapeHtml(fmtMoney(oldCost - newCost))}/yr).${sealLine}</p>
    `.trim();

    const updateRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${pageId}`, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: pageId,
        status: 'current',
        title: page.title,
        body: {
          representation: 'storage',
          value: `${bannerHtml}\n${existingBody}`,
        },
        version: {
          number: currentVersion + 1,
          message: `ContractGuard War-Room updated rate for ${vendorName}`,
        },
      }),
    });

    return updateRes.ok;
  } catch (err) {
    console.error('appendNegotiatedRateToConfluence error:', err);
    return false;
  }
}

async function updateJiraSummaryRateLocked(issueKey, vendorName, newCost, cutoffDate = null) {
  try {
    const newSummary = cutoffDate
      ? `[RATE LOCKED] ${vendorName} Auto-Renewal Cutoff: ${cutoffDate} (${fmtMoney(newCost)}/yr - RATE LOCKED)`
      : `[RATE LOCKED] ${vendorName} Renewal (${fmtMoney(newCost)}/yr - RATE LOCKED)`;

    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}`, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fields: {
          summary: newSummary,
        },
      }),
    });

    return res.ok;
  } catch (err) {
    console.error('updateJiraSummaryRateLocked error:', err);
    return false;
  }
}

export async function onJiraCommentCreated(event) {
  try {
    console.log(
      'WAR-ROOM TRIGGER FIRED:',
      JSON.stringify({
        issueKey: event?.issue?.key,
        bodyType: typeof event?.comment?.body,
        rawBody: event?.comment?.body,
      })
    );

    const issueKey = String(event?.issue?.key || '').trim().toUpperCase();
    const rawBody = event?.comment?.body;
    const commentText = extractAdfText(rawBody).replace(/\s+/g, ' ').trim();

    if (!issueKey || !commentText) {
      const reason = 'Missing issueKey or comment text.';
      console.log('WAR-ROOM SKIPPED:', reason);
      return { skipped: true, reason };
    }

    // Infinite-loop guard: never respond to our own War-Room replies
    if (commentText.includes(WAR_ROOM_MARKER)) {
      const reason = 'Ignoring bot self-comment.';
      console.log('WAR-ROOM SKIPPED:', reason);
      return { skipped: true, reason };
    }

    // Look up matching audited contract by Jira ticket key
    const audits = (await kvs.get('contract_audits')) || {};
    const match = Object.values(audits).find(
      (c) => String(c.jiraTicketKey || '').trim().toUpperCase() === issueKey
    );

    if (!match) {
      const reason = `No ContractGuard contract linked to ${issueKey}.`;
      console.log('WAR-ROOM SKIPPED:', reason, 'Keys in KVS:', Object.values(audits).map((c) => c.jiraTicketKey));
      return { skipped: true, reason };
    }

    const pctMatch =
      commentText.match(/(\d+(?:\.\d+)?)\s*%\s*(?:off|discount|reduction)?/i) ||
      commentText.match(/offered\s*(\d+(?:\.\d+)?)\s*%/i);
    const isQuestion = /\?/.test(commentText) || /\bshould\s+we\b/i.test(commentText);
    const acceptIntent =
      !isQuestion && /\b(accept|approved|lock\s*in|agree|deal)\b/i.test(commentText);

    if (!pctMatch && !acceptIntent) {
      const reason = `No discount offer or approval intent detected in: "${commentText}"`;
      console.log('WAR-ROOM SKIPPED:', reason);
      return { skipped: true, reason };
    }

    const currentCost = Number(match.annualCost) || 0;
    const offerPct = pctMatch ? Math.min(90, Math.max(0, Number(pctMatch[1]))) : 0;
    const discountedCost = Math.round(currentCost * (1 - offerPct / 100));
    const dollarSavings = currentCost - discountedCost;
    const targetPct = Math.max(offerPct + 5, 18);
    const targetCost = Math.round(currentCost * (1 - targetPct / 100));

    // Check overlapping categories in portfolio for negotiation leverage
    const overlaps = Object.values(audits)
      .filter(
        (c) =>
          c.vendorName !== match.vendorName &&
          match.category &&
          c.category &&
          c.category.toLowerCase() === match.category.toLowerCase()
      )
      .map((c) => c.vendorName);

    const overlapLine =
      overlaps.length > 0
        ? `Portfolio Leverage: Overlapping spend detected in "${match.category}" with ${overlaps.join(', ')}. Use consolidation risk to push harder.`
        : `Portfolio Leverage: Annual spend represents a high-value renewal commitment (${fmtMoney(currentCost)}/yr).`;

    const benchmarkLine = getBenchmarkInsight(match.vendorName, currentCost);

    if (acceptIntent && offerPct > 0) {
      const lockedAt = new Date().toISOString();
      const approverAccountId = event?.comment?.author?.accountId || event?.atlassianId || 'unknown';
      const { fullHash, shortSeal } = computeAuditSeal({
        issueKey,
        vendorName: match.vendorName,
        lockedRate: discountedCost,
        timestamp: lockedAt,
        accountId: approverAccountId,
      });

      audits[match.vendorName] = {
        ...match,
        annualCost: discountedCost,
        lastNegotiatedAt: lockedAt,
        lastAuditSeal: fullHash,
        lastApprovedBy: approverAccountId,
      };
      await kvs.set('contract_audits', audits);

      const pageUpdated = await appendNegotiatedRateToConfluence(
        match.pageId,
        match.vendorName,
        currentCost,
        discountedCost,
        offerPct,
        issueKey,
        shortSeal
      );

      const evaluatedForTitle = evaluateContract(audits[match.vendorName]);
      const summaryUpdated = await updateJiraSummaryRateLocked(
        issueKey,
        match.vendorName,
        discountedCost,
        evaluatedForTitle.cutoffDate || null
      );

      const replyBody = [
        `${WAR_ROOM_MARKER} Offer Accepted & Synced`,
        `Vendor: ${match.vendorName}`,
        `Previous Annual Rate: ${fmtMoney(currentCost)}/yr`,
        `New Locked-In Rate: ${fmtMoney(discountedCost)}/yr (${offerPct}% off — saves ${fmtMoney(dollarSavings)}/yr)`,
        pageUpdated
          ? 'Confluence Contract Page: Updated automatically with the new negotiated rate.'
          : 'KVS Ledger Updated: Contract Radar now reflects the new rate.',
        summaryUpdated
          ? 'Jira Ticket Title: Updated automatically with the locked-in rate.'
          : '',
        `🔒 Audit Seal: ${shortSeal}`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const postRes = await postJiraComment(issueKey, `${WAR_ROOM_MARKER} Rate Locked`, replyBody);
      console.log('WAR-ROOM REPLIED (ACCEPTED):', JSON.stringify(postRes));
      return {
        handled: true,
        accepted: true,
        issueKey,
        newAnnualCost: discountedCost,
        pageUpdated,
        summaryUpdated,
        auditSeal: fullHash,
      };
    }

    const recommendation =
      offerPct >= 15
        ? `Recommendation: Strong offer (${offerPct}% off). Reply "Accept ${offerPct}% off" on this ticket to lock in ${fmtMoney(discountedCost)}/yr and auto-update Confluence.`
        : `Recommendation: Counter at ${targetPct}% off (${fmtMoney(targetCost)}/yr). ${fmtMoney(dollarSavings)}/yr saved so far is below our target benchmark.`;

    const counterBody = [
      `${WAR_ROOM_MARKER} Counter-Offer Analysis`,
      `Detected Vendor Offer: ${offerPct}% off ${match.vendorName} (${fmtMoney(currentCost)}/yr → ${fmtMoney(discountedCost)}/yr, saving ${fmtMoney(dollarSavings)}/yr).`,
      overlapLine,
      benchmarkLine,
      recommendation,
      `Suggested Counter-Offer Script:\n"Thank you for the ${offerPct}% proposal. Given our ongoing stack review, we can sign off immediately if you can bring the renewal to ${fmtMoney(targetCost)}/yr (${targetPct}% reduction) with auto-renewal disabled. Please confirm by end of day."`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const postRes = await postJiraComment(issueKey, `${WAR_ROOM_MARKER} Counter-Offer Ready`, counterBody);
    console.log('WAR-ROOM REPLIED (COUNTER):', JSON.stringify(postRes));
    return { handled: true, accepted: false, issueKey, offerPct, discountedCost, targetCost };
  } catch (error) {
    console.error('WAR-ROOM ERROR:', error);
    return { error: error.message };
  }
}

async function runFullPortfolioAudit() {
  const fetched = await fetchContracts();
  if (fetched.error) {
    return { error: fetched.error, auditedCount: 0 };
  }

  const parsedPages = [];
  for (const page of fetched.contracts) {
    const parsed = parseContractPage(page);
    if (parsed.renewalDate) {
      parsedPages.push({ page, parsed });
    }
  }

  const pageVendorNames = parsedPages.map(({ parsed }) => parsed.vendorName);
  const results = [];
  const activeVendorNames = new Set();

  for (const { page, parsed } of parsedPages) {
    const canonicalName = resolveCanonicalVendorName(parsed.vendorName, pageVendorNames);
    const res = await auditContract({
      vendorName: canonicalName,
      annualCost: parsed.annualCost,
      renewalDate: parsed.renewalDate,
      noticePeriodDays: parsed.noticeDays,
      confluencePageUrl: parsed.confluenceUrl,
      pageId: page.pageId,
      category: parsed.category || null,
    });

    if (res?.vendorName) {
      activeVendorNames.add(res.vendorName);
    }
    results.push(res);
  }

  // Prune stale vendor keys from KVS unless explicitly onboarded via raw clause extraction
  const audits = (await kvs.get('contract_audits')) || {};
  let removedStale = 0;
  for (const key of Object.keys(audits)) {
    if (!activeVendorNames.has(key) && !audits[key]?.clauseOnboarded) {
      delete audits[key];
      removedStale += 1;
    }
  }
  if (removedStale > 0) {
    await kvs.set('contract_audits', audits);
  }

  return {
    auditedCount: results.length,
    removedStale,
    ranAt: new Date().toISOString(),
    results,
  };
}

export async function extractAndOnboardClause(payload = {}) {
  try {
    const rawClause = String(payload?.rawText ?? payload?.clauseText ?? '').trim();
    if (!rawClause) {
      return { error: 'Please paste a contract clause before running Auto-Extract.' };
    }

    const audits = (await kvs.get('contract_audits')) || {};
    const requestedTitle = String(payload?.title || payload?.vendorName || '').trim();

    const parsed = parseContractPage({
      title: requestedTitle || '',
      content: rawClause,
    });

    const vendorName = resolveCanonicalVendorName(
      requestedTitle || parsed.vendorName,
      Object.keys(audits)
    );
    const annualCost =
      payload?.annualCost !== undefined && payload?.annualCost !== ''
        ? Number(payload.annualCost)
        : parsed.annualCost;
    const renewalDate = payload?.renewalDate || parsed.renewalDate;
    const noticeDays =
      payload?.noticeDays !== undefined && payload?.noticeDays !== ''
        ? Number(payload.noticeDays)
        : parsed.noticeDays || 30;
    const category = payload?.category || parsed.category || 'Vendor Subscription';

    if (!renewalDate) {
      return {
        error:
          'Could not detect a renewal or expiration date in the pasted clause. Include a date like "March 15, 2027" or "2027-03-15".',
      };
    }

    const spaceId = await resolveConfluenceSpaceId(payload?.pageId || null);
    if (!spaceId) {
      return {
        error:
          'Could not determine a Confluence spaceId. Ensure at least one audited vendor contract page exists first.',
      };
    }

    const pageTitle = requestedTitle || `${vendorName} MSA`;
    const storageBody = `
      <p><strong>Vendor Name:</strong> ${escapeHtml(vendorName)}</p>
      <p><strong>Annual Cost:</strong> ${escapeHtml(fmtMoney(annualCost))}</p>
      <p><strong>Renewal Date:</strong> ${escapeHtml(renewalDate)}</p>
      <p><strong>Notice Period:</strong> ${escapeHtml(String(noticeDays))} days</p>
      <p><strong>Category:</strong> ${escapeHtml(category)}</p>
      <h3>Extracted Raw Clause</h3>
      <p>${escapeHtml(rawClause)}</p>
    `.trim();

    let finalTitle = pageTitle;
    let createRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        spaceId,
        status: 'current',
        title: finalTitle,
        body: {
          representation: 'storage',
          value: storageBody,
        },
      }),
    });

    if (!createRes.ok && createRes.status === 400) {
      const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
      finalTitle = `${pageTitle} (${stamp})`;
      createRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          spaceId,
          status: 'current',
          title: finalTitle,
          body: {
            representation: 'storage',
            value: storageBody,
          },
        }),
      });
    }

    if (!createRes.ok) {
      return {
        error: `Failed to create Confluence contract page (${createRes.status}): ${await createRes.text()}`,
      };
    }

    const createdPage = await createRes.json();
    const pageUrl = `/wiki${createdPage._links?.webui || ''}`;

    const auditResult = await auditContract({
      vendorName,
      annualCost,
      renewalDate,
      noticePeriodDays: noticeDays,
      confluencePageUrl: pageUrl,
      pageId: createdPage.id,
      category,
    });

    if (auditResult?.error) {
      return auditResult;
    }

    const updatedAudits = (await kvs.get('contract_audits')) || {};
    if (updatedAudits[auditResult.vendorName]) {
      updatedAudits[auditResult.vendorName].clauseOnboarded = true;
      await kvs.set('contract_audits', updatedAudits);
    }

    return {
      onboarded: true,
      extracted: {
        vendorName,
        annualCost,
        renewalDate,
        noticeDays,
        category,
      },
      confluencePage: {
        id: createdPage.id,
        title: createdPage.title,
        url: pageUrl,
      },
      audit: auditResult,
    };
  } catch (error) {
    return { error: `Clause extraction failed: ${error.message}` };
  }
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
    const costFormatted = fmtMoney(evaluated.annualCost);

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

export async function simulateBudget(payload = {}) {
  try {
    const audits = (await kvs.get('contract_audits')) || {};
    const auditList = Object.values(audits);

    if (auditList.length === 0) {
      return {
        error: 'No audited contracts found in portfolio. Run a contract audit first.',
      };
    }

    const scenarios = [];

    if (payload?.cancelVendor) {
      for (const name of String(payload.cancelVendor)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        scenarios.push({ vendorName: name, cancel: true, discountPercent: 0 });
      }
    }

    if (payload?.discountVendor) {
      const pct =
        payload.discountPercent !== undefined && payload.discountPercent !== null
          ? Number(payload.discountPercent)
          : 0;
      scenarios.push({
        vendorName: String(payload.discountVendor).trim(),
        cancel: false,
        discountPercent: pct,
      });
    }

    if (payload?.additionalScenario) {
      const raw = String(payload.additionalScenario).trim();
      const pctMatch = raw.match(/(\d+(?:\.\d+)?)\s*%/);
      const isCancel = /\bcancel/i.test(raw);
      const cleanedName = raw
        .replace(/\bcancel\b/gi, '')
        .replace(/(\d+(?:\.\d+)?)\s*%/g, '')
        .replace(/\b(discount|on|for|with|and)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (cleanedName) {
        scenarios.push({
          vendorName: cleanedName,
          cancel: isCancel && !pctMatch,
          discountPercent: pctMatch ? Number(pctMatch[1]) : 0,
        });
      }
    }

    if (Array.isArray(payload?.scenarios)) {
      for (const item of payload.scenarios) {
        if (!item?.vendorName) continue;
        scenarios.push({
          vendorName: String(item.vendorName),
          cancel: Boolean(item.cancel),
          discountPercent:
            item.discountPercent !== undefined && item.discountPercent !== null
              ? Number(item.discountPercent)
              : 0,
        });
      }
    }

    if (Array.isArray(payload?.cancelVendors)) {
      for (const v of payload.cancelVendors) {
        if (!v) continue;
        scenarios.push({ vendorName: String(v), cancel: true, discountPercent: 0 });
      }
    }

    if (Array.isArray(payload?.discounts)) {
      for (const d of payload.discounts) {
        if (!d?.vendorName) continue;
        scenarios.push({
          vendorName: String(d.vendorName),
          cancel: false,
          discountPercent: Number(d.discountPercent ?? d.discount ?? 0),
        });
      }
    }

    const simulation = simulatePortfolioImpact(auditList, scenarios);
    const benchmarkAlerts = auditList
      .map((c) => getBenchmarkInsight(c.vendorName, c.annualCost))
      .filter(Boolean);

    return {
      ...simulation,
      benchmarkAlerts,
      formattedSummary: {
        baselineAnnualSpend: fmtMoney(simulation.baseline.annualSpend),
        simulatedAnnualSpend: fmtMoney(simulation.simulated.annualSpend),
        totalDollarsSaved: fmtMoney(simulation.simulated.totalDollarsSaved),
        savingsPercent: `${simulation.simulated.savingsPercent}%`,
        baselineAtRiskSpend: fmtMoney(simulation.baseline.atRiskSpend),
        simulatedAtRiskSpend: fmtMoney(simulation.simulated.atRiskSpend),
        atRiskReduction: fmtMoney(simulation.simulated.atRiskReduction),
        baselineUrgencyScore: `${simulation.baseline.averageUrgencyScore}/100`,
        simulatedUrgencyScore: `${simulation.simulated.averageUrgencyScore}/100`,
      },
    };
  } catch (error) {
    return { error: `Budget simulation failed: ${error.message}` };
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
      lastAuditSeal: item.lastAuditSeal || null,
      shortAuditSeal: item.lastAuditSeal
        ? `sha256:${item.lastAuditSeal.slice(0, 6)}...${item.lastAuditSeal.slice(-4)}`
        : null,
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

async function publishExecutiveBriefToConfluence() {
  const dashboard = await buildDashboardPayload();
  const { summary, contracts } = dashboard;

  const knownPageId = contracts.find((c) => c.pageId)?.pageId || null;
  const spaceId = await resolveConfluenceSpaceId(knownPageId);

  if (!spaceId) {
    return {
      error:
        'Could not determine Confluence spaceId. Run an audit on a vendor-contract page first.',
    };
  }

  const now = new Date();
  const dateStamp = now.toISOString().split('T')[0];
  const timeStamp = now.toTimeString().slice(0, 5);
  const title = `ContractGuard Executive Brief — ${dateStamp} ${timeStamp}`;

  const sortedContracts = [...contracts].sort(
    (a, b) => (b.urgencyScore || 0) - (a.urgencyScore || 0)
  );

  const tableRows = sortedContracts
    .map((c) => {
      const tier = c.effectiveRiskLevel || c.riskLevel;
      const tierColor =
        tier === 'CRITICAL'
          ? '#DE350B'
          : tier === 'WARNING'
          ? '#FF991F'
          : tier === 'RESOLVED'
          ? '#0052CC'
          : '#00875A';
      const vendorCell = c.confluenceUrl
        ? `<a href="${escapeHtml(c.confluenceUrl)}">${escapeHtml(c.vendorName)}</a>`
        : escapeHtml(c.vendorName);
      const jiraCell = c.jiraTicketKey
        ? `<a href="/browse/${escapeHtml(c.jiraTicketKey)}">${escapeHtml(c.jiraTicketKey)}</a>`
        : '—';

      return `
        <tr>
          <td><strong>${vendorCell}</strong></td>
          <td>${fmtMoney(c.annualCost)}</td>
          <td>${escapeHtml(c.cutoffDate || 'UNKNOWN')}</td>
          <td>${c.urgencyScore ?? '—'}/100</td>
          <td style="color:${tierColor};"><strong>${escapeHtml(tier)}</strong></td>
          <td>${jiraCell}</td>
        </tr>`;
    })
    .join('');

  const bodyHtml = `
    <p><em>Generated autonomously by <strong>ContractGuard Auditor</strong> on ${escapeHtml(dateStamp)} at ${escapeHtml(timeStamp)} UTC for CFO &amp; Procurement sign-off.</em></p>
    <h2>Executive Risk Snapshot</h2>
    <table>
      <tbody>
        <tr>
          <th>Total Tracked Spend</th>
          <th>Active Spend at Risk</th>
          <th>Due in Next 90 Days</th>
          <th>Open Critical Alerts</th>
        </tr>
        <tr>
          <td><strong>${fmtMoney(summary.totalSpend)}</strong> (${summary.totalContracts} contracts)</td>
          <td><strong>${fmtMoney(summary.atRiskSpend)}</strong></td>
          <td><strong>${fmtMoney(summary.next90Spend)}</strong></td>
          <td><strong>${summary.criticalCount}</strong></td>
        </tr>
      </tbody>
    </table>
    <h2>Vendor Contract Audit Ledger</h2>
    <table>
      <tbody>
        <tr>
          <th>Vendor</th>
          <th>Annual Cost</th>
          <th>Cancel Cutoff</th>
          <th>Urgency</th>
          <th>Risk Tier</th>
          <th>Jira Alert</th>
        </tr>
        ${tableRows}
      </tbody>
    </table>
  `.trim();

  // Create page using Confluence v2 API (matches write:page:confluence scope)
  const createRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      spaceId,
      status: 'current',
      title,
      body: {
        representation: 'storage',
        value: bodyHtml,
      },
    }),
  });

  if (!createRes.ok) {
    return {
      error: `Failed to publish Executive Brief (${createRes.status}): ${await createRes.text()}`,
    };
  }

  const createdPage = await createRes.json();
  return {
    published: true,
    pageId: createdPage.id,
    title: createdPage.title,
    pageUrl: `/wiki${createdPage._links?.webui || ''}`,
  };
}

export async function mcpServer(request) {
  const jsonHeaders = {
    'Content-Type': ['application/json'],
    'Access-Control-Allow-Origin': ['*'],
    'Access-Control-Allow-Methods': ['POST, GET, OPTIONS'],
    'Access-Control-Allow-Headers': ['Content-Type, Authorization'],
  };

  if (request.method === 'OPTIONS') {
    return { statusCode: 204, headers: jsonHeaders, body: '' };
  }

  let rpc;
  try {
    rpc = typeof request.body === 'string' ? JSON.parse(request.body) : request.body || {};
  } catch {
    return {
      statusCode: 400,
      headers: jsonHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
    };
  }

  const { id = 1, method, params = {} } = rpc;

  const reply = (result) => ({
    statusCode: 200,
    headers: jsonHeaders,
    body: JSON.stringify({ jsonrpc: '2.0', id, result }),
  });

  if (method === 'initialize') {
    return reply({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'contractguard-mcp', version: '1.0.0' },
    });
  }

  if (method === 'tools/list') {
    return reply({
      tools: [
        {
          name: 'get_at_risk_contracts',
          description: 'Returns all vendor contracts with CRITICAL or WARNING auto-renewal risk from ContractGuard KVS.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'get_total_savings',
          description: 'Returns total tracked spend, active spend at risk, and portfolio summary from ContractGuard.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'simulate_renewal',
          description: 'Simulates cancelling a vendor or applying a discount percentage to the live ContractGuard portfolio.',
          inputSchema: {
            type: 'object',
            properties: {
              cancelVendor: { type: 'string', description: 'Vendor name to simulate cancelling' },
              discountVendor: { type: 'string', description: 'Vendor name to simulate discounting' },
              discountPercent: { type: 'number', description: 'Discount percentage (0-100)' },
            },
          },
        },
        {
          name: 'verify_audit_seal',
          description: 'Returns the locked-in annual rate, approver ID, timestamp, and cryptographic SHA-256 Audit Seal for a vendor in ContractGuard.',
          inputSchema: {
            type: 'object',
            properties: {
              vendorName: { type: 'string', description: 'Vendor name (e.g. Data Dog)' },
            },
            required: ['vendorName'],
          },
        },
      ],
    });
  }

  if (method === 'tools/call') {
    const toolName = params.name;
    const args = params.arguments || {};

    if (toolName === 'get_at_risk_contracts') {
      const audits = (await kvs.get('contract_audits')) || {};
      const atRisk = Object.values(audits)
        .map((c) => evaluateContract(c))
        .filter((c) => c.riskLevel === 'CRITICAL' || c.riskLevel === 'WARNING')
        .sort((a, b) => (b.urgencyScore || 0) - (a.urgencyScore || 0));

      return reply({
        content: [{ type: 'text', text: JSON.stringify({ count: atRisk.length, contracts: atRisk }, null, 2) }],
      });
    }

    if (toolName === 'get_total_savings') {
      const audits = (await kvs.get('contract_audits')) || {};
      const evaluated = Object.values(audits).map((c) => evaluateContract(c));
      const summary = summarizePortfolio(evaluated);

      return reply({
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
      });
    }

    if (toolName === 'simulate_renewal') {
      const sim = await simulateBudget(args);
      return reply({
        content: [{ type: 'text', text: JSON.stringify(sim, null, 2) }],
      });
    }

    if (toolName === 'verify_audit_seal') {
      const query = String(args.vendorName || '').trim().toLowerCase();
      const audits = (await kvs.get('contract_audits')) || {};
      const match = Object.values(audits).find(
        (c) => String(c.vendorName || '').toLowerCase().includes(query)
      );

      if (!match) {
        return reply({
          content: [{ type: 'text', text: JSON.stringify({ found: false, message: `No contract found for "${args.vendorName}"` }) }],
        });
      }

      const shortSeal = match.lastAuditSeal
        ? `sha256:${match.lastAuditSeal.slice(0, 6)}...${match.lastAuditSeal.slice(-4)}`
        : null;

      return reply({
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                found: true,
                vendorName: match.vendorName,
                lockedAnnualCost: match.annualCost,
                jiraTicketKey: match.jiraTicketKey || null,
                lastNegotiatedAt: match.lastNegotiatedAt || null,
                lastApprovedBy: match.lastApprovedBy || null,
                shortAuditSeal: shortSeal,
                fullAuditSeal: match.lastAuditSeal || null,
                verified: Boolean(match.lastAuditSeal),
              },
              null,
              2
            ),
          },
        ],
      });
    }

    return {
      statusCode: 200,
      headers: jsonHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      }),
    };
  }

  return {
    statusCode: 200,
    headers: jsonHeaders,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    }),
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

resolver.define('publishExecutiveBrief', async () => {
  return publishExecutiveBriefToConfluence();
});

resolver.define('simulateBudget', async ({ payload }) => {
  return simulateBudget(payload);
});

resolver.define('extractAndOnboardClause', async ({ payload }) => {
  return extractAndOnboardClause(payload);
});

export const handler = resolver.getDefinitions();

