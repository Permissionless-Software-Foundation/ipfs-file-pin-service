# Changelog

Notable changes to `ipfs-file-pin-service`, newest first.

This file is written for two readers: an **operator** deciding whether an upgrade
needs work from them, and an **agent** answering "when did this change, and what
does it cost me?". Every released entry maps to a git tag plus the PR that
produced it. Dates are the tag's commit date, not an announcement date.

Each entry answers three questions:

- **What changed** -- the behaviour, the file, the flag.
- **Why** -- integrity, adoption, or a defect that was burning operators.
- **Operator impact** -- `migration`, `config`, `breaking`, or none. If an
  upgrade needs nothing from you, it says so.

Work that has merged but has no tag lives under **Unreleased**. Nothing here is
dated by guesswork; if a date can not be read from git, the entry says
"undated".

## Unreleased

### Changed -- production database is `ipfs-file-pin-service-prod` (migration)

**What changed:** the production database name in `config/env/production.js` and in
`production/docker/start-production.sh` is now `ipfs-file-pin-service-prod`. The README
Database table and the operator playbook name the same database, and the divergence between
the two files is gone.

**Why:** the config default said `ipfs-file-pin-prod` while the shipped
`start-production.sh` exported `ipfs-service-prod`, so a production run without `DBURL`
created a second, empty database next to the real one instead of failing loudly. Both names
are wrong for this service: `ipfs-service-prod` is inherited from `ipfs-service-provider`,
the repository this one is forked from, and sharing it means two different services pointing
at one database.

**Operator impact:** `migration`. If your node already runs with the old name, its data is
in that database and this release will look empty until it is moved. Dump, restore under the
new name, then start the service:

```bash
docker exec mongo-file-service mongodump --db ipfs-service-prod --archive --gzip > prod-db.gz
docker exec -i mongo-file-service mongorestore --archive --gzip \
  --nsFrom='ipfs-service-prod.*' --nsTo='ipfs-file-pin-service-prod.*' < prod-db.gz
```

Substitute `ipfs-file-pin-prod` for `ipfs-service-prod` if your host ran the config default
instead of the shipped script. Compare `db.getSiblingDB('<name>').pins.countDocuments()`
before and after, and keep the archive until the node has served a pin. No code or schema
change.

### Changed -- MongoDB image pinned to 8.0.40, kernel 6.19-7.0.13 startup check documented

**What changed:** `production/docker/docker-compose.yml` names `mongo:8.0.40` instead of the floating `mongo:8.0`, and `production/docker/README.md` gained a MongoDB section explaining the `id 12257600` "Linux kernel versions 6.19.0 through 7.0.13" startup failure.

**Why:** MongoDB releases 8.0.21+ refuse to start when they read a blocked kernel version ([SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)). Ubuntu keeps the release string at `X.Y.0`, so every 7.0 kernel reports `7.0.0` and looks blocked; 8.0.37+ read the real upstream version from `/proc/version_signature` instead (SERVER-131779). With a floating tag, a host that already holds `mongo:8.0` from before 8.0.37 never re-pulls it on `docker-compose up -d`, so the container fails with `restart: always` and the operator sees only a restart loop. Pinning makes the version visible in review, and the README turns the error message into a two-command fix plus the `GLIBC_TUNABLES=glibc.pthread.rseq=1` fallback for hosts whose kernel really is unfixed.

**Operator impact:** `config` -- none required if your MongoDB container is already running. If it is crash-looping with that message, `docker-compose pull mongo-file-service && docker-compose up -d --force-recreate mongo-file-service`. The check runs before `mongod` opens the data directory, so the failed starts did not touch your database. No code, API, or schema change.

### Added -- `getPinByClaim` RPC + C1 claim-txid unique index (migration-only)

**What changed:** a `getPinByClaim` JSON-RPC case resolves a pin from its BCH
**claim** txid (an exact `claimTxid` match with the txid collation). PS010
claims name their payment in an OP_RETURN rather than spending it, so a claim
cannot be resolved through `vin[0]`.

