---
title: Installation
description: Guide to installing the Obsidian to NotionNext plugin
---

# Installation

## Upgrading to 2.9

1. Check that Obsidian is at least 1.5.7. Pause auto sync, wait for pending writes and quit Obsidian. Back up your notes and the complete plugin folder, usually `.obsidian/plugins/share-to-notionnext/`. Keep the backup private because `data.json` may contain a token.
2. For a manual upgrade, extract the ZIP and replace only `main.js` and `manifest.json`. Keep the folder, database abbreviations, note paths and state files intact. Earlier candidates also display `2.9.0`. If you installed one manually, download the stable ZIP and verify it against `SHA256SUMS`.
3. On startup, the plugin moves embedded sync history into `sync-state.json`. If loading fails, keep the state file and its `.bak` backup, pause writes and check file permissions. Deleting sync history removes recovery information.
4. Check the page ID and remote content of a linked test note, then sync it manually. Resume auto sync once the original link and content are correct. To roll back, save the latest copies from both sides, quit Obsidian and restore the pre-upgrade files together. A local rollback cannot undo writes to Notion.

## First installation

Once you have completed the previous section setup on the Notion side, you can install and configure the plugin in Obsidian.

1. Open Obsidian's `Settings`.
![obsidian](https://r2imga.jxpeng.dev/2025/10/6f80d5126391162dd7cc98de87d3c1b2.png)

2. Navigate to `Community plugins`.
![community-plugins](https://r2imga.jxpeng.dev/2025/10/adf7dd7d292dcc331d7625b8f409f222.png)
::: tip
If you haven't enabled community plugins before, you may need to turn off `Safe mode` first (`Turn on Community plugins`).
:::

3. Go to `Community plugins` -> `Browse`.
![browse](https://r2imga.jxpeng.dev/2025/10/e4f170f966902999fe2137196d8b6f9c.png)

4. Search for "NotionNext" and click `Install`.
![install](https://r2imga.jxpeng.dev/2025/10/1b0fcf15bc80aeb3714d9c97cbc6d5b0.png)  

5. After installation, enable the plugin.
![enable](https://r2imga.jxpeng.dev/2025/10/6c7a7ee7d6e5861a3f0867c826e3f2c0.png)  

Now, once enabled, you can find the "Share to NotionNext" settings in the plugin settings tab to begin [configuring your databases](./03-configuration.md) in the next step.
