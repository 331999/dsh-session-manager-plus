import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Load the browser bundle in a vm with just enough DOM/React surface to call
 * `apply(context)`. Components are never rendered here; this harness exists to
 * assert slot registration contracts that only run at plugin boot.
 */
function loadPlugin({ store = new Map() } = {}) {
  let definition
  const React = {
    createElement: (...args) => ({ __element: args }),
    Fragment: Symbol('Fragment'),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, get) => get(),
    memo: (component) => {
      component.__memoized = true
      return component
    },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    TextDecoder,
    AbortController,
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)) },
    },
    navigator: {},
    document: {
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      head: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
    },
    window: { __ModuleLoader__: { load: (value) => { definition = value } } },
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(CLIENT_SOURCE, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client bundle calls __ModuleLoader__.load')
  const plugin = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  return plugin
}

/**
 * Minimal slot registry shaped after the parts of DSH's SlotRegistry the
 * plugin touches. Entry objects are stored by reference, exactly like the real
 * registry, so in-place component takeover can be observed here.
 */
function makeSlots() {
  const byName = new Map()
  const listeners = new Map()
  const injected = []
  const notify = (name) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener()
  }
  return {
    injected,
    entries: (name) => byName.get(name) ?? [],
    subscribe(name, listener) {
      const list = listeners.get(name) ?? []
      list.push(listener)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    register(options, component) {
      const entry = { options: { ...options }, component }
      const list = byName.get(options.name) ?? []
      list.push(entry)
      byName.set(options.name, list)
      notify(options.name)
      return () => {
        const index = list.indexOf(entry)
        if (index >= 0) list.splice(index, 1)
        notify(options.name)
      }
    },
    inject(name, callback) {
      injected.push(name)
      return () => {}
    },
  }
}

function applyPlugin(slots, { triggers, store } = {}) {
  const disposers = []
  const context = {
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    get(name) {
      if (name === 'inputTriggers') return triggers
      return undefined
    },
    slots,
    sidebarRightTabs: { register: () => () => {} },
  }
  loadPlugin({ store }).apply(context)
  return { disposers }
}

test('the plugin does not re-declare the shipped user node seats; it takes over the shipped entry in place', () => {
  const slots = makeSlots()
  const { disposers } = applyPlugin(slots)

  // The old shape registered its own `conversation.chat.node` key `user` entry
  // with a `children` table that the shipped ui-chat entry already declares;
  // whichever landed second threw `slot ... is already declared`. The plugin
  // must instead keep its hands off the declaration and wrap the shipped entry.
  assert.equal(slots.injected.includes('conversation.chat.node'), false)
  assert.equal(slots.entries('conversation.chat.node').length, 0)

  const nativeComponent = function NativeUserMessageNodeView() {}
  const disposeNative = slots.register({
    name: 'conversation.chat.node',
    key: 'user',
    locale: 'chat',
    priority: 0,
    children: {
      'conversation.chat.user.before': { kind: 'chain', scope: 'session' },
      'conversation.chat.user-actions': { kind: 'list', scope: 'session' },
    },
  }, nativeComponent)

  // Registration must not throw; the shipped entry remains the single occupant
  // of the `user` cell and its component is swapped for the plugin renderer.
  const entries = slots.entries('conversation.chat.node')
  assert.equal(entries.length, 1)
  const userEntry = entries[0]
  assert.equal(userEntry.options.key, 'user')
  assert.equal(userEntry.options.priority, 0)
  assert.notEqual(userEntry.component, nativeComponent)
  assert.equal(typeof userEntry.component, 'function')
  assert.equal(userEntry.component.__memoized, true, 'the takeover renderer stays memoized')

  // Disposing the plugin restores the shipped renderer.
  for (const dispose of disposers.reverse()) dispose()
  assert.equal(userEntry.component, nativeComponent)

  disposeNative()
})

test('a shipped user entry that appears later is still taken over (load-order independence)', () => {
  const slots = makeSlots()
  applyPlugin(slots)

  // Re-registering a fresh shipped entry after boot (slot re-declaration, HMR)
  // is picked up by the subscription as well.
  const first = function NativeA() {}
  const disposeFirst = slots.register({ name: 'conversation.chat.node', key: 'user', priority: 0 }, first)
  assert.notEqual(slots.entries('conversation.chat.node')[0].component, first)
  disposeFirst()

  const second = function NativeB() {}
  const disposeSecond = slots.register({ name: 'conversation.chat.node', key: 'user', priority: 0 }, second)
  assert.notEqual(slots.entries('conversation.chat.node')[0].component, second)
  disposeSecond()
})

test('the quote codec implements DSH 0.4 clipboardText and serialize projections', async () => {
  let source
  const triggers = {
    registerSource(registered) {
      source = registered
      return () => {}
    },
  }
  const quoted = '<chat_selection agent_id="session-a" turn="1">\nquoted text\n</chat_selection>'
  const store = new Map([['dsh.session-manager.quotes.v1', JSON.stringify({ 'quote-1': quoted })]])
  applyPlugin(makeSlots(), { triggers, store })

  assert.ok(source, 'the plugin registers its quote reference source')
  assert.equal(typeof source.codec.clipboardText, 'function')
  assert.equal(typeof source.codec.serialize, 'function')
  assert.equal(source.codec.clipboardText('quote-1'), quoted)
  assert.equal(await source.codec.serialize('quote-1', new AbortController().signal), quoted)
})

test('the client declares the input trigger and file upload services it reads', () => {
  const plugin = loadPlugin()
  assert.ok(plugin.inject.includes('inputTriggers'))
  assert.ok(plugin.inject.includes('fileUpload'))
})
