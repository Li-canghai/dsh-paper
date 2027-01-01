// One-way migration binding for the legacy runtime. No legacy data is deleted or rewritten.
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'
import { initializeStore, openStore } from './next-store.js'
import { historyRows } from './next-history.js'
import { importLegacyBatched, isManagedStore, managedStorePath } from './next-import.js'
import { legacySessions, preferenceValue, legacyPreferences } from './paper-preferences.js'
import { processAlive } from './next-batches.js'

export const ACTIVATION_DIR = 'storage-next-activation'
export const STATES = Object.freeze(['legacy', 'importing', 'active'])
export class ActivationError extends Error {
  constructor(code, message, options = {}) {
    super(message, { cause: options.cause })
    this.name = 'ActivationError'
    this.code = code
    if (options.stage !== undefined) this.stage = options.stage
    if (options.reasons !== undefined) this.reasons = Object.freeze([...options.reasons])
    if (options.committed !== undefined) this.committed = options.committed
    if (options.state !== undefined) this.state = options.state
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const inFlight = new Map()
const EXCLUDED_FILES = Object.freeze({
  'tasks.json': 'tasks', 'parse-export.json': 'parse-export',
  'usage.json': 'usage', 'trash-log.json': 'trash-log',
})
const EXCLUDED_DIRS = Object.freeze({
  cache: 'caches', 'tex-cache': 'caches', documents: 'parse scratch', outlines: 'parse scratch',
  'page-images': 'caches', 'pdf-analysis-downloads': 'downloads', index: 'caches',
})

function error(code, message, options) { return new ActivationError(code, message, options) }
function inputError(message) { return error('ACTIVATION_INPUT_INVALID', message) }
function recordError(message, cause) { return error('ACTIVATION_RECORD_INVALID', message, { cause }) }
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
function inside(root, path) {
  const rel = relative(root, path)
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
function rootArgument(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) throw inputError('Expected an absolute legacy runtime path')
  const path = resolve(value)
  if (path === dirname(path)) throw inputError('Refusing a filesystem root as the legacy runtime')
  return path
}

function existingDirectory(value, label) {
  const path = rootArgument(value)
  let stat
  try { stat = lstatSync(path) } catch { throw inputError(label + ' must be an existing ordinary directory') }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw inputError(label + ' must be an existing ordinary directory')
  const canonical = realpathSync.native(path)
  if (!samePath(path, canonical)) throw inputError(label + ' must not traverse a link or junction')
  return canonical
}

function targetCandidate(value) {
  const path = rootArgument(value)
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw inputError('The activation target must be a new directory')
    const canonical = realpathSync.native(path)
    if (!samePath(path, canonical)) throw inputError('The activation target must not traverse a link or junction')
    return canonical
  } catch (cause) {
    if (cause instanceof ActivationError) throw cause
    if (cause?.code !== 'ENOENT') throw inputError('The activation target path is unavailable')
  }
  let ancestor = dirname(path)
  while (true) {
    try {
      const stat = lstatSync(ancestor)
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw inputError('The activation target has a non-directory ancestor')
      const canonical = realpathSync.native(ancestor)
      if (!samePath(ancestor, canonical)) throw inputError('The activation target must not traverse a link or junction')
      const suffix = relative(ancestor, path)
      if (!suffix || isAbsolute(suffix) || suffix === '..' || suffix.startsWith('..' + sep)) throw inputError('Invalid activation target')
      return join(canonical, suffix)
    } catch (cause) {
      if (cause instanceof ActivationError) throw cause
      if (cause?.code !== 'ENOENT') throw inputError('The activation target path is unavailable')
      const parent = dirname(ancestor)
      if (parent === ancestor) throw inputError('The activation target has no existing ancestor')
      ancestor = parent
    }
  }
}

function assertIndependent(sourceRoot, targetRoot) {
  if (samePath(sourceRoot, targetRoot) || inside(sourceRoot, targetRoot) || inside(targetRoot, sourceRoot)) {
    throw error('ACTIVATION_TARGET_NOT_INDEPENDENT', 'The activation target must be a separate, non-overlapping absolute path')
  }
}

function assertFreshTarget(targetRoot) {
  let stat
  try { stat = lstatSync(targetRoot) } catch (cause) {
    if (cause?.code === 'ENOENT') return
    throw error('ACTIVATION_TARGET_UNUSABLE', 'The activation target cannot be inspected', { cause })
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(realpathSync.native(targetRoot), targetRoot)) {
    throw error('ACTIVATION_TARGET_UNUSABLE', 'The activation target must be a fresh ordinary directory')
  }
  if (readdirSync(targetRoot).length !== 0) throw error('ACTIVATION_TARGET_NOT_FRESH', 'The activation target is not empty; choose a new target')
}

function identityOf(directory) {
  const stat = lstatSync(directory, { bigint: true })
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw recordError('Storage identity is not an ordinary directory')
  return Object.freeze({ path: directory, dev: String(stat.dev), ino: String(stat.ino) })
}

// The importer rejects duplicate keys and unsafe numbers. Preflight reads the same
// state with the same strictness so a duplicate excluded-state key cannot hide.
function parseJson(text) {
  const value = JSON.parse(text)
  const stack = []
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === '{') stack.push(new Set())
    else if (token === '}') stack.pop()
    else if (colon) {
      const key = JSON.parse(token.slice(0, -colon.length))
      if (stack.at(-1).has(key)) throw new TypeError('duplicate JSON key')
      stack.at(-1).add(key)
    } else if (/^[-0-9]/.test(token)) {
      const number = Number(token)
      if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number))) throw new TypeError('unsupported number')
    }
  }
  return value
}

