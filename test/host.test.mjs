import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, test } from 'node:test'

import { apply } from '../index.js'

const SESSION_A = 'session-11111111-1111-4111-8111-111111111111'
const SESSION_B = 'session-22222222-2222-4222-8222-222222222222'
const SESSION_OTHER = 'session-33333333-3333-4333-8333-333333333333'

const homes = []
const originalDshHome = process.env.DSH_HOME

afterEach(async () => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

async function makeHome() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-manager-test-'))
  const home = join(root, 'home')
  await mkdir(home, { recursive: true })
  homes.push(root)
  return home
}

async function makeSession(home, id, { cache = true } = {}) {
  for (const project of ['--D-project-one--', '--D-project-two--']) {
    const dir = join(home, 'sessions', project, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), `log-${project}`, 'utf8')
  }
  if (cache) {
    const file = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '{}', 'utf8')
  }
}

async function fileExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Simulate the DSH 0.4 workspace registry's permanent-delete surface:
 * `deleteSession` removes stored logs, Workspace accounting, archive and pin
 * refs, and returns every deleted member (root first). `live` models a member
 * whose Agent handle still owns the write lock.
 */
function makeRegistry(home, state, { live = new Set(), failWith, descendants = new Map() } = {}) {
  const calls = { delete: 0, archive: 0, unarchive: 0, stopActivity: [] }
  return {
    calls,
    service: {
      get archivedSessionIds() { return [...state.archived] },
      async deleteSession(id) {
        calls.delete += 1
        if (failWith) throw failWith
        if (live.has(id)) {
          const error = new Error(`session '${id}' is already owned`)
          error.name = 'SessionAlreadyOwnedError'
          throw error
        }
        let found = state.archived.has(id) || state.members.has(id)
        const root = join(home, 'sessions')
        let projects = []
        try {
          projects = await readdir(root, { withFileTypes: true })
        } catch {
          // No session tree at all: rely on the in-memory registry state.
        }
        for (const project of projects) {
          if (!project.isDirectory()) continue
          const dir = join(root, project.name, id)
          if (await fileExists(dir)) {
            found = true
            await rm(dir, { recursive: true, force: true })
          }
        }
        if (!found) {
          const error = new Error(`cannot delete session '${id}': no such session`)
          error.name = 'WorkspaceUnknownSessionError'
          throw error
        }
        const deleted = [id, ...(descendants.get(id) ?? [])]
        for (const member of deleted) {
          state.members.delete(member)
          state.archived.delete(member)
        }
        return deleted
      },
      async archiveSession(id, options = {}) {
        calls.archive += 1
        calls.stopActivity.push(options.stopActivity === true)
        state.archived.add(id)
      },
      async unarchiveSession(id) {
        calls.unarchive += 1
        state.archived.delete(id)
      },
    },
  }
}

function makeContext(service, liveAgents = new Map(), extras = {}) {
  const routes = new Map()
  const cancelCalls = []
  const listeners = new Map()
  const webServer = { register(route) { routes.set(route.path, route); return () => {} } }
  const ctx = {
    logger: { info() {}, warn() {} },
    webServer,
    inject(_deps, callback) { callback(ctx) },
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    get(name) {
      if (name === 'webServer') return webServer
      if (name === 'workspaceRegistry') return service
      if (name === 'agents') {
        return {
          get(id) { return liveAgents.get(id) },
          cancel(id, cause) { cancelCalls.push([id, cause]) },
        }
      }
      if (name === 'sessions') return extras.sessions ?? { get() { return undefined }, list() { return [] } }
      if (name === 'llm') return extras.llm
      if (name === 'agentDefaultModel') return extras.defaultModel
      if (name === 'sessionPersistence') return extras.sessionPersistence
      if (name === 'attachments') return extras.attachments
      return undefined
    },
  }
  apply(ctx)
  return { routes, cancelCalls, listeners }
}

async function post(routes, path, body) {
  const route = routes.get(path)
  assert.ok(route, `route ${path} is registered`)
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  const req = Readable.from([Buffer.from(payload, 'utf8')])
  req.method = 'POST'
  req.url = path
  req.headers = { 'content-type': 'application/json' }
  return await new Promise((resolve, reject) => {
    let status = 0
    let payload = ''
    const res = {
      headersSent: false,
      setHeader() {},
      writeHead(code) { status = code; this.headersSent = true },
      write(chunk) { payload += String(chunk) },
      on() {},
      writableEnded: false,
      end(chunk) {
        if (chunk !== undefined) payload += String(chunk)
        this.writableEnded = true
        try { resolve({ status, text: payload, body: JSON.parse(payload) }) } catch {
          resolve({ status, text: payload, body: payload })
        }
      },
    }
    route.handler(req, res)
  })
}

