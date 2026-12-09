/*
  PS010 "one claim txid, one pin row" (C1) dedupe + unique-index migration.

  This is the claim-side companion to the F9 payment migration
  (scripts/dedupe-proof-of-burn.js). getPinByClaim() resolves a pin from a BCH
  claim txid with `Pins.findOne({ claimTxid })`. A claim retry submits the SAME
  on-chain claim txid twice, so two rows can end up carrying the same
  claimTxid (for example a pending row and a pinned row, or two rows for two
  CIDs). Without a unique index that lookup is non-deterministic: MongoDB
  returns whichever matching document it finds first, and a unique index is
  what makes "one claim txid, one pin row" a database invariant instead of a
  hope about on-chain uniqueness.

  The payment side already solved the index half of the same problem: it
  dedupes duplicates first and then creates a case-insensitive UNIQUE PARTIAL
  index (`proofOfBurnTxid_unique_ci`). This script mirrors that index, for the
  claim side:

  1. DRY RUN (default): group pin records by `claimTxid`
     (case-insensitively), print each duplicate group and the exact record that
     would be kept plus the records that would be deleted, and how many
     reconciliation records --apply would write. It performs NO writes.
  2. `--apply`: append one reconciliation record per dropped duplicate to the
     audit log, then delete those records (logging every deletion with its _id
     and txid), then create a case-insensitive unique index on `claimTxid`
     (`claimTxid_unique_ci`).

  The two migrations are independent and do not collide: they index different
  fields under different index names, and neither removes the other.

  KEEP POLICY (per duplicate group) - same claim, differing STATE:

  These duplicates are the SAME claim at different points in its life
  (pending vs awaiting-pin vs pinned), so the F9 payment rule (earliest row
  wins) is exactly backwards here: keeping the earliest would keep `pending`
  and delete `pinned`, and the receipt would silently downgrade from pinned to
  pending forever while the chain still shows a real, paid claim. That is a
  wrong record that looks consistent - worse than an obvious duplicate.
  Priority therefore runs strongest-evidence-first:

  1. pinStatus, derived exactly as the API derives it
     (src/entities/pin-status.js `derivePinStatus()`, which
     `_formatPinByPayment` also uses): pinned > awaiting-pin > pending >
     rejected.
  2. `validClaim === true` beats `false` / null.
  3. Earliest creation time (`createdAt`, else `recordTime`, else the ObjectId
     timestamp) - the truthful first sighting.
  4. Deterministic `_id` tie-break, so repeated runs agree with each other.

  A dropped row is never dropped silently. --apply appends a reconciliation
  artifact to a JSON-lines audit log BEFORE the first delete:

    { claimTxid, kept: { _id, pinStatus, recordTime, ... },
      dropped: { _id, pinStatus, recordTime, ... }, differingFields: [...] }

  `differingFields` lists which of pinStatus / validClaim / dataPinned / cid /
  recordTime differed between the kept and the dropped row. The F9 payment
  migration has no artifact mechanism, so this script introduces one: a file
  (default ./claim-txid-dedupe-audit.jsonl, override with `--audit-log`),
  chosen over a collection so the migration writes nothing extra into the
  production database, and written before any delete so a crash can never
  leave a deletion without its record.

  TWO PINNED ROWS WITH DIFFERENT CIDs ARE NOT A DUPLICATE. One claim txid
  cannot honestly back two different files, so this is an integrity finding,
  not a dedupe decision. The script never picks a winner between them: the dry
  run prints a FINDING block, and `--apply` refuses to run (no deletes, no
  index) until a human resolves it. There is deliberately no --force escape
  hatch for this: the resolution is a data decision, not a flag.

  MALFORMED / LEGACY CLAIM TXIDS. The unique index is partial only on
  `$type: 'string'`, so a truncated or garbage string would be indexed. The API
  (`getPinByClaim()`) rejects anything that is not a 64-character hex txid with
  a 422 before it queries, so indexing over such a value is wrong. A duplicate
  group whose `claimTxid` fails /^[0-9a-f]{64}$/i is therefore REJECTED: no
  keeper, no deletes, no reconciliation record for that group. The dry run
  prints a prominent MALFORMED CLAIM TXID block and `--apply` refuses the whole
  run (no deletes, no index) until an operator resolves those rows by hand.
  This is a data finding, not something the partial filter should hide.

  A LIVE WRITE CAN RACE THE INDEX BUILD. Dedupe and index creation are not one
  atomic operation: a write carrying a duplicate claimTxid can land in the gap
  after the deletes and before `createIndex`, so a duplicate-key failure on the
  index build is EXPECTED under load, not exceptional. On that failure the
  script re-reads the current database state, runs one more dedupe pass with
  the same keep policy, and retries the index build once. If the retry also
  fails with a duplicate key, it deletes nothing more, leaves the run visibly
  incomplete, and prints a STOP message explaining that a live write raced the
  migration. Re-running the script is idempotent: each run re-derives the plan
  from the current database state, so an interrupted run simply sees the
  remaining duplicate groups and never writes an artifact for an already-clean
  group.

  SAFETY MODEL
  - The connection string is resolved from the repo's own config
    (`config/index.js` + `config/env/*.js`), and SVC_ENV must be set
    explicitly: an unset SVC_ENV silently means the development config, and
    SVC_ENV=production is NOT a value config/index.js understands (it falls
    back to development). Both are refused.
  - Production is never reached by default. `SVC_ENV=prod` refuses the
    hard-coded fallback connection string in config/env/production.js: DBURL (or
    --dburi) must be explicit, and `--apply` additionally requires
    `--confirm-prod`.
  - Dedupe runs before the index. Index creation is what would fail (or, worse,
    silently succeed as non-unique) if duplicates were left behind. A
    duplicate-key failure during the build triggers exactly one re-dedupe and
    retry; a second failure stops the run loudly (see above).
  - The unique index is NOT declared in the app schema or the boot path:
    mongoose autoIndex on a dirty DB would break service startup. Keep it
    migration-only. No index of any kind is declared on `claimTxid` in
    src/adapters/localdb/models/pins.js on purpose: a plain (non-unique)
    `claimTxid_1` index there would collide with the index this migration
    creates and make every `--apply` run stop with a conflict error.

  EXECUTION IS DEVOPS-ONLY, AFTER THE C1 CLAIM GUARD (processPinClaim) AND THE
  F9 PAYMENT MIGRATION HAVE BEEN DEPLOYED AND TESTED.
  Run against a staging copy of the production dump first.

  Usage:
    SVC_ENV=prod DBURL=mongodb://user:pass@host:port/db \
      node scripts/dedupe-claim-txid.js                  # dry run
    SVC_ENV=prod DBURL=mongodb://user:pass@host:port/db \
      node scripts/dedupe-claim-txid.js --apply --confirm-prod
*/

