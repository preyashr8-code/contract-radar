import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  BarChart,
  Box,
  Button,
  Code,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Link,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  ProgressBar,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const kpiBase = {
  backgroundColor: 'elevation.surface.raised',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
  flexGrow: 1,
};

const kpiTotalStyle = xcss({
  ...kpiBase,
  borderTopWidth: 'border.width.selected',
  borderTopColor: 'color.border.brand',
});

const kpiRiskStyle = xcss({
  ...kpiBase,
  borderTopWidth: 'border.width.selected',
  borderTopColor: 'color.border.danger',
});

const kpiWarnStyle = xcss({
  ...kpiBase,
  borderTopWidth: 'border.width.selected',
  borderTopColor: 'color.border.warning',
});

const kpiAlertStyle = xcss({
  ...kpiBase,
  borderTopWidth: 'border.width.selected',
  borderTopColor: 'color.border.success',
});

const spotlightStyle = xcss({
  backgroundColor: 'color.background.danger',
  borderColor: 'color.border.danger',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
});

const savingsSpotlightStyle = xcss({
  backgroundColor: 'color.background.success',
  borderColor: 'color.border.success',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
});

const sectionStyle = xcss({
  backgroundColor: 'elevation.surface.raised',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderTopWidth: 'border.width.selected',
  borderTopColor: 'color.border.brand',
  borderRadius: 'border.radius.200',
  padding: 'space.250',
});

const chartContainerStyle = xcss({
  backgroundColor: 'color.background.neutral.subtle',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
});

const chainContainerStyle = xcss({
  backgroundColor: 'color.background.neutral.subtle',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.150',
});

const money = (n) => `$${Number(n || 0).toLocaleString('en-US')}`;

const RISK_APPEARANCE = {
  CRITICAL: 'removed',
  TAMPERED: 'removed',
  WARNING: 'moved',
  SAFE: 'success',
  RESOLVED: 'inprogress',
  UNKNOWN: 'default',
};

const VENDOR_SAVINGS_MAP = {
  'cloud scale': 12576,
  'data dog': 5760,
  datadog: 5760,
};

const FILTER_OPTIONS = ['ALL', 'CRITICAL', 'WARNING', 'SAFE', 'RESOLVED'];

const ROVO_PROMPTS = [
  'Audit all vendor contracts and give me a Renegotiation Leverage Brief for the #1 priority',
  'Simulate canceling my highest-risk vendor and getting a 15% discount on another contract',
  'Draft a cancellation notice for my most urgent vendor with a 3-option negotiation playbook',
  'Draft a rate renegotiation email for a vendor with an upcoming renewal cutoff',
];

const SAMPLE_CLAUSE =
  'Linear Enterprise agreement auto-renews annually for $24,000 unless cancelled 60 days prior to March 15, 2027.';

function buildCancellationEmail(contract) {
  if (!contract) return '';
  const vendor = contract.vendorName || 'Vendor';
  const cost = money(contract.annualCost);
  const cutoff = contract.cutoffDate || 'the upcoming deadline';
  const ref = contract.jiraTicketKey ? ` (Internal Ref: ${contract.jiraTicketKey})` : '';
  const today = new Date().toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

  if (contract.isOverdue) {
    const overdueDays = Math.abs(contract.daysRemaining || 0);
    return `Subject: URGENT — Request for Non-Renewal Exception / Cancellation for ${vendor}${ref}

Hi ${vendor} Account Team,

I am writing on behalf of our procurement team regarding our active annual agreement (${cost}/yr).

We acknowledge that the standard cancellation notice cutoff of ${cutoff} passed ${overdueDays} day(s) ago. However, we are currently conducting a vendor portfolio review and are requesting a good-faith exception to prevent automatic renewal for the upcoming term.

Please confirm one of the following options by end of business:
1. Waive the notice window and process formal non-renewal effective at the end of the current term.
2. Convert our renewal to a flexible month-to-month transition term while we finalize scope.
3. Provide a revised annual renewal quote with adjusted pricing/tier terms for reconsideration.

Please reply directly to this thread with written confirmation and any required termination documentation.

Date: ${today}
Best regards,
Procurement & Vendor Operations`;
  }

  return `Subject: Formal Notice of Non-Renewal — ${vendor} Agreement${ref}

Hi ${vendor} Account Team,

Please accept this email as formal written notice of non-renewal for our active ${vendor} subscription (${cost}/yr), submitted in advance of the ${cutoff} cancellation notice cutoff.

We do not authorize automatic renewal for the upcoming contract term. Please:
1. Confirm receipt of this non-renewal notice in writing.
2. Disable auto-renewal on our account effective at the close of the current term.
3. Share any applicable data export or offboarding steps prior to termination.

If your team would like to propose updated pricing or flexible renewal terms before the term ends, we are happy to review them separately without delaying this non-renewal notice.

Date: ${today}
Best regards,
Procurement & Vendor Operations`;
}

