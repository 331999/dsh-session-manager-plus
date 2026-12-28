# 会话管理增强 · dsh-session-manager-plus

> 把「问错了只能重开」「想追问又怕污染主线」「删不掉的测试会话」这三件事，一次解决。

DeepSeek Harness（DSH）Web 界面的插件。装上之后，会话里多出四个能力：**就地改历史提问**、**划选即引用 / 引用追问**、**用完即删的旁路追问面板**、**彻底删除会话**。

本仓库是 **1.2.1 独立维护版（fork）**：[`331999/dsh-session-manager-plus`](https://github.com/331999/dsh-session-manager-plus)。它基于上游 [`335555/dsh-session-manager-plus`](https://github.com/335555/dsh-session-manager-plus) 的 `fb79663` 提交，适配并验证于 **DSH 0.4.0-rc.1 / Web profile**。独立版与上游分开维护，不承诺跟随上游发布。

> **1.2.1 更新**：优化长会话下的用户消息重渲染，并将临时追问的流式增量合并发送、降低 Markdown 重解析频率。
>
> **1.2.0**：升级到 DSH `^0.4.0-rc.1`。彻底删除改用 DSH 官方的 `workspaceRegistry.deleteSession`，投影缓存仍由本插件清理；同时补齐输入引用编解码器、消息历史格式和插槽依赖适配。

---

## 装

从 GitHub 安装这个独立维护版：

```bash
dsh plugin --profile web add github:331999/dsh-session-manager-plus
```

然后重开 `dsh web`（客户端代码要重新加载）。本机开发/调试也可以改用本地链接：`dsh plugin --profile web add link:D:/vscode/dsh-session-manager-plus`。
上游 `335555/dsh-session-manager-plus` 是此 fork 的来源，不包含 1.2.0 的 DSH 0.4 兼容更新。

卸载：

```bash
dsh plugin --profile web remove dsh-session-manager-plus
```

---

## 四个能力

### 1. 就地编辑历史提问

悬停任意一条自己发过的消息，右侧出现 **复制 / 编辑 / 引用**：

![消息悬停操作](docs/images/5-inline-edit-actions.png)

点「编辑」**就在原位改**（不弹大窗口），改完点「发送」：

![就地编辑](docs/images/6-inline-editor.png)

带引用的消息进入编辑时，引用会变成原文位置上的 `【引用 N】` 占位符（上方仍显示引用胶囊）；删掉占位符就等于去掉那条引用，提交时会原样还原成引用块。

发送时问你一句，选**覆盖**还是**分支**：

| 选      | 结果                        |
| ------ | ------------------------- |
| **覆盖** | fork 出一个新会话并由它接管，原会话按你的设置归档或彻底删除（可在弹窗里改） |
| **分支** | 从这条提问 fork 一个新会话，原会话保持不动  |

图片、文件这些附件会一起带过去，不用重新上传。

### 2. 划选 → 引用 / 引用追问

选中对话里的任意文字时，DSH 自带的浮动条提供 **引用文本**；插件在同一条浮条上追加 **引用追问**，不再另画一条重复的工具条：

- **引用文本**：使用 DSH 原生引用，把选中的文字作为引用块放进输入框；
- **引用追问**：直接把这段原文带进右侧追问面板（见下一条）。

另外，悬停自己发过的整条提问会看到 **复制 / 编辑 / 引用**。这里的「引用」会把整条提问做成引用胶囊插到光标处；可以多次点击、和已经打了一半的字混排：

![输入框里的引用胶囊](docs/images/2-composer-chip.png)

发送之后，消息里仍然保持这个胶囊，而模型收到的是结构化的引用块（几个引用就是几个块；`docs/images` 中的截图来自旧版布局，功能位置以当前页面为准）：

```
<chat_selection agent_id="session-…" turn="42" role="assistant-step">
被引用的原文
</chat_selection>
```

`role` 是稳定的 flow kind（`user` / `assistant-step` / `tool-call` …），不随界面语言变化；界面上的角色名才做本地化。

### 3. 临时追问：用完即删、完全不落盘的旁路面板

点「引用追问」，右侧栏开一个**临时追问面板**：

- 它**带着主对话的上下文**——读取当前实时会话的可见消息面：压缩摘要 + 压缩点之后的对话，与主对话模型看到的上下文一致；未刷盘的最后一轮也能读到；
- **面板开着也不会过时**：每次追问都会重新读取主对话的最新事件，所以新回合或新的引用马上生效；同一面板里的上一问/上一答也会作为对话历史带上；
- **引用每轮都算数**：开着面板再划一段、再点「引用追问」，新引用会带进同一个面板作为**下一次提问**的引用；已有问答、草稿和正在生成的回答都不会被清空；
- **引用来自被压缩掉的部分也不怕**：选中的原文总会单独列出来；它所在的消息会被定位回原文，并把前后各两条消息一起带上（标出「（含被引用的文字）」），所以它知道那句是在什么语境里说的；
- 回答**实时流式**输出并按 Markdown 渲染（标题/列表/表格/代码块）；生成中可点停止，浏览器断开后 Host 会中止模型请求；
- **每个对话一个面板**：面板跟着它所属的主对话走，切到别的对话再切回来，当前页面内的线程还在；**关掉标签页才算丢弃**；
- **不创建临时 DSH 会话、不加载任何工具、不写会话日志**。问答只存在当前标签页的 JavaScript 内存里；关掉标签页或刷新页面就消失，主对话里不留任何记录，磁盘上也不会多出可恢复的副本。

两处额度都是 **10 万字**：主对话转录 10 万字（超出保留最新的部分；背景里每条消息最多 4,000 字），引用上下文同样 10 万字、每条消息最多 2 万字——引用是这次提问的核心，优先级高于背景，一般对话根本用不到截断。

面板头部会标出它属于哪个对话、以及**面板是什么时候打开的**：

![面板头部](docs/images/3-temp-ask-panel.png)

### 4. 彻底删除会话

会话菜单的「…」里多一项红色 **彻底删除**：

![会话菜单](docs/images/4-delete-menu.png)

它会通过 DSH 官方的 `workspaceRegistry.deleteSession` 永久删除会话（含子代理和侧边对话），由 DSH 负责日志、写锁、工作区引用、归档与置顶记录的一致性，并停止正在运行的工作；插件随后清理该会话及其后代可再生的投影缓存。它不是"从列表里藏起来"。

如果会话仍被当前 `dsh` 进程持有的 Agent handle 占用，官方 API 会安全拒绝这次删除而不写入任何数据。确认删除后，插件会**立即归档并向待删除队列写入持久记录**，当前 `dsh` 进程退出、下次启动时会自动完成日志、投影缓存和会话记录的物理删除；你不需要重启后再手动操作一遍。

## 一点实现说明

<details>
<summary><b>为什么旁路追问完全不创建会话？</b></summary>

在 DSH 0.3 上，`tools.restrict({ allow: [...] })` 只能屏蔽**继承**的工具，而且 allow 里的名字必须是已继承的工具；其他插件（例如 CUA）还会把 `cua_run_code` 直接注册进 Agent 自己的作用域，restriction 无法隐藏它。旧版为了让旁路面板能读文件而创建真实 Agent/Session，即使加了 `allow: ['read']` 仍会在请求头里露出全局工具。

1.1.0 改成由 Host 直接调用 `ctx.llm.stream()`：系统提示 + 当前可见对话 + 本轮引用 + 同一面板的历史，**不发送任何工具定义，也不创建 Agent 或 Session**。关闭标签页只需清掉浏览器内存；即使浏览器崩溃或 Host 重启，也不会留下临时会话日志。

</details>

<details>
<summary><b>会话数据存在哪？</b></summary>

插件不新建数据库，全部读写 DSH 自己的东西：

- 会话日志 `$DSH_HOME/sessions/<workspace>/<session-id>/`
- 引文原文 `localStorage`（`dsh.session-manager.quotes.v1`，最多 80 条）
- 旁路追问的问答线程：只在当前标签页的 JavaScript 内存中，不写入会话日志、localStorage 或磁盘
- 旧版临时会话账本 `$DSH_HOME/session-manager-scratch.json`（仅用于从旧版迁移时清理一次；1.1.0 不再创建临时会话）
- 待删除队列 `$DSH_HOME/session-manager-delete-pending.json`（启动时自动完成残留删除，成功后立即移除 id）
- 删除暂存目录 `$DSH_HOME/session-manager-trash/`（只在一次物理删除事务期间暂存；启动时清空崩溃残留，带 `RECOVERY.txt` 标记的回滚遗留目录除外）

</details>

---

## 已知限制

- 在 **DSH 0.4.0-rc.1 + Web profile** 上验证；声明支持 `^0.4.0-rc.1`，更早版本不在此修复版的支持范围内。
- 仍被当前 `dsh` 进程持有的 Agent handle 占用的会话无法在同一进程内释放：界面会立刻归档隐藏，磁盘清理在下次启动时自动完成。冷会话由官方 API 直接删除。
- 「覆盖」在 DSH 里需要先 fork 出一个同题的新会话，再由新会话接管；旧会话按上面的选项归档或彻底删除，不会原地修改原始事件日志。
- 旁路追问面板按设计不调用任何工具，也不能读文件；需要工具或脚本操作请回到主对话。面板线程不跨页面刷新保留，关闭标签页即丢弃。
- 「彻底删除」处理的是 DSH 自己的会话日志、投影缓存、工作区引用和归档记录；其他插件按会话另存的数据（例如 rewind 快照、上下文分片）不在它的清理范围内。
- 旁路追问的问答历史会随请求带上（最新 12 条 / 总计 2.4 万字以内，单条 4,000 字封顶）；更长或更早的问答不再带进模型。

---

## 开发

```
.
├── index.js          # Host 半边：HTTP 路由（删除、无盘追问流、文件转发）
├── client.js         # 浏览器半边：气泡、编辑器、面板、菜单、对话框
├── test/host.test.mjs # 官方删除/延迟清理、旧版临时会话迁移、追问上下文回归
├── test/client.test.mjs # 客户端插槽注册回归（无渲染 vm harness）
├── cordis.patch.yml  # 把插件挂进 profile
├── icon.svg
├── locale/{zh,en}.json
├── docs/images/      # README 截图
└── DEVELOPMENT.md    # 开发文档：架构、接口约束、调试与发布
```

完整的架构说明、Host/Client 数据流、DSH 0.4 接口约束、测试与发布流程见 [DEVELOPMENT.md](DEVELOPMENT.md)。

Host 半边在 `webServer` 上开同源路由；浏览器半边通过 `window.__ModuleLoader__` 加载，往 `conversation.chat.node`、`conversation.composer.dock`、`shell.overlay`、`sidebar.workspaces.session.menu.item`、`sidebar.right.pane.tab` 这些插槽里挂组件。

本地调试：把仓库链接进 profile（`dsh plugin --profile web add link:D:/path/to/repo`），改客户端代码后 `Ctrl+R`，改 Host 代码后重新挂载插件或重启 `dsh web`。

运行回归测试：`node --test test/*.test.mjs`（或 `pnpm test`）。

---

## English

A DeepSeek Harness (Web GUI) plugin that makes a session editable and disposable:

- **Edit a past prompt in place** — overwrite the session or fork a branch from that turn.
- **Select text → Quote / Ask aside** — DSH's native selection pill offers **Quote text**; the plugin adds **Quoted ask** to that same pill. Whole user messages also have a plugin **Quote** action that inserts a structured `<chat_selection>` chip.
- **Temp-ask panel** — a diskless side conversation that carries the main conversation's *compacted* context (summary + post-compaction turns), re-reads the latest live transcript, streams Markdown, and keeps its QA thread only in the tab's JavaScript memory. It creates no DSH Session, loads no tools, and vanishes when the tab closes or the page refreshes.
- **Permanent delete** — calls DSH's official `workspaceRegistry.deleteSession` for the session and its descendants (stored history, write locks, workspace references, archive and pin records), then removes their regenerable projection caches. A session whose Agent handle is still held by the current process is archived immediately and queued for automatic physical cleanup on the next `dsh` start.

Version 1.2.1 is an independently maintained fork at [331999/dsh-session-manager-plus](https://github.com/331999/dsh-session-manager-plus), forked from [335555/dsh-session-manager-plus](https://github.com/335555/dsh-session-manager-plus) at `fb79663`. It is adapted and verified for DSH 0.4.0-rc.1 (Web profile); its `engines.dsh` range is `^0.4.0-rc.1`. Version 1.2.1 reduces user-message re-renders in long conversations and coalesces temp-ask stream updates. MIT licensed.

---

## 许可

MIT
