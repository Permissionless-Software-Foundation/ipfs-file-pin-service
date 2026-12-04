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
calls it.** Execution is devops-only, after F9 is deployed and tested - and, in
particular, only after the release carrying the E11000 -> F9 mapping is running
in front of the collection being indexed (see "Operations sequence").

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

## After `--apply`: Helia pins outlive deleted rows

Deleting a `pinnedDeletes` record does **not** unpin the CID from Helia. The
bytes stay in the blockstore and continue to be served (the gateway/download
path still reads them when the bytes are reachable), but
`/ipfs/pin-status/:cid` and the JSON-RPC `getPinStatus` return no document /
404 because the DB row is gone. This is acceptable: a later paid claim for the
same CID re-registers it, and the new record re-enters the validation/pin path.

**Keep the `pinnedDeletes` list.** Do not treat it as a throwaway warning and
do not discard the dry-run/apply output after the migration. Those CIDs have
on-chain claim history but no DB row afterwards, so the list is the only
reconciliation artifact for "claimed on chain, row deleted by F9". Store it
with the migration record (ticket, run log, or the ops notes). The 404s are
expected state, not evidence that the migration went wrong.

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

## Operations sequence

Run these steps **in this order**. The order is load-bearing, not a preference:
the release that maps E11000 to F9 (`processPinClaim()` /
`isDuplicateKeyError()`) must already be live when the unique index appears.
If the index is built first, there is a window in which a concurrent second
claim for the same payment txid passes the read pre-check and its insert then
fails on the index - and the running code, not yet holding the mapping, hands
the client the raw Mongo duplicate-key error as a 500 instead of the F9 soft
rejection. Deploy first, build the index second.

1. **Dump (snapshot/backup).** `mongodump` the production database and keep the
   dump with the migration record. Restore it into a **staging copy** for the
   dry run; the dump is also the only rollback path for the deletes.
2. **Deploy the app code.** Ship the release that contains the E11000 -> F9
   mapping and the payment-txid normalization to every writer in front of the
   collection. Confirm the deployed build is what is actually running (old
   processes drained, not just pods replaced) before continuing.
3. **Dry run (audit).** Run the script with no flags against the staging copy of
   the production dump: review every duplicate group, and specifically the
   `pinnedDeletes` warnings. Do not proceed until that list has been read.
   - **Pre-apply verification (one line, do not skip):** verify the running
     service returns the F9 soft rejection on duplicate-key (code 11000) before
     building the index - e.g. re-claim a payment txid already claimed by a
     different CID and expect the F9 error, not a 500 or a raw Mongo error.
     This is the check that proves step 2 is complete and the window is closed.
4. **Apply (dedupe + build index).** Run `--apply --confirm-prod` against
   production. It deletes the losing duplicate rows and then creates
   `proofOfBurnTxid_unique_ci`.

Deletions are not reversible; re-running the script is idempotent (it will
simply find no duplicate groups and an existing index), so an interrupted apply
can be re-run rather than repaired by hand.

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

- `collation.strength: 2` is case-insensitive and matches F9's collated exact
  `findOne({ proofOfBurnTxid })` lookup, without folding unrelated characters
  together.
- `partialFilterExpression` is required: a plain unique index treats every
  missing/`null` value as the same value, so it would refuse to build on any
  collection holding more than one legacy record without a payment txid. The
  partial index also leaves those records out of the uniqueness rule entirely.
- The index is **migration-only**. Do not declare it (or any other index) on
  `proofOfBurnTxid` in `src/adapters/localdb/models/pins.js`: mongoose
  `autoIndex` would try to build a unique index during startup on a dirty DB,
  and a plain non-unique `proofOfBurnTxid_1` index would collide with this
  migration's index and make every `--apply` run stop with a conflict error.

Once the index is live, the app is race-safe: `processPinClaim()` normalizes the
payment txid (`trim().toLowerCase()`) and keeps its pre-check as the first layer
for index-less deployments. Two concurrent claims for the same NEW payment both
pass that read; the store then rejects the second insert with E11000, which the
claim path converts into the same F9 soft rejection (different CID) or an
idempotent success (same CID). Clients never see the raw Mongo error. This is
only true of the release deployed in step 2 of the operations sequence: an older
build running against the new index returns the raw E11000 exactly when the
index is hottest, i.e. in the window right after it is created.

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
- **Case-insensitive index.** The unique index enforces uniqueness under
  en/strength-2 collation. F9's claim lookup sends the same collation on its
  exact `findOne`, so it is case-insensitive and can use the index once this
  migration creates it. Before the index exists the query is still correct
  (MongoDB applies the collation to the comparison); it is just a collection
  scan.
- **`proofOfBurnTxid` is a frozen key name.** It holds the BCH payment txid
  (PS010 §5.2/§7.5); the name is retained for wire and DB compatibility.
- `dev-docs/pin-claim-processing.md` still lists F9 as "not applicable yet
  (council/PS009 registry auth is a TODO)" in its failure-code table, while the
  code already uses F9 for payment-txid reuse. That table needs a separate
  decision/update; this runbook follows the implemented behaviour.
