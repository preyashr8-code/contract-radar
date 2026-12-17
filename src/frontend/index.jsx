import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Code,
  DynamicTable,
  EmptyState,
  Heading,
  Inline,
  Link,
  Lozenge,
  PieChart,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const cardStyle = xcss({
  backgroundColor: 'elevation.surface.raised',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
  flexGrow: 1,
});

const sectionStyle = xcss({
  backgroundColor: 'elevation.surface.raised',
  borderColor: 'color.border',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderRadius: 'border.radius.200',
  padding: 'space.250',
});

const money = (n) => `$${Number(n || 0).toLocaleString('en-US')}`;

const RISK_APPEARANCE = {
  CRITICAL: 'removed',
  WARNING: 'moved',
  SAFE: 'success',
  RESOLVED: 'inprogress',
  UNKNOWN: 'default',
};

const FILTER_OPTIONS = ['ALL', 'CRITICAL', 'WARNING', 'SAFE', 'RESOLVED'];

const ROVO_PROMPTS = [
  'Audit all vendor contracts, rank by Urgency Score, and explain the #1 priority',
  'Draft a cancellation notice for Cloud Scale with a 3-option negotiation playbook',
  'Draft a rate renegotiation email for Data Dog Monitoring',
];

const App = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [auditing, setAuditing] = useState(false);
  const [banner, setBanner] = useState(null);
  const [error, setError] = useState(null);
  const [riskFilter, setRiskFilter] = useState('ALL');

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
    pieData: [],
  };

  const activePieData = (summary.pieData || []).filter((d) => d.value > 0);

  const allContracts = [...(data?.contracts || [])].sort(
    (a, b) =>
      (b.urgencyScore || 0) - (a.urgencyScore || 0) ||
      (b.riskScore || 0) - (a.riskScore || 0)
  );

  const filteredContracts =
    riskFilter === 'ALL'
      ? allContracts
      : allContracts.filter((c) => (c.effectiveRiskLevel || c.riskLevel) === riskFilter);

  const head = {
    cells: [
      { key: 'vendor', content: 'Vendor', isSortable: true },
      { key: 'cost', content: 'Annual Cost', isSortable: true },
      { key: 'cutoff', content: 'Cancel Cutoff', isSortable: true },
      { key: 'urgency', content: 'Urgency', isSortable: true },
      { key: 'days', content: 'Days Left', isSortable: true },
      { key: 'risk', content: 'Status / Risk Tier', isSortable: true },
      { key: 'ticket', content: 'Jira Alert' },
    ],
  };

  const rows = filteredContracts.map((c, idx) => {
    const tier = c.effectiveRiskLevel || c.riskLevel;
    const score = typeof c.urgencyScore === 'number' ? c.urgencyScore : null;
    const scoreAppearance =
      score === null
        ? 'default'
        : score >= 75
        ? 'removed'
        : score >= 45
        ? 'moved'
        : 'success';

    return {
      key: `${c.vendorName}-${idx}`,
      cells: [
        {
          key: 'vendor',
          content: c.confluenceUrl ? (
            <Link href={c.confluenceUrl}>{c.vendorName}</Link>
          ) : (
            <Text weight="semibold">{c.vendorName}</Text>
          ),
        },
        { key: 'cost', content: money(c.annualCost) },
        { key: 'cutoff', content: c.cutoffDate || 'UNKNOWN' },
        {
          key: 'urgency',
          content:
            score !== null ? (
              <Lozenge appearance={c.resolved ? 'inprogress' : scoreAppearance}>
                {c.resolved ? 'DONE' : `${score}/100`}
              </Lozenge>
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
          content: (
            <Lozenge appearance={RISK_APPEARANCE[tier] || 'default'}>{tier}</Lozenge>
          ),
        },
        {
          key: 'ticket',
          content: c.jiraTicketKey ? (
            <Link href={`/browse/${c.jiraTicketKey}`}>{c.jiraTicketKey}</Link>
          ) : (
            <Text>{'\u2014'}</Text>
          ),
        },
      ],
    };
  });

  return (
    <Box padding="space.300">
      <Stack space="space.300">
        <Inline spread="space-between" alignBlock="center">
          <Text color="color.text.subtle">
            Autonomous vendor auto-renewal risk monitor powered by ContractGuard Auditor
          </Text>
          <Inline space="space.100">
            <Button appearance="subtle" onClick={loadDashboard} isDisabled={auditing}>
              Refresh
            </Button>
            <Button appearance="primary" onClick={handleRunAuditNow} isLoading={auditing}>
              Run Audit Now
            </Button>
          </Inline>
        </Inline>

        {banner && (
          <SectionMessage title="Audit Synced" appearance="confirmation">
            <Text>{banner}</Text>
          </SectionMessage>
        )}

        <Inline space="space.200">
          <Box xcss={cardStyle}>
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

          <Box xcss={cardStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                ACTIVE SPEND AT RISK
              </Text>
              <Heading as="h2">{money(summary.atRiskSpend)}</Heading>
              <Text size="small">Unresolved Critical + Warning</Text>
            </Stack>
          </Box>

          <Box xcss={cardStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                DUE IN NEXT 90 DAYS
              </Text>
              <Heading as="h2">{money(summary.next90Spend)}</Heading>
              <Text size="small">Upcoming cancellation windows</Text>
            </Stack>
          </Box>

          <Box xcss={cardStyle}>
            <Stack space="space.050">
              <Text size="small" color="color.text.subtle">
                OPEN CRITICAL ALERTS
              </Text>
              <Heading as="h2">{summary.criticalCount}</Heading>
              <Text size="small">
                {summary.averageUrgencyScore > 0
                  ? `Avg urgency: ${summary.averageUrgencyScore}/100`
                  : 'Cutoff within 14 days or overdue'}
              </Text>
            </Stack>
          </Box>
        </Inline>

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
                <Heading as="h3">Active Spend by Risk Tier</Heading>
                {activePieData.length > 0 ? (
                  <Stack space="space.150">
                    <PieChart
                      data={activePieData}
                      colorAccessor="type"
                      labelAccessor="type"
                      valueAccessor="value"
                      showMarkLabels
                    />
                    <Inline space="space.200" alignBlock="center">
                      {activePieData.map((item) => {
                        const key = String(item.type || '').toUpperCase();
                        return (
                          <Inline key={item.type} space="space.075" alignBlock="center">
                            <Lozenge appearance={RISK_APPEARANCE[key] || 'default'}>
                              {item.type}
                            </Lozenge>
                            <Text weight="semibold">{money(item.value)}</Text>
                          </Inline>
                        );
                      })}
                    </Inline>
                  </Stack>
                ) : (
                  <Text color="color.text.subtle">
                    All at-risk alerts have been resolved or no positive spend is active.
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

