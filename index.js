/**
 * Host half of the session-relocator bundle: relocates one Session log from
 * its current workspace directory into another registered workspace.
 *
 * The operation is exposed as a Typert Remote method (`sessionRelocator/move`)
 * discovered by the Gateway's source-mode reflection, so the Web UI calls it
 * through the ordinary Remote carrier. The Session log stays the source of
 * truth: only the header frame's `cwd` changes, every event frame keeps its
 * exact bytes, and the workspace registry's membership plus its in-memory
 * header/path mirrors are updated in the same step.
 *
 * A Session that is still open is relocated in place: the operation retargets
 * the live Session, its data view and its JSONL writer under the writer's
 * serialization barrier. Events that arrive afterwards go to the new log.
 * @module @local/session-relocator
 */

import fs from 'node:fs'
import path from 'node:path'

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import { logPathFor, readLogHeader, rewriteHeaderCwd, splitLogPath } from './move.js'

export const name = 'session-relocator'

/** Failure carrying a stable code for diagnostics. */
class SessionRelocatorError extends Error {
  /**
   * @param {string} reason - short machine-readable cause.
   * @param {string} message - human-readable explanation.
   */
  constructor(reason, message) {
    super(message)
    this.name = 'SessionRelocatorError'
    this.code = `session-relocator/${reason}`
  }
}

/**
 * Host service owning the move. Registered under the `sessionRelocator` service
 * key with the same wire namespace.
 */
class SessionRelocatorService extends TypertRemoteService {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
   */
  constructor(ctx) {
    super(ctx, 'sessionRelocator', { namespace: 'sessionRelocator' })
  }

  /**
   * Move one stored Session into another workspace.
   *
   * The single positional parameter keeps the source-mode signature simple
   * (the Gateway reads parameter names from the method text): `request`.
   * @param {{ sessionId?: unknown, targetWorkspaceId?: unknown }} request - move request.
   * @returns {Promise<{ sessionId: string, workspace: { id: string, title: string, path: string }, warning?: string }>}
   * @throws {SessionRelocatorError} when the session or workspace is unknown or
   *   the transfer cannot be completed.
   */
  async move(request) {
    const input = request !== null && typeof request === 'object' ? request : {}
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const targetWorkspaceId = typeof input.targetWorkspaceId === 'string' ? input.targetWorkspaceId : ''
    return this.performMove(sessionId, targetWorkspaceId)
  }

  /**
   * Report whether a Session is still open in this process and where it lives.
   *
   * The menu asks before offering destinations so an open Session explains
   * itself instead of failing after the choice.
   * @param {{ sessionId?: unknown }} request - session identity.
   * @returns {Promise<{ sessionId: string, live: boolean, workspaceId: string | null }>}
   */
  async inspect(request) {
    const input = request !== null && typeof request === 'object' ? request : {}
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const registry = this.ctx.get('workspaceRegistry')
    const sessions = this.ctx.get('sessions')
    const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    let workspaceId = null
    if (registry?.entities instanceof Map) {
      for (const entity of registry.entities.values()) {
        if (Array.isArray(entity.record?.sessionIds) && entity.record.sessionIds.includes(sessionId)) {
          workspaceId = entity.id
          break
        }
      }
    }
    return { sessionId, live: live !== undefined, workspaceId }
  }

  /**
   * Perform the move after the request was logged.
   *
   * Public (not `#private`): the Gateway applies the exported method through a
   * service proxy, and a private member would reject that receiver.
   * @param {string} sessionId - session to move.
   * @param {string} targetWorkspaceId - destination workspace.
   * @returns {Promise<object>} move result.
   */
  async performMove(sessionId, targetWorkspaceId) {
    if (sessionId === '' || targetWorkspaceId === '') {
      throw new SessionRelocatorError('arguments-invalid', 'move needs a sessionId and a targetWorkspaceId')
    }

    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.get !== 'function' || !(registry.entities instanceof Map)) {
      throw new SessionRelocatorError('registry-unavailable', 'the workspace registry is not active')
    }

