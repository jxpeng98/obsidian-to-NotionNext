---
title: Configuration
description: Guide to configuring Notion databases in the Obsidian to NotionNext plugin
---

# Database Configuration

Leave auto sync off while testing. Open **Settings → Share to NotionNext → Add New Database**. Use a test note without private information.

## Connect and read schema

Enter a token and database ID, choose the format and click **Connect and read schema**. This reads database and data source metadata only. If several sources are available, select one and click again. The preview shows field types, options, relation targets and write support.

For a new Custom configuration, leave the first row blank to populate supported fields automatically. Remove unwanted rows before saving. Existing bindings follow property IDs, so a remote rename preserves the local frontmatter key. A missing field, changed type or mismatched source pauses writes. Check the fields and reload the schema or choose **Use manual mapping**. Existing manual configurations stay manual.

## 1️⃣ General Database

1. Choose General and give the connection a display name and a unique abbreviation, for example `Study` and `notes`. The abbreviation identifies the connection in note properties. Abbreviations that differ only in case count as duplicates.
2. Enter the authorized integration token and database ID. For a single data source, leave Data Source ID empty for automatic detection during sync. For multiple sources, enter the target data source ID. Both IDs accept 32 hexadecimal digits or a hyphenated UUID.
3. The title property defaults to `title`. To target a different column name, enable the custom title option and enter the exact name.
4. Tag sync starts off for new connections. Only enable it if you want to upload tags and have a multi-select property called `tags`. Existing settings are preserved.

## 2️⃣ NotionNext Database

Choose NotionNext for a [NotionNext](https://github.com/tangly1024/NotionNext) blog. Use the same connection details as General and check that the target data source uses the matching blog template.

## 3️⃣ Custom Database

Choose Custom and fill in the connection details. The first row always maps the title. Enter the Notion title column name, such as `Name`. The plugin uses the matching note property if present and otherwise uses the filename.

Click **Add Custom Property**, enter the exact Notion property name and select its type. This example uses a title called `Name` and a number called `Score`.

```yaml
---
Name: Course notes
Score: 90
---
```

Supported types include text, number, select, multi-select, date, files and media, checkbox, URL, email and phone. Relations and rollups are unsupported.

## Auto Sync Frontmatter Entry

If you enable auto sync, the plugin needs a frontmatter entry that lists which configured databases should receive updates. You can customise the name of this entry in **Settings → Auto Sync Frontmatter Key** (default: `autosync-database`). Use any text you like—letters, numbers, emojis, or other scripts are all supported.

In your note's frontmatter, add the configured key and list the database abbreviations you created in the settings:

```yaml
---
title: My Article
autosync-database: [blog, ideas]
---
```

The entry can be a YAML list or comma-separated string, and manual uploads will automatically add the current database abbreviation if it is missing. If you change the key name in settings, update your frontmatter to match the new value.

## Finalizing Configuration

Click **Save**. Open a test note, search the command palette for the abbreviation and run **Share to Study (notes)**. Check the Notion page and the note’s `NotionID-notes` property. The first sync also records the target under the auto sync key, which defaults to `autosync-database`. You can now [enable auto sync](./04-sync.md) if needed.
