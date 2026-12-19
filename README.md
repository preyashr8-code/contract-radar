# Contract Radar (ContractGuard Auditor)

Autonomous FinOps & Cryptographic Tamper Protection for SaaS Renewals

An Atlassian Forge application that turns **Confluence**, **Jira**, **Rovo AI**, **Slack**, and **MCP** into an autonomous, self-healing vendor contract control plane. It ingests unstructured contracts, flags financial risk before cancellation windows close, chains multi-agent Rovo audits into live Jira counter-offers, stamps every locked rate with a **Tamper-Evident Merkle-Linked SHA-256 Audit Seal**, **automatically reverts unauthorized Confluence edits**, and exposes live audit verification to external AI agents over JSON-RPC 2.0.

---

## Problem
Enterprise SaaS and vendor contracts are scattered across Confluence pages with inconsistent renewal dates and cancellation notice periods (30, 60, or 90 days). Missing a notice cutoff silently triggers costly annual auto-renewals—and when teams *do* negotiate, agreed rates and audit trails rarely stay synced across Jira, Confluence, and finance dashboards, leaving contracts vulnerable to silent post-approval tampering.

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
     - **TAMPERED:** Unauthorized post-seal modification detected & quarantined
   - Automatically flags overlapping vendor categories to surface consolidation leverage.
3. **Autonomous Jira War-Room, Benchmark Oracle & SHA-256 Sealing:**
   - Listens to Jira comment events (`jira-comment-war-room` / `onJiraCommentCreated`) on linked alert tickets with infinite-loop guards.
   - Detects vendor discount offers (e.g., *"23.4% off"*), pulls anonymized peer market medians from the seeded **Benchmark Oracle** (no external data egress), and posts counter-offer scripts automatically.
   - When an approver replies to lock in a rate, it updates the KVS ledger, persists a cross-trigger **`contractguard-seal`** Confluence Content Property, renames the Jira ticket `[RATE LOCKED]`, writes a negotiated-rate banner back to the source Confluence page, dispatches a **Slack Deal-Room Alert**, and generates a **SHA-256 Cryptographic Audit Seal** (`sha256:d6af82...4e98`).
4. **Self-Healing Tamper Detection & Auto-Rollback:**
   - Monitors real-time Confluence edits (`onConfluencePageUpdated`) against the locked rate and sealed version.
   - If an unauthorized price change is detected without War-Room approval:
     1. Creates a linked **Jira Tamper Incident** ticket.
     2. **Auto-reverts the Confluence page body** back to the exact sealed version with a red `🛡️ SELF-HEALED` forensic warning banner.
     3. Posts a quarantine comment on Confluence with the SHA-256 seal and incident key.
     4. Increments `autoHealedCount` and logs the breach in `tamperHistory`.
     5. Fires an urgent **Slack Intrusion / Breach Alert**.
5. **Contract Radar Dashboard (`jira:projectPage`):**
   - Displays live spend KPIs, a **Vendor Spend vs. Negotiated Savings** `BarChart`, overlapping category warnings, a `#1 PRIORITY ACTION` spotlight banner with 1-click cancellation email drafts, a **Negotiated Savings Locked** spotlight banner, and a sortable/filterable **Vendor Contract Audit Ledger**.
   - Renders verified green **`🔒 d6af82...4e98 ✓`** lozenge badges on rate-locked contracts directly in sync with Jira and Confluence.
   - Includes **Run Audit Now**, **Publish Executive Brief** (Confluence v2 API), and a daily `scheduledTrigger` for background checks.
6. **Cryptographic Deal Certificate, 6-Hop Chain of Custody & Merkle Hash Chain:**
   - Clicking any seal badge opens the **Cryptographic Deal Certificate** modal showing:
     - **Verified SHA-256 Seal** badge, UTC timestamp, Approver ID, Sealed Version, and Tamper-Resistance count (`0 Unauthorized Modifications` or `X Auto-Healed Breach(es)`).
     - **6-Hop Chain of Custody Pipeline:**
       `1. Forge KVS → 2. Jira (CLSD-xx) → 3. Confluence (MSA) → 4. Rovo HITL → 5. Slack Alert → 6. MCP Endpoint`
     - **Tamper-Evident Merkle Hash Chain:** Links every sealed deal cryptographically (`GENESIS BLOCK #01: Data Dog / CLSD-9` → `CHAINED BLOCK #02: Cloud Scale / CLSD-11`) so tampering with any historical contract invalidates the entire chain.
     - **Independent Auditor Verification CLI box:** `mcp verify --seal sha256:...`
     - **View Signed Audit Dossier:** One-click formal compliance dossier view ready to copy or export as PDF for SOC 2 / ISO audits.
7. **Dual-Agent Rovo AI (`ContractGuard Legal` & `ContractGuard CFO`):**
   - **ContractGuard Legal:** Scans Confluence vendor contracts, extracts renewal and termination clauses, checks notice cutoffs, verifies SHA-256 seals, and drafts legal non-renewal/renegotiation notices posted directly to Jira.
   - **ContractGuard CFO:** Runs multi-step autonomous defense chains (`⚡ Execute Autonomous Audit, Seal Check & Jira Strike`)—scanning contracts, verifying SHA-256 seals, simulating savings (`simulateBudget`), and executing live benchmark counter-offers directly onto Jira tickets via **`execute-rovo-negotiation`**, which then triggers the closed-loop War-Room benchmark analysis.
8. **Live Atlassian MCP Server (Webtrigger):**
   - Exposes a standalone JSON-RPC 2.0 MCP endpoint (`contractguard-mcp-server`) for cross-ecosystem AI interoperability (Claude Desktop, Cursor, MCP Inspector).
   - Available MCP tools:
     - `get_at_risk_contracts` — Returns all `CRITICAL` and `WARNING` contracts from KVS.
     - `get_total_savings` — Returns total tracked spend, spend at risk, and portfolio summary.
     - `simulate_renewal` — Runs live cancel/discount what-if simulations.
     - `verify_audit_seal` — Verifies a vendor's locked-in annual rate, approver ID, timestamp, `autoHealedCount`, tamper status, and cryptographic **SHA-256 Audit Seal** in real time.

---

## 6-Hop Chain of Custody
```text
Forge KVS  →  Jira (War-Room)  →  Confluence MSA (Auto-Heal)  →  Rovo HITL  →  Slack Alert  →  MCP Endpoint


