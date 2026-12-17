---
title: 更新日志
description: Obsidian to NotionNext 的版本更新与变更记录
---

# 更新日志

## 2.9.0（2026-12-17）

### 同步与通知

- 三种数据库格式均沿用已关联的 Notion 页面。使用 Notion API `2026-12-01` 和 Martian `1.3.2` 更新正文。需要重建时先确认并保留页面 ID。
- 手动同步默认只在完成时提醒一次，自动成功默认静默。多个同步目标合并反馈。同一笔记相同的自动成功提示间隔 30 秒，重复错误或警告间隔 60 秒。
- [详细调试日志](./05-troubleshooting.md)默认关闭。开启后在 DevTools 的 Verbose 级别按 `[NotionNext]` 和同步编号筛选。

### 数据库与附件

- 支持[读取数据库结构](./03-configuration.md)，按属性 ID 识别改名后的字段。
- 简单提示框使用 Markdown v2。支持多区间编辑、长文分批和部分成功后的核验恢复。
- 连接内统一调度请求。附件按 SHA-256 复用，修改图片或 PDF 时检查引用它的自动同步笔记。

### 冲突与恢复

- 只更新本地改动的属性。若同一属性在两端改成不同值，先提示核对。
- 新页正文写入失败时保留页面与待关联 ID。收到 503 时按已有 ID 回读核实，结果不明时暂停。
- 校验实际保存的正文，保护代码和公式。空的合并单元格列表不再引起表格恢复误判。Block 重建保护含合并单元格的分支。

### 升级与配置

- [升级前](./02-installation.md)请备份插件目录和笔记。最低 Obsidian 版本为 1.5.7。
- [新配置](./03-configuration.md)默认使用通用格式，关闭标签同步。保存时会检查简称、ID 和属性映射。已有配置保留原选项。
- 手动和自动同步使用中、英、日三语提示。遇到[远端修改](./04-sync.md#notion-上有新修改时怎么办)时先核对两份内容，避免重建时丢失远端编辑。

## v2.8.0 (2026-01-29)

### 新增

- **自动同步**：当内容或 frontmatter 变化时自动同步，支持可配置延迟与多数据库
- **附件上传**：通过 File Upload API 上传本地图片与 PDF，并插入为 `image`/`file` 块
- **自动复制 Notion 链接**：同步后自动复制页面链接到剪贴板
- **自动同步 frontmatter key**：可自定义自动同步数据库列表的 frontmatter key（默认 `autosync-database`）
- 完整的 UI 与通知 i18n 支持
- 通过 GitHub Actions + BRAT 的预发布测试流程

### 变更

- 优化自动同步行为与提示：无 `autosync-database` 或缺少 NotionID 的文件处理更智能
- 限制附件链接解析为 **Wikilinks** 与 **标准 Markdown 链接**（Obsidian/App URL 暂停/待办）
- 统一 Notion API 请求头 `Notion-Version` 为 `2025-09-03`
- 单文件上传限制降为 **5MB**，提升兼容性
- 强化设置面板与自动同步相关文档

### 修复

- 移动端兼容性修复：使用 `window.setTimeout` 替代 `NodeJS.Timeout`
- 防止同步循环，改进 frontmatter/正文变更检测
- 修复 Markdown 下划线导致的占位符解析问题
- 修复附件独占行时的块顺序
- 保留 `external` 图片转为 `file_upload` 时的图片标题
- 避免上传 `file` 块时重复显示文件名
- 修复同步成功通知出现 `undefined`（补充 `sync-preffix` i18n key）