// npm libraries
import mongoose from 'mongoose'
import { appendFile as fsAppendFile } from 'fs/promises'

// Local libraries
import config from '../config/index.js'
import { derivePinStatus, PIN_STATUS } from '../src/entities/pin-status.js'
import Pins from '../src/adapters/localdb/models/pins.js'

// Hack to get __dirname back.
// https://blog.logrocket.com/alternatives-dirname-node-js-es-modules/
import * as url from 'url'

// Collation used by the unique index. `strength: 2` ignores case but not
// diacritics, which matches the case-insensitive txid comparison C1 uses in
// processPinClaim() (`{ $regex: '^<txid>$', $options: 'i' }` in
// src/use-cases/ipfs.js) without also folding unrelated characters together.
// It is the same collation the F9 payment migration uses, and the same one
// getPinByClaim() passes to its query (TXID_COLLATION).
export const TXID_COLLATION = Object.freeze({ locale: 'en', strength: 2 })

export const UNIQUE_INDEX_NAME = 'claimTxid_unique_ci'

// The Pins model ('pin' -> 'pins') is the source of truth for the collection
// name; --collection exists only for non-standard deployments.
export const DEFAULT_COLLECTION_NAME = Pins.collection.name

// Reconciliation artifact written by --apply (one JSON object per line, one
// line per dropped duplicate). Relative to the working directory; override
// with --audit-log.
export const DEFAULT_AUDIT_LOG_PATH = './claim-txid-dedupe-audit.jsonl'

// Only the fields the reconciliation policy and the report need, so the scan
// stays small even on a multi-GB pins collection.
export const PROJECTION = Object.freeze({
  _id: 1,
  claimTxid: 1,
  cid: 1,
  createdAt: 1,
  recordTime: 1,
  dataPinned: 1,
  validClaim: 1
})

// SVC_ENV values config/index.js actually honours. Anything else silently
// resolves to the development config, which is exactly the kind of accident a
// destructive migration must not have.
export const SVC_ENVS = Object.freeze(['development', 'dev', 'test', 'prod'])

const MONGODB_URI_PREFIXES = ['mongodb://', 'mongodb+srv://']

const USAGE = `Usage: node scripts/dedupe-claim-txid.js [options]

Deduplicate pin records that share one claim txid (PS010 C1), then create the
case-insensitive unique index on claimTxid.

Options:
  (no flag)            Dry run: report every duplicate group. No writes.
  --apply              Write the reconciliation audit log, delete duplicate
                       records, then create the unique index.
  --audit-log <path>   Reconciliation artifact path (default: ${DEFAULT_AUDIT_LOG_PATH}).
  --dburi <uri>        Override the connection string resolved from config.
  --collection <name>  Collection to migrate (default: ${DEFAULT_COLLECTION_NAME}).
  --confirm-prod       Required for --apply when SVC_ENV is prod.
  --help               Show this message.
`

// --- pure helpers -----------------------------------------------------------

// Claim txids are hex: C1 compares them case-insensitively. Grouping uses the
// same rule, and trims stray whitespace so a padded legacy value cannot dodge
// the dedupe. Note the index itself does NOT trim (see the caveat in
// dev-docs/claim-txid-dedupe-migration.md): blank strings are refused below.
export function normalizeTxid (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.toLowerCase()
}

// A real BCH transaction id is exactly 64 hex characters. The API's
// getPinByClaim() rejects anything else with a 422 before querying, while the
// unique index's partial filter only checks `$type: 'string'`. Validate the
// stored value itself (no trim): a whitespace-padded string is still indexed as
// stored and must be treated as a data finding, not silently normalised.
export const CLAIM_TXID_PATTERN = /^[0-9a-f]{64}$/i

export function isValidClaimTxid (value) {
  return typeof value === 'string' && CLAIM_TXID_PATTERN.test(value)
}

// CIDs are compared case-insensitively here because that is how the C1 and F9
// guards compare them (src/use-cases/ipfs.js). Used for the divergent-pinned-CID
// finding and for the `cid` entry of differingFields; the report itself still
// prints the CIDs exactly as stored.
export function normalizeCid (value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  return trimmed.toLowerCase()
}

