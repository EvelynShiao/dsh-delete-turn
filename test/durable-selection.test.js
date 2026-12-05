import test from 'node:test'
import assert from 'node:assert/strict'
import { foldSurface } from '../src/logic.js'
import { planDurableSelection } from '../src/durable-selection.js'

const row = (type, data, surfaceOp, sourceEventSeqs) => ({ type, data, ...(surfaceOp === undefined ? {} : { surfaceOp }), ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }) })
const start = (turn) => row('turn/start', { turn })
const end = (turn) => row('turn/end', { turn, reason: { kind: 'completed' } })
const stepStart = (turn, step) => row('step/start', { turn, step })
const stepEnd = (turn, step) => row('step/end', { turn, step })
const user = (id, kind = 'user', surfaceOp = 'append', data = {}) => row('user/message', { id, role: 'user', source: { kind }, content: [{ type: 'text', text: id }], ...data }, surfaceOp)
const assistant = (turn, step, id, content = [{ type: 'text', text: id }]) => row('assistant/message', { turn, step, message: { id, role: 'assistant', source: { kind: 'model' }, content }, stream: [] }, 'append')
const attempt = (turn, step) => row('assistant/attempt', { turn, step, stream: [] })
const system = row('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', source: { kind: 'system-prompt' }, content: [] } }, 'append')
const compact = (rows) => rows.map((e, seq) => ({ ...e, seq, time: seq }))
const plan = (rows, target) => planDurableSelection(rows, foldSurface(rows).nodes, target)
const blocked = (result, code) => {
  assert.equal(result.ok, false)
  assert.deepEqual(result.removeSeqs, [])
  assert.ok(result.blockers.some((entry) => entry.code === code), JSON.stringify(result.blockers))
}

function fixture(beforeSecond = [], final = []) {
  return compact([
    start(1), stepStart(1, 1), system, user('first'), assistant(1, 1, 'a1'), stepEnd(1, 1), end(1),
    ...beforeSecond,
    start(2), user('second'), stepStart(2, 1), attempt(2, 1),
    assistant(2, 1, 'tool-advert', [{ type: 'tool-call', id: 'tool-1', name: 'test', arguments: '{}' }]),
    row('tool/call', { turn: 2, step: 1, callId: 'tool-1', name: 'test', arguments: '{}' }),
    row('tool/result', { turn: 2, step: 1, message: { id: 'tool-result', role: 'tool', source: { kind: 'tool' }, toolCallId: 'tool-1', content: [] } }, 'append'), stepEnd(2, 1),
    stepStart(2, 2), attempt(2, 2), assistant(2, 2, 'a2'), stepEnd(2, 2), end(2),
    start(3), user('third'), stepStart(3, 1), assistant(3, 1, 'a3'), stepEnd(3, 1), end(3), ...final,
  ])
}

const seqOf = (events, id) => events.find((e) => (e.data?.id ?? e.data?.message?.id) === id).seq

