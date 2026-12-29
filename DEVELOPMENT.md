# dsh-session-manager-plus 开发文档

> 面向刚接手这个插件的开发者。先读本文件，再配合 [README.md](README.md) 使用。
> 当前基线：**1.3.0 / DSH 0.4.0-rc.1（Web profile）**，`engines.dsh = ^0.4.0-rc.1`。

## 1. 这个插件解决什么问题

它是 DSH Web 界面上的纯 JavaScript 插件，不依赖构建工具，也不引入额外运行时包。四个能力：

1. **就地编辑历史提问**：编辑用户消息，选择「覆盖」或「从该处分支」，并复用原消息的图片/文件附件。
2. **划选引用 / 引用追问**：DSH 原生引用浮条上追加「引用追问」；整条用户消息可制作为引用胶囊。
3. **临时追问面板**：把当前主对话的模型可见上下文和引用发给 `ctx.llm.stream()`，回答只在浏览器内存里，不创建 Session、不调用工具。
4. **彻底删除会话**：Host 端通过 DSH 官方 `workspaceRegistry.deleteSession` 永久删除，并清理投影缓存。

## 2. 五分钟跑起来

前置条件：DSH `0.4.0-rc.1` 或兼容的 `0.4.x`，Web profile，Node.js 自带 `node:test`（开发时使用 Node 26 验证）。

```powershell
cd D:\vscode\dsh-session-manager-plus
npm test
```

把本地目录链接进 `web` profile：

```powershell
dsh plugin --profile web add link:D:/vscode/dsh-session-manager-plus
```

然后重新加载/重启 `dsh web`。已在运行的页面可通过页面刷新或插件 HMR 重新加载客户端代码；修改 Host 端 `index.js` 后需要重新挂载插件或重启 `dsh web`。

本地调试步骤：

1. 改 `client.js`：看浏览器控制台是否有插件报错，`Ctrl+R` 后检查页面。
2. 改 `index.js`：重启/重新挂载插件后，用同源页面访问 `/dsh-session-manager/info` 看 Host 端是否健康。
3. 每次改动运行 `npm test`，再做一次真实页面检查。

## 3. 目录结构

```text
dsh-session-manager-plus/
├── index.js              # Host 半边：HTTP 路由、删除编排、无盘追问流
├── client.js             # 浏览器半边：React 组件、插槽、交互状态
├── cordis.patch.yml      # 把 Host 插件行插入 profile（id: session-manager-plus）
├── package.json          # 版本、engines.dsh、exports、dsh.bundle / dsh.client
├── locale/{zh,en}.json   # 插件展示元数据
├── test/
│   ├── host.test.mjs     # Host 回归：删除/缓存事件、启动清理、追问上下文/流/模型
│   └── client.test.mjs   # Client 回归：插槽接管、引用 codec、组件交互（无依赖 hook harness）
├── docs/images/          # README 截图
├── icon.svg / assets/    # 图标
├── README.md             # 用户向说明
└── DEVELOPMENT.md        # 本文件
```

两个 JS 文件都**没有打包阶段**：

- `index.js` 是普通 ESM，由 DSH Host 直接 `import`。
- `client.js` 是浏览器 bundle，顶层调用 `window.__ModuleLoader__.load({ id, factory(require) { ... } })`；只通过 `require('react')` 使用宿主提供的 React，其他 UI 能力全部来自 `ctx` 服务和 `props`。

## 4. 加载流程与生命周期

### Host 端

`cordis.patch.yml` 插入一个 Host 插件行；DSH 加载 `index.js` 的 `apply(ctx)`：

```text
apply(ctx)
  └─ ctx.inject(['webServer']) → 注册 /info、/delete、/file、/side-ask
                        └─ ctx.inject(['workspaceRegistry','agents','sessions'])
                              ├─ sweepPendingDeletions()
                              └─ cleanupLegacyScratch()
```

所有注册都通过 `disposers` 释放；插件卸载时四类路由和启动回调一起消失。

### Client 端

`package.json` 的 `dsh.client.inject` 列出客户端模块依赖；DSH 组装页面后调用插件返回对象的 `apply(context)`。当前 `inject` 为：

