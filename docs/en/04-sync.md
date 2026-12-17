---
title: Syncing Notes
description: How to sync your Obsidian notes to Notion using the NotionNext plugin
---

# Syncing Notes

After configuring your Notion database in the plugin settings, you can start syncing your Obsidian notes to Notion.

## Manual Sync

Open the note and run the database's `Share to …` command from the command palette. After the first successful upload the plugin saves the page ID in frontmatter.

If a new page was created but the plugin could not save the link, retries pause and show the page ID. Make sure the note is writable and verify the page in Notion. In the note at its original path, set the property shown in the notice (for example, `NotionID-notes`) to that ID and run the share command again. If a different ID is already present, check both pages before changing the link.

The plugin records the page ID before sending the body. If an automation has populated the page or the body upload fails, the plugin leaves the page in place and prompts you to check it. This also applies to empty pages.

### A lost connection, timeout or exit during page creation

If page creation is unconfirmed, keep the note at its original path and keep the database abbreviation unchanged. The page may already exist even if the request timed out or returned a server error. Automatic creation pauses, even across a restart. Check the destination and Notion trash first.

- **Found the page?** Verify the content and database, add the page ID to the indicated property, and share again. If the page is empty or incomplete, compare both copies before deciding whether to rebuild.
- **Certain no page was created?** Run the original database's share command and confirm a new attempt. Cancel if unsure. Keep the sync state file and note name intact.

## Incremental sync and recovery

All three database formats update the linked page in place and keep its ID and link. The old incremental sync toggle has been removed. This also protects pages linked under configurations that had the toggle disabled. Only unlinked notes create a new page. If a linked page is inaccessible, in trash or in a different data source, check its permissions and the `NotionID-<database abbreviation>` field before retrying.

Ordinary notes use Markdown v2. Appends send only the new paragraphs. Mid-page inserts can use the next unique paragraph as an anchor. Distant edits use separate, uniquely matched ranges when possible. Repeated text can require wider context or a full-body match. Pages with local attachments or complex syntax use the block engine. It batches consecutive sibling inserts and keeps block HTML, footnotes and reference definitions as readable source text.

The plugin sends only locally changed fields. For example, changing the date in Obsidian leaves a status edited in Notion intact. If both sides changed the same field differently, reconcile that field before syncing again. The body and properties are written separately, so the body may already be up to date when a property conflict appears.

### Adding the first attachment or callout

For a worked example, see [How Martian and the plugin sync a note](./08-architecture.md).

Insert a standalone image, PDF or callout into a previously synced Markdown v2 note. Leave a blank line on each side. Use your usual share command or wait for auto sync.

A simple standalone callout such as `> [!tip] Save a copy` can stay on Markdown v2. Folded, nested and complex callouts use blocks, as do local attachments. When switching to blocks, the plugin checks remote content and reads existing block IDs. If it can uniquely match every original block by content, formatting, order and hierarchy, it inserts only the additions and saves a block mapping. Later edits use the block engine even if you remove the attachment.

Sync can pause if you also edit existing paragraphs, move list items, insert ambiguous duplicates or split a paragraph with an inline image. Preserve edits on both sides and try syncing text changes and additions separately. After an interruption, retry the same note first so the plugin can check which inserts succeeded.

### When Notion has newer edits

Pause auto sync and save copies of both versions. Keep the original note path, database abbreviation and `NotionID-<abbreviation>` property. The plugin does not merge Notion edits back into your note automatically.

- **Keep the Notion version.** For a plain Markdown v2 note, match the local body to the remote text, keep note properties intact and share manually. If the content and mapping checks pass, the plugin updates its local record. To merge your edits, add the desired passages from your backup and sync again.
- **Keep the local body.** Check the destination and save any remote-only edits first. **Rebuild Notion page content** replaces the remote body. The page ID stays the same and block IDs may change.
- **Still paused, or using attachments or complex blocks?** Keep the page ID and state files. Check the data source, note path and page access. Matching text alone may be insufficient to recover a block mapping.

If page creation was interrupted, follow the [page linking instructions](./04-sync.md) to avoid creating duplicates.

### When sync pauses

If the connection drops or Obsidian exits after updating a linked Markdown v2 page, leave the note unchanged and share again after reconnecting. The plugin reads back the original page. If its complete Markdown matches the outgoing body and the page, database, path and managed properties pass verification, the plugin can restore the local baseline without writing the body again. Reconnecting alone does not trigger a retry.

Moving, removing or changing the type of a block can change individual block IDs. In custom databases, title edits leave populated Files & media properties intact. Sync stops before writing if the requested file differs from the files already present.

If a remote edit, `no_match` warning or uncertain write stops sync, compare both copies first. Retry network failures after reconnecting. To replace the body with the local version, run **Rebuild Notion page content** and check the database before confirming. This keeps the page ID and properties but may change block IDs. If you edit the note after an interrupted rebuild, confirming again uses the latest note.

## Attachment Upload

The plugin automatically detects and uploads local attachments (images, PDFs, etc.) from your notes to Notion.

### Supported Attachment Formats

**Image formats:**
- PNG, JPG, JPEG, GIF, WebP, SVG, HEIC, TIF, TIFF, BMP

**Other formats:**
- PDF

### Supported Link Formats

Currently supported:

#### Wikilink Format (Recommended)

```markdown
![[image.png]]
![[folder/image.png]]
![[image.png|alt text]]

[[document.pdf]]
[[folder/document.pdf]]
```

#### Standard Markdown Format