async function waitFor(predicate, { timeout = 4000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await predicate()) return
    if (Date.now() >= deadline) throw new Error('timed out waiting for the expected state')
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

test('a cold session is deleted through workspaceRegistry.deleteSession and its cache is removed', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  await makeSession(home, SESSION_A)
  const state = { archived: new Set(), members: new Set([SESSION_A, SESSION_OTHER]) }
  const { calls, service } = makeRegistry(home, state)
  const { routes } = makeContext(service)

  const response = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.deferred, false)
  assert.deepEqual(response.body.deleted, [SESSION_A])
  assert.deepEqual(response.body.removed, [join(home, 'storages', 'session_projcache', 'sessions', `${SESSION_A}.json`)])
  assert.equal(calls.delete, 1)
  assert.equal(calls.archive, 0)
  assert.deepEqual([...state.members], [SESSION_OTHER])
  assert.deepEqual([...state.archived], [])
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-one--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-two--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${SESSION_A}.json`), 'utf8'))

  // A repeated request is an honest not-found, never a destructive second pass.
  const repeated = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(repeated.status, 404)
  assert.equal(repeated.body.ok, false)
})

test('a failed registry deletion is reported without archiving or queueing anything', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  await makeSession(home, SESSION_A)
  const state = { archived: new Set(), members: new Set([SESSION_A]) }
  const failure = new Error('simulated delete failure')
  failure.name = 'WorkspaceSessionDeleteFailedError'
  const { service } = makeRegistry(home, state, { failWith: failure })
  const { routes } = makeContext(service)

  const response = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(response.status, 500)
  assert.equal(response.body.ok, false)
  assert.match(response.body.error, /simulated delete failure/u)
  assert.deepEqual([...state.members], [SESSION_A])
  assert.deepEqual([...state.archived], [])
  await assert.rejects(readFile(join(home, 'session-manager-delete-pending.json'), 'utf8'))
  const one = await readFile(join(home, 'sessions', '--D-project-one--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8')
  const two = await readFile(join(home, 'sessions', '--D-project-two--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8')
  assert.equal(one, 'log---D-project-one--')
  assert.equal(two, 'log---D-project-two--')
  assert.equal(await readFile(join(home, 'storages', 'session_projcache', 'sessions', `${SESSION_A}.json`), 'utf8'), '{}')
})

test('delete reports unavailable instead of falling back to unsafe filesystem writes', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  await makeSession(home, SESSION_A)
  const legacyRegistry = {
    get archivedSessionIds() { return [] },
    async archiveSession() {},
  }
  const { routes } = makeContext(legacyRegistry)

  const response = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(response.status, 503)
  assert.equal(response.body.ok, false)
  assert.match(response.body.error, /workspaceRegistry\.deleteSession/u)
  assert.equal(await readFile(join(home, 'sessions', '--D-project-one--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'), 'log---D-project-one--')
})

test('a deleted Session also removes the projection caches of its descendant Sessions', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  await makeSession(home, SESSION_A)
  const child = 'session-55555555-5555-4555-8555-555555555555'
  await makeSession(home, child)
  const state = { archived: new Set(), members: new Set([SESSION_A, child, SESSION_OTHER]) }
  const { service } = makeRegistry(home, state, { descendants: new Map([[SESSION_A, [child]]]) })
  const { routes } = makeContext(service)

  const response = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(response.status, 200)
  assert.equal(response.body.deferred, false)
  assert.deepEqual(response.body.deleted, [SESSION_A, child])
  assert.deepEqual(new Set(response.body.removed), new Set([
    join(home, 'storages', 'session_projcache', 'sessions', `${SESSION_A}.json`),
    join(home, 'storages', 'session_projcache', 'sessions', `${child}.json`),
  ]))
  assert.deepEqual([...state.members], [SESSION_OTHER])
  for (const id of [SESSION_A, child]) {
    await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), 'utf8'))
  }
})

test('workspace/session-deleted cleans projection caches of every member already gone', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const child = 'session-66666666-6666-4666-8666-666666666666'
  await makeSession(home, SESSION_A)
  await makeSession(home, child)
  const state = { archived: new Set(), members: new Set([SESSION_A, child]) }
  const { listeners } = makeContext(makeRegistry(home, state).service)
  const announce = listeners.get('workspace/session-deleted')
  assert.equal(typeof announce, 'function')

  // DSH announces the members it already removed even if the root later fails.
  announce({ sessionIds: [SESSION_A, child] })
  await waitFor(async () => !(await fileExists(join(home, 'storages', 'session_projcache', 'sessions', `${SESSION_A}.json`)))
    && !(await fileExists(join(home, 'storages', 'session_projcache', 'sessions', `${child}.json`))))
  assert.equal(await readFile(join(home, 'sessions', '--D-project-one--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'), 'log---D-project-one--')
  assert.equal(await readFile(join(home, 'sessions', '--D-project-one--', child, 'session.v4.jsonl.zstd'), 'utf8'), 'log---D-project-one--')
})

test('a corrupt pending-delete ledger is left untouched and loses no queued work', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const ledger = join(home, 'session-manager-delete-pending.json')
  const corrupt = '{not json'
  await writeFile(ledger, corrupt, 'utf8')
  const state = { archived: new Set(), members: new Set() }
  const liveAgents = new Map([[SESSION_A, { cancel() {} }]])
  const { service } = makeRegistry(home, state, { live: new Set([SESSION_A]) })
  const { routes } = makeContext(service, liveAgents)

  const failed = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(failed.status, 500)
  assert.match(failed.body.error, /待删除队列/)
  assert.equal(await readFile(ledger, 'utf8'), corrupt)
  assert.deepEqual([...state.archived], [])

  // A cold delete does not need the ledger, so it still succeeds; cleaning up
  // the corrupt ledger afterwards is best-effort and must not break it.
  await makeSession(home, SESSION_B)
  const cold = await post(routes, '/dsh-session-manager/delete', { sessionId: SESSION_B })
  assert.equal(cold.status, 200)
  assert.equal(cold.body.ok, true)
  assert.equal(await readFile(ledger, 'utf8'), corrupt)
})

test('ungrouped legacy and imported session ids can be deleted (not only session-<uuid>)', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  // Older DSH logs use a bare UUID; StudyMate-created QA sessions use a
  // different prefix. Neither matches `session-<uuid>` and neither belongs to
  // a registered workspace — those are the rows shown under "未分组".
  const legacyId = '0015cc7b-0fb4-44ff-a5f4-cac6c40030a4'
  const importedId = 'studymate-qa-8609f0f8-e468-4d09-9465-74d7fdbea705'
  const state = { archived: new Set([importedId]), members: new Set() }
  const { calls, service } = makeRegistry(home, state)
  for (const id of [legacyId, importedId]) {
    await makeSession(home, id)
    const cache = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
    await mkdir(dirname(cache), { recursive: true })
    await writeFile(cache, '{}', 'utf8')
  }
  const { routes } = makeContext(service)

  const legacy = await post(routes, '/dsh-session-manager/delete', { sessionId: legacyId })
  assert.equal(legacy.status, 200)
  assert.equal(legacy.body.ok, true)
  assert.equal(legacy.body.deferred, false)
  assert.deepEqual(legacy.body.deleted, [legacyId])
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-one--', legacyId, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${legacyId}.json`), 'utf8'))

  const imported = await post(routes, '/dsh-session-manager/delete', { sessionId: importedId })
  assert.equal(imported.status, 200)
  assert.equal(imported.body.ok, true)
  assert.equal(imported.body.deferred, false)
  assert.deepEqual([...state.archived], [])
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-one--', importedId, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${importedId}.json`), 'utf8'))
  assert.equal(calls.delete, 2)
  assert.equal(calls.archive, 0)
})

