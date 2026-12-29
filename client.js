/**
 * Session Manager Plus — Client half.
 *
 * Adds four session-level conveniences to the Web GUI:
 *   1. an "edit" action on every user message that replays the edit as a new
 *      version of the conversation (overwrite or branch),
 *   2. a selection toolbar with 引用 / 追问 on conversation text,
 *   3. an ephemeral side-question panel in the right sidebar,
 *   4. a "彻底删除" row for archived Sessions in the sidebar row menu.
 *
 * Draft persistence is shipped by ui-conversation (per-Session localStorage) and
 * is not re-implemented here.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-manager-plus',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'sessionManager'
    const TAB_ID = 'session-manager-plus.side-ask'
    const TAB_KIND = 'session-manager-side-ask'
    const API = '/dsh-session-manager'
    // Streaming text is flushed on a short cadence instead of once per token
    // or animation frame, keeping Markdown parsing and React commits bounded.
    const STREAM_FLUSH_MS = 50
    // Keep the panel's quote budget in step with the Host's /side-ask limit.
    const QUOTE_TEXT_LIMIT = 20_000
    let sideAskRequestSeq = 0

    let t = (key) => key
    let ctx = null

    const zh = {
      'edit.action': '编辑',
      'edit.send': '发送',
      'edit.cancel': '取消',
      'edit.empty': '内容不能为空。',
      'edit.imageFailed': '有 {count} 个附件读不出来，这次先不提交，免得丢附件。',
      'edit.uploadFailed': '有 {count} 个附件没能上传到新会话，这次先不提交，免得丢附件。',
      'edit.shortcut': 'Ctrl/⌘ + Enter 发送 · Esc 取消',
      'edit.quoteHint': '删掉对应的【引用 N】占位符即可去掉该引用',
      'version.title': '选择版本处理方式',
      'version.hint': '编辑后的提问会替换这条消息，并从它重新开始。原会话里这条消息之后的内容不会进入新版本。',
      'version.overwrite': '覆盖当前版本',
      'version.overwriteDesc': '新版本取代当前会话。',
      'version.archiveOld': '把原会话存入「已归档」（不勾选就彻底删掉）',
      'version.notDeleted': '原会话已归档，但自动删除请求没有完成。请重新打开会话菜单使用「彻底删除」；若它已在待删除队列里，下次启动 dsh 会自动清理。',
      'version.branch': '另存为新分支',
      'version.branchDesc': '当前会话保持不动，新版本成为一条独立的分支会话。',
      'version.working': '正在创建新版本…',
      'version.failed': '没能创建新版本：{message}',
      'version.createdNotOpened': '新版本已创建并提交了修改后的提问，但没能打开它（{id}）：{message}',
      'version.orphanCleaned': '；未完成的副本已清理。',
      'version.orphanLeft': '；未完成的副本 {id} 没能自动清理，请到会话列表里手动删除。',
      'version.archiveFailed': '新版本已创建并打开，但旧会话处理失败：{message}',
      'quote.action': '引用',
      'quote.whole': '把整条提问引用到输入框',
      'quote.marked': '已引用',
      'copy.action': '复制',
      'copy.done': '已复制',
      'copy.failed': '复制失败',
      'quote.inserted': '已引用到输入框',
      'quote.noComposer': '当前没有可写入的输入框。',
      'ask.action': '引用追问',
      'ask.open': '引用这段，临时追问',
      'ask.title': '临时追问',
      'ask.subtitle': '临时提问，不进主对话',
      'ask.placeholder': '追问点什么…（Enter 发送，Shift+Enter 换行）',
      'ask.send': '发送',
      'ask.stop': '停止',
      'ask.clear': '清空',
      'ask.clearConfirm': '再点一次清空',
      'ask.clearQuote': '去掉这段引用',
      'ask.copy': '复制回答',
      'ask.noText': '没有返回回答正文。',
      'ask.thinking': '正在思考…',
      'ask.thinkingLabel': '思考',
      'ask.base': '基于「{title}」',
      'ask.branchAt': '{time} 打开',
      'ask.branchAtHint': '面板在这个时间点打开；之后主对话新增的回合，会在下一次提问时一起带上',
      'ask.syncedTo': '已跟进到 {time}',
      'ask.ephemeral': '不调用工具、不读文件；关掉标签页就消失，不创建会话、不写入磁盘。',
      'ask.noSession': '先在左侧打开一个会话。',
      'ask.greeting': '侧边追问：基于主对话背景回答，关闭即丢弃，不写入任何会话记录。',
      'delete.menu': '彻底删除',
      'delete.title': '彻底删除这个会话？',
      'delete.body': '会话日志和投影缓存会从磁盘删除，无法恢复。',
      'delete.archiveFirst': '删除前会先归档会话；若当前 dsh 进程仍占用它，它会立即从列表隐藏，并在下次启动时自动完成磁盘清理。',
      'delete.liveHint': '本次运行中打开过的会话仍被进程占用。确认删除后它会先进入归档，你无需再次操作；重启 dsh 时插件会自动清除日志、投影缓存和会话记录。',
      'delete.deferred': '会话已归档并记入待删除队列。当前 dsh 进程释放后，下次启动会自动清除它的日志、缓存和记录。',
      'delete.note': '{title}',
      'delete.confirm': '彻底删除',
      'delete.cancel': '取消',
      'delete.working': '正在删除…',
      'delete.failed': '删除失败：{message}',
      'role.user': '提问',
      'role.steering': '插话',
      'role.assistant-step': '回答',
      'role.tool-call': '工具输出',
      'role.turn-process': '过程输出',
      'role.command': '命令',
      'role.context': '注入的上下文',
      'role.turn-trigger': '回合触发',
      'role.system-prompt': '系统提示',
      'role.model-retry': '重试',
      'role.compaction': '压缩摘要',
      'role.manual-compaction': '手动压缩',
      'role.inherited-history': '继承历史',
      'role.turn-error': '错误',
      'role.turn-max-tokens': '输出上限',
      'role.turn-tail': '回合结束',
      'role.workflow-run': '工作流',
      'role.question-reply': '问题回复',
      'role.command-input': '命令输入',
      'turn.label': '第 {turn} 轮',
      'quote.from': '引自 {source}\n{quote}',
      'error.quoteExpired': '这条引用已失效（{ref}），请删掉引用胶囊后重新引用。',
      'ask.failed': '追问失败',
      'common.close': '关闭',
    }

    const en = {
      'edit.action': 'Edit',
      'edit.send': 'Send',
      'edit.cancel': 'Cancel',
      'edit.empty': 'The message cannot be empty.',
      'edit.imageFailed': '{count} attachment(s) could not be read, so nothing was submitted — nothing was lost.',
      'edit.uploadFailed': '{count} attachment(s) could not be uploaded to the new conversation, so nothing was submitted — nothing was lost.',
      'edit.shortcut': 'Ctrl/⌘ + Enter to send · Esc to cancel',
      'edit.quoteHint': 'Delete a 【引用 N】 placeholder to drop that quote from the message',
      'version.title': 'Choose how to keep this version',
      'version.hint': 'The edited message replaces this one and the conversation continues from it. Messages after it are not carried over.',
      'version.overwrite': 'Overwrite this version',
      'version.overwriteDesc': 'The new version replaces this conversation.',
      'version.archiveOld': 'Move the original conversation to Archived (unchecked deletes it)',
      'version.notDeleted': 'The original conversation is archived, but the automatic delete request did not finish. Open its menu and use Delete permanently again; if it is already queued, the next dsh start finishes the cleanup automatically.',
      'version.branch': 'Save as a new branch',
      'version.branchDesc': 'Keep this conversation untouched and continue the edited message as a separate branch.',
      'version.working': 'Creating the new version…',
      'version.failed': 'Could not create the new version: {message}',
      'version.createdNotOpened': 'The new version was created with the edited prompt, but could not be opened ({id}): {message}',
      'version.orphanCleaned': '; the incomplete copy was cleaned up.',
      'version.orphanLeft': '; the incomplete copy {id} could not be cleaned up automatically — delete it from the session list.',
      'version.archiveFailed': 'The new version was created and opened, but handling the original conversation failed: {message}',
      'quote.action': 'Quote',
      'quote.whole': 'Quote this message into the composer',
      'quote.marked': 'Quoted',
      'copy.action': 'Copy',
      'copy.done': 'Copied',
      'copy.failed': 'Copy failed',
      'quote.inserted': 'Quoted into the composer',
      'quote.noComposer': 'There is no composer to write into.',
      'ask.action': 'Quoted ask',
      'ask.open': 'Quote this and ask in a temp panel',
      'ask.title': 'Temp ask',
      'ask.subtitle': 'Temporary, never enters the conversation',
      'ask.placeholder': 'Ask a follow-up… (Enter to send, Shift+Enter for a newline)',
      'ask.send': 'Send',
      'ask.stop': 'Stop',
      'ask.clear': 'Clear',
      'ask.clearConfirm': 'Click again to clear',
      'ask.clearQuote': 'Remove this quote',
      'ask.copy': 'Copy answer',
      'ask.noText': 'The model returned no answer text.',
      'ask.thinking': 'Thinking…',
      'ask.thinkingLabel': 'Thinking',
      'ask.base': 'Based on “{title}”',
      'ask.branchAt': 'opened {time}',
      'ask.branchAtHint': 'The panel was opened at this time; turns added afterwards are handed over with the next question',
      'ask.syncedTo': 'caught up to {time}',
      'ask.ephemeral': 'No tools or file access; close this tab and the thread is gone — no session, no disk writes.',
      'ask.noSession': 'Open a conversation on the left first.',
      'ask.greeting': 'Side chat answers with the conversation as background. Nothing is written back.',
      'delete.menu': 'Delete permanently',
      'delete.title': 'Delete this conversation permanently?',
      'delete.body': 'The session log and its projection cache are removed from disk. This cannot be undone.',
      'delete.archiveFirst': 'Deleting archives the conversation first. If this dsh process still holds it, it is hidden from the list now and permanently cleaned up automatically on the next start.',
      'delete.liveHint': 'A conversation opened in this run is still held by the process. Confirming moves it to Archived; no second action is needed. On the next dsh start the plugin removes its log, projection cache, and session records.',
      'delete.deferred': 'The conversation is archived and queued for deletion. Its log, cache, and records will be removed automatically after the current dsh process exits and dsh starts again.',
      'delete.note': '{title}',
      'delete.confirm': 'Delete permanently',
      'delete.cancel': 'Cancel',
      'delete.working': 'Deleting…',
      'delete.failed': 'Delete failed: {message}',
      'role.user': 'Question',
      'role.steering': 'Steering',
      'role.assistant-step': 'Answer',
      'role.tool-call': 'Tool output',
      'role.turn-process': 'Process output',
      'role.command': 'Command',
      'role.context': 'Injected context',
      'role.turn-trigger': 'Turn trigger',
      'role.system-prompt': 'System prompt',
      'role.model-retry': 'Retry',
      'role.compaction': 'Compaction',
      'role.manual-compaction': 'Manual compaction',
      'role.inherited-history': 'Inherited history',
      'role.turn-error': 'Error',
      'role.turn-max-tokens': 'Output limit',
      'role.turn-tail': 'Turn end',
      'role.workflow-run': 'Workflow',
      'role.question-reply': 'Question reply',
      'role.command-input': 'Command input',
      'turn.label': 'Turn {turn}',
      'quote.from': 'From {source}\n{quote}',
      'error.quoteExpired': 'This quote has expired ({ref}) — remove the quote chip and quote again.',
      'ask.failed': 'Side question failed',
      'common.close': 'Close',
    }

    // ---------------------------------------------------------------- helpers

    /** Tiny external store: one shared modal/selection state for root-scope UI. */
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set(next) {
          state = typeof next === 'function' ? next(state) : next
          for (const listener of listeners) listener()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    const ui = createStore({ dialog: null, notice: null })

    function openDialog(dialog) {
      ui.set((state) => ({ ...state, dialog }))
    }

    function closeDialog() {
      ui.set((state) => ({ ...state, dialog: null }))
    }

    function formatTemplate(template, params) {
      if (!params) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }

    function textOf(block) {
      return block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''
    }

    /** Split Host content blocks the way the shipped user bubble does. */
    function contentParts(content) {
      const texts = []
      const attachments = []
      const rest = []
      for (const block of content || []) {
        const b = block
        if (b && b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
        else if (b && b.type === 'image' && b.attachment !== undefined) attachments.push({ type: 'image', image: { attachment: b.attachment } })
        else if (b && b.type === 'file' && b.attachment !== undefined) attachments.push({ type: 'file', file: b.attachment })
        else rest.push(b)
      }
      return { text: texts.join(''), attachments, rest }
    }

    function clockText(time) {
      if (typeof time !== 'number' || !Number.isFinite(time)) return ''
      try {
        return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      } catch {
        return ''
      }
    }

    /** Chip caption: one flattened line, short enough to stay a chip. */
    function quoteLabel(text) {
      const flat = text.replace(/\s+/gu, ' ').trim()
      return flat.length > 28 ? `${flat.slice(0, 28)}…` : flat
    }

    /**
     * Where a quote came from, read off the Chat row the selection sits in.
     * The row carries `data-chat-turn` and `data-chat-flow-kind`.
     *
     * `role` is the stable flow kind (what the model-facing tag carries); the
     * human label is localized at read time. Older payloads carried a localized
     * label (e.g. 回答) in `role`, which `roleLabel` still displays verbatim.
     * @returns `{ label, turn, role }` or undefined when the row is not a transcript row.
     */
    const ROLE_KINDS = new Set([
      'user', 'steering', 'assistant-step', 'tool-call', 'turn-process', 'command', 'context',
      'turn-trigger', 'system-prompt', 'model-retry', 'compaction', 'manual-compaction',
      'inherited-history', 'turn-error', 'turn-max-tokens', 'turn-tail', 'workflow-run',
      'question-reply', 'command-input',
    ])

    function roleLabel(role) {
      if (typeof role !== 'string' || role === '') return ''
      return ROLE_KINDS.has(role) ? t(`role.${role}`) : role
    }

    function sourceOfNode(node) {
      const el = node && node.nodeType === 3 ? node.parentElement : node
      if (!el || typeof el.closest !== 'function') return undefined
      const turnRow = el.closest('[data-chat-turn]')
      const kindRow = el.closest('[data-chat-flow-kind]')
      const turn = turnRow ? Number(turnRow.getAttribute('data-chat-turn')) : NaN
      const kind = kindRow ? kindRow.getAttribute('data-chat-flow-kind') : null
      const role = kind && ROLE_KINDS.has(kind) ? kind : null
      if (!Number.isFinite(turn) && role === null) return undefined
      const parts = []
      if (Number.isFinite(turn)) parts.push(formatTemplate(t('turn.label'), { turn }))
      if (role !== null) parts.push(roleLabel(role))
      return {
        label: parts.join(' · '),
        ...(Number.isFinite(turn) ? { turn } : {}),
        ...(role === null ? {} : { role }),
      }
    }

    /** Marker wrapping every quoted selection, so a transcript can show it as a chip. */
    const QUOTE_TAG = 'chat_selection'

    /**
     * The text a quote contributes to the prompt: one structured block naming the
     * conversation, the turn, the role and the selected text — the same shape
     * Cursor sends — wrapped in newlines so two quotes never share a line.
     */
    function quotePayload(text, source, sessionId) {
      const body = text.trim()
      const attrs = []
      if (typeof sessionId === 'string' && sessionId !== '') attrs.push(`agent_id="${sessionId}"`)
      if (source && Number.isFinite(source.turn)) attrs.push(`turn="${source.turn}"`)
      if (source && typeof source.role === 'string' && source.role !== '') attrs.push(`role="${source.role}"`)
      const open = attrs.length === 0 ? `<${QUOTE_TAG}>` : `<${QUOTE_TAG} ${attrs.join(' ')}>`
      return `\n${open}\n${body}\n</${QUOTE_TAG}>\n`
    }

    /** Split a prompt body into plain text and the quoted selections it carries. */
    function splitQuotes(text) {
      if (typeof text !== 'string' || !text.includes(`<${QUOTE_TAG}`)) return null
      const pattern = new RegExp(`<${QUOTE_TAG}([^>]*)>\\n?([\\s\\S]*?)\\n?</${QUOTE_TAG}>`, 'gu')
      const segments = []
      let cursor = 0
      for (const match of text.matchAll(pattern)) {
        const start = match.index ?? 0
        if (start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, start) })
        const attrs = match[1] ?? ''
        const turnMatch = /turn="([^"]*)"/u.exec(attrs)
        const roleMatch = /role="([^"]*)"/u.exec(attrs)
        segments.push({
          kind: 'quote',
          text: (match[2] ?? '').trim(),
          turn: turnMatch ? turnMatch[1] : null,
          role: roleMatch ? roleMatch[1] : null,
        })
        cursor = start + match[0].length
      }
      if (cursor === 0) return null
      if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) })
      return segments
    }

    // ------------------------------------------------------------- quote marks

    /**
     * Passages live quotes point at. The transcript only tints them: the mark is
     * a colour, never a badge, a number or an overlay on top of the text.
     */
    const marks = createStore({ marks: [] })
    let markSeq = 0

    function markQuoted(range, source, owner, payload) {
      if (!range) return
      markSeq += 1
      // A panel may point at one passage at a time; the draft accumulates quotes.
      const kept = marks.get().marks.filter((item) => {
        if (owner === 'panel') return item.owner !== 'panel'
        // Quoting the same passage twice keeps a single badge for it.
        const sameRange =
          item.range.startContainer === range.startContainer &&
          item.range.startOffset === range.startOffset &&
          item.range.endContainer === range.endContainer &&
          item.range.endOffset === range.endOffset
        return !(item.owner === 'draft' && sameRange)
      })
      marks.set({ marks: [...kept, { id: markSeq, range, label: source?.label ?? '', owner, payload: payload ?? '' }] })
    }

    /** Drop marks selected by `predicate` (draft quotes retire with their chip). */
    function dropMarks(predicate) {
      const current = marks.get().marks
      const next = current.filter((item) => !predicate(item))
      if (next.length !== current.length) marks.set({ marks: next })
    }

    function clearMarks(owner) {
      dropMarks((item) => owner === undefined || item.owner === owner)
    }

    // ------------------------------------------------------------- composer IO

    /**
     * Quoted selections become real composer chips: the editor shows a short
     * label, and the send path expands the chip back into a blockquote through
     * this source's codec. Each new quote gets its own key, so inserting more
     * quotes can never evict a chip that an old or currently unmounted draft
     * still points at. The v1 map is read-only compatibility for existing drafts.
     */
    const QUOTE_SOURCE = 'session-quote'
    const QUOTE_STORE_KEY = 'dsh.session-manager.quotes.v1'
    const QUOTE_ENTRY_PREFIX = 'dsh.session-manager.quote.v1:'

    function readQuoteMap() {
      try {
        const raw = localStorage.getItem(QUOTE_STORE_KEY)
        const parsed = raw === null ? {} : JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    function putQuote(id, text) {
      const key = `${QUOTE_ENTRY_PREFIX}${id}`
      try {
        localStorage.setItem(key, text)
        return true
      } catch {
        // Storage may be full of quotes whose chips are already gone. Reclaim
        // only entries that no mounted or persisted draft still mentions, then
        // retry once before falling back to plain quoted text.
        gcUnusedQuotes(id)
        try {
          localStorage.setItem(key, text)
          return true
        } catch {
          // Storage disabled, or live drafts themselves fill the quota.
          return false
        }
      }
    }

    /**
     * Remove v2 quote entries no draft refers to. Mounted draft refs come from
     * the composer bridges; persisted drafts are protected by scanning every
     * non-plugin localStorage value for the opaque ref token, without depending
     * on DSH's private draft schema. Legacy v1 entries are never touched.
     */
    function gcUnusedQuotes(keepId) {
      const candidates = new Set()
      let storage
      try {
        storage = localStorage
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index)
          if (typeof key === 'string' && key.startsWith(QUOTE_ENTRY_PREFIX)) {
            candidates.add(key.slice(QUOTE_ENTRY_PREFIX.length))
          }
        }
      } catch {
        return 0
      }
      if (keepId !== undefined) candidates.delete(keepId)
      if (candidates.size === 0) return 0
      for (const api of composers.bySession.values()) {
        try {
          for (const ref of api.getQuoteRefs?.() ?? []) {
            if (typeof ref === 'string') candidates.delete(ref)
          }
        } catch {
          // A composer being torn down cannot protect or expose its draft.
        }
      }
      if (candidates.size === 0) return 0
      try {
        for (let index = 0; index < storage.length && candidates.size > 0; index += 1) {
          const key = storage.key(index)
          if (typeof key !== 'string' || key.startsWith(QUOTE_ENTRY_PREFIX) || key === QUOTE_STORE_KEY) continue
          const value = storage.getItem(key)
          if (typeof value !== 'string' || value === '') continue
          for (const ref of [...candidates]) {
            if (value.includes(ref)) candidates.delete(ref)
          }
        }
      } catch {
        return 0
      }
      let removed = 0
      for (const ref of candidates) {
        try {
          storage.removeItem(`${QUOTE_ENTRY_PREFIX}${ref}`)
          removed += 1
        } catch {
          // Leave an entry we cannot remove; a later GC attempt can retry it.
        }
      }
      return removed
    }

    function dropQuote(id) {
      try {
        localStorage.removeItem?.(`${QUOTE_ENTRY_PREFIX}${id}`)
      } catch {
        // best-effort cleanup of an entry whose chip was never inserted
      }
    }

    function readQuoteText(ref) {
      try {
        const direct = localStorage.getItem(`${QUOTE_ENTRY_PREFIX}${ref}`)
        if (typeof direct === 'string') return direct
      } catch {
        // fall through to the legacy map, which may still hold an old chip
      }
      const legacy = readQuoteMap()[ref]
      return typeof legacy === 'string' ? legacy : undefined
    }

    /** Codec: chip ref → the blockquote the model receives. */
    function quoteTextOf(ref) {
      const value = readQuoteText(ref)
      if (typeof value === 'string') return value
      // Missing (storage cleared): fail the send rather than
      // silently sending a placeholder sentence in place of the quote.
      throw new Error(formatTemplate(t('error.quoteExpired'), { ref }))
    }

    /**
     * The overlay lives at root scope and cannot see a Session's input actions,
     * so the per-Session dock entry publishes them here. Only the mounted
     * conversation writes, and the most recent mount is the on-screen Session.
     */
    const composers = { bySession: new Map(), active: null }

    function composerFor(sessionId) {
      if (sessionId && composers.bySession.has(sessionId)) return composers.bySession.get(sessionId)
      return composers.active ? composers.bySession.get(composers.active) : undefined
    }

    /**
     * Put a quote into the resident composer: a chip at the caret when the
     * machine accepts one, plain quoted text otherwise.
     * @returns the payload that was written, or false.
     */
    function appendQuoteToComposer(text, sessionId, source) {
      const api = composerFor(sessionId)
      if (!api) return false
      const quote = text.trim()
      if (quote === '') return false
      const activeId = sessionId ?? composers.active ?? undefined
      if (typeof api.insertQuote === 'function' && api.insertQuote(quote, source)) return quotePayload(quote, source, activeId)
      if (typeof api.insertQuoteText === 'function' && api.insertQuoteText(quote, source)) return quotePayload(quote, source, activeId)
      const body = quotePayload(quote, source, activeId)
      const current = api.getDraft() || ''
      api.setDraft(current.trim() === '' ? `${body}\n\n` : `${body}\n\n${current}`)
      return body
    }

    /**
     * The right-Sidebar page kind deduplicates per pane, so a second open of the
     * same tab does not necessarily re-record new navigation params. The selected
     * text therefore travels through this store: opening always publishes a new
     * request, and the panel consumes it whether it was already mounted or not.
     */
    const sideAsk = createStore({ request: null })

    /**
     * The right column is one surface shared by every Session, so a panel's thread
     * would be wiped by switching conversations. Each Session therefore keeps its
     * own in-memory thread and draft here, and the panel restores them when that
     * conversation comes back on screen. Closing the tab deletes the entry.
     */
    const panelMemory = new Map()

    function panelStateFor(sessionId) {
      return panelMemory.get(sessionId) ?? { thread: [], draft: '', quote: '', quoteSource: '', branchAt: 0, syncedAt: 0 }
    }

    function rememberPanel(sessionId, patch) {
      if (!sessionId) return
      panelMemory.set(sessionId, { ...panelStateFor(sessionId), ...patch })
    }

    function openSideAsk(options) {
      if (!ctx) return
      const sessionId = options?.sessionId || (composers.active ? composers.active : undefined)
      if (!sessionId) {
        openDialog({ kind: 'notice', text: t('ask.noSession') })
        return
      }
      const quote = typeof options?.quote === 'string' ? options.quote.slice(0, QUOTE_TEXT_LIMIT) : ''
      sideAsk.set({ request: { sessionId, quote, sourceLabel: options?.source?.label ?? '', nonce: (sideAskRequestSeq += 1) } })
      try {
        // The right column is per Session, so opening into `sessionId`'s own surface
        // means each conversation keeps its own temp-ask tab and thread.
        if (typeof ctx.sidebarRight.openTabIn === 'function') ctx.sidebarRight.openTabIn(sessionId, TAB_KIND)
        else ctx.sidebarRight.openTab(TAB_KIND)
      } catch (error) {
        openDialog({ kind: 'notice', text: String(error?.message ?? error) })
        return
      }
      try {
        if (!ctx.sidebarRight.isExpanded()) ctx.sidebarRight.toggleExpanded()
      } catch {
        // presentation only
      }
    }

    // -------------------------------------------------------------- http calls

    async function postJson(path, body, signal) {
      const response = await fetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      const text = await response.text()
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
      if (!response.ok || (parsed && parsed.ok === false)) {
        const message = parsed?.error || text.slice(0, 300) || `HTTP ${response.status}`
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      return parsed
    }

    /** Read the side-ask NDJSON stream: text/reasoning deltas and structured stream errors. */
    async function readSideAskStream(response, onDelta, onReasoning) {
      if (!response.ok || !response.body) {
        const text = await response.text().catch(() => '')
        let message = text
        try {
          message = JSON.parse(text).error || text
        } catch {
          // keep raw text
        }
        throw new Error(message || `HTTP ${response.status}`)
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let failure = null
      const handleLine = (line) => {
        const trimmed = line.trim()
        if (trimmed === '' || failure !== null) return
        try {
          const event = JSON.parse(trimmed)
          if (event?.t === 'x') onDelta(String(event.d ?? ''))
          else if (event?.t === 'r') onReasoning?.(String(event.d ?? ''))
          else if (event?.t === 'e') failure = new Error(String(event.d ?? t('ask.failed')))
        } catch (error) {
          // A mixed old-Host/new-client reload may still return plain text.
          if (error instanceof SyntaxError) onDelta(trimmed)
          else throw error
        }
      }
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          handleLine(buffer.slice(0, index))
          buffer = buffer.slice(index + 1)
        }
      }
      buffer += decoder.decode()
      handleLine(buffer)
      if (failure !== null) throw failure
    }

    async function streamSideAsk({ sessionId, quote, quoteSource, question, thread, signal, onDelta, onReasoning }) {
      const response = await fetch(`${API}/side-ask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId, quote, quoteSource, question, thread }),
        signal,
      })
      await readSideAskStream(response, onDelta, onReasoning)
    }

    // --------------------------------------------------------------- markdown

    /**
     * Minimal Markdown for the temp-ask panel: headings, bold/italic/inline code,
     * links, bullet and numbered lists, fenced code, quotes and tables. The panel
     * is our own surface, so the transcript's renderer is not available here.
     */
    function renderInline(text, keyPrefix) {
      const nodes = []
      let last = 0
      let index = 0
      const pattern = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|\[[^\]]+\]\([^)\s]+\))/g
      for (const match of String(text ?? '').matchAll(pattern)) {
        const start = match.index ?? 0
        if (start > last) nodes.push(text.slice(last, start))
        const token = match[0]
        const key = `${keyPrefix}-i${index}`
        if (token.startsWith('`')) nodes.push(h('code', { key }, token.slice(1, -1)))
        else if (token.startsWith('**') || token.startsWith('__')) nodes.push(h('strong', { key }, token.slice(2, -2)))
        else if (token.startsWith('*')) nodes.push(h('em', { key }, token.slice(1, -1)))
        else {
          const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/u.exec(token)
          // Model output is untrusted text: only open real web/mail targets.
          // React already blocks javascript:, but data:/file:/vbscript: would pass.
          const href = link ? link[2] : ''
          const safe = /^(?:https?:\/\/|mailto:)/iu.test(href)
          nodes.push(
            link && safe
              ? h('a', { key, href, target: '_blank', rel: 'noreferrer noopener' }, link[1])
              : token,
          )
        }
        last = start + token.length
        index += 1
      }
      if (last < text.length) nodes.push(text.slice(last))
      return nodes
    }

    function markdownTableRow(line) {
      return line
        .trim()
        .replace(/^\|/u, '')
        .replace(/\|$/u, '')
        .split('|')
        .map((cell) => cell.trim())
    }

    function renderMarkdown(source) {
      const lines = String(source ?? '').replace(/\r\n/gu, '\n').split('\n')
      const blocks = []
      let i = 0
      let counter = 0
      const nextKey = () => `md${(counter += 1)}`
      const isTableStart = (index) =>
        /^\s*\|/u.test(lines[index] ?? '') && /^\s*\|?[\s:|-]+\|/u.test(lines[index + 1] ?? '') && /-/u.test(lines[index + 1] ?? '')
      while (i < lines.length) {
        const line = lines[i]
        if (/^\s*```/u.test(line)) {
          const body = []
          i += 1
          while (i < lines.length && !/^\s*```/u.test(lines[i])) {
            body.push(lines[i])
            i += 1
          }
          i += 1
          blocks.push(h('pre', { key: nextKey(), className: 'sm-codeBlock' }, h('code', null, body.join('\n'))))
          continue
        }
        if (/^\s*$/u.test(line)) {
          i += 1
          continue
        }
        const heading = /^(#{1,6})\s+(.*)$/u.exec(line)
        if (heading) {
          blocks.push(h(`h${Math.min(heading[1].length, 6)}`, { key: nextKey() }, renderInline(heading[2], nextKey())))
          i += 1
          continue
        }
        if (/^\s*([-*_])\1{2,}\s*$/u.test(line)) {
          blocks.push(h('hr', { key: nextKey() }))
          i += 1
          continue
        }
        if (isTableStart(i)) {
          const header = markdownTableRow(line)
          i += 2
          const rows = []
          while (i < lines.length && /^\s*\|/u.test(lines[i])) {
            rows.push(markdownTableRow(lines[i]))
            i += 1
          }
          blocks.push(
            h(
              'table',
              { key: nextKey(), className: 'sm-mdTable' },
              h('thead', null, h('tr', null, header.map((cell, ci) => h('th', { key: ci }, renderInline(cell, `th${ci}`))))),
              h(
                'tbody',
                null,
                rows.map((row, ri) =>
                  h('tr', { key: ri }, row.map((cell, ci) => h('td', { key: ci }, renderInline(cell, `td${ri}-${ci}`)))),
                ),
              ),
            ),
          )
          continue
        }
        if (/^\s*>\s?/u.test(line)) {
          const body = []
          while (i < lines.length && /^\s*>\s?/u.test(lines[i])) {
            body.push(lines[i].replace(/^\s*>\s?/u, ''))
            i += 1
          }
          blocks.push(h('blockquote', { key: nextKey() }, renderInline(body.join('\n'), nextKey())))
          continue
        }
        if (/^\s*[-*+]\s+/u.test(line)) {
          const items = []
          while (i < lines.length && /^\s*[-*+]\s+/u.test(lines[i])) {
            items.push(lines[i].replace(/^\s*[-*+]\s+/u, ''))
            i += 1
          }
          blocks.push(h('ul', { key: nextKey() }, items.map((item, ii) => h('li', { key: ii }, renderInline(item, `ul${ii}`)))))
          continue
        }
        if (/^\s*\d+[.)]\s+/u.test(line)) {
          const items = []
          while (i < lines.length && /^\s*\d+[.)]\s+/u.test(lines[i])) {
            items.push(lines[i].replace(/^\s*\d+[.)]\s+/u, ''))
            i += 1
          }
          blocks.push(h('ol', { key: nextKey() }, items.map((item, ii) => h('li', { key: ii }, renderInline(item, `ol${ii}`)))))
          continue
        }
        const para = []
        while (
          i < lines.length &&
          !/^\s*$/u.test(lines[i]) &&
          !/^\s*(```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|\|)/u.test(lines[i])
        ) {
          para.push(lines[i])
          i += 1
        }
        if (para.length === 0) {
          para.push(lines[i])
          i += 1
        }
        blocks.push(h('p', { key: nextKey() }, renderInline(para.join('\n'), nextKey())))
      }
      return blocks
    }

    // ------------------------------------------------------------------- icons

    function icon(name, size) {
      const common = {
        width: size || 16,
        height: size || 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }
      const paths = {
        copy: ['M5.5 3.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z', 'M3.5 10.5v1a1 1 0 0 0 1 1h6'],
        check: ['M3.2 8.4 6.4 11.6 12.8 4.8'],
        pencil: ['M11.2 2.3 13.7 4.8 5.6 12.9 2.6 13.4 3.1 10.4z', 'M9.9 3.6 12.4 6.1'],
        quote: ['M6.4 3.6C4.6 4.5 3.5 6.2 3.5 8.3c0 2 1.1 3.4 2.7 3.4 1.3 0 2.3-.9 2.3-2.2 0-1.2-.8-2.1-2-2.1-.3 0-.6.1-.8.2.2-1.1 1-2 2.1-2.5z', 'M12.9 3.6c-1.8.9-2.9 2.6-2.9 4.7 0 2 1.1 3.4 2.7 3.4 1.3 0 2.3-.9 2.3-2.2 0-1.2-.8-2.1-2-2.1-.3 0-.6.1-.8.2.2-1.1 1-2 2.1-2.5z'],
        trash: ['M2.8 4.4h10.4', 'M6.4 4.4V3.1h3.2v1.3', 'M4.4 4.4l.6 8.4h6l.6-8.4', 'M6.8 6.8v4M9.2 6.8v4'],
        side: ['M2.5 3.5h11v9h-11z', 'M9.8 3.5v9'],
        close: ['M4 4l8 8', 'M12 4l-8 8'],
        send: ['M2.6 8h9.2', 'M8.4 4.4 12 8l-3.6 3.6'],
        stop: ['M4.6 4.6h6.8v6.8H4.6z'],
      }
      return h('svg', common, (paths[name] || []).map((d, index) => h('path', { key: index, d })))
    }

    /**
     * The right-Sidebar guide capsule artwork. The guide passes `size` and an
     * optional `className`; the glyph is a chat bubble with a divider, which reads
     * as "ask without leaving the conversation".
     */
    function SideAskGuideIcon({ size = 24, className }) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          className,
          'aria-hidden': true,
        },
        h('path', { d: 'M3.6 4.6h16.8v11.2H10.6L6.2 19.6v-3.8H3.6z' }),
        h('path', { d: 'M7.6 9h8.8M7.6 12.4h5.6' }),
      )
    }

    // ------------------------------------------------------------- user message

    /** The message row whose inline editor is open (one at a time). */
    const editors = createStore({ key: null })

    /**
     * Read the editable text and every attachment back from the original message,
     * before a fork exists. Images become inline bytes; files stay as blobs until
     * the new Session is known, because a file receipt is only valid in the
     * Session whose upload staged it.
     */
    async function preparePromptParts(content, text, loadImage) {
      const items = []
      let unreadable = 0
      for (const block of Array.isArray(content) ? content : []) {
        if (!block || !block.attachment) continue
        if (block.type === 'image') {
          try {
            const attachment = block.attachment
            const url = await loadImage(attachment)
            if (!url) {
              unreadable += 1
              continue
            }
            const response = await fetch(url)
            if (!response.ok) {
              unreadable += 1
              continue
            }
            const blob = await response.blob()
            const data = await new Promise((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => {
                const result = String(reader.result ?? '')
                const comma = result.indexOf(',')
                resolve(comma < 0 ? '' : result.slice(comma + 1))
              }
              reader.onerror = () => reject(reader.error)
              reader.readAsDataURL(blob)
            })
            if (data === '') {
              unreadable += 1
              continue
            }
            items.push({
              kind: 'image',
              part: {
                type: 'image',
                mediaType: attachment.mediaType,
                data,
                ...(typeof attachment.name === 'string' && attachment.name !== '' ? { name: attachment.name } : {}),
              },
            })
          } catch {
            unreadable += 1
          }
          continue
        }
        if (block.type === 'file') {
          try {
            const attachment = block.attachment
            const name = typeof attachment?.name === 'string' && attachment.name !== '' ? attachment.name : 'file'
            const query = new URLSearchParams({ attachmentId: String(attachment?.attachmentId ?? ''), name, bytes: String(attachment?.bytes ?? 0) })
            const response = await fetch(`${API}/file?${query.toString()}`)
            if (!response.ok) {
              unreadable += 1
              continue
            }
            const blob = await response.blob()
            items.push({ kind: 'file', name, blob })
          } catch {
            unreadable += 1
          }
        }
      }
      return { items, text, unreadable }
    }

    /**
     * Turn the pre-read attachment material into prompt content for the target
     * Session. Files are uploaded only after the fork, so every receipt belongs
     * to the child Session that will submit it.
     */
    async function promptPartsOf(prepared, sessionId) {
      const parts = []
      let unreadable = 0
      const uploader = ctx?.get?.('fileUpload')
      for (const item of prepared.items) {
        if (item.kind === 'image') {
          parts.push(item.part)
          continue
        }
        if (item.kind !== 'file') continue
        try {
          if (!uploader || typeof uploader.upload !== 'function') {
            unreadable += 1
            continue
          }
          const result = await uploader.upload(sessionId, item.blob, item.name)
          if (!result || result.ok !== true) {
            unreadable += 1
            continue
          }
          parts.push({ type: 'file', receiptId: result.value.receiptId })
        } catch {
          unreadable += 1
        }
      }
      if (prepared.text !== '') parts.push({ type: 'text', text: prepared.text })
      return { parts, unreadable }
    }

    /**
     * The prompt editor, in place of the message itself: the text is editable
     * right there and the images the message carried stay visible underneath, so
     * nobody has to remember what will be re-sent.
     */
    function InlinePromptEditor({ initial, preserved, renderFactorySlot, loadImage, facts, onCancel, onNext }) {
      // A message that carries quotes must not open showing raw `<chat_selection>`
      // markup: the quotes become readable placeholders in the text (so their
      // position survives editing) and chips above the box, and the exact payload
      // is put back on submit.
      const quotes = React.useMemo(() => {
        const pattern = new RegExp(`<${QUOTE_TAG}([^>]*)>\\n?([\\s\\S]*?)\\n?</${QUOTE_TAG}>`, 'gu')
        const found = []
        for (const match of String(initial ?? '').matchAll(pattern)) {
          const attrs = match[1] ?? ''
          const turn = /turn="([^"]*)"/u.exec(attrs)
          const role = /role="([^"]*)"/u.exec(attrs)
          found.push({
            raw: match[0],
            text: (match[2] ?? '').trim(),
            turn: turn ? turn[1] : null,
            role: role ? role[1] : null,
          })
        }
        return found
      }, [initial])

      // The placeholder carries only its index: embedding text from the quote
      // (which may contain `】`, newlines, or anything else) would corrupt the
      // token and break the round-trip. The chip above the box already shows
      // what the quote is.
      const tokenFor = (index) => `【引用 ${index + 1}】`

      const editable = React.useMemo(() => {
        if (quotes.length === 0) return String(initial ?? '')
        let index = 0
        return String(initial ?? '').replace(new RegExp(`<${QUOTE_TAG}([^>]*)>\\n?([\\s\\S]*?)\\n?</${QUOTE_TAG}>`, 'gu'), () => tokenFor(index++))
      }, [initial, quotes])

      const [value, setValue] = React.useState(editable)
      const [error, setError] = React.useState(null)
      const areaRef = React.useRef(null)
      const hasVisual = (preserved.attachments?.length ?? 0) > 0 || (preserved.extraBlocks?.length ?? 0) > 0

      const grow = () => {
        const node = areaRef.current
        if (!node) return
        node.style.height = 'auto'
        node.style.height = `${Math.min(node.scrollHeight, 420)}px`
      }

      React.useLayoutEffect(() => {
        const node = areaRef.current
        if (!node) return
        node.focus()
        node.setSelectionRange(node.value.length, node.value.length)
        grow()
      }, [])

      React.useEffect(grow, [value])
      React.useEffect(() => setValue(editable), [editable])

      const restore = (draft) => {
        if (quotes.length === 0) return draft
        const used = new Set()
        // A placeholder the user deleted means that quote is dropped from this
        // edit (the chips above the box always show which quotes remain).
        return draft.replace(/【引用\s*(\d+)\s*】/gu, (match, number) => {
          const index = Number(number) - 1
          const quote = quotes[index]
          if (!quote) return match
          if (used.has(index)) return '' // a duplicated placeholder adds no second copy
          used.add(index)
          return quote.raw
        })
      }

      const submit = () => {
        const next = restore(value).trim()
        if (next === '') {
          setError(t('edit.empty'))
          return
        }
        onNext(next)
      }

      return h(
        'div',
        { className: 'sm-inlineEdit' },
        hasVisual
          ? h(
              'div',
              { className: 'sm-inlineVisual' },
              renderFactorySlot('conversation.chat.user.content', {
                content: { ...preserved, text: '' },
                loadImage,
                facts,
                interactive: false,
              }),
            )
          : null,
        quotes.length > 0
          ? h(
              'div',
              { className: 'sm-inlineQuotes' },
              quotes.map((quote, index) =>
                h(
                  'span',
                  {
                    key: index,
                    className: 'sm-sentQuote',
                  title: [quote.turn ? formatTemplate(t('turn.label'), { turn: quote.turn }) : '', roleLabel(quote.role), quote.text].filter(Boolean).join(' · '),
                  },
                  icon('quote', 12),
                  h('span', { className: 'sm-sentQuoteText' }, quoteLabel(quote.text)),
                ),
              ),
            )
          : null,
        h('textarea', {
          ref: areaRef,
          className: 'sm-inlineInput',
          'aria-label': t('edit.action'),
          value,
          rows: 1,
          onChange: (event) => {
            setValue(event.target.value)
            setError(null)
          },
          onKeyDown: (event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              onCancel()
            }
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault()
              submit()
            }
          },
        }),
        error ? h('div', { className: 'sm-inlineError' }, error) : null,
        h(
          'div',
          { className: 'sm-inlineFoot' },
          h('span', { className: 'sm-inlineHint' }, quotes.length > 0 ? t('edit.quoteHint') : t('edit.shortcut')),
          h('button', { type: 'button', className: 'sm-ghostBtn sm-smallBtn', onClick: onCancel }, t('edit.cancel')),
          h('button', { type: 'button', className: 'sm-primaryBtn sm-smallBtn', onClick: submit }, t('edit.send')),
        ),
      )
    }

    const UserNodeView = React.memo(function UserNodeView(props) {
      const { node, renderFactorySlot, loadImage, sessionId, renderSlot, renderSlotChain } = props
      const data = node.data || {}
      const rowRef = React.useRef(null)
      // A fork inherits the same node keys for its shared prefix. Scope the
      // editor to its Session too, or editing a parent row would also open the
      // inherited row in the child conversation.
      const rowKey = `${sessionId ?? ''}\u0000${String(node.key ?? data.seq ?? node.anchorSeq ?? '')}`
      // One editor at a time: opening another message's editor restores this one.
      // Subscribe to the boolean for this row, not the whole editor store, so
      // opening or closing one editor does not re-render every user message row.
      const isEditing = React.useCallback(() => editors.get().key === rowKey, [rowKey])
      const editing = React.useSyncExternalStore(editors.subscribe, isEditing, isEditing)
      const parts = React.useMemo(() => contentParts(data.content), [data.content])
      const prepared = React.useMemo(
        () => ({
          text: parts.text,
          attachments: parts.attachments,
          extraBlocks: parts.rest,
          ...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }),
        }),
        [parts, data.referenceLabels],
      )
      const facts = React.useMemo(
        () => ({
          ...(data.referenceLabels === undefined ? {} : { sessionLabels: data.referenceLabels }),
          ...(data.skillNames === undefined ? {} : { skillNames: data.skillNames }),
        }),
        [data.referenceLabels, data.skillNames],
      )
      // A prompt that carries quoted selections is composed here instead: the
      // bubble keeps its prose and each quote shows as the same chip the composer
      // used, so a sent message reads like it did while it was being written.
      // (Hooks stay above every early return: skipping one would crash the row.)
      const segments = React.useMemo(() => splitQuotes(parts.text), [parts.text])
      // DSH gives each durable user row pluggable actions and a message-source
      // seat. This renderer replaces the built-in node so it can host the inline
      // editor; keep forwarding both seats instead of silently dropping actions
      // contributed by other plugins (for example dsh-rewind).
      const beforeMessage = typeof renderSlotChain === 'function'
        ? renderSlotChain('conversation.chat.user.before', { source: data.source, kind: 'user' }, { fallback: null })
        : null
      const extraUserActions = !editing && typeof data.messageId === 'string' && data.messageId !== '' && typeof renderSlot === 'function'
        ? renderSlot('conversation.chat.user-actions', { messageId: data.messageId })
        : null

      const commit = (text) => {
        editors.set({ key: null })
        openDialog({
          kind: 'version',
          sessionId,
          boundary: Math.max(0, (typeof data.seq === 'number' ? data.seq : node.anchorSeq) - 1),
          text,
          content: data.content,
          loadImage,
        })
      }

      if (editing) {
        return h(
          'div',
          { className: 'sm-userRow sm-userRowEditing', ref: rowRef },
          h(InlinePromptEditor, {
            initial: parts.text,
            preserved: prepared,
            renderFactorySlot,
            loadImage,
            facts,
            onCancel: () => editors.set({ key: null }),
            onNext: commit,
          }),
        )
      }

      const quote = () => {
        if (parts.text.trim() === '') return
        const turn = node.location?.turn?.turn
        const source = {
          label: [typeof turn === 'number' ? formatTemplate(t('turn.label'), { turn }) : '', t('role.user')].filter(Boolean).join(' · '),
          role: 'user',
          ...(typeof turn === 'number' ? { turn } : {}),
        }
        const payload = appendQuoteToComposer(parts.text, sessionId, source)
        if (!payload) {
          openDialog({ kind: 'notice', text: t('quote.noComposer') })
          return
        }
        try {
          const row = rowRef.current
          if (row) {
            const range = document.createRange()
            range.selectNodeContents(row)
            markQuoted(range, source, 'draft', payload)
          }
        } catch {
          // the marker is a nicety
        }
      }

      const copy = () => {
        const text = parts.text
        if (text === '') return
        const done = () => ui.set((state) => ({ ...state, notice: t('copy.done') }))
        const failed = () => ui.set((state) => ({ ...state, notice: t('copy.failed') }))
        try {
          if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, failed)
          else failed()
        } catch {
          failed()
        }
      }

      return h(
        'div',
        { className: 'sm-userRow', ref: rowRef },
        beforeMessage,
        segments
          ? h(
              React.Fragment,
              null,
              prepared.attachments.length > 0 || prepared.extraBlocks.length > 0
                ? renderFactorySlot('conversation.chat.user.content', {
                    content: { ...prepared, text: '' },
                    loadImage,
                    facts,
                    interactive: true,
                  })
                : null,
              h(
                'div',
                { className: 'sm-ownBubble', 'data-message-bubble': '', 'data-text-interaction-source': '' },
                segments.map((segment, index) =>
                  segment.kind === 'quote'
                    ? h(
                        'span',
                        {
                          key: index,
                          className: 'sm-sentQuote',
                          title: [segment.turn ? formatTemplate(t('turn.label'), { turn: segment.turn }) : '', roleLabel(segment.role), segment.text].filter(Boolean).join(' · '),
                        },
                        icon('quote', 12),
                        h('span', { className: 'sm-sentQuoteText' }, quoteLabel(segment.text)),
                      )
                    : h('span', { key: index, className: 'sm-ownText' }, segment.text.replace(/^\n+|\n+$/gu, '')),
                ),
              ),
            )
          : renderFactorySlot('conversation.chat.user.content', { content: prepared, loadImage, facts, interactive: true }),
        h(
          'div',
          { className: 'sm-foot' },
          h(
            'div',
            { className: 'sm-actions' },
            h(
              'button',
              { type: 'button', className: 'sm-actionBtn', title: t('copy.action'), onClick: copy },
              icon('copy', 13),
              h('span', null, t('copy.action')),
            ),
            h(
              'button',
              { type: 'button', className: 'sm-actionBtn', title: t('edit.action'), onClick: () => editors.set({ key: rowKey }) },
              icon('pencil', 13),
              h('span', null, t('edit.action')),
            ),
            h(
              'button',
              { type: 'button', className: 'sm-actionBtn', title: t('quote.whole'), onClick: quote },
              icon('quote', 13),
              h('span', null, t('quote.action')),
            ),
            extraUserActions,
          ),
          // The clock is metadata, not an action: it stays put while the buttons
          // fade in, which is what the transcript does everywhere else.
          h('span', { className: 'sm-time' }, clockText(data.time)),
        ),
      )
    })

    // ------------------------------------------------------------- selected text

    // DSH owns the selection pill and its primary quote action. Add only
    // the secondary "quoted ask" entry to that pill instead of drawing a second
    // toolbar over it. readText() is the host's validated selection API.
    function SelectionAskAction(props) {
      const ask = () => {
        let text = ''
        try {
          text = typeof props.readText === 'function' ? String(props.readText() ?? '') : ''
        } catch {
          // the selection may have vanished; try the DOM below
        }
        let range
        let source
        try {
          const selection = window.getSelection()
          if (selection && selection.rangeCount > 0) {
            range = selection.getRangeAt(0).cloneRange()
            source = sourceOfNode(range.startContainer)
            if (text === '') text = selection.toString()
          }
        } catch {
          // a source label is optional context
        }
        try { props.dismiss?.() } catch { /* already closed */ }
        try { props.clearSelection?.() } catch { /* nothing left to clear */ }
        const trimmed = text.trim().slice(0, QUOTE_TEXT_LIMIT)
        if (trimmed === '') return
        openSideAsk({ quote: trimmed, source, sessionId: props.sessionId })
        if (range) markQuoted(range, source, 'panel')
      }
      return h(
        'button',
        {
          type: 'button',
          className: 'sm-selAction',
          title: t('ask.open'),
          onPointerDown: (event) => event.preventDefault(),
          onClick: ask,
        },
        icon('side', 14),
        h('span', null, t('ask.action')),
      )
    }

    // ----------------------------------------------------------- side-ask panel

    /**
     * One row of the temp-ask thread. React.memo keeps every settled row out
     * of the streaming re-render: the thread array copies row references, so a
     * delta that replaces only the last row leaves the earlier props identical.
     */
    const SideAskRow = React.memo(function SideAskRow({ row, streaming }) {
      const [copied, setCopied] = React.useState(false)
      React.useEffect(() => {
        if (!copied) return undefined
        const timer = setTimeout(() => setCopied(false), 1600)
        return () => clearTimeout(timer)
      }, [copied])
      if (row.role === 'user') {
        return h('div', { className: 'sm-bubbleRow sm-bubbleRowUser' }, h('div', { className: 'sm-bubble sm-bubbleUser' }, row.text))
      }
      const hasReasoning = typeof row.reasoning === 'string' && row.reasoning.trim() !== ''
      const empty = row.text === ''
      const canCopy = !streaming && !empty
      const copy = () => {
        const failed = () => ui.set((state) => ({ ...state, notice: t('copy.failed') }))
        try {
          if (navigator.clipboard?.writeText) navigator.clipboard.writeText(row.text).then(() => setCopied(true), failed)
          else failed()
        } catch {
          failed()
        }
      }
      return h(
        'div',
        { className: 'sm-bubbleRow sm-bubbleRowAnswer' },
        h(
          'div',
          { className: 'sm-bubble sm-bubbleAnswer' },
          hasReasoning
            ? h(
                'details',
                { className: 'sm-think', open: streaming && row.text.trim() === '' ? true : undefined },
                h('summary', null, t('ask.thinkingLabel')),
                h('div', { className: 'sm-thinkBody' }, row.reasoning),
              )
            : null,
          empty && streaming
            ? (hasReasoning ? null : t('ask.thinking'))
            : empty
              ? t('ask.noText')
              : h('div', { className: 'sm-markdown' }, renderMarkdown(row.text)),
        ),
        canCopy
          ? h(
              'div',
              { className: 'sm-answerActions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'sm-actionBtn',
                  title: copied ? t('copy.done') : t('ask.copy'),
                  'aria-label': copied ? t('copy.done') : t('ask.copy'),
                  onClick: copy,
                },
                icon(copied ? 'check' : 'copy', 13),
                h('span', null, copied ? t('copy.done') : t('copy.action')),
              ),
            )
          : null,
      )
    })

    /**
     * Pure form: drop an empty failed/stopped answer. Its user question is only
     * removed when the same question is being restored into the draft; if the
     * user has already typed a new question, keep the old one in the thread so
     * neither prompt is lost.
     */
    function withoutEmptyAnswer(current, question, restoreQuestion) {
      const next = current.slice()
      const last = next[next.length - 1]
      if (!last || last.role !== 'assistant' || last.text.trim() !== '') return current
      next.pop()
      const previous = next[next.length - 1]
      if (restoreQuestion && previous && previous.role === 'user' && previous.text === question) next.pop()
      return next
    }

    function rollbackEmptyAnswer(setThread, question, restoreQuestion) {
      setThread((current) => withoutEmptyAnswer(current, question, restoreQuestion))
    }

    function SideAskBody(props) {
      const state = React.useSyncExternalStore(sideAsk.subscribe, sideAsk.get, sideAsk.get)
      const request = state.request
      // The tab slot is session-scoped. Deriving the owner from the live prop (instead
      // of freezing it in state) keeps a reused panel instance from querying the old
      // conversation after the sidebar moves to another Session.
      const panelKey = props.sessionId
      const sessionId = panelKey || ''
      const [stateKey, setStateKey] = React.useState(panelKey)
      const [quote, setQuote] = React.useState(() => panelStateFor(panelKey).quote)
      const [quoteSource, setQuoteSource] = React.useState(() => panelStateFor(panelKey).quoteSource)
      const [thread, setThread] = React.useState(() => panelStateFor(panelKey).thread)
      const [draft, setDraft] = React.useState(() => panelStateFor(panelKey).draft)
      const [branchAt, setBranchAt] = React.useState(() => panelStateFor(panelKey).branchAt ?? 0)
      // Where the panel's background currently reaches: the same as branchAt until a
      // follow-up pulls newer turns in, then later than it.
      const [syncedAt, setSyncedAt] = React.useState(() => panelStateFor(panelKey).syncedAt ?? 0)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [confirmClear, setConfirmClear] = React.useState(false)
      const activeRequestRef = React.useRef(null)
      const parkedPanelRef = React.useRef(null)
      const draftRef = React.useRef('')
      draftRef.current = draft
      // Adjust state while rendering when the slot rebinds to another Session, so old
      // state can never be written into the new Session's in-memory panel.
      if (stateKey !== panelKey) {
        const active = activeRequestRef.current
        if (active && stateKey) {
          const restoreQuestion = draft.trim() === ''
          parkedPanelRef.current = {
            key: stateKey,
            thread: withoutEmptyAnswer(thread, active.question, restoreQuestion),
            draft: restoreQuestion ? active.question : draft,
          }
        }
        setStateKey(panelKey)
        const saved = panelStateFor(panelKey)
        setThread(saved.thread)
        setDraft(saved.draft)
        setQuote(saved.quote)
        setQuoteSource(saved.quoteSource)
        setBranchAt(saved.branchAt ?? 0)
        setSyncedAt(saved.syncedAt ?? 0)
        setBusy(false)
        setError(null)
        setConfirmClear(false)
      }
      // Which conversation this panel belongs to: the title of the Session it was
      // opened from, read from the same catalog the sidebar renders.
      const baseTitle = React.useMemo(() => {
        try {
          const snapshot = ctx?.sessions?.list?.getSnapshot?.()
          const entry = snapshot?.byId?.[sessionId]
          return typeof entry?.title === 'string' ? entry.title : ''
        } catch {
          return ''
        }
      }, [sessionId])
      const scrollRef = React.useRef(null)
      const threadRef = React.useRef([])
      const seenRequest = React.useRef(0)
      const inputRef = React.useRef(null)
      const panelKeyRef = React.useRef(panelKey)
      panelKeyRef.current = panelKey
      const invalidateActive = React.useCallback(() => {
        const active = activeRequestRef.current
        if (!active) return null
        activeRequestRef.current = null
        try { active.controller.abort() } catch { /* already aborted */ }
        return active
      }, [])
      // The temp-ask box grows with its draft, but only up to a few lines —
      // past that it scrolls so the panel keeps room for the thread.
      const PANEL_INPUT_MAX_HEIGHT = 152
      const growInput = () => {
        const node = inputRef.current
        if (!node) return
        node.style.height = 'auto'
        const height = node.scrollHeight
        // A hidden (keepMounted) tab reports 0; leave the height alone then and
        // let the next focus/change grow it once it is actually laid out.
        if (height > 0) node.style.height = `${Math.min(height, PANEL_INPUT_MAX_HEIGHT)}px`
      }
      React.useLayoutEffect(growInput, [draft])

      // Rebinding a live panel instance parks the previous stream. The Host sees the
      // response close and aborts its model call; stale callbacks are ignored by token.
      React.useEffect(() => {
        const parked = parkedPanelRef.current
        if (parked) {
          parkedPanelRef.current = null
          rememberPanel(parked.key, { thread: parked.thread, draft: parked.draft })
        }
        invalidateActive()
      }, [panelKey, invalidateActive])

      React.useEffect(() => {
        rememberPanel(panelKey, { syncedAt })
      }, [syncedAt, panelKey])

      React.useEffect(() => {
        rememberPanel(panelKey, { thread })
      }, [thread, panelKey])
      React.useEffect(() => {
        rememberPanel(panelKey, { draft })
      }, [draft, panelKey])
      React.useEffect(() => {
        rememberPanel(panelKey, { quote, quoteSource })
      }, [quote, quoteSource, panelKey])

      // Stamp when this panel first appeared so its header can still say which
      // moment the thread started from. No Host session is created for it.
      React.useEffect(() => {
        if (!panelKey || panelStateFor(panelKey).branchAt) return
        const openedAt = Date.now()
        setBranchAt(openedAt)
        rememberPanel(panelKey, { branchAt: openedAt })
      }, [panelKey])

      const cancelActive = React.useCallback((rollback) => {
        // Aborting the fetch closes the response; the Host watches that close and
        // aborts the model call. Detaching the active request first makes every
        // pending callback from the old request a no-op, even if a new ask starts
        // immediately afterwards.
        const active = invalidateActive()
        setBusy(false)
        if (active && rollback) {
          const restoreQuestion = draftRef.current.trim() === ''
          setDraft((current) => (current.trim() === '' ? active.question : current))
          rollbackEmptyAnswer(setThread, active.question, restoreQuestion)
        }
        return active
      }, [invalidateActive])

      const stop = React.useCallback(() => {
        cancelActive(true)
      }, [cancelActive])

      React.useEffect(() => {
        if (!confirmClear) return undefined
        const timer = setTimeout(() => setConfirmClear(false), 3000)
        return () => clearTimeout(timer)
      }, [confirmClear])

      const clearThread = () => {
        setConfirmClear(false)
        cancelActive(false)
        setThread([])
        setError(null)
        setQuote('')
        setQuoteSource('')
        clearMarks('panel')
      }

      React.useEffect(() => {
        // Every selection publishes a request. A new quote joins the existing
        // thread as the quote for the NEXT question; it never wipes the thread
        // or aborts an answer already in flight.
        if (!request || request.nonce === seenRequest.current) return
        // Every Session owns its own temp-ask tab, so a request aimed at another
        // conversation must be left for that conversation's panel.
        if (request.sessionId && request.sessionId !== panelKey) return
        seenRequest.current = request.nonce
        setError(null)
        setQuote(request.quote || '')
        setQuoteSource(request.sourceLabel || '')
        if (!panelStateFor(panelKey).branchAt) {
          const openedAt = Date.now()
          setBranchAt(openedAt)
          setSyncedAt(openedAt)
          rememberPanel(panelKey, { branchAt: openedAt, syncedAt: openedAt })
        }
        sideAsk.set({ request: null })
      }, [request, panelKey])

      React.useEffect(() => () => {
        invalidateActive()
        clearMarks('panel')
        // A session switch parks a thread; an explicit tab close discards it.
        // No session or log existed for it in the first place.
        const key = panelKeyRef.current
        if (key) panelMemory.delete(key)
      }, [invalidateActive])

      // Follow the newest output only while the reader is already at the bottom:
      // scrolling up to read is not undone by the next streamed chunk.
      const stickRef = React.useRef(true)
      const onPanelScroll = () => {
        const node = scrollRef.current
        if (!node) return
        stickRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
      }

      React.useEffect(() => {
        threadRef.current = thread
        const node = scrollRef.current
        if (node && stickRef.current) node.scrollTop = node.scrollHeight
      }, [thread])

      const send = async () => {
        const question = draft.trim()
        if (question === '' || busy || activeRequestRef.current) return
        setError(null)
        setDraft('')
        const history = threadRef.current.map((row) => ({ role: row.role, text: row.text }))
        // Asking a new question means the reader wants to see the answer: follow again.
        stickRef.current = true
        setThread((current) => [...current, { role: 'user', text: question }, { role: 'assistant', text: '', reasoning: '' }])
        setBusy(true)
        const controller = new AbortController()
        const active = { controller, question }
        activeRequestRef.current = active
        const isCurrent = () => activeRequestRef.current === active

        // Chunks arrive many times a second. Buffer them and flush on a short
        // cadence: a long answer then re-parses its Markdown and re-renders its
        // row at most ~20 times per second instead of once per token/frame.
        const pending = { text: '', reasoning: '', timer: null, started: false }
        const flush = () => {
          pending.timer = null
          if (!isCurrent()) {
            pending.text = ''
            pending.reasoning = ''
            return
          }
          if (pending.text === '' && pending.reasoning === '') return
          const text = pending.text
          const reasoning = pending.reasoning
          pending.text = ''
          pending.reasoning = ''
          setThread((current) => {
            const next = current.slice()
            const last = next[next.length - 1]
            if (last && last.role === 'assistant') {
              next[next.length - 1] = {
                ...last,
                text: last.text + text,
                reasoning: (last.reasoning ?? '') + reasoning,
              }
            }
            return next
          })
        }
        const cancelFlush = () => {
          if (pending.timer === null) return
          clearTimeout(pending.timer)
          pending.timer = null
        }
        const schedule = () => {
          if (!isCurrent() || pending.timer !== null) return
          // Show the first delta as soon as it arrives; later deltas share the
          // bounded cadence so streaming still feels live without parsing
          // Markdown on every animation frame.
          if (!pending.started) {
            pending.started = true
            flush()
            return
          }
          pending.timer = setTimeout(flush, STREAM_FLUSH_MS)
        }
        const onDelta = (delta) => {
          if (!isCurrent()) return
          pending.text += delta
          schedule()
        }
        const onReasoning = (delta) => {
          if (!isCurrent()) return
          pending.reasoning += delta
          schedule()
        }
        // Apply whatever the last frame buffered before deciding whether the
        // answer bubble is empty or the stream is over.
        const settle = () => {
          if (pending.text === '' && pending.reasoning === '') return
          cancelFlush()
          flush()
        }
        try {
          // The Host answers with a plain model stream: no DSH Agent or Session
          // is created, so there is no tool surface to leak and nothing to delete
          // on disk. The whole QA thread lives only in this module's memory.
          await streamSideAsk({
            sessionId,
            quote,
            quoteSource,
            question,
            thread: history,
            signal: controller.signal,
            onDelta,
            onReasoning,
          })
          if (!isCurrent()) return
          settle()
          setSyncedAt(Date.now())
        } catch (failure) {
          settle()
          if (!isCurrent()) return
          const aborted = failure?.name === 'AbortError' || controller.signal.aborted
          if (!aborted) {
            setError(String(failure?.message ?? failure))
          }
          // Retry starts from the same draft unless the user already typed a new
          // question. A failed ask with no answer text is removed as one turn, so
          // clicking Send again never duplicates the question in the thread.
          const restoreQuestion = draftRef.current.trim() === ''
          setDraft((current) => (current.trim() === '' ? question : current))
          rollbackEmptyAnswer(setThread, question, restoreQuestion)
        } finally {
          cancelFlush()
          if (isCurrent()) {
            settle()
            activeRequestRef.current = null
            setBusy(false)
          }
        }
      }

      const onKeyDown = (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent?.isComposing) {
          event.preventDefault()
          void send()
        }
      }

      return h(
        'div',
        { className: 'sm-panel' },
        h(
          'div',
          { className: 'sm-panelHead' },
          h(
            'div',
            { className: 'sm-panelHeadText' },
            h('div', { className: 'sm-panelTitleRow' },
              h('span', { className: 'sm-panelTitle' }, t('ask.title')),
              baseTitle ? h('span', { className: 'sm-panelBase', title: baseTitle }, formatTemplate(t('ask.base'), { title: baseTitle })) : null,
              branchAt
                ? h(
                    'span',
                    { className: 'sm-panelAt', title: t('ask.branchAtHint') },
                    formatTemplate(t('ask.branchAt'), { time: clockText(branchAt) }),
                    syncedAt > branchAt + 60_000 ? ` · ${formatTemplate(t('ask.syncedTo'), { time: clockText(syncedAt) })}` : '',
                  )
                : null,
            ),
            h('div', { className: 'sm-panelSub' }, t('ask.ephemeral')),
          ),
          thread.length > 0
            ? (confirmClear
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'sm-clearConfirm',
                      title: t('ask.clearConfirm'),
                      onClick: clearThread,
                    },
                    t('ask.clearConfirm'),
                  )
                : h(
                    'button',
                    {
                      type: 'button',
                      className: 'sm-iconBtn',
                      title: t('ask.clear'),
                      'aria-label': t('ask.clear'),
                      onClick: () => setConfirmClear(true),
                    },
                    icon('trash', 15),
                  ))
            : null,
        ),
        h(
          'div',
          { className: 'sm-panelScroll', ref: scrollRef, onScroll: onPanelScroll },
          thread.map((row, index) =>
            h(SideAskRow, { key: index, row, streaming: busy && index === thread.length - 1 }),
          ),
          error ? h('div', { className: 'sm-panelError' }, error) : null,
        ),
        h(
          'div',
          { className: 'sm-panelCompose' },
          quote !== ''
            ? h(
                'div',
                { className: 'sm-quoteRow' },
                h(
                  'div',
              { className: 'sm-quoteChip', title: quoteSource === '' ? quote : formatTemplate(t('quote.from'), { source: quoteSource, quote }) },
                  icon('quote', 12),
                  h('span', { className: 'sm-quoteChipLabel' }, quoteLabel(quote)),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'sm-quoteChipClear',
                      title: t('ask.clearQuote'),
                      'aria-label': t('ask.clearQuote'),
                      onClick: () => {
                        setQuote('')
                        setQuoteSource('')
                        clearMarks('panel')
                      },
                    },
                    icon('close', 10),
                  ),
                ),
              )
            : null,
          h(
            'div',
            { className: 'sm-composeRow' },
            h('textarea', {
              className: 'sm-panelInput',
              ref: inputRef,
              'aria-label': t('ask.placeholder'),
              value: draft,
              rows: 1,
              placeholder: t('ask.placeholder'),
              onChange: (event) => setDraft(event.target.value),
              onFocus: growInput,
              onKeyDown,
            }),
            busy
              ? h('button', { type: 'button', className: 'sm-stopBtn', title: t('ask.stop'), 'aria-label': t('ask.stop'), onClick: stop }, icon('stop', 14))
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'sm-sendBtn',
                    title: t('ask.send'),
                    'aria-label': t('ask.send'),
                    disabled: draft.trim() === '',
                    onClick: () => void send(),
                  },
                  icon('send', 16),
                ),
          ),
        ),
      )
    }

    // ------------------------------------------------------- delete menu entry

    function DeleteMenuItem(props) {
      const { sessionId, displayTitle, useWorkspaces, useMenuOpenState } = props
      const archived =
        typeof useWorkspaces === 'function'
          ? useWorkspaces((state) => Array.isArray(state?.archivedSessionIds) && state.archivedSessionIds.includes(sessionId))
          : false
      const openState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : [false, () => {}]
      const setMenuOpen = openState[1]
      // The row menu offers the same entry everywhere: a live conversation is
      // archived on the way in, and the delete route takes it from there.
      return h(
        'button',
        {
          type: 'button',
          role: 'menuitem',
          className: 'sm-menuItem sm-menuItemDanger',
          onClick: () => {
            setMenuOpen(false)
            openDialog({ kind: 'delete', sessionId, title: displayTitle, archived, busy: false, error: null })
          },
        },
        icon('trash', 14),
        h('span', { className: 'sm-menuLabel' }, t('delete.menu')),
      )
    }

    // ------------------------------------------------------------------ dialogs

    function DialogShell({ children, onClose, width, label }) {
      const dialogRef = React.useRef(null)
      const closeRef = React.useRef(onClose)
      closeRef.current = onClose
      React.useEffect(() => {
        const dialog = dialogRef.current
        if (!dialog) return undefined
        const previous = document.activeElement
        const items = () => Array.from(dialog.querySelectorAll(
          'button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
        )).filter((item) => item.offsetWidth > 0 || item.offsetHeight > 0)
        dialog.focus()
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeRef.current()
            return
          }
          if (event.key !== 'Tab') return
          const list = items()
          if (list.length === 0) {
            event.preventDefault()
            dialog.focus()
            return
          }
          const first = list[0]
          const last = list[list.length - 1]
          const active = document.activeElement
          if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && (active === last || active === dialog || !dialog.contains(active))) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          if (previous && typeof previous.focus === 'function' && previous.isConnected) previous.focus()
        }
      }, [])
      return h(
        'div',
        { className: 'sm-mask', onMouseDown: (event) => { if (event.target === event.currentTarget) closeRef.current() } },
        h('div', {
          ref: dialogRef,
          className: 'sm-dialog',
          style: width ? { width } : undefined,
          role: 'dialog',
          'aria-modal': true,
          'aria-label': label,
          tabIndex: -1,
        }, children),
      )
    }

    function VersionDialog({ dialog }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      // Default to Archive on every open. Choosing permanent deletion is a
      // one-dialog decision, never a sticky destructive preference.
      const [archiveOld, setArchiveOld] = React.useState(true)
      // State alone cannot stop a second click that lands before the re-render.
      const runningRef = React.useRef(false)

      const run = async (overwrite) => {
        if (runningRef.current) return
        runningRef.current = true
        setBusy(true)
        setError(null)
        let archiveError = null
        let droppedError = false
        let deletionDeferred = false
        let childId = null
        let promptAccepted = false
        try {
          // Read every attachment back before forking: a failed read must not leave
          // a half-built branch behind, and dropping an attachment silently is worse.
          const prepared = await preparePromptParts(dialog.content, dialog.text, dialog.loadImage)
          if (prepared.unreadable > 0) throw new Error(formatTemplate(t('edit.imageFailed'), { count: prepared.unreadable }))
          childId = await ctx.sessions.fork({
            sessionId: dialog.sessionId,
            atSeq: dialog.boundary,
            // A branch keeps its own visible identity; an overwrite must read as the
            // same conversation, so it inherits the title unchanged.
            increaseTitle: !overwrite,
          })
          await ctx.sessions.using(childId, { source: 'controllerOperation' }, async (reference) => {
            await reference.ready
            // File receipts are scoped to the Session that stages them, so upload
            // after the fork and submit only receipts issued for this child.
            const { parts, unreadable } = await promptPartsOf(prepared, childId)
            if (unreadable > 0) throw new Error(formatTemplate(t('edit.uploadFailed'), { count: unreadable }))
            const result = await reference.binding.session.prompt(parts, 'queue')
            if (result && result.ok === false) throw new Error(result.error?.message ?? 'prompt rejected')
            promptAccepted = true
            ctx.uiWorkspace.openSession(childId)
          })
          if (overwrite) {
            // Rewinding a conversation is a fork at that boundary in this host, so
            // the old one has to go somewhere: Archived hides it but keeps it
            // recoverable. When deleting is chosen, the Host archives it and
            // either removes it now or queues it for the next startup.
            if (archiveOld) {
              try {
                await ctx.workspaces.archiveSession(dialog.sessionId, { stopActivity: true })
              } catch (failure) {
                archiveError = String(failure?.message ?? failure)
              }
            } else {
              try {
                const result = await postJson('/delete', { sessionId: dialog.sessionId })
                deletionDeferred = result?.deferred === true
                try {
                  await ctx.sessions.refresh()
                } catch {
                  // the catalog refresh is best effort
                }
              } catch {
                droppedError = true
                // The overwrite already created and opened the new version.
                // Keep the original out of the active list if archiving still works.
                try {
                  await ctx.workspaces.archiveSession(dialog.sessionId, { stopActivity: true })
                } catch (archiveFailure) {
                  archiveError = String(archiveFailure?.message ?? archiveFailure)
                }
              }
            }
          }
          closeDialog()
          if (archiveError) ui.set((state) => ({ ...state, notice: formatTemplate(t('version.archiveFailed'), { message: archiveError }) }))
          else if (droppedError) ui.set((state) => ({ ...state, notice: t('version.notDeleted') }))
          else if (deletionDeferred) ui.set((state) => ({ ...state, notice: t('delete.deferred') }))
        } catch (failure) {
          const reason = String(failure?.message ?? failure)
          if (childId !== null && promptAccepted) {
            // The branch exists and its prompt was accepted; only opening it failed.
            setError(formatTemplate(t('version.createdNotOpened'), { id: childId, message: reason }))
          } else if (childId !== null) {
            // The fork exists but never received the edited prompt: remove the
            // empty copy so a retry does not pile up orphan branches.
            let note = formatTemplate(t('version.orphanLeft'), { id: childId })
            try {
              await postJson('/delete', { sessionId: childId })
              note = t('version.orphanCleaned')
              try { await ctx.sessions.refresh() } catch { /* catalog refresh is best effort */ }
            } catch {
              // Keep the note naming the leftover id.
            }
            setError(`${formatTemplate(t('version.failed'), { message: reason })}${note}`)
          } else {
            setError(formatTemplate(t('version.failed'), { message: reason }))
          }
          setBusy(false)
        } finally {
          runningRef.current = false
        }
      }

      return h(
        DialogShell,
        { onClose: busy ? () => {} : closeDialog, label: t('version.title') },
        h('div', { className: 'sm-dialogTitle' }, t('version.title')),
        h('div', { className: 'sm-dialogHint' }, t('version.hint')),
        h('div', { className: 'sm-choiceList' },
          h(
            'div',
            { className: 'sm-choice sm-choiceStack' },
            h(
              'button',
              { type: 'button', className: 'sm-choiceHit', disabled: busy, onClick: () => void run(true) },
              h('span', { className: 'sm-choiceTitle' }, t('version.overwrite')),
              h('span', { className: 'sm-choiceDesc' }, t('version.overwriteDesc')),
            ),
            h(
              'label',
              { className: 'sm-choiceOpt' },
              h('input', {
                type: 'checkbox',
                checked: archiveOld,
                disabled: busy,
                onChange: (event) => setArchiveOld(event.target.checked),
              }),
              h('span', null, t('version.archiveOld')),
            ),
          ),
          h(
            'button',
            { type: 'button', className: 'sm-choice', disabled: busy, onClick: () => void run(false) },
            h('span', { className: 'sm-choiceTitle' }, t('version.branch')),
            h('span', { className: 'sm-choiceDesc' }, t('version.branchDesc')),
          ),
        ),
        busy ? h('div', { className: 'sm-dialogHint' }, t('version.working')) : null,
        error ? h('div', { className: 'sm-dialogError' }, error) : null,
        h(
          'div',
          { className: 'sm-dialogActions' },
          h('button', { type: 'button', className: 'sm-ghostBtn', onClick: busy ? () => {} : closeDialog, disabled: busy }, t('edit.cancel')),
        ),
      )
    }

    function DeleteDialog({ dialog }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(dialog.error || null)
      const runningRef = React.useRef(false)

      const run = async () => {
        if (runningRef.current) return
        runningRef.current = true
        setBusy(true)
        setError(null)
        try {
          // The Host owns the whole operation: archive, guarded removal, and
          // the pending-delete queue for a session still held by this process.
          const result = await postJson('/delete', { sessionId: dialog.sessionId })
          closeDialog()
          if (result?.deferred) ui.set((state) => ({ ...state, notice: t('delete.deferred') }))
          try {
            await ctx.sessions.refresh()
          } catch {
            // the catalog refresh is best effort
          }
        } catch (failure) {
          setError(formatTemplate(t('delete.failed'), { message: String(failure?.message ?? failure) }))
          setBusy(false)
        } finally {
          runningRef.current = false
        }
      }

      return h(
        DialogShell,
        { onClose: busy ? () => {} : closeDialog, width: 460, label: t('delete.title') },
        h('div', { className: 'sm-dialogTitle' }, t('delete.title')),
        h('div', { className: 'sm-dialogHint' }, t('delete.body')),
        dialog.archived === false ? h('div', { className: 'sm-dialogHint sm-dialogHintSmall' }, t('delete.archiveFirst')) : null,
        dialog.title ? h('div', { className: 'sm-dialogNote' }, formatTemplate(t('delete.note'), { title: dialog.title })) : null,
        h('div', { className: 'sm-dialogHint sm-dialogHintSmall' }, t('delete.liveHint')),
        busy ? h('div', { className: 'sm-dialogHint' }, t('delete.working')) : null,
        error ? h('div', { className: 'sm-dialogError' }, error) : null,
        h(
          'div',
          { className: 'sm-dialogActions' },
          h('button', { type: 'button', className: 'sm-ghostBtn', onClick: busy ? () => {} : closeDialog, disabled: busy }, t('delete.cancel')),
          h('button', { type: 'button', className: 'sm-dangerBtn', onClick: () => void run(), disabled: busy }, t('delete.confirm')),
        ),
      )
    }

    function NoticeDialog({ dialog }) {
      return h(
        DialogShell,
        { onClose: closeDialog, width: 380, label: dialog.text },
        h('div', { className: 'sm-dialogHint' }, dialog.text),
        h(
          'div',
          { className: 'sm-dialogActions' },
          h('button', { type: 'button', className: 'sm-primaryBtn', onClick: closeDialog }, t('common.close')),
        ),
      )
    }

    function OverlayHost() {
      const state = React.useSyncExternalStore(ui.subscribe, ui.get, ui.get)
      const dialog = state.dialog
      let node = null
      if (dialog?.kind === 'version') node = h(VersionDialog, { key: 'version', dialog })
      else if (dialog?.kind === 'delete') node = h(DeleteDialog, { key: 'delete', dialog })
      else if (dialog?.kind === 'notice') node = h(NoticeDialog, { key: 'notice', dialog })

      React.useEffect(() => {
        if (!state.notice) return undefined
        const timer = setTimeout(() => ui.set((current) => ({ ...current, notice: null })), 4000)
        return () => clearTimeout(timer)
      }, [state.notice])

      return h(
        React.Fragment,
        null,
        h(QuotedHighlights),
        node,
        state.notice ? h('div', { className: 'sm-toast', role: 'status', 'aria-live': 'polite' }, state.notice) : null,
      )
    }

    /**
     * Keeps the soft highlight on every quoted passage until its quote is gone.
     * The mark itself is the only marker: no badge, no numbering, no overlay.
     */
    function QuotedHighlights() {
      const state = React.useSyncExternalStore(marks.subscribe, marks.get, marks.get)

      React.useEffect(() => {
        try {
          const registry = globalThis.CSS?.highlights
          if (!registry) return
          const ranges = marks
            .get()
            .marks.map((item) => item.range)
            .filter((range) => range && range.startContainer?.isConnected)
          if (ranges.length === 0 || typeof Highlight !== 'function') registry.delete('sm-quoted')
          else registry.set('sm-quoted', new Highlight(...ranges))
        } catch {
          // the highlight is decorative
        }
      }, [state])

      return null
    }

    // ------------------------------------------------------------- dock entry

    /** Whether the resident composer currently owns focus (its caret is live). */
    function composerHasFocus() {
      const card = document.querySelector('[data-composer-card]')
      const active = document.activeElement
      return Boolean(card && active && card.contains(active))
    }

    /** Publishes the session's composer actions to the root-scope overlay. */
    function ComposerBridge(props) {
      const { sessionId, inputActions } = props
      const draft = typeof props.useInput === 'function' ? props.useInput((state) => state.draft) : ''
      const revision = typeof props.useInput === 'function' ? props.useInput((state) => state.draftRev) : 0
      const quoteRefs = typeof props.useInput === 'function'
        ? props.useInput((state) => {
            const occurrences = state?.occurrences
            if (!Array.isArray(occurrences)) return ''
            const refs = []
            for (const occurrence of occurrences) {
              if (occurrence?.source === QUOTE_SOURCE && typeof occurrence.ref === 'string' && occurrence.ref !== '') {
                refs.push(occurrence.ref)
              }
            }
            return refs.join('\n')
          })
        : ''
      const draftRef = React.useRef('')
      draftRef.current = typeof draft === 'string' ? draft : ''
      const revisionRef = React.useRef(0)
      revisionRef.current = typeof revision === 'number' ? revision : 0
      const quoteRefsRef = React.useRef('')
      quoteRefsRef.current = typeof quoteRefs === 'string' ? quoteRefs : ''
      /**
       * Last caret the composer owned, as a draft offset plus the revision it was
       * read at. Selecting transcript text always takes the DOM selection away, so
       * without this the caret is gone exactly when a quote is asked for.
       */
      const caretRef = React.useRef({ at: null, rev: -1, sessionId: null })

      React.useEffect(() => {
        const onSelectionChange = () => {
          if (!composerHasFocus() || typeof inputActions?.captureInsertion !== 'function') return
          try {
            const span = inputActions.captureInsertion()
            if (span && Number.isFinite(span.start)) caretRef.current = { at: span.start, rev: span.draftRev, sessionId }
          } catch {
            // a selection read is advisory only
          }
        }
        document.addEventListener('selectionchange', onSelectionChange)
        return () => document.removeEventListener('selectionchange', onSelectionChange)
      }, [inputActions, sessionId])

      React.useEffect(() => {
        // A passage stays tinted only while the draft still carries its quote;
        // deleting the chip (or sending) drops the tint with it.
        const text = draftRef.current || ''
        dropMarks((item) => item.owner === 'draft' && item.payload !== '' && !text.includes(item.payload))
      }, [draft, revision])

      React.useEffect(() => {
        if (!sessionId) return undefined
        // `draftRev` is per composer shell and starts over at 0, so a remembered
        // offset must also name the session it was read in — otherwise a quote
        // in another conversation could be inserted at a stale position.
        caretRef.current = { at: null, rev: -1, sessionId }
        const api = {
          sessionId,
          getDraft: () => draftRef.current,
          getQuoteRefs: () => (quoteRefsRef.current === '' ? [] : quoteRefsRef.current.split('\n')),
          setDraft: (text) => {
            if (typeof inputActions?.setDraft === 'function') inputActions.setDraft(text)
          },
          /**
           * Insert the quote as a real reference chip at the composer's caret, so
           * chips and typed text interleave.
           *
           * Offsets here are DETECT coordinates, where a chip counts as one
           * placeholder character — not the clipboard projection, where a chip
           * expands to its whole quoted text. `captureInsertion()` already answers
           * in detect coordinates and falls back to the end of the document, so it
           * is the only safe source for both the caret and the "append" position.
           */
          insertQuote: (text, source) => {
            try {
              const scope = ctx?.sessions?.scope?.(sessionId)
              const conversation = ctx?.get?.('conversation')
              const input = scope && conversation?.input?.for?.(scope)
              if (!scope || !input || typeof input.insertReference !== 'function') return false
              const capture = typeof inputActions?.captureInsertion === 'function' ? inputActions.captureInsertion() : null
              if (!capture || !Number.isFinite(capture.start)) return false
              const end = Number.isFinite(capture.end) ? capture.end : capture.start
              const rev = Number.isFinite(capture.draftRev) ? capture.draftRev : revisionRef.current
              const remembered = caretRef.current
              let at = end
              if (composerHasFocus()) at = capture.start
              else if (remembered.at !== null && remembered.rev === rev && remembered.sessionId === sessionId) at = Math.min(remembered.at, end)
              at = Math.max(0, Math.min(at, end))
              const id = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
              const payload = quotePayload(text, source, sessionId)
              if (!putQuote(id, payload)) return false
              const label = quoteLabel(text)
              let inserted = false
              try {
                inserted = input.insertReference(
                  {
                    source: QUOTE_SOURCE,
                    ref: id,
                    label,
                    appearance: 'session',
                    clipboardText: payload,
                  },
                  { start: at, end: at, draftRev: rev },
                ) === true
              } catch {
                inserted = false
              }
              if (!inserted) dropQuote(id)
              // The insert moves the caret past the chip; forget the old offset so the
              // next quote appends after this one instead of reusing a stale position.
              if (inserted) caretRef.current = { at: null, rev: -1, sessionId }
              return inserted
            } catch {
              return false
            }
          },
          /**
           * Plain-text quote at the same caret, used when the chip path refuses
           * (for example with no retained Session generation).
           */
          insertQuoteText: (text, source) => {
            try {
              if (typeof inputActions?.insertText !== 'function' || typeof inputActions?.captureInsertion !== 'function') return false
              const capture = inputActions.captureInsertion()
              if (!capture || !Number.isFinite(capture.start)) return false
              const end = Number.isFinite(capture.end) ? capture.end : capture.start
              const remembered = caretRef.current
              let at = end
              if (composerHasFocus()) at = capture.start
              else if (remembered.at !== null && remembered.rev === capture.draftRev && remembered.sessionId === sessionId) at = Math.min(remembered.at, end)
              at = Math.max(0, Math.min(at, end))
              return inputActions.insertText(`${quotePayload(text, source, sessionId)}\n\n`, { start: at, end: at, draftRev: capture.draftRev }) === true
            } catch {
              return false
            }
          },
        }
        composers.bySession.set(sessionId, api)
        composers.active = sessionId
        return () => {
          if (composers.bySession.get(sessionId) === api) composers.bySession.delete(sessionId)
          if (composers.active === sessionId) composers.active = null
        }
      }, [sessionId, inputActions])

      return null
    }

    // ------------------------------------------------------------------- styles

    const CSS = `
.sm-userRow{display:flex;flex-direction:column;align-items:flex-end;gap:6px;min-width:0}
.sm-foot{display:flex;align-items:center;gap:8px;height:28px}
.sm-actions{display:flex;align-items:center;gap:8px;height:28px;opacity:0;transition:opacity 80ms}
.sm-userRow:hover .sm-actions,.sm-actions:focus-within{opacity:1}
@media (hover:none){.sm-actions{opacity:1}}
.sm-actionBtn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 7px;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background .1s,color .1s}
.sm-actionBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary)}
.sm-actionBtn svg{width:13px;height:13px}
.sm-time{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:1}