Two things make that lookup deterministic rather than lucky:

- `processPinClaim()` now refuses to mint a second row for a claim txid that is
  already recorded (same CID -> idempotent retry, different CID -> soft reject
  `C1`), and answers a duplicate-key insert from a concurrent retry
  idempotently.
- `scripts/dedupe-claim-txid.js` (also `npm run dedupe:claim-txid`) dedupes
  existing duplicate `claimTxid` rows and then creates the case-insensitive
  unique partial index `claimTxid_unique_ci`. It is the claim-side companion to
  the v2.5.0 F9 payment migration: same safety model, same "migration-only,
  never declared in the schema" rule, but **not** the same keep policy (see
  below).

**Keep policy (differs from F9 on purpose):** claim-txid duplicates are the
same claim in different states (pending / awaiting-pin / pinned), so F9's
"earliest row wins" would keep `pending` and delete `pinned`, silently
downgrading a receipt while the chain still shows a real, paid claim. The
migration instead keeps strongest evidence first: `pinStatus`
(`pinned` > `awaiting-pin` > `pending` > `rejected`, derived by the same
`src/entities/pin-status.js` helper the API uses) -> `validClaim: true` ->
earliest `recordTime` -> `_id`. Every dropped duplicate is recorded in a
reconciliation artifact (`claimTxid`, `kept`, `dropped`, `differingFields`) in
a JSON-lines audit log written *before* the first delete; the dry run counts
them. Two `pinned` rows for one claim txid with **different CIDs** are an
integrity finding, not a duplicate: the script prints a FINDING block and
`--apply` refuses to run (no deletes, no index) until a human resolves it.

**Why:** a claim retry submits the same on-chain claim txid twice, so two rows
can carry the same `claimTxid` (e.g. pending vs pinned). `findOne({claimTxid})`
without a unique index is non-deterministic; on-chain uniqueness is not a
substitute for a database invariant.

**Operator impact:** `migration` (optional until the lookup is load-bearing).
The new index is **not** declared in the Mongoose schema - mongoose `autoIndex`
on a dirty DB would break startup, and a schema-declared non-unique index would
collide with the migration's index. Run the dry run against a staging copy of
the production dump first; see `dev-docs/claim-txid-dedupe-migration.md`. Keep
the reconciliation log (`--audit-log`, default
`./claim-txid-dedupe-audit.jsonl`) with the release artifacts - it is the only
record of which duplicate row was dropped and why. The F9 payment
index/migration is untouched (`proofOfBurnTxid_unique_ci` and
`claimTxid_unique_ci` have distinct names and do not collide).

### Added -- `GET /ipfs/pin-by-payment/:txid` (PR #92, pending merge)

**What changed:** a public, read-only verifiability route. Given the BCH
**payment** txid of a pin claim it returns a projected document:
`schemaVersion: 1`, `paymentTxid` / `proofOfBurnTxid`, `cid`, `filename`,
`claimTxid`, `pinStatus` (`pinned` | `awaiting-pin` | `pending` | `rejected`),
`validClaim`, `dataPinned`, `satsPaid` / `paid`, `payoutAddress`, `paymentKind`,
`fileSize`, `recordTime` / `recordedAt`, `downloadLink`, `viewLink`, plus the
registry provenance fields (`registryTxid`, `epochValidFromHeight`,
`epochSatsPerMb`) when the record has them.

- `422` for a missing or non-64-hex txid (input is trimmed and lowercased first,
  so a pasted uppercase txid resolves).
- `404` when no record carries that payment txid. Superseded payment txids in
  `pobTxids` are deliberately **not** searched: that field is unindexed.
- The lookup uses `proofOfBurnTxid` with the same collation as the v2.5.0 unique
  index, so it rides the index instead of scanning the collection.
- A matching JSON-RPC case `getPinByPayment` ships with it, for the consumer
  relay.
