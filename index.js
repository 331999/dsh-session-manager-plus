/**
 * Session Manager Plus — Host half.
 *
 * Two capabilities the shipped Web profile does not provide:
 *   1. permanent deletion of a Session (logs, projection cache, workspace and archive records),
 *   2. a diskless "side question" stream that reads the current conversation as
 *      background and keeps its QA thread only in the browser tab.
 *
 * Both are exposed as same-origin HTTP routes on the browser carrier, because a
 * plain-JS Client plugin cannot declare generated Remote endpoints.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

export const name = 'dsh-session-manager-plus'

const ROUTE_PREFIX = '/dsh-session-manager'
// SessionId is a brand over an opaque string, not a UUID format: new sessions
// use `session-<uuid>`, but older logs use bare UUIDs and importers create ids
// such as `studymate-qa-<uuid>`. Those older/imported sessions are exactly the
// ones that sit under "未分组", so a `session-`-only pattern made every delete
// of an ungrouped row fail with "sessionId 无效". Accept any single path-safe
// segment instead — no separators, no leading dot, no trailing dot/space —
// so the id still cannot escape the storage root it is joined under.
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9_-])?$/u

const SIDE_ASK_SYSTEM = [
  '你是 DeepSeek Harness 会话里的「侧边追问」助手。',
  '用户在主对话中选中了一段文字，想在不打断、也不污染主对话上下文的前提下多问几句。',
  '规则：',
  '1. 只回答被问到的内容：解释、澄清、比较、推导、举例。',
  '2. 不调用、也不建议调用工具；不改动任何文件；不执行命令。',
  '3. 不要复述背景材料，不要寒暄，直接给答案。',
  '4. 用与提问相同的语言回答（默认中文）；可以用 Markdown，但要简洁。',
].join('\n')

/** Abort a side-ask model call that has produced no chunk for this long. */
const SIDE_ASK_IDLE_TIMEOUT_MS = 120_000

/** Session ids are brand strings; reject anything that could escape the storage root. */
function validSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value)
}

/** Harness home: the browser carrier always runs inside a `dsh` launcher process. */
function harnessHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.dsh')
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function readJsonBody(req, limit = 4_000_000) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      const error = new Error('request body too large')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error('request body is not valid JSON')
    error.code = 'BODY_INVALID_JSON'
    throw error
  }
}

/** HTTP status for a failed request-body read (413/400 instead of a blanket 500). */
function bodyErrorStatus(error) {
  if (error?.code === 'BODY_TOO_LARGE') return 413
  if (error?.code === 'BODY_INVALID_JSON') return 400
  return 500
}

function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** Read the durable archive set; absence of the registry is a refusal, never a pass. */
async function archivedSessionIds(home) {
  const text = await readFile(join(home, 'storages', 'workspace.json'), 'utf8')
  const parsed = JSON.parse(text)
  const ids = parsed?.global?.archivedSessionIds
  return Array.isArray(ids) ? ids : []
}

/** Every `sessions/<project-slug>/<SessionId>` directory for one id. */
async function sessionLogDirs(home, sessionId) {
  const root = join(home, 'sessions')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name, sessionId)
    if (await exists(candidate)) dirs.push(candidate)
  }
  return dirs
}

/**
 * One-time migration cleanup for scratch Sessions created by plugin versions
 * before 1.1.0. The current side panel creates no Session at all, so an empty
 * or absent ledger is the steady state. Only ids in this plugin's own ledger
 * are touched.
 */
async function cleanupLegacyScratch(home) {
  const ledger = join(home, 'session-manager-scratch.json')
  let parsed
  try {
    parsed = JSON.parse(await readFile(ledger, 'utf8'))
  } catch {
    return 0
  }
  if (!Array.isArray(parsed)) return 0
  const ids = [...new Set(parsed.filter((id) => typeof id === 'string' && validSessionId(id)))]
  const remaining = []
  for (const id of ids) {
    let complete = true
    for (const dir of await sessionLogDirs(home, id)) {
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        complete = false
      }
    }
    if (!complete) {
      remaining.push(id)
      continue
    }
    const cacheFile = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
    if (await exists(cacheFile)) await rm(cacheFile, { force: true }).catch(() => {})
  }
  if (remaining.length !== ids.length || remaining.length === 0) {
    await writeFile(ledger, JSON.stringify(remaining), 'utf8').catch(() => {})
  }
  return ids.length - remaining.length
}

/**
 * The message payload of a message event.
 *
 * The durable log stores it as `data` itself (`{content, role, id, source}`),
 * while some live surfaces wrap it as `data.message`; accept both.
 */
function eventMessage(event) {
  const data = event?.data
  if (data === null || typeof data !== 'object') return undefined
  const inner = data.message
  if (inner !== null && typeof inner === 'object' && Array.isArray(inner.content)) return inner
  return Array.isArray(data.content) ? data : undefined
}