function parseTime (value) {
  if (value === undefined || value === null) return null

  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? null : time
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const time = new Date(value).getTime()
    return Number.isNaN(time) ? null : time
  }

  return null
}

// Fallback creation time: the ObjectId embeds the insert time, so legacy
// records with no `createdAt` / `recordTime` can still be ordered.
export function getIdCreatedAtMs (doc = {}) {
  const id = doc._id

  if (id && typeof id.getTimestamp === 'function') {
    return parseTime(id.getTimestamp())
  }

  if (typeof id === 'string' && /^[0-9a-f]{24}$/i.test(id)) {
    return parseInt(id.slice(0, 8), 16) * 1000
  }

  return null
}

// The Pin schema (src/adapters/localdb/models/pins.js) does not declare
// timestamps, so `recordTime` (ms epoch, written by src/entities/pin.js) is the
// real ordering field. `createdAt` is still honoured first for records written
// by tooling that added it.
export function getCreatedAtMs (doc = {}) {
  return parseTime(doc.createdAt) ?? parseTime(doc.recordTime) ?? getIdCreatedAtMs(doc)
}

// Strength of the evidence a row carries about the claim. The labels come from
// the app (src/entities/pin-status.js), so "pinned" here is byte-for-byte the
// same `pinStatus` the public document reports.
export const PIN_STATUS_RANK = Object.freeze({
  [PIN_STATUS.PINNED]: 3,
  [PIN_STATUS.AWAITING_PIN]: 2,
  [PIN_STATUS.PENDING]: 1,
  [PIN_STATUS.REJECTED]: 0
})

export function getPinStatusRank (doc = {}) {
  const rank = PIN_STATUS_RANK[derivePinStatus(doc)]
  return rank === undefined ? 0 : rank
}

// Legacy evidence scorer, kept for the "we are about to delete a row that says
// the file is pinned" warning. Ordering does NOT use it any more: the
// pinStatus rank above is the primary rule.
export function getPinnedScore (doc = {}) {
  if (doc.dataPinned === true) return 2
  if (doc.validClaim === true) return 1
  return 0
}

export function isPinnedRecord (doc = {}) {
  return getPinnedScore(doc) > 0
}

// Sort order for "which record should survive". Strongest evidence first.
export function compareDocuments (a = {}, b = {}) {
  // 1. Keep the row that proves the most about the pin:
  //    pinned > awaiting-pin > pending > rejected.
  const statusDelta = getPinStatusRank(b) - getPinStatusRank(a)
  if (statusDelta !== 0) return statusDelta

  // 2. Then a validated claim beats a rejected/unvalidated one.
  const aValid = a.validClaim === true ? 1 : 0
  const bValid = b.validClaim === true ? 1 : 0
  if (aValid !== bValid) return bValid - aValid

  // 3. Then the earliest sighting - the truthful first record of this claim.
  //    An undated record never displaces a dated one (unknown sorts last).
  const aTime = getCreatedAtMs(a)
  const bTime = getCreatedAtMs(b)
  if (aTime === null && bTime !== null) return 1
  if (aTime !== null && bTime === null) return -1
  if (aTime !== null && bTime !== null && aTime !== bTime) return aTime - bTime

  // 4. Deterministic final tie-break so two runs pick the same keeper.
  const aId = String(a._id)
  const bId = String(b._id)
  if (aId === bId) return 0
  return aId < bId ? -1 : 1
}

export function chooseKeeper (docs = []) {
  if (docs.length === 0) return null
  return [...docs].sort(compareDocuments)[0]
}

// Integrity finding: two or more rows for one claim txid are PINNED and their
// CIDs differ. One claim cannot honestly back two files, so there is no safe
// keeper - a human must resolve which row is wrong.
export function findDivergentPinnedCids (docs = []) {
  const pinned = docs.filter(doc => derivePinStatus(doc) === PIN_STATUS.PINNED)
  if (pinned.length < 2) return null

  const cids = [...new Set(pinned.map(doc => normalizeCid(doc.cid)))]
  if (cids.length < 2) return null

  return {
    pinnedIds: pinned.map(doc => String(doc._id)),
    cids,
    storedCids: [...new Set(pinned.map(doc => (doc.cid === undefined ? null : doc.cid)))]
  }
}

// Fields compared between the kept and the dropped row of a duplicate group.
export const AUDIT_COMPARED_FIELDS = Object.freeze([
  'pinStatus',
  'validClaim',
  'dataPinned',
  'cid',
  'recordTime'
])

function comparableAuditField (field, doc = {}) {
  switch (field) {
    case 'pinStatus':
      return derivePinStatus(doc)
    case 'validClaim':
      if (doc.validClaim === true) return true
      if (doc.validClaim === false) return false
      return null
    case 'dataPinned':
      return doc.dataPinned === true
    case 'cid':
      return normalizeCid(doc.cid)
    case 'recordTime':
      return doc.recordTime === undefined ? null : doc.recordTime
    default:
      return undefined
  }
}

export function getDifferingFields (kept = {}, dropped = {}) {
  return AUDIT_COMPARED_FIELDS.filter(
    field => comparableAuditField(field, kept) !== comparableAuditField(field, dropped)
  )
}

export function summarizeAuditDoc (doc = {}) {
  return {
    _id: doc._id === undefined || doc._id === null ? null : String(doc._id),
    pinStatus: derivePinStatus(doc),
    recordTime: doc.recordTime === undefined ? null : doc.recordTime,
    cid: doc.cid === undefined ? null : doc.cid,
    validClaim: doc.validClaim === undefined ? null : doc.validClaim,
    dataPinned: doc.dataPinned === undefined ? null : doc.dataPinned
  }
}