```js
['slots', 'locale', 'sessions', 'workspaces', 'uiWorkspace',
 'sidebarRight', 'sidebarRightTabs', 'inputTriggers', 'fileUpload']
```

`apply` 内按顺序做五件事：

1. 注册 `sessionManager` 中英文词典和 `<style data-plugin="dsh-session-manager-plus">`。
2. 注册 `@` 输入触发器源 `session-quote`（只提供 codec，不提供候选）。
3. 接管 `conversation.chat.node` 的 `user` 渲染器（见第 6 节）。
4. 向 `conversation.chat.selection-actions`、`conversation.composer.dock`、`shell.overlay`、`sidebar.workspaces.session.menu.item`、`sidebar.right.pane.tab(.title)` 注入 UI。
5. 注册右侧栏页签类型（id `session-manager-plus.side-ask`，kind `session-manager-side-ask`）和指南入口。

每个 `context.effect` / `slots.inject` 都带有对应清理；重复加载、页面切换和热更新后不应留下残留样式或重复注册。

## 5. Host 端（`index.js`）

### 5.1 HTTP 路由

所有路由都挂在同源前缀 `/dsh-session-manager` 下，处理器里自己校验方法和请求体：

| 路由 | 方法 | 作用 |
| --- | --- | --- |
| `/info` | 诊断 GET | 返回 `ok`、`hasLlm`、`hasPersistence`、`hasAgents`、`hasDeleteApi`、`archivedCount`、默认模型等健康信息；不返回本地路径和 Session id |
| `/delete` | POST `{ sessionId }` | 永久删除会话；返回 `deleted`（含后代）、`removed`（已删的投影缓存）和可选的 `deferred` |
| `/file` | GET `?attachmentId=&name=&bytes=` | 把已存储文件按字节流回浏览器，供编辑历史提问时重新上传附件 |
| `/side-ask` | POST JSON | 以 NDJSON 流式返回临时追问：`{ t: 'x'|'r'|'e', d: ... }` |

`/file` 只接受 `sha256:[0-9a-f]{64}` 形式的 `attachmentId`；中途读取失败且已发送 200 时会 `res.destroy(error)`，避免浏览器把截断内容当成完整文件。

### 5.2 永久删除流程

核心原则：**不要在插件里直接搬 `sessions/` 目录或手改 `workspace.json`**。DSH 0.4 的官方 API 已经负责日志、写锁、子会话/侧边对话后代、工作区和归档/置顶记录的一致性。

```text
POST /delete
  └─ deleteSessionRequest(sessionId)
       ├─ registry.deleteSession(sessionId)     // 官方 API
       │    ├─ 成功：返回 deleted 列表
       │    ├─ WorkspaceUnknownSessionError → 404
       │    ├─ SessionAlreadyOwnedError /
       │    │  WorkspaceSessionReleaseTimeoutError → deferLiveDeletion()
       │    └─ 其他错误 → 500，不 archive、不 queue
       └─ deleteByRegistry()
            └─ 对 deleted 中每个 id 删除投影缓存
               (<DSH_HOME>/storages/session_projcache/sessions/<id>.json)
```

`deferLiveDeletion()` 用于**当前进程仍持有该 Session 的 Agent handle** 的情况（官方删除会安全拒绝，不会写入数据）：

1. 先写入 `session-manager-delete-pending.json`（原子写临时文件再 rename）；
2. 调 `registry.archiveSession(id, { stopActivity: true })`，使其立即从列表隐藏并停止运行；
3. 清理 Agent 的排队输入（`cancel({ kind: 'user' })`，若可取得）；
4. 返回 `{ ok: true, deferred: true }`；下次 `dsh` 启动时 `sweepPendingDeletions()` 再调官方 API 完成物理删除，成功后从账本移除 id。

启动时还会：

- 清空旧版插件遗留的 `session-manager-trash/` 垃圾目录，但保留带 `RECOVERY.txt` 标记的目录；
- 清理旧版临时会话账本 `session-manager-scratch.json` 中已经不再被使用的 Session（仅处理账本内 id）。