test('message selection is exactly one unreferenced user event, with no snapshot mutation', () => {
  const rows = fixture()
  const original = structuredClone(rows)
  const result = plan(rows, { mode: 'message', messageId: 'second' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.removeSeqs, [8])
  assert.deepEqual(result.plans[0].surfaceSeqs, [8])
  assert.deepEqual(result.plans[0].residueSeqs, [])
  assert.equal(result.lastSeq, rows.length - 1)
  assert.match(result.snapshotHash, /^[a-f0-9]{64}$/)
  assert.deepEqual(rows, original)
  rows[8].data = { ...rows[8].data, content: [{ type: 'text', text: 'edited in place' }] }
  assert.notEqual(plan(rows, { mode: 'message', seq: 8 }).snapshotHash, result.snapshotHash)
})

test('a clean whole turn selects the closed bracket, all tool rows, and no neighbouring rows', () => {
  const rows = fixture()
  const result = plan(rows, { mode: 'turn', turn: 2 })
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.deepEqual(result.removeSeqs, Array.from({ length: 13 }, (_, i) => 7 + i))
  assert.deepEqual(result.plans[0].surfaceSeqs, [8, 11, 13, 17])
  assert.deepEqual(result.plans[0].residueSeqs, [10, 12, 16])
  blocked(plan(rows, { mode: 'turn', turn: 1 }), 'unproven-turn-event')
})

test('completed step selects only its assistant and tool lifecycle, not brackets or adjacent steps', () => {
  const rows = fixture()
  const result = plan(rows, { mode: 'step', messageId: 'tool-result' })
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.deepEqual(result.removeSeqs, [10, 11, 12, 13])
  assert.deepEqual(result.plans[0].residueSeqs, [10, 12])
})

test('completed reply removes the turn body and keeps the human prompt', () => {
  const rows = fixture()
  const result = plan(rows, { mode: 'reply', messageId: 'a2' })
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  const prompt = seqOf(rows, 'second')
  const expected = rows.filter((e) => e.seq >= 7 && e.seq <= 19 && e.seq !== prompt).map((e) => e.seq)
  assert.deepEqual(result.removeSeqs, expected)
  assert.ok(!result.candidateSeqs.includes(prompt))
})

test('batch is atomic and force cannot swallow an interposed foreign developer surface node', () => {
  const rows = fixture()
  rows.splice(12, 0, row('developer/message', { turn: 2, step: 1, message: { id: 'dev', role: 'developer', source: { kind: 'system' }, content: [] } }, 'append'))
  const result = plan(compact(rows), { force: true, targets: [{ mode: 'message', seq: 3 }, { mode: 'step', seq: 11, force: true }] })
  blocked(result, 'range-not-clean')
  assert.equal(result.plans.length, 2)
  assert.ok(result.candidateSeqs.includes(3))
  assert.ok(!result.candidateSeqs.includes(12))
})

test('successful disjoint batch preserves intervening messages and deduplicates overlaps', () => {
  const rows = fixture()
  const result = plan(rows, { targets: [{ mode: 'message', seq: 8 }, { mode: 'message', seq: 8 }, { mode: 'message', messageId: 'third' }] })
  assert.equal(result.ok, true)
  assert.deepEqual(result.removeSeqs, [8, seqOf(rows, 'third')])
})

test('retained source ranges and title references block exact deletion', () => {
  const rows = fixture([], [row('session/title', { messageSeqs: [8] }), row('user/message', { id: 'later', source: { kind: 'user' } }, 'append', [[8, 10]])])
  const result = plan(rows, { mode: 'message', seq: 8 })
  blocked(result, 'retained-reference-rewrite-required')
  assert.equal(result.blockers.filter((x) => x.code === 'retained-reference-rewrite-required').length, 2)
})

test('editing a durable message and ambiguous prefix context both fail closed', () => {
  const edited = fixture([], [user('edited-second', 'user', { op: 'replace', startSeq: 8, endSeq: 8 })])
  blocked(plan(edited, { mode: 'message', messageId: 'edited-second' }), 'replacement-lineage-rewrite-required')
  blocked(plan(edited, { mode: 'message', seq: 8 }), 'already-deleted')
  const injected = fixture([user('unassigned', 'session-reference')])
  blocked(plan(injected, { mode: 'turn', turn: 2 }), 'unproven-prefix-context')
})

test('message inbox duplicate and cross-bracket consume are not cut with the selected row', () => {
  let rows = fixture([row('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'second' }, { id: 'third' }] })])
  rows.splice(10, 0, row('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1 }))
  rows = compact(rows)
  blocked(plan(rows, { mode: 'message', messageId: 'second' }), 'message-inbox-rewrite-required')
  const result = plan(rows, { mode: 'turn', turn: 2 })
  blocked(result, 'turn-inbox-rewrite-required')
  assert.ok(!result.candidateSeqs.includes(7) && !result.candidateSeqs.includes(10))
})

test('conflicting selectors, sparse snapshots, invalid folds, and unclosed turns refuse', () => {
  const rows = fixture()
  blocked(plan(rows, { mode: 'message', seq: 8, messageId: 'third' }), 'conflicting-target-address')
  blocked(plan(rows, { mode: 'reply', seq: 17, turn: 3 }), 'conflicting-target-address')
  blocked(plan(rows.slice(1), { mode: 'message', seq: 8 }), 'invalid-snapshot')
  blocked(planDurableSelection(rows, foldSurface(rows).nodes.slice(0, -1), { mode: 'message', seq: 8 }), 'invalid-surface')
  blocked(plan(rows.slice(0, -1), { mode: 'message', seq: 8 }), 'unsettled-or-invalid-brackets')
})

test('a turn already covered by a compaction summary is refused with the real cause', () => {
  // The summary body quotes the removed content and its carrier owns the rows,
  // so "delete just this turn" cannot erase it. Name that cause instead of the
  // settlement symptoms the shadow produces.
  const rows = fixture()
  rows.push({ ...row('user/message', { id: 'compact-1', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'summary' }] },
    { op: 'replace', startSeq: 11, endSeq: 17 }), seq: rows.length, time: rows.length })
  blocked(plan(rows, { mode: 'turn', turn: 2 }), 'compaction-shadow-rewrite-required')
  // A turn outside that window is untouched by the carrier.
  assert.equal(plan(rows, { mode: 'turn', turn: 3 }).ok, true, JSON.stringify(plan(rows, { mode: 'turn', turn: 3 }).blockers))
})