- Raw `pobTxDetails` / `claimTxDetails`, `downloadTries`, `lastDownloadAttempt`,
  `nextRetryAt`, `claimTxids`, `pobTxids` and `tokensBurned` are never returned.

**Why:** a consumer (or an agent) can confirm "this payment produced this pin"
from the pin-service itself, instead of trusting a UI or an indexer.

**Operator impact:** none until it is deployed -- the route and RPC case are
purely additive. Two deployment notes:

1. Upgrade the **provider** (this service) before the consumer relay starts
   routing to it. On an older provider the RPC switch does not know
   `getPinByPayment` and the consumer surfaces **502**, not 404.
2. The indexed lookup depends on the v2.5.0 dedupe migration. Without the index
   the route is still correct, just slower (collection scan).

### Ecosystem note -- consumer relay and SPA tx view (other repos)

The consumer's JSON `/tx/<txid>` verifiability endpoint and the explorer SPA page
that renders it are shipped from their own repositories; they are not part of
this changelog. They depend on the route above existing on the provider, which is
why the pin-by-payment route is listed here.

### Not yet shipped

- **Council authorisation for registry epochs (PS009 v2).** The registry still
  trusts the interim single `POOL_REGISTRY_CONTROLLER`. The long-term n-of-m
  council check has a single marked TODO hook in
  `src/adapters/pool-registry.js` (`_isAuthorised`) and no implementation yet.

## v2.5.0 -- 2026-12-04

### Added -- F9 second layer: dedupe + case-insensitive unique index (PR #89, `85aeefe`)

**What changed:** `scripts/dedupe-proof-of-burn.js` (also
`npm run dedupe:proof-of-burn`). It deduplicates existing pin records that share
a `proofOfBurnTxid` (grouping is case-insensitive and trimmed) and then creates
the index `proofOfBurnTxid_unique_ci` (unique, `collation.strength: 2`,
`partialFilterExpression: { proofOfBurnTxid: { $type: 'string' } }`).

It is **not** run automatically and nothing in the boot path calls it. Dry run is
the default; writing needs `--apply`, and production also needs
`--confirm-prod`.

**Why:** PR #88 enforces "one payment = one pin" in application code, which can
be bypassed by a race or a direct DB write. The unique index is the enforcement
layer that can not be bypassed. It was split into a migration because existing
deployments (the public cb09 node, the cb01 Cash Box) may still hold duplicates
from an earlier free-pin bug, and a unique index on a dirty collection either
fails to build or (via mongoose `autoIndex`) breaks startup.

**Operator impact:** `migration` -- required, once, before you trust F9.
Runbook: [dev-docs/proof-of-burn-dedupe-migration.md](./dev-docs/proof-of-burn-dedupe-migration.md).
Take a `mongodump` first, dry-run against a staging copy, review the
`WARNING` / `pinnedDeletes` lines, then `--apply --confirm-prod`. Deletions are
not reversible; re-running is idempotent. The index is migration-only by design:
do not declare an index on `proofOfBurnTxid` in the mongoose model, or the next
`--apply` stops on a conflict.

### Docs -- F9 failure-code row corrected (PR #90, `3a508c1`; merged 2026-12-04, after the v2.5.0 tag)

**What changed:** `dev-docs/pin-claim-processing.md` no longer lists F9 as
"not applicable yet"; it documents the shipped one-claim-per-payment behaviour and
notes that the unique index is enforced by the migration.

**Operator impact:** none (documentation only, no code contained in this merge).

## v2.4.2 -- 2026-12-03

### Fixed -- one payment txid may back only one pin claim (F9, PR #88, `07d5133`)

**What changed:** at claim time, a payment `proofOfBurnTxid` that is already
attached to a **different** CID is soft-rejected:

```
{ success: false, details: "F9: Payment TX <txid> is already claimed by CID <cid>. ..." }
```

The lookup is exact first, then case-insensitive (`$regex` with `i`), so
re-casing a public txid does not dodge it. Re-claiming or renewing the **same**
CID with the same payment txid still works.

