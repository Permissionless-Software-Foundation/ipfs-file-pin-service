# Payment-txid dedupe + unique index (PS010 F9)

Operator runbook for `scripts/dedupe-proof-of-burn.js`.

## Why this exists

PR #88 (commit `07d5133`) added the F9 soft-reject: at claim time a payment
`proofOfBurnTxid` that is reused for a **different** CID is rejected
case-insensitively, while a same-CID re-claim / renewal still works. It
deliberately did **not** add a unique DB index, because existing deployments
(the public cb09 node and the cb01 Cash Box) may still hold duplicate pin
records produced by an earlier free-pin bug, where one public payment txid
backed many CIDs. A unique index on a dirty collection does not fail
gracefully: it either errors at build time or (if declared through mongoose
`autoIndex`) breaks service startup.

This migration is the second half of F9:

1. dedupe the existing duplicate records, then
2. create a case-insensitive unique index on `proofOfBurnTxid`.

**The script is not run automatically. Nothing in the app or the boot path
calls it.** Execution is devops-only, after F9 is deployed and tested.

## Keep policy

For each duplicate `proofOfBurnTxid` group (grouping is case-insensitive and
trimmed, matching F9):

1. **Earliest creation time wins.** Ordering uses, in order:
   `createdAt` -> `recordTime` -> the ObjectId timestamp. The Pin schema
   (`src/adapters/localdb/models/pins.js`) declares no timestamps, so
   `recordTime` (ms epoch, written by `src/entities/pin.js`) or the ObjectId is
   the normal case. Records with no resolvable time sort last.
2. **Tie-break on proven work:** `dataPinned === true` > `validClaim === true` >
   neither.
3. **Final deterministic tie-break on `_id`**, so repeated runs agree.

Consequence worth knowing: the createdAt-first rule beats pinned-ness, so a
newer `dataPinned: true` record can be the one that is deleted while an older
unpinned record survives. The dry run prints a `WARNING` line and a
`pinnedDeletes` count for exactly those groups. The IPFS/Helia pin itself is
untouched - only the DB row goes away - but the surviving row then makes no
claim about the bytes being pinned. Review that list before applying.

## Usage

Dry run (default; prints every group, writes nothing):

```bash
SVC_ENV=prod DBURL='mongodb://user:pass@host:27017/ipfs-file-pin-prod' \
  node scripts/dedupe-proof-of-burn.js
```

Apply (dedupe, then create the index):

```bash
SVC_ENV=prod DBURL='mongodb://user:pass@host:27017/ipfs-file-pin-prod' \
  node scripts/dedupe-proof-of-burn.js --apply --confirm-prod
```

Flags: `--apply`, `--confirm-prod`, `--dburi <uri>`, `--collection <name>`,
`--help`. Equivalent npm script: `npm run dedupe:proof-of-burn -- --apply ...`.

Recommended order: take a `mongodump` first, run the dry run against a **staging
copy** of the production dump, review the groups, then run `--apply` against
production. Deletions are not reversible; re-running the script is idempotent
(it will simply find no duplicate groups and an existing index).

**On a brand-new node** (fresh database, no imported records yet) the
`--apply` run is the index-creation step: it finds no duplicate groups, deletes
nothing, and builds `proofOfBurnTxid_unique_ci`. Run the dry run first all the
same -- if old records are imported later, the dry run is what shows the
`WARNING` / `pinnedDeletes` groups before any delete happens.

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
  blank-string `proofOfBurnTxid`, the run stops (see "Caveats").
- If a different index on `proofOfBurnTxid` already exists, the script refuses
  instead of silently dropping it. Drop it manually and re-run.

## The index

```js
{
  key: { proofOfBurnTxid: 1 },
  name: 'proofOfBurnTxid_unique_ci',
  unique: true,
  collation: { locale: 'en', strength: 2 },
  partialFilterExpression: { proofOfBurnTxid: { $type: 'string' } }
}
```

- `collation.strength: 2` is case-insensitive and matches F9's
  `{ $regex: '^<txid>$', $options: 'i' }` comparison, without folding
  unrelated characters together.
- `partialFilterExpression` is required: a plain unique index treats every
  missing/`null` value as the same value, so it would refuse to build on any
  collection holding more than one legacy record without a payment txid. The
  partial index also leaves those records out of the uniqueness rule entirely.
- The index is **migration-only**. Do not declare it (or any other index) on
  `proofOfBurnTxid` in `src/adapters/localdb/models/pins.js`: mongoose
  `autoIndex` would try to build a unique index during startup on a dirty DB,
  and a plain non-unique `proofOfBurnTxid_1` index would collide with this
  migration's index and make every `--apply` run stop with a conflict error.

### Verification

```js
db.pins.getIndexes()                       // expect proofOfBurnTxid_unique_ci
db.pins.aggregate([
  { $match: { proofOfBurnTxid: { $type: 'string' } } },
  { $group: { _id: { $toLower: '$proofOfBurnTxid' }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } }
])                                         // expect no rows
```

## Caveats

- **Blank txids.** Grouping trims whitespace but the index does not, and the
  partial index includes `''`. Two blank-string records would make index
  creation fail after the deletes had already run, so `--apply` refuses the
  whole run when any blank-string `proofOfBurnTxid` exists. Clean those rows up
  manually first.
- **Whitespace-padded txids** (`' aa.. '` vs `'aa..'`) are deduped together but
  would not collide in the index. F9's shape check requires a 64-char hex txid,
  so this should not exist in practice.
- **Case-insensitive index, case-sensitive queries.** The unique index enforces
  uniqueness, but a query only uses it as an index when it specifies the same
  collation. F9's `$regex` / `$options: 'i'` lookup cannot use it for an index
  scan. That is a performance note only, not a correctness one - after this
  migration there is at most one record per txid (modulo case), so F9's exact
  lookup finds it.
- **`proofOfBurnTxid` is a frozen key name.** It holds the BCH payment txid
  (PS010 §5.2/§7.5); the name is retained for wire and DB compatibility.
- `dev-docs/pin-claim-processing.md` still lists F9 as "not applicable yet
  (council/PS009 registry auth is a TODO)" in its failure-code table, while the
  code already uses F9 for payment-txid reuse. That table needs a separate
  decision/update; this runbook follows the implemented behaviour.
