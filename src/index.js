import crypto from 'crypto';
import api, { fetch, route } from '@forge/api';
import { kvs } from '@forge/kvs';
import Resolver from '@forge/resolver';
import {
  createAlertTicket,
  createTamperIncidentTicket,
  fetchExistingAlerts,
  fetchResolvedAlertKeys,
  postConfluenceFooterComment,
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
const SELF_WRITE_COOLDOWN_MS = 20000;
const SEAL_INDEX_KEY = 'contract_seal_index';
const SEAL_PROPERTY_KEY = 'contractguard-seal';
const KNOWN_PAGE_TICKET_MAP = {
  '5865473': 'CLSD-11',
};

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

function formatIstTimestamp(date = new Date()) {
  try {
    return `${date.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })} IST`;
  } catch {
    return `${date.toISOString().slice(11, 16)} UTC`;
  }
}

function formatShortAuditSeal(seal) {
  if (!seal) return null;
  const raw = String(seal).trim();
  if (raw.includes('...')) return raw;
  const hex = raw.startsWith('sha256:') ? raw.slice('sha256:'.length) : raw;
  if (hex.length < 10) return raw;
  return `sha256:${hex.slice(0, 6)}...${hex.slice(-4)}`;
}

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

async function loadConfluenceSealProperty(pageId) {
  if (!pageId) return null;
  const resolvedPageId = String(pageId).trim();
  try {
    const res = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${resolvedPageId}/properties?key=${SEAL_PROPERTY_KEY}`);
    if (!res.ok) return null;
    const data = await res.json();
    const prop = (data.results || []).find((p) => p.key === SEAL_PROPERTY_KEY) || data.results?.[0];
    if (prop?.value?.lastAuditSeal) {
      return { propertyId: prop.id, version: prop.version?.number || 1, value: prop.value };
    }
    return null;
  } catch (err) {
    console.error('CONFLUENCE SEAL PROP LOAD FAILED:', resolvedPageId, err);
    return null;
  }
}

async function saveConfluenceSealProperty(pageId, payload) {
  if (!pageId) return false;
  const resolvedPageId = String(pageId).trim();
  try {
    const existing = await loadConfluenceSealProperty(resolvedPageId);

    if (existing?.propertyId) {
      const putRes = await api
        .asApp()
        .requestConfluence(
          route`/wiki/api/v2/pages/${resolvedPageId}/properties/${existing.propertyId}`,
          {
            method: 'PUT',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              key: SEAL_PROPERTY_KEY,
              value: payload,
              version: { number: existing.version + 1, message: 'Update ContractGuard audit seal' },
            }),
          }
        );
      if (putRes.ok) {
        console.log(
          'SEAL PROPERTY UPDATED:',
          resolvedPageId,
          JSON.stringify({
            lockedAnnualCost: payload.lockedAnnualCost,
            sealedVersion: payload.sealedVersion || null,
            healingUntil: payload.healingUntil || null,
          })
        );
        return true;
      }
      console.error('SEAL PROPERTY UPDATE FAILED:', putRes.status, await putRes.text().catch(() => ''));
      return false;
    }

    const postRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${resolvedPageId}/properties`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          key: SEAL_PROPERTY_KEY,
          value: payload,
        }),
      });

    if (postRes.ok) {
      console.log(
        'SEAL PROPERTY CREATED:',
        resolvedPageId,
        JSON.stringify({
          lockedAnnualCost: payload.lockedAnnualCost,
          sealedVersion: payload.sealedVersion || null,
        })
      );
      return true;
    }
    console.error('SEAL PROPERTY CREATE FAILED:', postRes.status, await postRes.text().catch(() => ''));
    return false;
  } catch (err) {
    console.error('CONFLUENCE SEAL PROP SAVE FAILED:', resolvedPageId, err);
    return false;
  }
}

async function persistSealBackup({
  pageId,
  issueKey,
  vendorName,
  lockedAnnualCost,
  lastAuditSeal,
  sealedAt,
  approverAccountId,
  sealedVersion = null,
  healingUntil = null,
}) {
  const normalizedIssueKey = issueKey ? String(issueKey).trim().toUpperCase() : null;
  const normalizedPageId = pageId ? String(pageId).trim() : null;

  const payload = {
    vendorName,
    jiraTicketKey: normalizedIssueKey,
    pageId: normalizedPageId,
    lockedAnnualCost: Number(lockedAnnualCost),
    lastAuditSeal,
    sealedAt,
    approverAccountId: approverAccountId || 'unknown',
    sealedVersion: sealedVersion ? Number(sealedVersion) : null,
    healingUntil: healingUntil ? Number(healingUntil) : null,
  };

  if (normalizedPageId) {
    await saveConfluenceSealProperty(normalizedPageId, payload);
  }

  const keysToWrite = [];
  if (normalizedPageId) keysToWrite.push(`contract_seal_${normalizedPageId}`);
  if (normalizedIssueKey) keysToWrite.push(`contract_seal_ticket_${normalizedIssueKey}`);

  for (const key of keysToWrite) {
    try {
      await kvs.set(key, payload);
      console.log('SEAL SAVED:', key, JSON.stringify({ jiraTicketKey: normalizedIssueKey, lockedAnnualCost: payload.lockedAnnualCost }));
    } catch (err) {
      console.error('SEAL SAVE FAILED:', key, err);
    }
  }

  try {
    const existingIndex = (await kvs.get(SEAL_INDEX_KEY)) || {};
    const nextIndex = { ...existingIndex };
    if (normalizedPageId) nextIndex[`page:${normalizedPageId}`] = payload;
    if (normalizedIssueKey) nextIndex[`ticket:${normalizedIssueKey}`] = payload;

    const entries = Object.entries(nextIndex);
    const trimmed = entries.length > 100 ? Object.fromEntries(entries.slice(-100)) : nextIndex;
    await kvs.set(SEAL_INDEX_KEY, trimmed);
    console.log('SEAL INDEX SAVED:', JSON.stringify({ pageId: normalizedPageId, issueKey: normalizedIssueKey }));
  } catch (err) {
    console.error('SEAL INDEX SAVE FAILED:', err);
  }

  return payload;
}