**Why:** a BCH payment is public. Before F9, anyone could copy a payment txid
from a block explorer, point a new claim at a different CID, and get a free pin
-- the payment really did pay the payout address and the claim OP_RETURN really
did name that txid. F9 closes that.

**Operator impact:** no migration in this release, but expect behaviour change:
claims that reuse another CID's payment txid now fail. Records already
duplicated in the DB are untouched by this PR -- the cleanup and the database
index arrive in v2.5.0. Deploy this before running that migration.

## v2.4.1 -- 2026-12-03

### Fixed -- `getPinStatus` JSON-RPC returned empty for every pin (PR #87, `f6c78e1`)

**What changed:** the RPC case converts the Mongoose document with `toObject()`
before serialising it, instead of shipping the document object over JSON-RPC.

**Why:** the doc's fields were lost in serialisation, so the consumer's pin-op
proxy saw an empty record for pins that existed.

**Operator impact:** none beyond upgrading; needed for consumers that proxy
`getPinStatus`.

## v2.4.0 -- 2026-12-03

### Added -- JSON-RPC `getPaymentAddress` and `getPinStatus` (PR #86, `95a905a`)

**What changed:** the `file-pin` JSON-RPC router gains two cases so the consumer
pin-op proxy can read the payment address and pin status over IPFS instead of
needing a direct HTTP path to the provider.

**Why:** the consumer (relay) may only be able to reach a provider over
libp2p/JSON-RPC, not over a direct REST connection.

**Operator impact:** providers must run **>= v2.4.0** for those consumer routes.
On an older provider the RPC switch falls through and the consumer reports
**502**. No config change.

## v2.3.0 -- 2026-12-02

### Added -- opt-in pool registry: PSP1 epochs + claim-height validation (PR #85)

This is PS010 infra-changes deliverable #4 (pin-service side). Summary:

- `src/adapters/pool-registry.js` mirrors PSP1 announcements from the interim
  controller address into the `pool-registry` Mongo collection. Decoding is
  imported from `psffpp-payments` (git dependency pinned to `575e2a9`); this
  repo does not reimplement the codec.
- Auth (interim, PS010 §4.2): only the **first input's prevout** may authorise
  an announcement, proved by fetching that parent TX and comparing its locking
  script with the P2PKH script built from the configured controller.
- Chain rule: candidates are walked forward from the accepted tip via
  `prevRegistryTxid`, so two announcements mined in the same block still resolve
  deterministically. A tip with two children is a fork: one child wins, the rest
  are logged and rejected. `validFromHeight` must be monotonic and may not be
  below the announcement's own height.
- Claims are validated against the epoch active at the **claim's block height**
  (`[H_i, H_{i+1})`), so historical claims stay valid after a rotation. The
  epoch facts resolved at intake are persisted on the pin record
  (`registryTxid`, `epochValidFromHeight`, `epochSatsPerMb`), and the retry path
  never re-prices an accepted claim.
- Staleness is bounded: past `poolRegistryMaxStalenessMs` (default 3 sync
  intervals) validation fails closed with F10.
- Registry is **mainnet-only** and fails closed: a non-`bitcoincash:` controller,
  pool address or payout address is refused (startup refusal for the
  controller), never silently replaced by the static Phase-1 config.

New config (all optional; `POOL_REGISTRY_CONTROLLER` present = registry mode):
`POOL_REGISTRY_CONTROLLER`, `POOL_REGISTRY_SYNC_MS` (default `300000`),
`POOL_REGISTRY_MAX_STALENESS_MS`, `POOL_REGISTRY_HISTORY_FROM` (default `0`),
`POOL_REGISTRY_SEED_ADDRESS` / `POOL_REGISTRY_SEED_VALID_FROM` /
`POOL_REGISTRY_SEED_SATS_PER_MB` (all-or-nothing), and
`ACCEPT_BCH_POOL_PAYMENT` (default `true`).