    // 1. Locate the session's current workspace through the membership mirror.
    let source
    for (const entity of registry.entities.values()) {
      const record = entity.record
      if (record !== undefined && Array.isArray(record.sessionIds) && record.sessionIds.includes(sessionId)) {
        source = entity
        break
      }
    }
    if (source === undefined) {
      throw new SessionRelocatorError('session-not-found', `session '${sessionId}' is not attached to any workspace`)
    }

    // 2. The destination must be a different registered workspace.
    const target = registry.get(targetWorkspaceId)
    if (target === undefined) {
      throw new SessionRelocatorError('workspace-not-found', `workspace '${targetWorkspaceId}' does not exist`)
    }
    const sourcePath = source.record.path
    const targetPath = target.record.path
    if (target.id === source.id || targetPath === sourcePath) {
      throw new SessionRelocatorError('same-workspace', `session '${sessionId}' already belongs to this workspace`)
    }

    // 3. An open Session keeps the same object, history and event writer. Only
    // its cwd-bearing headers and on-disk location move to the new workspace.
    const sessions = this.ctx.get('sessions')
    const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (live !== undefined) {
      return this.performLiveMove(live, sessionId, targetPath, source, target)
    }

    // 4. Resolve the artifact: header frame, current file, future file.
    const header = await registry.readSessionHeader(sessionId)
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') {
      throw new SessionRelocatorError('persistence-unavailable', 'the session persistence backend is not active')
    }
    // `registry.sessionPaths` maps a session to its canonical cwd, not to its
    // artifact: the backend's snapshot `location` is the log path.
    const stored = (await persistence.list()).find(snapshot => snapshot?.header?.id === sessionId)
    const storedPath = stored?.location?.path
    if (typeof storedPath !== 'string' || storedPath === '') {
      throw new SessionRelocatorError('log-path-unknown', `the persistence backend exposes no log artifact for session '${sessionId}'`)
    }
    if (header.cwd !== sourcePath) {
      throw new SessionRelocatorError(
        'header-mismatch',
        `session '${sessionId}' stores cwd '${String(header.cwd)}' but its workspace is '${sourcePath}'`,
      )
    }
    const { root, file } = splitLogPath(storedPath)
    const nextPath = logPathFor(root, targetPath, sessionId, file)

    const originalBytes = await fs.promises.readFile(storedPath)
    const rewritten = rewriteHeaderCwd(originalBytes, targetPath)

    // 5. Stage the relocated artifact next to its final name and verify it.
    await fs.promises.mkdir(path.dirname(nextPath), { recursive: true })
    const stagedPath = `${nextPath}.mover-staging`
    await fs.promises.writeFile(stagedPath, rewritten.bytes)
    try {
      const verified = readLogHeader(await fs.promises.readFile(stagedPath))
      if (verified.header.id !== sessionId || verified.header.cwd !== targetPath) {
        throw new SessionRelocatorError('verification-failed', `relocated log of session '${sessionId}' does not verify`)
      }
      await fs.promises.rename(stagedPath, nextPath)
    } catch (error) {
      await fs.promises.rm(stagedPath, { force: true })
      if (error instanceof SessionRelocatorError) throw error
      throw new SessionRelocatorError('write-failed', `cannot write the relocated log: ${describe(error)}`)
    }

    // 6. Switch the registry mirrors, then transfer membership.
    const previousHeader = registry.headers.get(sessionId)
    const previousPath = registry.sessionPaths.get(sessionId)
    registry.headers.set(sessionId, rewritten.header)
    registry.sessionPaths.set(sessionId, targetPath)
    registry.invalidSessionPaths?.delete?.(sessionId)
    registry.missingSessionPaths?.delete?.(sessionId)

    try {
      await source.detachSession(sessionId)
      await target.attachSession(sessionId)
    } catch (error) {
      // The artifact at the old path is still intact: put the mirrors back and
      // re-attach the source so a failed transfer leaves no half state.
      if (previousHeader !== undefined) registry.headers.set(sessionId, previousHeader)
      else registry.headers.delete(sessionId)
      if (previousPath !== undefined) registry.sessionPaths.set(sessionId, previousPath)
      else registry.sessionPaths.delete(sessionId)
      await fs.promises.rm(nextPath, { force: true }).catch(() => {})
      await source.attachSession(sessionId).catch(() => {})
      if (error instanceof SessionRelocatorError) throw error
      throw new SessionRelocatorError('transfer-failed', `workspace membership transfer failed: ${describe(error)}`)
    }

    // 7. The old artifact is superseded; remove it and prune its empty directory.
    let warning
    try {
      await fs.promises.rm(storedPath, { force: true })
      await pruneEmptyDirectory(path.dirname(storedPath))
    } catch (error) {
      warning = `the superseded log could not be removed: ${describe(error)}`
      this.ctx.logger?.warn?.(`session-relocator: ${warning}`)
    }

    const record = target.record
    return {
      sessionId,
      workspace: {
        id: target.id,
        title: typeof record.title === 'string' ? record.title : '',
        path: targetPath,
      },
      ...(warning === undefined ? {} : { warning }),
    }
  }

  /**
   * Relocate an open Session without closing it.
   *
   * The Session object, its read-only data view and the backend writer stay
   * the same objects. Their headers are retargeted while the writer's own
   * mutation chain is held, so every earlier write is already in the old log
   * and every later write resolves its path from the new header. Membership
   * and the working-directory projection are updated before returning.
   * @param {object} session - live Session stored under `sessionId`.
   * @param {string} sessionId - session to move.
   * @param {string} targetPath - canonical destination directory.
   * @param {object} source - current WorkspaceEntity.
   * @param {object} target - destination WorkspaceEntity.
   * @returns {Promise<object>} the public move result.
   */
  async performLiveMove(session, sessionId, targetPath, source, target) {
    const registry = this.ctx.get('workspaceRegistry')
    const sessions = this.ctx.get('sessions')
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') {
      throw new SessionRelocatorError('persistence-unavailable', 'the session persistence backend is not active')
    }
    const tracker = persistence.tracker
    const writer = tracker?.writers instanceof Map ? tracker.writers.get(sessionId) : undefined
    if (writer === undefined || writer === null) {
      throw new SessionRelocatorError('live-writer-unavailable', `no JSONL writer is available for open session '${sessionId}'`)
    }
    const data = session.data
    if (writer.id !== sessionId
      || writer.access !== 'write'
      || typeof writer.drainLive !== 'function'
      || typeof writer.flush !== 'function'
      || typeof writer.enqueueChain !== 'function'
      || data === undefined || data === null
      || data.handle !== writer
      || !hasWritableHeader(session)
      || !hasWritableHeader(data)
      || !hasWritableHeader(writer)
      || typeof data.readonlyView !== 'function'
      || data.readonlyView().header !== data.header
      || typeof session.readonlyView !== 'function'
      || session.readonlyView().header !== data.header
      || typeof sessions.flush !== 'function') {
      throw new SessionRelocatorError('live-unsupported', `the open session '${sessionId}' does not expose the supported DSH JSONL writer shape`)
    }
    if (session.header.id !== sessionId || session.header.cwd !== source.record.path
      || data.header.id !== sessionId || data.header.cwd !== source.record.path
      || writer.header.id !== sessionId || writer.header.cwd !== source.record.path
      || session.header.createdAt !== data.header.createdAt || session.header.createdAt !== writer.header.createdAt
      || session.header.version !== data.header.version || session.header.version !== writer.header.version) {
      throw new SessionRelocatorError('header-mismatch', `open session '${sessionId}' and its writer do not agree on the source workspace`)
    }

    // Drain routed events and materialize a newly created Session, so the old
    // artifact is complete before the serialized cut below reads it.
    try {
      await sessions.flush(session)
    } catch (error) {
      throw new SessionRelocatorError('flush-failed', `cannot flush open session '${sessionId}' before moving: ${describe(error)}`)
    }
    const stored = (await persistence.list()).find(snapshot => snapshot?.header?.id === sessionId)
    const storedPath = stored?.location?.path
    if (typeof storedPath !== 'string' || storedPath === '') {
      throw new SessionRelocatorError('log-path-unknown', `the persistence backend exposes no log artifact for session '${sessionId}'`)
    }
    const { root, file } = splitLogPath(storedPath)
    const nextPath = logPathFor(root, targetPath, sessionId, file)
    let warning

    try {
      await writer.enqueueChain(async () => {
        if (writer.closeCompletion !== undefined
          || tracker.writers.get(sessionId) !== writer
          || sessions.get(sessionId) !== session) {
          throw new SessionRelocatorError('session-changed', `open session '${sessionId}' changed while the move was waiting`)
        }

        let originalBytes
        try {
          originalBytes = await fs.promises.readFile(storedPath)
        } catch (error) {
          throw new SessionRelocatorError('read-failed', `cannot read the log of open session '${sessionId}': ${describe(error)}`)
        }
        const rewritten = rewriteHeaderCwd(originalBytes, targetPath)
        if (rewritten.header.id !== sessionId || rewritten.header.cwd !== targetPath) {
          throw new SessionRelocatorError('header-mismatch', `the stored log of session '${sessionId}' does not match its source workspace`)
        }
        await writeRelocatedLog(nextPath, rewritten.bytes, sessionId, targetPath)

        const previous = {
          sessionHeader: session.header,
          dataHeader: data.header,
          writerHeader: writer.header,
          registryHeader: registry.headers.get(sessionId),
          registryPath: registry.sessionPaths.get(sessionId),
          invalid: registry.invalidSessionPaths?.has?.(sessionId) ? registry.invalidSessionPaths.get(sessionId) : undefined,
          missing: registry.missingSessionPaths?.has?.(sessionId) === true,
        }
        const nextSessionHeader = Object.freeze({ ...session.header, cwd: targetPath })
        const nextDataHeader = data.header === session.header
          ? nextSessionHeader
          : Object.freeze({ ...data.header, cwd: targetPath })
        const nextWriterHeader = Object.freeze({ ...writer.header, cwd: targetPath })
        let bound = false
        const transfer = async () => {
          await source.detachSession(sessionId)
          await target.attachSession(sessionId)
        }
        try {
          registry.headers.set(sessionId, nextSessionHeader)
          registry.sessionPaths.set(sessionId, targetPath)
          registry.invalidSessionPaths?.delete?.(sessionId)
          registry.missingSessionPaths?.delete?.(sessionId)
          session.header = nextSessionHeader
          data.header = nextDataHeader
          writer.header = nextWriterHeader
          if (session.readonlyView().header !== data.header || data.readonlyView().header !== data.header) {
            throw new SessionRelocatorError('verification-failed', `the read-only view of session '${sessionId}' did not switch to the destination`)
          }
          bound = true
          if (typeof registry.enqueueOperation === 'function') await registry.enqueueOperation(transfer)
          else await transfer()
        } catch (error) {
          if (bound) {
            session.header = previous.sessionHeader
            data.header = previous.dataHeader
            writer.header = previous.writerHeader
          }
          restoreRegistryEntry(registry, sessionId, previous)
          await target.detachSession(sessionId).catch(() => {})
          await fs.promises.rm(nextPath, { force: true }).catch(() => {})
          await source.attachSession(sessionId).catch(() => {})
          if (error instanceof SessionRelocatorError) throw error
          throw new SessionRelocatorError('transfer-failed', `workspace membership transfer failed: ${describe(error)}`)
        }

        // Both copies exist until here, so a failed transfer can be rolled
        // back without losing an event. The new path is already authoritative.
        try {
          await fs.promises.rm(storedPath, { force: true })
          await pruneEmptyDirectory(path.dirname(storedPath))
        } catch (error) {
          warning = `the superseded log could not be removed: ${describe(error)}`
          this.ctx.logger?.warn?.(`session-relocator: ${warning}`)
        }
      })
    } catch (error) {
      if (error instanceof SessionRelocatorError) throw error
      throw new SessionRelocatorError('live-move-failed', `cannot relocate open session '${sessionId}': ${describe(error)}`)
    }

    // The session is now attached to the target. Its Agent may still resolve
    // relative paths from the old project until the working-directory
    // projection receives a durable change event. The host service also emits
    // the visible model notice; when no active Agent exists, record the event
    // directly so the projection refolds to the new root.
    let agent
    try { agent = this.ctx.get('agents')?.get?.(sessionId) } catch { agent = undefined }
    const working = await this.rehomeWorkingDirectory(session, agent, targetPath, sessionId)
    if (working.status === 'restart-required') {
      const note = `the session moved, but its working directory could not be updated: ${working.reason}`
      warning = warning === undefined ? note : `${warning}; ${note}`
      this.ctx.logger?.warn?.(`session-relocator: ${note}`)
    }
    try {
      const cache = this.ctx.get('sessionProjectionCache')
      if (cache !== undefined && typeof cache.write === 'function') await cache.write(session)
    } catch (error) {
      const note = `the relocated projection checkpoint could not be written: ${describe(error)}`
      warning = warning === undefined ? note : `${warning}; ${note}`
      this.ctx.logger?.warn?.(`session-relocator: ${note}`)
    }

    const record = target.record
    return {
      sessionId,
      workspace: {
        id: target.id,
        title: typeof record.title === 'string' ? record.title : '',
        path: targetPath,
      },
      ...(warning === undefined ? {} : { warning }),
    }
  }

  /**
   * Update the live Agent's working directory after its log moved.
   * @param {object} session - relocated live Session.
   * @param {object | undefined} agent - its live Agent, when registered.
   * @param {string} targetPath - destination directory.
   * @param {string} sessionId - session identity for diagnostics.
   * @returns {Promise<{ status: 'synced' | 'recorded' | 'restart-required', reason?: string }>}
   */
  async rehomeWorkingDirectory(session, agent, targetPath, sessionId) {
    const service = this.ctx.get('workingDirectory')
    if (service !== undefined && typeof service.set === 'function' && agent !== undefined && agent.session === session) {
      try {
        await service.set(agent, targetPath)
        return { status: 'synced' }
      } catch (error) {
        const message = String(error?.message ?? error).toLowerCase()
        const inactive = error?.code === 'INACTIVE_EFFECT' || message.includes('inactive') || message.includes('fiber')
        if (!inactive) return { status: 'restart-required', reason: describe(error) }
      }
    }
    if (typeof session.append !== 'function') {
      return { status: 'restart-required', reason: 'no live Session is available to record the working-directory change' }
    }
    try {
      session.append('workspace-root/change', { cwd: targetPath })
      return { status: 'recorded' }
    } catch (error) {
      this.ctx.logger?.warn?.(`session-relocator: moved '${sessionId}' but could not record the working-directory change: ${describe(error)}`)
      return { status: 'restart-required', reason: describe(error) }
    }
  }

  /**
   * Apply legacy moves recorded by versions that deferred open Sessions.
   *
   * Called by the startup sweep. The workspace registry bootstraps
   * asynchronously, so the sweep first waits until it holds entities — running
   * earlier would see no workspace and discard the journal. Entries that still
   * cannot move (a session opened again within the sweep window, or a missing
   * workspace the user may restore) are kept for the next start.
   * @returns {Promise<void>}
   */
  async applyPending() {
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.root !== 'string') return
    const entries = await readPending(persistence)
    if (entries.length === 0) return

    const ready = await pollUntil(() => {
      const registry = this.ctx.get('workspaceRegistry')
      return registry?.entities instanceof Map && registry.entities.size > 0
    }, 20000)
    if (!ready) {
      this.ctx.logger?.warn?.('session-relocator: workspace registry is not ready; deferred moves kept for the next start')
      return
    }

    const keep = []
    for (const entry of entries) {
      let failure
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.performMove(entry.sessionId, entry.targetWorkspaceId)
          failure = undefined
          break
        } catch (error) {
          failure = error
          const code = typeof error?.code === 'string' ? error.code : ''
          const transient = code === 'session-relocator/session-not-found'
            || code === 'session-relocator/registry-unavailable'
            || code === 'session-relocator/persistence-unavailable'
          if (attempt === 0 && transient) await sleep(1500)
          else break
        }
      }
      if (failure === undefined) {
        sweepLog(persistence, { event: 'applied', sessionId: entry.sessionId })
        continue
      }
      const code = typeof failure?.code === 'string' ? failure.code : ''
      if (code === 'session-relocator/session-live') {
        keep.push(entry)
        sweepLog(persistence, { event: 'kept-live', sessionId: entry.sessionId })
        continue
      }
      if (code === 'session-relocator/session-not-found'
        || code === 'session-relocator/workspace-not-found'
        || code === 'session-relocator/same-workspace') {
        sweepLog(persistence, { event: 'dropped', sessionId: entry.sessionId, code })
        continue
      }
      keep.push(entry)
      sweepLog(persistence, { event: 'kept', sessionId: entry.sessionId, code, message: describe(failure) })
      this.ctx.logger?.warn?.(`session-relocator: deferred move for ${entry.sessionId} kept: ${describe(failure)}`)
    }
    await writePending(persistence, keep)
  }
}

