import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import { decodeSessionBuffer, encodeSessionBuffer, exciseGate, exciseSessionBuffer } from '../src/vendor/excise.js'

/* 2026-12-09 回归：宿主 Relationships.span() 要求 compaction/prune 的 shadowedRange 两端
   都落在**当前** surface 上、shadowedSeqs 恰好等于这段连续切片，且**空数组一律不收**。
   删掉被 prune 记账的那一行之后，旧实现留下「range 指幽灵 + seqs 空」的声明，宿主整份
   日志拒载（session-59d68306 / b15ea107 实锤）。现在改为整条丢弃 prune，并把它记账的
   tool/result id 交给门禁当已消费凭据；载体型 tool/result 也不再要求消费一次调用。 */

const id = 'session-prunespanfixture'
const header = { id, version: 4, createdAt: 1700000000000, cwd: 'C:/fixture', isSeeded: false, delegationDepth: 0 }
const event = (type, data, surfaceOp) => ({ type, data, ...(surfaceOp ? { surfaceOp } : {}) })
const text = (value) => ({ type: 'text', text: value })
const msg = (messageId, role, source, content = [text(messageId)]) => ({ id: messageId, role, source, content })

function fixture() {
  const rows = []
  // 第 1 轮：系统头 + 提问（step 1），工具调用（step 2）
  rows.push(event('turn/start', { turn: 1 }))
  rows.push(event('step/start', { turn: 1, step: 1 }))
  rows.push(event('system/message', { turn: 1, step: 1, message: msg('sys', 'system', { kind: 'system-prompt' }) }, 'append'))
  rows.push(event('user/message', msg('prompt-1', 'user', { kind: 'user' }), 'append'))
  rows.push(event('step/end', { turn: 1, step: 1 }))
  rows.push(event('step/start', { turn: 1, step: 2 }))
  rows.push(event('assistant/message', {
    turn: 1, step: 2, stream: [],
    message: { ...msg('answer-1', 'assistant', { kind: 'model', provider: 'p', model: 'm' }, [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{}' }]) },
  }, 'append'))
  rows.push(event('tool/call', { turn: 1, step: 2, callId: 'call_1', name: 'read', arguments: '{}' }))
  rows.push(event('tool/result', { turn: 1, step: 2, message: { ...msg('result-1', 'tool', { kind: 'tool', callId: 'call_1' }, [text('RESULT-BODY')]), toolCallId: 'call_1' } }, 'append'))
  rows.push(event('step/end', { turn: 1, step: 2 }))
  rows.push(event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  // 第 2 轮：普通一问一答
  rows.push(event('turn/start', { turn: 2 }))
  rows.push(event('step/start', { turn: 2, step: 1 }))
  rows.push(event('user/message', msg('prompt-2', 'user', { kind: 'user' }), 'append'))
  rows.push(event('assistant/message', { turn: 2, step: 1, stream: [], message: msg('answer-2', 'assistant', { kind: 'model', provider: 'p', model: 'm' }) }, 'append'))
  rows.push(event('step/end', { turn: 2, step: 1 }))
  rows.push(event('turn/end', { turn: 2, reason: { kind: 'completed' } }))
  // 压缩：prune 记账「第 1 轮的那个工具结果被遮住了」
  rows.push(event('compaction/start', { compactionId: 'c1', turn: null }))
  const toolResultSeq = rows.findIndex((e) => e.type === 'tool/result')
  rows.push(event('compaction/prune', { compactionId: 'c1', shadowedRange: { start: toolResultSeq, end: toolResultSeq }, shadowedSeqs: [toolResultSeq], shadowedTokenCount: 7 }))
  rows.push(event('compaction/end', { compactionId: 'c1', turn: null, error: 'fixture-keeps-summary-out' }))
  return rows.map((e, seq) => ({ ...e, seq, time: header.createdAt + seq }))
}

function buffer(rows) {
  return encodeSessionBuffer(zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)), rows)
}

async function hostLoads(rows) {
  if (!process.env.DSH_INSTALL_DIR) return 'skipped'
  let resolved
  try {
    const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
    resolved = {
      session: pathToFileURL(resolve('@deepseek-ai/dsh-session')).href,
      format: pathToFileURL(resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href,
    }
  } catch {
    // 纯 node 读不了 app.asar 里的包（见 §四-bis）：宿主侧校验交给 electron 侧脚本。
    return 'skipped'
  }
  const [session, format] = await Promise.all([import(resolved.session), import(resolved.format)])
  const { type: _t, ...h } = header
  format.restoreReleasedV4Artifact({ header: h, events: rows, inheritedEventCount: 0 }, session.KNOWN_SESSION_EVENT_TYPES)
  session.Session.fromRestore(h.id, rows, h, 0, 'detached', [])
  return 'pass'
}

// 轮括号 [turn/start .. turn/end] 的 seq 列表
function bracket(rows, turnNumber) {
  const start = rows.find((e) => e.type === 'turn/start' && e.data?.turn === turnNumber)?.seq
  const end = rows.find((e) => e.type === 'turn/end' && e.data?.turn === turnNumber)?.seq
  assert.ok(start !== undefined && end !== undefined)
  const out = []
  for (let s = start; s <= end; s += 1) out.push(s)
  return out
}

const pruneOf = (rows) => rows.filter((e) => e.type === 'compaction/prune')

test('删掉被 prune 记账的那一行时，prune 整条丢弃，宿主仍可装载', async () => {
  const rows = fixture()
  const target = rows.find((e) => e.type === 'tool/result')
  // 删整个 step 2（调用 + 结果 + 收尾），系统头与提问保留
  const step2 = rows.filter((e) => e.data?.turn === 1 && e.data?.step === 2).map((e) => e.seq)
  assert.ok(step2.includes(target.seq))
  const result = exciseSessionBuffer(buffer(rows), [], { exactSeqs: step2, renumberRemovedTurns: true })
  const out = decodeSessionBuffer(result.buf).rows
  assert.deepEqual(exciseGate(out), [])
  assert.equal(pruneOf(out).length, 0, '记账对象没了，prune 必须整条消失')
  assert.ok(!JSON.stringify(out).includes('RESULT-BODY'), '被删的结果正文不得残留')
  await hostLoads(out) // 能取到宿主模块就必须过；取不到（纯 node + asar）自动 skipped
})

test('记账的那一行还在时，prune 原样保留并仍精确指向它', async () => {
  const rows = fixture()
  const target = rows.find((e) => e.type === 'tool/result')
  const turn2 = bracket(rows, 2)
  const result = exciseSessionBuffer(buffer(rows), [], { exactSeqs: turn2, renumberRemovedTurns: true })
  const out = decodeSessionBuffer(result.buf).rows
  assert.deepEqual(exciseGate(out), [])
  const prunes = pruneOf(out)
  assert.equal(prunes.length, 1)
  const mapped = out.find((e) => e.type === 'tool/result').seq
  assert.deepEqual(prunes[0].data.shadowedSeqs, [mapped])
  assert.deepEqual(prunes[0].data.shadowedRange, { start: mapped, end: mapped })
  assert.ok(mapped <= target.seq, '删的是后面的轮，目标行只会往前移或原地')
  await hostLoads(out) // 能取到宿主模块就必须过；取不到（纯 node + asar）自动 skipped
})

test('载体型 tool/result 不需要消费一次调用（宿主口径），门禁不再误报 result-noadv', () => {
  const rows = [
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    event('system/message', { turn: 1, step: 1, message: msg('sys', 'system', { kind: 'system-prompt' }) }, 'append'),
    event('user/message', msg('prompt-1', 'user', { kind: 'user' }), 'append'),
    event('step/end', { turn: 1, step: 1 }),
    event('step/start', { turn: 1, step: 2 }),
    event('tool/result', {
      turn: 1, step: 2,
      message: { ...msg('result-1', 'tool', { kind: 'tool', callId: 'call_9' }, [text('重取')]), toolCallId: 'call_9' },
    }, { op: 'replace', startSeq: 3, endSeq: 3 }),
    event('step/end', { turn: 1, step: 2 }),
    event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ].map((e, seq) => (e.type === 'tool/result' ? { ...e, sourceEventSeqs: [3] } : e)).map((e, seq) => ({ ...e, seq, time: header.createdAt + seq }))
  assert.deepEqual(exciseGate(rows), [])
})