另外，插件监听 DSH 的 `workspace/session-deleted` 事件：即使 `deleteSession` 在后代删除一半后失败，事件中列出的已确认删除成员也会被清理投影缓存；由于宿主的投影缓存在 `session/disposed` 时可能异步补写缓存，监听器会在 250ms、1250ms 后各复查一次。插件卸载时会清掉这些定时器。

### 5.3 临时追问（`/side-ask`）

这是插件最复杂的数据流，目标是让回答模型看到「主对话模型实际看到的上下文」，但完全不创建 Session：

```text
请求 { sessionId, quote, quoteSource, question, thread }
  ├─ 取事件：优先 live Session.readEvents()，否则 sessionPersistence.open(id,'read').read()
  ├─ 取可见面：
  │    ├─ live: session.surface.nodes
  │    └─ cold: surfaceNodeSeqs(events) 折叠 append / replace（如压缩检查点）
  ├─ 取模型：最新路由信号（model/selection → request/context → request/header.config），否则 agentDefaultModel.currentSelection()
  ├─ surfaceTranscript()：生成【主对话最近的背景】摘要
  ├─ 引文不在摘要中时，quoteContext() 从原始事件找回引文所在消息及前后各两条
  ├─ normalizeThread(thread)：整理浏览器内存里的历史问答
  ├─ 拼装 messages；assistant 历史必须带 id + source(kind:'model', provider, model)
  ├─ llm.stream({ provider, model, reasoningEffort?, system, messages, signal })
  └─ 转成 NDJSON：x=正文增量，r=思考增量，e=错误文本
```

关键预算与行为（改动常量时同步改测试和 README）：

| 项目 | 值 |
| --- | --- |
| 主对话背景总长度 | 100,000 字，超出保留最新部分 |
| 背景单条消息 | 4,000 字 |
| 引用所在上下文总长度 | 100,000 字，单条 20,000 字 |
| 引用本身 | 最多 20,000 字 |
| 问题 | 8,000 字 |
| 追问线程 | 最近 12 条、单条 4,000 字、总计 24,000 字 |
| 模型空闲超时 | 120 秒（无任何 chunk 即 abort） |

其他重要点：

- `conversationMessage()` 只把 `user/message` 和 `assistant/message` 放进背景；`runtime-context` 等注入上下文不进入。
- 允许的 user 来源：`user`、`schedule`、`agent-message`、`team-message`、`user-question-reply`、`im`、`webhook`、`retry`，以及压缩检查点 `compaction-checkpoint` / `compact-checkpoint`（以 `【主对话压缩摘要】` 呈现）。未知插件注入了什么上下文无法穷举，因此这里继续用白名单而不是黑名单。
- 背景包含当前进行中的回合：DSH 只有在步骤结束时才写入 `assistant/message`，所以 `surface.nodes` 上的当前用户问题和已完成步骤都是完整事件，不能再按最后一个 `turn/end` 截断；否则主对话运行较久时，追问会拿着过期上下文回答。
- 引文额度在 Client 与 Host 两端统一为 20,000 字；`SelectionAskAction` 和 `openSideAsk()` 不再截成 8,000 字。
- 追问历史在发给模型前会去掉开头的 assistant 段、合并连续同角色、裁剪超长内容，保证交替的 user/assistant 序列。
- 响应关闭（`res.close` 且 `writableEnded` 为 false）会 abort 模型请求；`req.close` 不用于此判断，因为请求体消费完后它就会关闭。
- 流式响应遵守 socket backpressure：`res.write()` 返回 false 时等待 `drain`/`close`。
- 流式增量会按约 24ms 窗口合并为更少的 NDJSON 帧：首个增量立即写出，保持首 token 延迟不变；相邻同类型（`x` 或 `r`）增量合并，不同阶段保持原有顺序；待发送缓冲超过 64,000 字符时提前 flush，使 socket backpressure 仍能传回模型流；结束/错误帧前会先 flush 尚未发送的内容。
- 该接口**不向模型传 tools**，也不创建 Agent 或 Session。