// The reconciliation artifact for one dropped duplicate.
export function buildAuditRecord ({ claimTxid, kept, dropped }) {
  return {
    claimTxid,
    kept: summarizeAuditDoc(kept),
    dropped: summarizeAuditDoc(dropped),
    differingFields: getDifferingFields(kept, dropped)
  }
}

// Build the full reconciliation plan from raw pin documents. Pure: no I/O, so
// it can be tested and replayed before anything is deleted.
export function planDedupe (pins = []) {
  const groupsByTxid = new Map()
  const skipped = []
  const malformedByTxid = new Map()

  for (const pin of pins) {
    const txid = normalizeTxid(pin.claimTxid)
    if (!txid) {
      skipped.push(pin)
      continue
    }
    if (!isValidClaimTxid(pin.claimTxid)) {
      if (!malformedByTxid.has(txid)) malformedByTxid.set(txid, [])
      malformedByTxid.get(txid).push(pin)
    }
    if (!groupsByTxid.has(txid)) groupsByTxid.set(txid, [])
    groupsByTxid.get(txid).push(pin)
  }

  const groups = []
  const deletes = []
  const findings = []
  const artifacts = []

  for (const txid of [...groupsByTxid.keys()].sort()) {
    const docs = groupsByTxid.get(txid)
    if (docs.length < 2) continue

    const cids = docs.map(doc => doc.cid)

    // A group holding a malformed/legacy claim txid is a data finding, not a
    // dedupe decision. The partial index would include the string and the API
    // 422s on it, so never choose a keeper, delete a row or write an artifact
    // for the group; --apply refuses the whole run.
    const malformedDocs = docs.filter(doc => !isValidClaimTxid(doc.claimTxid))
    const invalidTxid = malformedDocs.length > 0

    // A group holding two PINNED rows with different CIDs is not a duplicate of
    // one claim; it is an integrity finding. Never pick a winner: no keeper, no
    // deletes, no artifact for that group.
    const finding = invalidTxid ? null : findDivergentPinnedCids(docs)
    const keeper = (invalidTxid || finding) ? null : chooseKeeper(docs)
    const doomed = keeper ? docs.filter(doc => doc !== keeper) : []
    const audits = keeper
      ? doomed.map(dropped => buildAuditRecord({ claimTxid: txid, kept: keeper, dropped }))
      : []

    groups.push({
      txid,
      docs,
      keeper,
      deletes: doomed,
      cids,
      // Distinguish a claim txid reused across CIDs (one txid -> several CIDs)
      // from plain duplicate inserts of the same claim (one txid -> repeated
      // CID).
      distinctCids: [...new Set(cids)].length,
      pinnedDeletes: doomed.filter(isPinnedRecord),
      finding,
      invalidTxid,
      malformedDocs,
      audits
    })

    deletes.push(...doomed)
    artifacts.push(...audits)
    if (finding) findings.push({ txid, ...finding })
  }

  // Every claim txid value that is not 64 hex characters, whether it is a
  // duplicate group or a singleton. A singleton still lands in the partial
  // index, so it is a finding the operator has to resolve before --apply too.
  const malformed = [...malformedByTxid.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([txid, docs]) => {
      const groupDocs = groupsByTxid.get(txid) || docs
      return {
        txid,
        storedTxids: [...new Set(docs.map(doc => doc.claimTxid))],
        ids: groupDocs.map(doc => String(doc._id)),
        duplicate: groupDocs.length > 1
      }
    })

  return {
    scanned: pins.length,
    groups,
    deletes,
    skipped,
    // Records that say the bytes are in IPFS and would still be deleted. Under
    // the strongest-evidence-first policy this can only happen when a second
    // pinned row for the same CID exists; the operator still gets to see it.
    pinnedDeletes: deletes.filter(isPinnedRecord),
    // Integrity findings (divergent pinned CIDs): --apply refuses while any
    // exist, and the dry run prints them prominently.
    findings,
    // Claim txids that are not 64-character hex. These are data findings too:
    // nothing is deduped for their groups and --apply refuses until an operator
    // fixes the rows (the partial index would otherwise cover them).
    malformed,
    // Reconciliation records --apply appends to the audit log, one per dropped
    // duplicate, before the first delete.
    artifacts
  }
}

export function describeDoc (doc = {}) {
  const created = getCreatedAtMs(doc)
  const createdLabel = created === null ? 'unknown' : new Date(created).toISOString()
  const flags = []
  if (doc.dataPinned !== undefined) flags.push(`dataPinned=${doc.dataPinned}`)
  if (doc.validClaim !== undefined) flags.push(`validClaim=${doc.validClaim}`)
  const suffix = flags.length > 0 ? ` ${flags.join(' ')}` : ''
  return `_id=${String(doc._id)} cid=${doc.cid} pinStatus=${derivePinStatus(doc)} createdAt=${createdLabel}${suffix}`
}

export function redactUri (uri) {
  if (typeof uri !== 'string') return ''
  return uri.replace(/\/\/[^/@]*:[^/@]*@/, '//***:***@')
}

