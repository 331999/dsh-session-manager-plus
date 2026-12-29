# dsh-session-manager-plus

**会话管理增强** —— 让 DeepSeek Harness（DSH）Web 界面里的对话可以回改、可以引用追问、也可以彻底清理。

> 当前版本：**1.3.0** · 适配 **DSH `^0.4.0-rc.1`**（已在 `0.4.0-rc.1` + `web` profile 验证）· MIT License

这个插件补上 DSH Web 原本没有的四个能力：

| 能力 | 入口 | 解决的问题 |
| --- | --- | --- |
| **编辑历史提问** | 自己发过的消息 →「编辑」 | 问错了不用从头开新会话，可以覆盖当前版本或另存分支 |
| **引用 / 引用追问** | 选中文字 → 浮条按钮；整条提问 →「引用」 | 把原文结构化地带入模型输入，或直接带进旁路追问面板 |
| **临时追问面板** | 选中文字 →「引用追问」；右侧栏「+」→「临时追问」 | 想多问几句又不想污染主对话，关闭页面就丢弃 |
| **彻底删除会话** | 会话菜单「…」→「彻底删除」 | 真正删除日志、缓存、工作区引用与后代会话，而不是只隐藏 |

本仓库是独立维护的 fork：[`331999/dsh-session-manager-plus`](https://github.com/331999/dsh-session-manager-plus)，基于上游 [`335555/dsh-session-manager-plus`](https://github.com/335555/dsh-session-manager-plus) 的 `fb79663`。上游不包含这里对 DSH 0.4 的兼容与后续修复。

---

## 安装与更新

前置条件：DSH **0.4.0-rc.1** 或兼容的 `0.4.x`，使用 `web` profile。

```bash
# 从 GitHub 安装
dsh plugin --profile web add github:331999/dsh-session-manager-plus

# 更新已安装版本
dsh plugin --profile web update dsh-session-manager-plus

# 本机开发：链接源码目录
dsh plugin --profile web add link:D:/vscode/dsh-session-manager-plus

# 卸载
dsh plugin --profile web remove dsh-session-manager-plus
```

安装或更新后，重启 `dsh web` 并刷新页面。如果页面看起来还是旧行为，先确认插件已启用，再做一次硬刷新。

> 插件不引入额外运行时依赖，也没有构建步骤：Host 端加载 `index.js`，浏览器端加载 `client.js`。

---

## 功能说明

> 下方便于对照的截图来自早期版本；DSH 自身布局可能变化，按钮位置以当前页面为准，功能名称与行为与本文一致。

### 1. 就地编辑历史提问

悬停任意一条自己发过的消息，会出现 **复制 / 编辑 / 引用**：

![消息悬停操作](docs/images/5-inline-edit-actions.png)

点「编辑」直接在当前消息位置变成编辑框，不弹大窗口；`Ctrl/⌘ + Enter` 发送，`Esc` 取消：

![就地编辑](docs/images/6-inline-editor.png)

发送后选择处理方式：

| 选择 | 结果 |
| --- | --- |
| **覆盖当前版本** | 从目标提问前一条消息 fork 出新会话，提交修改后的提问并由新会话接管；原会话按弹窗选项归档（默认）或彻底删除 |
| **另存为新分支** | 从这一条重新开始一个独立分支，原会话保持不动 |

几个细节：

- **消息里的引用会变成占位符**：进入编辑时，原消息里的引用块显示为 `【引用 N】`，上方保留引用胶囊；删掉占位符就等于去掉那条引用，提交时会按原位置还原为结构化引用块。
- **附件一起带过去**：图片会在 fork 前回读；文件会在新会话创建后重新上传，并把只属于新会话的回执提交给新会话。读取或上传失败会阻止提交，避免静默丢附件。
- **失败不留半成品**：fork 成功但提问没被接受时，会尝试清理未完成的副本；如果清理失败，错误提示会给出会话 id。
- 覆盖只是在 DSH 中 fork 出同题的新会话，不会原地改写原始事件日志。

### 2. 划选引用与整条提问引用

在对话里选中任意文字时，DSH 自带的浮动条提供 **引用文本**；插件在同一个浮条上追加 **引用追问**：

- **引用文本**：使用 DSH 原生引用，把选中的文字作为引用块放进输入框。
- **引用追问**：把选中的原文直接带进右侧的临时追问面板。

另外，悬停自己发过的整条提问，点「引用」会把整条提问变成引用胶囊插入输入框光标处；可以连续插入多个，也可以和已输入的文字混排：

![输入框里的引用胶囊](docs/images/2-composer-chip.png)

发送后，消息里保持胶囊显示，而模型收到的是结构化的 `<chat_selection>` 块（有几个引用就有几个块）：

```xml
<chat_selection agent_id="session-…" turn="42" role="assistant-step">
被引用的原文
</chat_selection>
```

`role` 是稳定的 flow kind（如 `user`、`assistant-step`、`tool-call`），不随界面语言变化；界面上的角色名称才会本地化。

引用原文存放在浏览器 `localStorage` 中，每条引用独立一个键；容量不足时会优先回收没有被任何已挂载或已持久化草稿引用的旧条目。若仍然写不进去，会回退成普通引用文本，而不是插入一个发送时才报错的坏胶囊。

### 3. 临时追问面板

点击「引用追问」会在右侧栏打开一个临时追问面板：

![临时追问面板](docs/images/3-temp-ask-panel.png)

它和主对话的关系：

- **带着主对话上下文**：读取当前会话的模型可见消息面，包括压缩摘要、压缩点之后的对话、正在进行的当前提问和已经完成的步骤；未刷盘的最新轮次也能读到。
- **不会越用越旧**：每次追问都会重新读取主对话事件。面板里同一会话的上一问 / 上一答会作为追问历史继续带上。
- **新引用只影响下一问**：面板开着时再划选一段文字点「引用追问」，新引用会带入同一个面板，作为下一次提问的引用；已有问答、草稿和正在生成的回答不会被清空。
- **被压缩掉的引用也能找回语境**：选中的原文总会单独给出；如果引文已不在可见面中，Host 会从原始日志定位它所在的消息，并把前后各两条消息一并带上，标出「（含被引用的文字）」。
- **流式输出**：回答实时输出并按 Markdown 渲染，支持标题、列表、引用、表格和代码块；生成中可以停止，停止或浏览器断开后 Host 会中止模型请求。
- **可复制、可重试**：回答完成后可一键复制原始 Markdown。失败或停止时保留已经生成的正文；如果完全没有回答正文，会把提问放回输入框，已有新草稿时不覆盖，也不会重复写入同一提问。
- **跟模型走**：追问使用主会话当前路由（最新 `model/selection`；没有显式切换时回退到最近一次 `request/header` / `request/context` 记录），再回退到全局默认模型。
- **每个对话一个面板**：面板跟着所属主对话走。当前页面内切换到别的对话再回来，线程、草稿和引用还在；刷新页面或关闭标签页才丢弃。
- **不落盘、不建会话**：不创建临时 DSH Session，不加载工具，不写会话日志；问答只存在当前标签页的 JavaScript 内存里。

上下文和长度预算：

| 项目 | 上限 |
| --- | --- |
| 主对话背景 | 总计 100,000 字；单条消息最多 4,000 字；超出保留最新部分 |
| 引用所在上下文 | 总计 100,000 字；单条消息最多 20,000 字 |
| 面板单条引用（选中文字） | 20,000 字 |
| 单次追问 | 8,000 字 |
| 追问历史 | 最近 12 条消息；单条最多 4,000 字；总计 24,000 字 |
| 模型空闲超时 | 120 秒无任何输出则中止 |

背景只包含真实对话：`user`、`schedule`、`agent-message`、`team-message`、`user-question-reply`、`im`、`webhook`、`retry`，以及压缩检查点。运行时上下文、技能目录、目标续跑等注入消息不会进入追问背景。

### 4. 彻底删除会话

会话菜单「…」里有一项红色 **彻底删除**：

![会话菜单](docs/images/4-delete-menu.png)

确认后会调用 DSH 官方 `workspaceRegistry.deleteSession`，由 DSH 负责：

- 删除会话日志，以及子代理 / 侧边对话等后代会话；
- 获取写锁并停止正在运行的工作；
- 清理工作区引用、归档记录与置顶记录。

插件随后清理这些会话可再生的投影缓存。它不是「从列表里藏起来」。如果官方 API 只删掉了一部分后代就失败，DSH 仍会发出 `workspace/session-deleted` 事件列出已经确认删除的成员；插件根据事件清理这些成员的缓存，并在稍后复查，避免留下孤立缓存。

**会话仍被当前 `dsh` 进程持有**时，官方 API 无法在同一进程内释放写锁，插件会：

1. 把会话立即归档，使其从列表中隐藏；
2. 将该会话 id 写入持久化的待删除队列；
3. 在当前进程退出、下次启动 `dsh` 时自动完成日志、投影缓存和注册表记录的物理删除。

待删除队列损坏或不可读时会保持原样，不会为了继续执行而覆盖仍可能有效的删除请求。

> 其他插件按会话另存的数据不在清理范围内，例如 rewind 快照、上下文分片或第三方索引。

---

## 数据边界

插件不新建数据库，只读写 DSH 自己的数据与少量插件状态：

| 数据 | 位置 | 说明 |
| --- | --- | --- |
| 会话日志、工作区与归档记录 | `$DSH_HOME/sessions/`、`storages/` 等 DSH 自有位置 | 由 DSH 管理；插件只通过公开 API 操作 |
| 投影缓存 | `$DSH_HOME/storages/session_projcache/sessions/<id>.json` | 可再生的派生数据，删除会话后由插件清理 |
| 引用原文 | 浏览器 `localStorage`：`dsh.session-manager.quote.v1:<ref>` | 每条引用一个键；旧版 `dsh.session-manager.quotes.v1` 映射只读兼容 |
| 临时追问线程、草稿、当前引用 | 当前标签页的 JavaScript 内存 | **不写入磁盘、不写会话日志、不写 `localStorage`** |
| 待删除队列 | `$DSH_HOME/session-manager-delete-pending.json` | 被当前进程占用的会话，启动时自动完成清理 |
| 旧版临时会话账本 | `$DSH_HOME/session-manager-scratch.json` | 仅用于从 1.1.0 之前版本迁移时清理；新版不再创建 |
| 旧版删除暂存目录 | `$DSH_HOME/session-manager-trash/` | 启动时清理遗留；带 `RECOVERY.txt` 标记的手工恢复目录会保留 |

临时追问为什么不创建会话？Host 直接调用 `ctx.llm.stream()`，只发送系统提示、可见对话、本轮引用和追问历史，**不传任何工具定义，也不创建 Agent 或 Session**。因此不需要用工具白名单去规避其他插件（例如 CUA）直接注册进 Agent 作用域的工具，也不会留下可恢复的临时会话日志。

---

## 已知限制

- 当前验证环境是 **DSH 0.4.0-rc.1 + Web profile**；`engines.dsh` 声明为 `^0.4.0-rc.1`，更早的 0.3.x 不在支持范围内。
- 被当前 `dsh` 进程占用的会话只能在下次启动时完成物理删除；本次运行中会先归档隐藏。
- 「覆盖」通过 fork 新会话实现，不会原地修改事件日志。
- 临时追问按设计没有工具能力，不能读写文件或执行命令；需要这些能力请回到主对话。
- 临时追问线程不跨刷新保存；同一页面内切换会话会保留，关闭标签页或刷新即丢弃。
- 投影缓存清理针对默认 JSON 缓存布局；如果部署把 `session_projcache` 路由到 SQLite 等其他后端，插件不会删除对应后端的数据（官方 `deleteSession` 的部分不受影响）。
- 冷会话首次追问需要通过持久化后端读取整份日志，再折叠出可见面；极长冷会话的首次追问可能有读盘和解析开销。
- 引用存储受浏览器 `localStorage` 配额约束；如果活跃草稿本身占满配额，新引用会回退为普通引用文本。
- 追问历史只带最近 12 条、总计 24,000 字以内；更早的追问不会再次发给模型。

---

## 常见问题

**更新后界面没有变化？**  
先重启 `dsh web`，再刷新页面；确认插件管理里 `include:session-manager-plus` 为启用状态。本机 `link:` 安装时，确认链接指向的是你修改的源码目录。

**提示「引用已失效」怎么办？**  
删掉输入框里的引用胶囊后重新引用。常见原因是浏览器清空了站点存储，或手动删除了对应的 `localStorage` 条目。

**删除后会话还在列表里？**  
如果提示已归档并进入待删除队列，它会在下次启动 `dsh` 时自动完成物理删除。若列表里仍显示一个未归档的会话，请重新打开会话菜单确认删除，或查看启动日志中的 `[session-manager]` 警告。

**为什么追问面板里不能读文件、不能运行命令？**  
这是设计边界，不是遗漏：面板直接调用模型流，不创建 Agent，也不发送工具定义。需要工具能力时请在主对话里继续提问。

**我选中了很长的文字，为什么追问里只带了前 20,000 字？**  
面板单条引用的额度是 20,000 字，用于控制上下文长度和 `localStorage` 单条载荷；问题本身最多 8,000 字。

---

## 开发

仓库结构：

```text
.
├── index.js             # Host：同源 HTTP 路由（删除、临时追问流、文件转发、健康检查）
├── client.js            # Client：消息编辑器、引用、追问面板、删除菜单与对话框
├── test/
│   ├── host.test.mjs    # Host 回归：删除事务、缓存事件、追问上下文/流/模型
│   └── client.test.mjs  # Client 回归：插槽、引用 codec、组件交互测试
├── cordis.patch.yml     # profile 插件行
├── locale/{zh,en}.json  # 插件展示名与描述
├── docs/images/         # README 截图
├── DEVELOPMENT.md       # 架构、接口约束、调试与发布说明
├── icon.svg / assets/   # 图标
└── package.json
```

运行测试与语法检查（Node.js 自带 `node:test`，验证环境为 Node 26）：

```powershell
cd D:\vscode\dsh-session-manager-plus
npm test
node --check index.js
node --check client.js
```

本地调试流程：

1. `dsh plugin --profile web add link:D:/vscode/dsh-session-manager-plus`；
2. 修改客户端后刷新页面，必要时重新挂载插件或重启 `dsh web`；修改 Host 后需要重新挂载或重启；
3. 先跑 `npm test`，再做一次真实页面检查。

Host 端在 `webServer` 上注册 `/dsh-session-manager/info`、`/delete`、`/file`、`/side-ask`；Client 端通过 `window.__ModuleLoader__` 加载，并向聊天节点、输入框、浮层、会话菜单和右侧栏插槽注入 UI。

完整的 Host / Client 数据流、DSH 0.4 接口约束、测试 harness 和发布检查清单见 [DEVELOPMENT.md](DEVELOPMENT.md)。

---

## 更新记录

### 1.3.0

- 修复带文件附件的历史提问编辑：文件在新会话创建后上传，回执绑定到新会话。
- 修复临时追问停止后立即重问的流式竞态、失败重试重复提问、用户已输入新草稿时旧提问丢失，以及跨会话面板改绑问题。
- 追问背景纳入正在进行的回合、已完成步骤和用户问答回复；追问模型跟随最新会话路由，并避免回填过期的 `reasoningEffort`。
- 回答完成后新增「复制回答」；单条引用额度统一为 20,000 字。
- 引用胶囊改为独立键存储，不再淘汰旧草稿中的引用；新增配额不足时的无引用条目回收与普通文本回退。
- 删除会话监听 `workspace/session-deleted`，清理部分删除后已消失成员的投影缓存，并延迟复查缓存补写竞态。
- 补齐 36 项自动化回归测试，包括无额外依赖的 Client 组件交互 harness。

### 1.2.1

优化长会话下的用户消息重渲染，合并临时追问的流式增量发送，降低 Markdown 重解析频率。

### 1.2.0

升级到 DSH `^0.4.0-rc.1`；彻底删除改用官方 `workspaceRegistry.deleteSession`；适配输入引用 codec、消息历史格式和插槽依赖。

---

## English

**dsh-session-manager-plus** is an independently maintained DeepSeek Harness Web plugin that makes conversations editable, quotable, and disposable:

- **Edit past prompts in place** — overwrite the current version with a forked replacement, or save the edit as a separate branch. Images and files are carried over; file receipts are uploaded into the new child Session.
- **Quote selections or whole prompts** — DSH's native selection pill keeps **Quote text** and gains a **Quoted ask** action. Whole user messages can be inserted as structured `<chat_selection>` chips.
- **Temporary side-ask panel** — reads the main conversation's compacted, model-visible surface (including the running turn and completed steps), streams Markdown, lets you stop, retry, and copy answers, and keeps the thread only in the tab's JavaScript memory. No DSH Session is created, no tools are sent, and nothing is written to disk.
- **Permanent delete** — uses DSH's official `workspaceRegistry.deleteSession` for logs, locks, workspace references, archive/pin records, and descendant Sessions, then cleans regenerable projection caches. A Session still held by the current process is archived immediately and physically removed on the next `dsh` start; the plugin also cleans caches announced by `workspace/session-deleted` after partial deletions.

**Compatibility:** verified on DSH `0.4.0-rc.1` with the `web` profile; declares `engines.dsh: ^0.4.0-rc.1`.

**Install:**

```bash
dsh plugin --profile web add github:331999/dsh-session-manager-plus
```

Restart `dsh web` and refresh the page after installing or updating. See [DEVELOPMENT.md](DEVELOPMENT.md) for architecture, tests, and release notes.

This fork is maintained at [331999/dsh-session-manager-plus](https://github.com/331999/dsh-session-manager-plus), forked from [335555/dsh-session-manager-plus](https://github.com/335555/dsh-session-manager-plus) at `fb79663`. MIT licensed.

---

## 许可

MIT
