import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { foldSurface } from '../src/logic.js'
import { planDurableSelection } from '../src/durable-selection.js'

const event = (type, data, surfaceOp, sourceEventSeqs) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}), ...(sourceEventSeqs ? { sourceEventSeqs } : {}) })
const text = (text) => ({ type: 'text', text })
const message = (id, role, source, content = [text(id)]) => ({ id, role, source, content })
const prompt = (id) => message(id, 'user', { kind: 'user' })
const change = (target, inserted, removedCount, extra = {}) => event('agent/inbox/spliced', { target, start: 0, inserted, ...(removedCount ? { removedCount } : {}), ...extra })
const requestHeader = (reason = 'series', provider = 'p') => event('request/header', { reason, header: { config: { provider, model: 'm' } } })
const requestContext = (contextWindow = 100) => event('request/context', { provider: 'p', model: 'm', contextWindow })
const dense = (rows) => rows.map((e, seq) => ({ ...e, seq, time: 1700000000000 + seq }))
const plan = (rows, request = { mode: 'turn', turn: 2 }) => {
  const events = dense(rows)
  return planDurableSelection(events, foldSurface(events).nodes, request)
}
const block = (result, code) => {
  assert.equal(result.ok, false)
  assert.deepEqual(result.removeSeqs, [])
  assert.ok(result.blockers.some((e) => e.code === code), JSON.stringify(result.blockers))
}

function turn(turn, extras = {}) {
  const id = `prompt-${turn}`
  return [
    change('next-turn', [prompt(id)]),
    event('turn/start', { turn }),
    change('next-turn', [], 1), event('step/start', { turn, step: 1 }),
    ...(extras.system ? [event('system/message', { turn, step: 1, message: message('sys', 'system', { kind: 'system-prompt' }) }, 'append')] : []),
    event('user/message', prompt(id), 'append'),
    ...(extras.controls ?? []),
    event('assistant/message', { turn, step: 1, stream: [], message: message(`answer-${turn}`, 'assistant', { kind: 'model', provider: 'p', model: 'm' }) }, 'append'),
    event('step/end', { turn, step: 1 }), event('turn/end', { turn, reason: { kind: 'completed' } }),
  ]
}

function fixture() {
  return [...turn(1, { system: true, controls: [requestHeader('initial'), requestContext()] }),
    ...turn(2, { controls: [requestHeader(), requestContext()] }), ...turn(3)]
}

const secondInsert = (rows) => rows.findIndex((e) => e.data?.inserted?.[0]?.id === 'prompt-2')
const secondConsume = (rows) => secondInsert(rows) + 2

test('a clean native whole turn includes its detached queue insert and full turn bracket', () => {
  const rows = fixture()
  const result = plan(rows)
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  const first = secondInsert(rows)
  const last = rows.findIndex((e) => e.type === 'turn/end' && e.data.turn === 2)
  assert.deepEqual(result.removeSeqs, Array.from({ length: last - first + 1 }, (_, i) => first + i))
  assert.deepEqual(result.plans[0].surfaceSeqs.map((seq) => rows[seq].data.id ?? rows[seq].data.message.id), ['prompt-2', 'answer-2'])
  const messageOnly = plan(rows, { mode: 'message', messageId: 'prompt-2' })
  assert.equal(messageOnly.ok, true, JSON.stringify(messageOnly.blockers))
  assert.deepEqual(messageOnly.removeSeqs, [first, secondConsume(rows), rows.findIndex((e) => e.type === 'user/message' && e.data.id === 'prompt-2')])
  block(plan(rows, { mode: 'turn', turn: 1 }), 'unproven-turn-event')
})

test('mixed batch, side mutations, differing payload, pending earlier item and canceled consume refuse', () => {
  for (const mutate of [
    (rows) => rows[secondInsert(rows)].data.inserted.push(prompt('unrelated')),
    (rows) => rows.splice(secondConsume(rows), 0, change('next-step', [prompt('side')]), change('next-step', [], 1)),
    (rows) => { rows[secondInsert(rows)].data.inserted[0].content[0].text = 'different queue copy' },
    (rows) => rows.splice(secondInsert(rows), 0, change('next-step', [prompt('pending')])),
    (rows) => { rows[secondConsume(rows)].data.outcome = 'canceled' },
  ]) {
    const rows = fixture()
    mutate(rows)
    block(plan(rows), 'turn-inbox-rewrite-required')
  }
})

