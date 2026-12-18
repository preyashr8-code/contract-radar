import api, { route } from '@forge/api';

const JIRA_PROJECT_KEY = 'CLSD';

const slug = (name) =>
  String(name || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const money = (n) => `$${Number(n || 0).toLocaleString('en-US')}`;

const DONE_STATUS_NAMES = new Set([
  'done',
  'resolved',
  'closed',
  'completed',
  'cancelled',
  'canceled',
  'complete',
]);

function isIssueDone(issue) {
  const catKey = String(issue?.fields?.status?.statusCategory?.key || '')
    .trim()
    .toLowerCase();
  const catName = String(issue?.fields?.status?.statusCategory?.name || '')
    .trim()
    .toLowerCase();
  const statusName = String(issue?.fields?.status?.name || '')
    .trim()
    .toLowerCase();
  const hasResolution = Boolean(issue?.fields?.resolution);

  return (
    catKey === 'done' ||
    catName === 'done' ||
    hasResolution ||
    DONE_STATUS_NAMES.has(statusName)
  );
}

export async function fetchExistingAlerts() {
  const jql = `project = "${JIRA_PROJECT_KEY}" AND statusCategory != Done AND (labels = "risk-critical" OR labels = "risk-warning" OR labels = "security-breach") ORDER BY created DESC`;
  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      fields: ['summary', 'status', 'priority', 'duedate', 'labels'],
      maxResults: 50,
    }),
  });

  if (!res.ok) return [];
  const data = await res.json();
  return data.issues || [];
}

export async function fetchResolvedAlertKeys(candidateKeys = []) {
  const resolved = new Set();
  const debugDetails = [];
  const uniqueKeys = [
    ...new Set((candidateKeys || []).map((k) => String(k || '').trim().toUpperCase()).filter(Boolean)),
  ];

  for (const key of uniqueKeys) {
    try {
      const res = await api
        .asApp()
        .requestJira(route`/rest/api/3/issue/${key}?fields=status,resolution,summary`);
      if (!res.ok) {
        const errText = await res.text();
        debugDetails.push({ key, ok: false, httpStatus: res.status, error: errText.slice(0, 120) });
        continue;
      }
      const issue = await res.json();
      const matched = isIssueDone(issue);
      debugDetails.push({
        key,
        ok: true,
        matched,
        statusName: issue?.fields?.status?.name || null,
        catKey: issue?.fields?.status?.statusCategory?.key || null,
        catName: issue?.fields?.status?.statusCategory?.name || null,
        resolution: issue?.fields?.resolution?.name || issue?.fields?.resolution || null,
      });
      if (matched) {
        resolved.add(String(issue.key || key).toUpperCase());
      }
    } catch (err) {
      debugDetails.push({ key, ok: false, error: err.message });
    }
  }

  if (resolved.size === 0) {
    try {
      const jql = `project = "${JIRA_PROJECT_KEY}" ORDER BY updated DESC`;
      const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jql,
          fields: ['summary', 'status', 'resolution'],
          maxResults: 20,
        }),
      });
      if (res.ok) {
        const data = await res.json();
        for (const issue of data.issues || []) {
          if (isIssueDone(issue) && issue.key) {
            resolved.add(String(issue.key).toUpperCase());
          }
        }
      }
    } catch (_) {
      // Ignore JQL fallback error
    }
  }

  return { resolved, debugDetails };
}

export async function findOpenAlertForVendor(vendorName) {
  const vendorLabel = slug(vendorName);
  const jql = `project = "${JIRA_PROJECT_KEY}" AND statusCategory != Done AND labels = "${vendorLabel}"`;

  const res = await api.asApp().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      fields: ['summary', 'status'],
      maxResults: 1,
    }),
  });

  if (!res.ok) return null;
  const data = await res.json();
  return data.issues?.[0] || null;
}

