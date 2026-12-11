import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { apply } from '../src/index.js'
import { foldSurface } from '../src/logic.js'

const id = 'revision-fixture'
const event = (type, data, surfaceOp) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}) })
const prompt = { id: 'fixture-prompt', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fixture' }] }
const rows = [
  event('turn/start', { turn: 1 }),
  event('step/start', { turn: 1, step: 1 }),
  event('system/message', { turn: 1, step: 1, message: { ...prompt, id: 'sys', role: 'system', source: { kind: 'system-prompt' } } }, 'append'),
  event('user/message', prompt, 'append'),
  event('step/end', { turn: 1, step: 1 }),
  event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
].map((row, seq) => ({ ...row, seq, time: 1700000000000 + seq }))
const target = { mode: 'message', seq: 3, messageId: prompt.id }

test('state recaptures a coherent live snapshot after a cold read; exact still rejects a later change', async () => {
  const routes = new Map()
  let live
  let removed = []
  let source = rows
  const services = {
    sessions: { get: () => live },
    sessionQuery: { async readSession() {
      live = { snapshotEvents: () => source, get surface() { return { nodes: foldSurface(source).nodes } } }
      return { events: rows.slice(0, 3) }
    } },
    webServer: { register(route) { routes.set(route.path, route.handler) } },
  }
  // The writer is local now; the HTTP route is exercised through the apply()
  // test seam instead of a ctx service.
  const physicalWriter = { version: 1, async exact(sessionId, planner) {
    assert.equal(sessionId, id)
    const plan = planner(live.snapshotEvents(), live.surface.nodes)
    removed = plan.removeSeqs
    return { ok: plan.ok }
  } }
  apply({ get: (key) => services[key], effect: (register) => register() }, { physicalWriter })
  async function call(route, method, body) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method, url: `/dsh-delete-turn/${route}?sessionId=${id}`,
      headers: { host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' },
    })
    let status, payload
    await routes.get(`/dsh-delete-turn/${route}`)(req, {
      writeHead(value) { status = value }, end(value) { payload = JSON.parse(value) },
    })
    return { status, payload }
  }
  const state = await call('state', 'GET')
  assert.equal(state.status, 200)
  assert.equal(state.payload.lastSeq, 5)
  const body = { ...target, sessionId: id, revision: state.payload.physicalRevision }
  assert.equal((await call('delete-physical', 'POST', body)).status, 200)
  assert.deepEqual(removed, [3])
  source = [...rows, { type: 'session/title', seq: 6, time: 1700000000006, data: { title: 'changed' } }]
  const refused = await call('delete-physical', 'POST', body)
  assert.equal(refused.status, 409)
  assert.equal(refused.payload.code, 'stale')
})

