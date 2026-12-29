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
function loadPlugin({ store = new Map(), React: providedReact, globals = {}, expose = [] } = {}) {
  let definition
  const React = providedReact ?? {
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
      removeItem: (key) => { store.delete(key) },
      key: (index) => [...store.keys()][index] ?? null,
      get length() { return store.size },
    },
    navigator: globals.navigator ?? {},
    document: {
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      head: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
    },
    ...globals,
    window: {
      ...(globals.window ?? {}),
      __ModuleLoader__: { load: (value) => { definition = value } },
    },
  }
  sandbox.globalThis = sandbox
  let source = CLIENT_SOURCE
  if (expose.length > 0) {
    const anchor = /    return \{\r?\n      inject: \[/u
    assert.match(source, anchor, 'test hook anchor exists in client.js')
    source = source.replace(anchor, (match) => {
      const eol = match.includes('\r\n') ? '\r\n' : '\n'
      return `    return {${eol}      __test: { ${expose.join(', ')} },${eol}      inject: [`
    })
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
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
      const dispose = typeof callback === 'function' ? callback() : undefined
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
}

function applyPlugin(slots, { triggers, store, react, globals, sidebarRight, services = {}, expose = [] } = {}) {
  const disposers = []
  const context = {
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {}
    },
    get(name) {
      if (name in services) return services[name]
      if (name === 'inputTriggers') return triggers
      return undefined
    },
    slots,
    ...services,
    sidebarRight: sidebarRight ?? {
      openTabIn() {},
      openTab() {},
      isExpanded: () => true,
      toggleExpanded() {},
    },
    sidebarRightTabs: { register: () => () => {} },
  }
  const plugin = loadPlugin({ store, React: react, globals, expose })
  plugin.apply(context)
  return { disposers, test: plugin.__test }
}

function sameDeps(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
}

/**
 * A tiny synchronous React hook runtime for the plugin's functional components.
 * It implements exactly the hooks client.js uses, renders after a state change,
 * runs effects after commit, and supports prop updates + unmount cleanup. No DOM
 * is required because the side-ask panel's render-time dependencies are state
 * and the store, not layout.
 */
function makeHookReact() {
  let active = null
  let rendering = false
  let runningEffects = false

  function schedule(owner = active) {
    if (!owner || owner.unmounted) return
    owner.needsRender = true
    if (rendering || runningEffects) return
    drain()
  }

  function drain() {
    let guard = 0
    while (active && active.needsRender && !active.unmounted) {
      if ((guard += 1) > 100) throw new Error('render loop did not settle')
      const owner = active
      owner.needsRender = false
      owner.index = 0
      owner.pendingEffects = []
      rendering = true
      let tree
      try {
        tree = owner.component(owner.props)
      } finally {
        rendering = false
      }
      owner.tree = tree
      // A state update during render re-runs the component before commit; the
      // discarded pass must not register effects.
      if (owner.needsRender) continue
      runningEffects = true
      try {
        for (const { slot, fn, deps } of owner.pendingEffects) {
          if (owner.unmounted) break
          if (!slot.first && Array.isArray(deps) && sameDeps(slot.deps, deps)) continue
          slot.deps = deps
          slot.first = false
          const previous = slot.cleanup
          slot.cleanup = undefined
          if (typeof previous === 'function') previous()
          const cleanup = fn()
          if (typeof cleanup === 'function') slot.cleanup = cleanup
        }
      } finally {
        runningEffects = false
      }
    }
  }

  function hook(create) {
    const owner = active
    const index = owner.index
    owner.index += 1
    if (!(index in owner.hooks)) owner.hooks[index] = create()
    return owner.hooks[index]
  }

  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
        },
      }
    },
    Fragment: Symbol('Fragment'),
    memo(component) {
      component.__memoized = true
      return component
    },
    useState(initial) {
      const owner = active
      const slot = hook(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      const set = (next) => {
        if (owner.unmounted) return
        const value = typeof next === 'function' ? next(slot.value) : next
        if (Object.is(value, slot.value)) return
        slot.value = value
        schedule(owner)
      }
      return [slot.value, set]
    },
    useRef(initial) {
      return hook(() => ({ current: initial }))
    },
    useMemo(factory, deps) {
      const slot = hook(() => ({ value: undefined, deps: null, first: true }))
      if (slot.first || !Array.isArray(deps) || !sameDeps(slot.deps, deps)) {
        slot.value = factory()
        slot.deps = deps
        slot.first = false
      }
      return slot.value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useEffect(fn, deps) {
      const slot = hook(() => ({ deps: null, cleanup: undefined, first: true }))
      active.pendingEffects.push({ slot, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      React.useEffect(fn, deps)
    },
    useSyncExternalStore(subscribe, get) {
      const owner = active
      const value = get()
      React.useEffect(() => subscribe(() => schedule(owner)), [subscribe])
      return value
    },
  }

  function mount(component, props) {
    const owner = {
      component,
      props,
      hooks: [],
      index: 0,
      tree: null,
      pendingEffects: [],
      needsRender: true,
      unmounted: false,
    }
    active = owner
    drain()
    return {
      getTree: () => owner.tree,
      update(nextProps) {
        owner.props = nextProps
        schedule(owner)
      },
      unmount() {
        if (owner.unmounted) return
        owner.unmounted = true
        for (const slot of owner.hooks) {
          if (!slot || typeof slot !== 'object' || typeof slot.cleanup !== 'function') continue
          const cleanup = slot.cleanup
          slot.cleanup = undefined
          cleanup()
        }
        if (active === owner) active = null
      },
    }
  }

  return { React, mount }
}

function walkTree(node, visit) {
  if (Array.isArray(node)) {
    for (const child of node) walkTree(child, visit)
    return
  }
  if (!node || typeof node !== 'object') return
  visit(node)
  walkTree(node.props?.children, visit)
}

function findNode(tree, predicate) {
  let found = null
  walkTree(tree, (node) => {
    if (found === null && predicate(node)) found = node
  })
  return found
}

function nodeText(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (!node || typeof node !== 'object') return ''
  return nodeText(node.props?.children)
}

function hasClass(node, name) {
  return String(node?.props?.className ?? '').split(/\s+/u).includes(name)
}

function panelRows(tree) {
  const rows = []
  walkTree(tree, (node) => {
    if (node.props && typeof node.props.row === 'object' && 'streaming' in node.props) rows.push(node.props.row)
  })
  return rows
}

function controlledNdjsonResponse() {
  let controller
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(value) { controller = value },
  })
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } }),
    push(frame) { controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`)) },
    close() { controller.close() },
    fail(error) { controller.error(error) },
  }
}

function makeFetchStub(override) {
  const requests = []
  const fetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const request = { url, body, signal: init.signal }
    requests.push(request)
    if (override) {
      const custom = await override(request)
      if (custom) return custom
    }
    request.control = controlledNdjsonResponse()
    return request.control.response
  }
  return { fetch, requests }
}

function mountPanel({ sessionId, fetch, clipboard } = {}) {
  const hooks = makeHookReact()
  const slots = makeSlots()
  const globals = {
    fetch,
    navigator: clipboard ? { clipboard } : {},
    window: { getSelection: () => null },
  }
  applyPlugin(slots, { react: hooks.React, globals })
  const entry = slots.entries('sidebar.right.pane.tab').find((item) => item.options.key === 'session-manager-plus.side-ask')
  assert.ok(entry, 'the side-ask tab component is registered')
  return { mount: hooks.mount(entry.component, { sessionId }), slots, hooks }
}

function typeQuestion(panel, text) {
  findNode(panel.getTree(), (node) => hasClass(node, 'sm-panelInput')).props.onChange({ target: { value: text } })
}

function clickButton(panel, className) {
  const button = findNode(panel.getTree(), (node) => hasClass(node, className))
  assert.ok(button, `button ${className} is rendered`)
  button.props.onClick()
}

async function flushAsync(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
  }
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

test('a failed side-ask without output restores its draft and retries without duplicating the question', async () => {
  let failNext = true
  const { fetch, requests } = makeFetchStub(async () => {
    if (!failNext) return null
    failNext = false
    return new Response(JSON.stringify({ ok: false, error: 'boom' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  })
  const { mount } = mountPanel({ sessionId: 'session-a', fetch })
  typeQuestion(mount, 'question-with-no-answer')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()

  assert.equal(requests.length, 1)
  assert.equal(panelRows(mount.getTree()).length, 0, 'the failed empty turn is removed')
  assert.equal(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelInput')).props.value, 'question-with-no-answer')
  assert.match(nodeText(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelError'))), /boom/u)

  // Sending the restored draft again is a clean retry, not a second user row.
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[1].body.thread, [])
  requests[1].control.push({ t: 'x', d: 'fresh answer' })
  requests[1].control.close()
  await flushAsync()

  const rows = panelRows(mount.getTree())
  assert.deepEqual(rows.map((row) => [row.role, row.text]), [['user', 'question-with-no-answer'], ['assistant', 'fresh answer']])
  assert.equal(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelError')), null)
})

test('a failed side-ask keeps its question in the thread when the next draft is non-empty', async () => {
  const { fetch, requests } = makeFetchStub()
  const { mount } = mountPanel({ sessionId: 'session-a', fetch })
  typeQuestion(mount, 'first question')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()

  // The reader starts typing the next question while the first is in flight.
  typeQuestion(mount, 'next question being typed')
  requests[0].control.push({ t: 'e', d: 'boom' })
  requests[0].control.close()
  await flushAsync()

  assert.deepEqual(panelRows(mount.getTree()).map((row) => [row.role, row.text]), [['user', 'first question']])
  assert.equal(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelInput')).props.value, 'next question being typed')
  assert.match(nodeText(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelError'))), /boom/u)
})

test('Stop followed immediately by a new ask isolates the old stream callbacks', async () => {
  const { fetch, requests } = makeFetchStub()
  const { mount } = mountPanel({ sessionId: 'session-a', fetch })
  typeQuestion(mount, 'first question')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()
  clickButton(mount, 'sm-stopBtn')
  await flushAsync()

  assert.equal(requests[0].signal.aborted, true)
  assert.equal(panelRows(mount.getTree()).length, 0, 'the unanswered stopped turn is rolled back')
  assert.equal(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelInput')).props.value, 'first question')

  typeQuestion(mount, 'second question')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()
  assert.equal(requests.length, 2)

  // The old request settles late, after the new one is already in flight.
  requests[0].control.push({ t: 'x', d: 'STALE_OLD_ANSWER' })
  requests[0].control.push({ t: 'e', d: 'STALE_OLD_ERROR' })
  requests[0].control.close()
  await flushAsync()

  assert.ok(findNode(mount.getTree(), (node) => hasClass(node, 'sm-stopBtn')), 'the new request still owns the busy state')
  assert.equal(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelError')), null)
  assert.deepEqual(panelRows(mount.getTree()).map((row) => [row.role, row.text]), [['user', 'second question'], ['assistant', '']])

  requests[1].control.push({ t: 'x', d: 'NEW_ANSWER' })
  requests[1].control.close()
  await flushAsync()
  assert.deepEqual(panelRows(mount.getTree()).map((row) => [row.role, row.text]), [['user', 'second question'], ['assistant', 'NEW_ANSWER']])
})

test('a reused panel rebinds to the new Session and aborts the previous Session stream', async () => {
  const { fetch, requests } = makeFetchStub()
  const { mount } = mountPanel({ sessionId: 'session-a', fetch })
  typeQuestion(mount, 'ask in A')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()
  assert.equal(requests[0].body.sessionId, 'session-a')

  mount.update({ sessionId: 'session-b' })
  await flushAsync()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(panelRows(mount.getTree()).length, 0)

  typeQuestion(mount, 'ask in B')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()
  assert.equal(requests[1].body.sessionId, 'session-b')

  requests[0].control.push({ t: 'x', d: 'STALE_FROM_A' })
  requests[0].control.close()
  await flushAsync()
  assert.deepEqual(panelRows(mount.getTree()).map((row) => [row.role, row.text]), [['user', 'ask in B'], ['assistant', '']])

  requests[1].control.push({ t: 'x', d: 'answer in B' })
  requests[1].control.close()
  await flushAsync()
  assert.deepEqual(panelRows(mount.getTree()).map((row) => [row.role, row.text]), [['user', 'ask in B'], ['assistant', 'answer in B']])

  mount.update({ sessionId: 'session-a' })
  await flushAsync()
  assert.equal(panelRows(mount.getTree()).length, 0, 'the interrupted turn is rolled back when parking Session A')
  assert.equal(findNode(mount.getTree(), (node) => hasClass(node, 'sm-panelInput')).props.value, 'ask in A')
})

test('a completed answer exposes a copy action', async () => {
  let copied = ''
  const clipboard = { writeText: async (text) => { copied = text } }
  const { fetch, requests } = makeFetchStub()
  const { mount, hooks } = mountPanel({ sessionId: 'session-a', fetch, clipboard })
  typeQuestion(mount, 'copy this answer')
  clickButton(mount, 'sm-sendBtn')
  await flushAsync()
  requests[0].control.push({ t: 'x', d: 'answer body' })
  requests[0].control.close()
  await flushAsync()

  const row = findNode(mount.getTree(), (node) => node.props?.row?.role === 'assistant' && node.props.row.text === 'answer body')
  assert.ok(row, 'the assistant row is rendered')
  const rowMount = hooks.mount(row.type, row.props)
  const copy = findNode(rowMount.getTree(), (node) => hasClass(node, 'sm-actionBtn'))
  assert.ok(copy, 'the settled answer has a copy button')
  copy.props.onClick()
  await flushAsync()
  assert.equal(copied, 'answer body')
  assert.match(nodeText(rowMount.getTree()), /copy\.done/u)
})

test('editing a message with a file uploads the receipt in the forked child Session', async () => {
  const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'notes.txt', bytes: 5 }
  const uploads = []
  const prompts = []
  const opened = []
  const archives = []
  let forkArgs
  const sessions = {
    async fork(options) {
      forkArgs = options
      return 'session-child'
    },
    async using(sessionId, metadata, callback) {
      await callback({
        ready: Promise.resolve(),
        binding: {
          session: {
            async prompt(parts, mode) {
              prompts.push({ sessionId, parts, mode })
              return { ok: true }
            },
          },
        },
      })
    },
    async refresh() {},
  }
  const services = {
    sessions,
    workspaces: {
      async archiveSession(sessionId, options) { archives.push({ sessionId, options }) },
    },
    uiWorkspace: { openSession(sessionId) { opened.push(sessionId) } },
    fileUpload: {
      async upload(sessionId, blob, name) {
        uploads.push({ sessionId, size: blob.size, name })
        return { ok: true, value: { receiptId: `receipt-for-${sessionId}` } }
      },
    },
  }
  const hooks = makeHookReact()
  const globals = {
    fetch: async (url) => {
      if (String(url).startsWith('/dsh-session-manager/file?')) return new Response('hello', { status: 200 })
      throw new Error(`unexpected fetch: ${url}`)
    },
    navigator: {},
    window: { getSelection: () => null },
  }
  const { test: internals } = applyPlugin(makeSlots(), {
    react: hooks.React,
    globals,
    services,
    expose: ['VersionDialog'],
  })
  const mount = hooks.mount(internals.VersionDialog, {
    dialog: {
      kind: 'version',
      sessionId: 'session-parent',
      boundary: 7,
      text: 'edited text',
      content: [{ type: 'file', attachment }],
      loadImage: async () => '',
    },
  })
  findNode(mount.getTree(), (node) => hasClass(node, 'sm-choiceHit')).props.onClick()
  await flushAsync(12)

  assert.equal(forkArgs.sessionId, 'session-parent')
  assert.equal(forkArgs.atSeq, 7)
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].sessionId, 'session-child', 'the receipt is staged in the submitted child Session')
  assert.equal(uploads[0].name, 'notes.txt')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, 'session-child')
  assert.deepEqual(JSON.parse(JSON.stringify(prompts[0].parts)), [
    { type: 'file', receiptId: 'receipt-for-session-child' },
    { type: 'text', text: 'edited text' },
  ])
  assert.deepEqual(opened, ['session-child'])
  assert.equal(archives.length, 1)
  assert.equal(archives[0].sessionId, 'session-parent')
})

test('new quote payloads live in per-reference keys and never evict legacy draft quotes', () => {
  const store = new Map()
  let source
  const triggers = {
    registerSource(registered) {
      source = registered
      return () => {}
    },
  }
  const legacy = '<chat_selection>\nlegacy payload\n</chat_selection>'
  store.set('dsh.session-manager.quotes.v1', JSON.stringify({ 'old-ref': legacy }))
  const { test: internals } = applyPlugin(makeSlots(), {
    store,
    triggers,
    expose: ['putQuote', 'quoteTextOf'],
  })

  assert.equal(internals.putQuote('new-ref', '<chat_selection>\nnew payload\n</chat_selection>'), true)
  for (let index = 0; index < 140; index += 1) assert.equal(internals.putQuote(`ref-${index}`, `payload-${index}`), true)
  assert.equal(internals.quoteTextOf('new-ref'), '<chat_selection>\nnew payload\n</chat_selection>')
  assert.equal(internals.quoteTextOf('ref-0'), 'payload-0')
  assert.equal(source.codec.clipboardText('old-ref'), legacy)
  assert.equal(store.get('dsh.session-manager.quote.v1:ref-0'), 'payload-0')
  assert.equal(store.get('dsh.session-manager.quotes.v1'), JSON.stringify({ 'old-ref': legacy }))

  const failingStorage = {
    getItem: () => null,
    setItem: () => { throw new Error('QuotaExceededError') },
  }
  const second = applyPlugin(makeSlots(), {
    globals: { localStorage: failingStorage },
    expose: ['putQuote'],
  })
  assert.equal(second.test.putQuote('cannot-store', 'payload'), false)
})

test('quota cleanup reclaims unreferenced quote entries but preserves persisted draft refs', () => {
  const map = new Map()
  const limit = 6
  const storage = {
    get length() { return map.size },
    key(index) { return [...map.keys()][index] ?? null },
    getItem(key) { return map.has(key) ? map.get(key) : null },
    setItem(key, value) {
      if (!map.has(key) && map.size >= limit) throw new Error('QuotaExceededError')
      map.set(key, String(value))
    },
    removeItem(key) { map.delete(key) },
  }
  const { test: internals } = applyPlugin(makeSlots(), {
    globals: { localStorage: storage },
    expose: ['putQuote', 'quoteTextOf'],
  })
  const legacy = '<chat_selection>\nlegacy payload\n</chat_selection>'
  map.set('dsh.session-manager.quotes.v1', JSON.stringify({ 'legacy-ref': legacy }))
  const draftKey = 'dsh.conversation.session-a'
  const draftValue = JSON.stringify({ draft: { text: 'kept', references: [{ source: 'session-quote', ref: 'live-ref' }] } })
  map.set(draftKey, draftValue)
  assert.equal(internals.putQuote('live-ref', 'LIVE_PAYLOAD'), true)
  assert.equal(internals.putQuote('stale-1', 'STALE_1'), true)
  assert.equal(internals.putQuote('stale-2', 'STALE_2'), true)
  assert.equal(internals.putQuote('stale-3', 'STALE_3'), true)
  assert.equal(map.size, limit, 'the mocked quota is full')

  // The write fails, GC removes only unreferenced v2 entries, then the retry succeeds.
  assert.equal(internals.putQuote('trigger-new', 'NEW_PAYLOAD'), true)
  assert.equal(internals.quoteTextOf('trigger-new'), 'NEW_PAYLOAD')
  assert.equal(internals.quoteTextOf('live-ref'), 'LIVE_PAYLOAD')
  assert.equal(internals.quoteTextOf('legacy-ref'), legacy)
  assert.equal(map.has('dsh.session-manager.quote.v1:stale-1'), false)
  assert.equal(map.has('dsh.session-manager.quote.v1:stale-2'), false)
  assert.equal(map.has('dsh.session-manager.quote.v1:stale-3'), false)
  assert.equal(map.get(draftKey), draftValue)
  assert.throws(() => internals.quoteTextOf('stale-1'), /quoteExpired/u)
})