test('a live imported session is queued under its own id and finished on the next start', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const importedId = 'studymate-qa-17423904-43ee-4b70-8726-8d796fd171c1'
  await makeSession(home, importedId)
  const state = { archived: new Set(), members: new Set([importedId]) }
  const first = makeRegistry(home, state, { live: new Set([importedId]) })
  const firstContext = makeContext(first.service, new Map([[importedId, { cancel() {} }]]))

  const response = await post(firstContext.routes, '/dsh-session-manager/delete', { sessionId: importedId })
  assert.equal(response.status, 200)
  assert.equal(response.body.deferred, true)
  assert.deepEqual(JSON.parse(await readFile(join(home, 'session-manager-delete-pending.json'), 'utf8')), [importedId])
  assert.equal(await readFile(join(home, 'sessions', '--D-project-one--', importedId, 'session.v4.jsonl.zstd'), 'utf8'), 'log---D-project-one--')

  // Next start: the sweep accepts the imported id and deletes it.
  const second = makeRegistry(home, state)
  makeContext(second.service, new Map())
  await waitFor(async () => {
    const ledger = JSON.parse(await readFile(join(home, 'session-manager-delete-pending.json'), 'utf8'))
    return ledger.length === 0
  })
  assert.equal(second.calls.delete, 1)
  assert.deepEqual([...state.members], [])
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-one--', importedId, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${importedId}.json`), 'utf8'))
})