export function parseArgs (argv = []) {
  const args = {
    apply: false,
    help: false,
    confirmProd: false,
    dburi: null,
    collection: null,
    auditLog: null
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]

    if (arg === '--apply') {
      args.apply = true
    } else if (arg === '--confirm-prod') {
      args.confirmProd = true
    } else if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--dburi' || arg === '--collection' || arg === '--audit-log') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} requires a value.`)
      }
      if (arg === '--dburi') args.dburi = value
      else if (arg === '--collection') args.collection = value
      else args.auditLog = value
      i++
    } else {
      throw new Error(`Unknown argument: ${arg}. Use --help for usage.`)
    }
  }

  return args
}

export function normalizeSvcEnv (raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null

  const value = raw.trim().toLowerCase()
  if (value === 'production') {
    throw new Error('SVC_ENV=production is not a value config/index.js recognises (it silently falls back to the development config). Use SVC_ENV=prod.')
  }
  if (!SVC_ENVS.includes(value)) return null

  return value === 'dev' ? 'development' : value
}

// Resolve what to connect to, or throw. The connection string always comes from
// the repo config (or an explicit override) - never from a hard-coded fallback
// when the target is production.
export function resolveDbTarget ({
  processEnv = process.env,
  config: serviceConfig = config,
  args = {},
  defaultCollectionName = DEFAULT_COLLECTION_NAME
} = {}) {
  const env = normalizeSvcEnv(processEnv.SVC_ENV)
  if (!env) {
    throw new Error('SVC_ENV must be set explicitly (development, test or prod). Refusing to guess: an unset SVC_ENV silently resolves to the development config.')
  }

  // Production refuses the hard-coded fallback DB URL in
  // config/env/production.js so it can never be reached by accident.
  if (env === 'prod' && !args.dburi && !processEnv.DBURL) {
    throw new Error('Refusing to use the production fallback connection string from config/env/production.js. Set DBURL (or pass --dburi) explicitly.')
  }

  const dbUri = args.dburi || (serviceConfig && serviceConfig.database)
  if (typeof dbUri !== 'string' || dbUri.trim() === '') {
    throw new Error(`Could not resolve a MongoDB connection string from config for SVC_ENV=${env}. Set DBURL or pass --dburi.`)
  }
  if (!MONGODB_URI_PREFIXES.some(prefix => dbUri.trim().startsWith(prefix))) {
    throw new Error(`Refusing to connect to '${redactUri(dbUri)}': it is not a mongodb:// or mongodb+srv:// URI.`)
  }

  const collectionName = args.collection || defaultCollectionName
  if (typeof collectionName !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(collectionName)) {
    throw new Error(`Invalid collection name: ${JSON.stringify(collectionName)}.`)
  }

  return { env, dbUri: dbUri.trim(), collectionName }
}

export function assertApplyAllowed ({ target = {}, args = {} } = {}) {
  if (target.env === 'prod' && !args.confirmProd) {
    throw new Error('Refusing to write to production without --confirm-prod. Run the dry run first.')
  }
}

export function resolveAuditLogPath ({ args = {} } = {}) {
  const path = args.auditLog === undefined || args.auditLog === null
    ? DEFAULT_AUDIT_LOG_PATH
    : args.auditLog
  if (typeof path !== 'string' || path.trim() === '') {
    throw new Error('The audit log path must be a non-empty string (--audit-log).')
  }
  return path
}

// Refuse to run while an integrity finding stands: two pinned rows with
// different CIDs are not a duplicate, and choosing between them would be a lie.
export function assertNoFindings (plan = {}) {
  const findings = plan.findings || []
  if (findings.length === 0) return

  const lines = findings.map(finding => `  claim txid ${finding.txid}: pinned rows ${finding.pinnedIds.join(', ')} -> CIDs ${finding.storedCids.join(', ')}`)
  throw new Error(`${findings.length} claim txid group(s) contain two or more PINNED rows with DIFFERENT CIDs. That is an integrity finding, not a duplicate, and this migration will not choose between them. Refusing to apply; no records were deleted and no index was created. Resolve these rows manually first:\n${lines.join('\n')}`)
}

// Preflight that runs BEFORE any write. Three refusals live here:
//  - a divergent-pinned-CID finding (see assertNoFindings),
//  - a claim txid that is not 64-character hex (the partial index would cover
//    it even though getPinByClaim() 422s on it), and
//  - the unique index is partial and matches every string value, so two blank
//    txids ('', '   ') would collide and make the index creation fail after the
//    dedupe deletes had already been applied. Records with the field missing or
//    null are fine (the partial index skips them).
export function assertPlanIsSafeToApply (plan = {}) {
  assertNoFindings(plan)

  const malformed = plan.malformed || []
  if (malformed.length > 0) {
    const lines = malformed.map(finding => {
      const values = finding.storedTxids.map(value => JSON.stringify(value)).join(', ')
      return `  claim txid ${values} (records ${finding.ids.join(', ')})`
    })
    throw new Error(`${malformed.length} malformed claim txid value(s) are not 64-character hex. The unique index is partial on $type: 'string', so it would cover these rows even though getPinByClaim() rejects them with a 422. They are data findings, not duplicates: no keeper was chosen and nothing was deleted for their groups. Refusing to apply; resolve these rows manually first:\n${lines.join('\n')}`)
  }

  const blanks = (plan.skipped || []).filter(pin => typeof pin.claimTxid === 'string')
  if (blanks.length > 0) {
    throw new Error(`${blanks.length} pin record(s) carry a blank claimTxid. The unique index treats all blank strings as one value, so it would fail after the dedupe. Clean those records up manually first (ids: ${blanks.slice(0, 10).map(pin => String(pin._id)).join(', ')}${blanks.length > 10 ? ', ...' : ''}).`)
  }
}