/**
 * Whether an object owns a plain writable `header` data property.
 * @param {object} holder - Session, data or writer.
 * @returns {boolean}
 */
function hasWritableHeader(holder) {
  const descriptor = Object.getOwnPropertyDescriptor(holder, 'header')
  return descriptor !== undefined && descriptor.writable === true && descriptor.get === undefined
}

/**
 * Restore one registry's in-memory mirrors after an aborted live transfer.
 * @param {object} registry - workspace registry.
 * @param {string} sessionId - restored session.
 * @param {object} previous - values captured before the transfer.
 */
function restoreRegistryEntry(registry, sessionId, previous) {
  if (previous.registryHeader !== undefined) registry.headers.set(sessionId, previous.registryHeader)
  else registry.headers.delete(sessionId)
  if (previous.registryPath !== undefined) registry.sessionPaths.set(sessionId, previous.registryPath)
  else registry.sessionPaths.delete(sessionId)
  if (previous.invalid !== undefined) registry.invalidSessionPaths?.set?.(sessionId, previous.invalid)
  else registry.invalidSessionPaths?.delete?.(sessionId)
  if (previous.missing) registry.missingSessionPaths?.add?.(sessionId)
  else registry.missingSessionPaths?.delete?.(sessionId)
}

/**
 * Write and verify one relocated log at its final path.
 * @param {string} nextPath - destination artifact path.
 * @param {Buffer} bytes - rewritten complete log.
 * @param {string} sessionId - expected header id.
 * @param {string} targetPath - expected header cwd.
 * @returns {Promise<void>}
 */
