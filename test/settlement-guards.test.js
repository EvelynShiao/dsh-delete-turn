import test from 'node:test'
import assert from 'node:assert/strict'
import { foldSurface } from '../src/logic.js'
import { planDurableSelection } from '../src/durable-selection.js'

const row = (type, data, surfaceOp, src) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}), ...(src ? { sourceEventSeqs: src } : {}) })
const mark = (type, data) => row(type, data)
const user = (id, kind = 'user') => row('user/message', { id, source: { kind }, content: [{ type: 'text', text: id }] }, 'append')
const answer = (step, id, content = []) => row('assistant/message', { turn: 1, step, message: { id, content }, stream: [] }, 'append')
const dense = (rows) => rows.map((e, seq) => ({ ...e, seq, time: seq }))
const attempt = (step) => mark('assistant/attempt', { turn: 1, step, stream: [] })
const settle = (rows, mode, messageId = 'tool-step') => {
  const events = dense(rows)
  return planDurableSelection(events, foldSurface(events).nodes, { mode, messageId })
}
const seqOf = (rows, type, condition = () => true) => rows.findIndex((e) => e.type === type && condition(e.data))
const block = (result, code) => {
  assert.equal(result.ok, false)
  assert.deepEqual(result.removeSeqs, [])
  assert.ok(result.blockers.some((e) => e.code === code), JSON.stringify(result.blockers))
}

