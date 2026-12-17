# 增量同步第二轮改进方案

日期：2026-12-11　状态：批次 0 至 4 和收尾回归已完成，待最终审阅

适用范围：`obsidian-to-NotionNext`（插件 2.8.4）与 `martian`（`@jxpeng98/martian` 1.3.2-beta.7）。本方案依据三部分：对当前未提交代码的审查、临时测试的实测结果，以及 2026-12-11 对 Notion 官方文档的核对。上一轮计划见 Martian 仓库中的《增量同步改进方法与实施计划》（`docs/sync-improvement-plan.md`）。

## 一、现状与问题

基线：两边测试全部通过（插件 81 项，Martian 81 项）。现有的安全措施全部保留：
- 先建后删；
- 503 时用 `committed_child_ids` 读回确认；
- 定位追加只取新增的前缀；
- 写入前校验整棵树；
- 身份 v2 迁移不写正文。

以下问题按影响排序。实测使用插件自带的 `makePayload`、`stateFromPayload` 和集成 harness，在仓库外的临时目录运行，没有改动仓库文件。

### 1. 常见编辑被拒绝，而且没有出口

直接调用 `diffBlocks` 的结果：

| 编辑 | 结果 |
| --- | --- |
| 改一段的开头或结尾 | patch |
| 重命名带子节点的标题 | patch |
| 删除相邻两段 | delete |
| 段落改成列表项 | replace |
| 改一段并在后面新增一段 | 拒绝：Multiple unmatched blocks cannot be paired safely |
| 两段换成三段 | 同上 |
| 交换两段 | 拒绝：Existing sibling blocks were reordered |
| 同一标题下有两个 `---`，改动在别处 | 拒绝：Repeated semantic identity |
| 有两个相同的 `- [ ] todo`，改动在别处 | 同上 |

