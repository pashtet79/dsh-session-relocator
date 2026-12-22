/**
 * Client half of the session-relocator bundle.
 *
 * Two entry points share one Host operation (`sessionRelocator/move`):
 *
 * 1. The Session context menu offers every other workspace as a submenu
 *    destination, including the Session that is currently open.
 * 2. A drag handle seat on each Session row starts a custom pointer drag and
 *    shows a floating destination bar (this bundle's own DOM), so a Session
 *    can be dragged onto a workspace without touching another plugin's rows.
 *
 * The Remote contribution is hand-written because the bundle ships plain ESM:
 * it mirrors the produced descriptor shape (strict codecs, one JSON wire
 * parameter named `request`) and is mounted on the shared Client Remote
 * service.
 * @module dsh-session-relocator/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-relocator',
  factory(require) {
    const React = require('react')

    /** Locale namespace owned by this bundle. */
    const LOCALE_NS = 'session-relocator'

    /** Display strings; the Client locale service overrides these when it has the namespace. */
    const DICT = {
      ru: {
        moveTo: 'Переместить в рабочую область',
        dragHint: '⣿',
        dragTitle: 'Перетащите в рабочую область',
        warning: 'Сессия перемещена, но не всё удалось обновить:',
        failure: 'Не удалось переместить сессию. Попробуйте ещё раз.',
      },
      en: {
        moveTo: 'Move to workspace',
        dragHint: '⣿',
        dragTitle: 'Drag onto a workspace',
        warning: 'The session moved, but not everything could be updated:',
        failure: 'Could not move the session. Try again.',
      },
    }

    /** Optional zod handle from the browser module table. */
    let z
    try {
      const module = require('zod')
      z = module !== null && typeof module === 'object' && 'z' in module ? module.z : module
    } catch {
      z = undefined
    }

    /**
     * Build a strict codec: the registry requires a nonempty type symbol and a
     * create() factory, and the schema follows zod when the table exposes it.
     * @param {string} typeSymbol - stable schema identity for this bundle.
     * @param {() => unknown} shape - schema factory.
     * @returns {{ mode: 'strict', typeSymbol: string, create: () => unknown }}
     */
    const codec = (typeSymbol, shape) => ({
      mode: 'strict',
      typeSymbol,
      create: () => {
        try {
          return shape()
        } catch {
          return { parse: value => value }
        }
      },
    })

    /** Descriptor for `sessionRelocator/move`. */
    const moveDescriptor = {
      id: 'sessionRelocator/move',
      service: 'sessionRelocator',
      namespace: 'sessionRelocator',
      method: 'move',
      invocation: { kind: 'direct' },
      parameters: [
        {
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: codec('dsh-session-relocator/types#MoveRequest', () => (z === undefined
            ? { parse: value => value }
            : z.object({ sessionId: z.string(), targetWorkspaceId: z.string() }))),
        },
      ],
      result: codec('dsh-session-relocator/types#MoveValue', () => (z === undefined ? { parse: value => value } : z.any())),
    }

    /** Descriptor for `sessionRelocator/inspect` (open-session precheck). */
    const inspectDescriptor = {
      id: 'sessionRelocator/inspect',
      service: 'sessionRelocator',
      namespace: 'sessionRelocator',
      method: 'inspect',
      invocation: { kind: 'direct' },
      parameters: [
        {
          name: 'request',
          wire: 'request',
          source: 'json',
          codec: codec('dsh-session-relocator/types#InspectRequest', () => (z === undefined
            ? { parse: value => value }
            : z.object({ sessionId: z.string() }))),
        },
      ],
      result: codec('dsh-session-relocator/types#InspectValue', () => (z === undefined ? { parse: value => value } : z.any())),
    }

    return {
      inject: ['contextMenus', 'locale', 'remote', 'slots', 'workspaces'],
      apply(ctx) {
        // 1. Own the locale namespace when the service is available.
        let translate
        try {
          const locale = ctx.get('locale')
          if (locale !== undefined) {
            try {
              ctx.effect(() => locale.register(LOCALE_NS, { ru: DICT.ru, en: DICT.en }), 'session-relocator: locale')
            } catch {
              // A language pack may already own this namespace; binding still works.
            }
            translate = locale.bind(LOCALE_NS)
          }
        } catch {
          translate = undefined
        }
        const t = key => {
          try {
            const text = translate?.(key)
            if (typeof text === 'string' && text !== key) return text
          } catch {
            // Fall through to the bundled dictionary.
          }
          return DICT.ru[key] ?? DICT.en[key] ?? key
        }

        // 2. Mount the Remote endpoints both entry points call.
        ctx.effect(() => ctx.remote.$mount({
          package: 'dsh-session-relocator',
          descriptors: [moveDescriptor, inspectDescriptor],
        }), 'session-relocator: remote mount')

        /** Resolve the mounted namespace lazily: the mount settles after apply. */
        const endpoint = () => {
          const remote = ctx.get('remote.sessionRelocator') ?? ctx.remote?.sessionRelocator
          return remote !== undefined && typeof remote.move === 'function' ? remote : undefined
        }

        /** Workspace rows from the Client Workspace snapshot. */
        const workspaces = () => {
          const snapshot = ctx.workspaces.list.getSnapshot()
          return Array.isArray(snapshot?.items) ? snapshot.items : []
        }

        /** Move one session and reject with the Host reason on failure; resolves with the Host value. */
        const performMove = async (sessionId, targetWorkspaceId) => {
          const remote = endpoint()
          if (remote === undefined) throw new Error('session-relocator: the Host endpoint is not mounted')
          const result = await remote.move({ sessionId, targetWorkspaceId })
          if (result === null || typeof result !== 'object' || result.ok !== true) {
            throw new Error(`session-relocator: ${String(result?.error?.message ?? 'move failed')}`)
          }
          return result.value !== null && typeof result.value === 'object' ? result.value : {}
        }

        // 3. Context menu: destinations are the other workspaces. Open
        // sessions move immediately too; only a partial post-move warning is
        // surfaced here.
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session-relocator.move',
          target: 'session',
          order: 350,
          observe: () => [ctx.workspaces.list],
          resolve: async target => {
            const sessionId = target.sessionId
            if (endpoint() === undefined) {
              return [{ id: 'move-session', label: 'Перемещение недоступно: endpoint не смонтирован', disabled: true }]
            }
            const items = workspaces()
            const current = items.find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
            const destinations = items.filter(workspace => workspace.workspaceId !== current?.workspaceId)
            if (destinations.length === 0) return []
            return [{
              id: 'move-session',
              label: t('moveTo'),
              failureLabel: t('failure'),
              children: destinations.map(workspace => ({
                id: `move-session:${workspace.workspaceId}`,
                label: workspace.title || workspace.path,
                run: async () => {
                  const value = await performMove(sessionId, workspace.workspaceId)
                  if (typeof value.warning === 'string' && value.warning !== '') {
                    notify(`${t('warning')} ${value.warning}`)
                  }
                },
              })),
            }]
          },
        }), 'session-relocator: session menu')

        // 4. Drag state shared by the row handle and the floating destination bar.
        // `useSyncExternalStore` compares snapshots by identity, so the state is
        // replaced (never mutated) and the current object is handed out as is.
        let dragState = Object.freeze({
          active: false,
          sessionId: null,
          title: '',
          x: 0,
          y: 0,
          rowWorkspaceId: null,
          rowTitle: '',
          message: null,
        })
        const listeners = new Set()
        const snapshot = () => dragState
        const publish = () => { for (const listener of [...listeners]) listener() }
        const patchDrag = (patch) => {
          dragState = Object.freeze({ ...dragState, ...patch })
          publish()
        }
        const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }

        /** Show one transient message in the drag overlay. */
        const notify = (message) => {
          patchDrag({ message })
          setTimeout(() => { if (dragState.message === message) patchDrag({ message: null }) }, 8000)
        }

        /** Window listeners for one drag gesture. */
        let release = null

        const endDrag = () => {
          if (release !== null) { release(); release = null }
          patchDrag({ active: false, sessionId: null, title: '', rowWorkspaceId: null, rowTitle: '' })
        }

        /**
         * Resolve the workspace under one screen point from the sidebar rows.
         *
         * The tree marks its rows with `data-row-key="workspace:<id>"` and
         * `data-row-key="session:<id>"`; a session row resolves through its
         * workspace membership, so dropping anywhere inside a group targets
         * that group. The owning browser keeps the attribute; the floating
         * panel stays as the fallback when no row is under the pointer.
         * @param {number} x - viewport x.
         * @param {number} y - viewport y.
         * @param {string | null} ownWorkspaceId - the dragged session's workspace, never a target.
         * @returns {{ id: string, title: string } | null}
         */
        const workspaceUnderPointer = (x, y, ownWorkspaceId) => {
          try {
            const element = typeof document === 'object' ? document.elementFromPoint(x, y) : null
            const row = element !== null && element !== undefined && typeof element.closest === 'function'
              ? element.closest('[data-row-key]')
              : null
            const key = row?.getAttribute?.('data-row-key') ?? ''
            const items = workspaces()
            let candidate
            if (key.startsWith('workspace:')) candidate = items.find(workspace => workspace.workspaceId === key.slice(10))
            else if (key.startsWith('session:')) {
              const sessionId = key.slice(8)
              candidate = items.find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
            }
            if (candidate === undefined || candidate.workspaceId === ownWorkspaceId) return null
            return { id: candidate.workspaceId, title: candidate.title || candidate.path }
          } catch {
            return null
          }
        }

        const startDrag = (sessionId, title, event) => {
          if (release !== null) { release(); release = null }
          const own = workspaces().find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
          patchDrag({ active: true, sessionId, title: title || '', x: event.clientX, y: event.clientY, rowWorkspaceId: null, rowTitle: '', message: null })
          const onMove = (moveEvent) => {
            const row = workspaceUnderPointer(moveEvent.clientX, moveEvent.clientY, own?.workspaceId ?? null)
            patchDrag({
              x: moveEvent.clientX,
              y: moveEvent.clientY,
              rowWorkspaceId: row?.id ?? null,
              rowTitle: row?.title ?? '',
            })
          }
          const onUp = () => {
            const { rowWorkspaceId, sessionId: moving } = dragState
            endDrag()
            if (rowWorkspaceId === null || moving === null) return
            performMove(moving, rowWorkspaceId)
              .then((value) => {
                if (typeof value.warning === 'string' && value.warning !== '') {
                  notify(`${t('warning')} ${value.warning}`)
                }
              })
              .catch((error) => { notify(`${t('failure')} (${error instanceof Error ? error.message : String(error)})`) })
          }
          const onKey = (keyEvent) => { if (keyEvent.key === 'Escape') endDrag() }
          window.addEventListener('pointermove', onMove, true)
          window.addEventListener('pointerup', onUp, true)
          window.addEventListener('pointercancel', endDrag, true)
          window.addEventListener('keydown', onKey, true)
          release = () => {
            window.removeEventListener('pointermove', onMove, true)
            window.removeEventListener('pointerup', onUp, true)
            window.removeEventListener('pointercancel', endDrag, true)
            window.removeEventListener('keydown', onKey, true)
          }
        }

        /** Small drag handle rendered in each Session row's leading seat. */
        function RowGrip({ sessionId, displayTitle }) {
          return React.createElement('button', {
            type: 'button',
            draggable: false,
            title: t('dragTitle'),
            'aria-label': t('dragTitle'),
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 12,
              height: 18,
              flex: 'none',
              margin: 0,
              padding: 0,
              border: 'none',
              background: 'transparent',
              color: 'var(--dsw-alias-label-tertiary, #9ca3af)',
              cursor: 'grab',
              fontSize: 9,
              lineHeight: '9px',
              letterSpacing: '-1px',
              opacity: 0.45,
              userSelect: 'none',
              touchAction: 'none',
            },
            onPointerDown: (event) => {
              event.preventDefault()
              event.stopPropagation()
              startDrag(sessionId, displayTitle, event)
            },
          }, t('dragHint'))
        }

        /** Overlay shown while a drag is active: the pointer chip and failure text. */
        function DragOverlay() {
          const state = React.useSyncExternalStore(subscribe, snapshot)
          if (state.active && state.rowWorkspaceId !== null) {
            return React.createElement('div', {
              style: {
                position: 'fixed', left: state.x + 14, top: state.y + 14, zIndex: 2147483001,
                pointerEvents: 'none', padding: '6px 10px', borderRadius: 8, fontSize: 12.5, fontWeight: 600,
                background: 'var(--dsw-alias-bg-base, #fff)',
                border: '1px solid var(--dsw-alias-state-business-primary, #4d6bfe)',
                boxShadow: '0 10px 28px -14px rgba(16,24,40,0.45)',
                color: 'var(--dsw-alias-label-primary, #1f2937)',
                whiteSpace: 'nowrap',
              },
            }, `→ ${state.rowTitle}`)
          }
          if (state.message === null) return null
          return React.createElement('div', {
            style: {
              position: 'fixed', left: 16, bottom: 16, zIndex: 2147483000, maxWidth: 380,
              padding: '8px 10px', borderRadius: 8, fontSize: 12,
              background: 'var(--dsw-alias-bg-base, #fff)',
              color: 'var(--dsw-alias-label-primary, #1f2937)',
              border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)',
              boxShadow: '0 8px 24px -12px rgba(16,24,40,0.35)',
            },
          }, state.message)
        }

        // 5. Seat the drag handle and the drag overlay. A surface that refuses
        // this bundle's seat must not take the verified menu down with it.
        try {
          ctx.effect(() => ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
            name: 'sidebar.session.row.leading',
            id: 'session-relocator.grip',
            order: 900,
          }, RowGrip)), 'session-relocator: row grip')
        } catch (error) {
          console.warn('session-relocator: the drag handle seat is unavailable', error)
        }

        try {
          ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
            name: 'shell.overlay',
            id: 'session-relocator.drag-overlay',
          }, DragOverlay)), 'session-relocator: drag overlay')
        } catch (error) {
          console.warn('session-relocator: the drag overlay is unavailable', error)
        }

        // Releasing the gesture listeners when the plugin unloads.
        ctx.effect(() => () => { if (release !== null) { release(); release = null } }, 'session-relocator: drag cleanup')
      },
    }
  },
})