function fixture() {
  return [
    mark('turn/start', { turn: 1 }), mark('step/start', { turn: 1, step: 1 }),
    row('system/message', { turn: 1, step: 1, message: { id: 'sys', content: [] } }, 'append'),
    user('prompt'), user('injected', 'plugin:fixture'), attempt(1),
    answer(1, 'tool-step', [{ type: 'tool-call', id: 'a' }]),
    mark('tool/call', { turn: 1, step: 1, callId: 'a' }),
    row('tool/result', { turn: 1, step: 1, message: { id: 'result', toolCallId: 'a' } }, 'append'),
    mark('step/end', { turn: 1, step: 1 }), mark('step/start', { turn: 1, step: 2 }),
    attempt(2), answer(2, 'answer'), mark('step/end', { turn: 1, step: 2 }),
    mark('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

test('step includes exact retry pair after the Step bracket but not next-step attempt', () => {
  const events = fixture()
  events.splice(10, 0, mark('llm/retry', { turn: 1, step: 1, retryId: 'retry-a' }))
  events.splice(12, 0, mark('llm/retry-started', { turn: 1, step: 1, retryId: 'retry-a' }))
  const result = settle(events, 'step')
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.deepEqual(result.removeSeqs, [5, 6, 7, 8, 10, 12])
  const bad = [...events, mark('llm/retry-started', { turn: 2, step: 1, retryId: 'retry-a' })]
  block(settle(bad, 'step'), 'retained-settlement-lineage')
})

test('selected scope refuses unknown request, nested tool, and post-bracket lineage', () => {
  for (const type of ['request/context', 'tool/ptc-dispatch', 'unknown/plugin-data']) {
    const events = fixture()
    events.splice(7, 0, mark(type, { turn: 1, step: 1 }))
    block(settle(events, 'step'), 'unproven-settlement-event')
  }
  const outOfCoordinates = [...fixture(), mark('subagent/result', { rootCallId: 'a' })]
  block(settle(outOfCoordinates, 'step'), 'retained-settlement-lineage')
})

test('abnormal terminal outcome is removable with its turn, and later references still refuse', () => {
  const events = fixture()
  events.at(-1).data.reason = { kind: 'error', error: { message: 'retained terminal error' } }
  const failed = settle(events, 'reply', 'answer')
  assert.equal(failed.ok, true, JSON.stringify(failed.blockers))
  assert.ok(!failed.removeSeqs.includes(3), 'the human prompt stays')
  const referenced = [...fixture(), mark('command/done', { sourceEventSeq: 6 })]
  block(settle(referenced, 'step'), 'retained-reference-rewrite-required')
  const outgoing = fixture()
  outgoing[8].sourceEventSeqs = [3, 7]
  block(settle(outgoing, 'step'), 'settlement-source-lineage-rewrite-required')
})

test('an injected reply row with inbox payload copy is blocked but retained human input is not', () => {
  const queued = (id) => mark('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [{ id }] })
  const injectedCopy = [queued('injected'), ...fixture()]
  block(settle(injectedCopy, 'reply', 'answer'), 'message-inbox-rewrite-required')
  const humanCopy = [queued('prompt'), ...fixture()]
  const result = settle(humanCopy, 'reply', 'answer')
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.ok(!result.removeSeqs.includes(0))
  assert.ok(!result.removeSeqs.includes(seqOf(humanCopy, 'user/message', ({ id }) => id === 'prompt')))
})

function withJobs() {
  const events = fixture()
  const jobs = ['bash-one', 'bash-two'].flatMap(jobId => {
    const data = { jobId, owner: 'session-fixture', kind: 'bash', label: 'fixture', startedAt: 1, toolCall: { callId: 'a', rootCallId: 'a' } }
    return [mark('job/registered', data), mark('job/settled', { ...data, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true })]
  })
  events.splice(8, 0, ...jobs)
  return events
}

test('reply removes the turn body and keeps only the human prompts', () => {
  const events = withJobs()
  const result = settle(events, 'reply', 'answer')
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  // The system message is this session's protected head (first surface event),
  // and the host refuses a log where the head has no step bracket or a step has
  // no open turn. So the head's own bracket - turn/start, step/start, the head,
  // step/end, turn/end - stays; everything else of the turn goes.
  const keep = new Set([0, 1, 2, 3, 13, 18])
  for (let s = 0; s < events.length; s += 1) {
    if (!keep.has(s)) assert.ok(result.removeSeqs.includes(s), `expected seq ${s} (${events[s].type}) removed`)
  }
  assert.ok(!result.removeSeqs.includes(3))
  const step = settle(events, 'step')
  assert.equal(step.ok, true, JSON.stringify(step.blockers))
  assert.deepEqual(step.removeSeqs, [5, 6, 7, 8, 9, 10, 11, 12])
})

test('unmatched, late, nested, foreign and referenced jobs prevent exact excision', () => {
  for (const change of [
    e => e.splice(9, 1),
    e => e.push(...e.splice(9, 1)),
    e => { e[8].data.toolCall = { callId: 'a', rootCallId: 'foreign' } },
    e => { e[9].data.owner = 'session-foreign' },
    e => e.splice(9, 0, mark('job/output', { jobId: 'bash-one' })),
  ]) {
    const events = withJobs()
    change(events)
    block(settle(events, 'reply', 'answer'), 'unproven-settlement-event')
  }
  block(settle([...withJobs(), mark('command/done', { jobId: 'bash-one' })], 'reply', 'answer'), 'retained-settlement-lineage')
})

test('prompt-crossing steering stays while the reply body leaves', () => {
  const events = fixture()
  events.splice(7, 0, user('steered'))
  const result = settle(events, 'reply', 'answer')
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  assert.ok(!result.removeSeqs.includes(3))
  assert.ok(!result.removeSeqs.includes(7))
})

test('a job that settles AFTER its tool result still leaves with the reply', () => {
  // The host reports some settlements only after the result already landed:
  // call -> registered -> result -> settled. That order is legal, and the
  // excision still has to take all four rows with the reply.
  const events = fixture()
  const data = { jobId: 'bash-late', owner: 'session-fixture', kind: 'bash', label: 'fixture', startedAt: 1, toolCall: { callId: 'a', rootCallId: 'a' } }
  const settled = { ...data, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true }
  events.splice(events.findIndex((e) => e.type === 'tool/call') + 1, 0, mark('job/registered', data))
  events.splice(events.findIndex((e) => e.type === 'tool/result') + 1, 0, mark('job/settled', settled))
  const placed = dense(events)
  const callSeq = placed.findIndex((e) => e.type === 'tool/call')
  const regSeq = placed.findIndex((e) => e.type === 'job/registered')
  const resultSeq = placed.findIndex((e) => e.type === 'tool/result')
  const settledSeq = placed.findIndex((e) => e.type === 'job/settled')
  assert.ok(callSeq < regSeq && regSeq < settledSeq && resultSeq < settledSeq)
  const result = planDurableSelection(placed, foldSurface(placed).nodes, { mode: 'reply', messageId: 'answer' })
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
  for (const seq of [callSeq, regSeq, resultSeq, settledSeq]) {
    assert.ok(result.removeSeqs.includes(seq), `seq ${seq} (${placed[seq].type}) must leave with the reply`)
  }
})

test('a job that settles between call and result is still accepted', () => {
  // The other legal order on the same rows must not regress.
  const events = fixture()
  const data = { jobId: 'bash-early', owner: 'session-fixture', kind: 'bash', label: 'fixture', startedAt: 1, toolCall: { callId: 'a', rootCallId: 'a' } }
  const settled = { ...data, finishedAt: 2, status: 'completed', cause: 'producer', producerReported: true }
  events.splice(events.findIndex((e) => e.type === 'tool/call') + 1, 0, mark('job/registered', data), mark('job/settled', settled))
  const result = settle(events, 'reply', 'answer')
  assert.equal(result.ok, true, JSON.stringify(result.blockers))
})