// Case-insensitive unique index. `partialFilterExpression` keeps records with a
// missing/null txid out of the index: a plain unique index would treat every
// `null` as the same value and refuse to build on any collection that holds
// more than one legacy record without a claim txid.
export function buildUniqueIndexSpec () {
  return {
    key: { claimTxid: 1 },
    options: {
      name: UNIQUE_INDEX_NAME,
      unique: true,
      collation: { ...TXID_COLLATION },
      partialFilterExpression: { claimTxid: { $type: 'string' } }
    }
  }
}

export function indexHasKey (index = {}, key = {}) {
  return JSON.stringify(index.key) === JSON.stringify(key)
}

export function isCompatibleUniqueIndex (index = {}, spec = buildUniqueIndexSpec()) {
  if (!index || index.unique !== true) return false

  const collation = index.collation || {}
  if (collation.locale !== spec.options.collation.locale) return false
  if (Number(collation.strength) !== spec.options.collation.strength) return false

  const partial = index.partialFilterExpression
  if (!partial || !partial.claimTxid || partial.claimTxid.$type !== 'string') return false

  return true
}

export async function listIndexes (collection) {
  try {
    return await collection.indexes()
  } catch (err) {
    // A collection that has never been created has no indexes.
    if (err && (err.code === 26 || err.codeName === 'NamespaceNotFound')) return []
    throw err
  }
}

// Read-only view of the index state, used by the dry run.
export async function describeIndexState ({ collection }) {
  const spec = buildUniqueIndexSpec()
  const indexes = await listIndexes(collection)
  const sameKey = indexes.filter(index => indexHasKey(index, spec.key))

  if (sameKey.some(index => isCompatibleUniqueIndex(index, spec))) {
    return { present: true, compatible: true, conflicts: [], summary: 'already present (case-insensitive unique)' }
  }

  if (sameKey.length > 0) {
    const names = sameKey.map(index => index.name).join(', ')
    return {
      present: false,
      compatible: false,
      conflicts: sameKey,
      summary: `BLOCKED: a different index on claimTxid exists (${names}); it must be dropped manually before --apply`
    }
  }

  return { present: false, compatible: false, conflicts: [], summary: `missing; --apply would create ${UNIQUE_INDEX_NAME}` }
}

export function formatReport ({
  plan,
  target = {},
  mode = 'dry-run',
  indexState,
  auditLogPath = DEFAULT_AUDIT_LOG_PATH
} = {}) {
  const lines = []
  const findings = plan.findings || []
  const malformed = plan.malformed || []
  const artifacts = plan.artifacts || []

  lines.push('=== PS010 C1 dedupe / unique-index migration (claim txid) ===')
  lines.push(`Mode: ${mode}${mode === 'apply' ? ' (WRITES ENABLED)' : ' (read-only: no writes)'}`)
  lines.push(`Environment: ${target.env}`)
  lines.push(`Database: ${redactUri(target.dbUri)}`)
  lines.push(`Collection: ${target.collectionName}`)
  if (indexState && indexState.summary) {
    lines.push(`Unique index ${UNIQUE_INDEX_NAME}: ${indexState.summary}`)
  }
  lines.push('')
  lines.push(`Pin records scanned: ${plan.scanned}`)
  lines.push(`Records with no claim txid (ignored): ${plan.skipped.length}`)
  lines.push(`Claim txids with duplicates: ${plan.groups.length}`)
  lines.push(`Records to delete: ${plan.deletes.length}`)
  lines.push(`Reconciliation records: ${artifacts.length} (JSON lines -> ${auditLogPath}, written before the first delete)`)
  lines.push(`Integrity findings (divergent pinned CIDs): ${findings.length}`)
  lines.push(`Malformed claim txids (not 64-hex): ${malformed.length}`)

  if (findings.length > 0) {
    lines.push('')
    lines.push('########################################################################')
    lines.push(`FINDING: ${findings.length} claim txid(s) have TWO OR MORE PINNED ROWS WITH DIFFERENT CIDs.`)
    lines.push('This is not a duplicate of one claim: one claim txid cannot honestly back two files.')
    lines.push('No keeper is chosen and NOTHING is deleted for these groups. --apply refuses to run')
    lines.push('until a human resolves them (there is no --force override for a data decision).')
    for (const finding of findings) {
      lines.push('')
      lines.push(`  claim txid ${finding.txid}`)
      lines.push(`    pinned rows: ${finding.pinnedIds.join(', ')}`)
      lines.push(`    CIDs:        ${finding.storedCids.join(', ')}`)
    }
    lines.push('########################################################################')
  }

  if (malformed.length > 0) {
    lines.push('')
    lines.push('########################################################################')
    lines.push(`MALFORMED CLAIM TXID: ${malformed.length} claim txid value(s) are NOT 64-character hex.`)
    lines.push('The unique index is partial on $type: \'string\', so it would include these rows even')
    lines.push('though getPinByClaim() rejects malformed txids with a 422. They are data findings, not')
    lines.push('duplicates: no keeper is chosen, NOTHING is deleted, and no reconciliation record is')
    lines.push('written for their groups. --apply refuses the whole run until an operator resolves them.')
    for (const finding of malformed) {
      lines.push('')
      lines.push(`  malformed claim txid: ${finding.storedTxids.map(value => JSON.stringify(value)).join(', ')}`)
      lines.push(`    records: ${finding.ids.join(', ')}`)
      lines.push(`    duplicate group: ${finding.duplicate ? 'yes' : 'no (singleton, still indexed)'}`)
    }
    lines.push('########################################################################')
  }

  if (plan.groups.length === 0) {
    lines.push('')
    lines.push('No duplicate claim txids found. Nothing to dedupe.')
  }

  for (const group of plan.groups) {
    lines.push('')
    lines.push(`Duplicate claim txid: ${group.txid}`)
    lines.push(`  records: ${group.docs.length}  distinct CIDs: ${group.distinctCids}`)
    lines.push('  CIDs:')
    for (const cid of [...new Set(group.cids)]) lines.push(`    - ${cid}`)

    if (group.invalidTxid) {
      lines.push('  MALFORMED claim txid (not 64-hex): no keeper chosen, nothing deleted, no reconciliation record.')
      lines.push(`  offending value(s): ${group.malformedDocs.map(doc => JSON.stringify(doc.claimTxid)).join(', ')}`)
      for (const doc of group.docs) lines.push(`    ${describeDoc(doc)}`)
      continue
    }

    if (group.finding) {
      lines.push('  FINDING: divergent pinned CIDs - no keeper chosen, nothing deleted.')
      for (const doc of group.docs) lines.push(`    ${describeDoc(doc)}`)
      continue
    }

    lines.push('  KEEP (strongest evidence):')
    lines.push(`    ${describeDoc(group.keeper)}`)
    lines.push('  DELETE:')
    for (const doc of group.deletes) lines.push(`    ${describeDoc(doc)}`)
    for (const audit of group.audits) {
      lines.push(`  RECONCILE: differingFields=${JSON.stringify(audit.differingFields)} (kept ${audit.kept._id} <- dropped ${audit.dropped._id})`)
    }
    if (group.pinnedDeletes.length > 0) {
      lines.push(`  WARNING: ${group.pinnedDeletes.length} record(s) marked dataPinned/validClaim would be deleted alongside another pinned record for the same claim txid. The bytes in IPFS/Helia are untouched; only the DB row goes away.`)
    }
  }

  if (plan.pinnedDeletes.length > 0) {
    lines.push('')
    lines.push(`WARNING: ${plan.pinnedDeletes.length} pinned/valid claim record(s) in total would be deleted.`)
  }

  return lines.join('\n')
}

