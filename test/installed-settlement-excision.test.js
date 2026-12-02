// Opt-in installed-runtime probe; never opens a user session or writes a file.
// DSH_TEST_INSTALLED_RESTORE=1 ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test test/installed-settlement-excision.test.js
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { foldSurface } from '../src/logic.js'
import { planDurableSelection } from '../src/durable-selection.js'

const install = process.env.DSH_INSTALL_DIR
const installed = process.env.DSH_TEST_INSTALLED_RESTORE === '1'
const fixtureId = 'settlement-excision-fixture'
const header = { id: fixtureId, version: 4, createdAt: 1700000000000, cwd: 'C:/fixture', isSeeded: false, delegationDepth: 0 }
const event = (type, data, surfaceOp, sourceEventSeqs) => ({ type, data, ...(surfaceOp === undefined ? {} : { surfaceOp }), ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }) })
const text = (text) => ({ type: 'text', text })
const message = (id, role, kind, content, extra = {}) => ({ id, role, source: { kind }, content, ...extra })
const assistant = (turn, step, id, content = [text(id)]) => event('assistant/message', {
  turn, step, stream: [], message: { ...message(id, 'assistant', 'model', content), source: { kind: 'model', provider: 'fixture-provider', model: 'fixture-model' } },
}, 'append')
const turnOpen = (turn) => event('turn/start', { turn })
const turnClose = (turn) => event('turn/end', { turn, reason: { kind: 'completed' } })
const stepOpen = (turn, step) => event('step/start', { turn, step })
const stepClose = (turn, step) => event('step/end', { turn, step })
const prompt = (id, kind = 'user') => event('user/message', message(id, 'user', kind, [text(id)]), 'append')
const marks = (turn) => [
  turnOpen(turn), prompt(`prompt-${turn}`), stepOpen(turn, 1), assistant(turn, 1, `answer-${turn}`), stepClose(turn, 1), turnClose(turn),
]

function fixture() {
  const rows = [
    turnOpen(1), stepOpen(1, 1), event('system/message', { turn: 1, step: 1, message: message('sys', 'system', 'system-prompt', [text('system')]) }, 'append'),
    prompt('prompt-1'),
    event('request/header', { header: { config: { provider: 'fixture-provider', model: 'fixture-model' } }, reason: 'initial' }),
    assistant(1, 1, 'answer-1'), stepClose(1, 1), turnClose(1),
    turnOpen(2), prompt('prompt-2'), prompt('injected-secret', 'plugin:fixture-context'),
    stepOpen(2, 1),
    event('assistant/attempt', { turn: 2, step: 1, stream: [] }),
    assistant(2, 1, 'assistant-tool-secret', [{ type: 'tool-call', id: 'call-secret', name: 'fixture', arguments: '{"secret":true}' }]),
    event('tool/call', { turn: 2, step: 1, callId: 'call-secret', name: 'fixture', arguments: '{"secret":true}' }),
    event('tool/result', { turn: 2, step: 1, message: { ...message('tool-result-secret', 'tool', 'tool', [text('tool-data-secret')]), toolCallId: 'call-secret', source: { kind: 'tool', callId: 'call-secret' } } }, 'append', [14]),
    stepClose(2, 1), stepOpen(2, 2), assistant(2, 2, 'reply-secret'), stepClose(2, 2), turnClose(2),
    ...marks(3),
  ]
  return rows.map((row, seq) => ({ ...row, seq, time: header.createdAt + seq }))
}

// Deliberately narrow fixture transform. Input contains only append surface
// events and sourceEventSeqs; never expose this as a live rewrite API.
function omitFixtureRows(rows, removed) {
  const kept = rows.filter((event) => !removed.has(event.seq))
  const seqMap = new Map(kept.map(({ seq }, index) => [seq, index]))
  return kept.map(({ seq, sourceEventSeqs, ...event }) => ({
    ...event, seq: seqMap.get(seq),
    ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs: sourceEventSeqs.map((source) => {
      assert.ok(seqMap.has(source), 'retained reference must not dangle')
      return seqMap.get(source)
    }) }),
  }))
}