function readJsonRecord(path, label) {
  let stat
  try { stat = lstatSync(path) } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw recordError(label + ' cannot be inspected', cause)
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw recordError(label + ' is not a regular file')
  let value
  try { value = parseJson(utf8.decode(readFileSync(path))) } catch (cause) { throw recordError(label + ' is not valid JSON', cause) }
  if (!isPlainObject(value)) throw recordError(label + ' is not an object')
  return value
}

function pathsOf(sourceRoot) {
  const directory = join(sourceRoot, ACTIVATION_DIR)
  return Object.freeze({
    directory, attempts: join(directory, 'attempts'), failures: join(directory, 'failures'),
    active: join(directory, 'active.json'),
  })
}

function validateIdentity(value, label) {
  if (!isPlainObject(value) || typeof value.path !== 'string' || !isAbsolute(value.path)) throw recordError(label + ' identity is invalid')
  for (const field of ['dev', 'ino']) {
    if (typeof value[field] !== 'string' || !/^[0-9]+$/.test(value[field])) throw recordError(label + ' identity is invalid')
  }
}
function validTimestamp(value) { return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value)) }
function positiveInteger(value) { return Number.isSafeInteger(value) && value >= 1 }
function validateAttempt(record, number, file) {
  if (!isPlainObject(record) || record.schemaVersion !== 1 || record.kind !== 'attempt' || record.attempt !== number ||
      typeof record.id !== 'string' || !record.id || record.id.length > 128 || !validTimestamp(record.startedAt) ||
      !positiveInteger(record.ownerPid) ||
      !isPlainObject(record.source) || !isPlainObject(record.target) || typeof record.target.path !== 'string' ||
      !isAbsolute(record.target.path)) throw recordError(file + ' is an invalid attempt record')
  try { validateIdentity(record.source, 'source') } catch (cause) { throw recordError(file + ' is an invalid attempt record', cause) }
  return record
}
function validateFailure(record, attempt, file) {
  if (!isPlainObject(record) || record.schemaVersion !== 1 || record.kind !== 'failure' ||
      record.attempt !== attempt.attempt || record.id !== attempt.id || !validTimestamp(record.failedAt) ||
      typeof record.code !== 'string' || !record.code || typeof record.message !== 'string') {
    throw recordError(file + ' is an invalid failure record')
  }
  return record
}

