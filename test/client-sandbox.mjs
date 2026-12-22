/**
 * Sandbox test for the client half: stubs the browser module table, runs the
 * module factory, applies it against a fake client context and exercises the
 * context menu, the drag handle, the tree drop target and the drag overlay.
 * Run with `node test/client-sandbox.mjs`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const handlers = new Map()
let loaded = null
const window = {
  __ModuleLoader__: { load: options => { loaded = options } },
  addEventListener(type, fn) { const set = handlers.get(type) ?? new Set(); set.add(fn); handlers.set(type, set) },
  removeEventListener(type, fn) { handlers.get(type)?.delete(fn) },
}
const fire = (type, event = {}) => { for (const fn of [...(handlers.get(type) ?? [])]) fn(event) }

const React = {
  Fragment: 'Fragment',
  createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
  useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
}
const zodStub = { z: { string: () => ({}), object: () => ({}), any: () => ({}) } }
const requireStub = name => {
  if (name === 'react') return React
  if (name === 'zod') return zodStub
  throw new Error('unexpected require: ' + name)
}

let rowUnderPointer = null
globalThis.document = { elementFromPoint: () => rowUnderPointer }
const workspaceRow = key => ({
  closest: selector => (selector === '[data-row-key]' ? { getAttribute: () => key } : null),
})

new Function('window', source)(window)
const module = loaded.factory(requireStub)

const state = { mounted: null, menu: null, slots: [], moved: [], live: false, fail: false, warning: false }
const manifest = [
  { workspaceId: 'ws-default', title: 'Default', path: 'D:/WorkspaceAI/_Default', sessionIds: ['s-target'] },
  { workspaceId: 'ws-dev', title: 'DEV', path: 'D:/WorkspaceAI/DEV', sessionIds: ['s-dev'] },
  { workspaceId: 'ws-cad', title: 'CAD', path: 'D:/WorkspaceAI/CAD', sessionIds: [] },
]
const ctx = {
  get(key) {
    if (key === 'locale') return undefined
    if (key === 'remote.sessionRelocator') {
      return {
        inspect: async () => ({ ok: true, value: { sessionId: 's-target', live: state.live, workspaceId: 'ws-default' } }),
        move: async request => {
          if (state.fail) return { ok: false, error: { message: 'session-relocator/session-live: open' } }
          state.moved.push(request)
          return { ok: true, value: state.warning ? { warning: 'projection cache unavailable' } : {} }
        },
      }
    }
    return undefined
  },
  remote: { $mount: contribution => { state.mounted = contribution; return Promise.resolve(async () => {}) } },
  contextMenus: { register(contribution) { state.menu = contribution; return () => {} } },
  slots: {
    inject(name, register) { return register() ?? (() => {}) },
    register(options, Component) { state.slots.push({ options, Component }); return () => {} },
  },
  workspaces: { list: { getSnapshot: () => ({ items: manifest }) } },
  effect(fn) { const r = fn(); if (r && typeof r.catch === 'function') r.catch(() => {}); return () => {} },
}

module.apply(ctx)

assert.equal(state.mounted.descriptors.length, 2)
for (const descriptor of state.mounted.descriptors) {
  for (const codec of [descriptor.result, ...descriptor.parameters.map(p => p.codec)]) {
    assert.equal(codec.mode, 'strict')
    assert.ok(codec.typeSymbol.length > 0)
    assert.equal(typeof codec.create, 'function')
    codec.create()
  }
}

assert.equal(state.slots.length, 2)
const grip = state.slots.find(s => s.options.name === 'sidebar.session.row.leading')
const overlay = state.slots.find(s => s.options.name === 'shell.overlay')
assert.ok(grip !== undefined && overlay !== undefined)

// Context menu: destinations exclude the current workspace.
const actions = await state.menu.resolve({ sessionId: 's-target' })
assert.equal(actions.length, 1)
assert.equal(actions[0].children.length, 2)
await actions[0].children[0].run()
assert.equal(state.moved[0].targetWorkspaceId, 'ws-dev')

// Drag: idle overlay, chip over a tree row, drop on that row.
assert.equal(overlay.Component({}), null)
const handle = grip.Component({ sessionId: 's-target', displayTitle: 'Чат про CAD' })
handle.props.onPointerDown({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 200 })
assert.equal(overlay.Component({}), null, 'no chip without a row under the pointer')

rowUnderPointer = workspaceRow('workspace:ws-cad')
fire('pointermove', { clientX: 120, clientY: 340 })
assert.equal(overlay.Component({}).children[0], '→ CAD')
fire('pointerup', {})
await new Promise(resolve => setTimeout(resolve, 0))
assert.equal(state.moved.at(-1).targetWorkspaceId, 'ws-cad')
assert.equal(handlers.get('pointerup')?.size ?? 0, 0)
assert.equal(overlay.Component({}), null)

// A session row resolves through its workspace membership.
rowUnderPointer = workspaceRow('session:s-dev')
handle.props.onPointerDown({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 240 })
fire('pointermove', { clientX: 120, clientY: 260 })
assert.equal(overlay.Component({}).children[0], '→ DEV')
rowUnderPointer = null
fire('pointerup', {})
await new Promise(resolve => setTimeout(resolve, 0))
assert.equal(state.moved.at(-1).targetWorkspaceId, 'ws-dev')

// The dragged session's own workspace is never a target.
rowUnderPointer = workspaceRow('workspace:ws-default')
handle.props.onPointerDown({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 200 })
fire('pointermove', { clientX: 60, clientY: 220 })
assert.equal(overlay.Component({}), null)
rowUnderPointer = null
fire('pointerup', {})
await new Promise(resolve => setTimeout(resolve, 0))
assert.equal(state.moved.length, 3)

// Escape cancels the gesture.
rowUnderPointer = workspaceRow('workspace:ws-cad')
handle.props.onPointerDown({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 200 })
fire('pointermove', { clientX: 120, clientY: 340 })
fire('keydown', { key: 'Escape' })
assert.equal(overlay.Component({}), null)
assert.equal(handlers.get('pointerup')?.size ?? 0, 0)

// A refused move surfaces as text.
state.fail = true
rowUnderPointer = workspaceRow('workspace:ws-cad')
handle.props.onPointerDown({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 200 })
fire('pointermove', { clientX: 120, clientY: 340 })
fire('pointerup', {})
await new Promise(resolve => setTimeout(resolve, 0))
const toast = overlay.Component({})
assert.ok(toast !== null && String(toast.children[0]).includes('Не удалось'))
state.fail = false

// An open session moves immediately, without a restart hint.
handle.props.onPointerDown({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 200 })
fire('keydown', { key: 'Escape' })
state.live = true
const liveActions = await state.menu.resolve({ sessionId: 's-target' })
assert.equal(liveActions.length, 1)
assert.equal(liveActions[0].children.length, 2)
await liveActions[0].children[0].run()
assert.equal(overlay.Component({}), null, 'a successful live move must not show a deferred notice')

// A partial post-move warning is surfaced, and survives even though the move
// itself succeeded.
state.warning = true
await liveActions[0].children[0].run()
const warningToast = overlay.Component({})
assert.ok(warningToast !== null && String(warningToast.children[0]).includes('не всё удалось обновить'))
assert.ok(String(warningToast.children[0]).includes('projection cache unavailable'))
state.live = false
state.warning = false

console.log('CLIENT SANDBOX: ALL CHECKS PASSED')