test('delete rejects ids that are not a single path-safe segment', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const state = { archived: new Set(), members: new Set() }
  const { calls, service } = makeRegistry(home, state)
  const { routes } = makeContext(service)
  // A real sibling directory a traversal could try to remove.
  const outside = join(home, 'sessions', '--D-project-one--', 'outside')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'keep.txt'), 'keep', 'utf8')
  for (const sessionId of [
    '../outside', 'a/b', 'a\\b', '..', '.', '', ' has space',
    'x'.repeat(129), 'trailing.', '..\\outside', 'C:\\temp', null, 42,
  ]) {
    const response = await post(routes, '/dsh-session-manager/delete', { sessionId })
    assert.equal(response.status, 400, `rejects ${JSON.stringify(sessionId)}`)
    assert.equal(response.body.ok, false)
  }
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep')
  assert.deepEqual([...state.archived], [])
  assert.equal(calls.delete, 0)
  assert.equal((await readFile(join(home, 'sessions', '--D-project-one--', 'outside', 'keep.txt'), 'utf8')), 'keep')
})

test('a live session is queued, and the next startup finishes its physical deletion', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  await makeSession(home, SESSION_A)
  const state = { archived: new Set(), members: new Set([SESSION_A, SESSION_OTHER]) }
  const first = makeRegistry(home, state, { live: new Set([SESSION_A]) })
  const liveAgents = new Map([[SESSION_A, { cancel() {} }]])
  const firstContext = makeContext(first.service, liveAgents)
  let cancelledWith = null
  liveAgents.set(SESSION_A, { cancel(cause) { cancelledWith = cause } })

  const response = await post(firstContext.routes, '/dsh-session-manager/delete', { sessionId: SESSION_A })
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.deferred, true)
  assert.deepEqual([...state.archived], [SESSION_A])
  assert.deepEqual([...state.members], [SESSION_A, SESSION_OTHER])
  assert.equal(first.calls.stopActivity[0], true)
  assert.deepEqual(cancelledWith, { kind: 'user' })
  assert.equal(await readFile(join(home, 'sessions', '--D-project-one--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'), 'log---D-project-one--')
  assert.deepEqual(JSON.parse(await readFile(join(home, 'session-manager-delete-pending.json'), 'utf8')), [SESSION_A])

  // Same durable workspace state, fresh Host with no live AgentHandle: this is
  // the next dsh process. Its apply() starts the pending-delete sweep.
  const second = makeRegistry(home, state)
  makeContext(second.service, new Map())
  await waitFor(async () => {
    const ledger = JSON.parse(await readFile(join(home, 'session-manager-delete-pending.json'), 'utf8'))
    return ledger.length === 0
  })
  assert.deepEqual([...state.members], [SESSION_OTHER])
  assert.deepEqual([...state.archived], [])
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-one--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-two--', SESSION_A, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${SESSION_A}.json`), 'utf8'))
  assert.equal(second.calls.delete, 1)
})

test('legacy scratch cleanup removes only ledgered temp sessions and the old scratch routes are gone', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  await makeSession(home, SESSION_B, { cache: true })
  const state = { archived: new Set(), members: new Set([SESSION_B]) }
  const { service } = makeRegistry(home, state)
  const scratchId = 'session-44444444-4444-4444-8444-444444444444'
  await makeSession(home, scratchId, { cache: true })
  await writeFile(join(home, 'session-manager-scratch.json'), JSON.stringify([scratchId]), 'utf8')
  const { routes } = makeContext(service)
  await waitFor(async () => {
    const ledger = JSON.parse(await readFile(join(home, 'session-manager-scratch.json'), 'utf8'))
    return ledger.length === 0
  })
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-one--', scratchId, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'sessions', '--D-project-two--', scratchId, 'session.v4.jsonl.zstd'), 'utf8'))
  await assert.rejects(readFile(join(home, 'storages', 'session_projcache', 'sessions', `${scratchId}.json`), 'utf8'))
  // The unrelated real session was not in the plugin ledger and stays untouched.
  assert.equal(await readFile(join(home, 'sessions', '--D-project-one--', SESSION_B, 'session.v4.jsonl.zstd'), 'utf8'), 'log---D-project-one--')
  assert.equal(routes.has('/dsh-session-manager/scratch-open'), false)
  assert.equal(routes.has('/dsh-session-manager/scratch-close'), false)
  assert.equal(routes.has('/dsh-session-manager/scratch-ask'), false)
  assert.equal(routes.has('/dsh-session-manager/scratch-cancel'), false)
})

test('startup sweeps old plugin trash but keeps directories marked for manual recovery', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const trash = join(home, 'session-manager-trash')
  const garbage = join(trash, 'delete-old-garbage')
  const recovery = join(trash, 'delete-old-recovery')
  await mkdir(garbage, { recursive: true })
  await mkdir(recovery, { recursive: true })
  await writeFile(join(garbage, 'leftover.txt'), 'derived garbage', 'utf8')
  await writeFile(join(recovery, 'RECOVERY.txt'), 'manual recovery copy', 'utf8')
  await writeFile(join(recovery, 'log.txt'), 'only copy', 'utf8')
  const state = { archived: new Set(), members: new Set() }
  makeContext(makeRegistry(home, state).service)

  await waitFor(async () => !(await fileExists(garbage)))
  assert.equal(await readFile(join(recovery, 'log.txt'), 'utf8'), 'only copy')
  assert.match(await readFile(join(recovery, 'RECOVERY.txt'), 'utf8'), /manual recovery copy/u)
})