function validateActive(record) {
  if (!isPlainObject(record) || record.schemaVersion !== 1 || record.kind !== 'activation' || record.state !== 'active' ||
      !positiveInteger(record.attempt) || typeof record.attemptId !== 'string' || !record.attemptId ||
      !validTimestamp(record.committedAt)) throw recordError('The active activation record is invalid')
  validateIdentity(record.source, 'source')
  validateIdentity(record.target, 'target')
  if (!isPlainObject(record.manifest) || !isPlainObject(record.verification)) throw recordError('The active activation inventory is invalid')
  for (const key of ['documents', 'bibliographyOnly', 'marks', 'threads', 'translations', 'images', 'emptyMetadata', 'collections']) {
    if (!Number.isSafeInteger(record.manifest[key]) || record.manifest[key] < 0) throw recordError('The active activation inventory is invalid')
  }
  for (const key of ['styles', 'exports', 'history', 'archived', 'missingImages']) {
    if (Object.hasOwn(record.manifest, key) && !positiveInteger(record.manifest[key])) throw recordError('Invalid attachment count')
  }
  if (typeof record.manifest.library !== 'boolean') throw recordError('The active activation inventory is invalid')
  for (const key of ['documents', 'indexUpdated', 'catalogDocuments']) {
    if (!Number.isSafeInteger(record.verification[key]) || record.verification[key] < 0) throw recordError('The active activation verification is invalid')
  }
  return record
}

function listedRecords(directory, label) {
  let names
  try { names = readdirSync(directory) } catch (cause) {
    if (cause?.code === 'ENOENT') return []
    throw recordError(label + ' cannot be read', cause)
  }
  return names.filter(name => {
    if (/^\..+\.tmp$/.test(name)) return false
    if (!/^[0-9]{6}\.json$/.test(name)) throw recordError(label + ' contains an unrecognized entry')
    return true
  }).sort()
}

function inspectJournal(sourceRoot) {
  const paths = pathsOf(sourceRoot)
  let stat
  try { stat = lstatSync(paths.directory) } catch (cause) {
    if (cause?.code === 'ENOENT') return Object.freeze({ state: 'legacy', sourceRoot, path: null, attempts: [], failures: new Map() })
    throw recordError('Activation records cannot be inspected', cause)
  }
  if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(realpathSync.native(paths.directory), paths.directory)) {
    throw recordError('The activation record directory is not an ordinary directory')
  }
  for (const name of readdirSync(paths.directory)) {
    if (!['attempts', 'failures', 'active.json'].includes(name) && !/^\..+\.tmp$/.test(name)) {
      throw recordError('The activation record directory contains an unrecognized entry')
    }
  }
  const active = readJsonRecord(paths.active, 'active.json')
  if (active !== null) {
    validateActive(active)
    return Object.freeze({ state: 'active', sourceRoot, path: paths, record: active })
  }
  function directory(path, label) {
    let s
    try { s = lstatSync(path) } catch (cause) {
      if (cause?.code === 'ENOENT') return false
      throw recordError(label + ' cannot be inspected', cause)
    }
    if (s.isSymbolicLink() || !s.isDirectory() || !samePath(realpathSync.native(path), path)) throw recordError(label + ' is not an ordinary directory')
    return true
  }
  const attempts = []
  if (directory(paths.attempts, 'attempts')) {
    for (const name of listedRecords(paths.attempts, 'attempts')) {
      const number = Number(name.slice(0, 6))
      if (number !== attempts.length + 1) throw recordError('Activation attempts are not contiguous')
      attempts.push(validateAttempt(readJsonRecord(join(paths.attempts, name), 'attempt ' + number), number, 'attempt ' + number))
    }
  }
  const failures = new Map()
  if (directory(paths.failures, 'failures')) {
    for (const name of listedRecords(paths.failures, 'failures')) {
      const number = Number(name.slice(0, 6))
      if (number < 1 || number > attempts.length || failures.has(number)) throw recordError('An activation failure has no matching attempt')
      failures.set(number, validateFailure(readJsonRecord(join(paths.failures, name), 'failure ' + number), attempts[number - 1], 'failure ' + number))
    }
  }
  return Object.freeze({ state: attempts.length ? 'importing' : 'legacy', sourceRoot, path: paths, attempts, failures })
}

