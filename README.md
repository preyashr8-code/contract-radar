# Contract Radar (ContractGuard Auditor)

**Autonomous FinOps for SaaS Renewals — 100% Runs on Atlassian.**

An Atlassian Forge application that turns **Confluence**, **Jira**, **Rovo AI**, and **MCP** into an autonomous vendor contract control plane. It ingests unstructured contracts, flags financial risk before cancellation windows close, negotiates renewals inside Jira comments, stamps every locked rate with a verifiable **SHA-256 Audit Seal**, and exposes live audit verification to external AI agents over JSON-RPC.

---

## Problem
Enterprise SaaS and vendor contracts are scattered across Confluence pages with inconsistent renewal dates and cancellation notice periods (30, 60, or 90 days). Missing a notice cutoff silently triggers costly annual auto-renewals—and when teams *do* negotiate, the agreed rates and audit trails rarely stay synced across Jira, Confluence, and finance dashboards.

## What It Does
1. **Confluence Contract Ingestion & Raw Clause Extraction:**
   - Scans Confluence pages labeled `vendor-contract` and extracts vendor name, annual cost, renewal date, category, and cancellation notice period.
   - Includes a 1-click **Auto-Extract Clause** modal in Contract Radar to onboard raw legal text directly into a structured Confluence page and Jira alert.
2. **Deadline, Risk & Category Overlap Engine:**
   - Computes the exact cancellation cutoff (`renewalDate - noticePeriodDays`) and urgency score (`0–100`):
     - **CRITICAL:** Cutoff is overdue or within 14 days
     - **WARNING:** Cutoff is within 15–45 days
     - **SAFE:** Cutoff is more than 45 days away
     - **RESOLVED:** Linked Jira alert ticket has been closed/resolved
   - Automatically flags overlapping vendor categories to surface consolidation leverage.
3. **Autonomous Jira War-Room & Benchmark Oracle:**
   - Listens to Jira comment events (`onJiraCommentCreated`) on linked alert tickets with infinite-loop guards.
   - Detects vendor discount offers (e.g., *"10% off"*), pulls anonymized peer market medians from the seeded **Benchmark Oracle** (no external data egress), and posts counter-offer scripts.
   - When an approver replies to lock in a rate (e.g., *"Accept 18% off"*), it automatically updates the KVS ledger, renames the Jira ticket `[RATE LOCKED]`, writes a negotiated-rate banner back to the source Confluence page, and generates a **SHA-256 Cryptographic Audit Seal** (`sha256:d6af82...4e98`).
4. **Contract Radar Dashboard (`jira:projectPage`):**
   - Displays live spend KPIs, an active spend-by-risk-tier `PieChart`, overlapping category warnings, a `#1 PRIORITY ACTION` spotlight banner with 1-click cancellation email drafts, and a sortable/filterable **Vendor Contract Audit Ledger**.
   - Renders verified, unclipped green **`🔒 d6af82...4e98 ✓`** lozenge badges on rate-locked contracts directly in sync with Jira and Confluence.
   - Includes **Run Audit Now**, **Publish Executive Brief** (Confluence v2 API), and a daily `scheduledTrigger` for background checks.
5. **Multi-Agent Rovo AI (`ContractGuard Auditor`):**
   - Supports **What-If Budget Simulations** (`simulateBudget`), portfolio leverage briefs, and formal non-renewal/renegotiation notice drafting posted straight to Jira.
6. **Live Atlassian MCP Server (Webtrigger):**
   - Exposes a standalone JSON-RPC 2.0 MCP endpoint (`contractguard-mcp-server`) for cross-ecosystem AI interoperability (Claude Desktop, Cursor, MCP Inspector).
   - Available MCP tools:
     - `get_at_risk_contracts` — Returns all `CRITICAL` and `WARNING` contracts from KVS.
     - `get_total_savings` — Returns total tracked spend, spend at risk, and portfolio summary.
     - `simulate_renewal` — Runs live cancel/discount what-if simulations.
     - `verify_audit_seal` — Verifies a vendor's locked-in annual rate, approver ID, timestamp, and cryptographic **SHA-256 Audit Seal** in real time.

---

## Project Structure
```text
├── manifest.yml                  # Forge modules, Rovo agents, webtriggers, and scopes
├── package.json                  # Dependencies (@forge/api, @forge/kvs, @forge/react)
└── src/
    ├── index.js                  # Resolvers, War-Room triggers, SHA-256 seal & MCP server
    ├── prompt.txt                # System instructions for ContractGuard Auditor
    ├── prompt-cfo.txt            # System instructions for CFO/FinOps simulation agent
    ├── prompt-legal.txt          # System instructions for legal notice drafting agent
    ├── frontend/
    │   └── index.jsx             # Forge UI Kit Contract Radar dashboard & audit badges
    ├── api/
    │   └── atlassianService.js   # Jira issue creation, deduplication, and comment APIs
    └── math/
        ├── contractParser.js     # Extracts structured fields from Confluence HTML
        └── riskEngine.js         # Cutoff math, urgency scoring, and portfolio simulations