// --- I/O --------------------------------------------------------------------

// Append one JSON object per line. Nothing is written when there is nothing to
// reconcile, so a clean dry run never creates the audit file.
export async function writeAuditRecords ({
  records = [],
  path = DEFAULT_AUDIT_LOG_PATH,
  appendFile = fsAppendFile
} = {}) {
  if (records.length === 0) return { written: 0, path }

  const payload = records.map(record => JSON.stringify(record)).join('\n') + '\n'
  await appendFile(path, payload, { encoding: 'utf8' })

  return { written: records.length, path }
}

export async function ensureUniqueIndex ({ collection, log = console.log }) {
  const spec = buildUniqueIndexSpec()
  const state = await describeIndexState({ collection })

  if (state.compatible) {
    log(`Unique index ${UNIQUE_INDEX_NAME} already present; leaving it as is.`)
    return { created: false, name: UNIQUE_INDEX_NAME }
  }

  if (state.conflicts.length > 0) {
    const names = state.conflicts.map(index => index.name).join(', ')
    throw new Error(`Collection already has a different index on claimTxid (${names}). This migration will not silently drop an index it did not create: drop it manually (db.<collection>.dropIndex("<name>")) and re-run --apply.`)
  }

  await collection.createIndex(spec.key, spec.options)
  log(`Created case-insensitive unique index ${UNIQUE_INDEX_NAME} on ${JSON.stringify(spec.key)} with collation ${JSON.stringify(spec.options.collation)}.`)
  return { created: true, name: UNIQUE_INDEX_NAME }
}

// The MongoDB driver reports a unique-index violation as code 11000 (and some
// legacy paths/topologies as 11001), usually with codeName 'DuplicateKey'.
// Treat both shapes as the EXPECTED race between a live write and the index
// build, not as an unexpected crash.
export function isDuplicateKeyError (err) {
  if (!err) return false
  const code = err.code ?? (err.cause && err.cause.code)
  if (Number(code) === 11000 || Number(code) === 11001) return true
  return err.codeName === 'DuplicateKey' || Boolean(err.cause && err.cause.codeName === 'DuplicateKey')
}

// Re-derive the plan from the CURRENT database state. Used by main for the
// initial plan and by applyDedupe for the one re-dedupe after a duplicate-key
// race. Nothing is cached: an interrupted run simply sees what is left.
export async function loadDedupePlan ({ collection, projection = PROJECTION } = {}) {
  const cursor = await collection.find({}, { projection })
  const pins = await cursor.toArray()
  return planDedupe(pins)
}