test('side-ask streams live transcript context, drops injected context, skips duplicate quote context, and passes no tools', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const events = [
    { type: 'user/message', seq: 1, time: 1, data: { role: 'user', id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '主对话里的真实提问' }] } },
    { type: 'user/message', seq: 2, time: 2, data: { role: 'user', id: 'u2', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'INJECTED_RUNTIME_SECRET' }] } },
    { type: 'assistant/message', seq: 3, time: 3, data: { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'test' }, content: [{ type: 'text', text: '主对话里的真实回答，包含被选择的那句话。' }] } } },
    // A schedule-fired prompt and an agent-to-agent relay are genuine conversation,
    // unlike the runtime context above.
    { type: 'user/message', seq: 4, time: 4, data: { role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: 'SCHEDULE_REMINDER_TEXT' }] } },
    { type: 'user/message', seq: 5, time: 5, data: { role: 'user', source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'text', text: 'AGENT_RELAY_TEXT' }] } },
    { type: 'user/message', seq: 6, time: 6, data: { role: 'user', source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'USER_ANSWER_TEXT' }] } },
    { type: 'user/message', seq: 7, time: 7, data: { role: 'user', source: { kind: 'goal', form: 'notice', summary: 'goal' }, content: [{ type: 'text', text: 'GOAL_CONTEXT_SECRET' }] } },
    { type: 'turn/end', seq: 8, time: 8, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const sessions = {
    get(id) { return id === SESSION_A ? { ownEvents: () => events } : undefined },
    list() { return [] },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'reasoning-delta', text: 'unused' }
        yield { type: 'text-delta', text: '回答' }
        yield { type: 'text-delta', text: '完毕' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'fake', model: 'test', reasoningEffort: 'low' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    quote: '被选择的那句话',
    quoteSource: '第 1 轮 · 回答',
    question: '这句话是什么意思？',
    thread: [{ role: 'user', text: '上一问' }, { role: 'assistant', text: '上一答' }],
  })
  assert.equal(response.status, 200)
  const frames = response.text.trim().split('\n').map((line) => JSON.parse(line))
  // Adjacent text deltas coalesce into one frame; reasoning and text keep order.
  assert.deepEqual(frames.map((frame) => frame.t), ['r', 'x'])
  assert.equal(frames[0].d, 'unused')
  assert.equal(frames.filter((frame) => frame.t === 'x').map((frame) => frame.d).join(''), '回答完毕')
  assert.deepEqual(captured.messages.map((message) => message.role), ['user', 'assistant', 'user'])
  assert.equal(captured.messages[1].source.kind, 'model')
  assert.equal(typeof captured.messages[1].id, 'string')
  assert.ok(captured.messages[1].id.length > 0)
  assert.equal(captured.provider, 'fake')
  assert.equal(captured.model, 'test')
  assert.equal(captured.reasoningEffort, 'low')
  assert.equal('tools' in captured, false)
  const prompt = captured.messages.at(-1).content[0].text
  assert.match(prompt, /主对话里的真实提问/u)
  assert.match(prompt, /主对话里的真实回答/u)
  assert.doesNotMatch(prompt, /INJECTED_RUNTIME_SECRET/u)
  assert.match(prompt, /SCHEDULE_REMINDER_TEXT/u)
  assert.match(prompt, /AGENT_RELAY_TEXT/u)
  assert.match(prompt, /USER_ANSWER_TEXT/u)
  assert.doesNotMatch(prompt, /GOAL_CONTEXT_SECRET/u)
  // The quote already sits in the digest; its neighbourhood must not be sent again.
  assert.doesNotMatch(prompt, /含被引用的文字/u)
  assert.match(prompt, /「被选择的那句话」/u)
  assert.match(prompt, /被选择的那句话/u)
  const allMessages = captured.messages.map((message) => message.content[0].text).join('\n')
  assert.match(allMessages, /上一问/u)
  assert.match(allMessages, /上一答/u)
  await assert.rejects(readFile(join(home, 'session-manager-scratch.json'), 'utf8'))
  assert.equal(routes.has('/dsh-session-manager/scratch-open'), false)

  // Mid-stream model failures arrive as a structured error frame, not as answer text.
  llm.stream = () => (async function* () {
    yield { type: 'text-delta', text: '部分' }
    yield { type: 'finish', reason: { kind: 'error', failure: { message: '额度不足' } } }
  })()
  const failed = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '继续',
    quote: '',
    quoteSource: '',
    thread: [],
  })
  const failedFrames = failed.text.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(failedFrames.map((frame) => frame.t), ['x', 'e'])
  assert.equal(failedFrames[1].d, '模型返回错误：额度不足')

  // A max-tokens finish is a truncation, not a complete answer.
  llm.stream = () => (async function* () {
    yield { type: 'text-delta', text: '被截断的回答' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })()
  const truncated = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '长一点',
    quote: '',
    quoteSource: '',
    thread: [],
  })
  const truncatedFrames = truncated.text.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(truncatedFrames.map((frame) => frame.t), ['x', 'e'])
  assert.match(truncatedFrames[1].d, /输出上限/u)

  // An abort the client did not ask for must be reported, not shown as complete.
  llm.stream = () => (async function* () {
    yield { type: 'text-delta', text: '半截' }
    yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '连接中断' } } }
  })()
  const aborted = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '继续',
    quote: '',
    quoteSource: '',
    thread: [],
  })
  const abortedFrames = aborted.text.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(abortedFrames.map((frame) => frame.t), ['x', 'e'])
  assert.match(abortedFrames[1].d, /被中止/u)
})