export async function createAlertTicket(evaluated) {
  if (evaluated.riskLevel !== 'CRITICAL' && evaluated.riskLevel !== 'WARNING') {
    return { created: false, reason: `Risk level is ${evaluated.riskLevel}; no ticket needed.` };
  }

  const existing = await findOpenAlertForVendor(evaluated.vendorName);
  if (existing) {
    return {
      created: false,
      duplicate: true,
      issueKey: existing.key,
      reason: `Open alert ${existing.key} already exists for ${evaluated.vendorName}.`,
    };
  }

  const scoreTag =
    typeof evaluated.urgencyScore === 'number' ? ` [Score ${evaluated.urgencyScore}/100]` : '';
  const summary = `[${evaluated.riskLevel}]${scoreTag} ${evaluated.vendorName} Auto-Renewal Cutoff: ${evaluated.cutoffDate} (${money(evaluated.annualCost)}/yr)`;

  const detailLines = [
    `Vendor: ${evaluated.vendorName}`,
    `Annual Cost at Risk: ${money(evaluated.annualCost)}`,
    `Contract Renewal Date: ${evaluated.renewalDate}`,
    `Required Notice Period: ${evaluated.noticeDays} days`,
    `Cancellation Cutoff Date: ${evaluated.cutoffDate} (${evaluated.daysRemaining} days remaining)`,
    `Risk Level: ${evaluated.riskLevel}${evaluated.urgencyBadge ? ` — ${evaluated.urgencyBadge}` : ''}`,
  ];

  if (typeof evaluated.urgencyScore === 'number') {
    detailLines.push(`Urgency Score: ${evaluated.urgencyScore}/100`);
  }

  const descriptionContent = [
    {
      type: 'panel',
      attrs: { panelType: evaluated.riskLevel === 'CRITICAL' ? 'error' : 'warning' },
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: evaluated.message, marks: [{ type: 'strong' }] }],
        },
      ],
    },
    ...detailLines.map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    })),
  ];

  if (Array.isArray(evaluated.riskReasons) && evaluated.riskReasons.length > 0) {
    descriptionContent.push({
      type: 'paragraph',
      content: [{ type: 'text', text: 'Why Flagged:', marks: [{ type: 'strong' }] }],
    });
    descriptionContent.push({
      type: 'bulletList',
      content: evaluated.riskReasons.map((reason) => ({
        type: 'listItem',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: reason }],
          },
        ],
      })),
    });
  }

  if (evaluated.confluenceUrl) {
    descriptionContent.push({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Source Contract: ' },
        {
          type: 'text',
          text: 'Open in Confluence',
          marks: [{ type: 'link', attrs: { href: evaluated.confluenceUrl } }],
        },
      ],
    });
  }

  const baseFields = {
    project: { key: JIRA_PROJECT_KEY },
    summary,
    issuetype: { name: 'Task' },
    labels: [slug(evaluated.vendorName), `risk-${evaluated.riskLevel.toLowerCase()}`],
    description: {
      type: 'doc',
      version: 1,
      content: descriptionContent,
    },
  };

  const send = (f) =>
    api.asApp().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: f }),
    });

  const extraFields = { priority: { name: evaluated.jiraPriority || 'High' } };
  if (evaluated.cutoffDate && evaluated.cutoffDate !== 'UNKNOWN') {
    extraFields.duedate = evaluated.cutoffDate;
  }

  let res = await send({ ...baseFields, ...extraFields });
  if (!res.ok) {
    res = await send(baseFields);
  }

  if (!res.ok) {
    throw new Error(`Jira issue creation failed (${res.status}): ${await res.text()}`);
  }

  const created = await res.json();
  return {
    created: true,
    issueKey: created.key,
    summary,
  };
}

