# Changelog

## 0.3.0 — 2026-12-06

- Add complete **Vietnam CIT Finalization Form `03/TNDN` (TT 80/2021/TT-BTC)** engine with automatic non-deductible expense add-back detection (`[B4]` from cash ≥ 5M/20M threshold, non-deductible categories, closed/risk MST vendors, compliance errors), prior loss carry-forward `[C3a]`, SME 15%/17%/20% CIT rates (Law 67/2025/QH15), **Decree 91/2022 80% quarterly provisional tax compliance radar**, **HTKK 5.x XML (`03_TNDN_*.xml`, `maTKhai=892`)**, and 2-sheet Excel (`03/TNDN` + `Bảng kê B4`).
- Upgrade **Household Business (HKD 2026 — Bỏ thuế khoán)** to full **Form `01/CNKD` (TT 40/2021)** across all 4 sector groups (`[28]`–`[32]`, auto-splitting multi-sector `S1-DT-*` ledger lines), embedded **Appendix `01-2/BK-HĐKD`** operating expense schedule, live **500M VND annual exempt threshold** & **1B VND NĐ 70/2025 mandatory POS/cash-register e-invoice** progress bars, **HTKK XML (`01_CNKD_*.xml`, `maTKhai=473`)**, and 3-sheet HKD Excel workbook (`S1-HKD` + `S2-HKD` + `01/CNKD`).
- Add **3-Way GDT E-Invoice Portal ↔ Ledger Reconciliation** (inspired by Bizzi / MISA): reconcile live GDT Portal queries or uploaded GDT Excel/CSV exports against local T-Tax books to catch missing invoices on either side, amount/VAT discrepancies, and cancelled/replaced/adjusted GDT invoice statuses (`tthai=4/5/6`), with full Excel diff export.
- Upgrade **Bank Reconciliation & Tax Risk Audit**: add 1-to-N batch payment detection (single bank movement matching 2–3 vendor invoices), Vietnam bank narrative intent classifier (bank fees, deposit interest, tax payment, payroll, cash transfer), 1-click **Auto-Confirm High-Confidence Matches (≥85%)** with lock-date enforcement, Bank Reconciliation Statement Excel export, plus 3 new deep tax audit rules (`SAME_DAY_SPLIT_CASH_VIOLATION` per Art. 26 Decree 181/2025, `VAT_RATE_ARITHMETIC_MISMATCH`, `FUTURE_DOCUMENT_DATE`).
- Upgrade **`@t-tax/mcp` to v0.3.0** (20 built-in tools, 9 resources, 6 workflow prompts) adding `ttax_get_cit_declaration_03`, `ttax_get_hkd_declaration_01_cnkd`, resources `ttax://reports/cit-declaration-03` & `ttax://reports/hkd-declaration-01-cnkd`, prompt `cit_03_finalization_review`, and wire both tools into T-Tax AI Copilot & Desktop/Web parity.

## 0.2.0 — 2026-12-04

- Add complete Vietnam VAS Financial Statements (`B02-DN`/`B02-DNN` Income Statement & `B01-DN`/`B01a-DNN` Balance Sheet) supporting `TT99_2025`, `TT200_2014`, `TT133_2016`, and `HKD_2026` with live Gross/Net margins, automatic Assets = Liabilities + Equity reconciliation, and multi-sheet Excel export (`B02-DN` + `B01-DN` + `CĐTK`).
- Add one-click Period-End 911 Closing Entries (`postPeriodClosingEntry`) with optional 20% CIT accrual (`821`/`3334`), lock-date enforcement, and pre-closing P&L preservation so `B02-DN` remains accurate after closing.
- Add live official Vietnam VAT Return Form `01/GTGT` (TT 80/2021 boxes `[21]`–`[43]`, 8% VAT reduction tracking, editable prior-period carry-forward `[22]`) with direct **HTKK XML (`01_GTGT_*.xml`)** export and General Journal (`S03a-DN`) Excel export.
- Upgrade `@t-tax/mcp` to v0.2.0 with 18 built-in tools (`ttax_get_financial_statements`, `ttax_get_vat_declaration_01`) + `ttax://reports/financial-statements` resource and wire them into T-Tax AI Copilot.
- Optimize SQLite & React performance: rewrite `getTrialBalance` to SQL-level `GROUP BY` aggregation with composite indexes, eliminate redundant 5-query refetches on `AccountingPage` tab/row interactions, and fix `App` global drag-drop listener churn.
- Align UI design tokens & wordmark to Option 01 Cupertino Liquid Monolith (Finance Emerald Studio `#10B981`/`#059669`, Smoked Obsidian / Pearl Glass, WCAG AA >= 4.5:1 contrast, `line-height: 1.5` Vietnamese diacritic safety, `⌘,` Settings shortcut) and harden HTML escaping in outgoing invoice rendering + parameterized FTS refresh.

## 0.1.1 — 2026-12-02

- Preserve all workspace tables in validated v2 backups, support v1 restore, prevent vault traversal/symlinks and isolate staged files with rollback.
- Enforce accounting locks across transaction, journal, bank matching, opening balance, asset and MCP writes; prevent repeated depreciation of past periods.
- Correct TT133 chart definitions, add depreciation/TT99 accounts, repair existing catalogs without overwriting custom definitions, and unify date-based non-cash thresholds with explicit overrides.
- Verify seller and tax-authority XML signatures independently, bind each certificate/reference to its signature, flag seller identity/expiry issues and stop treating issuer names as trusted CA proof.
- Fix live MCP token rotation, strict IPv6 Host/Origin checks, encrypted desktop token persistence, optional Web token sessions and masked provider secret round trips.
- Isolate external SVG/HTML/XML previews, align Web exports with Desktop, virtualize remaining large lists and add document pan/zoom/rotation and triage shortcuts.
- Add PDF/image text and Markdown conversion with native PDF text, page-wise OCR, downloads/copy, cancellation, bounded retries/deadlines and untrusted-document boundaries.
- Remove the silent 500-result FTS cap, keep accurate totals and stable pagination, and avoid repeated attachment reads for Excel exports.
- Prepare both CPU variants of optional native dependencies and verify Mach-O architecture in both packaged macOS apps.