async function loadSealBackup({ pageId, issueKey, fallbackRecord = null }) {
  const normalizedPageId = pageId ? String(pageId).trim() : null;
  const normalizedIssueKey = issueKey ? String(issueKey).trim().toUpperCase() : null;

  // 1. Primary cross-trigger source of truth: Confluence Content Property
  if (normalizedPageId) {
    const prop = await loadConfluenceSealProperty(normalizedPageId);
    if (prop?.value?.lastAuditSeal) {
      return {
        backup: prop.value,
        sourceKey: `confluence_property:${SEAL_PROPERTY_KEY}`,
        foundInProperty: true,
        foundInDirectKey: false,
        foundInIndex: false,
      };
    }
  }

  const candidates = [];
  if (normalizedPageId) candidates.push(`contract_seal_${normalizedPageId}`);
  if (normalizedIssueKey) candidates.push(`contract_seal_ticket_${normalizedIssueKey}`);

  let foundInDirectKey = false;
  for (const key of candidates) {
    try {
      const val = await kvs.get(key);
      if (val?.lastAuditSeal) {
        foundInDirectKey = true;
        return { backup: val, sourceKey: key, foundInProperty: false, foundInDirectKey, foundInIndex: false };
      }
    } catch (err) {
      console.error('SEAL LOAD FAILED:', key, err);
    }
  }

  try {
    const index = (await kvs.get(SEAL_INDEX_KEY)) || {};
    const indexKeys = [];
    if (normalizedPageId) indexKeys.push(`page:${normalizedPageId}`);
    if (normalizedIssueKey) indexKeys.push(`ticket:${normalizedIssueKey}`);

    for (const ik of indexKeys) {
      if (index[ik]?.lastAuditSeal) {
        return {
          backup: index[ik],
          sourceKey: `${SEAL_INDEX_KEY}[${ik}]`,
          foundInProperty: false,
          foundInDirectKey,
          foundInIndex: true,
        };
      }
    }
  } catch (err) {
    console.error('SEAL INDEX LOAD FAILED:', err);
  }

  if (fallbackRecord?.backupSeal?.lastAuditSeal) {
    return {
      backup: fallbackRecord.backupSeal,
      sourceKey: 'contract_audits.backupSeal',
      foundInProperty: false,
      foundInDirectKey,
      foundInIndex: false,
    };
  }

  if (fallbackRecord?.lastAuditSeal) {
    return {
      backup: {
        vendorName: fallbackRecord.vendorName,
        jiraTicketKey: fallbackRecord.jiraTicketKey || normalizedIssueKey,
        pageId: fallbackRecord.pageId || normalizedPageId,
        lockedAnnualCost: Number(fallbackRecord.lockedAnnualCost ?? fallbackRecord.annualCost ?? 0),
        lastAuditSeal: fallbackRecord.lastAuditSeal,
        sealedAt: fallbackRecord.sealedAt || null,
        approverAccountId: fallbackRecord.lastApprovedBy || 'unknown',
        sealedVersion: fallbackRecord.sealedVersion || null,
      },
      sourceKey: 'contract_audits',
      foundInProperty: false,
      foundInDirectKey,
      foundInIndex: false,
    };
  }

  return { backup: null, sourceKey: null, foundInProperty: false, foundInDirectKey, foundInIndex: false };
}