export async function createTamperIncidentTicket({
  vendorName,
  lockedCost,
  observedCost,
  auditSeal,
  cutoffDate,
  confluenceUrl,
  parentIssueKey,
}) {
  const summary = `[TAMPERED / BREACH] ${vendorName} Unauthorized Price Edit (${money(lockedCost)} → ${money(observedCost)}/yr)`;

  const descriptionContent = [
    {
      type: 'panel',
      attrs: { panelType: 'error' },
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'Live intrusion detection flagged an unauthorized Confluence contract edit and auto-quarantined the record.',
              marks: [{ type: 'strong' }],
            },
          ],
        },
      ],
    },
    ...[
      `Vendor: ${vendorName}`,
      `Locked Baseline Rate: ${money(lockedCost)}/yr`,
      `Observed Post-Edit Rate: ${money(observedCost)}/yr`,
      `Audit Seal: ${auditSeal || 'N/A'}`,
      `Linked Renewal Ticket: ${parentIssueKey || 'None'}`,
      `Renewal / Cutoff Reference: ${cutoffDate || 'UNKNOWN'}`,
    ].map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    })),
  ];

  if (confluenceUrl) {
    descriptionContent.push({
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Tampered Page: ' },
        {
          type: 'text',
          text: 'Open in Confluence',
          marks: [{ type: 'link', attrs: { href: confluenceUrl } }],
        },
      ],
    });
  }

  const baseFields = {
    project: { key: JIRA_PROJECT_KEY },
    summary,
    issuetype: { name: 'Task' },
    labels: [slug(vendorName), 'security-breach', 'tamper-detected', 'risk-critical'],
    description: {
      type: 'doc',
      version: 1,
      content: descriptionContent,
    },
  };

  const send = (f) =>
    api.asApp().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: f }),
    });

  const priorityFields = { priority: { name: 'Highest' } };
  let res = await send({ ...baseFields, ...priorityFields });
  if (!res.ok) {
    res = await send({ ...baseFields, priority: { name: 'High' } });
  }
  if (!res.ok) {
    res = await send(baseFields);
  }

  if (!res.ok) {
    throw new Error(`Jira tamper incident creation failed (${res.status}): ${await res.text()}`);
  }

  const created = await res.json();
  return {
    created: true,
    issueKey: created.key,
    summary,
  };
}

export async function postJiraComment(issueKey, title, noticeBody) {
  if (!issueKey) return { commented: false };

  const paragraphs = String(noticeBody)
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: block }],
    }));

  const res = await api.asApp().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      body: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'panel',
            attrs: { panelType: 'info' },
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: title, marks: [{ type: 'strong' }] }],
              },
            ],
          },
          ...paragraphs,
        ],
      },
    }),
  });

  if (!res.ok) {
    console.error(`Jira comment failed on ${issueKey} (${res.status}):`, await res.text().catch(() => ''));
  }

  return { commented: res.ok };
}

export async function postConfluenceFooterComment(pageId, bodyHtml) {
  if (!pageId || !bodyHtml) return { commented: false };

  try {
    const res = await api.asApp().requestConfluence(route`/wiki/api/v2/footer-comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pageId: String(pageId),
        body: {
          representation: 'storage',
          value: bodyHtml,
        },
      }),
    });
    if (!res.ok) {
      console.error(`Confluence footer comment failed on ${pageId} (${res.status}):`, await res.text().catch(() => ''));
    }
    return { commented: res.ok };
  } catch (err) {
    console.error('postConfluenceFooterComment error:', err);
    return { commented: false };
  }
}

export async function postConfluenceRiskComment(pageId, evaluated, issueKey) {
  if (!pageId || !issueKey) return { commented: false };

  const scoreText =
    typeof evaluated.urgencyScore === 'number' ? ` (Urgency Score: ${evaluated.urgencyScore}/100)` : '';
  const bodyHtml = `<p><strong>ContractGuard Alert:</strong> Flagged as <strong>${evaluated.riskLevel}</strong>${scoreText}. Auto-renewal cutoff is <strong>${evaluated.cutoffDate}</strong> with <strong>${money(evaluated.annualCost)}/yr</strong> at risk. Tracked in Jira ticket <strong>${issueKey}</strong>.</p>`;

  return postConfluenceFooterComment(pageId, bodyHtml);
}

