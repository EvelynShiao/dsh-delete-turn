// 「本轮到后续全删除」的候选日志规划：保留边界前的精确前缀，并把落在被删区间
// 里的当前状态（模型选择 / 标题 / 预设）搬到新尾巴上。
//
// 这些是纯规划断言：不碰磁盘、不需要宿主校验器。真实会话上的重建校验另有
// 只读探针（prefix 方案对 43816372 / edf886e8 全轮 PASS）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildPrefixCandidate } from '../src/physical-writer.js'

const ev = (seq, type, data, extra = {}) => ({ seq, type, ...(data === undefined ? {} : { data }), ...extra })

// turn1: 0..4 (start 1, end 4), turn2: 5..9, turn3: 10..14
const rows = [
  ev(0, 'model/selection', { provider: 'p1', model: 'm1' }),
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', { id: 'u1' }),
  ev(3, 'assistant/message', { id: 'a1' }),
  ev(4, 'turn/end', { reason: 'completed' }),
  ev(5, 'turn/start', { turn: 2 }),
  ev(6, 'user/message', { id: 'u2' }),
  ev(7, 'model/selection', { provider: 'p2', model: 'm2' }),
  ev(8, 'assistant/message', { id: 'a2' }),
  ev(9, 'turn/end', { reason: 'completed' }),
  ev(10, 'turn/start', { turn: 3 }),
  ev(11, 'user/message', { id: 'u3' }),
  ev(12, 'session/title', { title: 'later title', messageSeqs: [] }),
  ev(13, 'assistant/message', { id: 'a3' }),
  ev(14, 'turn/end', { reason: 'completed' }),
]
const decoded = { header: { id: 'session-x', isSeeded: false }, rows }

test('prefix ends right before the target turn start and keeps nothing after it', () => {
  const built = buildPrefixCandidate(decoded, 2)
  assert.equal(built.ok, true)
  assert.equal(built.boundary, 4)
  // 0..4 are the kept events; the two carried values land at 5 and 6.
  assert.deepEqual(built.rows.map((e) => e.seq), [0, 1, 2, 3, 4, 5, 6])
  assert.equal(built.rows.slice(0, 5).at(-1).type, 'turn/end')
  assert.equal(built.rows.at(-1).seq, built.rows.length - 1)
  assert.equal(built.empty, false)
  assert.equal(built.cut, -1)
})

test('the current model / title carried over from the removed range keep their seq contiguous', () => {
  const built = buildPrefixCandidate(decoded, 2)
  const types = built.rows.map((e) => e.type)
  // p1 from the prefix, then the newer p2 and the title from the removed tail.
  assert.deepEqual(types, ['model/selection', 'turn/start', 'user/message', 'assistant/message', 'turn/end', 'model/selection', 'session/title'])
  assert.deepEqual(built.rows[5].data, { provider: 'p2', model: 'm2' })
  assert.equal(built.rows[6].seq, 6)
  assert.equal(built.carried, 2)
  assert.equal(built.dropped, 8)
})

test('an identical carried value is not duplicated', () => {
  const same = {
    header: { id: 'session-s', isSeeded: false },
    rows: [
      ev(0, 'model/selection', { provider: 'p1', model: 'm1' }),
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'turn/end', { reason: 'completed' }),
      ev(3, 'turn/start', { turn: 2 }),
      ev(4, 'model/selection', { provider: 'p1', model: 'm1' }),
      ev(5, 'turn/end', { reason: 'completed' }),
    ],
  }
  const built = buildPrefixCandidate(same, 2)
  assert.equal(built.carried, 0)
  assert.deepEqual(built.rows.map((e) => e.seq), [0, 1, 2])
})

test('a title that only lives in the removed tail is carried once, not twice', () => {
  const once = buildPrefixCandidate(decoded, 3)
  assert.equal(once.carried, 1)
  assert.equal(once.rows.at(-1).type, 'session/title')
  assert.equal(once.rows.at(-1).data.title, 'later title')
  assert.equal(once.dropped, 4)
})

test('deleting from the first turn falls back to a seed-only log', () => {
  const built = buildPrefixCandidate(decoded, 1)
  assert.equal(built.ok, true)
  assert.equal(built.empty, true)
  assert.equal(built.rows.length, 1)
  assert.equal(built.rows[0].type, 'model/selection')
  assert.equal(built.rows[0].seq, 0)
  assert.equal(built.cut, -1)
})

test('an inherited marker inside the kept prefix stays the seed cut', () => {
  const seeded = {
    header: { id: 'session-y', isSeeded: true },
    rows: [
      ev(0, 'session/end-seed', {}),
      ev(1, 'session/end-seed', { inherited: true }),
      ev(2, 'turn/start', { turn: 1 }),
      ev(3, 'turn/end', { reason: 'completed' }),
      ev(4, 'turn/start', { turn: 2 }),
      ev(5, 'turn/end', { reason: 'completed' }),
      ev(6, 'session/end-seed', { inherited: true }),
    ],
  }
  const built = buildPrefixCandidate(seeded, 2)
  assert.equal(built.ok, true)
  assert.equal(built.cut, 1)
  assert.deepEqual(built.rows.map((e) => e.seq), [0, 1, 2, 3])
})