test('physical HTTP failures expose only bounded diagnostics and preserve commit-state priority', async () => {
  const routes = new Map()
  const secret = 'SECRET-BODY-OR-PATH'
  let result
  const services = {
    webServer: { register(route) { routes.set(route.path, route.handler) } },
  }
  const physicalWriter = { version: 1, async exact() {
    if (result instanceof Error) throw result
    return result
  } }
  apply({ get: (key) => services[key], effect: (register) => register() }, { physicalWriter })
  async function call(value) {
    result = value
    const req = Object.assign(Readable.from([JSON.stringify({ sessionId: id, revision: 'a'.repeat(64), ...target })]), {
      method: 'POST', headers: { host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' },
    })
    let status, payload
    await routes.get('/dsh-delete-turn/delete-physical')(req, {
      writeHead(value) { status = value }, end(value) { assert.ok(!value.includes(secret)); payload = JSON.parse(value) },
    })
    return { status, payload }
  }
  const structural = await call({ ok: false, reason: 'unsafe-selection', blockers: [
    { code: 'retained-reference-rewrite-required', seq: 5, targetIndex: 0, type: secret, messageId: secret, payload: secret },
    { code: secret, seq: secret, targetIndex: -1 }, ...Array.from({ length: 10 }, () => ({ code: 'invalid-target' })),
  ] })
  assert.equal(structural.status, 409)
  assert.equal(structural.payload.code, 'physical-refused')
  assert.equal(structural.payload.details.reason, 'unsafe-selection')
  assert.deepEqual(structural.payload.details.blockers.slice(0, 2), [
    { code: 'retained-reference-rewrite-required', seq: 5, targetIndex: 0 }, { code: 'unknown-blocker' },
  ])
  assert.equal(structural.payload.details.blockers.length, 8)
  assert.equal(structural.payload.details.moreBlockers, true)
  const cases = [
    ['history-not-durable', 'physical-not-durable', 'history-not-durable'],
    ['session-not-quiescent', 'physical-busy', 'session-not-quiescent'],
    ['no-handle', 'physical-no-handle', 'no-handle'],
    ['exact-turns-changed', 'stale', 'exact-turns-changed'],
    [`rebuild: ${secret}`, 'physical-rebuild-failed', 'rebuild-failed'],
    [`write: ${secret}`, 'physical-write-unconfirmed', 'write-unconfirmed'],
    [secret, 'commit-unknown', 'unknown'],
  ]
  for (const [reason, code, publicReason] of cases) {
    const { status, payload } = await call({ ok: false, reason, blockers: [{ code: 'invalid-target' }] })
    assert.equal(status, 409)
    assert.equal(payload.code, code)
    assert.deepEqual(payload.details, { reason: publicReason })
  }
  const committed = await call({ ok: false, fileWritten: true, reason: `verify: ${secret}` })
  assert.equal(committed.payload.code, 'history-written-reopen')
  assert.deepEqual(committed.payload.details, { reason: 'verify-failed' })
  const thrown = await call(new Error(secret))
  assert.equal(thrown.status, 500)
  assert.equal(thrown.payload.code, 'commit-unknown')
  assert.deepEqual((await call({ ok: true, file: secret, stats: { removedRows: 2, rejected: secret } })).payload,
    { ok: true, physical: { ok: true, stats: { removedRows: 2 } } })
})

// The classic client bundle has no module export for its internal controller.
// Evaluate that class alone against an isolated fetch stub; no live routes.
const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
function clientController(fetch, resyncHostView = async () => {}, prefs = { ask: false }) {
  const source = client.slice(client.indexOf('class DeletionController'), client.indexOf('// --- row targets'))
  const Controller = runInNewContext(`(${source.trim()})`, {
    fetch, ROUTE_PREFIX: '/dsh-delete-turn', hiddenViaOf: () => new Map(), resyncHostView, getPrefs: () => prefs,
  })
  return new Controller(id)
}
const response = (data, ok = true) => ({ ok, json: async () => data })

test('server stale makes reselection fetch a new revision without replaying the failed delete', async () => {
  const requests = []
  let revision = 'first'
  const controller = clientController(async (url, options) => {
    requests.push({ url, options })
    if (!options.method) return response({ ok: true, physicalRevision: revision, surface: [3] })
    const body = JSON.parse(options.body)
    return body.revision === revision ? response({ ok: true, physical: { ok: true } }) : response({ code: 'stale' }, false)
  })
  await controller.load()
  controller.open(target, controller.view.physicalRevision)
  revision = 'second'
  await controller.confirm()
  assert.equal(controller.view.failure, 'stale')
  assert.equal(controller.view.dialog.revision, 'first')
  await controller.load()
  assert.equal(controller.view.physicalRevision, 'second')
  assert.equal(requests.filter(({ options }) => options.method === 'POST').length, 1)
  assert.ok(requests.filter(({ options }) => !options.method).every(({ options }) => options.cache === 'no-store'))
  controller.close()
  controller.open(target, controller.view.physicalRevision)
  await controller.confirm()
  assert.equal(controller.view.failure, null)
  assert.equal(requests.filter(({ options }) => options.method === 'POST').length, 2)
})

/* 2026-12-11 契约修订（用户：第一次删除就报「会话记录已变化」）：
   旧契约「没捕获 revision 就一律拒绝」把第一次点击挡死；新契约 = 刷新一次 +
   **目标必须仍在新快照里**才允许继续，目标没了仍然拒绝（安全内核不变）。 */
test('a confirmation without a captured revision refreshes once and deletes while the target survives', async () => {
  let posts = 0
  const controller = clientController(async (_url, options) => {
    if (options.method === 'POST') { ++posts; return response({ ok: true, physical: { ok: true } }) }
    return response({ ok: true, physicalRevision: 'loaded', surface: [3] })
  })
  controller.open(target)
  await controller.load()
  await controller.confirm()
  assert.equal(controller.view.failure, null, '目标仍在 → 刷新后应当允许删除')
  assert.equal(posts, 1)
})

test('a confirmation whose target vanished after the refresh is still refused', async () => {
  let posts = 0
  const controller = clientController(async (_url, options) => {
    if (options.method === 'POST') ++posts
    return response({ ok: true, physicalRevision: 'loaded', surface: [] })
  })
  controller.open(target)
  await controller.load()
  await controller.confirm()
  assert.equal(controller.view.failure, 'stale', '目标已消失 → 必须拒绝')
  assert.equal(posts, 0)
})


test('a delayed desktop button refreshes once and deletes while its row survives', async () => {
  let posts = 0
  let revision = 'first'
  const controller = clientController(async (_url, options) => {
    if (options.method) { ++posts; return response({ ok: true, physical: { ok: true } }) }
    return response({ ok: true, physicalRevision: revision, surface: [3] })
  })
  await controller.load()
  const renderedRevision = controller.view.physicalRevision
  revision = 'second'
  await controller.load(true)
  await controller.trigger(target, renderedRevision)
  assert.equal(controller.view.failure, null)
  assert.equal(posts, 1)
})

test('a delayed button whose row is gone after the refresh is still refused', async () => {
  let posts = 0
  let revision = 'first'
  const controller = clientController(async (_url, options) => {
    if (options.method) ++posts
    return response({ ok: true, physicalRevision: revision, surface: revision === 'first' ? [3] : [] })
  })
  await controller.load()
  const renderedRevision = controller.view.physicalRevision
  revision = 'second'
  await controller.load(true)
  await controller.trigger(target, renderedRevision)
  assert.equal(controller.view.failure, 'stale')
  assert.equal(posts, 0)
})


test('a first click before any snapshot refreshes once and then deletes against the rendered revision', async () => {
  const requests = []
  const controller = clientController(async (_url, options) => {
    requests.push(options)
    return options.method
      ? response({ ok: true, physical: { ok: true } })
      : response({ ok: true, physicalRevision: 'loaded', surface: [3] })
  })
  // 状态还没加载完，行按钮上带的是 undefined。
  await controller.trigger(target, undefined)
  const [url, post] = requests.find((options) => options.method === 'POST')
    ? [requests[0], requests.find((options) => options.method === 'POST')]
    : [undefined, undefined]
  assert.ok(url !== undefined)
  assert.deepEqual(JSON.parse(post.body), { ...target, revision: 'loaded', sessionId: id })
  assert.equal(controller.view.failure, null)
})

test('a later empty-revision click cannot pass off an old row against a changed record', async () => {
  let posts = 0
  let revision = 'first'
  const controller = clientController(async (_url, options) => {
    if (options.method) ++posts
    return response({ ok: true, physicalRevision: revision, surface: [3] })
  })
  await controller.load()
  // 行是旧快照渲染的，但按钮捕获不到 revision（延迟点击 / 重新挂载后的旧 DOM）。
  revision = 'second'
  await controller.trigger(target, undefined)
  assert.equal(controller.view.failure, 'stale')
  assert.equal(posts, 0)
})

test('with ask on, the confirmation opened by a snapshotless click carries the fresh revision', async () => {
  const posts = []
  const controller = clientController(async (_url, options) => {
    if (options.method) posts.push(JSON.parse(options.body))
    return options.method
      ? response({ ok: true, physical: { ok: true } })
      : response({ ok: true, physicalRevision: 'loaded', surface: [3] })
  }, async () => {}, { ask: true })
  await controller.trigger(target, undefined)
  assert.equal(controller.view.dialog.revision, 'loaded')
  await controller.confirm()
  assert.equal(posts.length, 1)
  assert.equal(posts[0].revision, 'loaded')
})

test('a host without a writable handle revives the session once and then deletes', async () => {
  const posts = []
  let revived = 0
  let revision = 'rev-1'
  const controller = clientController(async (_url, options) => {
    if (options.method === 'POST') {
      posts.push(JSON.parse(options.body))
      return posts.length === 1
        ? response({ code: 'physical-no-handle', error: 'physical-no-handle' }, false)
        : response({ ok: true, physical: { ok: true } })
    }
    return response({ ok: true, physicalRevision: revision, surface: [3] })
  }, async () => { revived += 1; revision = 'rev-2' })
  await controller.load()
  await controller.trigger(target, controller.view.physicalRevision)
  assert.ok(revived >= 1, '必须替用户重开一次会话')
  assert.equal(posts.length, 2, '重开成功后只重试一次')
  assert.equal(posts[1].revision, 'rev-2', '重试必须带重开后的 revision')
  assert.equal(controller.view.failure, null)
})

test('a still handleless host reports the bounded failure instead of looping', async () => {
  let posts = 0
  const controller = clientController(async (_url, options) => {
    if (options.method === 'POST') { posts += 1; return response({ code: 'physical-no-handle', error: 'physical-no-handle' }, false) }
    return response({ ok: true, physicalRevision: 'rev-1', surface: [3] })
  }, async () => { throw new Error('host view could not reopen') })
  await controller.load()
  await controller.trigger(target, controller.view.physicalRevision)
  assert.equal(posts, 2, '最多重试一次，绝不循环重开')
  assert.equal(controller.view.failure, 'physical-no-handle')
})

test('committed deletion followed by failed view refresh cannot be confirmed again', async () => {
  let posts = 0
  const controller = clientController(async (_url, options) => {
    if (options.method) {
      ++posts
      return response({ ok: true, physical: { ok: true } })
    }
    return response({ ok: true, physicalRevision: 'first', surface: [3] })
  }, async () => { throw new Error('client history could not reopen') })
  await controller.load()
  await controller.trigger(target, controller.view.physicalRevision)
  assert.equal(controller.view.failure, 'view-reload-failed')
  assert.equal(controller.view.physicalRevision, undefined)
  await controller.confirm()
  assert.equal(posts, 1)
})

test('desktop message button posts exact message mode, stable id and rendered revision', async () => {
  const requests = []
  const controller = clientController(async (url, options) => {
    requests.push([url, options])
    return options.method ? response({ ok: true, physical: { ok: true } })
      : response({ ok: true, physicalRevision: 'fixture-revision', surface: [3], turnSeqs: [3] })
  })
  await controller.load()
  const fakeElement = () => {
    const attrs = new Map()
    return { dataset: {}, getAttribute: (k) => attrs.get(k), setAttribute: (k,v) => attrs.set(k,v),
      classList: { add() {}, remove() {} }, appendChild(child) { child.parentElement = this }, querySelector: () => null }
  }
  const host = fakeElement(), button = fakeElement(), turnButton = fakeElement(), row = fakeElement()
  const rowActions = new Map([[row, { host, button, turn: turnButton }]])
  const source = client.slice(client.indexOf('function targetFor('), client.indexOf('// Stable identity of one selectable target')) +
    client.slice(client.indexOf('function injectRowAction('), client.indexOf('function removeThinkAction('))
  const { targetFor, turnTargetFor, injectRowAction } = runInNewContext(`${source}; ({ targetFor, turnTargetFor, injectRowAction })`, { rowActions })
  const node = { kind: 'user', anchorSeq: 3, data: { seq: 3, messageId: prompt.id } }
  let clicked
  const buttonController = { trigger(...args) { clicked = controller.trigger(...args) } }
  injectRowAction(row, node, targetFor(node), turnTargetFor(node), controller.view, buttonController, key => key)
  button.onclick({ stopPropagation() {}, preventDefault() {} })
  await clicked
  const [url, post] = requests.find(([, options]) => options.method === 'POST')
  assert.equal(url, '/dsh-delete-turn/delete-physical')
  assert.deepEqual(JSON.parse(post.body), { mode: 'message', seq: 3, label: 'message', messageId: prompt.id, revision: 'fixture-revision', sessionId: id })
})

test('recoverable persistence failure can retry the same exact revision, but an unsafe selection cannot', async () => {
  let posts = 0
  let failure = { code: 'physical-not-durable', details: { reason: 'history-not-durable' } }
  const controller = clientController(async (_url, options) => {
    if (!options.method) return response({ ok: true, physicalRevision: 'same', surface: [3] })
    ++posts
    assert.equal(JSON.parse(options.body).revision, 'same')
    return response(failure, false)
  })
  await controller.load()
  await controller.trigger(target, 'same')
  assert.equal(controller.view.failure, 'physical-not-durable')
  failure = { code: 'physical-refused', details: { reason: 'unsafe-selection', blockers: [
    { code: 'retained-reference-rewrite-required', seq: 5, targetIndex: 0, text: 'private' },
    { code: 'private', type: 'private' },
  ] } }
  await controller.confirm()
  assert.equal(controller.view.failure, 'physical-refused')
  assert.equal(controller.view.blockers[0].group, 'lineage')
  assert.equal(controller.view.blockers[0].seq, 5)
  assert.equal(controller.view.blockers[1].group, 'unknown')
  assert.doesNotMatch(JSON.stringify(controller.view.blockers), /private/)
  await controller.confirm()
  assert.equal(posts, 2)
})

for (const code of ['physical-write-unconfirmed', 'history-written-reopen', 'unrecognized-code']) {
  test(`${code} remains fail-closed after closing, reselecting and fetching fresh state`, async () => {
    let posts = 0
    const controller = clientController(async (_url, options) => {
      if (!options.method) return response({ ok: true, physicalRevision: 'first', surface: [3] })
      ++posts
      return response({ code }, false)
    })
    await controller.load()
    await controller.trigger(target, 'first')
    const expected = code === 'unrecognized-code' ? 'commit-unknown' : code
    assert.equal(controller.view.failure, expected)
    assert.equal(controller.view.requiresReload, true)
    controller.close()
    controller.setSelecting(true)
    await controller.load(true)
    controller.toggleSelected('same', target, 'first')
    await controller.performBatch()
    await controller.confirm()
    controller.close()
    await controller.trigger(target, 'first')
    assert.equal(controller.view.failure, expected)
    assert.equal(posts, 1)
  })
}

test('a resolved host reset must publish a new retained history window', async () => {
  let revision = 7
  let advance = false
  const session = { getSnapshot: () => ({ openState: 'open' }), async resync() { if (advance) ++revision } }
  const clientSessions = { binding: () => ({ session, eventSource: { getSnapshot: () => ({ revision }) } }) }
  const source = client.slice(client.indexOf('async function resyncHostView('), client.indexOf('// --- controller'))
  const reset = runInNewContext(`(${source.trim()})`, { clientSessions })
  await assert.rejects(reset(id), /history did not reopen/)
  advance = true
  await reset(id)
  assert.equal(revision, 8)
})
