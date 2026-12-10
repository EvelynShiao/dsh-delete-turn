// Isolated proof that the LOCAL physical writer erases a message without any
// dsh-session-kit service in the profile: no ctx.get('sessionPhysicalExcision'),
// no SK module import. The writer is built from a synthetic cordis-like context
// whose services are plain fixtures; the session log is a real v4 zstd file in
// an isolated DSH_HOME. Opt-in like the other installed-runtime probes:
//   DSH_TEST_INSTALLED_RESTORE=1 ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/physical-writer-isolated.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { apply } from '../src/index.js'
import { foldSurface } from '../src/logic.js'
import { planDurableSelection } from '../src/durable-selection.js'
import { createPhysicalWriter } from '../src/physical-writer.js'
import { decodeSessionBuffer, encodeSessionBuffer } from '../src/vendor/excise.js'

const install = process.env.DSH_INSTALL_DIR
const id = 'session-isolatedphysicalfixture'
const header = { id, version: 4, createdAt: 1700000000000, cwd: 'C:/fixture', isSeeded: false, delegationDepth: 0 }

const event = (type, data, surfaceOp, sourceEventSeqs) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}), ...(sourceEventSeqs ? { sourceEventSeqs } : {}) })
const text = (value) => ({ type: 'text', text: value })
const message = (messageId, role, source, content = [text(messageId)]) => ({ id: messageId, role, source, content })
const prompt = (messageId) => message(messageId, 'user', { kind: 'user' })
const change = (target, inserted, removedCount, extra = {}) => event('agent/inbox/spliced', { target, start: 0, inserted, ...(removedCount ? { removedCount } : {}), ...extra })
const requestHeader = (reason = 'series', provider = 'p') => event('request/header', { reason, header: { config: { provider, model: 'm' } } })
const requestContext = (contextWindow = 100) => event('request/context', { provider: 'p', model: 'm', contextWindow })
const dense = (rows) => rows.map((e, seq) => ({ ...e, seq, time: header.createdAt + seq }))

function turn(turnNumber, extras = {}) {
  const messageId = `prompt-${turnNumber}`
  return [
    change('next-turn', [prompt(messageId)]),
    event('turn/start', { turn: turnNumber }),
    change('next-turn', [], 1), event('step/start', { turn: turnNumber, step: 1 }),
    ...(extras.system ? [event('system/message', { turn: turnNumber, step: 1, message: message('sys', 'system', { kind: 'system-prompt' }) }, 'append')] : []),
    event('user/message', prompt(messageId), 'append'),
    ...(extras.controls ?? []),
    event('assistant/message', { turn: turnNumber, step: 1, stream: [], message: message(`answer-${turnNumber}`, 'assistant', { kind: 'model', provider: 'p', model: 'm' }) }, 'append'),
    event('step/end', { turn: turnNumber, step: 1 }), event('turn/end', { turn: turnNumber, reason: { kind: 'completed' } }),
  ]
}

function fixture() {
  return [...turn(1, { system: true, controls: [requestHeader('initial'), requestContext()] }),
    ...turn(2, { controls: [requestHeader(), requestContext()] }), ...turn(3)]
}