function legacyView(root) {
  return Object.freeze({ state: 'legacy', active: false, legacyAllowed: true, sourceRoot: root })
}
function attemptView(attempt) {
  return Object.freeze({ number: attempt.attempt, id: attempt.id, startedAt: attempt.startedAt, targetRoot: attempt.target.path })
}
function activeView(record) {
  return Object.freeze({
    state: 'active', active: true, legacyAllowed: false,
    sourceRoot: record.source.path, targetRoot: record.target.path, committedAt: record.committedAt,
    attempt: Object.freeze({ number: record.attempt, id: record.attemptId }),
    identity: Object.freeze({ source: Object.freeze({ ...record.source }), target: Object.freeze({ ...record.target }) }),
    manifest: Object.freeze({ ...record.manifest }), verification: Object.freeze({ ...record.verification }),
  })
}
function importingView(journal, running) {
  const latest = journal.attempts.at(-1)
  const failure = journal.failures.get(latest.attempt)
  // active.json is the one-way commit point. Before it exists, a failed or
  // crash-interrupted attempt has not retired the unchanged legacy library.
  // A missing failure record is running while its owner PID is still alive,
  // including a live flight in another upgraded process. A locally settling
  // flight also holds the old entry guard until release and map cleanup finish.
  const ownerAlive = processAlive(latest.ownerPid)
  const executing = !failure && (running || ownerAlive)
  const busy = running || executing
  const base = {
    state: 'importing', active: false, legacyAllowed: !busy, sourceRoot: journal.sourceRoot,
    attempt: attemptView(latest), targetRoot: latest.target.path,
  }
  if (failure) {
    return Object.freeze({ ...base, status: 'failed',
      failure: Object.freeze({ code: failure.code, message: failure.message, failedAt: failure.failedAt }),
      retry: Object.freeze({ allowed: true, requiresNewTarget: true }) })
  }
  return Object.freeze({ ...base, status: executing ? 'running' : 'unfinished',
    retry: Object.freeze({ allowed: !executing, requiresNewTarget: true }) })
}