New endpoints: `GET /ipfs/pool-registry` (ops view: `lastSyncAt`,
`lastSyncOk`, `lastError`, `maxStalenessMs`, `epochs[]` oldest first, each with
`isSeed`), and `GET /ipfs/payment-address` now returns
`{ address, satsPerMb, validFromHeight, registryTxid }` in registry mode
(`503` whenever no usable epoch resolves). `POST /ipfs/pin-claim` wire format is
unchanged.

**Why:** adoption. One operator with one payout address is a single point of
failure and a single pricing decision. Rotatable pool addresses with an
on-chain, auditable epoch history let several operators serve the same protocol
without a central API being the source of truth.

**Operator impact:** `config`, opt-in only. Leaving `POOL_REGISTRY_CONTROLLER`
unset changes nothing -- `PAYOUT_ADDRESS` + `SATS_PER_MB` stay the only source of
truth. Enabling it requires a controller address you control (startup refuses
non-mainnet) and at least one on-chain epoch; the seed epoch is a bootstrap
placeholder that the first successful sync deletes. See
[dev-docs/OPERATOR-PLAYBOOK.md](./dev-docs/OPERATOR-PLAYBOOK.md) for the
end-to-end operator flow.

### Also first carried by this tag (merged 2026-11-26 .. 2026-11-30, no tag of their own)

These merged after v2.0.3 and before the registry PR; `git tag --contains` shows
v2.3.0 as the first tag that includes them.