async function writeRelocatedLog(nextPath, bytes, sessionId, targetPath) {
  await fs.promises.mkdir(path.dirname(nextPath), { recursive: true })
  const stagedPath = `${nextPath}.mover-staging`
  await fs.promises.writeFile(stagedPath, bytes)
  try {
    const verified = readLogHeader(await fs.promises.readFile(stagedPath))
    if (verified.header.id !== sessionId || verified.header.cwd !== targetPath) {
      throw new SessionRelocatorError('verification-failed', `relocated log of session '${sessionId}' does not verify`)
    }
    await fs.promises.rename(stagedPath, nextPath)
  } catch (error) {
    await fs.promises.rm(stagedPath, { force: true })
    if (error instanceof SessionRelocatorError) throw error
    throw new SessionRelocatorError('write-failed', `cannot write the relocated log: ${describe(error)}`)
  }
}

/**
 * Location of the deferred-move journal: DSH home, sibling of the sessions root.
 * @param {{ root: string }} persistence - session persistence backend.
 * @returns {string}
 */
function pendingFile(persistence) {
  return path.join(path.dirname(persistence.root), 'session-relocator', 'pending.json')
}

/**
 * Read the deferred-move journal, tolerating a missing or damaged file.
 * @param {{ root: string }} persistence - session persistence backend.
 * @returns {Promise<Array<{ sessionId: string, targetWorkspaceId: string, at?: string }>>}
 */