function messageText(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Classify a message event for background use.
 *
 * User-role events are not all conversation: the Host also injects runtime
 * context, skill catalogs and time snapshots as user messages. Those carry
 * `source.kind` other than `user` and must stay out of the transcript — they
 * are instructions for the main Agent, not things the user said, and their
 * bulk only confuses a side question. Three kinds are genuine conversation:
 * compaction checkpoints (the summary the main model runs on), `schedule`
 * prompts (a user-configured reminder firing) and `agent-message` relays
 * (content another agent addressed to this conversation).
 */
const CONVERSATION_USER_KINDS = new Set(['user', 'schedule', 'agent-message'])

function conversationMessage(event) {
  if (event?.type !== 'user/message' && event?.type !== 'assistant/message') return undefined
  const message = eventMessage(event)
  if (!message) return undefined
  const kind = message?.source?.kind
  if (event.type === 'user/message') {
    const checkpoint = kind === 'compaction-checkpoint' || kind === 'compact-checkpoint'
    if (!checkpoint && kind !== undefined && !CONVERSATION_USER_KINDS.has(kind)) return undefined
    return { message, checkpoint }
  }
  return { message, checkpoint: false }
}

/**
 * Read a Session's whole log, live first, durable log second.
 *
 * The live read is the WHOLE log (fork-inherited prefix included), not
 * `ownEvents()`: `session.surface.nodes` covers the inherited prefix as well,
 * so child-owned events alone would leave every inherited surface node without
 * its event and silently drop the parent context of a live forked session.
 */
async function sessionEvents(ctx, sessionId) {
  const live = ctx.get('sessions')?.get(sessionId)
  if (live) {
    try {
      if (typeof live.readEvents === 'function') return await live.readEvents()
      if (typeof live.snapshotEvents === 'function') return live.snapshotEvents()
      if (typeof live.ownEvents === 'function') return live.ownEvents()
    } catch {
      // fall through to the durable log
    }
  }
  return persistedEvents(ctx, sessionId)
}

/** The whole durable log of one Session (surface node seqs refer to it, not to a live window). */
async function persistedEvents(ctx, sessionId) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return []
  let handle
  try {
    handle = await persistence.open(sessionId, 'read')
    const result = await handle.read()
    return result?.events ?? []
  } catch {
    return []
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** DSH's compaction checkpoint framing, which the panel replaces with its own. */
const CHECKPOINT_PREAMBLE = /^This is an automatically generated checkpoint condensing an earlier span of the conversation[^\n]*\n+/u

/** Event types that occupy DSH's model-visible surface (`SurfaceEventType`). */
const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

/**
 * Replay the model-visible surface order of a durable log using DSH's
 * `surfaceOp` rules: `append` adds the event at the tail; a `replace` swaps the
 * inclusive `[startSeq, endSeq]` span of current nodes for its own node
 * (compaction checkpoints and rewinds do this). Only the seq order is needed
 * here — message interpretation stays in `conversationMessage`.
 */
function surfaceNodeSeqs(events) {
  const nodes = []
  for (const event of events) {
    if (!event || !SURFACE_TYPES.has(event.type)) continue
    const op = event.surfaceOp
    if (op && typeof op === 'object' && op.op === 'replace') {
      const start = nodes.indexOf(op.startSeq)
      const end = nodes.indexOf(op.endSeq)
      if (start >= 0 && end >= start) nodes.splice(start, end - start + 1, event.seq)
      else nodes.push(event.seq)
      continue
    }
    nodes.push(event.seq)
  }
  return nodes
}

/** Unwraps the tags that mean nothing outside their own surface. */
function plainText(text) {
  return String(text ?? '')
    .replace(CHECKPOINT_PREAMBLE, '')
    .replace(/<\/?compacted-summary>/gu, '')
    .replace(/<\/?summary>/gu, '')
    .replace(/<chat_selection\b[^>]*>/gu, '')
    .replace(/<\/chat_selection>/gu, '')
    .trim()
}

/**
 * Background transcript: the conversation exactly as the main model sees it.
 *
 * `session.surface.nodes` is the model-visible sequence, so a conversation that
 * was compacted contributes its checkpoint summary plus the turns after it —
 * the same shape the main conversation runs on, instead of raw pre-compaction
 * logs that the model already dropped.
 */
function surfaceTranscript(session, events, options = {}) {
  const perMessage = options.perMessage ?? 4000
  const total = options.total ?? 100000
  const order = Array.isArray(options.order)
    ? options.order
    : Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null
  const bySeq = new Map()
  for (const event of events) bySeq.set(event.seq, event)
  // Only completed turns belong in the background: the turn being written right
  // now is the question itself, and replaying it twice confuses the answer.
  let closed = Number.POSITIVE_INFINITY
  let lastEnd = Number.NEGATIVE_INFINITY
  for (const event of events) {
    if (event?.type === 'turn/end' && typeof event.seq === 'number') lastEnd = Math.max(lastEnd, event.seq)
  }
  if (lastEnd > Number.NEGATIVE_INFINITY) closed = lastEnd
  const visible = (order === null ? events : order.map((seq) => bySeq.get(seq)).filter(Boolean)).filter(
    (event) => typeof event?.seq !== 'number' || event.seq <= closed,
  )
  const rows = []
  for (const event of visible) {
    const classified = conversationMessage(event)
    if (!classified) continue
    const { message, checkpoint } = classified
    const text = plainText(messageText(message))
    if (text === '') continue
    const body = text.length > perMessage ? `${text.slice(0, perMessage)}…（已截断）` : text
    rows.push(checkpoint ? `【主对话压缩摘要】\n${body}` : `【${event.type === 'user/message' ? '用户' : '助手'}】${body}`)
  }
  let digest = rows.join('\n\n')
  if (digest.length > total) digest = `…${digest.slice(digest.length - total)}`
  return digest
}

/** Whitespace-insensitive form used to locate a quote inside the conversation. */
function squeeze(text) {
  return String(text ?? '').replace(/\s+/gu, '')
}

/**
 * The turns around a quoted passage.
 *
 * A quote reaches the panel as a bare string. When it came from a part of the
 * conversation that was compacted away — or from before this panel's snapshot —
 * the model would see one sentence with no idea what it was talking about, so
 * the two messages on each side travel with it.
 */
function quoteContext(events, quote) {
  const needle = squeeze(quote).slice(0, 60)
  if (needle.length < 4) return ''
  const messages = []
  for (const event of events) {
    const classified = conversationMessage(event)
    if (!classified) continue
    const { message, checkpoint } = classified
    const text = plainText(messageText(message))
    if (text === '') continue
    messages.push({ role: checkpoint ? '主对话压缩摘要' : event.type === 'user/message' ? '用户' : '助手', text })
  }
  const hit = messages.findIndex((row) => squeeze(row.text).includes(needle))
  if (hit < 0) return ''
  const start = Math.max(0, hit - 2)
  const picked = messages.slice(start, hit + 3)
  // The quoted passage outranks the general transcript, so it gets the same
  // generous budget: a long answer that contains the quote arrives whole instead
  // of being clipped after a thousand characters.
  const perRow = 20000
  const total = 100000
  const rows = picked.map((row, index) => {
    const marker = start + index === hit ? '（含被引用的文字）' : ''
    const body = row.text.length > perRow ? `${row.text.slice(0, perRow)}…（已截断）` : row.text
    return `【${row.role}${marker}】${body}`
  })
  let around = rows.join('\n\n')
  if (around.length > total) around = `${around.slice(0, total)}…（已截断）`
  return around
}

/**
 * Look up a Session still loaded in this Host. Its AgentHandle disposer belongs
 * to the Session Controller, so physical removal has to wait for the next dsh
 * start; this plugin archives it now and queues that cleanup durably.
 */
function liveAgent(ctx, sessionId) {
  return ctx.get('agents')?.get?.(sessionId)
}

/** Limits for the QA thread the browser hands back as conversation history. */
const THREAD_TURNS = 12
const THREAD_TURN_CHARS = 4_000
const THREAD_TOTAL_CHARS = 24_000

/**
 * Normalize the client-supplied QA history into alternating user/assistant
 * turns that every provider accepts:
 *  - empty entries are dropped and each entry is capped;
 *  - a leading assistant turn (a tail cut of the QA pair) is dropped;
 *  - consecutive same-role turns are merged — the client drops an empty
 *    assistant bubble on stop/error, which would otherwise leave two user
 *    turns in a row;
 *  - the newest turns win once the total budget is exceeded.
 * @returns {{role: 'user' | 'assistant', text: string}[]}
 */
function normalizeThread(thread) {
  const turns = []
  for (const entry of thread.slice(-THREAD_TURNS)) {
    const role = entry?.role === 'assistant' ? 'assistant' : 'user'
    let text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    if (text === '') continue
    if (text.length > THREAD_TURN_CHARS) text = `${text.slice(0, THREAD_TURN_CHARS)}…（已截断）`
    const last = turns[turns.length - 1]
    if (last && last.role === role) last.text = `${last.text}\n\n${text}`
    else turns.push({ role, text })
  }
  while (turns.length > 0 && turns[0].role === 'assistant') turns.shift()
  let total = turns.reduce((sum, turn) => sum + turn.text.length, 0)
  while (turns.length > 0 && total > THREAD_TOTAL_CHARS) {
    const first = turns[0]
    const overflow = total - THREAD_TOTAL_CHARS
    if (first.text.length <= overflow) {
      total -= first.text.length
      turns.shift()
    } else {
      first.text = `…${first.text.slice(overflow)}`
      total = THREAD_TOTAL_CHARS
    }
  }
  while (turns.length > 0 && turns[0].role === 'assistant') turns.shift()
  return turns
}

/**
 * The route the main conversation last switched to: its latest
 * `model/selection` event (`{ provider, model, reasoningEffort? }`). Undefined
 * when the session never switched — the caller then falls back to the global
 * default, which covers sessions that never recorded a selection.
 */
function sessionModelSelection(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'model/selection') continue
    const data = event.data
    if (!data || typeof data.provider !== 'string' || data.provider === '') continue
    if (typeof data.model !== 'string' || data.model === '') continue
    return {
      provider: data.provider,
      model: data.model,
      ...(typeof data.reasoningEffort === 'string' && data.reasoningEffort !== ''
        ? { reasoningEffort: data.reasoningEffort }
        : {}),
    }
  }
  return undefined
}