test('side-ask includes the currently running turn and its completed steps', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 3 } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CURRENT_MAIN_QUESTION' }] } },
    { type: 'assistant/message', seq: 3, data: { turn: 3, step: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'test' }, content: [{ type: 'text', text: 'COMPLETED_STEP_TEXT' }] } } },
    { type: 'step/end', seq: 4, data: { turn: 3, step: 1 } },
    // Still running: no turn/end has been appended yet.
  ]
  const sessions = {
    get(id) { return id === SESSION_A ? { ownEvents: () => events } : undefined },
    list() { return [] },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'fake', model: 'test' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    quote: '',
    quoteSource: '',
    question: '主对话现在做到哪了？',
    thread: [],
  })
  assert.equal(response.status, 200)
  const prompt = captured.messages.at(-1).content[0].text
  assert.match(prompt, /CURRENT_MAIN_QUESTION/u)
  assert.match(prompt, /COMPLETED_STEP_TEXT/u)
})

test('request-body failures answer 400 for bad JSON and 413 for an oversized body', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service)

  const badJson = await post(routes, '/dsh-session-manager/delete', '{not json')
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.ok, false)

  const tooLarge = await post(routes, '/dsh-session-manager/delete', JSON.stringify({
    sessionId: SESSION_A,
    padding: 'x'.repeat(4_500_000),
  }))
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.body.ok, false)
  assert.deepEqual([...state.archived], [])
})

test('file route streams bytes and tears the response down when a mid-stream read fails', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const state = { archived: new Set(), members: new Set() }
  const attachments = {
    readFileStream() {
      return (async function* () {
        yield Buffer.from('abc')
        throw new Error('disk gone')
      })()
    },
  }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { attachments })
  const route = routes.get('/dsh-session-manager/file')
  assert.ok(route)
  const attachmentId = `sha256:${'a'.repeat(64)}`
  const req = Readable.from([])
  req.method = 'GET'
  req.url = `/dsh-session-manager/file?attachmentId=${encodeURIComponent(attachmentId)}&name=f.txt&bytes=3`
  const result = await new Promise((resolve) => {
    const res = {
      statusCode: 0,
      headers: {},
      headersSent: false,
      body: '',
      setHeader(key, value) { this.headers[key] = value },
      write(chunk) {
        this.headersSent = true
        this.body += chunk.toString()
      },
      end() { resolve({ status: this.statusCode, headers: this.headers, body: this.body, destroyed: false }) },
      destroy(error) {
        this.headersSent = true
        resolve({ status: this.statusCode, headers: this.headers, body: this.body, destroyed: true, error })
      },
      on() {},
    }
    route.handler(req, res)
  })
  assert.equal(result.status, 200)
  assert.equal(result.body, 'abc')
  assert.equal(result.destroyed, true)
  assert.match(String(result.error?.message ?? ''), /disk gone/u)
  assert.equal(result.headers['content-type'], 'application/octet-stream')
})

