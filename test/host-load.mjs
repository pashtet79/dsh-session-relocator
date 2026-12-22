/**
 * Host integration test without DSH or real user data: boots the real plugin
 * in a real Cordis context, verifies that the remote service registers, then
 * performs one move through its public `move` method using small fake
 * workspace-registry and persistence services backed by a synthetic log.
 * Run with `node test/host-load.mjs`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'

import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.js'
import { logPathFor, readLogHeader, scanZstdFrames } from '../move.js'

const REMOTE_METHODS = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const frame = text => zstdCompressSync(Buffer.from(text), {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
})

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-relocator-host-'))
const ctx = new Context()
let fiber

try {
  // A failed plugin constructor must fail this test instead of silently
  // producing an inactive fiber. The 2026-12 Cordis compatibility break
  // (`cannot get property "root" without inject`) surfaced at this point.
  fiber = ctx.plugin(plugin)
  await fiber.await()
  assert.equal(fiber.state, 2, 'the host plugin fiber must be ACTIVE')

  const service = ctx.get('sessionRelocator')
  assert.ok(service !== undefined, 'the sessionRelocator service must be registered')
  const marker = service[REMOTE_METHODS] ?? Object.getPrototypeOf(service)[REMOTE_METHODS]
  assert.deepEqual(marker.methods.map(entry => entry.method), ['move', 'inspect'])
  assert.ok(marker.methods.every(entry => entry.invocation.kind === 'direct'))

  const sessionId = 'session-host-test'
  const home = path.join(tempRoot, 'home')
  const sessionsRoot = path.join(home, 'sessions')
  const sourcePath = path.join(tempRoot, 'source')
  const targetPath = path.join(tempRoot, 'target')
  const fileName = 'session.v4.jsonl.zstd'
  const sourceLog = logPathFor(sessionsRoot, sourcePath, sessionId, fileName)
  const targetLog = logPathFor(sessionsRoot, targetPath, sessionId, fileName)

  const header = { type: 'header', version: 4, id: sessionId, createdAt: 1, cwd: sourcePath }
  const original = Buffer.concat([
    frame(JSON.stringify(header)),
    frame('{"type":"event","seq":1}'),
    frame('{"type":"event","seq":2}'),
  ])
  const originalScan = scanZstdFrames(original)
  fs.mkdirSync(path.dirname(sourceLog), { recursive: true })
  fs.writeFileSync(sourceLog, original)

  // No optional services are present yet: inspection must still answer.
  assert.deepEqual(await service.inspect({ sessionId }), { sessionId, live: false, workspaceId: null })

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
  const entities = new Map([[source.id, source], [target.id, target]])
  const headers = new Map([[sessionId, header]])
  const registry = {
    entities,
    headers,
    sessionPaths: new Map([[sessionId, sourcePath]]),
    invalidSessionPaths: new Set(),
    missingSessionPaths: new Set(),
    get(id) { return entities.get(id) },
    async readSessionHeader(id) { return headers.get(id) },
    async detachSession(id) {
      for (const entity of entities.values()) await entity.detachSession(id)
    },
    async attachSession(id) {
      // Used by the plugin's rollback path.
      await source.attachSession(id)
    },
  }
  const sessions = new Map()
  const persistence = {
    root: sessionsRoot,
    async list() {
      return [{ header: { ...header }, location: { path: sourceLog } }]
    },
  }
  ctx.provide('workspaceRegistry', registry)
  ctx.provide('sessions', sessions)
  ctx.provide('sessionPersistence', persistence)

  assert.deepEqual(await service.inspect({ sessionId }), {
    sessionId, live: false, workspaceId: 'ws-source',
  })
  sessions.set(sessionId, {})
  assert.deepEqual(await service.inspect({ sessionId }), {
    sessionId, live: true, workspaceId: 'ws-source',
  })
  sessions.delete(sessionId)

  // Public remote method: validates the request, relocates the log and updates
  // workspace membership. There is no live session, so the move is immediate.
  const result = await service.move({ sessionId, targetWorkspaceId: target.id })
  assert.deepEqual(result, {
    sessionId,
    workspace: { id: target.id, title: 'Target', path: targetPath },
  })
  assert.equal(fs.existsSync(sourceLog), false, 'the old log must be removed')
  assert.equal(fs.existsSync(`${targetLog}.mover-staging`), false, 'no staging file may remain')
  assert.equal(fs.existsSync(targetLog), true, 'the relocated log must exist')

  const movedBytes = fs.readFileSync(targetLog)
  const moved = readLogHeader(movedBytes)
  assert.equal(moved.header.id, sessionId)
  assert.equal(moved.header.cwd, targetPath)
  assert.equal(moved.frames.length, 3)
  const movedScan = scanZstdFrames(movedBytes)
  assert.deepEqual(movedBytes.subarray(movedScan.frames[0].end), original.subarray(originalScan.frames[0].end),
    'event frames must stay byte-identical')

  assert.deepEqual(source.record.sessionIds, [])
  assert.deepEqual(target.record.sessionIds, [sessionId])
  assert.equal(headers.get(sessionId).cwd, targetPath)
  assert.equal(registry.sessionPaths.get(sessionId), targetPath)
  assert.equal(registry.invalidSessionPaths.size, 0)
  assert.equal(registry.missingSessionPaths.size, 0)

  console.log('HOST LOAD: ALL CHECKS PASSED')
} finally {
  await fiber?.dispose()
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
