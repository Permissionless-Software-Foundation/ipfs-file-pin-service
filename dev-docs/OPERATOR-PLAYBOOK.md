# Operator Playbook

How to stand up your own `ipfs-file-pin-service` node, take pin payments, and --
optionally -- join the PS010 pool registry as a second operator.

**Audience:** an operator, not a first-time user. If you just want to pin a file,
use the `file-pin` skill / client instead; this document is about running the
service, validating claims, and publishing a registry epoch.

Two tiers, one code base:

| Tier | Source of truth | Config switch |
| --- | --- | --- |
| **Phase-1 static** (default) | `PAYOUT_ADDRESS` + `SATS_PER_MB` | *none* (registry unset) |
| **Opt-in pool registry** | PSP1 epoch active at the claim's block height | `POOL_REGISTRY_CONTROLLER` set |

**Mainnet only.** This service never operates on testnet or chipnet. Any
`bchtest:` / `bchreg:` payout address, pool address or controller is refused --
the payout address when serving, the controller at startup.

Companion documents:

- [../README.md](../README.md) -- installation, every environment variable, endpoints
- [pin-claim-processing.md](./pin-claim-processing.md) -- how a claim is validated
- [periodic-pin-retry.md](./periodic-pin-retry.md) -- the retry loop in detail
- [proof-of-burn-dedupe-migration.md](./proof-of-burn-dedupe-migration.md) -- the F9 migration runbook
- [../CHANGELOG.md](../CHANGELOG.md) -- what changed in each release and what it asks of you

---

## 1. Node setup

### 1.1 Requirements

- Node.js **^20.16.0**, npm **^10.8.1**
- MongoDB -- **8.0** as shipped in `production/docker/docker-compose.yml`.
  mongoose 9 refuses servers older than MongoDB 4.4; the README now carries the
  matching 4.4-floor / 8.0-shipped requirement.
- Docker **^24.0.7** + Docker Compose **^1.27.4** for the production deployment
- A BCH **mainnet** payout address you control

### 1.2 Clone and install (bare metal / development)

```bash
git clone https://github.com/Permissionless-Software-Foundation/ipfs-file-pin-service
cd ipfs-file-pin-service
./install-mongo.sh          # local MongoDB for dev; skip if you point DBURL elsewhere
npm install
```

`npm start` runs on `PORT` (default `5031`) against
`mongodb://localhost:27017/ipfs-file-pin-dev`.

### 1.3 Minimum environment

Set these before the first real claim.

| Variable | Why | Example |
| --- | --- | --- |
| `PAYOUT_ADDRESS` | The payout address served to clients and used for comparison | `bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr` |
| `SATS_PER_MB` | Price in satoshis per MB per year. There is no USD oracle; you keep it current | `5000` |
| `MNEMONIC` | 12-word BCH mnemonic for the node's keys and payment address | *operator secret* |
| `DOMAIN_NAME` | Base URL used in `downloadLink` / `viewLink` | `https://pin.example.com` |

`SATS_PER_MB` has **no default**. Unset means every claim is rejected with F7
and `GET /ipfs/payment-address` answers `503` -- fail closed, no fallback rate,
no oracle.

`PAYOUT_ADDRESS` does have one, and you should not rely on it: the PSF pinning
address (`bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr`) is compiled
into `config/env/common.js` and used when the variable is unset. Set your own, or
you are serving someone else's payout address.

Useful optional settings (full list in the README):

| Variable | When you want it |
| --- | --- |
| `ACCEPT_BCH_PAYMENT=false` | Stop claim intake entirely (payment-address 503, claims rejected) |
| `BOOTSTRAP_SERVERS` | Comma-delimited multiaddrs replacing helia-coord's default bootstrap peers. `STARTUP_PEERS` is a legacy alias |
| `ANNOUNCE_MULTIADDRS` | Your node is behind a NAT, firewall or wireguard proxy, so auto-detected addresses are unreachable |
| `LIGHTHOUSE_API_KEY` | Mirror every successful pin to Lighthouse so public gateways can serve it |
| `CONNECT_PREF=direct` | Host has a real ip4/ip6 address (default `cr` = circuit relay) |
| `WEB2_API` | Public REST URL announced to IPFS peers |

### 1.4 Production (Docker Compose)

```bash
cd production/docker
# edit start-production.sh: MNEMONIC, PAYOUT_ADDRESS, SATS_PER_MB, DBURL, ...
docker compose pull mongo-file-service
docker compose up -d
```

Two containers come up: `mongo-file-service` (host ports `5556` -> `27017`) and
`file-service` (`5031` REST, `4001` TCP, `4003` WS, `4005` WebRTC).

