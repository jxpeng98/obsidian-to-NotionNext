---
title: 安装插件
description: 如何安装 Obsidian to NotionNext 插件
---

# 安装插件

## 从旧版本升级到 2.9

1. 确认 Obsidian 版本至少为 1.5.7。先暂停自动同步，等当前写入完成，退出 Obsidian。私下备份笔记和整个插件目录，默认路径为 `.obsidian/plugins/share-to-notionnext/`。其中的 `data.json` 可能包含令牌。
2. 手动升级时，解压后仅替换目录中的 `main.js` 和 `manifest.json`。请保留原目录、数据库简称、笔记路径和所有状态文件。如果此前手动安装过候选版，客户端同样显示 `2.9.0`。请通过正式版 ZIP 更新并核对 `SHA256SUMS`。
3. 启用插件后，旧版内嵌的同步记录会迁移到 `sync-state.json`。如提示读取失败，保留原文件和 `.bak` 备份，暂停写入并检查文件权限。不要通过删除同步记录来重试。
4. 从已关联的测试笔记开始，核对目标页面 ID 和远端正文，手动同步一次。确认原链接和内容正确后再恢复自动同步。若需回退，请先保留两端最新内容，再关闭客户端，成套还原升级前的本地备份。回退不会撤销已写入 Notion 的修改。

## 首次安装

当你在 Notion 端完成上一章节的设置后，就可以在 Obsidian 里安装和配置插件了。

1. 打开 Obsidian 的 `设置`。
![obsidian](https://r2imga.jxpeng.dev/2025/10/6f80d5126391162dd7cc98de87d3c1b2.png)

2. 找到 `第三方插件` 菜单。
![community-plugins](https://r2imga.jxpeng.dev/2025/10/adf7dd7d292dcc331d7625b8f409f222.png)
::: tip
如果你之前没有启用过第三方插件，可能需要先关闭 `安全模式`（点击 `打开社区插件`）。
:::

3. 进入 `社区插件` -> `浏览`。
![browse](https://r2imga.jxpeng.dev/2025/10/e4f170f966902999fe2137196d8b6f9c.png)

4. 搜索 "NotionNext" 并点击 `安装`。
![install](https://r2imga.jxpeng.dev/2025/10/1b0fcf15bc80aeb3714d9c97cbc6d5b0.png)  

5. 安装完成后，记得 `启用` 插件。
![enable](https://r2imga.jxpeng.dev/2025/10/6c7a7ee7d6e5861a3f0867c826e3f2c0.png)  

启用后，你就可以在插件设置列表中找到 "Share to NotionNext"，并在下一步开始[配置你的数据库](./03-configuration.md)了。