### 5.4 `DSH_HOME` 下的插件相关文件

| 文件/目录 | 用途 |
| --- | --- |
| `session-manager-delete-pending.json` | 被当前进程占用、已归档待下次启动删除的 Session id 队列 |
| `session-manager-scratch.json` | 1.1.0 之前旧版临时会话账本；仅用于一次性迁移清理 |
| `session-manager-trash/` | 旧版直接搬日志时的暂存目录；现在只做遗留清理，其中含 `RECOVERY.txt` 的目录会保留 |
| `storages/session_projcache/sessions/<SessionId>.json` | JSON 存储后端的投影缓存；官方删除后由插件删除 |

## 6. Client 端（`client.js`）

### 6.1 状态与内存模型

| 名称 | 作用域 | 说明 |
| --- | --- | --- |
| `ui` | 整个页面 | 对话框、toast 提示的共享外部 store |
| `editors` | 整个页面 | 当前正在编辑的用户消息 key，格式为 `${sessionId}\0${node.key}`（一次只开一个；fork 继承的相同 node key 不会跨会话串开） |
| `marks` | 整个页面 | `CSS.highlights` 的引文范围，用于柔和高亮 |
| `composers` | 整个页面 | 每个 Session 的输入框桥接 API（`bySession`），供根作用域组件使用 |
| `sideAsk` | 整个页面 | 打开/更新右侧追问面板的请求（带 nonce） |
| `panelMemory` | 整个页面（标签页内） | 每个 Session 的追问线程、草稿、引用、打开时间；刷新即丢弃 |
| `localStorage['dsh.session-manager.quote.v1:<ref>']` | 浏览器持久化 | 每条引用一个键，写入原始 `<chat_selection>` 载荷；不淘汰仍有草稿引用的条目；配额不足时 GC 未被任何已挂载或已持久化草稿引用的旧条目后重试，仍失败才返回 false 并回退纯文本引用 |
| `localStorage['dsh.session-manager.quotes.v1']` | 浏览器持久化（只读兼容） | 旧版 80 条映射；仍可解析旧草稿里的引用，新版不再写入或淘汰它 |

### 6.2 组件职责

| 组件/函数 | 位置 | 职责 |
| --- | --- | --- |
| `UserNodeView` | `conversation.chat.node` 的 `user` 行 | 替换 DSH 内置用户消息渲染，保留 `user.before` 和 `user-actions` 子插槽；显示复制/编辑/引用按钮，解析 `<chat_selection>` 为引用胶囊 |
| `InlinePromptEditor` | 用户消息行内 | 就地编辑文本，引用占位符 `【引用 N】` 在提交时还原；保留附件预览 |
| `preparePromptParts` | 编辑提交流程前半段 | fork 前回读图片字节与文件 blob；读取失败阻止提交 |
| `promptPartsOf` | 编辑提交流程后半段 | 取得子会话 id 后，把文件上传到**该子会话**并生成 `PromptContentPart`；上传失败阻止提交 |
| `VersionDialog` | `shell.overlay` 对话框 | 选择覆盖或分支；`atSeq = 目标用户消息 seq - 1`；覆盖模式下归档或彻底删除旧会话 |
| `SelectionAskAction` | `conversation.chat.selection-actions` | DSH 原生引用浮条上的第二个按钮；读取选区并打开追问面板 |
| `SideAskBody` | 右侧栏页签 | 展示/流式渲染追问线程；会话归属取自实时 `props.sessionId`；当前请求由 `activeRequestRef` 独占，处理发送、停止、清空、引用块 |
| `SideAskRow` | 追问问答行 | 渲染 Markdown/思考过程；非流式且回答有正文时提供复制按钮；无正文时提示而非一直显示“正在思考” |
| `QuotedHighlights` | `shell.overlay` 内 | 用 `CSS.highlights` 高亮已引用文字（可降级） |
| `ComposerBridge` | `conversation.composer.dock` | 把当前 Session 的 `useInput` / `inputActions` 发布给根作用域；实现引用胶囊插入和纯文本回退 |
| `DeleteMenuItem` | 会话菜单项 | 打开彻底删除确认框；用 `useWorkspaces` 判断是否已归档 |
| `DeleteDialog` | `shell.overlay` | 调用 `/delete`；成功后刷新会话目录；`deferred` 时提示稍后自动清理 |