// Write the reconciliation artifact, delete everything the plan marks as a
// duplicate, then (and only then) create the unique index. The artifact is
// flushed BEFORE the first delete: a crash must never lose the record of what
// was removed.
export async function applyDedupe ({
  collection,
  plan,
  auditLogPath = DEFAULT_AUDIT_LOG_PATH,
  appendFile,
  log = console.log,
  loadPlan = loadDedupePlan
}) {
  let auditWritten = 0
  const deleted = []

  // One complete write pass over a plan derived from the current DB state.
  // assertPlanIsSafeToApply also guards the re-derived plan: a live write that
  // introduces a malformed txid or a divergent-pinned finding must not be
  // silently deleted, and we must not build the index over it.
  const applyPass = async (passPlan) => {
    assertPlanIsSafeToApply(passPlan)

    const audit = await writeAuditRecords({ records: passPlan.artifacts || [], path: auditLogPath, appendFile })
    auditWritten += audit.written
    if (audit.written > 0) {
      log(`wrote ${audit.written} reconciliation record(s) to ${audit.path}`)
    }

    for (const doc of passPlan.deletes) {
      const result = await collection.deleteOne({ _id: doc._id })
      const deletedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : null
      log(`deleted _id=${String(doc._id)} txid=${doc.claimTxid} cid=${doc.cid} pinStatus=${derivePinStatus(doc)} deletedCount=${deletedCount}`)
      deleted.push({ _id: doc._id, txid: doc.claimTxid, cid: doc.cid, deletedCount })
    }
  }

  await applyPass(plan)

  let index
  let rededuped = false

  try {
    index = await ensureUniqueIndex({ collection, log })
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err

    log(`Unique index ${UNIQUE_INDEX_NAME} could not be built: MongoDB reported duplicate key (code ${err.code || err.codeName}). A live write arrived after the dedupe pass and before the index build. Re-reading the collection, running one more dedupe pass and retrying the index build once.`)

    const retryPlan = await loadPlan({ collection })
    log(`Dedupe re-pass: ${retryPlan.groups.length} duplicate group(s), ${retryPlan.deletes.length} record(s) to delete, ${(retryPlan.artifacts || []).length} reconciliation record(s).`)
    await applyPass(retryPlan)
    rededuped = true

    try {
      index = await ensureUniqueIndex({ collection, log })
    } catch (retryErr) {
      if (!isDuplicateKeyError(retryErr)) throw retryErr

      const message = `STOP: unique index ${UNIQUE_INDEX_NAME} still cannot be built after one dedupe re-pass (MongoDB duplicate key ${retryErr.code || retryErr.codeName}; first failure ${err.code || err.codeName}). A live write is racing the migration on claimTxid. No further records were deleted and the unique index was NOT created: the run is incomplete. Stop writes to this collection (or let traffic settle) and re-run --apply; it will re-derive the plan from the current database state. Deleted ${deleted.length} duplicate record(s) in total; wrote ${auditWritten} reconciliation record(s) to ${auditLogPath}.`
      log(message)

      const stopError = new Error(message)
      stopError.code = retryErr.code
      stopError.duplicateKey = true
      stopError.deleted = deleted.length
      stopError.auditWritten = auditWritten
      throw stopError
    }
  }

  return { audit: { written: auditWritten, path: auditLogPath }, deleted, index, rededuped }
}

export async function main (argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || console.log
  const processEnv = deps.processEnv || process.env
  const serviceConfig = deps.config || config
  const appendFile = deps.appendFile || fsAppendFile
  const connect = deps.connect || (async (uri) => {
    await mongoose.connect(uri)
    return mongoose.connection.db
  })
  const disconnect = deps.disconnect || (() => mongoose.disconnect())

  const args = parseArgs(argv)
  if (args.help) {
    log(USAGE)
    return { mode: 'help' }
  }

  // Resolve the artifact path before connecting so a bad --audit-log value
  // fails before anything is read, let alone deleted.
  const auditLogPath = resolveAuditLogPath({ args })

  const target = resolveDbTarget({ processEnv, config: serviceConfig, args })
  if (args.apply) assertApplyAllowed({ target, args })

  const mode = args.apply ? 'apply' : 'dry-run'
  log(`Connecting to ${redactUri(target.dbUri)} (SVC_ENV=${target.env}, collection=${target.collectionName})`)

  const db = await connect(target.dbUri)

  try {
    const collection = db.collection(target.collectionName)
    const plan = await loadDedupePlan({ collection })

    const indexState = await describeIndexState({ collection })
    log(formatReport({ plan, target, mode, indexState, auditLogPath }))

    // Fail closed before the first delete: a divergent-pinned-CID finding or a
    // blank-txid record would make the run wrong or the unique index impossible
    // to build after the dedupe had already run. The report above is printed
    // first so the operator sees the finding block that caused the refusal.
    if (args.apply) assertPlanIsSafeToApply(plan)

    if (!args.apply) {
      log('')
      log('Dry run: no writes were made. Re-run with --apply to dedupe and create the unique index.')
      if (plan.findings.length > 0) {
        log(`NOTE: ${plan.findings.length} integrity finding(s) above must be resolved by hand; --apply will refuse to run until they are.`)
      }
      if (plan.malformed.length > 0) {
        log(`NOTE: ${plan.malformed.length} malformed claim txid value(s) above must be resolved by hand; --apply will refuse to run until they are.`)
      }
      return { mode, target, plan, indexState, auditLogPath }
    }

    const applied = await applyDedupe({ collection, plan, auditLogPath, appendFile, log })
    log('')
    log(`Done. Deleted ${applied.deleted.length} duplicate record(s). Reconciliation records written to ${applied.audit.path}: ${applied.audit.written}. Unique index: ${applied.index.created ? 'created' : 'already present'}.`)
    return { mode, target, plan, indexState, auditLogPath, applied }
  } finally {
    await disconnect()
  }
}

function isMainModule (moduleUrl) {
  if (!process.argv[1]) return false
  try {
    return moduleUrl === url.pathToFileURL(process.argv[1]).href
  } catch (err) {
    return false
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then(() => {
      // Nothing pending: the script exits with its own connection closed.
    })
    .catch(err => {
      console.error(`\nMigration failed: ${err.message}`)
      if (err.stack) console.error(err.stack)
      process.exitCode = 1
    })
}
