# Pin Claim Processing

Below is a high-level description of how a new Pin Claim is processed.

**This service implements PS010 v2.0.0 (draft): BCH payments only.** There is no
PSF-token proof-of-burn path, no PS009 write-price history lookup, no token
fallback price and no mode flag — a v2.0.0 pin-service simply does not validate
v1.0.0 (token burn) claims. See `memory/life/projects/cash-flows/specs/ps010-bch-draft.md`
for the normative rules.

**Mainnet only.** This service never operates on testnet or chipnet.
`PAYOUT_ADDRESS`, registry pool addresses (announced or seeded) and every
address used for payment comparison must be mainnet (`bitcoincash:`) CashAddr;
any other network prefix fails closed with a distinct message.

There are **two BCH validation tiers**:

1. **Phase-1 static (default).** `PAYOUT_ADDRESS` + `SATS_PER_MB` are the only
   source of truth. Nothing in this document's registry section applies while
   `POOL_REGISTRY_CONTROLLER` is unset.
2. **Opt-in pool registry** (PS010 infra-changes deliverable #4). A PSP1
   announcement chain rotates the pool address and rate per block-height epoch.
   A claim is validated against the epoch active at the claim's block height, so
   historical claims stay valid after rotation.

Primary implementation: `src/use-cases/ipfs.js` (`processPinClaim`, `pinCid`, `pinCidForTimerController`, `_tryToGetCid`), with the payment rules in
`src/use-cases/bch-payment.js`. The fee schedule is the shared
`psffpp-payments` implementation, re-exported by
`src/use-cases/required-sats.js` (the re-export contains no arithmetic).
Periodic retries: `src/controllers/timer-controllers.js` (`pinCids`). See [periodic-pin-retry.md](./periodic-pin-retry.md) for a dedicated overview of the retry loop.

Entry points:
- REST: `POST /ipfs/pin-claim`
- REST: `GET /ipfs/payment-address` (client-facing payout details)
- JSON-RPC: `file-pin` method with endpoint `pinClaim`

## Configuration

| Env var | Config | Meaning |
| --- | --- | --- |
| `PAYOUT_ADDRESS` | `payoutAddress` | BCH address that receives pin payments. Defaults to the PSF `pinning` wallet (`bitcoincash:qrhmpdplkmr2lwf8ekusaxzqntx7c9hp9utzcvkjcr`). |
| `SATS_PER_MB` | `satsPerMb` | Price of pinning, in satoshis per MB per year. **Required** — unset means every claim is rejected (fail closed). |
| `ACCEPT_BCH_PAYMENT` | `acceptBchPayment` | `false` disables claim intake entirely (default `true`). |
| `ACCEPT_BCH_POOL_PAYMENT` | `acceptBchPoolPayment` | `false` rejects pool-tier claims while the registry keeps syncing and serving (default `true`). See below. |
| — | `maxPinSize` | Maximum file size in bytes (unchanged). |
| `POOL_REGISTRY_CONTROLLER` | `poolRegistryController` | Interim PSP1 announcement authority. Must be a **mainnet** (`bitcoincash:`) P2PKH cashaddr; a `bchtest:`/`bchreg:` controller is refused at startup (see below). Unset = registry disabled. |
| `POOL_REGISTRY_SYNC_MS` | `poolRegistrySyncMs` | Authority-history refresh interval; default `300000` (5 min). Zero is rejected at startup. |
| `POOL_REGISTRY_MAX_STALENESS_MS` | `poolRegistryMaxStalenessMs` | Validation fails closed (F10) when the last successful sync is older than this; default `3 x POOL_REGISTRY_SYNC_MS`. |
| `POOL_REGISTRY_HISTORY_FROM` | `poolRegistryHistoryFrom` | Block-height floor when paging authority history; default `0`. |
| `POOL_REGISTRY_SEED_ADDRESS` / `..._VALID_FROM` / `..._SATS_PER_MB` | `poolRegistrySeed` | Optional all-or-nothing bootstrap epoch. It is removed by the first successful on-chain sync and never validates claims afterwards. |
| `POOL_REGISTRY_COUNCIL_ADDRESS` / `POOL_REGISTRY_COUNCIL_REDEEM_SCRIPT` | `poolRegistryCouncilAddress` / `poolRegistryCouncilRedeemScript` | PS009 v2 council authority (all-or-nothing pair). Mainnet P2SH20 address + pinned lowercase-hex 2-of-3 multisig redeem script; the address payload must be the hash160 of the pinned script or the service refuses to start. Either this pair or `POOL_REGISTRY_CONTROLLER` enables the registry. |
| `POOL_REGISTRY_AUTH_TIER` | `poolRegistryAuthTier` | `interim` (default, controller only) \| `both` (transition: either rule) \| `council` (council only). Any other value refuses to start. Start-pinned (docker env). |
| `POOL_REGISTRY_AUTH_TIER_FILE` | `poolRegistryAuthTierFile` | Optional path whose trimmed content overrides `POOL_REGISTRY_AUTH_TIER` per auth decision (re-read at most once per second). This is the restartless rollback path: edit the file, no container recreate. |

With the registry disabled, both `PAYOUT_ADDRESS` and `SATS_PER_MB` must be set
for the service to accept claims or to serve a payment address. There is no
hardcoded fallback address and no fallback rate. With the registry enabled, the
controller must canonicalize to a **mainnet** (`bitcoincash:`) P2PKH cashaddr
at startup or the service refuses to start; it never silently falls back to the
static config. The mainnet gate is part of the auth rule, not just cosmetics: a
`bchtest:`/`bchreg:` address with the same 20-byte hash derives the identical
P2PKH locking script, so it would satisfy the first-vin proof. `decodeMainnetAddress()`
gates the configured controller, and the script `_isAuthorised()` compares is
derived from that gated decode and nothing else.

`ACCEPT_BCH_POOL_PAYMENT=false` is an intake switch, not a registry switch. The
adapter still syncs, `GET /ipfs/pool-registry` still returns the full epoch list,
and `GET /ipfs/payment-address` still serves the epoch active at the chain tip so
clients are not broken. Claims are validated with the Phase-1 static
`PAYOUT_ADDRESS` / `SATS_PER_MB` instead of an epoch, and a payment that pays any
known registry pool address is rejected with a distinct
`ACCEPT_BCH_POOL_PAYMENT=false` reason (instead of being reported as a generic
wrong-address payment). Pool claims are enabled again by setting the variable to
anything other than `false` (default `true`).

## Payment flow (PS010 §6)

1. Client: `GET /ipfs/payment-address` → `{ address, satsPerMb }` in Phase 1.
   With a registry it returns the current epoch as
   `{ address, satsPerMb, validFromHeight, registryTxid }`. The endpoint
   responds **503** if the address/rate is unset/unusable or (registry tier) no
   epoch resolves.
2. Client: `requiredSats = requiredSats({ fileSizeBytes, satsPerMb })`.
   The flat 4,000-sat minimum payment is inside that helper; clients must not
   add a floor of their own.
3. Client: send `requiredSats` (plus fee) to `address`.
4. Client: build the Pin Claim with the **payment txid** in claim field 2 and
   broadcast it, then notify `POST /ipfs/pin-claim` (wire format unchanged).

## Fee schedule (`src/use-cases/required-sats.js`)

The normative function lives in `psffpp-payments` (PS010 §3) so the announcer
and pin-service share one definition. `src/use-cases/required-sats.js` is only a
re-export:

```
requiredSats({ fileSizeBytes, satsPerMb }) =
    max( ceil( fileSizeBytes / 1e6 * satsPerMb ),
         4000 )
```

- A flat 4,000-sat minimum payment applies to every non-zero rate; it replaced
  the old 100 KB minimum charge and subsumes the 546-sat dust bound.
- Above the floor, files are metered: `ceil(bytes / 1e6 * satsPerMb)`.
- At 5,700 sats/MB the minimum binds for files below 701,754 bytes
  (4,000 × 1e6 / 5,700).
- A zero rate yields zero (no price to round up); callers reject it under their
  own policy (F7).
- The floor is a pricing rule applied *before* the 98% tolerance, and
  `minimumAcceptedSats()` is bounded below by the same 4,000 sats:
  `max(floor(required * 98 / 100), 4000)`.
- The helper uses integer math so a file of exactly 1 MB does not ceil up to the
  metered amount + 1.

## High-Level Pin Claim Processing Workflow

### 1. **Initial Setup & Input Validation**
- The function receives a pin claim object containing:
  - `proofOfBurnTxid` - **payment txid** (field name retained for wire compatibility; the value is not a proof of burn, PS010 §5.2/§7.5)
  - `cid` - IPFS Content Identifier of the file to be pinned
  - `claimTxid` - Transaction ID of the pin claim transaction
  - `filename` - Name of the file
  - `address` - Bitcoin Cash address making the claim
- Fail-closed config checks happen first: if `acceptBchPayment` is false the
  claim is rejected. With the registry disabled, unset `PAYOUT_ADDRESS` /
  `SATS_PER_MB` also reject with a distinct F7 reason. With the registry enabled
  the epoch supplies the address and rate instead.

### 2. **BCH Payment Verification** (`src/use-cases/bch-payment.js`)
- **Shape checks first**: `proofOfBurnTxid` and `claimTxid` must each be
  64-character hex txids, and a claim may not name itself as its own payment.
  These checks run before the 3-second propagation sleep, so a malformed
  request is rejected immediately.
- **Wait Period**: 3-second delay to ensure the transactions have propagated
- **Fetch payment TX**: `wallet.getTxData([proofOfBurnTxid])`. If it cannot be
  fetched, the claim is rejected with an F4 reason.
- **Fetch claim TX**: `wallet.getTxData([claimTxid])`.
- **Claim binding** (PS010 §5.1/§5.2): field 2 of the claim's OP_RETURN must
  decode to the presented payment txid. An unparseable OP_RETURN or a mismatch
  is a soft rejection with a `P2:` reason; the payment TX cannot be spliced
  into another claim.
- **Registry tier only** (after the cheap txid/self-payment checks and the
  propagation sleep):
  - The claim TX must be **confirmed**. Claim height comes from
    `height`/`blockheight` when the wallet supplies it. If the response carries
    only `blockhash` (common in captured bch-js responses), the height is
    resolved through `bchjs.Blockchain.getBlockHeader(blockhash)` and memoised;
    a failed lookup is a distinct F3 rejection, never a guess.
  - The registry is refreshed with `ensureFresh({ force: false })`, then
    `getEpochAtHeight(claimHeight)` resolves the latest epoch with
    `validFromHeight <= height`. No epoch resolves → reject (F3). The interval
    is `[H_i, H_{i+1})`; the latest epoch is unbounded, so a claim before an
    epoch's `validFromHeight` can never resolve to that epoch. If the last
    *successful* sync is older than `poolRegistryMaxStalenessMs`, the claim is
    rejected with F10. A failed refresh does not advance the freshness clock.
  - The payment must pay that epoch's `poolAddress` at that epoch's `satsPerMb`.
    A payment to the wrong epoch address is rejected with a reason naming the
    expected pool address and claim block height.
- **Address normalization**: the payout address and every payment output are
  decoded to their CashAddr *locking payload*
  (`<network>:P2PKH:<hash>`, `<network>:P2SH20:<hash>`, `<network>:P2SH32:<hash>`).
  Payloads are compared, not display strings, so prefixed/prefix-less forms on
  the same network match, while mainnet and testnet addresses with the same hash
  never compare equal. The version byte's size nibble is checked against the
  actual hash length (P2PKH must be 20 bytes; P2SH20 is 20 bytes, P2SH32 is 32);
  an address whose payload contradicts its declared size is rejected with a
  distinct message. Token-aware (`simpleledger:` / `S:`) forms and non-BCH
  prefixes are rejected; P2SH20 and P2SH32 payloads are never conflated.
  Validation is mainnet-only: the decoder accepts `bchtest`/`bchreg` for
  reference parity, but a payout/pool address on any other network is rejected
  before comparison (F8) and never served as a payment address.
- **Sats paid**: `satsPaid = Σ vout[i].value` over outputs whose normalized
  payload equals the payout address. Multiple payout outputs all count; change
  and other outputs never count.
- **Unconfirmed payments are accepted in Phase 1** (PS010 decision 9b): height
  and confirmation count are never inspected. The registry tier requires the
  *claim* to be confirmed (the payment is still summed by outputs).
- If the payment TX pays nothing to the payout address, the claim is rejected
  (F2/F6) before any download is attempted.
- Failed checks return `{ success: false, details: ... }` rather than throwing.
  Unexpected errors (e.g. claim TX unfetchable) still throw and return HTTP 422.

### 3. **Database Management & Renewal**
- **Entity Validation**: `PinEntity` validates and structures the pin claim,
  including `paymentKind` (`'bch-payment'` or registry `'bch-pool'`),
  `satsPaid`, `payoutAddress`, and (registry only) `registryTxid` +
  `epochValidFromHeight` + `epochSatsPerMb`.
- **Renewal Handling**: `handleRenewal()` runs when a CID already exists:
  - Renewal is a new claim with a new payment reference. Bookkeeping stays
    TXID-keyed: superseded claim/payment txids are pushed onto `claimTxids` /
    `pobTxids` (both field names retained), and a payment txid is *not* marked
    as globally consumed. Adoption of a fresh payment on a not-yet-valid claim
    archives the prior payment txid in `pobTxids` the same way.
  - The new `satsPaid` / `payoutAddress` / `paymentKind` and registry provenance
    are recorded with the renewal.
- **Duplicate Check**: looks up an existing database record by CID
- **State Handling**:
  - If CID exists with `validClaim` and is awaiting download (`!dataPinned`) → returns success without reprocessing
  - If CID exists with `validClaim` and `dataPinned` → returns success without reprocessing
  - If CID doesn't exist → creates a new database record (`validClaim: null`, `dataPinned: false`)
  - If CID exists but has not validated yet, the freshly submitted payment
    (`satsPaid`, `paymentKind`, `payoutAddress`, `proofOfBurnTxid` - the payment
    txid, field name retained) is adopted so the retry path validates the new
    payment

### 4. **Asynchronous Processing Initiation**
- **Non-blocking Call**: initiates `pinCid()` without awaiting (fire-and-forget)
- **Immediate Response**: returns success response to the API caller
- Long-running / failed downloads are also retried later by the Timer Controller (section 5b)

### 5a. **Submit-Time Pin Processing** (via `pinCid()`)
- **Duplicate Prevention**: Checks the in-memory pin tracker; skips if the CID is already being processed
- **File Download**: Downloads the file from IPFS using the retry queue with a 5-minute timeout (`_getCidWithTimeout`)
- **Size Validation**: Verifies file size is under `maxPinSize`
- **Payment Validation** (`validateSizeAndPayment` → `validatePayment`):
  - Phase 1: `required = requiredSats({ fileSizeBytes: fileSize, satsPerMb })`
    using the configured rate. **There is no price cache**: the old
    process-wide `writePrice` cache (primed at boot) is gone.
  - Registry tier: the epoch facts persisted at intake (`registryTxid`,
    `epochValidFromHeight`, `epochSatsPerMb`, `payoutAddress`) are used. The
    retry path never re-resolves the registry, so a transient sync failure, a
    later backdated announcement or unsetting the controller cannot re-price or
    invalidate an already-accepted claim.
  - Pass if `satsPaid >= max(floor(required * 98 / 100), 4000)` (98% tolerance,
    bounded below by the flat 4,000-sat minimum payment). No USD
    oracle, no historical price lookup, no fallback price.
  - Fail closed if `SATS_PER_MB` / `PAYOUT_ADDRESS` are unset or unusable, and
    on any unexpected error.
  - The rejection reason (F1/F2/F5/F6/F7/F8) is logged.
- **IPFS Pinning**: If validation passes, pins the file to the local IPFS node and announces it via `routing.provide()` (DHT)
- **Database Update**: Updates the database record with final status (`dataPinned: true`, `validClaim: true`, `fileSize`)
- **Download failures**: Timeouts, throws, and missing size call `_recordDownloadFailure` (bumps `downloadTries`, sets `nextRetryAt` backoff) and clear the pin tracker so the timer path can retry later

### 5b. **Periodic Retry Processing** (Timer Controller → `pinCidForTimerController` → `_tryToGetCid`)

See [periodic-pin-retry.md](./periodic-pin-retry.md) for a full explanation. Summary:

- Starts ~4 minutes after server boot, then runs about every `pinRetryIntervalMs` (default 10 minutes)
- Selects **unpinned** candidates only (`dataPinned: false`), due for retry (`nextRetryAt <= now`), under `pinRetryMaxTries`
- Sorts by fewest `downloadTries`, then newest `recordTime`; respects download-slot backpressure and skips in-flight CIDs
- Soft-quarantine budget occasionally revives exhausted CIDs after a cooldown (no global `downloadTries` reset)
- On failed download (including timeout/throw): increments `downloadTries`, sets `lastDownloadAttempt` and exponential `nextRetryAt`
- On success: pins, DHT-provides, and sets `dataPinned: true`, `validClaim: true`
- Payment is re-checked on every retry with the same rule (2 MB file, 5700
  sats/MB → 11,400 sats required, 11,172 sats accepted; a small file requires
  4,000 sats and accepts no less than 4,000).

### 6. **Error Handling & Cleanup**
- **Failed Downloads**: Both submit-time and timer paths record failures via `_recordDownloadFailure` so impossible CIDs age out of the hot path
- **Invalid Claims**: A *definitive* size failure, insufficient sats or a payment
  that pays no address removes the database record to prevent retry loops.
  Registry/refresh/epoch/config failures keep the paid record for a later retry.
- **Already Pinned**: Handles cases where the file is already pinned on the IPFS node
- **In-flight Dedup**: Pin tracker prevents the same CID from being downloaded multiple times concurrently

### Failure codes (PS010 §7.3)

| Code | Meaning in Phase 1 |
| --- | --- |
| F1 | No validating address/rate resolves: `PAYOUT_ADDRESS` or `SATS_PER_MB` unset |
| F2 | Wrong address: the payment went somewhere other than the payout address |
| F3 | Registry tier: no confirmed claim height, no epoch at that height, or payment to the wrong epoch address |
| F4 | Payment TX unfetchable (txid unknown, or the TX cannot be retrieved) |
| F5 | Insufficient sats: `satsPaid < max(floor(required * 0.98), 4000)` |
| F6 | Presented TX is not a BCH payment to the payout address |
| F7 | Misconfiguration (`SATS_PER_MB` / `PAYOUT_ADDRESS` unset, or payments disabled) |
| F8 | Address canonicalization failure (config address or payment output) |
| F9 | One claim per payment: the payment txid has already been used to pin a **different CID** (case-insensitive look-up; soft-reject `{success:false, details:"F9: ... is already claimed by CID ..."}`). Renewal re-claim of the **same CID** with the same payment txid remains allowed. Enforced in Phase 1 since PR #88 (F9); the unique-index enforcement ships separately as the dedupe migration (PS010 one-payment-one-claim). |
| F10 | Registry data stale: the last successful on-chain sync is older than the bounded staleness window |

## Pool registry (opt-in)

`src/adapters/pool-registry.js` mirrors PSP1 announcements from the interim
controller address into the `pool-registry` Mongo collection. Decode **only**
uses `psffpp-payments` (git dependency pinned to the PS010 codec commit); this
repo does not reimplement the codec.

- **Decode:** `isPsP1(vout[0].scriptPubKey.hex)` detects
  `6a0450535031`, then `decodeAnnouncement(...)` returns the frozen fields.
- **Auth (interim, PS010 §4.2):** only the **first input's prevout** may
  authorise an announcement, proved by fetching that input's parent transaction
  and comparing `vout[vin.vout].scriptPubKey.hex` with the P2PKH locking script
  built from the configured controller (`76 a9 14 <20-byte hash> 88 ac`). That
  script is derived from the **mainnet-gated** controller address
  (`decodeMainnetAddress()`), so a testnet/chipnet controller cannot be
  configured in the first place. API
  display fields such as `vin[0].address` are never trusted. "Controller
  somewhere later in the vin list" is not accepted. If the parent transaction
  cannot be fetched, the announcement is logged and skipped; a stalled sync is
  safe, a wrongly authorised announcement is not. Parent lookups are memoised
  within one sync pass. The long-term council PS009 v2 approval check has a
  marked TODO hook in `_isAuthorised`; today's tier is bootstrap only.
- **Pool address rule:** an announcement's `poolCashAddr` must be a genuine
  P2SH32 address (32-byte hash). P2PKH and P2SH20 announcements are rejected
  with a distinct reason, matching the `announce-registry` CLI rule.
- **Chain rule:** candidates are indexed by `prevRegistryTxid` and walked
  forward from the accepted tip (or 32 zero bytes when there is no on-chain
  tip). This is deterministic even when two announcements are mined in the same
  block, where address history alone can list the child before its parent. A tip
  with multiple children is a fork: one deterministic child is accepted and the
  rest are logged and rejected. Gaps are logged loudly. `validFromHeight` must
  be monotonic, and an announcement may not set `validFromHeight` below its own
  block height (future pre-announcements remain valid).
- **Late sync / genesis:** the adapter pages the authority address history back
  to `POOL_REGISTRY_HISTORY_FROM`, decodes every PSP1 TX, and replays the chain
  so month-old pool addresses resolve. The payment-address API is never the
  source of truth for historical checks. Malformed records and unknown versions
  are skipped with a loud log; non-controller announcements are rejected.
- **Seed caveat:** `POOL_REGISTRY_SEED_*` inserts one synthetic epoch
  (`registryTxid: 'seed'`, zero prev txid) only while Mongo has no epochs. It is
  a bootstrap placeholder, not a production source of truth. Any successful
  on-chain sync (even with zero announcements) deletes the seed, after which
  claims fail closed until a real on-chain epoch exists. A seed must never keep
  validating claims forever.
- **Ops API:** `GET /ipfs/pool-registry` returns
  `{ success: true, lastSyncAt, lastSyncOk, lastError, maxStalenessMs, epochs: [...] }`
  oldest first, with per-epoch `isSeed`. An unconfigured registry returns an
  empty list, not an error.
- **Payment switch:** `ACCEPT_BCH_POOL_PAYMENT` gates pool-tier intake only. It
  does not stop the registry timer, the `GET /ipfs/pool-registry` inspection
  endpoint, or the epoch served by `GET /ipfs/payment-address`. While it is
  false, non-pool claims use the static Phase-1 address/rate and pool-address
  payments are rejected with a distinct reason; no wire or DB field changes.

## Pin record fields

Every new record carries:

- `paymentKind`: `'bch-payment'` (Phase 1) or `'bch-pool'` (registry tier)
- `satsPaid`: integer satoshis paid to the payout address
- `payoutAddress`: the payout address the payment was validated against
- `proofOfBurnTxid`: the payment txid (field name retained, PS010 §5.2/§7.5);
  it is not a proof of burn
- `pobTxDetails`: the payment TX data (field name retained)
- Registry-tier records also carry `registryTxid` (resolved epoch announcement),
  `epochValidFromHeight` (that epoch's inclusive start height) and
  `epochSatsPerMb` (the rate used at intake, so retries never re-price).

`tokensBurned` is not written for new records; the field is retained on the
schema so old documents still load.

## Key Features:
- **Asynchronous Processing**: Submit returns immediately while pinning continues in the background
- **Dual Paths**: Immediate `pinCid()` on submit, plus Timer Controller retries via `_tryToGetCid`
- **Fair Retries**: Unpinned-only selection, exponential backoff, quarantine budget instead of blanket try resets
- **Economic Validation**: BCH payment to one configured payout address, priced in fixed sats/MB with a flat 4,000-sat minimum payment and a 98% tolerance
- **Fail Closed**: missing payout address/rate, unusable addresses and unfetchable payment TXs all reject the claim
- **Renewals**: Same CID can be re-submitted with a new payment/claim TX; prior TXIDs stored in `claimTxids` / `pobTxids`
- **Duplicate Prevention**: In-memory pin tracker plus DB state (`validClaim` / `dataPinned` / `nextRetryAt`)
- **State Management**: Pin tracker (memory), Pin model fields (`downloadTries`, `lastDownloadAttempt`, `nextRetryAt`, `fileSize`, renewal TXID arrays)

This workflow validates pin claims economically and technically before files are permanently pinned, returns immediate feedback on submit, and continues background retries until download and validation succeed or the claim is rejected.