### 6.3 关键流程

**编辑历史提问**

```text
UserNodeView 点击「编辑」
  → InlinePromptEditor
  → VersionDialog
  → preparePromptParts() 回读文本 + 图片字节 + 文件 blob（全部在旧会话可读）
  → ctx.sessions.fork({ sessionId, atSeq, increaseTitle })  // 从目标消息前一条 seq 切
  → ctx.sessions.using(childId, { source:'controllerOperation' }, ref => {
       await ref.ready
       → promptPartsOf(prepared, childId)  // 文件上传到 childId，回执只属于子会话
       await ref.binding.session.prompt(parts, 'queue')
       ctx.uiWorkspace.openSession(childId)
    })
  → 覆盖模式：归档旧会话，或 POST /delete 彻底删除旧会话
```

错误处理：fork 成功但 prompt 未被接受时，会尝试调用 `/delete` 清理未完成副本；若清理失败会在错误文案中保留子会话 id。

**引用与追问**

```text
整条提问「引用」按钮
  → appendQuoteToComposer()
      ├─ ctx.sessions.scope(sessionId) + conversation.input.for(scope).insertReference(...)
       │    （caps at caret；source='session-quote'，每个 ref 独立存 localStorage）
      └─ 失败回退 inputActions.insertText(quotePayload(...))

任意文字「引用追问」
  → sideAsk store 发布请求 + sidebarRight.openTabIn(sessionId, TAB_KIND)
  → SideAskBody 监听 request，更新 quote 并沿用该 Session 的面板线程
```

引用胶囊的序列化依赖输入触发器 codec；DSH 0.4 要求同时实现 `clipboardText(ref)` 与 `serialize(ref, signal)`，两者都返回 `quoteTextOf(ref)` 保存的 `<chat_selection>` 载荷。新引用写入 `dsh.session-manager.quote.v1:<ref>`，旧映射只读兜底；`putQuote()` 写入失败时先调用 `gcUnusedQuotes()`：从所有已挂载的 `ComposerBridge`（读取 `InputState.occurrences` 中 `source='session-quote'` 的 ref）以及其它 localStorage 值（兼容 DSH 持久化草稿，不解析其私有结构）收集仍在使用的 ref，只删除无人引用的 v2 条目，然后重试一次；仍失败时 `insertQuote()` 返回 false，调用方回退为 `insertQuoteText()` 普通引用文本，不会留下无法序列化的坏胶囊。

**临时追问为什么不会落盘**

- `SideAskBody` 只维护 React 状态和 `panelMemory`；`thread` / 草稿不会写入 `localStorage` 或 Session 日志。
- 请求直接走 `fetch('/dsh-session-manager/side-ask')`；Host 端只读主对话事件并调用 `ctx.llm.stream()`。
- 关闭标签页/刷新页面会丢失线程；切换 Session 只是把它暂存到当前标签页的 JS 内存里。

**流式渲染节奏**

- `SideAskBody` 的第一个增量立即写入线程；之后按 `STREAM_FLUSH_MS = 50ms` 的窗口合并，约 20fps 重新解析 Markdown 并提交 React 状态，而不是每个 token / 每帧都重算。
- 流结束时（`settle()`）会取消防抖并立即 flush 剩余内容；错误/停止时同样不会丢掉已收到的文字。
- 每次发送创建一个 `activeRequestRef` 请求对象；所有增量、flush、错误恢复和 `finally` 的 busy 更新都先检查自己仍是当前请求。停止/清空/会话切换会先摘除并 abort 旧请求，所以紧接着的新提问不会被旧请求的迟到回调改写。
- 停止或失败且回答没有正文时，会移除这条提问及其空回答，并把问题放回草稿（用户已输入的新草稿不覆盖）；再次发送不会在面板或模型历史里重复提问。
- 会话切换（slot 复用并改绑 `props.sessionId`）时，当前流被中止，旧会话的面板线程/草稿会先在内存里回滚并暂存，再加载新会话自己的状态。
- `SideAskRow` 使用 `React.memo`；已结束的行不随流式更新重渲染。回答结束后可通过复制按钮把原始 Markdown 写入剪贴板。
- `UserNodeView` 使用 `React.memo`，并且每个用户消息行只订阅「自己是否正在编辑」的布尔值（`editors.get().key === rowKey`），打开/关闭某个编辑器只重渲染受影响的行。