/** Read durable state without consulting plugin configuration. Throws on ambiguous/corrupt records. */
export function readActivation(input) {
  const requested = rootArgument(input)
  let stat
  try { stat = lstatSync(requested) } catch (cause) {
    if (cause?.code === 'ENOENT') return legacyView(requested)
    throw recordError('Legacy runtime cannot be inspected', cause)
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw recordError('Legacy runtime is not an ordinary directory')
  const root = realpathSync.native(requested)
  if (!samePath(requested, root)) throw recordError('Legacy runtime must not traverse a link or junction')
  const journal = inspectJournal(root)
  if (journal.state === 'active') return activeView(journal.record)
  if (journal.state === 'importing') return importingView(journal, inFlight.has(root))
  return legacyView(root)
}

// The in-process map and the attempt's ownerPid jointly keep all upgraded processes
// off the old library while a flight is live. Only a dead owner plus the caller's
// freeze lock permits crash recovery; active bytes are never rewritten.
/** Legacy entry points call this before constructing repositories, tools, or routes. */
export function assertLegacyAllowed(input) {
  const view = readActivation(input)
  if (view.state === 'active') {
    throw error('LEGACY_STORAGE_RETIRED', 'Legacy storage is retired by an active storage-next binding', { state: 'active' })
  }
  // The in-process map closes the synchronous window before/without a record.
  // The durable ownerPid and status close the cross-process and settlement cases.
  if (inFlight.has(view.sourceRoot) || (view.state === 'importing' && !view.legacyAllowed)) {
    throw error('LEGACY_STORAGE_ACTIVATION_IN_PROGRESS', 'Legacy storage is busy while an activation import is running; retry after it fails or commits', { state: 'importing' })
  }
  return view
}

// Cache contents never enter the library. Recognize only the old writers' shapes,
// and never traverse an unrecognized entry or a directory junction.
function rebuildableCache(dir, name, device) {
  const leaf = {
    cache: /^dsh-paper-dialog-[a-f0-9]{12}\.dll$/,
    index: /^(?:search|catalog)\.sqlite(?:-wal|-shm|-journal)?$/,
    'tex-cache': /^[a-f0-9]{40}\.bin$/,
    paper: /^(?:canvas\.json|[1-9]\d*@[1-9]\d*(?:-p-[a-z]+-(?:light|dark))?(?:-crop)?\.webp)$/,
    text: /^[1-9]\d*\.text\.json$/,
  }
  function visit(path, level) {
    for (const entry of readdirSync(path)) {
      const child = join(path, entry), stat = lstatSync(child)
      if (stat.dev !== device || stat.isSymbolicLink() || !samePath(realpathSync.native(child), child)) return false
      if (stat.isFile() && stat.nlink === 1 && leaf[level]?.test(entry)) continue
      if (!stat.isDirectory()) return false
      const next = level === 'page-images' && entry === 'pages' ? 'pages'
        : level === 'pages' && /^[a-f0-9]{64}$/.test(entry) ? 'paper'
          : level === 'paper' && entry === 'text' ? 'text' : null
      if (!next || !visit(child, next)) return false
    }
    return true
  }
  return visit(dir, name)
}

function excludedState(root) {
  const reasons = []
  const names = readdirSync(root)
  for (const [name, category] of Object.entries(EXCLUDED_FILES)) {
    if (!names.includes(name)) continue
    try { historyRows(name, readJsonRecord(join(root, name), name)) } catch { reasons.push(category + ':' + name) }
  }
  // Credentials remain owned by the original runtime. Only inspect the directory entry;
  // do not open it or include its bytes or metadata in the manifest or recovery journal.
  if (names.includes('mineru.json')) {
    try {
      const path = join(root, 'mineru.json')
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.nlink !== 1 || !samePath(realpathSync.native(path), path)) throw new Error()
    } catch { reasons.push('credentials:mineru.json') }
  }
  if (names.includes('glossary.json')) {
    try { preferenceValue('glossary', readJsonRecord(join(root, 'glossary.json'), 'glossary')) }
    catch { reasons.push('glossary:glossary.json') }
  }
  for (const [name, category] of Object.entries(EXCLUDED_DIRS)) {
    if (!names.includes(name)) continue
    const path = join(root, name)
    let stat
    try { stat = lstatSync(path) } catch { reasons.push(category + ':' + name); continue }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(realpathSync.native(path), path)) {
      reasons.push(category + ':' + name)
    } else {
      try {
        const device = lstatSync(root).dev
        if (stat.dev !== device || (category === 'caches' ? !rebuildableCache(path, name, device) : readdirSync(path).length !== 0)) {
          reasons.push(category + ':' + name)
        }
      } catch { reasons.push(category + ':' + name) }
    }
  }
  if (names.includes('state.json')) {
    let state
    try {
      const stat = lstatSync(join(root, 'state.json'))
      if (stat.isSymbolicLink() || !stat.isFile()) throw new TypeError('not a regular file')
      state = parseJson(utf8.decode(readFileSync(join(root, 'state.json'))))
      if (!isPlainObject(state) || state.version !== 3) throw new TypeError('unsupported state schema')
    } catch { throw error('UNSUPPORTED_LEGACY_DATA', 'Legacy state.json is not a supported version 3 state', { stage: 'preflight', reasons: ['state.json'] }) }
    const supported = new Set(['version', 'documents', 'jobs', 'selections', 'settings', 'purgeTombstones'])
    for (const key of Object.keys(state)) if (!supported.has(key)) reasons.push('state:' + key)
    try { historyRows('jobs', state.jobs ?? {}) } catch { reasons.push('state.jobs') }
    if (Object.hasOwn(state, 'settings')) {
      try { legacyPreferences(state.settings) } catch { reasons.push('state.settings') }
    }
    if (Object.hasOwn(state, 'selections')) {
      try { legacySessions(state.selections) } catch { reasons.push('state.selections') }
    }
    if (Object.hasOwn(state, 'purgeTombstones') && state.purgeTombstones !== null &&
        (!isPlainObject(state.purgeTombstones) || Object.keys(state.purgeTombstones).length !== 0)) reasons.push('state.purgeTombstones')
  }
  if (reasons.length) {
    throw error('UNSUPPORTED_LEGACY_DATA', 'Legacy storage has excluded persistent data that cannot be migrated: ' + reasons.join(', '), { stage: 'preflight', reasons })
  }
}