test('side-ask keeps inherited parent context on a live forked session', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  // A fork's log starts with the parent's inherited events (seq 0..2), then
  // the child's own turns (seq 3..5). `surface.nodes` covers both, while
  // `ownEvents()` would only return the child tail.
  const events = [
    { type: 'user/message', seq: 0, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '父会话里的提问 INHERITED_Q' }] } },
    { type: 'assistant/message', seq: 1, surfaceOp: 'append', data: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'test' }, content: [{ type: 'text', text: '父会话里的回答 INHERITED_A' }] } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'user/message', seq: 3, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '分支后的新提问 CHILD_Q' }] } },
    { type: 'assistant/message', seq: 4, surfaceOp: 'append', data: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'test' }, content: [{ type: 'text', text: '分支后的新回答 CHILD_A' }] } },
    { type: 'turn/end', seq: 5, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const childOwn = events.slice(3)
  const sessions = {
    get(id) {
      if (id !== SESSION_A) return undefined
      return {
        ownEvents: () => childOwn,
        readEvents: async () => events,
        surface: { nodes: [0, 1, 3, 4] },
      }
    },
    list() { return [] },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: '好' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'fake', model: 'test' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '继续解释',
    thread: [],
  })
  assert.equal(response.status, 200)
  const prompt = captured.messages.at(-1).content[0].text
  assert.match(prompt, /INHERITED_Q/u)
  assert.match(prompt, /INHERITED_A/u)
  assert.match(prompt, /CHILD_Q/u)
  assert.match(prompt, /CHILD_A/u)
})

test('side-ask folds a cold compacted log: checkpoint + later turns, not the raw pre-compaction log', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const events = [
    { type: 'user/message', seq: 0, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'OLD_RAW_QUESTION' }] } },
    { type: 'assistant/message', seq: 1, surfaceOp: 'append', data: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'test' }, content: [{ type: 'text', text: 'OLD_RAW_ANSWER' }] } },
    { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'user/message',
      seq: 3,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
      data: {
        role: 'user',
        source: { kind: 'compact-checkpoint', compactionId: 'c1' },
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint condensing an earlier span of the conversation.\n\n<compacted-summary>CHECKPOINT_SUMMARY_TEXT</compacted-summary>' }],
      },
    },
    { type: 'user/message', seq: 4, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'POST_COMPACT_QUESTION' }] } },
    { type: 'assistant/message', seq: 5, surfaceOp: 'append', data: { role: 'assistant', source: { kind: 'model', provider: 'fake', model: 'test' }, content: [{ type: 'text', text: 'POST_COMPACT_ANSWER' }] } },
    { type: 'turn/end', seq: 6, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const sessionPersistence = {
    async open(id) {
      assert.equal(id, SESSION_A)
      return {
        async read() { return { events } },
        async close() {},
      }
    },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: '好' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'fake', model: 'test' }) }
  const state = { archived: new Set(), members: new Set() }
  const sessions = { get() { return undefined }, list() { return [] } }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel, sessionPersistence })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    quote: 'OLD_RAW_QUESTION',
    quoteSource: '第 1 轮 · 提问',
    question: '刚才说了什么？',
    thread: [],
  })
  assert.equal(response.status, 200)
  const prompt = captured.messages.at(-1).content[0].text
  const [digestPart] = prompt.split('【引用文字所在的消息（整条消息，仅作上下文）】')
  assert.match(digestPart, /CHECKPOINT_SUMMARY_TEXT/u)
  assert.match(digestPart, /POST_COMPACT_QUESTION/u)
  assert.match(digestPart, /POST_COMPACT_ANSWER/u)
  assert.doesNotMatch(digestPart, /OLD_RAW_QUESTION/u)
  assert.doesNotMatch(digestPart, /OLD_RAW_ANSWER/u)
  assert.doesNotMatch(prompt, /compacted-summary/u)
  // The quote came from a compacted-away message, so its neighbourhood is
  // looked up in the raw event log and travels with the quote after all.
  assert.match(prompt, /含被引用的文字/u)
  assert.match(prompt, /「OLD_RAW_QUESTION」/u)
})

test('side-ask normalizes thread history: trims a leading assistant, merges same-role turns, caps long turns', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: '好' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'fake', model: 'test' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { llm, defaultModel })
  const long = 'L'.repeat(6000)
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '现在呢？',
    thread: [
      { role: 'assistant', text: 'ORPHAN_ASSISTANT' },
      { role: 'user', text: 'u1' },
      { role: 'assistant', text: 'a1' },
      { role: 'user', text: 'u2' },
      { role: 'assistant', text: '' },
      { role: 'user', text: `u3 ${long}` },
    ],
  })
  assert.equal(response.status, 200)
  const roles = captured.messages.map((message) => message.role)
  assert.deepEqual(roles, ['user', 'assistant', 'user'])
  assert.equal(captured.messages[0].content[0].text, 'u1')
  assert.equal(captured.messages[1].content[0].text, 'a1')
  const last = captured.messages[2].content[0].text
  assert.match(last, /^u2\n\nu3 L/u)
  assert.match(last, /（已截断）/u)
  assert.match(last, /【追问】\n现在呢？/u)
  assert.doesNotMatch(JSON.stringify(captured.messages), /ORPHAN_ASSISTANT/u)
  // The 6,000-char turn was clipped before it was merged into the history.
  assert.ok(last.length < 10_000, `last user turn stays bounded (${last.length})`)
})