**彻底删除**

```text
会话菜单「彻底删除」→ DeleteDialog
  → POST /delete { sessionId }
  → 成功/延迟成功 → ctx.sessions.refresh()
  → workspaces 的 follow 流刷新归档集合，行从侧栏消失
```

## 7. DSH 0.4 接口约束与易错点

1. **版本声明**：`engines.dsh` 必须是能接受当前运行版本的 SemVer 范围。当前运行 `0.4.0-rc.1`，所以用 `^0.4.0-rc.1`；不要写 `^0.4.0`（会拒绝 rc 预发布版本）。每次 DSH 升级先读 `docs/upgrade-guide/README.md` 与对应 `guide.zh.md`。
2. **助手历史消息**：调 `ctx.llm.stream()` 时，`messages` 里的 assistant 历史需要 `{ id, source: { kind: 'model', provider, model } }`；user 的普通提问可以是无 `id`/`source` 的请求输入。缺少 `source` 会让 LLM 运行时在剔除 replay state 时抛错。
3. **删除必须走官方 API**：`workspaceRegistry.deleteSession(sessionId)` 返回已删除成员数组（根在前、后代在后）。不要再直接 `rm`/`rename` Session 日志目录，也不要用 `workspace.path`/`Workspace.status()`（0.4 已移除）。`WorkspaceUnknownSessionError`、`SessionAlreadyOwnedError`、`WorkspaceSessionReleaseTimeoutError` 要分别映射为 404 / 延迟删除。
4. **流式响应**：浏览器侧 `fetch` 读 NDJSON；Host 写端必须处理 backpressure，并在 `res.close` 且未结束时 abort 模型流。错误用 `{t:'e'}` 帧，不要拼进正文。
5. **输入触发器 codec**：`@` 源 `session-quote` 不需要候选，只需 `codec.clipboardText` 和 `codec.serialize`；触发源名字必须唯一。
6. **插槽接管**：`conversation.chat.node` 是 keyed 插槽，且 shipped `user` 条目是唯一声明 `user.before` / `user-actions` 子插槽的人。不要注册第二个同 `key` 条目，否则子插槽重复声明会抛错；当前实现是找到 shipped entry 后原地替换 `entry.component`，并用一次临时 register/dispose 触发渲染刷新，卸载时恢复原组件。
7. **右侧栏页签**：页签正文 slot 的 key 是页签类型的 `id`（`TAB_ID`），不是 `kind`；不要混用。
8. **客户端模块依赖**：`package.json` 的 `dsh.client.inject` 需列出实际用到的 UI/服务包；当前新增了 `@deepseek-ai/dsh-client-input-trigger` 和 `@deepseek-ai/dsh-client-file-upload`。只改客户端依赖不会自动改变页面上已加载的页面，必要时刷新页面或重挂插件。
9. **主题与宽度**：样式只用 `--dsw-*` / `--dsh-*` 主题变量和内置 token，不引入外部 UI 库。若在 Chat 正文插槽中新增布局，不要依赖 `--dsh-chat-content-width` / `--dsh-composer-card-max-width`（0.4 已在消息列重置），正文宽度用 `100%` 或自己的上限。
10. **不要修改 profile 文件**：本地开发和安装都通过 `dsh plugin --profile web add link:...` 完成；不要手改 profile 的 `package.json` 或 `cordis.patch.yml`。

## 8. 测试体系

```powershell
npm test
# 等价于：node --test test/*.test.mjs
```

### Host 测试（`test/host.test.mjs`）

