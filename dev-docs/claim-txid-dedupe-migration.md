# Claim-txid dedupe + unique index (PS010 C1)

Operator runbook for `scripts/dedupe-claim-txid.js` - the claim-side companion
to `dev-docs/proof-of-burn-dedupe-migration.md` (the F9 payment migration).

## Why this exists

`getPinByClaim()` resolves a pin with `Pins.findOne({ claimTxid })`. A claim
retry submits the **same on-chain claim txid twice**, so two rows can carry the
same `claimTxid` (a pending row and a pinned row, or two rows for two CIDs).
Without a unique index that lookup is non-deterministic: MongoDB returns
whichever matching document it finds first.

The determinism therefore has to come from a **unique index**, not from the
assumption that claims are unique on-chain. This is exactly the problem the
payment side already solved for `proofOfBurnTxid` (F9): dedupe the duplicates
first, then create a case-insensitive **unique partial** index.

The app-side half of C1 is in `processPinClaim()`: before minting a row it
checks whether any row already carries the presented claim txid (same CID ->
idempotent retry, different CID -> soft reject), and a duplicate-key error from
the unique index is answered idempotently instead of failing the request.

This migration is the database-side half:

1. dedupe the existing duplicate claim-txid records, then
2. create a case-insensitive unique index on `claimTxid`.

**The script is not run automatically. Nothing in the app or the boot path
calls it.** Execution is devops-only, after the C1 claim guard is deployed and
tested. It does not touch the F9 payment migration: different field, different
index name (`claimTxid_unique_ci` vs `proofOfBurnTxid_unique_ci`), and neither
script drops an index it did not create.

## Keep policy

For each duplicate `claimTxid` group (grouping is case-insensitive and trimmed,
matching the C1 guard), **strongest evidence wins - earliest does not**. These
duplicates are the *same* claim at different points in its life
(`pending` / `awaiting-pin` / `pinned`), so the F9 payment rule would be exactly
backwards here: keeping the earliest row would keep `pending` and delete
`pinned`, and the receipt would silently downgrade from pinned to pending
forever while the chain still shows a real, paid claim.

Order of decision:

1. **`pinStatus`, strongest first:** `pinned` > `awaiting-pin` > `pending` >
   `rejected`. The status is derived by `src/entities/pin-status.js`
   (`derivePinStatus()`), the *same* function `_formatPinByPayment()` uses, so
   the migration cannot disagree with the API about what a row is.
   (`validClaim: false` -> `rejected` and wins over `dataPinned`;
   `validClaim: null`/undefined -> `pending`.)
2. **`validClaim === true` beats `false`/null.** For well-formed rows rule 1
   already separates them; this rule covers legacy rows whose `validClaim` is
   truthy but not literally `true`.
3. **Earliest creation time** - the truthful first sighting. Ordering uses, in
   order: `createdAt` -> `recordTime` -> the ObjectId timestamp. Records with
   no resolvable time sort last.
4. **Deterministic `_id` tie-break**, so repeated runs agree.

Consequence worth knowing: a `pinned` row is never dropped in favour of a
weaker row. A pinned row can only be dropped by another `pinned` row for the
same claim txid and the same CID; the dry run prints a `WARNING` line and a
`pinnedDeletes` count for those groups. The IPFS/Helia pin itself is untouched -
only the DB row goes away.

## Reconciliation artifact (the loser is never dropped silently)

`--apply` appends one JSON object per dropped duplicate to an audit log
**before the first delete** (a failed write aborts the run with nothing
deleted):

```json
{"claimTxid":"aa..","kept":{"_id":"..","pinStatus":"pinned","recordTime":1750000002000,"cid":"bafkrei..","validClaim":true,"dataPinned":true},"dropped":{"_id":"..","pinStatus":"pending","recordTime":1750000001000,"cid":"bafkrei..","validClaim":null,"dataPinned":false},"differingFields":["pinStatus","validClaim","dataPinned","recordTime"]}
```

- Path: `--audit-log <path>`, default `./claim-txid-dedupe-audit.jsonl`
  (relative to the working directory).