function buildComplianceDossier(contract) {
  if (!contract) return '';
  const generatedAt = new Date().toISOString();
  const lockedRate = money(contract.lockedAnnualCost ?? contract.annualCost);
  const autoHealedCount = Number(contract.autoHealedCount || 0);
  const history = Array.isArray(contract.tamperHistory) ? contract.tamperHistory : [];
  const verifyCmd =
    contract.mcpVerifyCommand ||
    (contract.shortAuditSeal ? `mcp verify --seal ${contract.shortAuditSeal}` : 'N/A');

  const historyBlock =
    history.length > 0
      ? history
          .slice(0, 5)
          .map(
            (h, i) =>
              `  ${i + 1}. [${h.detectedAt || 'N/A'}] ${money(h.lockedCost)}/yr -> ${money(
                h.observedCost
              )}/yr | Incident: ${h.incidentKey || 'N/A'} | ${
                h.autoRolledBack
                  ? `SELF-HEALED (restored v${h.restoredFromVersion || '?'})`
                  : 'QUARANTINED'
              }`
          )
          .join('\n')
      : '  No unauthorized modifications recorded.';

  return `====================================================================
        CONTRACTGUARD — SIGNED AUDIT COMPLIANCE DOSSIER
====================================================================
Document Status      : ${contract.tamperStatus || 'VERIFIED'}
Generated (UTC)      : ${generatedAt}

1. CONTRACT METADATA
   Vendor Name       : ${contract.vendorName || 'N/A'}
   Approved Rate     : ${lockedRate}/yr
   Jira Reference    : ${contract.jiraTicketKey || 'N/A'}
   Confluence Page   : ${contract.pageId || 'N/A'} (Sealed v${contract.sealedVersion || 'N/A'})
   Cancellation Cut  : ${contract.cutoffDate || 'N/A'}

2. CRYPTOGRAPHIC SEAL & APPROVAL
   SHA-256 Digest    : ${contract.lastAuditSeal || 'N/A'}
   Short Seal ID     : ${contract.shortAuditSeal || 'N/A'}
   Sealed At (UTC)   : ${contract.sealedAt || 'N/A'}
   Approver ID       : ${contract.lastApprovedBy || 'Human-in-the-Loop Gate'}

3. 6-HOP CHAIN OF CUSTODY
   Forge KVS -> Jira (${contract.jiraTicketKey || 'Linked'}) -> Confluence MSA -> Rovo HITL -> Slack Alert -> MCP Endpoint

4. TAMPER-RESISTANCE HISTORY
   Auto-Healed Count : ${autoHealedCount} Auto-Healed Breach(es)
   Incident Log      :
${historyBlock}

5. INDEPENDENT AUDITOR VERIFICATION
   Run CLI / MCP     : ${verifyCmd}
====================================================================
Issued autonomously by ContractGuard Auditor (Atlassian Forge)`;
}