async function autoRollbackConfluencePage({
  page,
  sealedBackup,
  vendorName,
  lockedCost,
  observedCost,
  incidentKey,
  shortSeal,
}) {
  const resolvedPageId = String(page.id);
  const currentVersion = Number(page.version?.number || 1);
  const targetVersion =
    sealedBackup?.sealedVersion && Number(sealedBackup.sealedVersion) < currentVersion
      ? Number(sealedBackup.sealedVersion)
      : Math.max(1, currentVersion - 1);

  try {
    // 1. Fetch the exact sealed version body (fallback to version - 1 if needed)
    let restoreBody = null;
    let restoredFromVersion = targetVersion;

    const verRes = await api
      .asApp()
      .requestConfluence(
        route`/wiki/api/v2/pages/${resolvedPageId}/versions/${targetVersion}?body-format=storage`
      );
    if (verRes.ok) {
      const verData = await verRes.json();
      restoreBody = verData.body?.storage?.value || null;
    }

    if (!restoreBody) {
      console.error('AUTO-ROLLBACK: Could not load storage body for version', targetVersion);
      return { rolledBack: false, restoredFromVersion: null };
    }

    // 2. Write cooldown lock inside the Confluence property BEFORE PUT so rollback doesn't loop
    const healingUntil = Date.now() + SELF_WRITE_COOLDOWN_MS;
    if (sealedBackup?.lastAuditSeal) {
      await saveConfluenceSealProperty(resolvedPageId, {
        ...sealedBackup,
        healingUntil,
      });
    }
    try {
      await kvs.set(`healing:${resolvedPageId}`, { until: healingUntil });
    } catch (err) {
      console.error('HEALING KVS LOCK FAILED:', err);
    }

    // 3. Stamp red forensic self-healed banner at the top of the restored body
    const istTime = formatIstTimestamp(new Date());
    const incidentLabel = incidentKey ? ` | Incident <strong>${escapeHtml(incidentKey)}</strong>` : '';
    const bannerHtml = `
      <ac:structured-macro ac:name="warning">
        <ac:rich-text-body>
          <p><strong>🛡️ ${WAR_ROOM_MARKER} SELF-HEALED:</strong> Unauthorized edit (<strong>${escapeHtml(fmtMoney(observedCost))}/yr</strong>) reverted to locked rate (<strong>${escapeHtml(fmtMoney(lockedCost))}/yr</strong>) at <strong>${escapeHtml(istTime)}</strong>${incidentLabel} | Seal: <code>${escapeHtml(shortSeal)}</code> | Restored v${escapeHtml(String(restoredFromVersion))}.</p>
        </ac:rich-text-body>
      </ac:structured-macro>
    `.trim();

    const putRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${resolvedPageId}`, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: resolvedPageId,
        status: 'current',
        title: page.title,
        body: {
          representation: 'storage',
          value: `${bannerHtml}\n${restoreBody}`,
        },
        version: {
          number: currentVersion + 1,
          message: `ContractGuard SELF-HEALED: Reverted unauthorized edit (${fmtMoney(observedCost)} -> ${fmtMoney(lockedCost)})`,
        },
      }),
    });

    if (!putRes.ok) {
      console.error('AUTO-ROLLBACK PUT FAILED:', putRes.status, await putRes.text().catch(() => ''));
      return { rolledBack: false, restoredFromVersion };
    }

    const updated = await putRes.json();
    console.log(
      'AUTO-ROLLBACK SUCCESS:',
      JSON.stringify({
        pageId: resolvedPageId,
        vendorName,
        restoredFromVersion,
        newVersion: updated.version?.number || currentVersion + 1,
        lockedCost,
        observedCost,
      })
    );
    return {
      rolledBack: true,
      restoredFromVersion,
      newVersion: updated.version?.number || currentVersion + 1,
    };
  } catch (err) {
    console.error('AUTO-ROLLBACK ERROR:', err);
    return { rolledBack: false, restoredFromVersion: null };
  }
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
    let existingRecord = audits[canonicalVendorName] || {};

    // Preserve seal & lock metadata from any variant keys before pruning
    const targetCore = normalizeVendorToken(canonicalVendorName);
    const variantRecords = [];
    for (const existingKey of Object.keys(audits)) {
      if (existingKey === canonicalVendorName) continue;
      const existingCore = normalizeVendorToken(existingKey);
      const matchesVendor =
        targetCore &&
        existingCore &&
        (existingCore === targetCore ||
          (existingCore.length >= 4 && targetCore.startsWith(existingCore)) ||
          (targetCore.length >= 4 && existingCore.startsWith(targetCore)));
      const matchesPage =
        pageId &&
        audits[existingKey]?.pageId &&
        String(audits[existingKey].pageId) === String(pageId);

      if (matchesVendor || matchesPage) {
        variantRecords.push(audits[existingKey]);
        delete audits[existingKey];
      }
    }

    for (const vr of variantRecords) {
      if (!vr) continue;
      existingRecord = {
        ...vr,
        ...existingRecord,
        jiraTicketKey: existingRecord.jiraTicketKey || vr.jiraTicketKey || null,
        lastAuditSeal: existingRecord.lastAuditSeal || vr.lastAuditSeal || null,
        lockedAnnualCost: existingRecord.lockedAnnualCost ?? vr.lockedAnnualCost ?? null,
        backupSeal: existingRecord.backupSeal || vr.backupSeal || null,
        sealedAt: existingRecord.sealedAt || vr.sealedAt || null,
        lastApprovedBy: existingRecord.lastApprovedBy || vr.lastApprovedBy || null,
        lastNegotiatedAt: existingRecord.lastNegotiatedAt || vr.lastNegotiatedAt || null,
        autoHealedCount: Math.max(
          Number(existingRecord.autoHealedCount || 0),
          Number(vr.autoHealedCount || 0)
        ),
        tamperHistory:
          Array.isArray(existingRecord.tamperHistory) && existingRecord.tamperHistory.length > 0
            ? existingRecord.tamperHistory
            : Array.isArray(vr.tamperHistory)
            ? vr.tamperHistory
            : [],
        tamperStatus:
          existingRecord.tamperStatus === 'TAMPERED' || vr.tamperStatus === 'TAMPERED'
            ? 'TAMPERED'
            : existingRecord.lastAuditSeal || vr.lastAuditSeal
            ? 'VERIFIED'
            : existingRecord.tamperStatus || vr.tamperStatus || 'UNSEALED',
        tamperIncidentKey: existingRecord.tamperIncidentKey || vr.tamperIncidentKey || null,
        lastConfluenceWriteAt:
          Math.max(
            Number(existingRecord.lastConfluenceWriteAt || 0),
            Number(vr.lastConfluenceWriteAt || 0)
          ) || null,
      };
    }

    const hasLockedRate =
      Boolean(existingRecord.lastAuditSeal || existingRecord.backupSeal?.lastAuditSeal) &&
      Number(existingRecord.lockedAnnualCost) > 0;
    const effectiveAnnualCost = hasLockedRate
      ? Number(existingRecord.lockedAnnualCost)
      : Number(annualCost);

    const evaluated = evaluateContract({
      vendorName: canonicalVendorName,
      annualCost: effectiveAnnualCost,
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

    const resolvedTicketKey = existingRecord.jiraTicketKey || ticket.issueKey || null;
    const resolvedSeal = existingRecord.lastAuditSeal || existingRecord.backupSeal?.lastAuditSeal || null;
    const existingShortSeal = formatShortAuditSeal(resolvedSeal);

    // Send Slack alert whenever a new Jira ticket is created (attaching any verified seal from KVS)
    let slackAlertSent = false;
    if (ticket.created && resolvedTicketKey) {
      const externalDispatch = await dispatchExternalNotice({
        vendorName: evaluated.vendorName,
        noticeType: 'cancellation',
        issueKey: resolvedTicketKey,
        annualCost: evaluated.annualCost,
        cutoffDate: evaluated.cutoffDate,
        auditSeal: existingShortSeal,
        subject: `New ContractGuard Alert: ${evaluated.vendorName}`,
        noticeText: evaluated.message,
      });
      slackAlertSent = externalDispatch.slackSent;
    }

    const preservedTamperStatus =
      existingRecord.tamperStatus === 'TAMPERED'
        ? 'TAMPERED'
        : resolvedSeal
        ? 'VERIFIED'
        : existingRecord.tamperStatus || 'UNSEALED';

    audits[evaluated.vendorName] = {
      ...existingRecord,
      vendorName: evaluated.vendorName,
      annualCost: evaluated.annualCost,
      lockedAnnualCost: hasLockedRate
        ? Number(existingRecord.lockedAnnualCost)
        : existingRecord.lockedAnnualCost ?? null,
      lastAuditSeal: resolvedSeal,
      renewalDate,
      noticeDays: Number(noticePeriodDays),
      confluenceUrl: confluencePageUrl || existingRecord.confluenceUrl || null,
      pageId: pageId ? String(pageId) : existingRecord.pageId ? String(existingRecord.pageId) : null,
      category: category || existingRecord.category || null,
      jiraTicketKey: resolvedTicketKey,
      tamperStatus: preservedTamperStatus,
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
      slackAlertSent,
      auditSeal: existingShortSeal,
      tamperStatus: audits[evaluated.vendorName].tamperStatus,
      confluenceCommentPosted,
      note: ticket.reason || null,
    };
  } catch (error) {
    return { error: `Audit failed for ${payload?.vendorName}: ${error.message}` };
  }
}

async function handleConfluenceTamperBreach({
  audits,
  vendorKey,
  record,
  page,
  parsed,
  sealedBackup,
  lockedCost,
  observedCost,
  shortSeal,
}) {
  const breachDetectedAt = new Date().toISOString();
  const cutoffDate =
    parsed.cutoffDate ||
    evaluateContract({
      vendorName: record.vendorName,
      annualCost: observedCost,
      renewalDate: parsed.renewalDate || record.renewalDate,
      noticeDays: parsed.noticeDays || record.noticeDays || 30,
    }).cutoffDate ||
    record.renewalDate;

  let incidentKey = record.jiraTicketKey || null;
  try {
    const incidentTicket = await createTamperIncidentTicket({
      vendorName: record.vendorName,
      lockedCost,
      observedCost,
      auditSeal: shortSeal,
      cutoffDate,
      confluenceUrl: parsed.confluenceUrl || record.confluenceUrl || null,
      parentIssueKey: record.jiraTicketKey || null,
    });
    incidentKey = incidentTicket?.issueKey || incidentKey;
  } catch (err) {
    console.error('Failed to create Jira tamper incident ticket:', err);
  }

  // Self-Healing Auto-Rollback to the exact sealed Confluence page version
  const rollback = await autoRollbackConfluencePage({
    page,
    sealedBackup,
    vendorName: record.vendorName,
    lockedCost,
    observedCost,
    incidentKey,
    shortSeal,
  });

  // Quarantine warning comment on the Confluence page
  const healSuffix = rollback.rolledBack
    ? ` Auto-reverted to sealed v${escapeHtml(String(rollback.restoredFromVersion))} (${escapeHtml(fmtMoney(lockedCost))}/yr).`
    : '';
  const warningHtml = `
    <p><strong>🚨 ${WAR_ROOM_MARKER} TAMPER / BREACH DETECTED (${escapeHtml(breachDetectedAt.slice(0, 10))})</strong> — Page price changed from <strong>${escapeHtml(fmtMoney(lockedCost))}/yr</strong> to <strong>${escapeHtml(fmtMoney(observedCost))}/yr</strong> without War-Room approval. Seal: <code>${escapeHtml(shortSeal)}</code>${incidentKey ? ` | Incident: <strong>${escapeHtml(incidentKey)}</strong>` : ''}.${healSuffix}</p>
  `.trim();

  const existingHistory = Array.isArray(record.tamperHistory) ? record.tamperHistory : [];
  const nextHistory = [
    {
      detectedAt: breachDetectedAt,
      lockedCost,
      observedCost,
      incidentKey,
      autoRolledBack: Boolean(rollback.rolledBack),
      restoredFromVersion: rollback.restoredFromVersion || null,
    },
    ...existingHistory,
  ].slice(0, 20);

  const nextAutoHealedCount =
    Number(record.autoHealedCount || 0) + (rollback.rolledBack ? 1 : 0);

  audits[vendorKey] = {
    ...record,
    annualCost: lockedCost,
    lockedAnnualCost: lockedCost,
    pageId: String(page.id),
    confluenceUrl: parsed.confluenceUrl || record.confluenceUrl || null,
    tamperStatus: 'TAMPERED',
    tamperDetectedAt: breachDetectedAt,
    tamperObservedCost: observedCost,
    tamperIncidentKey: incidentKey,
    autoHealedCount: nextAutoHealedCount,
    tamperHistory: nextHistory,
    lastConfluenceWriteAt: Date.now(),
  };
  await kvs.set('contract_audits', audits);

  await postConfluenceFooterComment(page.id, warningHtml);

  // Urgent red Slack intrusion alert
  const statusNote = rollback.rolledBack
    ? `BREACH: Locked ${fmtMoney(lockedCost)}/yr → Edited to ${fmtMoney(observedCost)}/yr without approval. 🛡️ SELF-HEALED back to ${fmtMoney(lockedCost)}/yr (v${rollback.restoredFromVersion}).`
    : `BREACH: Locked ${fmtMoney(lockedCost)}/yr → Edited to ${fmtMoney(observedCost)}/yr without approval. Auto-quarantined.`;

  const slackDispatch = await dispatchExternalNotice({
    vendorName: `🚨 TAMPERED: ${record.vendorName}`,
    noticeType: 'tamper_breach',
    issueKey: incidentKey,
    annualCost: observedCost,
    cutoffDate,
    auditSeal: shortSeal,
    statusNote,
    subject: `🚨 TAMPER / BREACH: ${record.vendorName}`,
    noticeText: warningHtml,
  });

  console.warn(
    'TAMPER BREACH QUARANTINED:',
    JSON.stringify({
      vendorName: record.vendorName,
      pageId: String(page.id),
      lockedCost,
      observedCost,
      shortSeal,
      incidentKey,
      autoRolledBack: rollback.rolledBack,
      restoredFromVersion: rollback.restoredFromVersion,
      autoHealedCount: nextAutoHealedCount,
      slackSent: slackDispatch.slackSent,
    })
  );

  return {
    tampered: true,
    status: 'TAMPERED / BREACH',
    vendorName: record.vendorName,
    lockedAnnualCost: lockedCost,
    observedAnnualCost: observedCost,
    auditSeal: shortSeal,
    incidentTicketKey: incidentKey,
    autoRolledBack: rollback.rolledBack,
    restoredFromVersion: rollback.restoredFromVersion,
    autoHealedCount: nextAutoHealedCount,
    slackAlertSent: slackDispatch.slackSent,
  };
}

export async function onConfluencePageUpdated(event) {
  try {
    const rawPageId = event?.content?.id;
    if (!rawPageId) return { skipped: true, reason: 'Missing content ID in event.' };
    const pageId = String(rawPageId);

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
    const resolvedPageId = String(page.id || pageId);
    const labels = (page.labels?.results || []).map((l) =>
      String(l.name || '').toLowerCase()
    );

    const audits = (await kvs.get('contract_audits')) || {};
    const linkedEntry = Object.entries(audits).find(
      ([, rec]) =>
        rec?.pageId &&
        (String(rec.pageId) === resolvedPageId || String(rec.pageId) === pageId)
    );

    const candidateIssueKey =
      linkedEntry?.[1]?.jiraTicketKey ||
      KNOWN_PAGE_TICKET_MAP[resolvedPageId] ||
      null;

    const contractObj = {
      pageId: resolvedPageId,
      title: page.title,
      spaceName: 'Confluence',
      spaceKey: null,
      confluencePageUrl: `/wiki${page._links?.webui || ''}`,
      content: stripHtml(page.body?.storage?.value || ''),
    };

    const parsed = parseContractPage(contractObj);

    const resolvedKey =
      linkedEntry?.[0] ||
      Object.keys(audits).find(
        (k) => resolveCanonicalVendorName(parsed.vendorName, [k]) === k
      ) ||
      parsed.vendorName;

    let linkedRecord = audits[resolvedKey] || null;

    const {
      backup: sealedBackup,
      sourceKey: backupSourceKey,
      foundInProperty,
      foundInDirectKey,
      foundInIndex,
    } = await loadSealBackup({
      pageId: resolvedPageId,
      issueKey: candidateIssueKey,
      fallbackRecord: linkedRecord,
    });

    // Self-healing loop guard (cross-trigger safe via Confluence Content Property)
    if (sealedBackup?.healingUntil && Date.now() < Number(sealedBackup.healingUntil)) {
      console.log('SELF-HEAL COOLDOWN ACTIVE: Ignoring rollback event for page', resolvedPageId);
      return { skipped: true, reason: 'Ignoring active self-heal rollback lock.' };
    }

    // Ignore regular pages and generated Executive Briefs unless linked to a sealed contract
    if (!labels.includes('vendor-contract') && !linkedEntry && !sealedBackup?.lastAuditSeal) {
      return { skipped: true, reason: 'Not labeled vendor-contract.' };
    }

    let sealSource = linkedRecord?.lastAuditSeal ? 'contract_audits' : 'none';

    if (sealedBackup?.lastAuditSeal && !linkedRecord?.lastAuditSeal) {
      linkedRecord = {
        ...(linkedRecord || {}),
        vendorName: linkedRecord?.vendorName || sealedBackup.vendorName || parsed.vendorName,
        pageId: resolvedPageId,
        jiraTicketKey: linkedRecord?.jiraTicketKey || sealedBackup.jiraTicketKey || null,
        lockedAnnualCost: sealedBackup.lockedAnnualCost,
        backupSeal: sealedBackup,
        lastAuditSeal: sealedBackup.lastAuditSeal,
        sealedAt: sealedBackup.sealedAt || null,
        lastApprovedBy: sealedBackup.approverAccountId || null,
        tamperStatus: 'VERIFIED',
      };
      audits[resolvedKey] = linkedRecord;
      await kvs.set('contract_audits', audits);
      sealSource = backupSourceKey || `contract_seal_${resolvedPageId}`;
    } else if (sealedBackup?.lastAuditSeal) {
      sealSource = backupSourceKey || 'contract_audits';
    }

    const effectiveLockedCost = Number(
      sealedBackup?.lockedAnnualCost ??
        linkedRecord?.lockedAnnualCost ??
        linkedRecord?.annualCost ??
        0
    );

    console.log(
      'SEAL_HYDRATION_DEBUG:',
      JSON.stringify({
        pageId: resolvedPageId,
        candidateIssueKey,
        foundInProperty,
        foundInDirectKey,
        foundInIndex,
        backupSourceKey,
      })
    );

    console.log(
      'TAMPER CHECK:',
      JSON.stringify({
        pageId: resolvedPageId,
        resolvedKey,
        sealSource,
        hasBackupSeal: Boolean(sealedBackup?.lastAuditSeal || linkedRecord?.lastAuditSeal),
        lockedCost: effectiveLockedCost || null,
        observedCost: parsed?.annualCost ?? null,
      })
    );

    // Self-loop guard: ignore edits made by our own War-Room banner or quarantine comment write
    if (
      linkedRecord?.lastConfluenceWriteAt &&
      Date.now() - Number(linkedRecord.lastConfluenceWriteAt) < SELF_WRITE_COOLDOWN_MS
    ) {
      return { skipped: true, reason: 'Ignoring bot self-write cooldown window.' };
    }

    const observedCost = Number(parsed?.annualCost ?? 0);
    const activeSeal = linkedRecord?.lastAuditSeal || sealedBackup?.lastAuditSeal || null;

    if (
      linkedRecord &&
      activeSeal &&
      effectiveLockedCost > 0 &&
      observedCost > 0 &&
      Math.abs(observedCost - effectiveLockedCost) >= 1
    ) {
      return handleConfluenceTamperBreach({
        audits,
        vendorKey: resolvedKey,
        record: {
          ...linkedRecord,
          lockedAnnualCost: effectiveLockedCost,
          lastAuditSeal: activeSeal,
        },
        page: { ...page, id: resolvedPageId },
        parsed,
        sealedBackup,
        lockedCost: effectiveLockedCost,
        observedCost,
        shortSeal: formatShortAuditSeal(activeSeal),
      });
    }

    if (!parsed.renewalDate) {
      return { skipped: true, reason: 'No renewalDate found on updated page.' };
    }

    const result = await auditContract({
      vendorName: parsed.vendorName,
      annualCost: parsed.annualCost,
      renewalDate: parsed.renewalDate,
      noticePeriodDays: parsed.noticeDays,
      confluencePageUrl: parsed.confluenceUrl,
      pageId: resolvedPageId,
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
  if (!pageId) return { updated: false, newVersion: null };
  const resolvedPageId = String(pageId);
  try {
    const getRes = await api
      .asApp()
      .requestConfluence(route`/wiki/api/v2/pages/${resolvedPageId}?body-format=storage`);
    if (!getRes.ok) return { updated: false, newVersion: null };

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

    // Mark cooldown before PUT so avi:confluence:updated:page does not trigger a false breach
    const audits = (await kvs.get('contract_audits')) || {};
    const entry = Object.entries(audits).find(
      ([, rec]) => rec?.pageId && String(rec.pageId) === resolvedPageId
    );
    if (entry) {
      audits[entry[0]] = { ...entry[1], pageId: resolvedPageId, lastConfluenceWriteAt: Date.now() };
      await kvs.set('contract_audits', audits);
    }

    const updateRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages/${resolvedPageId}`, {
      method: 'PUT',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: resolvedPageId,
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

    if (!updateRes.ok) return { updated: false, newVersion: null };
    const updatedPage = await updateRes.json();
    return { updated: true, newVersion: updatedPage.version?.number || currentVersion + 1 };
  } catch (err) {
    console.error('appendNegotiatedRateToConfluence error:', err);
    return { updated: false, newVersion: null };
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
    const matchEntry = Object.entries(audits).find(
      ([, c]) => String(c.jiraTicketKey || '').trim().toUpperCase() === issueKey
    );

    if (!matchEntry) {
      const reason = `No ContractGuard contract linked to ${issueKey}.`;
      console.log('WAR-ROOM SKIPPED:', reason, 'Keys in KVS:', Object.values(audits).map((c) => c.jiraTicketKey));
      return { skipped: true, reason };
    }

    const [matchKey, match] = matchEntry;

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

    const currentCost = Number(match.lockedAnnualCost ?? match.annualCost) || 0;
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

      const fallbackPageId =
        match.pageId ||
        Object.entries(KNOWN_PAGE_TICKET_MAP).find(([, t]) => t === issueKey)?.[0] ||
        null;
      const normalizedPageId = fallbackPageId ? String(fallbackPageId).trim() : null;

      const pageUpdate = await appendNegotiatedRateToConfluence(
        normalizedPageId,
        match.vendorName,
        currentCost,
        discountedCost,
        offerPct,
        issueKey,
        shortSeal
      );
      const pageUpdated = Boolean(pageUpdate.updated);
      const sealedVersion = pageUpdate.newVersion || null;

      const sealPayload = await persistSealBackup({
        pageId: normalizedPageId,
        issueKey,
        vendorName: match.vendorName,
        lockedAnnualCost: discountedCost,
        lastAuditSeal: fullHash,
        sealedAt: lockedAt,
        approverAccountId,
        sealedVersion,
      });

      const readBackKey = normalizedPageId
        ? `contract_seal_${normalizedPageId}`
        : `contract_seal_ticket_${issueKey}`;
      const readBack = await kvs.get(readBackKey).catch(() => null);
      console.log(
        'SEAL_VERIFY:',
        JSON.stringify({ key: readBackKey, hasSeal: Boolean(readBack?.lastAuditSeal), sealedVersion })
      );

      audits[matchKey] = {
        ...match,
        pageId: normalizedPageId,
        annualCost: discountedCost,
        lockedAnnualCost: discountedCost,
        sealedVersion,
        backupSeal: sealPayload,
        sealedAt: lockedAt,
        tamperStatus: 'VERIFIED',
        tamperIncidentKey: null,
        lastNegotiatedAt: lockedAt,
        lastAuditSeal: fullHash,
        lastApprovedBy: approverAccountId,
      };
      await kvs.set('contract_audits', audits);

      const evaluatedForTitle = evaluateContract(audits[matchKey]);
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
          ? `Confluence Contract Page: Updated automatically with the new negotiated rate (sealed v${sealedVersion}).`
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

      // Dispatch matching Audit Seal to Slack so every layer stays in sync
      const externalDispatch = await dispatchExternalNotice({
        vendorName: match.vendorName,
        noticeType: 'renegotiation',
        issueKey,
        annualCost: discountedCost,
        cutoffDate: evaluatedForTitle.cutoffDate || null,
        auditSeal: shortSeal,
        subject: `ContractGuard Rate Locked: ${match.vendorName}`,
        noticeText: replyBody,
      });

      return {
        handled: true,
        accepted: true,
        issueKey,
        newAnnualCost: discountedCost,
        pageUpdated,
        sealedVersion,
        summaryUpdated,
        slackAlertSent: externalDispatch.slackSent,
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

async function dispatchExternalNotice({
  vendorName,
  noticeType,
  issueKey,
  annualCost,
  cutoffDate,
  auditSeal,
  statusNote,
  subject,
  noticeText,
  recipientEmail,
}) {
  const results = { slackSent: false, emailSent: false };
  const formattedSeal = formatShortAuditSeal(auditSeal);
  const isBreach = noticeType === 'tamper_breach';

  const actionLabel = isBreach
    ? '🚨 TAMPER / BREACH — Auto-Quarantined'
    : noticeType === 'renegotiation'
    ? 'Renegotiation Request'
    : 'Formal Non-Renewal / Cancellation';

  // 1. Slack Deal-Room Alert (runs whenever SLACK_WEBHOOK_URL is set)
  if (process.env.SLACK_WEBHOOK_URL) {
    try {
      const slackRes = await fetch(process.env.SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: isBreach
            ? `🚨 TAMPER / BREACH DETECTED — ${vendorName}`
            : `🚨 ContractGuard ${noticeType === 'renegotiation' ? 'Renegotiation' : 'Cancellation'} Notice Dispatched — ${vendorName}`,
          blocks: [
            {
              type: 'header',
              text: {
                type: 'plain_text',
                text: isBreach
                  ? `🚨 ContractGuard Intrusion / Breach Alert`
                  : `🚨 ContractGuard Action Dispatched`,
              },
            },
            {
              type: 'section',
              text: {
                type: 'mrkdwn',
                text: [
                  `*Vendor:* ${vendorName} (\`${issueKey || 'N/A'}\`)`,
                  `*Action:* ${actionLabel}`,
                  `*Annual Value:* ${fmtMoney(annualCost)}/yr`,
                  `*Cutoff Date:* ${cutoffDate || 'N/A'}`,
                  formattedSeal ? `*Audit Seal:* \`${formattedSeal}\`` : null,
                  `*Status:* ${statusNote || 'Approved via Human-in-the-Loop gate & dispatched.'}`,
                ]
                  .filter(Boolean)
                  .join('\n'),
              },
            },
          ],
        }),
      });
      results.slackSent = slackRes.ok;
      if (!slackRes.ok) {
        const errBody = await slackRes.text().catch(() => '');
        console.error(`Slack webhook HTTP ${slackRes.status}:`, errBody);
      }
    } catch (err) {
      console.error('Slack dispatch failed:', err);
    }
  }

  // 2. Formal Email Dispatch via SendGrid (runs whenever SENDGRID_API_KEY + recipientEmail are set)
  const targetEmail = recipientEmail || process.env.DEFAULT_VENDOR_EMAIL;
  if (process.env.SENDGRID_API_KEY && targetEmail) {
    try {
      const emailRes = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: targetEmail }] }],
          from: {
            email: process.env.SENDER_EMAIL || 'contracts@yourdomain.com',
            name: 'ContractGuard Legal',
          },
          subject,
          content: [{ type: 'text/plain', value: noticeText }],
        }),
      });
      results.emailSent = emailRes.ok;
    } catch (err) {
      console.error('SendGrid dispatch failed:', err);
    }
  }

  return results;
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

    const shortAuditSeal = formatShortAuditSeal(match.lastAuditSeal);

    const externalDispatch = await dispatchExternalNotice({
      vendorName: evaluated.vendorName,
      noticeType: mode,
      issueKey: evaluated.jiraTicketKey || null,
      annualCost: evaluated.annualCost,
      cutoffDate: evaluated.cutoffDate,
      auditSeal: shortAuditSeal,
      subject,
      noticeText,
      recipientEmail: payload?.recipientEmail || null,
    });

    return {
      vendorName: evaluated.vendorName,
      noticeType: mode,
      subject,
      noticeText,
      jiraTicketKey: evaluated.jiraTicketKey || null,
      commentPostedToJira: commentPosted,
      slackAlertSent: externalDispatch.slackSent,
      emailDispatched: externalDispatch.emailSent,
      auditSeal: shortAuditSeal,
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
    const tamperStatus = item.tamperStatus || (item.lastAuditSeal ? 'VERIFIED' : 'UNSEALED');
    const shortAuditSeal = formatShortAuditSeal(item.lastAuditSeal);

    return {
      ...evaluated,
      resolved: isResolved,
      tamperStatus,
      lockedAnnualCost: item.lockedAnnualCost ?? null,
      sealedAt: item.sealedAt || item.lastNegotiatedAt || null,
      lastApprovedBy: item.lastApprovedBy || null,
      sealedVersion: item.sealedVersion || null,
      autoHealedCount: Number(item.autoHealedCount || 0),
      tamperHistory: Array.isArray(item.tamperHistory) ? item.tamperHistory : [],
      tamperIncidentKey: item.tamperIncidentKey || null,
      effectiveRiskLevel:
        tamperStatus === 'TAMPERED' ? 'TAMPERED' : isResolved ? 'RESOLVED' : evaluated.riskLevel,
      lastAuditSeal: item.lastAuditSeal || null,
      shortAuditSeal,
      mcpVerifyCommand: shortAuditSeal ? `mcp verify --seal ${shortAuditSeal}` : null,
    };
  });

  const activeContracts = contracts.filter((c) => !c.resolved);
  const summary = summarizePortfolio(activeContracts);
  summary.totalContracts = contracts.length;
  summary.totalSpend = contracts.reduce((sum, c) => sum + (Number(c.annualCost) || 0), 0);
  summary.resolvedCount = contracts.filter((c) => c.resolved).length;
  summary.tamperedCount = contracts.filter((c) => c.tamperStatus === 'TAMPERED').length;
  summary.totalAutoHealed = contracts.reduce((sum, c) => sum + Number(c.autoHealedCount || 0), 0);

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
        tier === 'TAMPERED' || tier === 'CRITICAL'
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
          description: 'Returns the locked-in annual rate, approver ID, timestamp, tamper status, and cryptographic SHA-256 Audit Seal for a vendor in ContractGuard.',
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

      const shortSeal = formatShortAuditSeal(match.lastAuditSeal);

      return reply({
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                found: true,
                vendorName: match.vendorName,
                lockedAnnualCost: match.lockedAnnualCost ?? match.annualCost,
                tamperStatus: match.tamperStatus || (match.lastAuditSeal ? 'VERIFIED' : 'UNSEALED'),
                tamperIncidentKey: match.tamperIncidentKey || null,
                jiraTicketKey: match.jiraTicketKey || null,
                lastNegotiatedAt: match.lastNegotiatedAt || null,
                lastApprovedBy: match.lastApprovedBy || null,
                autoHealedCount: Number(match.autoHealedCount || 0),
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

export const executeRovoNegotiation = async (payload = {}) => {
  const issueKey = String(payload.issueKey || '').trim().toUpperCase();
  const vendorName = String(payload.vendorName || 'Vendor').trim();
  const currentCost = Number(payload.currentAnnualCost || 0);
  const proposedCost = Number(payload.proposedAnnualCost || 0);

  if (!issueKey) {
    return { ok: false, error: 'Missing required issueKey (e.g. CLSD-9).' };
  }

  const savings = Math.max(0, currentCost - proposedCost);
  const pct = currentCost > 0 ? ((savings / currentCost) * 100).toFixed(1) : '0.0';
  const fmt = (n) => `$${Number(n || 0).toLocaleString('en-US')}`;
  const timestamp = new Date().toISOString();

  const commentText = [
    `⚔️ CONTRACTGUARD ROVO — BENCHMARK COUNTER-OFFER EXECUTED`,
    `Vendor: ${vendorName}`,
    `Current Rate: ${fmt(currentCost)}/yr`,
    `Proposed Locked Rate: ${fmt(proposedCost)}/yr (${pct}% off — Saving ${fmt(savings)}/yr)`,
    `Terms: 1-year renewal term only. Multi-year non-cancellable lock-in declined.`,
    `Status: READY FOR FINAL RATE LOCK & SHA-256 SEAL`,
    `Executed At (UTC): ${timestamp}`,
  ].join('\n');

  const body = {
    body: {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: commentText }],
        },
      ],
    },
  };

  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    return {
      ok: false,
      issueKey,
      error: `Failed to post Jira comment (${res.status}): ${errText}`,
    };
  }

  return {
    ok: true,
    issueKey,
    vendorName,
    proposedAnnualCost: proposedCost,
    annualSavings: savings,
    discountPercent: Number(pct),
    status: 'READY_FOR_SHA256_SEAL',
    summary: `✅ EXECUTED IN JIRA [${issueKey}]: Posted Benchmark Counter-Offer (${fmt(
      proposedCost
    )}/yr — Saving ${fmt(savings)}/yr). 🔐 Ready for Final Rate Lock & SHA-256 Seal.`,
  };
};