test('side-ask aborts a silent model stream at the idle timeout and reports it', async (t) => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let aborted = false
  const llm = {
    stream(options) {
      return (async function* () {
        yield { type: 'text-delta', text: '开头' }
        await new Promise((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            aborted = true
            reject(new Error('aborted'))
          }, { once: true })
        })
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'fake', model: 'test' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { llm, defaultModel })
  const pending = post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '在吗',
    thread: [],
  })
  // Let the handler start the stream, emit its first chunk and arm the timer.
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(120_000)
  const response = await pending
  assert.equal(response.status, 200)
  const frames = response.text.trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(frames[0].t, 'x')
  assert.equal(frames[0].d, '开头')
  assert.equal(frames.at(-1).t, 'e')
  assert.match(frames.at(-1).d, /没有响应/u)
  assert.equal(aborted, true)
})

test('side-ask follows the session\'s latest model selection over the global default', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const events = [
    { type: 'model/selection', seq: 1, data: { provider: 'first', model: 'one' } },
    { type: 'user/message', seq: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    { type: 'model/selection', seq: 3, data: { provider: 'switched', model: 'two', reasoningEffort: 'high' } },
    { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const sessions = {
    get(id) { return id === SESSION_A ? { ownEvents: () => events } : undefined },
    list() { return [] },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'global', model: 'default' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '哪条模型？',
    thread: [],
  })
  assert.equal(response.status, 200)
  assert.equal(captured.provider, 'switched')
  assert.equal(captured.model, 'two')
  assert.equal(captured.reasoningEffort, 'high')
})

test('side-ask falls back to the session\'s latest request route before the global default', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const events = [
    { type: 'request/header', seq: 1, data: { header: { config: { provider: 'first', model: 'one', reasoningEffort: 'low' } } } },
    { type: 'request/context', seq: 2, data: { provider: 'first', model: 'one' } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'request/header', seq: 4, data: { header: { config: { provider: 'actual', model: 'two', reasoningEffort: 'medium' } } } },
    { type: 'request/context', seq: 5, data: { provider: 'actual', model: 'two' } },
  ]
  const sessions = {
    get(id) { return id === SESSION_A ? { ownEvents: () => events } : undefined },
    list() { return [] },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'global', model: 'default' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '继续用哪个模型？',
    thread: [],
  })
  assert.equal(response.status, 200)
  assert.equal(captured.provider, 'actual')
  assert.equal(captured.model, 'two')
  assert.equal(captured.reasoningEffort, 'medium')
})

test('side-ask does not resurrect a stale reasoning effort when a route returns to defaults', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const route = (provider, model, reasoningEffort) => ({
    provider,
    model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  })
  const events = [
    { type: 'request/header', seq: 1, data: { header: { config: route('alpha', 'one', 'high') } } },
    { type: 'request/context', seq: 2, data: route('alpha', 'one') },
    { type: 'request/header', seq: 3, data: { header: { config: route('beta', 'two', 'medium') } } },
    { type: 'request/context', seq: 4, data: route('beta', 'two') },
    // Returning to alpha with provider defaults appends a header without effort.
    { type: 'request/header', seq: 5, data: { header: { config: route('alpha', 'one') } } },
    { type: 'request/context', seq: 6, data: route('alpha', 'one') },
  ]
  const sessions = {
    get(id) { return id === SESSION_A ? { ownEvents: () => events } : undefined },
    list() { return [] },
  }
  let captured
  const llm = {
    stream(options) {
      captured = options
      return (async function* () {
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const defaultModel = { currentSelection: () => ({ provider: 'global', model: 'default' }) }
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service, new Map(), { sessions, llm, defaultModel })
  const response = await post(routes, '/dsh-session-manager/side-ask', {
    sessionId: SESSION_A,
    question: '现在用哪个配置？',
    thread: [],
  })
  assert.equal(response.status, 200)
  assert.equal(captured.provider, 'alpha')
  assert.equal(captured.model, 'one')
  assert.equal('reasoningEffort' in captured, false)
})

test('/info stays a minimal health view without local paths or session ids', async () => {
  const home = await makeHome()
  process.env.DSH_HOME = home
  const state = { archived: new Set(), members: new Set() }
  const { routes } = makeContext(makeRegistry(home, state).service)
  const response = await post(routes, '/dsh-session-manager/info', {})
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal('home' in response.body, false)
  assert.equal('sessionsRoot' in response.body, false)
  assert.equal('liveSessionIds' in response.body, false)
  assert.equal(typeof response.body.hasLlm, 'boolean')
  assert.equal(response.body.hasDeleteApi, true)
  assert.equal(typeof response.body.archivedCount, 'number')
})