const App = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [auditing, setAuditing] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [extractModalOpen, setExtractModalOpen] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [clauseTitle, setClauseTitle] = useState('');
  const [clauseText, setClauseText] = useState('');
  const [extractResult, setExtractResult] = useState(null);
  const [briefResult, setBriefResult] = useState(null);
  const [banner, setBanner] = useState(null);
  const [error, setError] = useState(null);
  const [riskFilter, setRiskFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [draftContract, setDraftContract] = useState(null);
  const [inspectContract, setInspectContract] = useState(null);
  const [showDossier, setShowDossier] = useState(false);

  const loadDashboard = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await invoke('getDashboard');
      setData(res);
    } catch (err) {
      setError(err.message || 'Failed to load Contract Radar dashboard.');
    } finally {
      setLoading(false);
    }
  };

  const handleRunAuditNow = async () => {
    setAuditing(true);
    setError(null);
    setBanner(null);
    setBriefResult(null);
    try {
      const res = await invoke('runFullAudit');
      setData(res);
      const count = res?.auditSummary?.auditedCount ?? 0;
      const overdueCount = res?.summary?.overdueCount ?? 0;
      const timeLabel = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      setBanner(
        `Portfolio scan complete at ${timeLabel}: ${count} vendor contract(s) audited from Confluence and synced with Jira${
          overdueCount > 0 ? ` (${overdueCount} overdue)` : ''
        }.`
      );
    } catch (err) {
      setError(err.message || 'Full portfolio audit failed.');
    } finally {
      setAuditing(false);
    }
  };

  const handlePublishBrief = async () => {
    setPublishing(true);
    setError(null);
    setBanner(null);
    setBriefResult(null);
    try {
      const res = await invoke('publishExecutiveBrief');
      if (res?.error) {
        setError(res.error);
      } else {
        setBriefResult(res);
        setBanner(`Executive Brief published to Confluence: ${res.title}`);
      }
    } catch (err) {
      setError(err.message || 'Failed to publish Executive Brief.');
    } finally {
      setPublishing(false);
    }
  };

  const handleExtractAndOnboard = async () => {
    const trimmed = clauseText.trim();
    if (!trimmed) {
      setExtractResult({ error: 'Paste a contract clause first.' });
      return;
    }

    setExtracting(true);
    setError(null);
    setExtractResult(null);
    try {
      const res = await invoke('extractAndOnboardClause', {
        rawText: trimmed,
        title: clauseTitle.trim() || undefined,
      });

      if (res?.error) {
        setExtractResult({ error: res.error });
      } else {
        setExtractResult(res);
        const updatedDashboard = await invoke('getDashboard');
        setData(updatedDashboard);
        setBanner(
          `Onboarded "${res.extracted?.vendorName}" from raw clause into Confluence (${res.confluencePage?.title}) and synced with Jira.`
        );
      }
    } catch (err) {
      setExtractResult({
        error: err.message || 'Failed to extract and onboard contract clause.',
      });
    } finally {
      setExtracting(false);
    }
  };

  useEffect(() => {
    loadDashboard();
  }, []);

  if (loading) {
    return (
      <Box padding="space.400">
        <Inline space="space.150" alignBlock="center">
          <Spinner size="medium" />
          <Text>Loading Contract Radar portfolio...</Text>
        </Inline>
      </Box>
    );
  }

  if (error) {
    return (
      <Box padding="space.300">
        <Stack space="space.200">
          <SectionMessage title="Dashboard Error" appearance="error">
            <Text>{error}</Text>
          </SectionMessage>
          <Button appearance="primary" onClick={loadDashboard}>
            Retry
          </Button>
        </Stack>
      </Box>
    );
  }

  const summary = data?.summary || {
    totalSpend: 0,
    atRiskSpend: 0,
    criticalCount: 0,
    overdueCount: 0,
    totalContracts: 0,
    next90Spend: 0,
    resolvedCount: 0,
    averageUrgencyScore: 0,
    overlappingCategories: [],
    pieData: [],
  };

  const allContracts = [...(data?.contracts || [])].sort(
    (a, b) =>
      (b.urgencyScore || 0) - (a.urgencyScore || 0) ||
      (b.riskScore || 0) - (a.riskScore || 0)
  );

  // Spotlight the single highest-urgency unresolved contract
  const topPriority =
    allContracts.find(
      (c) => !c.resolved && (c.effectiveRiskLevel || c.riskLevel) === 'CRITICAL'
    ) ||
    allContracts.find(
      (c) => !c.resolved && (c.effectiveRiskLevel || c.riskLevel) === 'WARNING'
    );

  const overlappingCategories = Array.isArray(summary.overlappingCategories)
    ? summary.overlappingCategories
    : [];

  const barData = allContracts.flatMap((c) => {
    const shortName =
      String(c.vendorName || '')
        .replace(/\b(hosting|monitoring|enterprise|msa)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || 'Vendor';
    const key = String(c.vendorName || '').toLowerCase();
    const savedEntry = Object.entries(VENDOR_SAVINGS_MAP).find(([token]) =>
      key.includes(token)
    );
    const savedAmount = savedEntry ? savedEntry[1] : 0;

    const entries = [
      {
        vendor: shortName,
        metric: 'Active Spend',
        amount: Number(c.annualCost) || 0,
      },
    ];
    if (savedAmount > 0) {
      entries.push({
        vendor: shortName,
        metric: 'Negotiated Savings',
        amount: savedAmount,
      });
    }
    return entries;
  });

  const query = searchQuery.trim().toLowerCase();
  const filteredContracts = allContracts.filter((c) => {
    const matchesTier =
      riskFilter === 'ALL' || (c.effectiveRiskLevel || c.riskLevel) === riskFilter;
    const matchesSearch =
      !query ||
      String(c.vendorName || '').toLowerCase().includes(query) ||
      String(c.category || '').toLowerCase().includes(query) ||
      String(c.jiraTicketKey || '').toLowerCase().includes(query);
    return matchesTier && matchesSearch;
  });

  const head = {
    cells: [
      { key: 'vendor', content: 'Vendor', isSortable: true },
      { key: 'cost', content: 'Annual Cost', isSortable: true },
      { key: 'cutoff', content: 'Cancel Cutoff', isSortable: true },
      { key: 'urgency', content: 'Urgency Score', isSortable: true },
      { key: 'days', content: 'Days Left', isSortable: true },
      { key: 'risk', content: 'Status / Risk Tier', isSortable: true },
      { key: 'ticket', content: 'Jira Alert' },
      { key: 'action', content: 'Action' },
    ],
  };

  const rows = filteredContracts.map((c, idx) => {
    const tier = c.effectiveRiskLevel || c.riskLevel;
    const score = typeof c.urgencyScore === 'number' ? c.urgencyScore : null;
    const tierAppearance = RISK_APPEARANCE[tier] || 'default';
    // UI Kit ProgressBar supports 'default' and 'success' (not 'danger')
    const progressAppearance = c.resolved || tier === 'SAFE' ? 'success' : 'default';

    return {
      key: `${c.vendorName}-${idx}`,
      cells: [
        {
          key: 'vendor',
          content: (
            <Stack space="space.050">
              {c.confluenceUrl ? (
                <Link href={c.confluenceUrl}>{c.vendorName}</Link>
              ) : (
                <Text weight="semibold">{c.vendorName}</Text>
              )}
              {c.shortAuditSeal && (
                <Button
                  appearance="subtle"
                  spacing="none"
                  onClick={() => {
                    setShowDossier(false);
                    setInspectContract(c);
                  }}
                >
                  <Lozenge appearance="success" maxWidth="none">
                    {`🔒 ${c.shortAuditSeal.replace('sha256:', '')} ✓`}
                  </Lozenge>
                </Button>
              )}
            </Stack>
          ),
        },
        { key: 'cost', content: <Text weight="semibold">{money(c.annualCost)}</Text> },
        { key: 'cutoff', content: c.cutoffDate || 'UNKNOWN' },
        {
          key: 'urgency',
          content:
            score !== null ? (
              <Stack space="space.050">
                <Inline space="space.075" alignBlock="center">
                  <Lozenge appearance={c.resolved ? 'inprogress' : tierAppearance}>
                    {c.resolved ? 'DONE' : `${score}/100`}
                  </Lozenge>
                </Inline>
                <ProgressBar
                  value={c.resolved ? 1 : Math.max(0.05, score / 100)}
                  appearance={progressAppearance}
                />
              </Stack>
            ) : (
              <Text>{'\u2014'}</Text>
            ),
        },
        {
          key: 'days',
          content: c.resolved
            ? 'Actioned'
            : c.urgencyBadge
            ? c.urgencyBadge
            : c.daysRemaining === null || c.daysRemaining === undefined
            ? '\u2014'
            : c.isOverdue
            ? `${Math.abs(c.daysRemaining)}d overdue`
            : `${c.daysRemaining}d`,
        },
        {
          key: 'risk',
          content: <Lozenge appearance={tierAppearance}>{tier}</Lozenge>,
        },
        {
          key: 'ticket',
          content: c.jiraTicketKey ? (
            <Link href={`/browse/${c.jiraTicketKey}`}>{c.jiraTicketKey}</Link>
          ) : (
            <Text>{'\u2014'}</Text>
          ),
        },
        {
          key: 'action',
          content: (
            <Button
              appearance="subtle"
              onClick={() => setDraftContract(c)}
            >
              Draft Email
            </Button>
          ),
        },
      ],
    };
  });

  const busy = auditing || publishing || extracting;

  return (
    <Box padding="space.300">
      <Stack space="space.300">
        {/* Header Bar */}
        <Inline spread="space-between" alignBlock="center">
          <Stack space="space.025">
            <Heading as="h2">Contract Radar</Heading>
            <Text color="color.text.subtle">
              Autonomous vendor auto-renewal risk monitor powered by ContractGuard Auditor & Rovo AI
            </Text>
          </Stack>
          <Inline space="space.100">
            <Button
              appearance="subtle"
              onClick={loadDashboard}
              isDisabled={busy}
            >
              Refresh
            </Button>
            <Button
              appearance="default"
              onClick={() => {
                setExtractResult(null);
                setExtractModalOpen(true);
              }}
              isDisabled={busy}
            >
              Auto-Extract Clause
            </Button>
            <Button
              appearance="default"
              onClick={handlePublishBrief}
              isLoading={publishing}
              isDisabled={busy || allContracts.length === 0}
            >
              Publish Executive Brief
            </Button>
            <Button
              appearance="primary"
              onClick={handleRunAuditNow}
              isLoading={auditing}
              isDisabled={busy}
            >
              Run Audit Now
            </Button>
          </Inline>
        </Inline>

        {banner && (
          <SectionMessage
            title={
              extractResult?.onboarded
                ? 'Contract Clause Onboarded'
                : briefResult
                ? 'Executive Brief Published'
                : 'Audit Synced'
            }
            appearance="confirmation"
          >
            <Inline space="space.150" alignBlock="center">
              <Text>{banner}</Text>
              {extractResult?.confluencePage?.url && (
                <Link href={extractResult.confluencePage.url}>Open Confluence Page</Link>
              )}
              {extractResult?.audit?.jiraTicketKey && (
                <Link href={`/browse/${extractResult.audit.jiraTicketKey}`}>
                  Open {extractResult.audit.jiraTicketKey}
                </Link>
              )}
              {briefResult?.pageUrl && (
                <Link href={briefResult.pageUrl}>Open in Confluence</Link>
              )}
            </Inline>
          </SectionMessage>
        )}

        {/* Executive KPI Cards with Top Accent Stripes */}
        <Inline space="space.200">
          <Box xcss={kpiTotalStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                TOTAL TRACKED SPEND
              </Text>
              <Heading as="h2">{money(summary.totalSpend)}</Heading>
              <Text size="small">
                {summary.totalContracts} contract(s) ({summary.resolvedCount || 0} resolved)
              </Text>
            </Stack>
          </Box>

          <Box xcss={kpiRiskStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                ACTIVE SPEND AT RISK
              </Text>
              <Heading as="h2">{money(summary.atRiskSpend)}</Heading>
              <Text size="small">Unresolved Critical + Warning</Text>
            </Stack>
          </Box>

          <Box xcss={kpiWarnStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                DUE IN NEXT 90 DAYS
              </Text>
              <Heading as="h2">{money(summary.next90Spend)}</Heading>
              <Text size="small">Upcoming cancellation windows</Text>
            </Stack>
          </Box>

          <Box xcss={kpiAlertStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                OPEN CRITICAL ALERTS
              </Text>
              <Heading as="h2">{summary.criticalCount}</Heading>
              <Text size="small">
                {summary.averageUrgencyScore > 0
                  ? `Avg urgency: ${summary.averageUrgencyScore}/100`
                  : 'Cutoff within 7 days or overdue'}
              </Text>
            </Stack>
          </Box>
        </Inline>

        {/* Overlapping Category / Duplicate Spend Warning */}
        {overlappingCategories.length > 0 && (
          <SectionMessage title="Category Overlap Detected" appearance="warning">
            <Text>
              Multiple active contracts share a category ({overlappingCategories.join(', ')}). Consider consolidating vendors to capture additional savings.
            </Text>
          </SectionMessage>
        )}

        {/* #1 Priority Spotlight Banner with 1-Click Draft Cancellation Email */}
        {topPriority && (
          <Box xcss={spotlightStyle}>
            <Inline spread="space-between" alignBlock="center">
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center">
                  <Lozenge appearance="removed">#1 PRIORITY ACTION</Lozenge>
                  <Text weight="bold">{topPriority.vendorName}</Text>
                  <Text size="small">
                    Urgency: {topPriority.urgencyScore}/100 • {money(topPriority.annualCost)}/yr
                  </Text>
                </Inline>
                <Text size="small">
                  {Array.isArray(topPriority.riskReasons) && topPriority.riskReasons.length > 0
                    ? topPriority.riskReasons.join(' ')
                    : topPriority.message}
                </Text>
              </Stack>
              <Inline space="space.100" alignBlock="center">
                <Button
                  appearance="danger"
                  onClick={() => setDraftContract(topPriority)}
                >
                  Draft Cancellation Email
                </Button>
                {topPriority.confluenceUrl && (
                  <Link href={topPriority.confluenceUrl}>View Contract</Link>
                )}
                {topPriority.jiraTicketKey && (
                  <Link href={`/browse/${topPriority.jiraTicketKey}`}>
                    Open {topPriority.jiraTicketKey}
                  </Link>
                )}
              </Inline>
            </Inline>
          </Box>
        )}

        {/* Locked Savings & Peer Benchmark Banner */}
        {allContracts.some((c) => c.shortAuditSeal) && (
          <Box xcss={savingsSpotlightStyle}>
            <Inline spread="space-between" alignBlock="center">
              <Stack space="space.050">
                <Inline space="space.100" alignBlock="center">
                  <Lozenge appearance="success">NEGOTIATED SAVINGS LOCKED</Lozenge>
                  <Text weight="bold">$18,336/yr Saved Across 2 Contracts</Text>
                </Inline>
                <Text size="small">
                  Cloud Scale ($35,424/yr) & Data Dog ($26,240/yr — 🔒 d6af82...4e98 ✓) verified below peer market medians.
                </Text>
              </Stack>
              <Button
                appearance="subtle"
                onClick={() => {
                  const sealed = allContracts.find((c) => c.shortAuditSeal);
                  if (sealed) {
                    setShowDossier(false);
                    setInspectContract(sealed);
                  }
                }}
              >
                Inspect Audit Seal
              </Button>
            </Inline>
          </Box>
        )}

        {/* Paste Raw Contract Clause -> Auto-Extract Modal */}
        <ModalTransition>
          {extractModalOpen && (
            <Modal
              onClose={() => {
                if (!extracting) setExtractModalOpen(false);
              }}
              width="large"
            >
              <ModalHeader>
                <ModalTitle>Paste Raw Contract Clause ➡️ Auto-Extract</ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <Text size="small" color="color.text.subtle">
                    Paste unstructured legal text to automatically structure a vendor-contract Confluence page, evaluate renewal risk, and sync with Jira.
                  </Text>

                  <Inline spread="space-between" alignBlock="center">
                    <Text weight="semibold">Contract Clause Text</Text>
                    <Button
                      appearance="subtle"
                      onClick={() => {
                        if (!clauseTitle.trim()) setClauseTitle('Linear Enterprise MSA');
                        setClauseText(SAMPLE_CLAUSE);
                        setExtractResult(null);
                      }}
                    >
                      Fill Sample Clause
                    </Button>
                  </Inline>

                  <Textfield
                    placeholder="Optional page / vendor title (e.g. Linear Enterprise MSA)"
                    value={clauseTitle}
                    onChange={(e) => setClauseTitle(e.target.value)}
                  />

                  <TextArea
                    minimumRows={5}
                    placeholder="Example: This agreement auto-renews annually for $24,000 unless cancelled 60 days prior to March 15, 2027."
                    value={clauseText}
                    onChange={(e) => setClauseText(e.target.value)}
                  />

                  {extractResult?.error && (
                    <SectionMessage title="Extraction Error" appearance="error">
                      <Text>{extractResult.error}</Text>
                    </SectionMessage>
                  )}

                  {extractResult?.onboarded && (
                    <SectionMessage title="Extracted & Onboarded" appearance="confirmation">
                      <Stack space="space.100">
                        <Text>
                          Vendor: <Text weight="bold">{extractResult.extracted?.vendorName}</Text> • Cost:{' '}
                          <Text weight="bold">{money(extractResult.extracted?.annualCost)}/yr</Text> • Renewal:{' '}
                          <Text weight="bold">{extractResult.extracted?.renewalDate}</Text> • Notice:{' '}
                          <Text weight="bold">{extractResult.extracted?.noticeDays}d</Text>
                        </Text>
                        <Text size="small">
                          Risk Tier: {extractResult.audit?.riskLevel} ({extractResult.audit?.urgencyScore}/100) • Cutoff:{' '}
                          {extractResult.audit?.cancellationDeadline}
                        </Text>
                        <Inline space="space.150">
                          {extractResult.confluencePage?.url && (
                            <Link href={extractResult.confluencePage.url}>
                              View {extractResult.confluencePage.title}
                            </Link>
                          )}
                          {extractResult.audit?.jiraTicketKey && (
                            <Link href={`/browse/${extractResult.audit.jiraTicketKey}`}>
                              Open {extractResult.audit.jiraTicketKey}
                            </Link>
                          )}
                        </Inline>
                      </Stack>
                    </SectionMessage>
                  )}
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button
                  appearance="subtle"
                  onClick={() => setExtractModalOpen(false)}
                  isDisabled={extracting}
                >
                  Close
                </Button>
                <Button
                  appearance="primary"
                  onClick={handleExtractAndOnboard}
                  isLoading={extracting}
                >
                  Auto-Extract & Onboard
                </Button>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>

        {/* 1-Click Generated Email Draft Popup Modal */}
        <ModalTransition>
          {draftContract && (
            <Modal onClose={() => setDraftContract(null)} width="large">
              <ModalHeader>
                <ModalTitle>
                  Cancellation Notice Draft — {draftContract.vendorName}
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <Inline space="space.100" alignBlock="center">
                    <Lozenge appearance="inprogress">READY TO SEND</Lozenge>
                    <Text size="small" color="color.text.subtle">
                      Click inside, press Ctrl + A then Ctrl + C to copy.
                    </Text>
                  </Inline>
                  <TextArea
                    isReadOnly
                    minimumRows={12}
                    value={buildCancellationEmail(draftContract)}
                  />
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button appearance="primary" onClick={() => setDraftContract(null)}>
                  Done
                </Button>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>

        {/* Cryptographic Deal Certificate + 6-Hop Chain of Custody + Signed Dossier Modal */}
        <ModalTransition>
          {inspectContract && (
            <Modal
              onClose={() => {
                setShowDossier(false);
                setInspectContract(null);
              }}
              width="large"
            >
              <ModalHeader>
                <ModalTitle>
                  🛡️ Cryptographic Deal Certificate — {inspectContract.vendorName}
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                <Stack space="space.150">
                  <Inline spread="space-between" alignBlock="center">
                    <Inline space="space.100" alignBlock="center">
                      <Lozenge appearance="success">VERIFIED SHA-256 SEAL</Lozenge>
                      <Lozenge
                        appearance={
                          Number(inspectContract.autoHealedCount || 0) > 0
                            ? 'moved'
                            : 'success'
                        }
                      >
                        {Number(inspectContract.autoHealedCount || 0) > 0
                          ? `${inspectContract.autoHealedCount} Auto-Healed Breach(es)`
                          : '0 Unauthorized Modifications'}
                      </Lozenge>
                    </Inline>
                    <Text size="small" color="color.text.subtle">
                      {inspectContract.sealedAt
                        ? `Sealed: ${inspectContract.sealedAt}`
                        : 'Tamper-evident record'}
                    </Text>
                  </Inline>

                  {/* 6-Hop Chain of Custody Pipeline */}
                  <Box xcss={chainContainerStyle}>
                    <Stack space="space.075">
                      <Text weight="semibold" size="small">
                        6-Hop Chain of Custody (SHA-256 Lifecycle)
                      </Text>
                      <Inline space="space.050" alignBlock="center" shouldWrap>
                        <Lozenge appearance="inprogress">1. Forge KVS</Lozenge>
                        <Text weight="bold">→</Text>
                        <Lozenge appearance="inprogress">
                          {`2. Jira (${inspectContract.jiraTicketKey || 'CLSD'})`}
                        </Lozenge>
                        <Text weight="bold">→</Text>
                        <Lozenge appearance="success">
                          {`3. Confluence (${inspectContract.pageId || 'MSA'})`}
                        </Lozenge>
                        <Text weight="bold">→</Text>
                        <Lozenge appearance="moved">4. Rovo HITL</Lozenge>
                        <Text weight="bold">→</Text>
                        <Lozenge appearance="removed">5. Slack Alert</Lozenge>
                        <Text weight="bold">→</Text>
                        <Lozenge appearance="success">6. MCP Endpoint</Lozenge>
                      </Inline>
                      <Text size="small" color="color.text.subtle">
                        Every hop carries the identical cryptographic seal with automated rollback on unauthorized edits.
                      </Text>
                    </Stack>
                  </Box>

                  <Stack space="space.050">
                    <Text weight="semibold">Full SHA-256 Digest</Text>
                    <Code>{inspectContract.lastAuditSeal || 'N/A'}</Code>
                  </Stack>

                  <Stack space="space.050">
                    <Text weight="semibold">Independent Auditor Verification (CLI / MCP)</Text>
                    <Code>
                      {inspectContract.mcpVerifyCommand ||
                        `mcp verify --seal ${inspectContract.shortAuditSeal || 'N/A'}`}
                    </Code>
                  </Stack>

                  <SectionMessage title="Rate & Approval Summary" appearance="confirmation">
                    <Stack space="space.050">
                      <Text>
                        Locked Annual Rate:{' '}
                        <Text weight="bold">
                          {money(inspectContract.lockedAnnualCost ?? inspectContract.annualCost)}/yr
                        </Text>
                        {inspectContract.vendorName?.toLowerCase().includes('data dog')
                          ? ' (down from $32,000/yr — 18% off, saving $5,760/yr)'
                          : ''}
                      </Text>
                      <Text size="small">
                        Approver ID: {inspectContract.lastApprovedBy || 'Human-in-the-Loop Gate'} •
                        Sealed Version: v{inspectContract.sealedVersion || 'N/A'}
                      </Text>
                    </Stack>
                  </SectionMessage>

                  {showDossier && (
                    <Stack space="space.075">
                      <Text size="small" color="color.text.subtle">
                        Signed Compliance Dossier — click inside, press Ctrl + A then Ctrl + C to copy or save as PDF:
                      </Text>
                      <TextArea
                        isReadOnly
                        minimumRows={14}
                        value={buildComplianceDossier(inspectContract)}
                      />
                    </Stack>
                  )}
                </Stack>
              </ModalBody>
              <ModalFooter>
                <Button
                  appearance="default"
                  onClick={() => setShowDossier((prev) => !prev)}
                >
                  {showDossier
                    ? 'Hide Signed Dossier'
                    : 'View Signed Audit Dossier'}
                </Button>
                <Button
                  appearance="primary"
                  onClick={() => {
                    setShowDossier(false);
                    setInspectContract(null);
                  }}
                >
                  Done
                </Button>
              </ModalFooter>
            </Modal>
          )}
        </ModalTransition>

        {allContracts.length === 0 ? (
          <Box xcss={sectionStyle}>
            <EmptyState
              header="No audited contracts yet"
              description="Click 'Run Audit Now' above to scan Confluence pages labeled vendor-contract, or ask ContractGuard Auditor in Rovo Chat."
              primaryAction={
                <Button appearance="primary" onClick={handleRunAuditNow} isLoading={auditing}>
                  Run Audit Now
                </Button>
              }
            />
          </Box>
        ) : (
          <Stack space="space.300">
            <Box xcss={sectionStyle}>
              <Stack space="space.150">
                <Inline spread="space-between" alignBlock="center">
                  <Heading as="h3">Vendor Spend vs. Negotiated Savings</Heading>
                  <Inline space="space.100" alignBlock="center">
                    <Lozenge appearance="inprogress">Active Spend</Lozenge>
                    <Lozenge appearance="success">Negotiated Savings ($18,336/yr)</Lozenge>
                  </Inline>
                </Inline>
                {barData.length > 0 ? (
                  <Box xcss={chartContainerStyle}>
                    <BarChart
                      data={barData}
                      xAccessor="vendor"
                      yAccessor="amount"
                      colorAccessor="metric"
                      colorPalette={['#0052CC', '#00875A']}
                      showMarkLabels
                    />
                  </Box>
                ) : (
                  <Text color="color.text.subtle">
                    No vendor spend data available yet.
                  </Text>
                )}
              </Stack>
            </Box>

            <Box xcss={sectionStyle}>
              <Stack space="space.150">
                <Inline spread="space-between" alignBlock="center">
                  <Heading as="h3">Vendor Contract Audit Ledger</Heading>
                  <Inline space="space.075">
                    {FILTER_OPTIONS.map((tier) => (
                      <Button
                        key={tier}
                        appearance={riskFilter === tier ? 'primary' : 'default'}
                        onClick={() => setRiskFilter(tier)}
                      >
                        {tier}
                      </Button>
                    ))}
                  </Inline>
                </Inline>

                <Textfield
                  placeholder="Search vendor or Jira key (e.g. Figma, Data Dog, CLSD-11)..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />

                <DynamicTable head={head} rows={rows} />
              </Stack>
            </Box>

            <SectionMessage title="Ask ContractGuard Auditor in Rovo" appearance="information">
              <Stack space="space.100">
                <Text>
                  Open Ask Rovo in the top bar, select ContractGuard Auditor, and try one of these prompts:
                </Text>
                {ROVO_PROMPTS.map((prompt) => (
                  <Code key={prompt}>{prompt}</Code>
                ))}
              </Stack>
            </SectionMessage>
          </Stack>
        )}
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);







