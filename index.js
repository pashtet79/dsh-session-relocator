/**
 * Host half of the session-mover bundle: relocates one closed Session log
 * from its current workspace directory into another registered workspace.
 *
 * The operation is exposed as a Typert Remote method (`sessionMover/move`)
 * discovered by the Gateway's source-mode reflection, so the Web UI calls it
 * through the ordinary Remote carrier. The Session log stays the source of
 * truth: only the header frame's `cwd` changes, every event frame keeps its
 * exact bytes, and the workspace registry's membership plus its in-memory
 * header/path mirrors are updated in the same step.
 *
 * A Session that is still running in this process (open in the UI) is
 * refused: its writer holds the old artifact open, so relocating it would
 * race the next append. Close the chat (or restart DSH) and repeat.
 * @module @local/session-mover
 */

import fs from 'node:fs'
import path from 'node:path'

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

import { logPathFor, readLogHeader, rewriteHeaderCwd, splitLogPath } from './move.js'

export const name = 'session-mover'

/** Failure carrying a stable code for diagnostics. */
class SessionMoverError extends Error {
  /**
   * @param {string} reason - short machine-readable cause.
   * @param {string} message - human-readable explanation.
   */
  constructor(reason, message) {
    super(message)
    this.name = 'SessionMoverError'
    this.code = `session-mover/${reason}`
  }
}

/**
 * Host service owning the move. Registered under the `sessionMover` service
 * key with the same wire namespace.
 */
class SessionMoverService extends TypertRemoteService {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
   */
  constructor(ctx) {
    super(ctx, 'sessionMover', { namespace: 'sessionMover' })
  }

  /**
   * Move one stored Session into another workspace.
   *
   * The single positional parameter keeps the source-mode signature simple
   * (the Gateway reads parameter names from the method text): `request`.
   * @param {{ sessionId?: unknown, targetWorkspaceId?: unknown }} request - move request.
   * @returns {Promise<{ sessionId: string, workspace: { id: string, title: string, path: string } }>}
   * @throws {SessionMoverError} when the session or workspace is unknown, the
   *   session is open in this process, or the transfer cannot be completed.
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
      throw new SessionMoverError('arguments-invalid', 'move needs a sessionId and a targetWorkspaceId')
    }

    const registry = this.ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.get !== 'function' || !(registry.entities instanceof Map)) {
      throw new SessionMoverError('registry-unavailable', 'the workspace registry is not active')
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
      throw new SessionMoverError('session-not-found', `session '${sessionId}' is not attached to any workspace`)
    }

    // 2. The destination must be a different registered workspace.
    const target = registry.get(targetWorkspaceId)
    if (target === undefined) {
      throw new SessionMoverError('workspace-not-found', `workspace '${targetWorkspaceId}' does not exist`)
    }
    const sourcePath = source.record.path
    const targetPath = target.record.path
    if (target.id === source.id || targetPath === sourcePath) {
      throw new SessionMoverError('same-workspace', `session '${sessionId}' already belongs to this workspace`)
    }

    // 3. Refuse a session whose writer still holds the artifact open.
    const sessions = this.ctx.get('sessions')
    const live = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
    if (live !== undefined) {
      throw new SessionMoverError(
        'session-live',
        `session '${sessionId}' is open in this process; close it (or restart DSH) and repeat the move`,
      )
    }

    // 4. Resolve the artifact: header frame, current file, future file.
    const header = await registry.readSessionHeader(sessionId)
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') {
      throw new SessionMoverError('persistence-unavailable', 'the session persistence backend is not active')
    }
    // `registry.sessionPaths` maps a session to its canonical cwd, not to its
    // artifact: the backend's snapshot `location` is the log path.
    const stored = (await persistence.list()).find(snapshot => snapshot?.header?.id === sessionId)
    const storedPath = stored?.location?.path
    if (typeof storedPath !== 'string' || storedPath === '') {
      throw new SessionMoverError('log-path-unknown', `the persistence backend exposes no log artifact for session '${sessionId}'`)
    }
    if (header.cwd !== sourcePath) {
      throw new SessionMoverError(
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
        throw new SessionMoverError('verification-failed', `relocated log of session '${sessionId}' does not verify`)
      }
      await fs.promises.rename(stagedPath, nextPath)
    } catch (error) {
      await fs.promises.rm(stagedPath, { force: true })
      if (error instanceof SessionMoverError) throw error
      throw new SessionMoverError('write-failed', `cannot write the relocated log: ${describe(error)}`)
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
      if (error instanceof SessionMoverError) throw error
      throw new SessionMoverError('transfer-failed', `workspace membership transfer failed: ${describe(error)}`)
    }

    // 7. The old artifact is superseded; remove it and prune its empty directory.
    let warning
    try {
      await fs.promises.rm(storedPath, { force: true })
      await pruneEmptyDirectory(path.dirname(storedPath))
    } catch (error) {
      warning = `the superseded log could not be removed: ${describe(error)}`
      this.ctx.logger?.warn?.(`session-mover: ${warning}`)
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
Object.defineProperty(SessionMoverService.prototype, '@deepseek-ai/dsh-typert-protocol/remote-methods', {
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
  new SessionMoverService(ctx)
}