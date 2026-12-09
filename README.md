# Contract Radar (ContractGuard Auditor)

An Atlassian Forge application that connects **Confluence**, **Jira**, and **Rovo** to track vendor contract auto-renewal deadlines, flag financial risk before cancellation windows close, and draft vendor notices.

## Problem
Vendor and SaaS contracts are often stored as Confluence pages with different renewal dates and cancellation notice periods (e.g., 30, 60, or 90 days prior to renewal). When notice deadlines are missed, contracts auto-renew for another annual term.

## What It Does
1. **Confluence Contract Ingestion:** Scans Confluence pages labeled `vendor-contract` and extracts vendor name, annual cost, renewal date, and cancellation notice period.
2. **Deadline & Risk Calculation:** Computes the exact cancellation cutoff date (`renewalDate - noticePeriodDays`) and classifies each contract:
   - **CRITICAL:** Cutoff is overdue or within 14 days
   - **WARNING:** Cutoff is within 15–45 days
   - **SAFE:** Cutoff is more than 45 days away
   - **RESOLVED:** Linked Jira alert ticket has been closed/resolved
3. **Jira Alert Tracking:** Automatically creates deduplicated Jira alert tickets for `CRITICAL` and `WARNING` contracts with links back to the source Confluence page.
4. **Rovo AI Agent (`ContractGuard Auditor`):** Lets users audit contracts in Rovo Chat and generate formal non-renewal/cancellation or rate renegotiation notices, posting the drafted notice directly as a comment on the linked Jira issue.
5. **Contract Radar Dashboard (`jira:projectPage`):** Displays tracked spend KPIs, a risk-tier spend breakdown chart, a sortable/filterable contract ledger, a manual **Run Audit Now** button, and a daily `scheduledTrigger` for background checks.

## Project Structure
```text
├── manifest.yml                  # Forge modules, Rovo agent, triggers, and scopes
├── package.json                  # Dependencies (@forge/api, @forge/kvs, @forge/react)
└── src/
    ├── index.js                  # Resolvers, Rovo action handlers, and scheduled audit
    ├── prompt.txt                # System instructions for ContractGuard Auditor
    ├── api/
    │   └── atlassianService.js   # Jira issue creation, deduplication, and comment APIs
    ├── math/
    │   ├── contractParser.js     # Extracts structured fields from Confluence HTML
    │   └── riskEngine.js         # Cutoff date math, risk scoring, and portfolio totals
    └── frontend/
        └── index.jsx             # Native UI Kit dashboard for Jira Project Page
