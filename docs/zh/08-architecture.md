---
title: Martian 与插件的同步原理
description: 用一篇笔记追踪 Share to NotionNext 如何选择 Markdown v2 或 Block、更新原页并处理冲突。
---

# Martian 与 Share to NotionNext 如何同步一篇笔记

**Share to NotionNext 从 Obsidian 单向写入 Notion。** 插件决定写哪一页、能否安全写入，Martian 计算正文该怎么改。插件调用 Notion API 执行计划，再把结果记在本地，供下次比较。它会读取远端以发现冲突，不会把 Notion 上的编辑自动合并回笔记。

本文对应插件 `2.9.0`、`@jxpeng98/martian@1.3.2` 和 [Notion API `2026-12-01`](https://developers.notion.com/reference/versioning)，核对日期为 2026-12-17。

```text
手动分享或自动同步
  ↓
插件读取当前笔记，定位目标数据源和页面
  ├─ 文件名与 frontmatter → 页面属性、图标、封面
  └─ 正文 → 解析笔记链接、注释和本地附件 → Martian 分析
             ├─ Markdown v2 → 按文本定位插入或修改
             └─ Block       → 按块 ID 保留、修改、追加、替换或删除
  ↓
插件核对远端并执行写入 → 保存同步记录 → 更新笔记中的页面关联
```

## 跟着一篇笔记走四次

假设已[配置](./03-configuration.md)一个简称为 `blog` 的 NotionNext 数据库，文件名为 `周末徒步.md`，内容如下。

```markdown
---
autosync-database: [blog]
slug: weekend-walk
tags: [徒步]
---

集合地点在北门。

周六出发。
```

### 第一次分享，建立页面关联

手动命令指定目标数据库。启用自动同步后，插件监听 Markdown 文件的修改，等待最后一次编辑后的延迟，再按 `autosync-database` 中的简称依次处理。同一文件上传期间的新编辑会排队。两种入口最终都调用 `Upload2Notion.sync()`。

1. **确定写入位置。** 插件从数据库信息的 `data_sources` 中校验配置的 ID。只有一个数据源时可自动选取，有多个时需要明确指定。数据库 ID 用于查找容器，[建页](https://developers.notion.com/reference/post-page)使用 `parent.data_source_id`。
2. **先建空正文页。** 笔记没有 `NotionID-blog`，也没有待确认的建页记录。插件先记下建页意图，再提交标题「周末徒步」、标签、slug 等属性。本例未填状态，默认是 `Draft`。插件只写 Notion 页面，网站如何展示由下游 NotionNext 决定。
3. **再写正文。** 这两段普通文字适合 Markdown v2。插件确认新页正文为空后，用 `insert_content` 从开头插入。分两步可避免建页时首个一级标题被当作页面标题，见[项目实测](../live-probe-2026-12-11.md)。
4. **保存关联。** 插件记录本地待发送正文和 Notion 实际返回正文各自的哈希，再把页面 ID 写入 `NotionID-blog`。按设置写入 `link-blog`，并保留或补上自动同步目标。若同一篇笔记也发往 `notes`，会有独立的 `NotionID-notes` 和同步记录。

### 第二次分享，只把周六改成周日

插件用 `NotionID-blog` 读取原页，检查它是否仍在目标数据源中、是否已移入回收站，并核对本地记录的文件路径。随后读取完整远端 Markdown，与上次的远端哈希比较。

**为什么要分别记两个哈希？** Notion 可能把 Markdown 的粗体规范化成 `<b>` 标签。用远端上次的返回值判断远端有没有变化，用本地上次的转换结果判断本地有没有变化，就不会把格式规范化误判为用户编辑。

假定 Notion 返回的两段文字与示例一致。远端未变时，Martian 的 `planMarkdownEdit` 找到唯一的旧段落。插件向 `PATCH /v1/pages/{page_id}/markdown` 发送以下请求体。

```json
{
  "markdown_version": "v2",
  "type": "update_content",
  "update_content": {
    "content_updates": [
      { "old_str": "周六出发。", "new_str": "周日出发。" }
    ]
  }
}
```

| 本地变化 | 正文写入方式 |
| --- | --- |
| 只修改了标签 | 正文无须写入。属性哈希变化时另发页面 PATCH |
| 在末尾另起一段 | 符合追加条件时只发送新增内容，位置为 `end` |
| 在两段之间插入一段 | 后一段能作为唯一的顶层锚点时用 `before_content` |
| 同时修改相隔很远的段落 | 多个唯一的 `old_str` 组合成 `content_updates`，不发送中间未变的段落 |
| 新建或重建长文 | 按序列化 UTF-8 大小和非空行数估算。超过 450,000 字节或 4,500 行时走 Block 分批。已有 Markdown 页面的大段插入可在顶层语法边界分段 |
| 修改或删除重复段落 | 扩大匹配范围，必要时用完整旧正文作 `old_str`，仍要求匹配成功 |

多区间修改遇到部分 `no_match` 或 503 时，插件会回读原页。只有能逐项还原已写入的区间、剩余匹配仍唯一、未修改区域完整时才保存中间进度，并单独提交剩余区间。否则暂停。

插件检查返回正文是否完整、修改范围外的文字是否保持原样，并处理警告。仅接受能验证等价的 `normalized_content` 规范化警告。未识别警告、内容遗失或页面 ID 不符都会暂停同步。普通更新不会因匹配失败而直接覆盖全文。参见 [Markdown 更新接口](https://developers.notion.com/reference/update-page-markdown)。

### 第三次分享，在两段之间插入本地图片

把 `![[路线.png]]` 单独放一段，前后各留一个空行，保持原有文字不变。假设插件能在 Vault 中找到这张图片。

- 插件先把引用转换成临时占位符。Martian 生成包含段落、图片、段落的同步树和 Notion 块。此时还没有上传图片。
- 插件核对原 Markdown v2 基线，递归读取已有块。在每一层，旧块都要能按内容、格式和顺序唯一对应到新树。本例中，两段文字沿用原有块 ID，只需插入图片。首次切换只允许 `keep` 和 `append`。
- 写入图片块时，插件才上传文件或复用已挂载的 `file_upload` ID。确认写入后保存块映射。页面 ID 不变，以后即使移除图片也沿用 Block 路径。

若同时改写旧段落、重排列表，或图片把一句话拆成了两块，插件可能无法确认旧块的对应关系。可以先同步文字，再单独增加图片。详见[首次加入附件或 Callout](./04-sync.md#已同步笔记首次加入附件或-callout)。

### 第四次分享，修改图片下方的段落

这次插件已有 `syncKey → blockId` 映射。Martian 在同一个父块下比较旧记录和新树，优先使用显式块标识，再结合内容、类型和顺序判断哪些块可以沿用。若只修改最后一段且仍可对应，计划为 `keep → keep → patch`。插件只改最后一个块，图片无须重新上传。

插件会合并连续的同级追加。Martian 的 `appendBlocksDeep` 按数量和请求体大小拆批，通过插件提供的客户端写入，拿到父块 ID 后再继续写子块。替换时先写新块，再删除待移除的旧块。移动、删除或改变类型可能改变块 ID。参见 [追加子块的限制](https://developers.notion.com/reference/patch-block-children)。

## 数据库格式和正文路径如何选择

**数据库格式决定属性如何填写。** 三种格式共用上述流程，都可以走任一正文路径。

| 格式 | 属性来源 |
| --- | --- |
| 通用 General | 文件名作为标题，可配置标题列名和是否写入 `tags` |
| NotionNext | 文件名作为标题，读取 `slug`、`tags`、`summary` 等。`stats` 优先于 `status`。默认 `type=Post`、`status=Draft`、`category=Obsidian` |
| 自定义 Custom | 按配置的列名和类型转换 frontmatter。标题缺省时使用文件名 |

**正文路径由处理后的内容和已有记录决定。** 插件先分离 frontmatter，尝试把已关联笔记的链接改成同一目标库的 Notion 链接，去掉代码和公式之外的 Obsidian 注释，并识别本地图片和 PDF。Martian 的 `analyzeMarkdown` 再检查语法。

| 条件 | 处理方式 |
| --- | --- |
| 已使用 Block 或有未完成的块操作 | 保留映射，优先核实中断的写入 |
| 简单顶层 Callout | 使用原生 `<callout>`，标题和正文分开，代码示例原样保留 |
| 有本地附件、折叠或复杂 Callout、未解析的双链、行内图片或部分 HTML、脚注等语法 | 走 Block。块级 HTML、脚注和引用定义可按可读原文保留 |
| 仅出现 `^day` 这样的 Obsidian 块标识 | 先查重，重复则暂停。校验通过仍可走 Markdown v2，标识不展示在正文中 |
| 其他兼容文本 | 走 Markdown v2，普通段落无须建立整棵块映射 |

**正文附件和数据库文件属性分开处理。** 正文附件按数据库 ID、扩展名和 SHA-256 摘要复用已确认的上传记录。插件从已同步的引用路径建立索引，附件修改时只调度引用它的目标笔记。自定义 Files & media 属性只取第一个外部 URL，已有其他文件时暂停，避免覆盖远端文件列表。

## 哪些状态决定了能否重试

插件目录的 `sync-state.json` 保存上次成功同步的依据，也就是基线。页面记录按数据库简称和页面 ID 查找，并核对文件路径。笔记里的页面 ID 只能说明目标页是谁，无法单独证明远端内容未变。

| 情况 | 插件如何处理 |
| --- | --- |
| 建页超时，或新页 ID 未写回笔记 | `pendingLinks` 以简称和路径记录结果未知或已知 ID，阻止自动重复建页。先检查数据库和回收站 |
| 只有页面 ID，缺少基线 | Markdown 可在两端正文一致时补建记录。Block 缺少映射时暂停。首次写入若因长段落拆块等原因无法一一映射，也可能只完成上传 |
| 远端正文被改过 | Markdown 比较远端哈希。Block 优先比对整页 Markdown 指纹，忽略识别出的临时签名参数，部分情况下退回比较 `last_edited_time`。发现差异则暂停 |
| Markdown 写入后断网 | 保持笔记不变再分享。完整远端 v2 正文与待发正文一致，页面、路径、属性哈希等核对通过时，可只补记基线 |
| Block 写到一半 | `pending` 记录已完成操作和正在发送的请求。重试先核对远端 ID、位置和内容，无法证明结果时暂停 |
| 确认以本地为准 | 手动重建保留页面和属性。Markdown 用 `replace_content`。Block 保留含子页面、子数据库或合并单元格表格的分支，先追加新正文，再移除可删除的旧块 |

已有页面在写正文前检查属性冲突，提交属性前再次读取原页。`propertyHash` 判断整体变化，`propertyDigests` 逐字段比较上次同步值、本地值和远端值。本地未改的字段不发送。两端改成不同值时暂停，正文和属性可能分别完成。遇到冲突先保留两端副本，按[恢复步骤](./04-sync.md#notion-上有新修改时怎么办)处理。

## 与 Notion API 的对应关系

| 层次 | 当前实现 |
| --- | --- |
| HTTP 接口 | 插件用 Obsidian 的 `requestUrl` 发请求。URL 中的 `/v1` 是路径前缀，常规请求头为 `Notion-Version: 2026-12-01` |
| Markdown 格式 | GET 在查询参数、PATCH 在请求体显式指定 `markdown_version=v2`。新版拒绝 v1，旧基线校验才临时用 `2026-03-11` 读取 v1。旧读法失效时停止迁移，见[格式说明](https://developers.notion.com/guides/data-apis/working-with-markdown-content) |
| 页面与属性 | `GET /v1/databases/{id}` 解析数据源，`POST /v1/pages` 建页，`GET/PATCH /v1/pages/{id}` 核对原页或更新属性。按 ID 读取页面，避开了[新版列表接口默认只返回标题属性](https://developers.notion.com/guides/get-started/upgrade-guide-2026-12-01)的影响 |
| 块与附件 | `GET/PATCH /v1/blocks/{id}/children` 列出或插入子块，`GET/PATCH/DELETE /v1/blocks/{id}` 操作单块。`/v1/file_uploads` 管理上传会话和[分片上传](https://developers.notion.com/guides/data-apis/sending-larger-files) |
| 请求调度 | `NotionQueue.ts` 按连接串行调度，手动任务优先。共享并发的相同 GET，写操作会隔开两次读取。默认每 60 秒最多发送 180 次请求，服务端限流时整条队列退避 |
| 数据库结构 | 配置后通过 `GET /v1/data_sources/{id}` 核对属性 ID 和类型，映射当前列名 |
| 重试边界 | 页面和块请求对 429、529 有限退避，排除明确封禁。附件也处理 429、529。建页遇到 503 且有已提交 ID 时，先保存 ID，再核实原页和属性。首次写入失败会保留页面。参见[官方重试建议](https://developers.notion.com/reference/request-limits) |

## 从哪里读源码

插件从 npm 安装 `@jxpeng98/martian@1.3.2`。修改相邻的 Martian 仓库后，需要更新插件依赖包才能把改动带入插件构建。

| 要回答的问题 | 插件内的入口 | Martian 内的入口 |
| --- | --- | --- |
| 哪篇笔记发往哪里 | `src/main.ts`、`src/upload/uploadCommand.ts`、`src/upload/Upload2Notion.ts` | 由插件决定 |
| 如何选择路径和定位文本 | `buildSyncPayload()`、`sync/EnhancedMarkdownSync.ts` | `src/markdown/notion.ts`、`src/markdown/edit.ts` |
| 如何沿用旧块并执行变更 | `sync/MarkdownAdoption.ts`、`sync/BlockSyncService.ts`、`sync/NotionBlockClient.ts` | `src/sync/diff.ts`、`src/notion/upload.ts` |
| 如何恢复中断的写入 | `sync/SyncStateFile.ts`、`sync/RecoveryCheck.ts`、`updateYaml.ts` | 提供操作计划和已追加块的映射 |

表中插件的短路径相对 `src/upload/`。可从 `tests/integration/inPlaceSync.test.ts` 和 `blockRecovery.test.ts` 查看完整场景。[第二十轮桌面验收](../live-test-round-20-2026-12-17.md)记录了真实写入、通知频率、冲突保护与日志验证。