test('changed controls, retained control references, and protected surface rewrites refuse', () => {
  const changed = fixture()
  changed[changed.findIndex((e) => e.type === 'request/header' && e.data.reason === 'series')] = requestHeader('change', 'new-provider')
  block(plan(changed), 'unproven-turn-control-event')
  const changedContext = fixture()
  changedContext[changedContext.findLastIndex((e) => e.type === 'request/context')] = requestContext(200)
  block(plan(changedContext), 'unproven-turn-control-event')
  const referenced = fixture()
  const headerSeq = referenced.findIndex((e) => e.type === 'request/header' && e.data.reason === 'series')
  referenced.push(event('developer/message', { headerSeq, message: message('dev', 'developer', { kind: 'tool-registry' }) }, 'append'))
  block(plan(referenced), 'retained-reference-rewrite-required')
  const rewritten = fixture()
  const sys = rewritten.findIndex((e) => e.type === 'system/message')
  rewritten.splice(secondConsume(rewritten) + 2, 0, event('system/message', {
    turn: 2, step: 1, message: message('other-system', 'system', { kind: 'system-prompt' }),
  }, { op: 'replace', startSeq: sys, endSeq: sys }, [sys]))
  block(plan(rewritten), 'unproven-turn-event')
})

test('SK exact writer and installed v4 restore remove the native queued payload without widening', {
  skip: process.env.DSH_TEST_INSTALLED_RESTORE !== '1',
}, async () => {
  const install = process.env.DSH_INSTALL_DIR
  assert.ok(install)
  const resolve = createRequire(join(install, 'package.json')).resolve
  const [{ exciseSessionBuffer, encodeSessionBuffer, decodeSessionBuffer }, { Session, KNOWN_SESSION_EVENT_TYPES }, { restoreReleasedV4Artifact }] = await Promise.all([
    import('../../dsh-session-kit/lib/excise.js'),
    import(pathToFileURL(resolve('@deepseek-ai/dsh-session')).href),
    import(pathToFileURL(resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href),
  ])
  const header = { id: 'isolated-queue-fixture', version: 4, createdAt: 1700000000000, cwd: 'C:/fixture', isSeeded: false, delegationDepth: 0 }
  const before = dense(fixture())
  const restore = (events) => {
    restoreReleasedV4Artifact({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
    return Session.fromRestore(header.id, events, header, 0, 'detached', []).deriveMessages().map(({ id }) => id)
  }
  assert.deepEqual(restore(before), ['sys', 'prompt-1', 'answer-1', 'prompt-2', 'answer-2', 'prompt-3', 'answer-3'])
  const selection = plan(before)
  assert.equal(selection.ok, true, JSON.stringify(selection.blockers))
  const headerFrame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'))
  const input = encodeSessionBuffer(headerFrame, before)
  assert.throws(() => exciseSessionBuffer(input, [2], { exactSeqs: selection.removeSeqs.slice(1) }), /additional.*inbox/i)
  const excised = exciseSessionBuffer(input, [2], { exactSeqs: selection.removeSeqs })
  assert.ok(excised.buf, JSON.stringify(excised.errors))
  const after = decodeSessionBuffer(excised.buf).rows
  assert.equal(after.length, before.length - selection.removeSeqs.length)
  assert.deepEqual(restore(after), ['sys', 'prompt-1', 'answer-1', 'prompt-3', 'answer-3'])
  assert.deepEqual(after.filter((row) => row.type === 'agent/inbox/spliced' && row.data.inserted.length).map((row) => row.data.inserted[0].id), ['prompt-1', 'prompt-3'])
  assert.ok(!/prompt-2|answer-2/.test(JSON.stringify(after)))
})
