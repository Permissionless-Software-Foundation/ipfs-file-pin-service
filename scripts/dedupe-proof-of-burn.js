/*
  PS010 "one payment, one claim" (F9) dedupe + unique-index migration.

  PR #88 (commit 07d5133) made processPinClaim() soft-reject (F9) a payment txid
  that is reused for a DIFFERENT CID. It deliberately did not add a unique index
  on `proofOfBurnTxid`, because deployments that predate F9 (cb09 public node +
  cb01 Cash Box) may still hold duplicate pin records produced by an earlier
  free-pin bug: one public payment txid backing many CIDs.

  This script is the follow-up, and it is migration-only:

  1. DRY RUN (default): group pin records by `proofOfBurnTxid`
     (case-insensitively), print each duplicate group and the exact record that
     would be kept plus the records that would be deleted. It performs NO
     writes.
  2. `--apply`: delete the non-kept records of each duplicate group, logging
     every deletion with its _id and txid, then create a case-insensitive
     unique index on `proofOfBurnTxid`.

  KEEP POLICY (per duplicate group):
  - Prefer the earliest creation time (`createdAt`, else `recordTime`, else the
    ObjectId timestamp - the current Pin schema has no `createdAt`, so
    `recordTime` / the ObjectId are the normal cases).
  - On a tie (same/missing creation time), prefer the record that proves real
    work: `dataPinned === true` beats `validClaim === true`, which beats
    neither.
  - Any remaining tie is broken deterministically by `_id` so repeated runs
    agree with each other.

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
    silently succeed as non-unique) if duplicates were left behind.
  - The unique index is NOT declared in the app schema or the boot path:
    mongoose autoIndex on a dirty DB would break service startup. Keep it
    migration-only. No index of any kind is declared on `proofOfBurnTxid` in
    src/adapters/localdb/models/pins.js on purpose: a plain (non-unique)
    `proofOfBurnTxid_1` index there would collide with the index this migration
    creates and make every `--apply` run stop with a conflict error.

  EXECUTION IS DEVOPS-ONLY, AFTER F9 HAS BEEN DEPLOYED AND TESTED.
  Run against a staging copy of the production dump first.

  Usage:
    SVC_ENV=prod DBURL=mongodb://user:pass@host:port/db \
      node scripts/dedupe-proof-of-burn.js                 # dry run
    SVC_ENV=prod DBURL=mongodb://user:pass@host:port/db \
      node scripts/dedupe-proof-of-burn.js --apply --confirm-prod
*/

// npm libraries
import mongoose from 'mongoose'

// Local libraries
import config from '../config/index.js'
import Pins from '../src/adapters/localdb/models/pins.js'

// Hack to get __dirname back.
// https://blog.logrocket.com/alternatives-dirname-node-js-es-modules/
import * as url from 'url'

// Collation used by the unique index. `strength: 2` ignores case but not
// diacritics, which matches F9's case-insensitive txid comparison
// (`{ $regex: '^<txid>$', $options: 'i' }` in src/use-cases/ipfs.js) without
// also folding unrelated characters together.
export const TXID_COLLATION = Object.freeze({ locale: 'en', strength: 2 })

export const UNIQUE_INDEX_NAME = 'proofOfBurnTxid_unique_ci'

// The Pins model ('pin' -> 'pins') is the source of truth for the collection
// name; --collection exists only for non-standard deployments.
export const DEFAULT_COLLECTION_NAME = Pins.collection.name