async function readPending(persistence) {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(pendingFile(persistence), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(entry => entry !== null
      && typeof entry === 'object'
      && typeof entry.sessionId === 'string'
      && typeof entry.targetWorkspaceId === 'string')
  } catch {
    return []
  }
}

/**
 * Replace the deferred-move journal atomically.
 * @param {{ root: string }} persistence - session persistence backend.
 * @param {readonly object[]} entries - entries to keep.
 * @returns {Promise<void>}
 */
async function writePending(persistence, entries) {
  const file = pendingFile(persistence)
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const staged = `${file}.staging`
  await fs.promises.writeFile(staged, JSON.stringify(entries, null, 2))
  await fs.promises.rename(staged, file)
}

/**
 * Poll a predicate until it holds or the timeout expires.
 * @param {() => boolean} predicate - readiness probe.
 * @param {number} timeoutMs - maximum wait.
 * @returns {Promise<boolean>}
 */
async function pollUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      if (predicate()) return true
    } catch {
      // A throwing probe means "not ready yet".
    }
    if (Date.now() >= deadline) return false
    await sleep(250)
  }
}

/**
 * Wait one interval.
 * @param {number} ms - milliseconds.
 * @returns {Promise<void>}
 */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Temporary diagnostic trail for the startup sweep.
 * @param {{ root: string }} persistence - session persistence backend.
 * @param {object} event - entry to append.
 */
