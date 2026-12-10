import test from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import { decodeSessionBuffer, encodeSessionBuffer } from '../src/vendor/excise.js'

/* 2026-12-10：压缩后的载荷里可能**恰好**出现 zstd 帧魔数 28 B5 2F FD（3MB 会话约 0.07%
   概率），旧 decoder 按魔数硬切帧 → 一帧被劈成两段 → "unexpected end of file"，
   表现为「写盘成功了却读不回来」。3MB 抽 1 个 byte 是魔数首字节的概率约 1/256，
   实际全库穷举 2.8 万例里必然撞到（session-2a64d00c / 4c9ad3cf 的 turn#492 实锤）。
   这里用一份**确定**含魔数的载荷做回归，不依赖概率。 */

const id = 'session-frameedgefixture'
const header = { id, version: 4, createdAt: 1700000000000, cwd: 'C:/fixture', isSeeded: false, delegationDepth: 0 }
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function findPayloadCarryingMagic() {
  // 构造一条正文里含魔数四字节的事件；用 repeat 让压缩后仍原样保留（高熵、不可压缩）。
  const filler = Array.from({ length: 64 }, (_, i) => String.fromCharCode(0x21 + (i % 90))).join('')
  const blob = `${'\u0000'.repeat(0)}${filler}${MAGIC.toString('latin1')}${filler}`
  const rows = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      surfaceOp: 'append',
      data: { id: 'prompt-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: blob }] },
    },
  ].map((e, seq) => ({ ...e, seq, time: header.createdAt + seq }))
  return rows
}

test('载荷里恰好含 zstd 魔数时，encode→decode 仍能原样往返', () => {
  const rows = findPayloadCarryingMagic()
  const buf = encodeSessionBuffer(zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)), rows)
  const raw = buf.toString('latin1')
  const hits = raw.split(MAGIC.toString('latin1')).length - 1
  assert.ok(hits >= 2, `这份载荷必须真的把魔数带进压缩流（实测 ${hits} 次）`)
  const back = decodeSessionBuffer(buf)
  assert.equal(back.rows.length, rows.length)
  assert.deepEqual(back.rows.map((e) => e.type), rows.map((e) => e.type))
  assert.equal(back.rows[2].data.content[0].text, rows[2].data.content[0].text, '正文必须逐字节复原')
  assert.equal(back.header.id, id)
})

test('多帧正常文件仍逐帧解出（帧数与行数不变）', () => {
  const rows = [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ].map((e, seq) => ({ ...e, seq, time: header.createdAt + seq }))
  const headerFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))
  const buf = Buffer.concat([headerFrame, zstdCompressSync(Buffer.from(`${JSON.stringify(rows[0])}\n`)), zstdCompressSync(Buffer.from(`${JSON.stringify(rows[1])}\n`))])
  const back = decodeSessionBuffer(buf)
  assert.deepEqual(back.rows.map((e) => e.type), ['turn/start', 'turn/end'])
})
