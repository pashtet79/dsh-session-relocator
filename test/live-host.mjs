/**
 * Live-session integration test: boots the real plugin in Cordis and moves a
 * session that is still open while its writer has queued work. The synthetic
 * Session, Agent and JSONL writer mirror the DSH 0.3 runtime shapes; no real
 * user profile or session is touched.
 * Run with `node test/live-host.mjs`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.js'
import { logPathFor, readLogHeader, scanZstdFrames } from '../move.js'

const frame = text => zstdCompressSync(Buffer.from(text), {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
})
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const withDeadline = async (promise, ms = 4000) => {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('live move timed out')), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-relocator-live-'))
const ctx = new Context()
let fiber

try {
  fiber = ctx.plugin(plugin)
  await fiber.await()
  assert.equal(fiber.state, 2, 'the plugin fiber must be ACTIVE')
  const service = ctx.get('sessionRelocator')
  assert.ok(service !== undefined)

  const sessionId = 'session-live-host-test'
  const home = path.join(tempRoot, 'home')
  const sessionsRoot = path.join(home, 'sessions')
  const sourcePath = path.join(tempRoot, 'source')
  const targetPath = path.join(tempRoot, 'target')
  fs.mkdirSync(sourcePath, { recursive: true })
  fs.mkdirSync(targetPath, { recursive: true })
  const sourceLog = logPathFor(sessionsRoot, sourcePath, sessionId, 'session.v4.jsonl.zstd')
  const targetLog = logPathFor(sessionsRoot, targetPath, sessionId, 'session.v4.jsonl.zstd')
  const header = { type: 'header', version: 4, id: sessionId, createdAt: 1, cwd: sourcePath }
  const original = Buffer.concat([
    frame(JSON.stringify(header)),
    frame('{"type":"event","seq":1}'),
    frame('{"type":"event","seq":2}'),
  ])
  const originalScan = scanZstdFrames(original)
  fs.mkdirSync(path.dirname(sourceLog), { recursive: true })
  fs.writeFileSync(sourceLog, original)

  // This writer models the actual serialization point: persistence routes
  // appends, drains and flushes through enqueueChain, and each operation reads
  // this.header when it runs (the JSONL storage resolves the path per write).
  const firstGate = deferred()
  const secondGate = deferred()
  let firstStarted
  const firstStartedPromise = new Promise(resolve => { firstStarted = resolve })
  let lateStarted
  const lateStartedPromise = new Promise(resolve => { lateStarted = resolve })
  let lateQueued = false
  let nextSeq = 3
  const writer = {
    id: sessionId,
    access: 'write',
    header,
    closeCompletion: undefined,
    records: [],
    drainCalls: 0,
    flushCalls: 0,
    chain: Promise.resolve(),
    enqueueChain(operation) {
      const next = this.chain.then(operation)
      this.chain = next.catch(() => {})
      return next
    },
    async drainLive() { this.drainCalls++ },
    flush() {
      this.flushCalls++
      return this.enqueueChain(async () => {})
    },
  }
  // Model the JSONL backend resolving the path from writer.header on every
  // batch and appending one event frame. The move itself uses the real zstd
  // frame scanner/rewriter against these files.
  async function persistRecord(record) {
    const seq = nextSeq++
    record.cwd = writer.header.cwd
    writer.records.push(record)
    const file = logPathFor(sessionsRoot, record.cwd, sessionId, 'session.v4.jsonl.zstd')
    await fs.promises.appendFile(file, frame(JSON.stringify({ type: 'event', seq, ...record })))
  }
  // A confirmed append still pending when the user clicks Move.
  const confirmedBeforeMove = writer.enqueueChain(async () => {
    await persistRecord({ phase: 'confirmed-before-move' })
    firstStarted()
    await firstGate.promise
  })

  const data = {
    header,
    handle: writer,
    readonlyView() { return view },
  }
  const view = { get header() { return data.header } }
  const session = {
    header,
    data,
    appended: [],
    readonlyView() { return view },
    append(type, payload) {
      const event = typeof type === 'string' ? { type, ...payload } : type
      this.appended.push(event)
      return writer.enqueueChain(async () => {
        await persistRecord({ phase: 'live-event', type: event.type })
      })
    },
  }
  const sessions = new Map([[sessionId, session]])
  sessions.flushCalls = 0
  sessions.flush = async target => {
    assert.equal(target, session)
    sessions.flushCalls++
    await writer.drainLive()
    await writer.flush()
    if (!lateQueued) {
      // An event that races with the move after the initial flush returns,
      // but before the plugin can enter its own writer-chain callback.
      lateQueued = true
      writer.enqueueChain(async () => {
        await persistRecord({ phase: 'confirmed-before-barrier' })
        lateStarted()
        await secondGate.promise
      })
    }
  }

  const notices = []
  const agent = {
    session,
    notices,
    ctx: { fiber: { assertActive() {} } },
    inject(notice) { notices.push(notice) },
  }
  const source = {
    id: 'ws-source',
    record: { id: 'ws-source', title: 'Source', path: sourcePath, sessionIds: [sessionId] },
    async detachSession(id) {
      source.record.sessionIds = source.record.sessionIds.filter(entry => entry !== id)
    },
    async attachSession(id) {
      if (!source.record.sessionIds.includes(id)) source.record.sessionIds.push(id)
    },
  }
  const target = {
    id: 'ws-target',
    record: { id: 'ws-target', title: 'Target', path: targetPath, sessionIds: [] },
    async attachSession(id) {
      if (!target.record.sessionIds.includes(id)) target.record.sessionIds.push(id)
    },
    async detachSession(id) {
      target.record.sessionIds = target.record.sessionIds.filter(entry => entry !== id)
    },
  }
  let operationTail = Promise.resolve()
  const registry = {
    entities: new Map([[source.id, source], [target.id, target]]),
    headers: new Map([[sessionId, header]]),
    sessionPaths: new Map([[sessionId, sourcePath]]),
    invalidSessionPaths: new Set(),
    missingSessionPaths: new Set(),
    get(id) { return this.entities.get(id) },
    async readSessionHeader(id) { return this.headers.get(id) },
    async detachSession(id) { await source.detachSession(id) },
    async attachSession(id) { await source.attachSession(id) },
    enqueueOperation(operation) {
      const result = operationTail.then(operation)
      operationTail = result.then(() => {}, () => {})
      return result
    },
  }
  const persistence = {
    root: sessionsRoot,
    tracker: { writers: new Map([[sessionId, writer]]) },
    async list() { return [{ header: { ...header }, location: { path: sourceLog } }] },
  }
  const workingDirectory = {
    calls: [],
    async set(targetAgent, directory) {
      assert.equal(targetAgent, agent)
      targetAgent.ctx.fiber.assertActive()
      this.calls.push(directory)
      session.append('workspace-root/change', { cwd: directory })
      targetAgent.inject({ type: 'working-directory-notice', cwd: directory })
      return directory
    },
  }
  const cache = {
    writes: [],
    async write(movedSession) {
      assert.equal(movedSession, session)
      assert.equal(writer.header.cwd, targetPath, 'cache must be refreshed after the writer is released')
      this.writes.push(movedSession)
      await sessions.flush(movedSession)
    },
  }
  ctx.provide('workspaceRegistry', registry)
  ctx.provide('sessions', sessions)
  ctx.provide('sessionPersistence', persistence)
  ctx.provide('sessionProjectionCache', cache)
  ctx.provide('agents', new Map([[sessionId, agent]]))
  ctx.provide('workingDirectory', workingDirectory)

  const movePromise = service.move({ sessionId, targetWorkspaceId: target.id })
  let settled = false
  movePromise.then(() => { settled = true }, () => { settled = true })

  await withDeadline(firstStartedPromise)
  assert.equal(settled, false, 'move must wait for the confirmed append')
  firstGate.resolve()
  await withDeadline(lateStartedPromise)
  assert.equal(settled, false, 'move must wait for an append routed after its flush')
  assert.equal(writer.header.cwd, sourcePath, 'writer must not switch while earlier work is pending')
  assert.equal(session.header.cwd, sourcePath)
  secondGate.resolve()

  const result = await withDeadline(movePromise)
  assert.deepEqual(result, {
    sessionId,
    workspace: { id: target.id, title: 'Target', path: targetPath },
  })
  await confirmedBeforeMove
  await writer.chain

  // Both pre-move writes were persisted with the old writer header, before
  // the barrier; nothing new can slip through with the old path afterwards.
  assert.deepEqual(writer.records.slice(0, 2), [
    { phase: 'confirmed-before-move', cwd: sourcePath },
    { phase: 'confirmed-before-barrier', cwd: sourcePath },
  ])
  const atCutBytes = fs.readFileSync(targetLog)
  assert.equal(readLogHeader(atCutBytes).frames.length, 6,
    'the moved log must contain the header, history, both pre-barrier writes and the workspace-root change')
  assert.equal(sessions.get(sessionId), session, 'the open Session object must stay the same')
  assert.equal(session.data.handle, writer, 'the writer and its queue must stay alive')
  assert.equal(persistence.tracker.writers.get(sessionId), writer)
  assert.equal(session.header.cwd, targetPath)
  assert.equal(session.header.id, sessionId)
  assert.equal(session.header.createdAt, 1)
  assert.equal(data.header.cwd, targetPath)
  assert.equal(writer.header.cwd, targetPath)
  assert.equal(view.header.cwd, targetPath, 'the cached read-only view must forward the new data header')
  assert.equal(registry.headers.get(sessionId), session.header)
  assert.equal(registry.sessionPaths.get(sessionId), targetPath)
  assert.ok(Object.isFrozen(session.header) && Object.isFrozen(writer.header))
  assert.deepEqual(source.record.sessionIds, [])
  assert.deepEqual(target.record.sessionIds, [sessionId])

  // The Agent's working directory is changed through the host service after
  // the cut, producing a durable event in the new log and a visible notice.
  assert.deepEqual(workingDirectory.calls, [targetPath])
  assert.deepEqual(notices, [{ type: 'working-directory-notice', cwd: targetPath }])
  assert.equal(session.appended.length, 1)
  assert.equal(session.appended[0].type, 'workspace-root/change')
  assert.equal(session.appended[0].cwd, targetPath)
  assert.equal(writer.records.at(-1).type, 'workspace-root/change')
  assert.equal(writer.records.at(-1).cwd, targetPath)

  // Messages sent after the move use the existing writer and its new cwd.
  session.append({ type: 'user-message', text: 'after move' })
  await writer.chain
  assert.equal(writer.records.at(-1).type, 'user-message')
  assert.equal(writer.records.at(-1).cwd, targetPath)
  assert.equal(writer.records.slice(2).every(record => record.cwd === targetPath), true)
  assert.equal(cache.writes.length, 1, 'the projection checkpoint is refreshed once')
  assert.equal(sessions.flushCalls, 2, 'once before the cut and once by the projection cache')
  assert.ok(writer.drainCalls >= 2)

  assert.equal(fs.existsSync(sourceLog), false, 'the old log must be removed')
  assert.equal(fs.existsSync(`${targetLog}.mover-staging`), false, 'no staging file may remain')
  assert.equal(fs.existsSync(targetLog), true, 'the moved log must exist')
  const movedBytes = fs.readFileSync(targetLog)
  const moved = readLogHeader(movedBytes)
  assert.equal(moved.header.id, sessionId)
  assert.equal(moved.header.cwd, targetPath)
  assert.equal(moved.frames.length, 7, 'the event sent after the move must be appended to the new log too')
  const movedScan = scanZstdFrames(movedBytes)
  const originalEvents = original.subarray(originalScan.frames[0].end)
  assert.deepEqual(movedBytes.subarray(movedScan.frames[0].end, movedScan.frames[0].end + originalEvents.length), originalEvents,
    'the entire pre-existing history block must stay byte-identical')

  console.log('LIVE HOST: ALL CHECKS PASSED')
} finally {
  await fiber?.dispose()
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