- The dry run prints `Reconciliation records: N (JSON lines -> <path>, written
  before the first delete)` and writes no file.
- The F9 payment migration has no artifact mechanism. A file was chosen over an
  extra collection so the migration writes nothing into the production database,
  and so the artifact can be archived with the release without a second
  backup.
- Keep this file. It is the only record of which duplicate row was dropped and
  which fields differed.

## Finding: two pinned rows, two CIDs

If a duplicate group holds **two or more rows with `pinStatus === 'pinned'`
whose CIDs differ** (compared case-insensitively), that is not a duplicate of
one claim - one claim txid cannot honestly back two files. The script will not
choose between them:

- the dry run prints a `FINDING` block with the txid, the row ids and the CIDs,
  and reports `Integrity findings (divergent pinned CIDs): N`;
- `--apply` **refuses the whole run**: nothing is deleted, no audit line is
  written and the unique index is not created.

There is deliberately no `--force`. Resolve the rows by hand (decide which pin
is real, fix or archive the other), then re-run. `getPinByClaim()` cannot be
served honestly from two pinned CIDs for one claim, and guessing is how a
verifiable receipt becomes a lie.

## Finding: malformed / legacy claim txid

The index's partial filter only checks `$type: 'string'`, so a truncated or
garbage `claimTxid` would be indexed. `getPinByClaim()` rejects anything that is
not exactly 64 hex characters with a 422 before it queries, so indexing over
such a value is wrong. The migration therefore treats it as a data finding:

- every claim txid that fails `/^[0-9a-f]{64}$/i` is listed in a prominent
  `MALFORMED CLAIM TXID` block (including a malformed singleton, which would
  still land in the partial index);
- a duplicate group containing one is **rejected**: no keeper is chosen, no row
  is deleted and no reconciliation record is written for that group;
- `--apply` **refuses the whole run** until an operator fixes the rows by hand.

This is not hidden by the partial filter and there is no override flag.

## Interrupted runs and the dedupe/index race

The script is safe to re-run. Every run re-derives the plan from the current
database state (nothing is cached), so a run killed between duplicate groups
simply sees the groups that are left, uses the same deterministic keep policy,
and writes no artifact for groups that are already clean.

Dedupe and index creation are not atomic. A live write can insert a duplicate
`claimTxid` after the deletes and before `createIndex`, so a duplicate-key
failure during the build is expected under load. The script then re-reads the
collection, runs one more dedupe pass with the same policy, and retries the
index build once. If the retry also fails with a duplicate key it deletes
nothing more, leaves the run visibly incomplete, and prints a `STOP` message
saying a live write raced the migration (with the deletion and artifact counts).
Re-run `--apply` after traffic settles.

## Usage

Dry run (default; prints every group, writes nothing):

```bash
SVC_ENV=prod DBURL='mongodb://user:pass@host:27017/ipfs-file-pin-prod' \
  node scripts/dedupe-claim-txid.js
```

Apply (write the audit artifact, dedupe, then create the index):

```bash
SVC_ENV=prod DBURL='mongodb://user:pass@host:27017/ipfs-file-pin-prod' \
  node scripts/dedupe-claim-txid.js --apply --confirm-prod \
  --audit-log /var/log/ipfs-file-pin/claim-txid-dedupe-audit.jsonl
```

Flags: `--apply`, `--confirm-prod`, `--dburi <uri>`, `--collection <name>`,
`--audit-log <path>`, `--help`. Equivalent npm script:
`npm run dedupe:claim-txid -- --apply ...`.

Recommended order: take a `mongodump` first, run the dry run against a **staging
copy** of the production dump, review the groups, then run `--apply` against
production. Deletions are not reversible; re-running the script is idempotent
(it will simply find no duplicate groups and an existing index). The audit log
is append-only, so a re-run after a partial failure adds lines rather than
replacing them - that is intended.

## Safety guards

- `SVC_ENV` must be set explicitly. Unset silently means the development
  config, and `SVC_ENV=production` is **not** a value `config/index.js`
  understands (it falls back to development) - both are refused.
