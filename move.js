/**
 * Pure helpers for relocating one Session log between workspace directories.
 *
 * The session log is a concatenation of independently decodable Zstandard
 * frames whose first frame holds the immutable header line (JSON). Moving a
 * session to another workspace rewrites exactly that first frame — the stored
 * header `cwd` — and leaves every event frame byte-identical, so a move never
 * re-encodes or re-orders user history.
 *
 * Path derivation mirrors the `session-persistence-jsonl` backend
 * (`projectKey` / `encodeSegment`) so the relocated artifact lands exactly
 * where the backend looks for it after the registry's membership changed.
 * @module @local/session-relocator/move
 */

import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

/** Zstandard frame magic number, little-endian on disk. */
const ZSTD_MAGIC = 0xFD2FB528

/** Compression options the JSONL backend uses for every frame it writes. */
const ZSTD_FRAME_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/**
 * One structurally complete frame range within a concatenated stream.
 * @typedef {{ start: number, end: number }} FrameRange
 */

/**
 * Locate complete Zstandard frames without decompressing their blocks.
 *
 * This is a faithful re-implementation of the persistence backend's scanner:
 * an invalid magic or a reserved header/block bit rejects, and EOF inside the
 * final frame reports that frame's start instead of guessing its contents.
 * @param {Buffer} buffer - complete bytes currently present in the log.
 * @param {number} [maxFrames] - optional complete-frame limit.
 * @returns {{ frames: FrameRange[], tornStart?: number }}
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  /** @type {FrameRange[]} */
  const frames = []
  let offset = 0
  let tornStart

  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4

    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }

    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }

  return { frames }
}

/**
 * Escape one path segment so it survives as a single filesystem name.
 * Mirrors the backend's `encodeSegment` (session ids use this).
 * @param {string} raw - unencoded segment.
 * @returns {string}
 */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index++) {
    const code = raw.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      out += ch
    } else {
      out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
    }
  }
  return out
}

/**
 * Readable directory key for a project path.
 * Mirrors the backend's `projectKey`: separator runs collapse to one dash,
 * unsafe code units escape as `~XXXX`, and the result is bounded.
 * @param {string} cwd - the session's project directory.
 * @returns {string}
 */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index++) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/u, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/**
 * The header line stored in the first frame of a session log.
 * @typedef {{ id: string, version: number, createdAt: number, cwd?: string, [key: string]: unknown }} SessionHeaderLine
 */

/**
 * Decode the header line of a log without touching the event frames.
 * @param {Buffer} bytes - complete log bytes.
 * @returns {{ header: SessionHeaderLine, frames: FrameRange[] }}
 * @throws when the log has no complete frame, or its first frame is not a JSON object.
 */
export function readLogHeader(bytes) {
  const { frames } = scanZstdFrames(bytes, 1)
  const first = frames[0]
  if (first === undefined) throw new Error('session log carries no complete header frame')
  const text = zstdDecompressSync(bytes.subarray(first.start, first.end)).toString('utf8')
  const line = text.split('\n')[0]
  const header = JSON.parse(line)
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error('session log header frame is not a JSON object')
  }
  return { header, frames: scanZstdFrames(bytes).frames }
}

/**
 * Rewrite the header frame with a patched `cwd`, preserving every event frame.
 *
 * The first frame is decoded, patched, re-encoded with the backend's checksum
 * options, and prepended to the untouched tail of the original bytes. Event
 * frames therefore keep their original bytes, offsets, and order.
 * @param {Buffer} bytes - complete log bytes.
 * @param {string} cwd - the new stored `cwd` value.
 * @returns {{ header: SessionHeaderLine, bytes: Buffer }}
 * @throws when the log is structurally torn or its header cannot be patched.
 */
export function rewriteHeaderCwd(bytes, cwd) {
  const scan = scanZstdFrames(bytes)
  if (scan.tornStart !== undefined) {
    throw new Error(`session log ends inside an incomplete frame at byte ${scan.tornStart}`)
  }
  const first = scan.frames[0]
  if (first === undefined) throw new Error('session log carries no complete header frame')

  const text = zstdDecompressSync(bytes.subarray(first.start, first.end)).toString('utf8')
  const newline = text.indexOf('\n')
  const headerLine = newline === -1 ? text : text.slice(0, newline)
  const rest = newline === -1 ? '' : text.slice(newline)
  const header = JSON.parse(headerLine)
  if (header === null || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error('session log header frame is not a JSON object')
  }
  if (header.cwd === cwd) return { header, bytes }

  const patched = { ...header, cwd }
  const frameHeader = zstdCompressSync(JSON.stringify(patched) + rest, ZSTD_FRAME_OPTIONS)
  const tail = bytes.subarray(first.end)
  return { header: patched, bytes: Buffer.concat([frameHeader, tail]) }
}

/**
 * Split an absolute session log path into its backend-derived parts.
 *
 * The backend layout is `<root>/<projectKey(cwd)>/<encodeSegment(id)>/<file>`,
 * so three directory hops recover the configured root.
 * @param {string} logPath - absolute path of `session.v4.jsonl.zstd`.
 * @returns {{ root: string, file: string }}
 */
export function splitLogPath(logPath) {
  const segments = logPath.split(/[\\/]/u).filter(part => part.length > 0)
  if (segments.length < 4) {
    throw new Error(`session log path is too short to derive its root: ${logPath}`)
  }
  const file = segments[segments.length - 1]
  const root = segments.slice(0, -3).join('\\')
  return { root, file }
}

/**
 * Compute where a session log lives for a given `cwd`.
 * @param {string} root - the persistence backend's session root.
 * @param {string} cwd - the session's project directory.
 * @param {string} id - the session id.
 * @param {string} file - the log file name to keep.
 * @returns {string}
 */
export function logPathFor(root, cwd, id, file) {
  return [root, projectKey(cwd), encodeSegment(id), file].join('\\')
}