async function hostModules() {
  assert.ok(install, 'the isolated writer probe needs DSH_INSTALL_DIR (installed Electron)')
  const resolve = createRequire(join(install, 'package.json')).resolve
  const [session, format] = await Promise.all([
    import(pathToFileURL(resolve('@deepseek-ai/dsh-session')).href),
    import(pathToFileURL(resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href),
  ])
  return { ...session, ...format }
}

/* Synthetic profile: one live idle session backed by a real v4 zstd file. */
function harness(home, routes = new Map()) {
  const rows = dense(fixture())
  const dir = join(home, 'sessions', '--fixture--', id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  const headerFrame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'))
  writeFileSync(file, encodeSessionBuffer(headerFrame, rows))
  const decodedBefore = decodeSessionBuffer(readFileSync(file))
  const liveLog = decodedBefore.rows.slice()
  const live = {
    header,
    log: liveLog,
    snapshotEvents: () => liveLog,
    surface: { nodes: foldSurface(liveLog).nodes, contentGeneration: 0 },
    surfaceManager: { log: liveLog },
    firstLiveSeq: 0,
    // Position-indexed folds as they stand on a shipped Session right before an
    // in-place excision: pointing past the shortened log makes requestHeader()
    // return the pre-excision header forever (2026-12-07).
    headerFold: { config: { provider: 'p', model: 'm' } },
    headerFoldSeq: liveLog.length,
    contextFold: { provider: 'p', model: 'm' },
    contextFoldSeq: liveLog.length,
  }
  const handle = { state: { cursor: liveLog.length, inheritedEventCount: 0 }, observedLength: liveLog.length }
  const agent = {
    session: live,
    status: 'idle',
    phase: { kind: 'idle', lastTurn: 3 },
    inbox: { hasPending: () => false },
    requestSurfaceGeneration: 0,
    // The host turns the phase into 'maintenance' for the duration of the lock.
    async runMaintenance(fn) {
      const previous = agent.phase
      agent.phase = { kind: 'maintenance', lastTurn: previous.lastTurn }
      try { return await fn(new AbortController().signal) } finally { agent.phase = previous }
    },
  }
  const persistence = { locate: () => ({ path: file }), tracker: { writers: new Map([[id, handle]]) } }
  const services = {
    sessions: { get: (sessionId) => (sessionId === id ? live : undefined), flush: async () => true },
    agents: { get: (sessionId) => (sessionId === id ? agent : undefined) },
    sessionPersistence: persistence,
    sessionProjections: { registrations: new Map() },
    webServer: { register(route) { routes.set(route.path, route.handler) } },
  }
  // Deliberately no sessionPhysicalExcision entry: this is the whole point.
  const ctx = { get: (key) => services[key], effect: (register) => register() }
  return { rows, dir, file, live, agent, handle, services, ctx, routes }
}

async function callRoute(routes, route, body) {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST', url: `/dsh-delete-turn/${route}?sessionId=${id}`,
    headers: { host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' },
  })
  let status, payload
  await routes.get(`/dsh-delete-turn/${route}`)(req, {
    writeHead(value) { status = value }, end(value) { payload = JSON.parse(value) },
  })
  return { status, payload }
}

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-dt-physical-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await fn(home)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
}

test('local physical writer erases one message with no session-kit service registered', {
  skip: !install,
}, async () => withHome(async (home) => {
  const profile = harness(home)
  const { rows, dir, file, live, handle } = profile

  // A projection cache copy must be dropped by the same commit.
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, `${id}.json`), JSON.stringify({ title: 'fixture' }))

  const ctx = profile.ctx
  const writer = createPhysicalWriter(ctx)
  assert.equal(writer.version, 1)
  const plan = (events, nodes) => planDurableSelection(events, nodes, { mode: 'turn', turn: 2 })
  const result = await writer.exact(id, plan)

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'in-place')

  // 1) The file lost exactly the planned rows.
  const planned = planDurableSelection(rows, foldSurface(rows).nodes, { mode: 'turn', turn: 2 })
  assert.equal(planned.ok, true, JSON.stringify(planned.blockers))
  const after = decodeSessionBuffer(readFileSync(file))
  assert.equal(after.rows.length, rows.length - planned.removeSeqs.length)
  assert.equal(result.stats.rowsAfter, after.rows.length)
  assert.equal(result.stats.rowsBefore, rows.length)

  // 2) Nothing of the deleted turn survives, and no placeholder was written:
  //    a real excision removes rows instead of blanking them.
  const raw = JSON.stringify(after.rows)
  assert.ok(!raw.includes('prompt-2'))
  assert.ok(!raw.includes('answer-2'))
  assert.ok(!raw.includes('[内容已清除]'))
  assert.ok(!raw.includes('tool-data'))

  // 3) Host cold read passes: shipped formatter gate + Session.fromRestore.
  const host = await hostModules()
  host.restoreReleasedV4Artifact({ header, events: after.rows, inheritedEventCount: 0 }, host.KNOWN_SESSION_EVENT_TYPES)
  const restored = host.Session.fromRestore(id, after.rows, header, 0, 'detached', [])
  assert.deepEqual(restored.deriveMessages().map((entry) => entry.id), ['sys', 'prompt-1', 'answer-1', 'prompt-3', 'answer-3'])

  // 4) Live session and writer cursor follow the file.
  assert.equal(live.log.length, after.rows.length)
  assert.ok(live.log.every((row, index) => row.seq === index))
  assert.equal(handle.state.cursor, after.rows.length)
  assert.equal(handle.observedLength, after.rows.length)
  assert.equal(live.surfaceManager.log, live.log)

  // 4.5) The swap must invalidate the position-indexed header/context folds; a
  // stale fold skips the next request/header when its provider matches the
  // pre-excision header, leaving llm/retry records dangling (2026-12-07).
  assert.equal(live.headerFold, undefined)
  assert.equal(live.headerFoldSeq, 0)
  assert.equal(live.contextFold, undefined)
  assert.equal(live.contextFoldSeq, 0)

  // 5) Projection cache dropped; no plaintext backup left behind.
  assert.ok(!readdirSync(cacheDir).includes(`${id}.json`))
  assert.ok(!readdirSync(dir).some((name) => name.includes('.bak-excise-')))
  // The guard records identities only (never payload text).
  const guard = readFileSync(join(home, 'session-excision-guards', `${id}.json`), 'utf8')
  assert.ok(guard.includes('prompt-2') || guard.includes('answer-2'))
  assert.ok(!guard.includes('tool-data'))
}))