function sweepLog(persistence, event) {
  try {
    const file = path.join(path.dirname(pendingFile(persistence)), 'sweep.log')
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n')
  } catch {
    // Diagnostics never affect the sweep.
  }
}

/**
 * Remove a directory only when it is completely empty.
 * @param {string} directory - candidate directory.
 */
async function pruneEmptyDirectory(directory) {
  try {
    const entries = await fs.promises.readdir(directory)
    if (entries.length === 0) await fs.promises.rmdir(directory)
  } catch {
    // A missing or non-empty directory needs no pruning.
  }
}

/**
 * Render an unknown thrown value for a diagnostic message.
 * @param {unknown} error - caught value.
 * @returns {string}
 */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

// Hand-written equivalent of the `@Remote` method marker: this bundle ships
// plain ESM (no decorator transform), so the marker protocol the Gateway reads
// is declared directly on the prototype.
Object.defineProperty(SessionRelocatorService.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods', {
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'move', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'inspect', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
  writable: false,
  configurable: true,
})

/**
 * Mount the move service on the Host composition.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export function apply(ctx) {
  const service = new SessionRelocatorService(ctx)
  // Startup sweep for deferred moves: wait past the composition's own startup
  // so the workspace registry and persistence are ready.
  const sweep = setTimeout(() => { void service.applyPending().catch(() => {}) }, 3000)
  ctx.effect(() => () => { clearTimeout(sweep) }, 'session-relocator: deferred sweep')
}