// Publish a complete file by hard-linking an fsynced temporary file. The final name
// appears atomically and link(2) never replaces an existing record.
function publishNoReplace(directory, name, record) {
  const final = join(directory, name)
  const temporary = join(directory, '.' + name + '.' + randomUUID() + '.tmp')
  let fd
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(record) + '\n', 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    linkSync(temporary, final)
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
    try { unlinkSync(temporary) } catch {}
  }
}

function ensureRecordDirectories(sourceRoot) {
  const paths = pathsOf(sourceRoot)
  mkdirSync(paths.directory, { recursive: true, mode: 0o700 })
  mkdirSync(paths.attempts, { recursive: true, mode: 0o700 })
  mkdirSync(paths.failures, { recursive: true, mode: 0o700 })
  return paths
}

function selectAttempt(journal, targetRoot) {
  if (journal.state === 'active') throw error('ACTIVATION_ALREADY_ACTIVE', 'Storage-next is already active; this binding is one-way', { state: 'active' })
  const attempts = journal.state === 'importing' ? journal.attempts : []
  if (attempts.some(attempt => !journal.failures.has(attempt.attempt) && processAlive(attempt.ownerPid))) {
    throw error('ACTIVATION_ATTEMPT_RUNNING', 'An activation attempt still has a live owner process; wait for it to finish or exit', { state: 'importing' })
  }
  if (attempts.some(attempt => samePath(attempt.target.path, targetRoot))) {
    throw error('ACTIVATION_TARGET_REUSED', 'A previous activation attempt already used this target; retry with a brand-new target', { state: 'importing' })
  }
  return attempts.length + 1
}

