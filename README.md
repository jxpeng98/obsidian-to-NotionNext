# Share to NotionNext

[![Test](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/test.yml/badge.svg)](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/test.yml)
[![Release](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/release.yml/badge.svg)](https://github.com/jxpeng98/obsidian-to-NotionNext/actions/workflows/release.yml)
[![Obsidian Downloads](https://img.shields.io/badge/dynamic/json?logo=obsidian&color=%23483699&label=downloads&query=%24%5B%22share-to-notionnext%22%5D.downloads&url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2Fmaster%2Fcommunity-plugin-stats.json)](https://GitHub.com/jxpeng98/obsidian-to-NotionNext/releases/)
[![GitHub release (with filter)](https://img.shields.io/github/package-json/v/jxpeng98/obsidian-to-NotionNext)](https://github.com/jxpeng98/obsidian-to-NotionNext/releases/)

[中文版](README-zh.md)

[Upgrading to 2.9](docs/en/02-installation.md) · [First connection](docs/en/03-configuration.md) · [How sync works](docs/en/08-architecture.md) · [Recovering from conflicts](docs/en/04-sync.md#when-notion-has-newer-edits) · [日本語ガイド](docs/ja/index.md)

Share files from Obsidian to any Notion database using the Notion API. This plugin supports general Notion databases, NotionNext blog templates, and fully custom database schemas.

**For detailed instructions, please visit the [documentation website](https://obsidian-to-notionnext.pages.dev/).**

**[2.9.0 release notes](docs/en/06-changelog.md)** · Requires Obsidian 1.5.7 or later. Back up your notes and plugin folder before upgrading. Automatic success notices are off by default. [Configure notifications and debug logs](docs/en/05-troubleshooting.md).

## Features

- **Multiple Database Types**: Supports General, NotionNext, and Custom databases.
- **Custom Properties**: Map any frontmatter key to any Notion property in custom databases.
- **Flexible Syncing**: Choose which database to sync to on-the-fly.
- **Incremental sync**: Uses Notion API `2026-12-01` with Markdown v2 for eligible notes and mapped block updates for notes that need them. Repeated blocks and reordering are supported. Sync pauses on remote conflicts, missing mappings, unconfirmed writes, or duplicate explicit block IDs.
- **Attachment Upload**: Manual and automatic sync support local images and PDFs linked with Wikilinks or Markdown links. Incremental sync uploads attachments only when needed and reuses confirmed Notion uploads.

If a note needs a new baseline, choose **Rebuild Notion page content** for its database. Check the confirmation before replacing the body with the local note. Rebuild preserves the page ID and properties, and protects child pages and databases. A rebuild or moved block can change block IDs and consume the workspace's block creation allowance.

## Acknowledgment

This plugin is a fork of the original [obsidian-to-notion](https://github.com/EasyChris/obsidian-to-notion) by EasyChris, with added features and support for more flexible database configurations.