用临时目录模拟 `DSH_HOME`，构造最小 `ctx`、假的 `webServer`、模拟的 Agent/LLM/持久化；`makeRegistry(home, state)` 模拟 DSH 0.4 `workspaceRegistry.deleteSession`、归档和冲突错误。覆盖：

- 冷会话官方删除、后代会话投影缓存清理、失败不误归档/不写队列、`workspace/session-deleted` 事件对已确认删除成员的缓存清理；
- 当前登录进程占用时的延迟删除队列、损坏账本的保守处理、下次启动清理；
- 非 `session-<uuid>` 的旧会话/导入会话 id、非法路径 id 拒绝；
- 旧版 scratch 账本清理、旧版 trash 清理与 `RECOVERY.txt` 保留；
- 临时追问：实时/冷存储上下文、进行中回合的当前问题与已完成步骤、用户问答回复等真实来源与注入上下文过滤、压缩检查点折叠、继承父会话历史、线程裁剪、模型切换及 `request/header` / `request/context` 回退、空闲超时、backpressure 下 NDJSON 流、错误帧；
- `/file` 中途失败断开、`/info` 不泄漏本地路径或 Session id。

### Client 测试（`test/client.test.mjs`）

在 `vm` 中加载 `client.js`，提供最小 DOM、localStorage 和插槽注册表 mock；`makeHookReact()` 是零依赖的同步 hook harness（渲染、提交 effect、props 更新、卸载），可直接驱动真实组件。覆盖：

- 不重复声明 shipped `user` 子插槽，而是原地接管；晚到的 shipped 条目也能接管；卸载后恢复；
- 引用 codec 的 `clipboardText` / `serialize`；
- 返回的 `inject` 包含 `inputTriggers` / `fileUpload`。
- 追问面板：停止后立即重问时旧流回调被隔离、失败无正文时回滚并恢复草稿且重试不重复、会话改绑时中止旧请求并暂存旧会话、回答完成后可复制；
- 失败时会话若用户已输入下一条草稿，旧问题保留在追问线程里，不会从草稿和线程同时消失；
- 带文件附件的历史提问编辑：fork 后用子会话 id 上传文件并把回执提交到子会话；
- 引用存储：独立键不淘汰旧引用，旧 `quotes.v1` 映射可读；配额写满时回收无引用条目、保留已持久化草稿引用并重试成功；写入失败（或配额被活跃草稿占满）返回 false。

组件测试需要访问内部组件/函数时，`loadPlugin({ expose: [...] })` 只在测试副本的 `return {` 处注入 `__test` 导出；生产 `client.js` 不包含该入口。

### 真实页面检查

改完 Host/Client 后至少做一次：

1. 插件列表里 `include:session-manager-plus` 的 `enabled=true` 且 `fiberPhase=active`（可通过插件页或运行时检查）。
2. 客户端插槽存在且状态 active：
   - `conversation.chat.selection-actions` → `session-manager-ask`
   - `conversation.composer.dock` → `session-manager-composer-bridge`
   - `sidebar.workspaces.session.menu.item` → `session-manager-delete`
   - `sidebar.right.pane.tab` / `.title` → `session-manager-plus.side-ask`
3. 打开一个会话，确认用户消息悬停出现复制/编辑/引用，划选文字出现引用追问，右侧栏可打开临时追问。
4. **不要用真实用户会话验证彻底删除**；删除流程用单元测试验证，手工验证请新建一次性测试会话并在确认后删除。

## 9. 常见改动入口

