// Opt-in local diagnostic. Never persists the in-memory candidate.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { decodeSessionBuffer, exciseSessionBuffer } from '../../dsh-session-kit/lib/excise.js'
import { foldSurface } from '../src/logic.js'
import { planDurableSelection } from '../src/durable-selection.js'
const [file, rawSeq] = process.argv.slice(2)
if (!file || !rawSeq) throw new Error('Usage: sample-readonly-probe.mjs session.v4.jsonl.zstd seq')
const resolve = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')).resolve
const [{ Session, KNOWN_SESSION_EVENT_TYPES, snapshotSessionEvent }, { restoreReleasedV4Artifact }] = await Promise.all([
  import(pathToFileURL(resolve('@deepseek-ai/dsh-session')).href),
  import(pathToFileURL(resolve('@deepseek-ai/dsh-session-format-v3-to-v4')).href),
])
const bytes = readFileSync(file)
const { rows, header } = decodeSessionBuffer(bytes)
const inheritedEventCount = header.isSeeded ? (rows.find(e => e.type === 'session/end-seed')?.seq ?? -1) + 1 : 0
const nodes = foldSurface(rows).nodes
const seq = Number(rawSeq)
const messageId = rows[seq].data.id
const outcome = planDurableSelection(rows, nodes, { mode: 'message', seq, messageId })
const restored = Session.fromRestore(header.id, rows, header, inheritedEventCount, 'detached', [])
const hash = (events, nodes) => createHash('sha256').update(JSON.stringify([events, nodes])).digest('hex')
const liveEvents = restored.snapshotEvents()
console.log(JSON.stringify({ seq, rowCount: rows.length, inheritedEventCount, remove: outcome.removeSeqs, blockers: outcome.blockers, cloneRevisionMatchesLive: hash(liveEvents.map(snapshotSessionEvent), restored.surface.nodes) === hash(liveEvents, restored.surface.nodes) }))
if (!outcome.ok) process.exitCode = 1
else {
  const candidate = exciseSessionBuffer(bytes, [], { exactSeqs: outcome.removeSeqs })
  if (!candidate.buf) throw new Error('SK exact excision did not return a candidate')
  const after = decodeSessionBuffer(candidate.buf)
  const { type: headerRecordKind, ...sessionHeader } = after.header
  restoreReleasedV4Artifact({ header: sessionHeader, events: after.rows, inheritedEventCount }, KNOWN_SESSION_EVENT_TYPES)
  const view = Session.fromRestore(sessionHeader.id, after.rows, sessionHeader, inheritedEventCount, 'detached', [])
  const idRetained = JSON.stringify(after.rows).includes(messageId)
  const targetStillVisible = view.surface.nodes.some(seq => after.rows[seq]?.data?.id === messageId)
  const originalBytesUnchanged = bytes.equals(readFileSync(file))
  assert.equal(after.rows.length, rows.length - outcome.removeSeqs.length)
  assert.equal(idRetained, false)
  assert.equal(targetStillVisible, false)
  assert.ok(originalBytesUnchanged)
  console.log(JSON.stringify({ validated: true, rowsAfter: after.rows.length, idRetained, targetStillVisible, originalBytesUnchanged }))
}