export function apply(ctx) {
  ctx.inject(['webServer'], (wctx) => {
    const webServer = wctx.webServer
    if (!webServer) return () => {}
    const disposers = []

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/info`,
        // Diagnostic health view only: no local paths and no session ids.
        handler: (req, res) => {
          void (async () => {
            const home = harnessHome()
            const sessionsRoot = join(home, 'sessions')
            let archived = []
            let archivedError
            try {
              archived = await archivedSessionIds(home)
            } catch (error) {
              archivedError = String(error?.message ?? error)
            }
            const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
            json(res, 200, {
              ok: true,
              sessionsRootExists: await exists(sessionsRoot),
              archivedCount: archived.length,
              archivedError,
              hasLlm: Boolean(ctx.get('llm')),
              hasPersistence: Boolean(ctx.get('sessionPersistence')),
              hasAgents: Boolean(ctx.get('agents')),
              defaultModel: selection ? { provider: selection.provider, model: selection.model } : null,
            })
          })().catch((error) => json(res, bodyErrorStatus(error), { ok: false, error: String(error?.message ?? error) }))
        },
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/delete`,
        handler: (req, res) => {
          void (async () => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' })
            const body = await readJsonBody(req)
            const sessionId = body?.sessionId
            if (!validSessionId(sessionId)) return json(res, 400, { ok: false, error: 'sessionId 无效' })
            const result = await deleteSessionRequest(sessionId)
            return json(res, result.status, result.body)
          })().catch((error) => json(res, bodyErrorStatus(error), { ok: false, error: String(error?.message ?? error) }))
        },
      }),
    )

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/file`,
        handler: (req, res) => {
          void (async () => {
            // Re-editing a prompt has to re-send its attachments, and the browser
            // can only submit file bytes (the Host promotes them to receipts), so
            // this route hands back the stored bytes of one durable file.
            const url = new URL(req.url ?? '/', 'http://dsh.local')
            const attachmentId = url.searchParams.get('attachmentId') ?? ''
            const name = url.searchParams.get('name') ?? ''
            const bytes = Number(url.searchParams.get('bytes') ?? '')
            if (!/^sha256:[0-9a-f]{64}$/u.test(attachmentId)) return json(res, 400, { ok: false, error: 'attachmentId 不合法。' })
            const attachments = ctx.get('attachments')
            if (!attachments || typeof attachments.readFileStream !== 'function') {
              return json(res, 500, { ok: false, error: '当前 profile 没有可用的附件存储。' })
            }
            const ref = { attachmentId, name: name === '' ? 'file' : name, bytes: Number.isFinite(bytes) ? bytes : 0 }
            res.statusCode = 200
            res.setHeader('content-type', 'application/octet-stream')
            res.setHeader('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(ref.name)}`)
            try {
              for await (const chunk of attachments.readFileStream(ref)) res.write(chunk)
              res.end()
            } catch (error) {
              if (!res.headersSent) return json(res, 500, { ok: false, error: String(error?.message ?? error) })
              // Bytes already went out under a 200; ending cleanly would make
              // the browser accept a truncated file. Tear the response down so
              // the client's fetch rejects and the attachment is reported unreadable.
              if (typeof res.destroy === 'function') res.destroy(error)
              else res.end()
            }
          })().catch((error) => json(res, 500, { ok: false, error: String(error?.message ?? error) }))
        },
      }),
    )

    // ---------------------------------------------------- permanent deletion
    //
    // DSH 0.3 exposes archival and cold-session discovery, but no per-Agent
    // disposer or delete API. A cold session is therefore moved out of the
    // sessions tree (with rollback), then its caches and workspace references
    // are removed. A session still held by this Host is archived immediately
    // and recorded in a durable ledger; the startup sweep finishes its physical
    // deletion the next time dsh starts, after the AgentHandle has been released.

    const PENDING_DELETE_LEDGER = 'session-manager-delete-pending.json'
    const TRASH_DIRECTORY = 'session-manager-trash'
    const RECOVERY_MARKER = 'RECOVERY.txt'
    const deleting = new Set()
    let pendingDeleteQueue = Promise.resolve()

    async function readPendingDeletes(home) {
      let text
      try {
        text = await readFile(join(home, PENDING_DELETE_LEDGER), 'utf8')
      } catch (error) {
        // A missing ledger is the normal empty state. Any other failure
        // (EACCES, EIO) must not be read as "nothing queued": the next write
        // would silently forget every id the unreadable file still held.
        if (error?.code === 'ENOENT') return []
        throw error
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        throw new Error(`待删除队列 ${PENDING_DELETE_LEDGER} 不是合法 JSON：${String(error?.message ?? error)}`)
      }
      if (!Array.isArray(parsed)) throw new Error(`待删除队列 ${PENDING_DELETE_LEDGER} 不是数组。`)
      return [...new Set(parsed.filter((id) => typeof id === 'string' && validSessionId(id)))]
    }

    async function writePendingDeletes(home, ids) {
      // This ledger is the only proof that an archived live session was meant
      // to be deleted, so its write failure must abort the deletion request.
      const target = join(home, PENDING_DELETE_LEDGER)
      const temporary = `${target}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(ids), 'utf8')
      await rename(temporary, target)
    }

    function withPendingDeleteLedger(task) {
      const run = pendingDeleteQueue.then(task, task)
      pendingDeleteQueue = run.catch(() => {})
      return run
    }

    async function addPendingDelete(home, sessionId) {
      await withPendingDeleteLedger(async () => {
        const ids = await readPendingDeletes(home)
        if (!ids.includes(sessionId)) await writePendingDeletes(home, [...ids, sessionId])
      })
    }

    async function removePendingDelete(home, sessionId) {
      await withPendingDeleteLedger(async () => {
        const ids = await readPendingDeletes(home)
        if (ids.includes(sessionId)) await writePendingDeletes(home, ids.filter((id) => id !== sessionId))
      })
    }

    function sessionIsLive(sessionId) {
      return Boolean(liveAgent(ctx, sessionId) || ctx.get('sessions')?.get?.(sessionId))
    }

    async function sessionWasArchived(registry, home, sessionId) {
      try {
        if (Array.isArray(registry?.archivedSessionIds)) return registry.archivedSessionIds.includes(sessionId)
      } catch {
        // Fall back to the durable workspace registry file.
      }
      try {
        return (await archivedSessionIds(home)).includes(sessionId)
      } catch {
        return false
      }
    }

    function liveSessionRace(sessionId) {
      const error = new Error(`会话 ${sessionId} 在删除过程中被重新载入，本次删除已取消。`)
      error.code = 'SESSION_LIVE'
      return error
    }

    /**
     * Keep a staging directory whose rollback failed. The startup sweep skips
     * any staging directory carrying this marker, so the last copy of a
     * session's logs is not wiped by the next `dsh` start.
     */
    async function markRecoveryCopy(trashRoot, sessionId, reasons) {
      try {
        await writeFile(
          join(trashRoot, RECOVERY_MARKER),
          `会话 ${sessionId} 的删除在回滚时失败。以下日志仍保存在这个目录里，请人工确认后再删除：\n${reasons.join('\n')}\n`,
          'utf8',
        )
      } catch {
        // Best effort; the error message already names the directory.
      }
    }

    /**
     * Clear garbage a crashed transaction left in the plugin's staging
     * directory. Directories marked as recovery copies are kept for a person.
     */
    async function sweepTrashDirectory(home) {
      const root = join(home, TRASH_DIRECTORY)
      let entries
      try {
        entries = await readdir(root, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dir = join(root, entry.name)
        if (await exists(join(dir, RECOVERY_MARKER))) continue
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
      }
      try {
        await rmdir(root)
      } catch {
        // Recovery copies remain, so the directory stays.
      }
    }

    /**
     * Physically remove one session that is not loaded in this Host.
     * @returns {{ok: true, status: number, body: object} | {ok: false, notFound: true}}
     */
    async function deleteColdSession(home, sessionId) {
      const dirs = await sessionLogDirs(home, sessionId)
      const cacheFiles = []
      const cacheFile = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
      if (await exists(cacheFile)) cacheFiles.push(cacheFile)

      const registry = ctx.get('workspaceRegistry')
      const allWorkspaces = registry?.list?.() ?? []
      const workspaces = allWorkspaces.filter((workspace) =>
        typeof workspace?.detachSession === 'function'
        && (!Array.isArray(workspace.sessionIds) || workspace.sessionIds.includes(sessionId)))
      const wasArchived = await sessionWasArchived(registry, home, sessionId)
      if (dirs.length === 0 && cacheFiles.length === 0 && workspaces.length === 0 && !wasArchived) {
        return { ok: false, notFound: true }
      }
      if (sessionIsLive(sessionId)) throw liveSessionRace(sessionId)

      // Archive first so the session disappears from the sidebar before any
      // files move. The public registry write is the only durable visibility
      // switch; a filesystem-only deletion would leave an unopenable row.
      let archivedByUs = false
      if (dirs.length > 0 && !wasArchived) {
        if (typeof registry?.archiveSession !== 'function') {
          throw new Error('当前宿主没有 workspaceRegistry.archiveSession，无法安全删除会话。')
        }
        await registry.archiveSession(sessionId, { stopActivity: true })
        archivedByUs = true
      }
      if (sessionIsLive(sessionId)) {
        if (archivedByUs) await registry?.unarchiveSession?.(sessionId).catch(() => {})
        throw liveSessionRace(sessionId)
      }

      // Stage a same-volume rename first. Nothing is irreversibly removed until
      // every log directory is out of the sessions tree, and a failure while
      // moving puts everything back and restores the archive state.
      const trashRoot = join(home, TRASH_DIRECTORY, `delete-${sessionId}-${randomUUID()}`)
      await mkdir(trashRoot, { recursive: true })
      const moved = []
      /** Put staged log directories back and report the ones that failed. */
      const restoreMoved = async () => {
        const failed = []
        for (const item of [...moved].reverse()) {
          try {
            await rename(item.to, item.from)
          } catch (restoreError) {
            failed.push({ item, restoreError })
          }
        }
        return failed
      }
      try {
        for (const [index, dir] of dirs.entries()) {
          const target = join(trashRoot, `${index}-${basename(dir)}`)
          await rename(dir, target)
          moved.push({ from: dir, to: target })
        }
      } catch (error) {
        const failed = await restoreMoved()
        if (archivedByUs) await registry?.unarchiveSession?.(sessionId).catch(() => {})
        if (failed.length === 0) {
          await rm(trashRoot, { recursive: true, force: true }).catch(() => {})
          throw error
        }
        // Never delete the staging copy when its restore failed: it is now the
        // only remaining copy of this session's logs.
        const reasons = failed.map(({ item, restoreError }) =>
          `会话日志回滚失败（${item.from}）：${String(restoreError?.message ?? restoreError)}`)
        await markRecoveryCopy(trashRoot, sessionId, reasons)
        throw new Error(
          `会话日志回滚未完成：${reasons.join('；')}。日志仍保存在 ${trashRoot}，请人工恢复。原因：${String(error?.message ?? error)}`,
        )
      }

      const warnings = []
      const removedCaches = []
      // Detach the id from every workspace that still accounts for it. If the
      // registry refuses a detach, restore references, log directories and the
      // previous archive state rather than leave a half-deleted session.
      const detached = []
      try {
        for (const workspace of workspaces) {
          await workspace.detachSession(sessionId)
          detached.push(workspace)
        }
      } catch (error) {
        // Restore the log directories before the workspace references. A
        // rollback that cannot finish keeps the staging directory instead of
        // deleting the only remaining copy of the logs.
        const failed = await restoreMoved()
        for (const workspace of detached.reverse()) {
          try {
            if (typeof workspace.attachSession === 'function') await workspace.attachSession(sessionId)
          } catch (restoreError) {
            warnings.push(`工作区引用回滚失败（${workspace.id}）：${String(restoreError?.message ?? restoreError)}`)
          }
        }
        if (archivedByUs) await registry?.unarchiveSession?.(sessionId).catch(() => {})
        for (const { item, restoreError } of failed) {
          warnings.push(`会话日志回滚失败（${item.from}）：${String(restoreError?.message ?? restoreError)}`)
        }
        const keep = failed.length > 0
        if (keep) await markRecoveryCopy(trashRoot, sessionId, warnings)
        else await rm(trashRoot, { recursive: true, force: true }).catch(() => {})
        const message = !keep && warnings.length === 0
          ? `已回滚：${String(error?.message ?? error)}`
          : `部分回滚需要人工检查：${warnings.join('；')}${keep ? `。未能恢复的会话日志仍保存在 ${trashRoot}` : ''}`
        const failure = error instanceof Error ? error : new Error(String(error))
        failure.message = message
        throw failure
      }

      // Projection caches are regenerable: remove them only after the log move
      // and the workspace detach committed, so a rollback above leaves the
      // session intact (caches included).
      for (const file of cacheFiles) {
        try {
          await rm(file, { force: true, maxRetries: 3, retryDelay: 100 })
          removedCaches.push(file)
        } catch (error) {
          warnings.push(`投影缓存未能删除：${String(error?.message ?? error)}`)
        }
      }

      let unarchived = false
      try {
        if (typeof registry?.unarchiveSession === 'function') {
          await registry.unarchiveSession(sessionId)
          unarchived = true
        }
      } catch (error) {
        warnings.push(`归档记录未能移除：${String(error?.message ?? error)}`)
      }

      let trashRemoved = false
      try {
        await rm(trashRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        trashRemoved = true
      } catch (error) {
        warnings.push(`回收站目录未能清空（${trashRoot}）：${String(error?.message ?? error)}`)
      }

      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          deferred: false,
          sessionId,
          removed: [...dirs, ...removedCaches],
          detached: detached.map((workspace) => workspace.id),
          unarchived,
          trashRemoved,
          ...(warnings.length === 0 ? {} : { warnings }),
        },
      }
    }

    async function deferLiveDeletion(home, sessionId) {
      const registry = ctx.get('workspaceRegistry')
      if (typeof registry?.archiveSession !== 'function') {
        return {
          status: 503,
          body: { ok: false, error: '当前宿主没有 workspaceRegistry.archiveSession，无法安全删除会话。' },
        }
      }
      await addPendingDelete(home, sessionId)
      try {
        await registry.archiveSession(sessionId, { stopActivity: true })
        // Already-archived sessions make archiveSession an idempotent no-op;
        // cancel explicitly so an already archived live Agent cannot keep work.
        try {
          liveAgent(ctx, sessionId)?.cancel?.({ kind: 'user' })
        } catch {
          // Archive admission still blocks any later model step.
        }
      } catch (error) {
        await removePendingDelete(home, sessionId).catch(() => {})
        return {
          status: 500,
          body: { ok: false, error: `标记彻底删除失败：${String(error?.message ?? error)}` },
        }
      }
      return {
        status: 200,
        body: {
          ok: true,
          deferred: true,
          sessionId,
          message: '会话已归档，并已记入待删除队列。它仍被当前 dsh 进程占用；下次启动 dsh 时会自动清除它的日志、投影缓存和会话记录。',
        },
      }
    }

    async function deleteSessionRequest(sessionId) {
      if (deleting.has(sessionId)) {
        return { status: 409, body: { ok: false, error: '这个会话正在删除中，请勿重复操作。' } }
      }
      deleting.add(sessionId)
      try {
        const home = harnessHome()
        if (sessionIsLive(sessionId)) return await deferLiveDeletion(home, sessionId)
        try {
          const result = await deleteColdSession(home, sessionId)
          if (result.notFound) {
            return { status: 404, body: { ok: false, error: '找不到这个会话的日志、缓存或工作区记录。' } }
          }
          try {
            await removePendingDelete(home, sessionId)
          } catch {
            // A stale id left in the ledger is harmless: the startup sweep treats
            // an already-deleted session as a successful no-op.
          }
          return result
        } catch (error) {
          if (error?.code === 'SESSION_LIVE') return await deferLiveDeletion(home, sessionId)
          return { status: 500, body: { ok: false, error: `删除失败：${String(error?.message ?? error)}` } }
        }
      } catch (error) {
        return { status: 500, body: { ok: false, error: `删除失败：${String(error?.message ?? error)}` } }
      } finally {
        deleting.delete(sessionId)
      }
    }

    async function sweepPendingDeletions(home) {
      // A process that died mid-transaction may have left bytes in this
      // plugin-owned directory after their session ids had left the sessions
      // tree. Finishing that cleanup is safe and does not touch any other path;
      // recovery copies kept by a failed rollback are skipped.
      await sweepTrashDirectory(home)
      let ids
      try {
        ids = await readPendingDeletes(home)
      } catch (error) {
        // A corrupt or unreadable ledger must stay untouched: overwriting it
        // with a later write would lose the queued deletions it still proves.
        ctx.logger?.warn?.(`[session-manager] pending deletion ledger unreadable; leaving it untouched: ${String(error?.message ?? error)}`)
        return
      }
      let cleaned = 0
      for (const sessionId of ids) {
        if (sessionIsLive(sessionId)) continue
        try {
          const result = await deleteColdSession(home, sessionId)
          if (result.ok || result.notFound) {
            await removePendingDelete(home, sessionId)
            cleaned += 1
          }
        } catch (error) {
          ctx.logger?.warn?.(`[session-manager] could not finish deleting ${sessionId}: ${String(error?.message ?? error)}`)
        }
      }
      if (cleaned > 0) ctx.logger?.info?.(`[session-manager] finished deleting ${cleaned} pending session(s)`)
    }

    disposers.push(
      webServer.register({
        kind: 'exact',
        path: `${ROUTE_PREFIX}/side-ask`,
        handler: (req, res) => {
          void (async () => {
            if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' })
            const llm = ctx.get('llm')
            if (!llm) return json(res, 500, { ok: false, error: '当前 profile 没有可用的 llm 服务。' })
            const body = await readJsonBody(req)
            const sessionId = body?.sessionId
            const question = typeof body?.question === 'string' ? body.question.trim() : ''
            const quote = typeof body?.quote === 'string' ? body.quote.trim().slice(0, 20_000) : ''
            const quoteSource = typeof body?.quoteSource === 'string' ? body.quoteSource.trim().slice(0, 120) : ''
            const thread = Array.isArray(body?.thread) ? body.thread : []
            if (question === '') return json(res, 400, { ok: false, error: '追问内容为空。' })
            if (question.length > 8_000) return json(res, 400, { ok: false, error: '追问内容太长。' })

            // Prefer the live Session's in-memory events: the newest turn may not
            // have reached the JSONL file yet, and the panel must see what the main
            // conversation just said. It falls back to durable storage when cold.
            const liveSession = validSessionId(sessionId)
              ? (ctx.get('sessions')?.get?.(sessionId) ?? ctx.get('agents')?.get?.(sessionId)?.session)
              : undefined
            const events = validSessionId(sessionId) ? await sessionEvents(ctx, sessionId) : []
            // Follow the model the main conversation actually switched to. The
            // global default only covers sessions that never recorded a change.
            const selection = sessionModelSelection(events) ?? ctx.get('agentDefaultModel')?.currentSelection?.()
            if (!selection?.provider || !selection?.model) {
              return json(res, 500, { ok: false, error: '读不到可用模型配置。' })
            }
            // A live session carries its own authoritative surface order. A cold
            // log is folded the same way (append / replace) so a compacted history
            // contributes its checkpoint plus the turns after it, not the raw
            // pre-compaction log the model no longer sees.
            const order = Array.isArray(liveSession?.surface?.nodes)
              ? liveSession.surface.nodes
              : surfaceNodeSeqs(events)
            const digest = surfaceTranscript(liveSession, events, { order })

            // Every assistant message must carry its provider metadata: the LLM
            // layer reads `source.replayState` while filtering replay state per
            // adapter, and an absent source throws there.
            const messages = normalizeThread(thread).map((turn) => ({
              role: turn.role,
              content: [{ type: 'text', text: turn.text }],
              ...(turn.role === 'assistant' ? { source: { kind: 'model', provider: selection.provider, model: selection.model } } : {}),
            }))

            const first = []
            if (digest !== '') first.push(`【主对话最近的背景】\n${digest}`)
            if (quote !== '') {
              // The quoted row usually is already in the background digest; only
              // carry its neighbourhood when the digest cannot show the quote
              // (compacted away, truncated out, or before this panel's window).
              // Otherwise the same message would travel up to three times.
              const needle = squeeze(quote).slice(0, 60)
              const inDigest = digest !== '' && needle !== '' && squeeze(digest).includes(needle)
              if (!inDigest) {
                const around = quoteContext(events, quote)
                if (around !== '') first.push(`【引用文字所在的消息（整条消息，仅作上下文）】\n${around}`)
              }
              first.push(`【用户在主对话中选中的文字${quoteSource === '' ? '' : `（${quoteSource}）`}】\n「${quote}」`)
            }
            first.push(`【追问】\n${question}`)
            const prompt = first.join('\n\n')
            const previous = messages[messages.length - 1]
            if (previous && previous.role === 'user') {
              // The previous question was stopped or failed before an answer
              // arrived. Keep it in the same user turn so the history alternates.
              previous.content[0].text = `${previous.content[0].text}\n\n${prompt}`
            } else {
              messages.push({ role: 'user', content: [{ type: 'text', text: prompt }] })
            }

            const controller = new AbortController()
            // IncomingMessage 'close' now fires after the body was consumed, which
            // is before the stream starts. The RESPONSE close tells us the browser
            // really went away (Stop button, tab closed, page refreshed).
            res.on('close', () => {
              if (!res.writableEnded) controller.abort()
            })

            res.writeHead(200, {
              'content-type': 'application/x-ndjson; charset=utf-8',
              'cache-control': 'no-store',
              'x-accel-buffering': 'no',
            })

            const emit = async (type, data) => {
              if (res.destroyed || res.writableEnded) return
              const wrote = res.write(`${JSON.stringify({ t: type, d: data })}\n`)
              // Honour backpressure: wait for the socket to drain before producing
              // more output instead of buffering an unbounded stream in memory.
              if (wrote === false && typeof res.once === 'function') {
                await new Promise((resolve) => {
                  const done = () => {
                    res.off?.('drain', done)
                    res.off?.('close', done)
                    resolve()
                  }
                  res.once('drain', done)
                  res.once('close', done)
                })
              }
            }
            const timeoutText = `模型超过 ${Math.round(SIDE_ASK_IDLE_TIMEOUT_MS / 1000)} 秒没有响应，已中止本次追问。`
            let idleTimer = null
            let timedOut = false
            const armIdle = () => {
              if (idleTimer !== null) clearTimeout(idleTimer)
              idleTimer = setTimeout(() => {
                timedOut = true
                controller.abort()
              }, SIDE_ASK_IDLE_TIMEOUT_MS)
            }
            const disarmIdle = () => {
              if (idleTimer === null) return
              clearTimeout(idleTimer)
              idleTimer = null
            }
            try {
              armIdle()
              const stream = llm.stream({
                provider: selection.provider,
                model: selection.model,
                ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
                system: SIDE_ASK_SYSTEM,
                messages,
                signal: controller.signal,
              })
              for await (const chunk of stream) {
                armIdle()
                if (chunk?.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
                  await emit('x', chunk.text)
                } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text !== '') {
                  await emit('r', chunk.text)
                } else if (chunk?.type === 'finish') {
                  const reason = chunk.reason
                  if (reason?.kind === 'error') {
                    await emit('e', `模型返回错误：${reason.failure?.message ?? 'unknown'}`)
                    break
                  }
                  if (reason?.kind === 'max-tokens') {
                    await emit('e', '回答达到输出上限，内容被截断；可以发送「继续」接着问。')
                    break
                  }
                  if (reason?.kind === 'aborted' && !controller.signal.aborted) {
                    await emit('e', `模型请求被中止：${reason.failure?.message ?? 'unknown'}`)
                    break
                  }
                }
              }
              if (timedOut) await emit('e', timeoutText)
            } catch (error) {
              if (timedOut) {
                await emit('e', timeoutText)
              } else if (!controller.signal.aborted) {
                await emit('e', `追问失败：${String(error?.message ?? error)}`)
              }
            } finally {
              disarmIdle()
              if (!res.writableEnded) res.end()
            }
          })().catch((error) => {
            if (!res.headersSent) json(res, bodyErrorStatus(error), { ok: false, error: String(error?.message ?? error) })
            else res.end()
          })
        },
      }),
    )

    // Startup sweeps. Each ledger names exactly its own ids, so nothing else
    // is touched: the pending-delete ledger finishes deletions requested for
    // live sessions, and the legacy scratch ledger is one-time migration cleanup
    // for temp Sessions created by older plugin versions. New side questions
    // never create a Session or a scratch ledger.
    ctx.inject(['workspaceRegistry', 'agents', 'sessions'], () => {
      void sweepPendingDeletions(harnessHome()).catch((error) => {
        ctx.logger?.warn?.(`[session-manager] pending deletion sweep failed: ${String(error?.message ?? error)}`)
      })
      void cleanupLegacyScratch(harnessHome()).then((cleaned) => {
        if (cleaned > 0) ctx.logger?.info?.(`[session-manager] cleaned ${cleaned} leftover temp-ask session(s)`)
      }).catch(() => {})
    })

    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  })
}