test('a turn number the log does not have is refused with its number', () => {
  const built = buildPrefixCandidate(decoded, 9)
  assert.equal(built.ok, false)
  assert.equal(built.reason, 'no-such-turn:9')
})

test('carried metadata never brings a surface op or a source list with it', () => {
  const withOps = {
    header: { id: 'session-z', isSeeded: false },
    rows: [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'turn/end', { reason: 'completed' }),
      ev(2, 'turn/start', { turn: 2 }),
      ev(3, 'session/title', { title: 'kept', messageSeqs: [0] }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] }),
      ev(4, 'turn/end', { reason: 'completed' }),
    ],
  }
  const built = buildPrefixCandidate(withOps, 2)
  const carried = built.rows.at(-1)
  assert.equal(carried.type, 'session/title')
  assert.equal(carried.surfaceOp, undefined)
  assert.equal(carried.sourceEventSeqs, undefined)
  assert.equal(carried.seq, 2)
})
test('a queue consumption inside the removed range is re-recorded at the new tail', () => {
  // Without this the host forgets the prompt was already consumed and replays
  // it as a new turn: the deleted message comes back.
  const rows = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'p1' }] }),
    ev(2, 'turn/end', { reason: 'completed' }),
    ev(3, 'turn/start', { turn: 2 }),
    ev(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 2, inserted: [] }),
    ev(5, 'turn/end', { reason: 'completed' }),
  ]
  const built = buildPrefixCandidate({ header: { id: 'session-q', isSeeded: false }, rows }, 2)
  assert.equal(built.ok, true)
  assert.equal(built.inboxCarried, 1)
  assert.equal(built.rows.length, 4)
  const last = built.rows.at(-1)
  assert.equal(last.type, 'agent/inbox/spliced')
  // Only the kept entry can be claimed: the removed range asked for 2 removals
  // but the surviving queue held exactly one item.
  assert.deepEqual(last.data, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  assert.equal(last.seq, built.rows.length - 1)
  assert.ok(Number.isSafeInteger(last.time))
})

test('a turn that queued and consumed its own prompt leaves no queue row behind', () => {
  const rows = [
    ev(0, 'turn/start', { turn: 1 }),
    ev(1, 'turn/end', { reason: 'completed' }),
    ev(2, 'turn/start', { turn: 2 }),
    ev(3, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'p2' }] }),
    ev(4, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev(5, 'turn/end', { reason: 'completed' }),
  ]
  const built = buildPrefixCandidate({ header: { id: 'session-r', isSeeded: false }, rows }, 2)
  assert.equal(built.ok, true)
  assert.equal(built.inboxCarried, 0)
  assert.ok(built.rows.every((e) => e.type !== 'agent/inbox/spliced'))
})

test('no queue row means no extra event', () => {
  const built = buildPrefixCandidate(decoded, 2)
  assert.equal(built.inboxCarried, 0)
  assert.ok(built.rows.every((e) => e.type !== 'agent/inbox/spliced'))
})

test('a consumption inside the kept prefix is not re-recorded', () => {
  const rows = [
    ev(0, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'p1' }] }),
    ev(1, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev(2, 'turn/start', { turn: 1 }),
    ev(3, 'turn/end', { reason: 'completed' }),
    ev(4, 'turn/start', { turn: 2 }),
    ev(5, 'turn/end', { reason: 'completed' }),
  ]
  const built = buildPrefixCandidate({ header: { id: 'session-s2', isSeeded: false }, rows }, 2)
  assert.equal(built.ok, true)
  assert.equal(built.inboxCarried, 0)
})

test('a removed consume that ate a kept queue entry is re-recorded exactly once', () => {
  // Real shape: both prompts were queued in the kept prefix; the removed turn is
  // the one whose consume row drained the first of them.
  const rows = [
    ev(0, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'p1' }] }),
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'turn/end', { reason: 'completed' }),
    ev(3, 'agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [{ id: 'p2' }] }),
    ev(4, 'turn/start', { turn: 2 }),
    ev(5, 'agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    ev(6, 'turn/end', { reason: 'completed' }),
  ]
  const built = buildPrefixCandidate({ header: { id: 'session-s3', isSeeded: false }, rows }, 2)
  assert.equal(built.ok, true)
  assert.equal(built.inboxCarried, 1)
  assert.deepEqual(built.rows.at(-1).data, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
  // One entry is still pending and must stay pending.
  assert.equal(built.rows.filter((e) => e.type === 'agent/inbox/spliced' && e.data?.inserted?.length > 0).length, 2)
})
