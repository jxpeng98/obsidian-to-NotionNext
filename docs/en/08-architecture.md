---
title: How Martian and the plugin sync a note
description: Follow a note from its first share through a Markdown edit, a local image insertion and a block update.
---

# How Martian and Share to NotionNext sync a note

**Sync runs from Obsidian to Notion.** Share to NotionNext identifies the page, checks whether it can safely write, sends the requests and saves the result. Martian converts the body and plans the edits. The plugin reads Notion to detect conflicts. It does not merge remote changes into the local file.

This guide covers Share to NotionNext `2.9.0`, `@jxpeng98/martian@1.3.2` and [Notion API `2026-12-01`](https://developers.notion.com/reference/versioning), checked on December 17, 2026.

## Four syncs of the same note

Suppose you [configured](./03-configuration.md) a NotionNext database with the abbreviation `blog`. Your file is called `Weekend walk.md`.

```markdown
---
autosync-database: [blog]
slug: weekend-walk
tags: [walking]
---

Meet at the north gate.

Leave on Saturday.
```

### 1. Create the page

The manual command selects a destination. Auto sync listens for Markdown file changes, waits for the editing delay and processes the listed destinations in order. Edits made while the same file is uploading wait for the next run. Both paths reach `Upload2Notion.sync()`.

1. The plugin checks the database’s `data_sources`. It can select a single source automatically. With multiple sources, specify the target. The database ID locates the container. The [create request](https://developers.notion.com/reference/post-page) uses `parent.data_source_id`.
2. With no `NotionID-blog` or unresolved creation attempt, the plugin records the attempt and creates a page with properties but an empty body. The title is “Weekend walk” and the default status is `Draft`. The downstream NotionNext site controls how the page appears on the web.
3. The plugin checks that the new body is empty and sends the paragraphs with Markdown v2 `insert_content` at the start. Separating the two requests preserves a leading H1 that could otherwise become the page title, as seen in the [API probe](../live-probe-2026-12-11.md).
4. The plugin records the result, writes `NotionID-blog`, optionally sets `link-blog` and ensures the auto sync list includes `blog`. Another destination gets its own page ID and sync history.

### 2. Change Saturday to Sunday

The plugin retrieves the linked page, checks its parent, trash status and local file association, then reads the remote Markdown. It compares that text with the previous remote hash. The local hash tracks the converted note separately because Notion may normalize formatting, for example by returning bold text in `<b>` tags.

If the remote text is unchanged and matches the example, Martian identifies one unique paragraph. The plugin sends this body to `PATCH /v1/pages/{page_id}/markdown`.

```json
{
  "markdown_version": "v2",
  "type": "update_content",
  "update_content": {
    "content_updates": [
      { "old_str": "Leave on Saturday.", "new_str": "Leave on Sunday." }
    ]
  }
}
```

A new paragraph at the end can use `insert_content` with `end`. A middle insertion can use a unique following paragraph as a `before_content` anchor. For repeated text, Martian expands the match up to the entire old body if necessary. It still requires a match. The plugin checks response completeness, text outside the edit and warnings. Only verified equivalent formatting with a `normalized_content` warning is accepted. Unexpected warnings, content loss and mismatched page IDs stop sync. See [Update page Markdown](https://developers.notion.com/reference/update-page-markdown).

Distant edits can share one `content_updates` request. After partial success or an uncertain 503, the plugin checks the saved ranges, unchanged text and remaining unique matches before checkpointing and sending only missing ranges. Ambiguous changes pause sync.

Large initial notes and rebuilds use batched blocks above 450,000 serialized UTF-8 bytes or 4,500 nonblank lines. The Markdown path can split large insertions at top-level syntax boundaries and verify each segment.

### 3. Insert a local image

Add `![[route.png]]` between the paragraphs with a blank line on each side. Leave both existing paragraphs unchanged.

The plugin resolves the file in the vault and uses a placeholder while Martian builds the sync tree and renders blocks. The plugin verifies the Markdown v2 baseline and reads existing block IDs. Each set of siblings must match uniquely in order, including formatting and nesting. The first transition permits only `keep` and `append`.

The plugin can now keep both paragraphs, insert the image and save the block mapping. It uploads the file on demand or reuses a confirmed upload ID. Subsequent edits stay on the block path even after you remove the image. If the match is ambiguous, try [syncing text edits separately](./04-sync.md#adding-the-first-attachment-or-callout).

### 4. Edit the final paragraph

Martian compares the new tree with saved `syncKey → blockId` mappings. It matches siblings using explicit IDs, content, type and order. A compatible edit to the last paragraph gives `keep → keep → patch`. The image needs no upload.

The plugin groups consecutive sibling appends. Martian’s `appendBlocksDeep` splits requests by count and size and uses returned parent IDs to write descendants through the supplied client. Replacements write new blocks before deleting old ones. Moving or changing a block’s type can change its ID. See [Append block children](https://developers.notion.com/reference/patch-block-children).

## What selects the sync path?

Database format controls properties. General uses the filename and optional tags. NotionNext also reads fields such as `slug`, `summary` and `status` (`stats` takes precedence). Custom maps configured columns and uses the filename as a fallback title.

All three share the body logic. The plugin separates frontmatter, resolves links to notes shared to the same destination, strips Obsidian comments outside code and math, and identifies local files. Martian’s `analyzeMarkdown` classifies the prepared text.

- Compatible text uses Markdown v2. A block marker such as `^day` requires an identity check. Duplicate IDs stop sync.
- Simple, top-level callouts use native Markdown v2. Local attachments, folded or complex callouts, unresolved wiki links, inline images and certain HTML or footnote constructs select blocks. Existing mappings and interrupted block operations keep the block path.
- Body attachments use a database-scoped cache keyed by extension and SHA-256. A reverse index schedules dependent notes after file modifications. A custom Files & media property takes the first external URL and stops on a conflicting remote file list.

## What makes a retry safe?

The plugin’s `sync-state.json` records the last confirmed state by database abbreviation and page ID. The file path helps detect a different note pointing at the same page.

| Situation | Response |
| --- | --- |
| Page creation timed out or the ID could not be saved | `pendingLinks` records the uncertain attempt or known ID by destination and path. Check the database and trash before retrying |
| Only the page ID remains | Matching Markdown can establish a baseline. Missing block mappings stop incremental updates |
| Remote edits | Markdown uses its remote hash. Blocks prefer a whole-page Markdown fingerprint that ignores recognized temporary signature parameters, with an edit-time fallback when available |
| Lost Markdown response | Retry the unchanged note. If the complete v2 body matches and identity and property checks pass, the plugin can record success without another body write |
| Interrupted block write | The plugin checks the recorded request against remote IDs, position and content. It stops if it cannot verify the outcome |
| Confirmed manual rebuild | Markdown uses `replace_content`. Blocks preserve branches containing child pages, databases or merged tables and append the new body before removing eligible old blocks |

The plugin checks property conflicts before syncing the body and checks affected fields again before sending the separate page update. It compares each local value and remote value with the saved field digest. Unchanged local fields are omitted. Diverging edits to one field stop sync. Save both versions before [resolving conflicts](./04-sync.md#when-notion-has-newer-edits).

## Notion API and source map

The plugin uses Obsidian’s `requestUrl`. The URL prefix stays `/v1`. Normal requests set `Notion-Version: 2026-12-01` and Markdown reads and writes explicitly select v2. Only a legacy Markdown baseline check uses `2026-03-11` to read v1. If that read fails, migration stops. See [Markdown versions](https://developers.notion.com/guides/data-apis/working-with-markdown-content).

| Responsibility | Implementation under `src/upload/` | API |
| --- | --- | --- |
| Schedule requests | `common/NotionQueue.ts` | One active request per connection, manual priority, shared reads and throttle delays, up to 180 requests per rolling minute |
| Read schema | `common/NotionSchema.ts` | Read a data source by ID and validate bound property IDs and types before syncing |
| Resolve parent and manage page properties | `common/UploadBase.ts`, `Upload2Notion.ts` | Read database and page by ID, create or patch a page. Direct lookup avoids the [new list property defaults](https://developers.notion.com/guides/get-started/upgrade-guide-2026-12-01) |
| Plan and verify Markdown edits | `sync/EnhancedMarkdownSync.ts`, Martian’s `planMarkdownEdit` | GET and PATCH page Markdown |
| Map and update blocks | `sync/MarkdownAdoption.ts`, `sync/BlockSyncService.ts`, Martian’s `diffBlocks` | List or append children and fetch, patch or delete blocks |
| Attach files | `common/AttachmentWrites.ts`, `common/AttachmentUploader.ts` | File upload sessions with [multipart uploads](https://developers.notion.com/guides/data-apis/sending-larger-files) |
| Recover writes | `sync/SyncStateFile.ts`, `sync/RecoveryCheck.ts` | Verify remote results before resuming |

Page and block requests back off on 429 and 529 responses except explicit blocking. Attachment uploads also respect 429 and 529. A 503 with a committed page ID triggers a readback before initialization. Failed initialization leaves the page intact. See [Notion’s retry guidance](https://developers.notion.com/reference/request-limits).

The plugin pins `@jxpeng98/martian@1.3.2` from npm. Changes in a neighboring checkout only reach the plugin after a dependency update. The [desktop acceptance report](../live-test-round-20-2026-12-17.md) covers live updates, notification frequency, conflict handling and DevTools logs.