.sm-userRowEditing{align-items:stretch}
.sm-inlineEdit{display:flex;flex-direction:column;gap:8px;box-sizing:border-box;width:min(100%,760px);margin-left:auto;padding:12px 14px;border-radius:16px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,rgba(0,0,0,.12)));background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));box-shadow:0 2px 10px rgba(0,0,0,.06)}
.sm-inlineInput{box-sizing:border-box;width:100%;min-height:46px;max-height:420px;padding:0;border:0;outline:none;resize:none;overflow-y:auto;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:1.65}
.sm-inlineVisual{display:flex;flex-wrap:wrap;gap:6px;min-width:0}
.sm-inlineVisual>div{align-items:flex-start}
/* The quotes this message carries, shown as chips while it is being edited. */
.sm-inlineQuotes{display:flex;flex-wrap:wrap;gap:4px;min-width:0;font-size:13px;line-height:1.65}
.sm-inlineError{font-size:12px;color:var(--dsw-alias-state-error-primary,#d33)}
.sm-inlineFoot{display:flex;align-items:center;justify-content:flex-end;gap:8px}
.sm-inlineHint{margin-right:auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px}
.sm-smallBtn{height:28px;padding:0 14px;font-size:12.5px}

.sm-selAction{display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:1.4;white-space:nowrap;cursor:pointer}
.sm-selAction:hover,.sm-selAction:focus-visible{background:var(--dsw-alias-button-floating-hover,var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)))}
.sm-selAction svg{width:14px;height:14px}

