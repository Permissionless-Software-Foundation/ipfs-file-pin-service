# Developer Documentation

This directory provides additional documentation for developers who run or fork this service.

## Documents

- [pin-claim-processing.md](./pin-claim-processing.md) — How a new Pin Claim is validated, stored, and pinned
- [periodic-pin-retry.md](./periodic-pin-retry.md) — Why the background pin retry loop exists and how it selects and retries downloads
- [proof-of-burn-dedupe-migration.md](./proof-of-burn-dedupe-migration.md) — Operator runbook for the F9 payment-txid dedupe + case-insensitive unique index migration
- [OPERATOR-PLAYBOOK.md](./OPERATOR-PLAYBOOK.md) — Stand up a node, run the F9 migration, operate Phase-1 static pinning, and optionally join the pool registry
- [known-issues.md](./known-issues.md) — Field-verified defects in pin recording and retry accounting, with evidence, reproduction, and fixes
