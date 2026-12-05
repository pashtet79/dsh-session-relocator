/**
 * Offline test for the pure log-relocation helpers: builds a synthetic
 * session log (header frame plus event frames, checksummed like the backend),
 * then verifies the header rewrite, the frame preservation and the path
 * derivation. Run with `node test/move-logic.mjs`.
 */
import assert from 'node:assert/strict'
import { constants, zstdCompressSync } from 'node:zlib'

import {
  encodeSegment,
  logPathFor,
  projectKey,
  readLogHeader,
  rewriteHeaderCwd,
  scanZstdFrames,
  splitLogPath,
} from '../move.js'

const frame = (text) => zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })

const header = { type: 'header', version: 4, id: 'session-test', createdAt: 1, cwd: 'D:\\WorkspaceAI\\_Default' }
const log = Buffer.concat([
  frame(JSON.stringify(header)),
  frame('{"type":"event","seq":1}'),
  frame('{"type":"event","seq":2}'),
])

// Structural scan: three complete frames, nothing torn.
const scan = scanZstdFrames(log)
assert.equal(scan.frames.length, 3)
assert.equal(scan.tornStart, undefined)

// Header read keeps every frame.
const read = readLogHeader(log)
assert.equal(read.header.id, 'session-test')
assert.equal(read.frames.length, 3)

// Rewrite moves cwd and leaves the event frames byte-identical.
const target = 'D:\\WorkspaceAI\\DEV'
const moved = rewriteHeaderCwd(log, target)
assert.equal(moved.header.cwd, target)
const movedScan = scanZstdFrames(moved.bytes)
assert.equal(movedScan.frames.length, 3)
const originalTail = log.subarray(scan.frames[0].end)
const movedTail = moved.bytes.subarray(movedScan.frames[0].end)
assert.deepEqual(movedTail, originalTail, 'event frames must stay byte-identical')

// Re-reading the rewritten log returns the new cwd and the same id.
assert.equal(readLogHeader(moved.bytes).header.cwd, target)
assert.equal(readLogHeader(moved.bytes).header.id, 'session-test')

// Rewriting to the same cwd is a no-op.
assert.deepEqual(rewriteHeaderCwd(moved.bytes, target).bytes, moved.bytes)

// A torn tail rejects instead of guessing.
const torn = Buffer.concat([log, frame('{"type":"event","seq":3}').subarray(0, 4)])
assert.equal(scanZstdFrames(torn).tornStart, log.length)
assert.throws(() => rewriteHeaderCwd(torn, 'D:\\WorkspaceAI\\CAD'), /complete frame|incomplete frame/)

// Path derivation mirrors the backend layout.
assert.equal(projectKey('D:\\WorkspaceAI\\DEV'), '--D-WorkspaceAI-DEV--')
assert.equal(projectKey('D:\\WorkspaceAI\\_Default'), '--D-WorkspaceAI-_Default--')
assert.equal(encodeSegment('session-test'), 'session-test')
assert.equal(encodeSegment('.'), '~002E')
assert.equal(splitLogPath('C:\\root\\--D-WorkspaceAI-DEV--\\session-test\\session.v4.jsonl.zstd').root, 'C:\\root')
const rebuilt = logPathFor('C:\\root', target, 'session-test', 'session.v4.jsonl.zstd')
assert.equal(rebuilt, 'C:\\root\\--D-WorkspaceAI-DEV--\\session-test\\session.v4.jsonl.zstd')

console.log('MOVE LOGIC: ALL CHECKS PASSED')