原因：
- [BlockDiff.ts#L35](../../../src/upload/sync/BlockDiff.ts#L35)：已有基线时，只要出现任何 `ambiguous-node-identity`，整篇就被拒绝。v2 的显式 ID 只适用于段落、标题、列表项和 callout（[identity.ts#L125](../../../../martian/src/sync/identity.ts#L125)），分隔线和代码块没法补 `^id`，这类笔记永远无法增量同步。
- [BlockDiff.ts#L209](../../../src/upload/sync/BlockDiff.ts#L209)：两个锚点之间出现多对多的未匹配节点时，直接失败。
- 整个仓库都没有捕获 `FullReplaceRequiredError` 并回退的代码，用户只会看到报错通知。

走 block 引擎的是带 `[[链接]]`、callout 或附件的笔记，这在 Obsidian 里占多数。

### 2. 已有页面无法接入增量同步

- **普通笔记**：没有基线时，要求远端和本地文本完全一致（[EnhancedMarkdownSync.ts#L80](../../../src/upload/sync/EnhancedMarkdownSync.ts#L80)）。实测本地改过就报冲突，而且属性 PATCH 在正文检查之前就已发出（[Upload2Notion.ts#L654](../../../src/upload/Upload2Notion.ts#L654)），页面停在「属性已更新、正文未更新」的状态。
- **block 笔记**：直接报 `No stored block mapping exists`（[Upload2Notion.ts#L620](../../../src/upload/Upload2Notion.ts#L620)）。

老用户开启增量同步后，凡是改过的旧笔记都会卡住。出路只有两条：关闭增量同步（页面会被删掉重建，页面 ID 改变），或者手动删除 NotionID。

### 3. pending 记录可能永久卡住

两种情况都没有协调入口：
- **网络错误或 5xx**：进度被标记为 `uncertain: true`，之后每次同步都被拒绝。
- **确定的 400**：此时 `uncertain: false`。用户修改笔记后 payload hash 会变化，于是被 [BlockSyncService.ts#L72](../../../src/upload/sync/BlockSyncService.ts#L72) 和 [Upload2Notion.ts#L633](../../../src/upload/Upload2Notion.ts#L633) 拒绝，同样永久卡住。开启自动同步时，中断后继续编辑是常见情况。

### 4. 手动同步与自动同步没有互斥

`syncingFiles` 只在自动同步路径中检查（[main.ts#L297](../../../src/main.ts#L297)、[main.ts#L328](../../../src/main.ts#L328)），手动命令（[NotionCommands.ts#L90](../../../src/commands/NotionCommands.ts#L90)）不检查。两次同步可能基于同一份旧状态各自追加，产生重复 block，而且只有一份进入映射。这一条来自代码推断，没有实测。

### 5. 附件在 diff 之前就全部重传

[Upload2Notion.ts#L248](../../../src/upload/Upload2Notion.ts#L248) 先上传全部本地附件，再计算 diff，即使图片 block 最终是 `keep`。这也是自动同步跳过所有含附件笔记的原因（[main.ts#L400](../../../src/main.ts#L400)）。

### 6. 请求与写盘放大

mock harness 实测：

| 场景 | 请求 | `saveData` |
| --- | --- | --- |
| 首次上传 20 个列表项，每项 2 个子项 | 24 个，其中 21 次 append（每个有子节点的父节点一次） | 1 |
| 只改一段正文 | 6 个：GET database ×1、GET page ×3、PATCH page ×1、PATCH block ×1 | 3 |

只改一段正文，理论上 2 到 3 个请求就够。多出来的请求有四个来源：
- 每次同步都执行 `ensureDataSourceId`（[UploadBase.ts#L72](../../../src/upload/common/UploadBase.ts#L72)）；
- 每次确认写入后都读一次 page（[Upload2Notion.ts#L711](../../../src/upload/Upload2Notion.ts#L711)）；
- 结束时再读一次 page；
- 属性没变也照样 PATCH。

首次上传逐层追加，是为了拿到嵌套 block 的 ID，属于必要开销，本轮不改。

### 7. 其他

- `%%注释%%` 在两个引擎里都会原样发布到 Notion，有隐私风险；`==高亮==` 也是原样显示。
- Markdown 引擎不识别 `^id`（[Upload2Notion.ts#L1056](../../../src/upload/Upload2Notion.ts#L1056)），`^id` 会显示在 Notion 正文里，而 block 引擎会剥离它。
- 没有检查 Markdown 响应里的 `warnings`，也没有识别 403 `restricted_resource` + `block_limit`。
- 插件的 `src/upload/sync/`、`tests/`、`vendor/` 等都没有纳入 git 跟踪；Martian 约有 950 行改动未提交；插件依赖一个未发布的 beta.7 压缩包。

## 二、Notion API 变化与约束

下表各项都在 2026-12-11 对照官方文档核对过。

| 事实 | 对项目的影响 |
| --- | --- |
| Notion-Version `2026-12-01` 已发布。v1 Markdown 已弃用；2026-10-30 的 changelog 计划在新版本发布约三个月后，在所有版本上下线 v1，日期至少提前三个月公布 | 插件固定 `2026-03-11` 且不传 `markdown_version`，实际在用 v1。不迁移的话，到时 Markdown 引擎会失效 |
| v2 要求块之间空一行，toggle 用标签，颜色写在属性里；输出会规范化成 `<b>`、`<code>` 等标签 | `toNotionEnhancedMarkdown` 需要改写；本地与远端文本不会逐字相等 |
| `update_content` 一次最多 100 个操作。部分操作未命中时，其余照常生效，未命中的写进 `warnings`。新增了 `replace_content` 和锚点插入（锚点插入需要 v2） | `replace_content` 一次请求就能原地重建正文，并保留页面 ID；如果改成多段替换，必须处理 `warnings` |
| `file_upload` 首次挂载后永久有效，可以在多个 block 或页面上重复挂载；不挂载的话 1 小时后过期 | 可以缓存 upload ID，未变的附件不必重传 |
| Free 工作区有终身 block 创建上限（多成员工作区为 1000），删除 block 不返还额度。上限对 internal integration 生效，对个人访问令牌不生效。超限时返回 403 `restricted_resource`，`additional_data.block_limit` 为 `block_creation` | 原地 PATCH 不消耗额度，删除重建会消耗，所以 diff 应优先 PATCH |
| 速率上限：Business/Enterprise 600 次/分钟，其他方案 180 次/分钟；另有工作区级的共享上限；429 和 529 带 `retry_after` | 现有重试逻辑已覆盖；减少请求数的收益很明显 |
| 仍然没有 block 移动、批量更新、幂等键、ETag/If-Match；`last_edited_time` 只精确到分钟 | 保留进度记录和读回确认；远端变更检测需要加强 |
| 写入返回 503 时，应先看 `retry_guidance`；非 GET/DELETE 请求遇到 5xx 不应直接重试 | 与现有设计一致 |
| Webhook 需要公网 HTTPS 地址 | 本地插件不采用 |

`2026-12-01` 的其他破坏性变更：
- search/query 只返回标题属性、status 筛选的调整，插件都没用到。
- 向「仅限一个文件」的 files 属性写入多个条目会返回 400。自定义数据库的 `normalizeFileList` 可能生成多个条目，需要在批次 1 处理。

还没有官方说明、需要实测的事项，列在「批次 0」。

## 三、已确认的决策

| 问题 | 决定 |
| --- | --- |
| 无法可靠配对的编辑 | 内容收敛优先：同类型的原地 PATCH 以保留 ID，其余删除后重建。只在远端冲突、写入结果无法确认、显式 ID 重复时停止 |
| 恢复出口 | 提供一个需要手动确认的「以本地为准重建正文」命令，保留页面 ID 和属性 |
| Markdown 引擎范围 | 保持现有范围，只迁移到 v2。等实测确认 v2 更新会保留 block ID 后，再评估要不要扩大 |
| 本轮范围 | P0、P1（diff 与恢复）、P1（附件）、P2 全部实施 |

## 四、改后的行为

| 场景 | 现在 | 改后 |
| --- | --- | --- |
| 改一段并新增一段；两段换成三段 | 停止 | 同类型的原地 PATCH，其余新增或删除 |
| 交换段落顺序 | 停止 | 删除被移动的段落再重建，这一段的 ID 会变 |
| 有两个 `---`、有重复的待办项 | 停止 | 正常同步 |
| 旧页面首次接入；远端冲突 | 停止，没有出口 | 通知指向重建命令，确认后执行，页面 ID 不变 |
| 网络中断后又继续编辑 | 永久卡住 | 先自动核对结果未知的写入，再从已确认的进度继续 diff |
| 只改一段正文，属性没变 | 6 个请求 | 约 4 个，冲突检测改为比对整页内容 |
| 含附件的笔记 | 每次重传附件，自动同步直接跳过 | 只上传新增或变化的附件，支持自动同步 |

## 五、分批实施

### 批次 0：准备

1. **回退点**：插件从 `dev`、Martian 从 `master` 各切出本地 `feat/incremental-sync-round-2` 分支。扫描待提交文件中的令牌模式，核对构建产物后提交现有改动作为基线。按批提交，不推送、不打 tag、不发布 npm。
2. **真实 API 探针**：`scripts/probe-notion-v2.mjs` 只从 `NOTION_API_KEY` 和 `NOTION_TEST_DATA_SOURCE_ID` 读取连接配置。首次真实请求前确认目标是隔离测试库并取得用户同意。只在新建的临时页上操作，结束后将该页移入回收站。

| 探针 | 用途 |
| --- | --- |
| 代表性笔记用 v2 写入再读出，记录 `warnings` 和规范化形式 | 确定 v2 的输出规则、不兼容写法清单，以及高亮的写法 |
| 执行 `update_content`、`replace_content`，比对前后的子 block ID | 判断 v2 更新是否保留未改动 block 的 ID |
| 对含已上传图片的页面连续读两次 markdown | 判断签名 URL 是否只有查询参数在变，决定指纹的规范化方式 |
| `replace_content` 传空内容或最小内容 | 决定重建命令能否用它清空 block 笔记 |
| 分别 PATCH `code` 和 `equation`，检查内容与 block ID | 确认批次 2 是否可原地更新这两种 block |
| 先挂载一张上传的图片，再将同一 upload ID 挂到新 block | 确认批次 3 能否在已挂载后复用 ID |

把观察结果记录在 `docs/live-probe-<日期>.md`。如果结果影响后续实现，调整本文档后提交并汇报，等用户确认再进入批次 1。

2026-12-11 实测见 [Notion Markdown v2 真实 API 探针](../../live-probe-2026-12-11.md)。样本段落在两种 Markdown 更新中均保留 ID，空 `replace_content` 清空正文，代码与公式可原地 PATCH，已挂载的上传 ID 可复用。同一图片两次读回时 URL 的 origin 和路径相同，查询参数不同。

### 批次 1（P0）：同步互斥与 Markdown v2

- **互斥**：用 `main.ts` 的 `withFileLock(path, fn)` 取代 `syncingFiles`，按文件路径串行执行。锁加在 `NotionCommands`、`autoSyncFile` 和重建命令入口，命令先确定活动文件，再把该文件传入。手动命令排队等锁，自动同步遇到锁时标记 dirty 并返回，由现有逻辑重新排期。`uploadCommand*` 不重复加锁。
- **v2 迁移**：
  - 普通请求的 Notion-Version 升到 `2026-12-01`。Markdown 取回时显式传 `markdown_version=v2` 查询参数，写入时在请求体传 `markdown_version: "v2"`；
  - `toNotionEnhancedMarkdown` 按 v2 规则输出；使用 v2 读回的规范化内容作为远端基线。保持先创建空页再插入正文的写入方式。批次 1 复测确认该路径保留正文开头的 `#` 一级标题；
  - v2 已知不兼容的写法（如行内图片、原始 HTML、脚注，以探针结果为准）改走 block 引擎；
  - 响应里的 `warnings` 提示给用户并记录，新基线照常保存，避免下次误判为冲突。
- **v1 基线迁移**：`PageSyncState` 增加 `markdownVersion`，缺省值视为 1。迁移读取单独使用 `Notion-Version: 2026-03-11` 和 `markdown_version=v1`。先核对远端 v1 基线，再用保留的 `toNotionEnhancedMarkdownV1` 算本地哈希。哈希与旧 `localHash` 相等时只切换基线；有本地变更时切换后按 v2 更新。v1 下线导致迁移读取被拒时，提示使用重建命令。
- **files 属性**：隔离库未配置 Files & media 属性，公开 schema 也未说明单文件设置字段。多文件输入时提交第一项并提示用户，适配 `2026-12-01` 单文件限制，由本地集成测试验证。
- **涉及文件**：
  - `src/main.ts`、`src/commands/NotionCommands.ts`、`src/upload/uploadCommand.ts`
  - `src/upload/common/notionApi.ts`、`src/upload/Upload2Notion.ts`
  - `src/upload/sync/EnhancedMarkdownSync.ts`、`src/upload/sync/types.ts`、`src/upload/sync/SyncStateStore.ts`
  - `scripts/test-notion-live.mjs`，以及对应的测试
- **完成条件**：
  - 手动和自动同步并发时，只发生一次写入；
  - Markdown 的首次上传、增量更新、`warnings` 处理在 mock 中通过。覆盖 v1 迁移的本地未改、本地已改、v1 已下线三种情况，并断言除迁移读取外所有请求都发送新版本头；
  - 真实 API 回归通过。

### 批次 2（P1）：diff 与恢复

- **diff 改造**（`BlockDiff.ts`）：
  - 先按显式 ID、唯一内容哈希、唯一 key 依次匹配。key 的基名在新旧两侧的兄弟中都唯一时才按 key 匹配。对已匹配节点按旧顺序求最长公共子序列作为锚点。不在子序列里的节点视为移动：在新位置重建后删除旧块。
  - 锚点间按 block 类型求最长公共子序列。相同类型有多个候选时按内容相似度选。对同类型节点原地 PATCH 并递归处理子节点，其余删除或新增。按当前文档的先序遍历输出写入，所有删除排在写入之后。
  - code 和 equation 也改为可以原地 PATCH。
  - 移除 `ambiguous-node-identity` 的整篇拒绝；`duplicate-explicit-anchor` 等 error 级诊断仍然停止。
- **进度前滚**：pending 中的每个操作保存目标子树的 `syncKey`、类型、哈希、`childKeys` 和插入锚点。新增纯函数 `rollForward(previous, progress)`，从旧基线和已确认进度推导状态，用于 payload 变化后的 diff。旧 pending 无目标节点记录时，payload 未变仍可续传，已变则提示重建。
- **自动核对**：写前持久化请求详情。追加结果未知时，分页读父节点子块，找到锚点后对照预期窗口。PATCH 结果未知时读取对应 block 比较内容，DELETE 结果未知时检查 `in_trash`。存在相同候选且无法区分时停止并提示重建。先核对，再做冲突检查。若核对确认写入已落地，用当前页面的 `last_edited_time` 作为比较基准，续传以核对结果为准。Martian 的 `beforeAppend` 新增可选参数 `{parentId, position, children, paths}`，保留旧调用方式。
- **重建命令**：
  - 按数据库注册。在 `src/ui/` 新增确认弹窗，说明以本地正文为准、block ID 会变、Free 计划会消耗额度。确认后通过同一文件锁执行；
  - Markdown 笔记用 `replace_content`，空正文可传 `new_str: ""`，省略 `allow_deleting_content`。若因子页面或子数据库被拒绝，向用户提示；
  - block 笔记先在末尾追加新正文，成功后再删除旧块。保留所有 `child_page`、`child_database`，以及子树中包含这两类节点的顶层块，并在结果中列出所保留的块。将新正文映射和待删旧块清单写入 pending，中断后先续做删除；
  - 成功后清除 pending，写入新基线；
  - 旧页面接入、远端冲突、写入结果无法确认、引擎切换和 v1 已下线时，用 en、zh、ja 文案指向重建命令。Markdown 笔记加入需要 block 引擎的内容时，重建命令改用 block 引擎并建立 block 基线。
- **涉及文件**：
  - 插件 `src/upload/sync/` 下的 `BlockDiff.ts`、`BlockSyncService.ts`、`NotionBlockClient.ts`、`types.ts`、`SyncStateStore.ts`
  - 插件 `src/upload/Upload2Notion.ts`、`src/commands/NotionCommands.ts`、`src/lang/locale/*.ts`，以及 `src/ui/` 下新增的确认弹窗
  - Martian `src/notion/upload.ts`
- **完成条件**：
  - 第一节表格中九种编辑只改动必要的 block。在重复的 `---` 前插入一个时，只产生一次追加；
  - 中断场景在 mock 中通过：缺 ID、已提交的 503、第二批失败、中断后再编辑、PATCH/追加/删除结果未知及旧版 pending；
  - mock 覆盖两种引擎、子页面保护和重建中断后续做。重建命令通过真实 API 回归；
  - 现有拒绝歧义、重排和自动重放的测试按新策略修改。

### 批次 3（P1）：附件

- `AttachmentProcessor` 按顺序完成解析和改写、用稳定占位符生成 payload 并 diff、只上传 patch/append/replace 涉及的附件、在这些 block 上替换占位符。
- 在同步状态中缓存「数据库 + 路径 + size + mtime → upload ID」，挂载确认后写入。重建或移动同一附件时复用；若缓存的 ID 被拒绝，删去该条并重传一次。
- 去掉自动同步对含附件笔记的跳过。
- **涉及文件**：`src/upload/common/AttachmentProcessor.ts`、`src/upload/common/AttachmentUploader.ts`、`src/upload/Upload2Notion.ts`、`src/upload/sync/BlockSyncService.ts`、状态类型与存储、`src/main.ts`。
- **完成条件**：
  - 未变的附件不上传；
  - 新增或修改的附件，只上传对应的文件；
  - mock 覆盖移动和重建复用、失效重传以及含附件笔记自动同步，并按新策略调整续传使用新附件 ID 的测试；
  - 复用 ID 的重建在真实 API 中通过。

### 批次 4（P2）：效率与稳健

- **请求**：
  - data source ID 只在缺失或父级不匹配时查询。缓存插件级 database 响应，10 分钟过期。远端数据库封面的改动最多延迟 10 分钟生效；
  - 对属性、图标、封面及封面来源计算哈希，有变化才在正文之后 PATCH；
  - 去掉逐次写入后的 GET page。同步修改时间取自页面读取；block 写入响应的时间只属于 block。
- **冲突检测**：同步完成后保存整页 v2 Markdown 的规范化指纹。上传文件的签名 URL 按探针结果去掉查询参数、保留 origin 和路径，下次同步前比对。响应有 `truncated`、`unknown_block_ids` 或 `<unknown>` 时，回退到同步结束时 GET page 保存 `last_edited_time`。同批调整续传、冲突检查、`onProgress` 和 `attachLastEditedTime`，pending 以批次 2 的核对结果为准。
- **转换**：
  - Martian 用保留换行与位置的空白替换 `%%注释%%`，或在 AST 层剥离；保留代码和数学公式里的内容。导出同一处理函数供 Markdown 引擎使用；
  - block 引擎把 `==高亮==` 转成黄色背景标注，Markdown v2 使用探针已验证的 `<span color="yellow_bg">`；
  - Markdown 引擎剥离 `^id`。
- **403 `block_limit`**：识别 `restricted_resource` 和 `additional_data.block_limit`，给出明确提示。首个写入就收到 403 时可清除 pending；先前已有写入确认时保留 pending，并记为 `uncertain: false`。
- **状态存储**：通过 `vault.adapter` 使用 `${manifest.dir}/sync-state.json`，兼容移动端。迁移时先写新文件并读回校验，再从 `data.json` 移除旧状态。只合并已排队的保存，写请求前等待 `uncertain` 标记落盘。
- **涉及文件**：
  - 插件：`src/upload/common/UploadBase.ts`、`src/upload/Upload2Notion.ts`、`src/main.ts`、`src/upload/sync/`
  - Martian：`src/parser/`、`src/markdown/`
- **完成条件**：
  - 只改一段正文时约 4 个请求，`saveData` 或状态文件写入不超过 2 次；
  - 远端在同一分钟内的修改也能检测到；
  - 注释、高亮和 `^id` 正确处理，覆盖 403 提示与 pending 规则、状态迁移和迁移中途失败。

## 六、验证

- **Martian 检查**：`tsc`、vitest、ESLint、`check:package`。
- **插件检查**：`node scripts/test-local.mjs`，包括测试、类型检查、生产构建和移动端检查。这一步会重新生成 `main.js`。
- **本地打包**：批次 2 使用 `--no-git-tag-version` 将 Martian 升到 `1.3.2-beta.8`，打包放进 `vendor/` 并更新依赖和锁文件。批次 4 若改了 Martian，升到 `beta.9` 并更新 vendored 包。Git 提交由各批次管理。
- **文档**：更新 README、README-zh、设置说明（停止条件、重建命令、附件自动同步）和 CHANGELOG。记录含注释、高亮或 `^id` 的 block 可能产生一次 PATCH。
- **节奏**：一个执行代理负责批次 0 至 4。每批跑完检查，提交并汇报改动、验证、偏差与遗留事项，等用户确认后再进入下一批。
- **真实回归**：全部完成后，在独立 Vault 和测试库上跑一轮，覆盖：
  - 第一节中失败的场景；
  - 批次 0 的探针项；
  - 附件复用、自动同步和重建命令。

  用 `/private/tmp` 下的隔离 Vault 安装新构建插件，使用 Obsidian CLI 触发，参照 `docs/live-test-2026-10-02.md`。中断场景在本机注入故障。将结果写入 `docs/live-test-<日期>.md` 并提交。

本轮通过结果见 [增量同步第二轮真实回归](../../live-test-2026-12-11.md)。

## 七、风险与边界

- v2 更新是否保留 block ID 没有官方说明，以探针结果为准。如果不保留，Markdown 引擎在保留 ID 方面会弱于 block 引擎。
- 移动和重建会改变相应 block 的 ID，挂在这些 block 上的评论和 block 链接会失效。
- 重建命令和删除重建都会消耗 Free 计划的 block 额度。
- 整页指纹依赖签名 URL 的规范化方式。如果探针显示 URL 路径也会变，就改为忽略文件块的 URL。
- 页面属性和正文仍然不是一个事务。属性挪到正文之后，如果属性写入失败，下次同步会因哈希不同而重试。
- v1 下线日期公布之前，旧的 Markdown 基线可以无写入迁移；下线之后，只能通过重建命令处理。

## 参考

- [Notion API 版本变更](https://developers.notion.com/reference/changes-by-version)
- [Notion changelog](https://developers.notion.com/page/changelog)
- [迁移到 Notion-flavored Markdown](https://developers.notion.com/guides/data-apis/migrate-to-notion-flavored-markdown)
- [更新页面 Markdown](https://developers.notion.com/reference/update-page-markdown)
- [上传小文件：复用与过期](https://developers.notion.com/guides/data-apis/uploading-small-files)
- [请求限制](https://developers.notion.com/reference/request-limits)
- [工作区 block 上限](https://developers.notion.com/reference/workspace-block-limits)
