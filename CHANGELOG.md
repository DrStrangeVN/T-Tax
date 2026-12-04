# Changelog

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