.sm-mask{position:fixed;inset:0;z-index:90;display:grid;place-items:center;background:var(--dsw-alias-bg-mask-1,rgba(15,17,21,.42));backdrop-filter:blur(1px);padding:24px}
.sm-dialog{width:min(560px,94vw);max-height:88vh;overflow:auto;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,transparent));border-radius:16px;padding:20px 22px 18px;box-shadow:var(--dsw-elevation-prominent,0 24px 60px rgba(0,0,0,.3));font-size:14px;line-height:1.6}
.sm-dialogTitle{font-size:16px;font-weight:600;margin-bottom:6px}
.sm-dialogHint{color:var(--dsw-alias-label-secondary);font-size:13px;margin-bottom:12px}
.sm-dialogHintSmall{font-size:12px;color:var(--dsw-alias-label-secondary);margin:10px 0 0}
.sm-dialogNote{margin:2px 0 12px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,transparent);background:var(--dsw-alias-bg-base);font-size:13px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.sm-dialogError{margin-top:10px;color:var(--dsw-alias-state-error-primary,#d33);font-size:13px}
.sm-dialogActions{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.sm-choiceList{display:flex;flex-direction:column;gap:8px}
.sm-choice{display:flex;flex-direction:column;gap:3px;text-align:left;padding:12px 14px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1,#dcdfe6);background:var(--dsw-alias-bg-base);color:inherit;font:inherit;cursor:pointer;transition:border-color .12s,background .12s}
.sm-choice:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-bg-layer-1,rgba(77,107,254,.04))}
.sm-choice:disabled{opacity:.55;cursor:default}
.sm-choiceStack{padding:0;gap:0;overflow:hidden}
.sm-choiceHit{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;padding:12px 14px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer}
.sm-choiceHit:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1,rgba(77,107,254,.04))}
.sm-choiceHit:disabled{opacity:.55;cursor:default}
.sm-choiceOpt{display:flex;align-items:center;gap:7px;padding:9px 14px 11px;border-top:1px dashed var(--dsw-alias-border-l1,#dcdfe6);font-size:12.5px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.sm-choiceOpt input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary,#4d6bfe);cursor:pointer}
.sm-choiceTitle{font-size:14px;font-weight:600}
.sm-choiceDesc{font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.sm-ghostBtn,.sm-primaryBtn,.sm-dangerBtn{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 16px;border-radius:9px;font:inherit;font-size:13px;cursor:pointer;border:1px solid transparent;transition:opacity .12s,background .12s}
.sm-ghostBtn{background:transparent;border-color:var(--dsw-alias-border-l2,#d6d9df);color:var(--dsw-alias-label-primary)}
.sm-ghostBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.sm-primaryBtn{background:var(--dsw-alias-brand-primary,#4d6bfe);color:var(--dsw-alias-bg-base,#fff)}
.sm-primaryBtn:hover:not(:disabled){filter:brightness(.92)}
.sm-primaryBtn:disabled{opacity:.45;cursor:default}
.sm-dangerBtn{background:transparent;border-color:var(--dsw-alias-state-error-primary,#d33);color:var(--dsw-alias-state-error-primary,#d33)}
.sm-dangerBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.08))}
.sm-dangerBtn:disabled{opacity:.45;cursor:default}
.sm-toast{position:fixed;left:50%;bottom:112px;transform:translateX(-50%);z-index:95;max-width:min(720px,90vw);padding:10px 16px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,transparent));box-shadow:var(--dsw-elevation-prominent,0 10px 30px rgba(0,0,0,.24));font-size:13px;color:var(--dsw-alias-label-primary);text-align:center;pointer-events:none}

::highlight(sm-quoted){background-color:rgba(59,91,219,.16);color:inherit}

.sm-panel{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}
.sm-panelHead{display:flex;align-items:flex-start;gap:8px;padding:12px 14px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,transparent)}
.sm-panelHeadText{flex:1;min-width:0}
.sm-panelTitleRow{display:flex;align-items:center;gap:8px;min-width:0}
.sm-panelTitle{font-size:14px;font-weight:600;line-height:1.4;flex:none}
.sm-panelBase{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 8px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05));color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.7}
.sm-panelAt{flex:none;padding:1px 8px;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11.5px;line-height:1.7;white-space:nowrap}
.sm-panelSub{font-size:11.5px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));margin-top:2px}
.sm-iconBtn{display:grid;place-items:center;width:30px;height:30px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.sm-iconBtn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));color:var(--dsw-alias-label-primary)}
.sm-clearConfirm{flex:none;height:28px;padding:0 9px;border:1px solid var(--dsw-alias-state-error-primary,#d33);border-radius:7px;background:transparent;color:var(--dsw-alias-state-error-primary,#d33);font:inherit;font-size:12px;white-space:nowrap;cursor:pointer}
.sm-clearConfirm:hover{background:var(--dsw-alias-interactive-bg-hover-danger,rgba(236,19,19,.08))}
.sm-quoteRow{display:flex;min-width:0}
.sm-quoteChip{display:inline-flex;align-items:center;gap:4px;min-width:0;max-width:100%;padding:1px 3px 1px 6px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-state-business-tertiary,rgba(59,91,219,.12));color:var(--dsw-alias-state-business-primary,#3b5bdb);font-size:13px;line-height:1.65}
.sm-quoteChip>svg{flex:none;width:12px;height:12px;opacity:.85}
.sm-quoteChipLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sm-quoteChipClear{display:grid;place-items:center;flex:none;width:22px;height:22px;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;opacity:.75}
.sm-quoteChipClear:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.08))}
.sm-quoteChipClear svg{width:10px;height:10px}
.sm-ownBubble{max-width:100%;padding:10px 16px;border-radius:var(--dsw-radius-xl,18px);background:var(--dsw-specific-bubble,var(--dsw-alias-bg-layer-2,rgba(0,0,0,.05)));color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;word-break:break-word}
.sm-ownText{white-space:pre-wrap}
.sm-sentQuote{display:inline-flex;align-items:center;gap:4px;max-width:240px;margin:0 2px;padding:0 6px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-state-business-tertiary,rgba(59,91,219,.12));color:var(--dsw-alias-state-business-primary,#3b5bdb);vertical-align:baseline;line-height:inherit;cursor:default}
.sm-sentQuote>svg{flex:none;width:12px;height:12px;opacity:.85}
.sm-sentQuoteText{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sm-panelScroll{flex:1;min-height:0;overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:14px}
.sm-bubbleRow{display:flex;justify-content:flex-start}
.sm-bubbleRowUser{justify-content:flex-end}
.sm-bubbleRowAnswer{flex-direction:column;align-items:flex-start;gap:3px}
.sm-answerActions{display:flex;align-items:center;opacity:0;transition:opacity 80ms}
.sm-bubbleRowAnswer:hover .sm-answerActions,.sm-answerActions:focus-within{opacity:1}
@media (hover:none){.sm-answerActions{opacity:1}}
/* Matches the transcript's own user bubble: same colour, radius, padding and type. */
.sm-bubble{max-width:84%;font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;word-break:break-word}
.sm-bubbleUser{padding:10px 16px;border-radius:var(--dsw-radius-xl,18px);background:var(--dsw-specific-bubble,var(--dsw-alias-bg-layer-2,#e8efff))}
.sm-bubbleAnswer{max-width:100%;padding:0;background:transparent;white-space:normal}
.sm-markdown{font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-primary)}
.sm-markdown p{margin:0 0 10px;white-space:pre-wrap}
.sm-markdown p:last-child{margin-bottom:0}
.sm-markdown h1,.sm-markdown h2,.sm-markdown h3,.sm-markdown h4{margin:14px 0 8px;line-height:1.35;font-weight:600}
.sm-markdown h1{font-size:19px}
.sm-markdown h2{font-size:17px}
.sm-markdown h3{font-size:15px}
.sm-markdown h4,.sm-markdown h5,.sm-markdown h6{font-size:14px}
.sm-markdown ul,.sm-markdown ol{margin:0 0 10px;padding-left:22px}
.sm-markdown li{margin:3px 0;white-space:pre-wrap}
.sm-markdown code{padding:1px 5px;border-radius:5px;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06));font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.sm-codeBlock{margin:0 0 10px;padding:10px 12px;border-radius:10px;overflow:auto;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.06));font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.55;white-space:pre}
.sm-codeBlock code{padding:0;background:transparent;font-size:inherit}
.sm-markdown blockquote{margin:0 0 10px;padding:2px 0 2px 10px;border-left:3px solid var(--dsw-alias-border-l2,#d0d3d9);color:var(--dsw-alias-label-secondary);white-space:pre-wrap}
.sm-markdown hr{margin:14px 0;border:0;border-top:1px solid var(--dsw-alias-border-l1,#e3e5e9)}
.sm-mdTable{width:100%;margin:0 0 10px;border-collapse:collapse;font-size:12.5px}
.sm-mdTable th,.sm-mdTable td{padding:5px 8px;border:1px solid var(--dsw-alias-border-l1,#e3e5e9);text-align:left;vertical-align:top}
.sm-mdTable th{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04));font-weight:600}
.sm-think{margin:0 0 8px;font-size:12.5px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.sm-think summary{cursor:pointer;user-select:none;opacity:.85}
.sm-thinkBody{margin-top:4px;padding-left:8px;border-left:2px solid var(--dsw-alias-border-l1,#e3e5e9);white-space:pre-wrap;line-height:1.6;max-height:220px;overflow:auto}
.sm-panelError{color:var(--dsw-alias-state-error-primary,#d33);font-size:12.5px;line-height:1.6}
.sm-panelCompose{display:flex;flex-direction:column;gap:8px;padding:0 12px 12px;border-top:0}
.sm-composeRow{display:flex;align-items:flex-end;gap:8px;padding:10px 10px 10px 14px;border-radius:28px;background:var(--dsw-alias-bg-base,#fff);box-shadow:0 0 0 .5px rgba(0,0,0,.1),0 4px 16px rgba(0,0,0,.03),0 0 24px rgba(0,0,0,.03)}
.sm-panelInput{flex:1;min-width:0;box-sizing:border-box;resize:none;padding:4px 0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:24px;max-height:152px;overflow-y:auto}
.sm-panelInput:focus{outline:none}
.sm-panelInput::placeholder{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.sm-sendBtn{display:grid;place-items:center;flex:none;width:34px;height:34px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-state-business-primary,#4176e6);color:#fff;cursor:pointer;transition:background .12s}
.sm-sendBtn:hover:not(:disabled){background:#7aaaff}
.sm-sendBtn:disabled{opacity:.45;cursor:default}
.sm-sendBtn svg{width:16px;height:16px}
/* While generating, the send button becomes the same blue circle with a white
   square the main composer shows; hovering lightens it to #7aaaff — the exact
   colour the composer's own stop button uses on hover. */
.sm-stopBtn{display:grid;place-items:center;flex:none;width:34px;height:34px;padding:0;border:0;border-radius:999px;background:var(--dsw-alias-state-business-primary,#4176e6);color:#fff;cursor:pointer;transition:background .12s}
.sm-stopBtn:hover{background:#7aaaff}
.sm-stopBtn svg{width:15px;height:15px}

.sm-menuItem{display:flex;align-items:center;gap:8px;width:100%;height:32px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;text-align:left;cursor:pointer}
.sm-menuItem:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05))}
.sm-menuItemDanger{color:var(--dsw-alias-state-error-primary,#d33)}
.sm-menuItem svg{flex:none;width:14px;height:14px}
.sm-menuLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`

    // ------------------------------------------------------------------- plugin

    return {
      inject: [
        'slots',
        'locale',
        'sessions',
        'workspaces',
        'uiWorkspace',
        'sidebarRight',
        'sidebarRightTabs',
        'inputTriggers',
        'fileUpload',
      ],
      apply(context) {
        ctx = context
        t = context.locale.bind(NS)
        context.effect(() => context.locale.register(NS, { zh, en }), 'session-manager-plus: dictionaries')

        context.effect(() => {
          const tag = document.createElement('style')
          tag.dataset.plugin = 'dsh-session-manager-plus'
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => tag.remove()
        }, 'session-manager-plus: stylesheet')

        /**
         * Register the codec that lets a quote chip serialize back into the
         * prompt. The trigger roster is keyed by name and never lists an empty
         * candidate set, so this source contributes no menu items.
         */
        context.effect(() => {
          const triggers = context.get('inputTriggers')
          if (!triggers || typeof triggers.registerSource !== 'function') return () => {}
          return triggers.registerSource({
            trigger: '@',
            name: QUOTE_SOURCE,
            order: 900,
            showGroupTitle: false,
            candidates: async () => [],
            codec: {
              // DSH 0.4 requires both projections on a reference codec. The
              // stored payload is both the clipboard form and the model block.
              clipboardText: (ref) => quoteTextOf(ref),
              serialize: async (ref) => quoteTextOf(ref),
            },
          })
        }, 'session-manager-plus: quote codec')

        // user-message edit / quote
        //
        // The shipped chat entry for `conversation.chat.node` key `user` owns the
        // `user.before` / `user-actions` child seats, and a slot child can be
        // declared only once. Registering a second `user` entry with the same
        // `children` table makes the slot core throw for whichever of the two
        // lands second: once per page load as an uncaught error, and depending
        // on load order either dropping the plugin's actions or aborting the
        // rest of this apply. Take over the shipped entry's component in place
        // instead — the same approach DSH's own rewind plugin uses for the
        // steering row. The shipped entry keeps declaring its seats, so the
        // seats stay alive and both registration orders are safe.
        context.effect(() => {
          const slots = context.slots
          if (!slots || typeof slots.entries !== 'function' || typeof slots.subscribe !== 'function') return () => {}
          const NODE_SLOT = 'conversation.chat.node'
          const TAKEOVER_TICK = 'session-manager-plus:takeover-tick'
          const taken = new Map()
          let disposed = false

          const takeOver = (entry) => {
            if (!entry || taken.has(entry) || entry.component === UserNodeView) return false
            if (entry.options?.key !== 'user' || (entry.options?.priority ?? 0) !== 0) return false
            taken.set(entry, entry.component)
            entry.component = UserNodeView
            return true
          }

          // Mutating an entry's component does not mark the slot dirty; a
          // register/dispose pair forces the renderer to read it again.
          const touch = () => {
            try {
              const disposeTick = slots.register({ name: NODE_SLOT, key: TAKEOVER_TICK }, () => null)
              disposeTick()
            } catch {
              // Slot not declared yet (or already gone): the next declaration
              // change re-runs sync, which also touches.
            }
          }

          const sync = () => {
            if (disposed) return
            let changed = false
            try {
              for (const entry of slots.entries(NODE_SLOT)) changed = takeOver(entry) || changed
            } catch {
              return
            }
            if (changed) touch()
          }

          sync()
          const unsubscribe = slots.subscribe(NODE_SLOT, sync)
          return () => {
            disposed = true
            try { unsubscribe() } catch { /* already disposed */ }
            let restored = false
            for (const [entry, original] of taken) {
              if (entry.component === UserNodeView) {
                entry.component = original
                restored = true
              }
            }
            taken.clear()
            if (restored) {
              try {
                const disposeTick = slots.register({ name: NODE_SLOT, key: TAKEOVER_TICK }, () => null)
                disposeTick()
              } catch { /* slot may already be gone */ }
            }
          }
        }, 'session-manager-plus: user node takeover')

        // The secondary entry beside DSH's native "Quote text" selection action.
        context.slots.inject('conversation.chat.selection-actions', () =>
          context.slots.register({
            name: 'conversation.chat.selection-actions',
            id: 'session-manager-ask',
            order: 20,
            locale: NS,
          }, SelectionAskAction),
        )

        // composer bridge + dialogs
        context.slots.inject('conversation.composer.dock', () =>
          context.slots.register({ name: 'conversation.composer.dock', id: 'session-manager-composer-bridge', order: 800 }, ComposerBridge),
        )
        context.slots.inject('shell.overlay', () =>
          context.slots.register({ name: 'shell.overlay', id: 'session-manager-overlay', order: 60, locale: NS }, OverlayHost),
        )

        // archived Session: permanent delete
        context.slots.inject('sidebar.workspaces.session.menu.item', () =>
          context.slots.register({ name: 'sidebar.workspaces.session.menu.item', id: 'session-manager-delete', order: 900, locale: NS }, DeleteMenuItem),
        )

        // right sidebar tab type: a page that also advertises itself on the guide
        // page, so the column's "+" menu lists 追问 beside 文件 / Git / 终端.
        context.effect(
          () =>
            context.sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              title: () => t('ask.title'),
              keepMounted: true,
              guide: [
                {
                  id: 'ask',
                  order: 45,
                  title: () => t('ask.title'),
                  description: () => t('ask.subtitle'),
                  icon: SideAskGuideIcon,
                },
              ],
            }),
          'session-manager-plus: side-ask tab type',
        )
        context.slots.inject('sidebar.right.pane.tab', () =>
          context.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, locale: NS }, SideAskBody),
        )
        context.slots.inject('sidebar.right.pane.tab.title', () =>
          context.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS }, () => h('span', null, t('ask.title'))),
        )
      },
    }
  },
})