```markdown
![alt text](image.png)
![alt text](folder/image.png)
![](./relative/path/image.png)

[document.pdf](document.pdf)
[document.pdf](folder/document.pdf)
```

#### TODO

- [ ] Obsidian URL Format

  ```markdown
  ![](obsidian://open?vault=MyVault&file=path/to/image.png)
  ```

- [ ] App URL Format

  ```markdown
  ![](app://local/path/to/image.png)
  ```

### How Attachment Upload Works

Successful syncs record local dependencies. With auto sync enabled and a target configured, modifying an image or PDF schedules the notes that reference it. The plugin reuses confirmed uploads by database, file extension and SHA-256 digest. Older path-based cache entries may require a one-time upload after upgrading.

1. The plugin resolves local images and PDFs in your vault and keeps the original links in your note.
2. When writing a block, the plugin reuses a confirmed upload ID if available. Otherwise, it uploads the file through the Notion File Upload API.
3. Notion receives a file reference. Embedded images appear as image blocks. PDFs and regular attachment links appear as file blocks.

### Notes

- Attachment references inside code blocks are not processed
- External URLs (`http://` or `https://`) are not processed
- The plugin uses your Notion workspace’s file size limit, falling back to 5 MiB if it cannot read the limit. Files over 20 MiB use [multipart upload](https://developers.notion.com/guides/data-apis/sending-larger-files) when your workspace allows them.
- Ensure attachment files exist in your Vault

## Auto Sync

The plugin supports automatic syncing that monitors your notes for changes and automatically syncs them to Notion.

### Enabling Auto Sync

1. Open the plugin settings
2. Find the "Auto Sync" toggle under General Settings
3. Enable the toggle
4. Configure the "Auto Sync Delay" (default: 5 seconds, minimum: 2 seconds)

### Prepare the Frontmatter

Auto sync reads the database list from the frontmatter key you configured in **Settings → Auto Sync Frontmatter Key** (default: `autosync-database`). To make sure your notes can sync automatically:

- Add the configured key to your note's frontmatter
- List one or more database abbreviations that you defined in the plugin settings
- Keep the list updated if you change the databases a note should sync to

Example with the default key:

```yaml
---
title: My Article
autosync-database: [blog, portfolio]
---
```

If you change the key name in the settings, update your frontmatter to match.

### How Auto Sync Works

When auto sync is enabled:
- The plugin monitors markdown files for changes
- **Only files with the auto sync key in frontmatter will be processed**
- Files without the auto sync key are silently skipped - no sync operations or notices
- Notes with local images and PDFs can sync automatically. Incremental sync uploads attachments on demand and reuses mounted files. Examples in code, math and Obsidian comments do not trigger uploads.
- The delay starts at the last edit. When the window becomes visible, overdue edits are eligible immediately. Other edits keep their remaining delay. If the note is already uploading, its next edit waits for that upload to finish. Background scheduling and network time still affect completion.
- **First-time upload is supported**: No need to manually sync first - just add the frontmatter key and the plugin will handle the initial upload
- If a file is linked to multiple databases, it will sync to all of them automatically
- After the first sync, a `NotionID-{database}` will be added to the frontmatter for future updates

### Auto Sync Scenarios

#### Scenario A: New Document (First-Time Auto Upload)

```yaml
---
title: My New Article
autosync-database: [blog]
---
```

**Behavior:**
- ✅ Detects no NotionID present but `autosync-database` is configured
- ✅ Automatically performs first-time upload to the Blog database
- ✅ Adds `NotionID-blog: xxx` to the frontmatter after successful upload
- Successful automatic syncs are silent by default. Problems that need attention still appear.
- 📝 **No Action Required:** The plugin handles the initial upload automatically

#### Scenario B: Synced to One Database

```yaml
---
title: My Article
NotionID-blog: abc123
autosync-database: [blog]
---
```

**Behavior:**
- ✅ Detects 1 NotionID
- ✅ Automatically syncs to the Blog database
- Successful automatic syncs are silent by default. Problems that need attention still appear.
- 📝 **No Action Required:** Changes are automatically synced

#### Scenario C: Synced to Multiple Databases

```yaml
---
title: My Article  
NotionID-blog: abc123
NotionID-portfolio: def456
NotionID-notes: ghi789
autosync-database: [blog, portfolio, notes]
---
```

**Behavior:**
- Syncs each target in sequence and continues if one fails.
- One notice lists failed targets and their reasons. If all succeed, the plugin only shows a summary when automatic success notices are enabled.

#### Scenario D: Custom Frontmatter Key

```yaml
---
title: My Article
NotionID-blog: abc123
NotionID-portfolio: def456
🚀-sync-targets: [blog, portfolio]
---
```

**Behavior:**
- ✅ Uses your custom key (for example `🚀-sync-targets`) configured in settings
- ✅ Syncs to the listed databases when NotionIDs are present
- 📝 **Remember:** Update both the setting and your frontmatter if you rename the key
### Auto Sync Best Practices

1. **Add Frontmatter Key**: Just add `autosync-database: [your-db]` to enable auto sync - no manual upload needed
2. **Configure Delay Appropriately**: Set a longer delay (5-10 seconds) if you make frequent edits
3. Choose your success notices in **Notifications and diagnostics**. The delay setting still controls how often sync runs.
4. For troubleshooting, turn on **Detailed debug logs**, enable **Verbose** in DevTools and filter for `[NotionNext]`.

### Troubleshooting

Having issues with auto sync? Check the [Troubleshooting Guide](05-troubleshooting.md) for detailed solutions to common problems.