test('the delete-physical route uses the local writer by default (no injected service)', {
  skip: !install,
}, async () => withHome(async (home) => {
  const profile = harness(home)
  const { rows, file, live } = profile
  const routes = profile.routes
  apply(profile.ctx)
  assert.ok(routes.has('/dsh-delete-turn/delete-physical'))

  // The route hashes the exact events+nodes snapshot the writer will hand the
  // planner; reproduce it here (same formula as index.js physicalRevision).
  const events = live.snapshotEvents()
  const nodes = [...live.surface.nodes]
  const revision = createHash('sha256').update(JSON.stringify([events, nodes])).digest('hex')
  const { status, payload } = await callRoute(routes, 'delete-physical', { sessionId: id, revision, mode: 'turn', turn: 2 })

  assert.equal(status, 200, JSON.stringify(payload))
  assert.equal(payload.ok, true)
  assert.equal(payload.physical.ok, true)
  const planned = planDurableSelection(rows, foldSurface(rows).nodes, { mode: 'turn', turn: 2 })
  assert.equal(payload.physical.stats.removedRows, planned.removeSeqs.length)

  const after = decodeSessionBuffer(readFileSync(file))
  assert.equal(after.rows.length, rows.length - planned.removeSeqs.length)
  assert.ok(!JSON.stringify(after.rows).includes('prompt-2'))
  assert.ok(!JSON.stringify(after.rows).includes('[内容已清除]'))
}))
/* 2026-12-10：宿主没有写句柄也必须能真删。
   硬前提只有 live —— 内存里那份实例我们一起换掉，磁盘和内存就一致；
   写句柄只是「宿主记账写到第几条」的游标，没有句柄说明此刻没人在写，
   没有游标要修，写盘本身是安全的。（有句柄反而必须同步，见 commitInPlace ⑤） */
test('a session without a writer handle can still be excised in place', {
  skip: !install,
}, async () => withHome(async (home) => {
  const profile = harness(home)
  const { rows, file, live } = profile
  // 宿主此刻没有挂写句柄：把 tracker 里那条摘掉。
  profile.services.sessionPersistence.tracker.writers = new Map()

  const writer = createPhysicalWriter(profile.ctx)
  const plan = (events, nodes) => planDurableSelection(events, nodes, { mode: 'turn', turn: 2 })
  const result = await writer.exact(id, plan)

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.mode, 'in-place')
  const planned = planDurableSelection(rows, foldSurface(rows).nodes, { mode: 'turn', turn: 2 })
  const after = decodeSessionBuffer(readFileSync(file))
  assert.equal(after.rows.length, rows.length - planned.removeSeqs.length)
  // 内存实例必须跟着换：否则下次 append 会撞旧 log。
  assert.equal(live.log.length, after.rows.length)
  assert.ok(live.log.every((row, index) => row.seq === index))
  assert.equal(live.surfaceManager.log, live.log)
  assert.ok(!JSON.stringify(after.rows).includes('prompt-2'))
  assert.ok(!JSON.stringify(after.rows).includes('answer-2'))
}))
