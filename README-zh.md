# Share to NotionNext

[![Test](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/test.yml/badge.svg)](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/test.yml)
[![Release](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/release.yml/badge.svg)](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/release.yml)
[![Obsidian Downloads](https://img.shields.io/badge/dynamic/json?logo=obsidian&color=%23483699&label=downloads&query=%24%5B%22share-to-notionnext%22%5D.downloads&url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json)](https://GitHub.com/jxpeng98/obsidian-to-NotionNext/releases/)
[![GitHub release (with filter)](https://img.shields.io/github/package-json/v/jxpeng98/obsidian-to-NotionNext)](https://github.com/jxpeng98/obsidian-to-NotionNext/releases/)

使用 Notion API 将文件从 Obsidian 分享到任何 Notion 数据库。此插件支持通用 Notion 数据库、NotionNext 博客模板和完全自定义的数据库模式。

**详细说明请访问[文档网站](https://obsidian-to-notionnext.pages.dev/)。**

[升级到 2.9](docs/zh/02-installation.md) · [首次配置](docs/zh/03-configuration.md) · [Martian 与插件的同步原理](docs/zh/08-architecture.md) · [恢复同步](docs/zh/04-sync.md#notion-上有新修改时怎么办) · [日本語ガイド](docs/ja/index.md)

**[2.9.0 更新日志](docs/zh/06-changelog.md)** · 最低支持 Obsidian 1.5.7。升级前请备份笔记和插件目录。自动同步成功默认静默，详见[通知与调试日志设置](docs/zh/05-troubleshooting.md)。

## 功能特性

- **多种数据库类型**：支持通用、NotionNext 和自定义数据库。
- **自定义属性**：在自定义数据库中，可将任何 frontmatter 键映射到任何 Notion 属性。
- **灵活同步**：即时选择要同步到哪个数据库。
- **增量同步**：使用 Notion API `2026-12-01`。兼容的笔记走 Markdown v2，需要逐块更新的笔记使用 block 映射。支持重复块和重排。发现远端冲突、映射缺失、写入结果无法确认或显式块 ID 重复时暂停同步。
- **附件上传**：手动和自动同步都支持以 Wikilink 或 Markdown 链接引用的本地图片和 PDF。增量同步按需上传，并复用已确认挂载的附件。

需要重新建立基线时，在该数据库对应的命令中选择「以本地为准重建 Notion 正文」，确认后用本地笔记重建远端正文。重建保留页面 ID 和属性，并保护子页面和子数据库。重建或移动块可能改变块 ID，并消耗工作区的块创建额度。

## 本机测试

本机开发验证：运行 `node scripts/test-local.mjs` 完成单元/集成测试与生产构建。完整命令、覆盖场景和实机验证边界见[本机测试说明](docs/local-testing.md)。

## 致谢

此插件是 EasyChris 的原创作品 [obsidian-to-notion](https://github.com/EasyChris/obsidian-to-notion) 的一个分支，增加了新功能并支持更灵活的数据库配置。