// Only the fields the reconciliation policy and the report need, so the scan
// stays small even on a multi-GB pins collection.
export const PROJECTION = Object.freeze({
  _id: 1,
  proofOfBurnTxid: 1,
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

const USAGE = `Usage: node scripts/dedupe-proof-of-burn.js [options]

Deduplicate pin records that share one payment txid (PS010 F9), then create the
case-insensitive unique index on proofOfBurnTxid.

Options:
  (no flag)            Dry run: report every duplicate group. No writes.
  --apply              Delete duplicate records, then create the unique index.
  --dburi <uri>        Override the connection string resolved from config.
  --collection <name>  Collection to migrate (default: ${DEFAULT_COLLECTION_NAME}).
  --confirm-prod       Required for --apply when SVC_ENV=prod.
  --help               Show this message.
`

// --- pure helpers -----------------------------------------------------------

// Payment txids are hex: F9 compares them case-insensitively. Grouping uses the
// same rule, and trims stray whitespace so a padded legacy value cannot dodge
// the dedupe. Note the index itself does NOT trim (see the caveat in
// dev-docs/proof-of-burn-dedupe-migration.md): blank strings are refused below.
export function normalizeTxid (value) {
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

// How much a record proves about the pin itself. `dataPinned` means the bytes
// are actually in the local IPFS node; `validClaim` means the claim was paid
// but may still be waiting for the download.
export function getPinnedScore (doc = {}) {
  if (doc.dataPinned === true) return 2
  if (doc.validClaim === true) return 1
  return 0
}

export function isPinnedRecord (doc = {}) {
  return getPinnedScore(doc) > 0
}

// Sort order for "which record should survive".
export function compareDocuments (a = {}, b = {}) {
  const aTime = getCreatedAtMs(a)
  const bTime = getCreatedAtMs(b)

  // 1. Earliest creation time wins. An undated record never displaces a dated
  //    one (unknown sorts last).
  if (aTime === null && bTime !== null) return 1
  if (aTime !== null && bTime === null) return -1
  if (aTime !== null && bTime !== null && aTime !== bTime) return aTime - bTime

  // 2. Tie: keep the record that proves the pin actually happened.
  const pinnedDelta = getPinnedScore(b) - getPinnedScore(a)
  if (pinnedDelta !== 0) return pinnedDelta

  // 3. Deterministic final tie-break so two runs pick the same keeper.
  const aId = String(a._id)
  const bId = String(b._id)
  if (aId === bId) return 0
  return aId < bId ? -1 : 1
}

export function chooseKeeper (docs = []) {
  if (docs.length === 0) return null
  return [...docs].sort(compareDocuments)[0]
}

// Build the full reconciliation plan from raw pin documents. Pure: no I/O, so
// it can be tested and replayed before anything is deleted.
export function planDedupe (pins = []) {
  const groupsByTxid = new Map()
  const skipped = []

  for (const pin of pins) {
    const txid = normalizeTxid(pin.proofOfBurnTxid)
    if (!txid) {
      skipped.push(pin)
      continue
    }
    if (!groupsByTxid.has(txid)) groupsByTxid.set(txid, [])
    groupsByTxid.get(txid).push(pin)
  }

  const groups = []
  const deletes = []

  for (const txid of [...groupsByTxid.keys()].sort()) {
    const docs = groupsByTxid.get(txid)
    if (docs.length < 2) continue

    const keeper = chooseKeeper(docs)
    const doomed = docs.filter(doc => doc !== keeper)
    const cids = docs.map(doc => doc.cid)
    const pinnedDeletes = doomed.filter(isPinnedRecord)

    groups.push({
      txid,
      docs,
      keeper,
      deletes: doomed,
      cids,
      // Distinguish the free-pin bug (one txid -> several CIDs) from plain
      // duplicate inserts of the same claim (one txid -> repeated CID).
      distinctCids: [...new Set(cids)].length,
      pinnedDeletes
    })
    deletes.push(...doomed)
  }

  return {
    scanned: pins.length,
    groups,
    deletes,
    skipped,
    // Records that are actually pinned and would still be deleted: the
    // createdAt-first policy wins over pinned-ness, so the operator must see it.
    pinnedDeletes: deletes.filter(isPinnedRecord)
  }
}

export function describeDoc (doc = {}) {
  const created = getCreatedAtMs(doc)
  const createdLabel = created === null ? 'unknown' : new Date(created).toISOString()
  const flags = []
  if (doc.dataPinned !== undefined) flags.push(`dataPinned=${doc.dataPinned}`)
  if (doc.validClaim !== undefined) flags.push(`validClaim=${doc.validClaim}`)
  const suffix = flags.length > 0 ? ` ${flags.join(' ')}` : ''
  return `_id=${String(doc._id)} cid=${doc.cid} createdAt=${createdLabel}${suffix}`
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
    collection: null
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]

    if (arg === '--apply') {
      args.apply = true
    } else if (arg === '--confirm-prod') {
      args.confirmProd = true
    } else if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--dburi' || arg === '--collection') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} requires a value.`)
      }
      if (arg === '--dburi') args.dburi = value
      else args.collection = value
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

// Preflight that runs BEFORE any write. The unique index is partial and matches
// every string value, so two blank txids ('', '   ') would collide and make the
// index creation fail after the dedupe deletes had already been applied. Records
// with the field missing or null are fine (the partial index skips them).
export function assertPlanIsSafeToApply (plan = {}) {
  const blanks = (plan.skipped || []).filter(pin => typeof pin.proofOfBurnTxid === 'string')
  if (blanks.length > 0) {
    throw new Error(`${blanks.length} pin record(s) carry a blank proofOfBurnTxid. The unique index treats all blank strings as one value, so it would fail after the dedupe. Clean those records up manually first (ids: ${blanks.slice(0, 10).map(pin => String(pin._id)).join(', ')}${blanks.length > 10 ? ', ...' : ''}).`)
  }
}

// Case-insensitive unique index. `partialFilterExpression` keeps records with a
// missing/null txid out of the index: a plain unique index would treat every
// `null` as the same value and refuse to build on any collection that holds
// more than one legacy record without a payment txid.
export function buildUniqueIndexSpec () {
  return {
    key: { proofOfBurnTxid: 1 },
    options: {
      name: UNIQUE_INDEX_NAME,
      unique: true,
      collation: { ...TXID_COLLATION },
      partialFilterExpression: { proofOfBurnTxid: { $type: 'string' } }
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
  if (!partial || !partial.proofOfBurnTxid || partial.proofOfBurnTxid.$type !== 'string') return false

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
      summary: `BLOCKED: a different index on proofOfBurnTxid exists (${names}); it must be dropped manually before --apply`
    }
  }

  return { present: false, compatible: false, conflicts: [], summary: `missing; --apply would create ${UNIQUE_INDEX_NAME}` }
}

export function formatReport ({ plan, target = {}, mode = 'dry-run', indexState } = {}) {
  const lines = []

  lines.push('=== PS010 F9 dedupe / unique-index migration ===')
  lines.push(`Mode: ${mode}${mode === 'apply' ? ' (WRITES ENABLED)' : ' (read-only: no writes)'}`)
  lines.push(`Environment: ${target.env}`)
  lines.push(`Database: ${redactUri(target.dbUri)}`)
  lines.push(`Collection: ${target.collectionName}`)
  if (indexState && indexState.summary) {
    lines.push(`Unique index ${UNIQUE_INDEX_NAME}: ${indexState.summary}`)
  }
  lines.push('')
  lines.push(`Pin records scanned: ${plan.scanned}`)
  lines.push(`Records with no payment txid (ignored): ${plan.skipped.length}`)
  lines.push(`Payment txids with duplicates: ${plan.groups.length}`)
  lines.push(`Records to delete: ${plan.deletes.length}`)

  if (plan.groups.length === 0) {
    lines.push('')
    lines.push('No duplicate payment txids found. Nothing to dedupe.')
  }

  for (const group of plan.groups) {
    lines.push('')
    lines.push(`Duplicate payment txid: ${group.txid}`)
    lines.push(`  records: ${group.docs.length}  distinct CIDs: ${group.distinctCids}`)
    lines.push('  CIDs:')
    for (const cid of [...new Set(group.cids)]) lines.push(`    - ${cid}`)
    lines.push('  KEEP:')
    lines.push(`    ${describeDoc(group.keeper)}`)
    lines.push('  DELETE:')
    for (const doc of group.deletes) lines.push(`    ${describeDoc(doc)}`)
    if (group.pinnedDeletes.length > 0) {
      lines.push(`  WARNING: ${group.pinnedDeletes.length} record(s) marked dataPinned/validClaim would be deleted (the createdAt-first policy beats pinned-ness). The bytes in IPFS/Helia are untouched; only the DB record goes away.`)
    }
  }

  if (plan.pinnedDeletes.length > 0) {
    lines.push('')
    lines.push(`WARNING: ${plan.pinnedDeletes.length} pinned/valid claim record(s) in total would be deleted.`)
  }

  return lines.join('\n')
}

// --- I/O --------------------------------------------------------------------

export async function ensureUniqueIndex ({ collection, log = console.log }) {
  const spec = buildUniqueIndexSpec()
  const state = await describeIndexState({ collection })

  if (state.compatible) {
    log(`Unique index ${UNIQUE_INDEX_NAME} already present; leaving it as is.`)
    return { created: false, name: UNIQUE_INDEX_NAME }
  }

  if (state.conflicts.length > 0) {
    const names = state.conflicts.map(index => index.name).join(', ')
    throw new Error(`Collection already has a different index on proofOfBurnTxid (${names}). This migration will not silently drop an index it did not create: drop it manually (db.<collection>.dropIndex("<name>")) and re-run --apply.`)
  }

  await collection.createIndex(spec.key, spec.options)
  log(`Created case-insensitive unique index ${UNIQUE_INDEX_NAME} on ${JSON.stringify(spec.key)} with collation ${JSON.stringify(spec.options.collation)}.`)
  return { created: true, name: UNIQUE_INDEX_NAME }
}

// Delete everything the plan marks as a duplicate, then (and only then) create
// the unique index.
export async function applyDedupe ({ collection, plan, log = console.log }) {
  const deleted = []

  for (const doc of plan.deletes) {
    const result = await collection.deleteOne({ _id: doc._id })
    const deletedCount = result && typeof result.deletedCount === 'number' ? result.deletedCount : null
    log(`deleted _id=${String(doc._id)} txid=${doc.proofOfBurnTxid} cid=${doc.cid} deletedCount=${deletedCount}`)
    deleted.push({ _id: doc._id, txid: doc.proofOfBurnTxid, cid: doc.cid, deletedCount })
  }

  const index = await ensureUniqueIndex({ collection, log })

  return { deleted, index }
}

export async function main (argv = process.argv.slice(2), deps = {}) {
  const log = deps.log || console.log
  const processEnv = deps.processEnv || process.env
  const serviceConfig = deps.config || config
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

  const target = resolveDbTarget({ processEnv, config: serviceConfig, args })
  if (args.apply) assertApplyAllowed({ target, args })

  const mode = args.apply ? 'apply' : 'dry-run'
  log(`Connecting to ${redactUri(target.dbUri)} (SVC_ENV=${target.env}, collection=${target.collectionName})`)

  const db = await connect(target.dbUri)

  try {
    const collection = db.collection(target.collectionName)
    const cursor = await collection.find({}, { projection: PROJECTION })
    const pins = await cursor.toArray()
    const plan = planDedupe(pins)

    // Fail closed before the first delete: a blank-txid record would make the
    // unique index impossible to build after the dedupe had already run.
    if (args.apply) assertPlanIsSafeToApply(plan)

    const indexState = await describeIndexState({ collection })
    log(formatReport({ plan, target, mode, indexState }))

    if (!args.apply) {
      log('')
      log('Dry run: no writes were made. Re-run with --apply to dedupe and create the unique index.')
      return { mode, target, plan, indexState }
    }

    const applied = await applyDedupe({ collection, plan, log })
    log('')
    log(`Done. Deleted ${applied.deleted.length} duplicate record(s). Unique index: ${applied.index.created ? 'created' : 'already present'}.`)
    return { mode, target, plan, indexState, applied }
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