If `mongo-file-service` restarts forever, check `docker compose logs
mongo-file-service` before assuming a bad host. A fatal `id 12257600` line
about "Linux kernel versions 6.19.0 through 7.0.13" is the MongoDB rseq check
([SERVER-121912](https://jira.mongodb.org/browse/SERVER-121912)). On Ubuntu the
usual cause is a stale image and the `docker compose pull` above is the whole
fix. Read `uname -r`: if it carries a real patch level in 7.0.0-7.0.13 (Pop!_OS,
Debian, upstream kernels do), `mongod` is right and the kernel needs updating to
7.0.14+/7.1; if it is pinned at `X.Y.0` with no parseable
`/proc/version_signature`, the kernel is being misjudged and
`GLIBC_TUNABLES: glibc.pthread.rseq=1` on the mongo service is the fix (TCMalloc
drops to per-thread caches). See the MongoDB section of
[`production/docker/README.md`](../production/docker/README.md#mongodb) for the
three cases. `restart: always` turns this failure into silence, so the
logs are the only place it shows up.

`start-production.sh` ships with `PAYOUT_ADDRESS` and `SATS_PER_MB` commented
out, and it is mounted into the container -- edit it on the host, then recreate
the container so the change takes effect:

```bash
docker compose up -d --force-recreate file-service
docker compose logs -f file-service
```

Database URL: the production database name is `ipfs-file-pin-service-prod`, and
the shipped `start-production.sh` exports exactly that
(`DBURL=mongodb://172.17.0.1:5556/ipfs-file-pin-service-prod`).
`config/env/production.js` agrees, so the two can no longer diverge. Do not
reuse `ipfs-service-prod`: that name comes from `ipfs-service-provider`, which
this repository is forked from, and sharing it means two different services
writing one database. Port `5556` is the compose port; set `DBURL` in
`start-production.sh` if your MongoDB lives elsewhere. (The README's Database
table matches.)

### 1.5 Verify the node answers

```bash
curl -s -o /dev/null -w '%{http_code}\n' localhost:5031/          # 200 (API docs page)
curl -s localhost:5031/ipfs | head -c 400                          # ipfsId + multiAddrs
curl -s localhost:5031/ipfs/payment-address                        # { address, satsPerMb }
curl -s -X POST localhost:5031/ipfs/peers -H 'Content-Type: application/json' -d '{}'
```

`GET /ipfs/payment-address` is the single most useful health check: it proves
config is coherent (address parses as mainnet, rate > 0) *and* -- in registry
mode -- that an epoch resolves.

`GET /` needs the docs build (`npm run docs`). If it 404s, that is cosmetic; the
API is still up.

---

## 2. First boot and the one mandatory migration

### 2.1 Boot once

Start the service so the database exists and the collection is reachable. On an
empty database nothing needs migrating yet -- but the F9 index is still owed,
and will be owed again the moment you import old records.

### 2.2 Take a backup first

Deletions in the dedupe step are **not reversible**.

```bash
mongodump --uri="$DBURL" --archive=/backup/pin-$(date +%F).archive --gzip
```

### 2.3 Dry run (default)

`scripts/dedupe-proof-of-burn.js` refuses to guess its environment: `SVC_ENV`
must be set explicitly, and in production the connection string must be
explicit too.

```bash
SVC_ENV=prod DBURL='mongodb://user:pass@host:27017/ipfs-file-pin-service-prod' \
  node scripts/dedupe-proof-of-burn.js
```

Equivalent npm script:

```bash
SVC_ENV=prod DBURL='...' npm run dedupe:proof-of-burn
```

Read the output before going further:

- every duplicate `proofOfBurnTxid` group, with the surviving record marked;
- **`WARNING` lines and a `pinnedDeletes` count** where the delete target is a
  `dataPinned: true` row. The keep policy is *earliest creation time wins*, which
  beats pinned-ness, so an older unpinned row can survive while a newer pinned
  row is deleted. The bytes stay pinned in Helia; only the DB row goes away.
- preflight refusals (see 2.6) happen *before* the first delete.

Recommended order: dry run against a **staging copy** of the production dump,
review, then apply to production.

### 2.4 Apply

```bash
SVC_ENV=prod DBURL='...' \
  node scripts/dedupe-proof-of-burn.js --apply --confirm-prod
```

Flags: `--apply`, `--confirm-prod`, `--dburi <uri>`, `--collection <name>`,
`--help`.

**On a brand-new node with an empty database** there are no duplicates to
delete: `--apply` here simply creates the `proofOfBurnTxid_unique_ci` index
(the script reports `No duplicate payment txids found`, deletes nothing, and
then builds the index). That one `--apply` run is the whole obligation -- skip
nothing else. But do not skip the dry run first anyway: if records are ever
imported later, the dry run is what surfaces `WARNING` / `pinnedDeletes`
groups before anything is deleted.

### 2.5 Verify the index and the deletes

```js
db.pins.getIndexes()                       // expect proofOfBurnTxid_unique_ci
db.pins.aggregate([
  { $match: { proofOfBurnTxid: { $type: 'string' } } },
  { $group: { _id: { $toLower: '$proofOfBurnTxid' }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } }
])                                         // expect no rows
```

### 2.6 Guards you will hit (by design)

- `SVC_ENV` unset -> the script refuses (unset silently means development).
  `SVC_ENV=production` is also refused: `config/index.js` does not know that
  value.
- `SVC_ENV=prod` without `DBURL` / `--dburi` -> refused, so the hard-coded
  fallback connection string can never point at production by accident.
- `--apply` on production without `--confirm-prod` -> refused.
- Any blank-string `proofOfBurnTxid` in the collection -> the whole run is
  refused before the first delete (the partial unique index would include `''`).
- A *different* index already on `proofOfBurnTxid` -> refused instead of dropped.
  Drop it manually and re-run.
- Re-running is idempotent: no groups left, index already present.

### 2.7 What a healthy boot looks like

Timers start with the server. Verified in `src/controllers/timer-controllers.js`:

| Timer | Interval |
| --- | --- |
| `pinCids` (pin retry loop) | first run ~4 minutes after boot, then every `pinRetryIntervalMs` (default 10 min) |
| `reportQueueSize` | every 2 minutes |
| `backupUsage` | every 10 minutes |
| `cleanUsage` | every hour |
| Pool registry sync (registry mode only) | forced at boot, then every `POOL_REGISTRY_SYNC_MS` (default 5 min) |

Log lines to look for:

```text
pinCids() Timer Controller STARTED at ...
Selected N hot-path Pin Claims for retry.
There are N promises in the download queue.
```

Note: the README's Features bullet mentions "automatic restarts (every 6 hours)".
No such restart is implemented in `src/`; the 6-hour constant in
`config/env/common.js` is `pinRetryQuarantineCooldownMs`, the cooldown before an
exhausted CID may be revived. Do not rely on an automatic restart.

---

## 3. Operating a Phase-1 static node

### 3.1 The payment contract (PS010 §6)

1. Client asks `GET /ipfs/payment-address` -> `{ address, satsPerMb }`.
2. Client computes `requiredSats({ fileSizeBytes, satsPerMb })`:
   `max(ceil(bytes / 1e6 * satsPerMb), 4000)`. The flat 4,000-sat minimum
   payment is inside the helper -- clients must not add their own floor.
3. Client sends `requiredSats` (plus fee) to `address`.
4. Client builds the Pin Claim with the **payment txid** in claim field 2 and
   broadcasts it, then `psf-slp-indexer-g2` webhooks the claim to
   `POST /ipfs/pin-claim`.

The webhook body keeps the PS010 wire keys:

```json
{
  "proofOfBurnTxid": "<64-hex payment txid>",
  "claimTxid": "<64-hex claim txid>",
  "cid": "bafkrei...",
  "filename": "example.txt",
  "address": "bitcoincash:q..."
}
```

`proofOfBurnTxid` names the **payment txid**; the field name is frozen history.

Validation is fail-closed: shape checks run before the 3-second propagation
sleep, the payment must pay your payout address (summed over all matching
outputs), the amount must reach 98% of `requiredSats()`, and the claim's
OP_RETURN field 2 must decode to the presented payment txid. Unconfirmed
payments are accepted in Phase-1 (height is never inspected).

### 3.2 Claim intake and rejections

`POST /ipfs/pin-claim` returns immediately, then pins in the background. A soft
rejection is a normal response body, not an HTTP error:

```json
{ "success": false, "details": "F9: Payment TX <txid> is already claimed by CID <cid>. ..." }
```

Unexpected failures (e.g. the claim TX can not be fetched) return HTTP `422`.
Failure codes F1-F10 are tabulated in
[pin-claim-processing.md](./pin-claim-processing.md); the ones you will
actually see in Phase-1 are F2/F5/F6 (wrong/insufficient payment), F7 (your
config is unset) and F9 (payment txid reuse).

### 3.3 The retry queue

A claim that validated but could not be downloaded (publisher offline, DHT cold,
provider not reachable) is not lost. The timer loop retries it:

- only `dataPinned: false` rows compete for work;
- hot path: `downloadTries < pinRetryMaxTries` (default 5) and
  `nextRetryAt <= now`, fewest tries first, newest `recordTime` next;
- failures bump `downloadTries` and set `nextRetryAt = now + base * 2^(tries-1)`
  (`PIN_RETRY_BACKOFF_BASE_MS`, default 10 min);
- exhausted rows stay cold except for a small quarantine revival budget
  (default 2 per round, after a 6-hour cooldown);
- payment is re-checked on every retry, using the price recorded at intake.

Tunables: `PIN_RETRY_BATCH_SIZE` (30), `PIN_RETRY_MAX_TRIES` (5),
`PIN_RETRY_INTERVAL_MS` (10 min), `PIN_RETRY_DOWNLOAD_CONCURRENCY` (10),
`PIN_RETRY_BACKOFF_BASE_MS` (10 min), `PIN_RETRY_QUARANTINE_BUDGET` (2),
`PIN_RETRY_QUARANTINE_COOLDOWN_MS` (6 h). Details:
[periodic-pin-retry.md](./periodic-pin-retry.md).

### 3.4 Inspect what the node is doing

```bash
curl -s localhost:5031/ipfs/pins/1                          # 20 most recent pin records
curl -s localhost:5031/ipfs/unprocessed-pins                # claims not yet pinned
curl -s localhost:5031/ipfs/pin-status/<cid>                # one CID
curl -s -X POST localhost:5031/ipfs/peers -H 'Content-Type: application/json' -d '{}'
curl -s localhost:5031/usage
```

If your node should serve the consumer relay's tx view, note that
`GET /ipfs/pin-by-payment/:txid` is **pending release** (PR #92). On a node
without it the consumer reports `502` for that route.

### 3.5 Renewals

A CID can be re-submitted with a new payment and a new claim. Bookkeeping stays
TXID-keyed: superseded claim/payment txids are pushed onto `claimTxids` /
`pobTxids` (field names frozen), and a payment txid is never marked globally
consumed. F9 only rejects a payment txid reused for a **different** CID.

---

## 4. Joining the pool registry (multi-operator, opt-in)

The registry replaces "one operator, one payout address, one price" with an
append-only on-chain list of epochs: each entry names a P2SH32 pool address, a
first block height from which it applies, and a sats/MB rate. A claim is
validated against the epoch that was active at the **claim's block height**, so
old claims stay valid after a rotation.

The registry lives in this repo (the pin-service), the announcement tooling lives
in [`psffpp-payments`](https://github.com/Permissionless-Software-Foundation/psffpp-payments).
Decode is shared: this service imports the `psffpp-payments` package entry point.

### 4.1 What you need before you start

- A BCH mainnet **controller** address whose key you (or your group's authority)
  control. The interim single controller (`POOL_REGISTRY_CONTROLLER`) is still
  the default authority tier; the PS009 v2 council auth rule and tier dispatch
  (`POOL_REGISTRY_COUNCIL_ADDRESS` / `_REDEEM_SCRIPT` + `POOL_REGISTRY_AUTH_TIER`
  = `interim` | `both` | `council`) are implemented in the pin-service but ship
  disabled (tier `interim`) until the council cutover.
- The pin-service node from section 1-2, healthy and synced.
- The `psffpp-payments` repo (CLIs + the shared registry lib), on Node 20+.
- Real BCH for the pool deployment and for the announcement transaction's
  dust + fee.

### 4.2 The operator workflow (verbatim)

From `psffpp-payments/docs/infra-changes.md` §"Operator workflow (end-to-end)":

> 1. `psffpp-payments`: deploy Pool+Shares → deployment JSON with `poolAddress`.
> 2. `compute-sats-per-mb` → integer rate.
> 3. `announce-registry` (interim controller; long-term: council PS009 v2 UT+AT flow) — link previous tip.
> 4. Pin-service syncs → `GET /ipfs/payment-address` matches.
> 5. User/CLI pays pool and claims with payment txid.
> 6. Indexer webhooks; pin-service dual-validates and pins.
> 7. Next epoch: new deploy + new announce; historical claims still validate via registry history.

### 4.3 The same workflow, with commands

Run all `node scripts/...` commands from the `psffpp-payments` repo.

**Step 1 -- deploy the pool contract.**

The repo ships only an example config; copy it and fill in your real keys (the
CLI warns when placeholder keys remain).

```bash
cp config/deploy.mainnet.example.json config/deploy.mainnet.json
node scripts/deploy.mjs config/deploy.mainnet.json      # writes deployments/<stamp>.json
npm run addresses -- config/deploy.mainnet.json         # confirm the derived addresses
```

The deployment record contains `poolAddress` (must be a P2SH32 `bitcoincash:`
p-address), the per-node share addresses and a split block height. Nothing is
broadcast and no funds move; funding the pool is a normal send to `poolAddress`.

**Step 2 -- pick the rate.**

```bash
node scripts/compute-sats-per-mb.mjs --usd-per-mb 0.01 --bch-usd 950
```

```json
{ "usdPerMb": 0.01, "bchUsd": 950, "satsPerMb": 1053, "satsPerKb": 2 }
```

This is an ops helper only (no live oracle, rounds **up**). Validation uses the
integer you bake into the announcement, so re-check it before broadcasting.

**Step 3 -- announce the epoch.**

Default is a dry run: it builds the OP_RETURN, decodes it back, and prints the
fee/txid it *would* broadcast.

```bash
# first epoch: --genesis instead of --prev-txid
node scripts/announce-registry.mjs \
  --config deployments/<stamp>.json \
  --sats-per-mb 1053 \
  --genesis

# every later epoch: link the current tip
node scripts/announce-registry.mjs \
  --config deployments/<stamp>.json \
  --sats-per-mb 1053 \
  --prev-txid <previous announcement txid>
```

Broadcast by adding `--broadcast` **and** supplying the controller key:

```bash
POOL_REGISTRY_CONTROLLER_WIF=<wif> node scripts/announce-registry.mjs \
  --config deployments/<stamp>.json --sats-per-mb 1053 --genesis --broadcast
```

| Flag | Meaning |
| --- | --- |
| `--sats-per-mb <int>` | Required epoch rate |
| `--prev-txid <64-hex>` | Previous announcement txid (chain link) |
| `--genesis` | Use 32 zero bytes (first announcement); mutually exclusive with `--prev-txid` |
| `--pool-address <cashaddr>` | Override `poolAddress` from the config/deployment JSON |
| `--config <path>` | Default: newest `deployments/*.json`, else `config/deploy.mainnet.json` |
| `--valid-from-height <int>` | Default: current chain height + 1 |
| `--fee-rate <sats/byte>` | Default 1, minimum 1 (sub-1 is not relayable) |
| `--broadcast` | Actually sign and broadcast |

The WIF is read **only** from `POOL_REGISTRY_CONTROLLER_WIF`. It is never a CLI
flag, never logged, never written to disk. Only the derived controller cashaddr
is printed.

**Step 4 -- make the pin-service see it.**

Point the service at the controller and restart:

```bash
export POOL_REGISTRY_CONTROLLER=bitcoincash:q...
# optional: only page history back to this height (default 0 = everything)
export POOL_REGISTRY_HISTORY_FROM=0
docker compose up -d --force-recreate file-service    # or restart npm start / pm2
```

Then verify, in this order:

```bash
curl -s localhost:5031/ipfs/pool-registry
```

```json
{
  "success": true,
  "lastSyncAt": 1796...,
  "lastSyncOk": true,
  "lastError": null,
  "maxStalenessMs": 900000,
  "epochs": [
    { "registryTxid": "<announcement txid>", "isSeed": false,
      "poolAddress": "bitcoincash:p...", "validFromHeight": 920000,
      "satsPerMb": 1053, "prevRegistryTxid": "000...0", "height": 919998 }
  ]
}
```

```bash
curl -s localhost:5031/ipfs/payment-address
```

```json
{ "address": "bitcoincash:p...", "satsPerMb": 1053,
  "validFromHeight": 920000, "registryTxid": "<announcement txid>" }
```

If `payment-address` returns 503 while `pool-registry` shows epochs, read
`lastError` and the service log: the freshness/staleness path and the epoch
resolution both fail closed rather than falling back to static config.

**Step 5-6 -- claims.**

Nothing new to run. A client pays `epoch.poolAddress` and claims with the
payment txid; the indexer webhooks; the service resolves the epoch at the claim's
**block height** and validates against it. The claim TX must be confirmed in
registry mode (unlike Phase-1, which accepts unconfirmed payments), and the
registry must be fresh within `POOL_REGISTRY_MAX_STALENESS_MS` or the claim is
rejected with F10.

**Step 7 -- rotate.**

Next epoch = new pool deploy + new `--prev-txid` announcement. Historical claims
keep validating because each accepted pin record stores `registryTxid`,
`epochValidFromHeight` and `epochSatsPerMb` at intake, and retries never
re-resolve the registry.

### 4.4 Genesis and late sync (verbatim)

From `psffpp-payments/docs/infra-changes.md` §"Genesis / late-sync":

> Indexer IBD still replays all Pin Claim webhooks. Pin-service syncs **full authority TX history** (interim controller today; council P2SH once deployed) before/during BCH validation so month-old pool addresses resolve. The payment-address API is never the source of truth for historical checks.

What this asks of you:

- The controller address (or, later, the council P2SH address) accumulates
  history forever. Page it all (`POOL_REGISTRY_HISTORY_FROM=0`), or set a floor
  you are sure predates your oldest claim -- a month-old claim must still resolve
  the address it paid.
- Never answer "what address was valid then?" from `GET /ipfs/payment-address`.
  That endpoint is *tip-only*, by definition.
- The sync is idempotent and chain-ordered: candidates are walked from the
  accepted tip via `prevRegistryTxid`, so two announcements in one block still
  resolve parent -> child. Gaps and forks are logged and rejected, not guessed.
- A failed parent-TX fetch means that announcement is logged and skipped. A
  stalled sync is safe; a wrongly authorised announcement is not.

### 4.5 Rules that will reject your announcement

- **Auth:** only the **first input's prevout** may authorise it, and that prevout
  must pay the configured controller. "Controller somewhere later in the vin
  list" is not accepted, and API display fields (`vin[0].address`) are never
  trusted -- the parent TX's locking script is compared.
- **Pool address:** must be a genuine P2SH32 (32-byte hash). P2PKH and P2SH20
  are rejected.
- **Chain rule:** `prevRegistryTxid` must equal the accepted tip's txid (or 32
  zero bytes for genesis). A tip with two children is a fork: one deterministic
  child wins, the rest are logged and rejected.
- **Height:** `validFromHeight` must be monotonic and may not be below the
  announcement's own block height.
- **Network:** mainnet only, everywhere. A controller that is not a
  `bitcoincash:` address makes the **pin-service refuse to start** (not fall back
  to static config), because a testnet-encoded address with the same 20-byte hash
  derives the identical locking script. Use a **P2PKH** controller address: the
  auth proof builds a P2PKH locking script from it, which is the shape the
  config's own error message asks for.

### 4.6 The seed epoch is not a production source of truth

`POOL_REGISTRY_SEED_ADDRESS` / `_VALID_FROM` / `_SATS_PER_MB` (all-or-nothing)
insert one synthetic epoch (`registryTxid: "seed"`) **only while Mongo has no
epochs**. Any successful on-chain sync -- even one that finds zero
announcements -- deletes it, and claims then fail closed until a real epoch
exists. Use it to keep a node serving during a first deploy, never as the
long-term answer.

### 4.7 Registry intake switch

`ACCEPT_BCH_POOL_PAYMENT=false` is an **intake** switch, not a registry switch:
the adapter keeps syncing, `GET /ipfs/pool-registry` keeps returning epochs,
`GET /ipfs/payment-address` keeps serving the tip epoch, and non-pool claims fall
back to the static `PAYOUT_ADDRESS` / `SATS_PER_MB`. Payments to a known pool
address are then rejected with a distinct reason instead of a generic
wrong-address one.

---

## 5. Upgrades and honesty

### 5.1 How releases are cut

Merges to `master` are cut by semantic-release into `vX.Y.Z` tags (npm publish is
disabled). The tag is the release; there is no separate release artifact. Read
[../CHANGELOG.md](../CHANGELOG.md) for what a tag contains and what it asks of
you before you deploy it.

### 5.2 Verify what is *actually* running

`docker ps` showing "Up" does not mean your new code is running. This service is
built from a `git clone` inside the Dockerfile, so the clone/install layers cache:

```bash
cd production/docker
git pull --ff-only origin master
docker compose build --no-cache file-service
docker compose up -d --force-recreate file-service
```

Then confirm the code, not the status:

```bash
docker exec file-service sh -lc "ls dev-docs/ | grep -c proof-of-burn-dedupe"   # 1 on >= v2.5.0
docker exec file-service sh -lc "grep -c 'pin-by-payment' src/controllers/rest-api/ipfs/index.js"  # 1 once PR #92 ships
```

`package.json` still says `2.0.0` on every 2026 tag -- do not use it as a version
check; use the tag you built from, or a file that only exists in the release.

### 5.3 Upgrade obligations by version

| Version | Obligation |
| --- | --- |
| v2.0.0 | Set your own `PAYOUT_ADDRESS` and a `SATS_PER_MB`; without a rate every claim fails closed (F7). Token-burn claims are no longer valid |
| v2.0.1 | None (minimum payment is inside the shared helper) |
| v2.0.2 | None to configure |
| v2.0.3 | **Migration:** MongoDB 8.0 will not start on a 4.2 data dir -- `mongodump` / restore |
| v2.3.0 | Opt-in: registry config + a controller address, if you want the multi-operator tier |
| v2.4.0 | Needed if a consumer proxies pin ops to you (`getPaymentAddress`, `getPinStatus`) |
| v2.4.2 | Behaviour change: F9 rejects payment txid reuse across CIDs |
| v2.5.0 | **Migration:** run `scripts/dedupe-proof-of-burn.js` (dry run, then `--apply --confirm-prod`) |
| Unreleased | `pin-by-payment` route is additive; upgrade the provider before the consumer routes to it. PS010 floor amendment: `requiredSats()` is `max(metered, 4,000)` and `minimumAcceptedSats()` is `max(floor(required*0.98), 4,000)`. Deploy clients before this validator (old client 570 sats vs new floor = F5 rejections) |

### 5.4 F9 and dedupe: what you actually owe

F9 -- one payment, one pin -- is enforced in **two layers**:

1. **Application layer** (since v2.4.2): at claim time, a payment txid already
   attached to a different CID is rejected case-insensitively. Same-CID renewal
   still works.
2. **Database layer** (since v2.5.0, via the migration): the case-insensitive
   unique index `proofOfBurnTxid_unique_ci`. This is what a race or a direct DB
   write can not sidestep.

Obligations, in order:

1. Upgrade to >= v2.4.2 so the app check is live.
2. Upgrade to >= v2.5.0, then run the dedupe migration (section 2). Do not skip
   the dry run: the keep policy can delete a newer *pinned* row in favour of an
   older unpinned one, and you want to see that list before it happens.
3. Do **not** declare an index on `proofOfBurnTxid` in
   `src/adapters/localdb/models/pins.js`. mongoose `autoIndex` would try to build
   it during startup on a dirty DB, and a plain `proofOfBurnTxid_1` index makes
   every future `--apply` stop on a conflict.

A node that skips the migration is still correct for new claims, but F9 lookups
and `GET /ipfs/pin-by-payment/:txid` degrade to collection scans, and the DB no
longer refuses duplicates.

---

## 6. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Every claim rejected `F7: SATS_PER_MB is not configured` | No static rate: the variable is unset (and no registry epoch is supplying one) | Set `SATS_PER_MB`, restart. `GET /ipfs/payment-address` should stop returning 503 |
| `GET /ipfs/payment-address` -> 503 | `ACCEPT_BCH_PAYMENT=false`, address/rate unset, address not mainnet, or (registry mode) adapter unavailable / no epoch / stale / sync failed | The error body names the failing reason; see the subsections below |
| Claims rejected `F10` | Registry stale: last *successful* sync older than `POOL_REGISTRY_MAX_STALENESS_MS` | Check `GET /ipfs/pool-registry` -> `lastError`; the wallet/API path to BCH is usually the cause. A failed sync never advances the freshness clock |
| Service refuses to start with a registry message | `POOL_REGISTRY_CONTROLLER` is not a mainnet P2PKH cashaddr, or seed vars are partially set | Fix the env. This is deliberate: it never falls back to static config |
| Claim rejected `F9: ... already claimed by CID ...` | Same payment txid used for a different CID | Working as intended. Use a fresh payment, or re-claim the same CID |
| Claims accepted, files never pin; `downloadTries` climbing | Publisher offline / CID not reachable / no peers | Check peers, then wait for the retry loop; raises `nextRetryAt` exponentially up to `pinRetryMaxTries`, then quarantine |
| `connectedPeers: []` in the log while the node still announces | Wedged peer layer after repeated `restart` / `--force-recreate` cycles | Full `docker compose down` then `up -d` -- see below |
| Container crash-loops on MongoDB connect, `:5031` never binds | Old MongoDB (4.2) data dir / wire version with the mongoose 9 driver | Dump + restore into MongoDB 8.0 (v2.0.3) |
| `--apply` refuses: blank `proofOfBurnTxid` present | Two blank-string records would make the partial unique index impossible | Clean those rows manually, re-run |
| `--apply` refuses: index conflict | A different index already exists on `proofOfBurnTxid` | Drop it manually, re-run |
| Consumer returns 502 for a pin/tx route | Provider does not implement the RPC case (older release), is unreachable, or the RPC timed out | See "502 vs 404" below |
| Consumer returns 404 for a payment txid | Provider answered: no pin record carries that payment txid (or the txid was superseded and lives only in `pobTxids`) | Expected for unknown/superseded txids |

### 6.1 Fail-closed registry modes

Registry mode never "degrades quietly" -- deliberately:

- adapter configured but unavailable -> `GET /ipfs/payment-address` **503**, and
  claims reject (no static fallback);
- no epoch resolves for the claim height -> reject (F3), never a guess;
- sync staler than the bound -> reject (F10);
- payment to the wrong epoch address -> reject, with the expected address and the
  claim height in the reason;
- a refused/stalled sync at boot leaves the service up but failing closed until a
  sync succeeds.

`ACCEPT_BCH_POOL_PAYMENT=false` is the only switch that intentionally leaves
pool claims on the static path (and rejects payments to pool addresses with a
distinct reason).

### 6.2 `connectedPeers: []` -- restart-wedging, and the fix

A long-running helia/libp2p node that has been `docker compose restart`-ed or
`--force-recreate`-d several times can come up with a **dead peer layer while
looking alive**: it subscribes to pubsub, announces itself every ~2 minutes, and
manages circuit relays, but `connectedPeers: []`. REST works, RPC times out, and
other nodes never "discover" it.

Detect it explicitly -- do not infer it from "no new peer found", because
already-connected peers never re-trigger discovery:

```bash
docker compose logs file-service | grep -A2 connectedPeers
```

`restart` and `--force-recreate` are not a clean boot for this node. Do a full
teardown:

```bash
cd production/docker
docker compose down          # a network "still in use" warning is fine
docker compose up -d
```

Recovery check: within ~1-2 minutes the log shows `New peer found` /
`Successfully connected to peer node ...` for your expected relays and siblings,
and `POST /ipfs/peers` lists them.

This failure mode is also why a consumer's preferred-provider setting can look
ignored: the preference only fires when the preferred node is actually
discoverable. Debug provider reachability before suspecting the selection code.

### 6.3 Consumer 502 vs 404

The consumer relay is a separate service that asks a provider over JSON-RPC and
maps the answer to HTTP. The distinction matters when you are deciding whether to
fix your node or someone else's:

- **502** -- the consumer could not get a usable answer from the provider. Either
  the provider's release predates the RPC case (its switch falls through and the
  call is reported as a provider failure), or the provider was unreachable /
  timed out, or it returned `success: false` with a 5xx-ish status.
- **404** -- the provider answered and has no record for that input. For
  `getPinByPayment` that means no pin carries that payment txid; superseded
  txids in `pobTxids` deliberately 404 (not indexed).
- **503** -- no provider selected, or a provider status passed through. The
  consumer's `relayError()` turns a provider's `{ success: false, status }` into
  that HTTP status, so a provider that can not resolve a payment address (or has
  claim intake disabled) surfaces as 503, not 502.

Deployment order therefore matters: upgrade the **provider** first, then let the
consumer route to it.

---

## 7. One-page ops checklist

**Boot**

- [ ] Node 20 / npm 10; Docker + Compose present
- [ ] `production/docker/start-production.sh` has `MNEMONIC`, `PAYOUT_ADDRESS`
      (mainnet), `SATS_PER_MB`, `DBURL`
- [ ] MongoDB **8.0** (dump/restore if coming from 4.2)
- [ ] `docker compose up -d`, then `--force-recreate` after any script edit

**Migrate**

- [ ] `mongodump` taken and verified
- [ ] Dry run: `SVC_ENV=prod DBURL=... node scripts/dedupe-proof-of-burn.js`
      (on a brand-new empty DB the dry run reports `No duplicate payment
      txids found` -- normal; proceed)
- [ ] Reviewed `WARNING` / `pinnedDeletes` groups
- [ ] `--apply --confirm-prod`
- [ ] `db.pins.getIndexes()` shows `proofOfBurnTxid_unique_ci`; no duplicate
      groups remain

**Verify**

- [ ] `GET /` -> 200, `GET /ipfs` -> `ipfsId` + `multiAddrs`
- [ ] `POST /ipfs/peers` lists peers; log has no `connectedPeers: []` wedge
- [ ] `GET /ipfs/payment-address` -> address + `satsPerMb` (503 = config problem)
- [ ] Timer logs: `pinCids()` fired ~4 min after boot, then every 10 min
- [ ] A test claim pins end to end (`/ipfs/pin-status/<cid>` -> `dataPinned: true`)

**Announce** (registry tier only)

- [ ] Pool deployed (`deployments/<stamp>.json`), `poolAddress` is P2SH32
- [ ] Rate computed with `compute-sats-per-mb` and sanity-checked
- [ ] `announce-registry` dry run reviewed (decoded fields + fee)
- [ ] `--broadcast` from the controller WIF; txid recorded
- [ ] `POOL_REGISTRY_CONTROLLER` set on the pin-service, restarted
- [ ] `GET /ipfs/pool-registry` -> `lastSyncOk: true`, your epoch listed, `isSeed: false`
- [ ] `GET /ipfs/payment-address` -> your `poolAddress` + `satsPerMb` + `registryTxid`
- [ ] `POOL_REGISTRY_HISTORY_FROM` covers the oldest claim you must still validate

**Monitor**

- [ ] `/ipfs/pool-registry` `lastSyncAt` advancing, `lastError: null`
- [ ] `/ipfs/unprocessed-pins` not growing without bound
- [ ] `downloadTries` / `nextRetryAt` distributions sane (nothing stuck at max)
- [ ] Logs: no repeated F5/F9 spikes, no `F10` staleness rejections
- [ ] Disk: MongoDB volume + `.ipfsdata` growth; `MAX_PIN_SIZE` still appropriate
- [ ] Rate review: update `SATS_PER_MB` (static) or announce a new epoch (registry)