function wrapped(cause) {
  if (cause instanceof ActivationError) return cause
  const stage = cause?.stage ?? 'activation'
  const text = cause?.message ? String(cause.message) : String(cause)
  return error('ACTIVATION_' + stage.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_FAILED', stage + ' failed: ' + text, { stage, cause: cause?.cause ?? cause })
}
function manifestOf(report) {
  const manifest = {}
  for (const key of ['documents', 'bibliographyOnly', 'marks', 'threads', 'translations', 'images', 'emptyMetadata', 'collections']) {
    if (!Number.isSafeInteger(report[key]) || report[key] < 0) throw error('ACTIVATION_IMPORT_REPORT_INVALID', 'Importer report is missing a durable count: ' + key, { stage: 'import' })
    manifest[key] = report[key]
  }
  if (typeof report.library !== 'boolean') throw error('ACTIVATION_IMPORT_REPORT_INVALID', 'Importer report is missing library status', { stage: 'import' })
  manifest.library = report.library
  for (const key of ['styles', 'exports', 'history', 'archived', 'missingImages']) if (report[key]) manifest[key] = report[key]
  return Object.freeze(manifest)
}

function unusedTarget(root, journal) {
  const key = path => process.platform === 'win32' ? path.toLowerCase() : path
  const taken = new Set(readdirSync(root).map(name => key(join(root, name))))
  for (const attempt of journal.attempts ?? []) taken.add(key(attempt.target.path))
  for (let n = 1; ; n++) {
    const path = managedStorePath(root, n)
    if (!taken.has(key(path))) return path
  }
}

// A config value alone can never authorize opening a store inside the legacy runtime.
export function boundRuntimeStore(root, target, binding) {
  if (binding.state !== 'active' || !isManagedStore(root, target) ||
      !samePath(binding.sourceRoot, root) || !samePath(binding.targetRoot, resolve(target))) return false
  for (const expected of [binding.identity.source, binding.identity.target]) {
    const actual = identityOf(existingDirectory(expected.path, 'Storage'))
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw recordError('Storage directory identity changed')
  }
  return true
}

function validateRequest(options) {
  if (!isPlainObject(options)) throw inputError('Expected an activation options object')
  if (typeof options.freezeLegacy !== 'function') throw inputError('A freezeLegacy callback that returns a release function is required')
  const sourceRoot = existingDirectory(options.legacyRoot, 'legacyRoot')
  const managed = options.autoTarget === true
  if (managed && options.targetRoot !== undefined) throw inputError('Cannot override the automatic target')
  const targetRoot = managed ? unusedTarget(sourceRoot, inspectJournal(sourceRoot)) : targetCandidate(options.targetRoot)
  if (!managed) assertIndependent(sourceRoot, targetRoot)
  return Object.freeze({ sourceRoot, targetRoot, managed, freezeLegacy: options.freezeLegacy })
}

async function runAttempt(request) {
  const { sourceRoot, targetRoot, freezeLegacy } = request
  let attempt
  let activeRecord
  let activePublished = false
  let failure
  let release
  class StageFailure extends Error { constructor(stage, cause) { super(cause?.message ?? String(cause), { cause }); this.stage = stage } }
  try {
    const attemptNumber = selectAttempt(inspectJournal(sourceRoot), targetRoot)
    assertFreshTarget(targetRoot)
    let paths
    try {
      paths = ensureRecordDirectories(sourceRoot)
      const pendingAttempt = Object.freeze({
        schemaVersion: 1, kind: 'attempt', attempt: attemptNumber, id: randomUUID(),
        startedAt: new Date().toISOString(), ownerPid: process.pid, source: identityOf(sourceRoot), target: Object.freeze({ path: targetRoot }),
      })
      try { publishNoReplace(paths.attempts, String(attemptNumber).padStart(6, '0') + '.json', pendingAttempt) } catch (cause) {
        if (cause?.code === 'EEXIST') throw error('ACTIVATION_START_CONFLICT', 'Another activation attempt claimed this slot', { stage: 'claim', cause })
        throw cause
      }
      attempt = pendingAttempt
    } catch (cause) { throw cause instanceof ActivationError ? cause : new StageFailure('claim', cause) }
    // Publish the running owner before entering caller code. Other upgraded
    // processes and synchronous guard calls can now observe importing/running.
    let returned
    try { returned = await freezeLegacy(Object.freeze({ sourceRoot, targetRoot })) } catch (cause) { throw new StageFailure('freeze', cause) }
    if (typeof returned !== 'function') throw new StageFailure('freeze', error('ACTIVATION_FREEZE_UNCONFIRMED', 'freezeLegacy must return a release function after excluding legacy writers'))
    release = returned
    assertFreshTarget(targetRoot)
    try { excludedState(sourceRoot) } catch (cause) { throw cause instanceof ActivationError ? cause : new StageFailure('preflight', cause) }
    const receipt = {}
    let report
    try {
      // Claim atomically; even an empty directory created since selection is not ours.
      if (request.managed) mkdirSync(targetRoot, { mode: 0o700 })
      report = await initializeStore(targetRoot, store => importLegacyBatched(sourceRoot, store, { includeSessions: true, managed: request.managed }), receipt)
    } catch (cause) { throw new StageFailure('import', cause) }
    let verified, indexed, catalogDocuments
    let opened
    try {
      opened = openStore(targetRoot)
      try { verified = opened.verify(receipt) } catch (cause) { throw new StageFailure('verify', cause) }
      try { indexed = opened.sync() } catch (cause) { throw new StageFailure('index-sync', cause) }
      try { catalogDocuments = opened.list({ includeTrashed: true, limit: 1 }).total } catch (cause) { throw new StageFailure('verify', cause) }
    } catch (cause) {
      if (cause instanceof StageFailure) throw cause
      throw new StageFailure('verify', cause)
    } finally { opened?.close() }
    if (!Number.isSafeInteger(verified?.documents) || verified.documents !== report.documents || catalogDocuments !== report.documents) {
      throw error('ACTIVATION_VERIFY_MISMATCH', 'Reopened store verification did not match the imported document inventory', { stage: 'verify' })
    }
    let targetIdentity
    try { targetIdentity = identityOf(targetRoot) } catch (cause) { throw new StageFailure('verify', cause) }
    const record = Object.freeze({
      schemaVersion: 1, kind: 'activation', state: 'active', attempt: attempt.attempt, attemptId: attempt.id,
      committedAt: new Date().toISOString(), source: attempt.source, target: targetIdentity,
      manifest: manifestOf(report),
      verification: Object.freeze({ documents: verified.documents, indexUpdated: indexed, catalogDocuments }),
      writeFreeze: 'caller-supplied',
    })
    try { publishNoReplace(pathsOf(sourceRoot).directory, 'active.json', record) } catch (cause) {
      if (cause?.code === 'EEXIST') throw error('ACTIVATION_ACTIVE_CONFLICT', 'An active record already exists and cannot be overwritten', { stage: 'commit', cause })
      throw new StageFailure('commit', cause)
    }
    activeRecord = record
    activePublished = true
  } catch (cause) {
    failure = wrapped(cause)
    if (attempt && !activePublished && !existsSync(pathsOf(sourceRoot).active)) {
      try {
        publishNoReplace(pathsOf(sourceRoot).failures, String(attempt.attempt).padStart(6, '0') + '.json', Object.freeze({
          schemaVersion: 1, kind: 'failure', attempt: attempt.attempt, id: attempt.id,
          failedAt: new Date().toISOString(), code: failure.code,
          message: String(failure.message).slice(0, 4000),
        }))
      } catch (recordFailureCause) { failure.failureRecordError = recordFailureCause }
    }
  }
  let releaseError
  if (release) {
    try { await release() } catch (cause) { releaseError = cause }
  }
  if (activePublished) {
    if (releaseError) {
      throw error('ACTIVATION_RELEASE_FAILED', 'The active binding was committed, but releasing the legacy write freeze failed; the binding remains active', { cause: releaseError, stage: 'release', committed: true, state: 'active' })
    }
    return activeView(activeRecord)
  }
  if (failure) {
    if (releaseError) failure.releaseError = releaseError
    throw failure
  }
  if (releaseError) throw error('ACTIVATION_RELEASE_FAILED', 'Releasing legacy write freeze failed', { cause: releaseError, stage: 'release' })
  throw error('ACTIVATION_FAILED', 'Activation did not complete')
}

/**
 * Start or join the single in-process activation flight for a legacy runtime.
 * freezeLegacy({ sourceRoot, targetRoot }) must block all legacy writers and return an
 * async/sync release function. This module cannot verify another process's freeze.
 */
export function startActivation(options) {
  let request
  try { request = validateRequest(options) } catch (cause) { return Promise.reject(cause) }
  const running = inFlight.get(request.sourceRoot)
  if (running) return running
  const promise = runAttempt(request).finally(() => {
    if (inFlight.get(request.sourceRoot) === promise) inFlight.delete(request.sourceRoot)
  })
  inFlight.set(request.sourceRoot, promise)
  return promise
}
