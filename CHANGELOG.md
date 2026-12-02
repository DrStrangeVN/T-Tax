# Changelog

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