async function installedModules() {
  assert.ok(install, 'installed restore fixture needs the DSH_INSTALL_DIR environment variable')
  const resolve = createRequire(join(install, 'package.json')).resolve
  const sessionPath = pathToFileURL(resolve('@deepseek-ai/dsh-session')).href
  const formatPath = pathToFileURL(resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href
  return Promise.all([import(sessionPath), import(formatPath)])
}

test('installed v4 restore verifies empty bracket preservation for exact step and reply excision', { skip: !installed }, async () => {
  const [{ Session, KNOWN_SESSION_EVENT_TYPES }, { restoreReleasedV4Artifact }] = await installedModules()
  const restore = (events) => {
    restoreReleasedV4Artifact({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
    const session = Session.fromRestore(fixtureId, events, header, 0, 'detached', [])
    assert.deepEqual(JSON.parse(JSON.stringify(session.snapshotEvents().slice(0, events.length))), JSON.parse(JSON.stringify(events)))
    return session.deriveMessages().map(({ id }) => id)
  }
  const before = fixture()
  assert.deepEqual(restore(before), ['sys', 'prompt-1', 'answer-1', 'prompt-2', 'injected-secret', 'assistant-tool-secret', 'tool-result-secret', 'reply-secret', 'prompt-3', 'answer-3'])
  // Removing only the result is deliberately invalid: tool declaration and
  // call survived on the same step and step/end cannot close open tools.
  assert.throws(() => restore(omitFixtureRows(before, new Set([15]))), /tool/i)
  for (const [target, expectedSeqs, expectedIds, removedWords] of [
    [{ mode: 'step', messageId: 'assistant-tool-secret' }, [12, 13, 14, 15], ['sys', 'prompt-1', 'answer-1', 'prompt-2', 'injected-secret', 'reply-secret', 'prompt-3', 'answer-3'], ['assistant-tool-secret', 'call-secret', 'tool-result-secret', 'tool-data-secret']],
  ]) {
    const diagnostic = planDurableSelection(before, foldSurface(before).nodes, target)
    assert.equal(diagnostic.ok, true, JSON.stringify(diagnostic.blockers))
    assert.deepEqual(diagnostic.removeSeqs, expectedSeqs)
    const after = omitFixtureRows(before, new Set(diagnostic.removeSeqs))
    assert.deepEqual(restore(after), expectedIds)
    const json = JSON.stringify(after)
    for (const word of removedWords) assert.ok(!json.includes(word), `durable JSON retained ${word}`)
    assert.deepEqual(after.filter((e) => e.type.startsWith('step/') || e.type.startsWith('turn/')).map(({ type, data }) => [type, data]),
      before.filter((e) => e.type.startsWith('step/') || e.type.startsWith('turn/')).map(({ type, data }) => [type, data]))
    assert.ok(after.every((event) => event.surfaceOp === undefined || event.surfaceOp === 'append'), 'no placeholder/replacement event')
  }
})

test('installed v4 restore accepts a reply removal that drops the whole turn body', { skip: !installed }, async () => {
  const [{ Session, KNOWN_SESSION_EVENT_TYPES }, { restoreReleasedV4Artifact }] = await installedModules()
  const restore = (events) => {
    restoreReleasedV4Artifact({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
    const session = Session.fromRestore(fixtureId, events, header, 0, 'detached', [])
    return session.deriveMessages().map(({ id }) => id)
  }
  const before = fixture()
  const diagnostic = planDurableSelection(before, foldSurface(before).nodes, { mode: 'reply', messageId: 'reply-secret' })
  assert.equal(diagnostic.ok, true, JSON.stringify(diagnostic.blockers))
  for (let s = 8; s <= 20; s += 1) if (s !== 9) assert.ok(diagnostic.removeSeqs.includes(s), `turn body seq ${s} leaves`)
  assert.ok(!diagnostic.removeSeqs.includes(9), 'human prompt stays')
  const after = omitFixtureRows(before, new Set(diagnostic.removeSeqs))
  for (const event of after) {
    if (Number.isSafeInteger(event.data?.turn) && event.data.turn > 2) event.data.turn -= 1
  }
  assert.deepEqual(restore(after), ['sys', 'prompt-1', 'answer-1', 'prompt-2', 'prompt-3', 'answer-3'])
  const json = JSON.stringify(after)
  for (const word of ['assistant-tool-secret', 'call-secret', 'tool-result-secret', 'tool-data-secret', 'reply-secret', 'injected-secret']) {
    assert.ok(!json.includes(word), `durable JSON retained ${word}`)
  }
  assert.ok(after.every((event) => event.surfaceOp === undefined || event.surfaceOp === 'append'), 'no placeholder/replacement event')
})