- The connection string always comes from the repo config
  (`config/index.js` / `config/env/*.js`) or an explicit `--dburi`.
  `SVC_ENV=prod` refuses the hard-coded fallback connection string in
  `config/env/production.js`, so production can never be reached by accident:
  `DBURL` (or `--dburi`) must be explicit.
- `--apply` on production additionally requires `--confirm-prod`.
- Writing requires `--apply`. Without it the script only reads.
- Credentials are redacted in all output.
- Preflight refusals happen **before the first delete**: if any record carries a
  blank-string `claimTxid`, any claim txid is not 64-character hex, or any
  duplicate group is a divergent-pinned-CID finding, the run stops.
- If a different index on `claimTxid` already exists, the script refuses
  instead of silently dropping it. Drop it manually and re-run.

## The index

```js
{
  key: { claimTxid: 1 },
  name: 'claimTxid_unique_ci',
  unique: true,
  collation: { locale: 'en', strength: 2 },
  partialFilterExpression: { claimTxid: { $type: 'string' } }
}
```

- `collation.strength: 2` is case-insensitive and matches the C1 guard's
  case-insensitive comparison, without folding unrelated characters together.
  It is the same collation `getPinByClaim()` passes to its query
  (`TXID_COLLATION`).
- `partialFilterExpression` is required: a plain unique index treats every
  missing/`null` value as the same value, so it would refuse to build on any
  collection holding more than one legacy record without a claim txid. The
  partial index also leaves those records out of the uniqueness rule entirely.
- The index is **migration-only**. Do not declare it (or any other index) on
  `claimTxid` in `src/adapters/localdb/models/pins.js`: mongoose `autoIndex`
  would try to build a unique index during startup on a dirty DB, and a plain
  non-unique `claimTxid_1` index would collide with this migration's index and
  make every `--apply` run stop with a conflict error.

### Verification

```js
db.pins.getIndexes()                       // expect claimTxid_unique_ci
db.pins.aggregate([
  { $match: { claimTxid: { $type: 'string' } } },
  { $group: { _id: { $toLower: '$claimTxid' }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } }
])                                         // expect no rows
```

## Caveats

- **Blank txids.** Grouping trims whitespace but the index does not, and the
  partial index includes `''`. Two blank-string records would make index
  creation fail after the deletes had already run, so `--apply` refuses the
  whole run when any blank-string `claimTxid` exists. Clean those rows up
  manually first.
- **Whitespace-padded txids** (`' aa.. '` vs `'aa..'`). Grouping trims them,
  but the index does not, and the API rejects the padded value as malformed. The
  script therefore treats any stored claim txid that is not exactly 64 hex
  characters as a malformed data finding and refuses `--apply` until it is
  cleaned up (see above).
- **Case-insensitive index, case-sensitive queries.** The unique index enforces
  uniqueness, but a query only uses it as an index when it specifies the same
  collation. The C1 guard's `$regex` / `$options: 'i'` fallback cannot use it for
  an index scan. That is a performance note, not a correctness one - after this
  migration there is at most one record per claim txid (modulo case).
- **A leftover `claimTxid_1` index.** The earlier branch (`sam-get-pin-by-claim`,
  commit `69f38d2`) declared a non-unique collation index on `claimTxid` in the
  schema, so any database that was booted with that code (dev/test boxes, and
  possibly production if that branch shipped) now holds a `claimTxid_1` index
  that mongoose `autoIndex` created. The declaration has been removed, but
  mongoose never drops an index it created. `--apply` will refuse because of the
  conflict: drop it manually first with
  `db.pins.dropIndex('claimTxid_1')` and re-run. The dry run names it under
  `Unique index claimTxid_unique_ci: BLOCKED: ...`.
- **Renewals.** A renewal mints a NEW claim txid and updates the same row
  (`handleRenewal()`), so it is unaffected by this index. The superseded claim
  txid is archived in the `claimTxids` array, which `getPinByClaim()` does not
  search (by design), so it stays resolvable through `getPinByClaim()` only
  while it is the record's current `claimTxid`.