| 想改什么 | 先看哪里 | 注意 |
| --- | --- | --- |
| 文案/本地化 | `client.js` 顶部 `zh` / `en` 字典、`locale/*.json` | 词典 key 用 `NS='sessionManager'`；展示名/描述在 `locale` 文件 |
| 追问提示词/上下文预算 | `index.js` 的 `SIDE_ASK_SYSTEM`、`surfaceTranscript`、`quoteContext`、`THREAD_*`、`SIDE_ASK_IDLE_TIMEOUT_MS` | 同步更新本文件第 5.3 节、README 和 `test/host.test.mjs` |
| 追问 UI/线程状态 | `client.js` 的 `sideAsk`、`panelMemory`、`SideAskBody`、`SideAskRow` | 不要写 `localStorage`，保持「关闭即丢弃」语义 |
| 删除策略 | `index.js` 的 `deleteSessionRequest`、`deleteByRegistry`、`deferLiveDeletion`、`sweepPendingDeletions`、`workspace/session-deleted` 监听器 | 只调用公开 registry API；队列读写必须保守处理损坏账本；事件清理按已确认删除的 id |
| 编辑/分支流程 | `client.js` 的 `preparePromptParts`、`promptPartsOf`、`VersionDialog`、`UserNodeView` | 附件回读必须在 fork 前；文件上传/回执必须在 fork 后用 `childId`；prompt 失败后的孤儿副本清理、旧会话处理 |
| 引用胶囊 | `client.js` 的 `QUOTE_SOURCE`、`putQuote`、`readQuoteText`、`quoteTextOf`、`ComposerBridge` 和 codec 注册 | 每条引用独立键，写入失败回退普通引用文本；不淘汰旧键；同时维护 `clipboardText` 与 `serialize` |
| 新 HTTP 路由 | `index.js` 的 `apply(ctx)` 中 `webServer.register` | 把返回的清理函数加入 `disposers`；路径保持在 `/dsh-session-manager` 前缀下；自行校验方法和 body |
| 新 Slot/UI 注入 | `client.js` 末尾的对象 `apply(context)` | 用 `context.slots.inject` + `context.slots.register`；不要把 `inject` 服务名写错 |
| DSH 升级 | `package.json` 的 `engines.dsh`、`index.js`/`client.js` 使用到的 API | 先读 DSH 安装目录下的 `docs/upgrade-guide/README.md` 及对应 `guide.zh.md`，跑测试，再做真实页面验证 |

## 10. 已知限制与设计边界

- **临时追问没有工具能力**：设计上不调用工具、不读文件；需要工具操作请回主对话。线程不跨页面刷新保存。
- **当前进程占用的会话**：`deleteSession` 在写锁被占有时会安全失败；插件归档并排队，下次启动才物理清理。这是为了不绕过 DSH 的写锁协议。
- **投影缓存清理依赖 JSON 存储布局**：插件删除的是 `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`。如果某部署把 `session_projcache` 路由到 SQLite 等其他后端，这一文件清理不适用（官方 `deleteSession` 仍会清日志与注册表状态）。
- **其他插件数据不在范围内**：例如 rewind 快照、上下文分片、第三方索引等按会话另存的数据，不由本插件清理。
- **引用存储受 localStorage 配额约束**：配额不足时会回收没有被已挂载或已持久化草稿引用的新条；若活跃草稿本身就占满配额，新引用回退为普通引用文本，不产生坏胶囊；旧版 `quotes.v1` 映射不参与回收。
- **冷会话首次追问读取完整日志**：实时会话直接读内存事件；冷会话通过 `sessionPersistence.open().read()` 读取整份日志以折叠可见面和定位引文，超长冷会话首次追问可能有读盘/解析开销。
- **版本范围**：当前只验证 `DSH 0.4.0-rc.1` Web profile；更早的 0.3 版本不在此修复版的支持范围内。

## 11. 发布检查清单

1. 更新 `package.json` 的 `version`，核对 `engines.dsh` 与当前运行 DSH 一致（含预发布后缀）。
2. 更新 README（能力行为、已知限制、版本基线）和本文件中受影响的接口/预算说明。
3. `npm test` 全绿；检查 `node --check index.js`、`node --check client.js`。
4. 在当前 DSH 实例重新加载插件，确认 Host 插件行 active、客户端插槽注册 active；首次加载失败时看界面/启动日志中的 `dsh: disabling profile plugin ...`。
5. 提交到 `main` 并推送到你的 fork `origin`；上游 `upstream` 是独立来源，不要误推到 upstream。若按仓库惯例发布版本标签，再创建对应 `vX.Y.Z` tag。