- **`BOOTSTRAP_SERVERS`** (PR #79) -- comma-delimited multiaddrs replacing
  helia-coord's hard-coded `DEFAULT_BOOTSTRAP_PEERS`; `STARTUP_PEERS` stays as a
  legacy alias. Unset/blank keeps the old defaults. A malformed entry throws at
  startup. Operator impact: `config`, useful when the public relays are
  unreachable from your network.
- **helia-coord 2.1.0 + `ANNOUNCE_MULTIADDRS`** (PR #80) -- lets a node behind a
  NAT, firewall or wireguard proxy publish addresses that are actually
  reachable, instead of only `p2p-circuit` ones. Read directly by helia-coord,
  so there is no config key in this repo; it only has to be in the process
  environment. Operator impact: `config`, strongly recommended behind a proxy.
- **libp2p dependency pin** (PR #81) -- pins `@libp2p/utils` 6.7.1 and dedupes
  `@multiformats/multiaddr`, fixing relay/dial breakage. Operator impact: none,
  upgrade only.
- **Optional Lighthouse mirror** (PR #82, refined by #83) -- with
  `LIGHTHOUSE_API_KEY` set, every successful local pin is also uploaded to
  Lighthouse (single-file, CIDv1, `raw-leaves`, no wrapping directory) and
  verified with a gateway `HEAD` before success is recorded. Failures are
  warnings recorded in `lighthouseStatus` and never fail or roll back the local
  pin. Operator impact: `config` only; unset means no HTTP call at all.
- **Relay / claim honesty fixes** (PR #84) -- `pinClaim` over JSON-RPC now
  returns `processPinClaim()`'s real verdict (`success: false`, status 422, plus
  `details`) instead of silently succeeding; txid shape checks run before the
  3-second propagation sleep; the claim's OP_RETURN field 2 must decode to the
  presented payment txid (no splicing a payment into another claim); adopting a
  fresh payment for an unvalidated pin archives the prior txid in `pobTxids`.
  Operator impact: none to configure, but clients that treated a soft rejection
  as success will now see the rejection.

## v2.0.3 -- 2026-11-25

### Changed -- MongoDB 8.0 in production (PR #78)

**What changed:** `production/docker/docker-compose.yml` runs `mongo:8.0`
instead of `mongo:4.2.0`.

**Why:** mongoose 9.13.1 resolves MongoDB Node.js driver 7.9.1, which refuses
servers older than MongoDB 4.4 (wire protocol 9). A freshly built 4.2 container
crash-loops on connect and never binds `:5031`.

**Operator impact:** `migration` for existing deployments. MongoDB 8.0 will not
start on a 4.2 data directory -- take a `mongodump` and restore into the new
MongoDB before switching the container over.

## v2.0.2 -- 2026-11-25

### Changed -- production dependency hardening, mongoose 9 (PR #77)

**What changed:** production dependency audit (critical 10 -> 0): mongoose
9.13.1 (with the `remove` -> `deleteOne` and `preSave` middleware changes it
required), minimal-slp-wallet 7.1.7, axios 1.21.1, koa 2.16.4, koa2-ratelimit
1.1.3, jsonwebtoken 9.0.3, koa-body 8.0.1, nodemailer 10.6.1, koa-passport
6.0.0, psffpp pinned at 1.4.1, plus npm `overrides` for transitive packages.

**Why:** unpatched criticals in the production image, and mongoose 9 was needed
before the next deploy.

**Operator impact:** none to configure; see v2.0.3 for the MongoDB version this
requires.

## v2.0.1 -- 2026-11-24

### Fixed -- 546-sat dust floor in the fee schedule (PR #76)

**What changed:** `requiredSats()` now returns
`max(metered, 100 KB floor, 546)`, and the accepted minimum is dust-bounded too.

**Why:** at the production rate the 100 KB floor is `ceil(satsPerMb / 10)` --
about 509 sats at 5084 sats/MB -- which is below BCH's 546-sat dust limit.
Small-file payments were rejected by the network at broadcast (`dust (code 64)`)
and could never be pinned.

**Operator impact:** none to configure. Clients are unaffected because they call
the same helper; a client that hardcodes its own floor must use >= 546.

## v2.0.0 -- 2026-11-23

### Changed -- PS010 v2.0.0: BCH-only pin payments (**breaking**, PR #72)

**What changed:** the PSF-token proof-of-burn path is gone. There is no PS009
write-price lookup, no token fallback price and no mode flag. A pin claim is
validated as a BCH payment to the configured payout address:

- the claim's `proofOfBurnTxid` field carries the **payment txid** (field name
  retained for wire/DB compatibility, PS010 §5.2/§7.5);
- the amount must satisfy `requiredSats()` for the file size (100 KB floor,
  98% tolerance);
- validation is mainnet-only; `PAYOUT_ADDRESS` must be a `bitcoincash:`
  address.

Config: `PAYOUT_ADDRESS` and `SATS_PER_MB` are the only price/address inputs.
`SATS_PER_MB` has no default and fails closed when unset; `PAYOUT_ADDRESS` still
falls back to the PSF pinning address compiled into `config/env/common.js`, so
set your own explicitly. `ACCEPT_BCH_PAYMENT=false` stops claim intake entirely.
`GET /ipfs/payment-address` publishes `{ address, satsPerMb }`.

**Why:** the token path tied pin pricing to a token market and a PS009 price
history. A direct BCH payment is one input, one output, and one price the
operator controls.

**Operator impact:** `breaking` + `config`. Upgrading without a `SATS_PER_MB`
rejects every claim (F7) and makes `GET /ipfs/payment-address` answer 503; without
your own `PAYOUT_ADDRESS` you keep serving the PSF address compiled into the
config. v1.0.0 (token-burn) claims are no longer validated at all: clients must
pay BCH and put the payment txid in claim field 2. See
[dev-docs/pin-claim-processing.md](./dev-docs/pin-claim-processing.md).

## Note on version numbers and tags

Releases before 2026-11-23 in this repository belong to the earlier
(pre-PS010-v2) line inherited from the project's upstream history, and their tags
(`v2.0.4` .. `v2.2.14`, 2021-2022) are still present in the same tag namespace.
The 2026 PS010 v2 line restarts at `v2.0.0` (2026-11-23) and resumes numbering at
`v2.3.0` (2026-12-02) rather than `v2.1.0`, because those older tags are still
resolvable from `master`.

Practical rule: read this changelog by **date**, and treat a `v2.x.y` tag dated
2021 or 2022 as pre-fork history, not as a release of the PS010 v2 stack.
