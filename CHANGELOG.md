# Changelog

## Unreleased

## 2.9.0 (2026-12-17)

### Before upgrading

- Requires Obsidian 1.5.7 or later. Pause auto sync, let pending uploads finish and back up your notes and plugin folder privately. Keep database abbreviations and note paths unchanged.
- Sync history and the attachment cache move from `data.json` to `sync-state.json`. Keep both files together. Settings may contain Notion credentials. Check a linked note before re-enabling auto sync.
- The first sync may update the rendering of Obsidian comments, highlights and block IDs. Existing Markdown v1 baselines use the older API for migration where v1 reads remain available.

### In-place updates

- Update the linked Notion page in all three database formats. Keep its page ID and link. A missing, inaccessible, trashed or mismatched page pauses sync.
- Use Notion API `2026-12-01` and Martian `1.3.2` for Markdown v2 edits, including disjoint changes and simple callouts. Preserve the first heading, literal code and math. Split large writes by serialized UTF-8 size.
- Track block IDs for nested lists, tables and attachments. Verify existing blocks before switching a Markdown page to mapped updates. Record progress so interrupted writes can resume after verification.
- Reuse confirmed uploads by SHA-256 and resync linked notes when an image or PDF changes. Schedule requests per connection and prioritize manual sync.

### Notifications and diagnostics

- Show one result per note across all targets. Manual success notices are on by default and automatic success notices are off. Both settings can be changed independently.
- Suppress identical automatic success notices for 30 seconds and identical warnings or failures for 60 seconds. This does not delay writes or silence manual retries.
- Show warnings and errors by default. Enable detailed logging and filter DevTools by `[NotionNext]` and the operation number to follow a sync. Hide note names and database abbreviations before sharing logs.

### Setup and recovery

- Discover data sources and fields in settings. Follow renamed properties by ID and validate new configurations before saving. Existing preferences are retained.
- Only update changed properties. Stop on conflicting remote changes and preserve local drafts. Verify partial or uncertain writes before retrying and retain newly created page IDs if initialization fails.
- Use **Rebuild Notion page content** only to replace the remote body intentionally. It preserves the page ID and properties and protects child pages and databases. Block IDs can change.
- See the [upgrade guide](https://github.com/jxpeng98/obsidian-to-NotionNext/blob/2.9.0/docs/en/02-installation.md) and [中文升级说明](https://github.com/jxpeng98/obsidian-to-NotionNext/blob/2.9.0/docs/zh/02-installation.md).

## 2.8.4 (2026-03-04)

### Fixed

- Fixed version bump with `tag-version-prefix="v"` in `.npmrc` causing incorrect version format in `package.json` (e.g. `v2.8.1` instead of `2.8.1`)

## 2.8.1 (2026-03-04)

### Added

- **Auto-sync success notice setting**: Toggle whether to show success notifications for auto-sync (defaults to off)

### Changed

- Auto-sync is quieter by default: success and "start upload" notices are suppressed unless explicitly enabled

### Fixed

- Auto-sync no longer shows "All blocks has been uploaded" (`BlockUploaded`) notice when success notices are disabled

## 2.8.0 (2026-01-29)

### Added

- **Auto Sync**: Automatically sync notes on content or frontmatter changes, with configurable delay and multi-database support
- **Attachment Upload**: Upload local images and PDFs to Notion via the File Upload API and insert them as `image`/`file` blocks
- **Auto-copy Notion Link**: Option to copy the Notion page link to clipboard after syncing
- **Auto-sync frontmatter key**: Customize the frontmatter key for auto-sync database lists (default: `autosync-database`)
- Comprehensive i18n support for UI and notifications
- Prerelease workflow for beta testing via GitHub Actions and BRAT

### Changed

- Improved auto-sync behavior and notices for files without `autosync-database` or missing NotionID
- Limited attachment link parsing to **Wikilinks** and **standard Markdown links** (Obsidian/App URL formats are now TODO/disabled)
- Standardized Notion API request header `Notion-Version` to `2025-09-03`
- Reduced per-file upload limit to **5MB** to maximize compatibility across Notion plans
- Enhanced settings tab and documentation for auto-sync usage

### Fixed

- Fixed mobile compatibility issues by using `window.setTimeout` instead of `NodeJS.Timeout`
- Prevented sync loops and improved change detection for frontmatter/body updates
- File placeholder tokens no longer break due to Markdown underscore parsing
- Better block ordering when attachments are on standalone lines in Markdown
- Preserve image captions when converting `external` images to `file_upload`
- Avoid duplicate filename display on uploaded `file` blocks
- Fixed `undefined` appearing in sync success notification by adding missing `sync-preffix` i18n key

---

## v2.8.0-beta.4 (2026-01-04)

### Added

- **Attachment Upload**: Upload local images and PDFs to Notion via the File Upload API and insert them as `image`/`file` blocks
- **Auto-sync safeguard**: Auto-sync is skipped for notes containing internal attachments (manual sync required)

### Changed

- Limited attachment link parsing to **Wikilinks** and **standard Markdown links** (Obsidian/App URL formats are now TODO/disabled)
- Standardized Notion API request header `Notion-Version` to `2025-09-03`
- Reduced per-file upload limit to **5MB** to maximize compatibility across Notion plans

### Fixed

- File placeholder tokens no longer break due to Markdown underscore parsing
- Better block ordering when attachments are on standalone lines in Markdown
- Preserve image captions when converting `external` images to `file_upload`
- Avoid duplicate filename display on uploaded `file` blocks

---

## v2.8.0-beta.3 (2025-12-10)

### Added

- **Auto-copy Notion Link setting**: New toggle to automatically copy the Notion page link to clipboard after syncing (defaults to on)
- **Smart auto-sync notice**: Show notice only for files that were previously synced but missing `autosync-database` field; new files are silently skipped

### Fixed

- Fixed `undefined` appearing in sync success notification by adding missing `sync-preffix` i18n key
- Fixed build error caused by removed `resetAutoSyncNoticeCache()` method reference
- Added `autoCopyNotionLink` to settings migration logic for seamless upgrades

### Changed

- Improved auto-sync behavior: files without `autosync-database` are now silently ignored unless they have an existing NotionID
- Updated documentation with new auto-sync scenarios (A-1 and A-2)

---

## v2.8.0-beta.2 (2025-11-05)

### Featured

- Added setting to customise the frontmatter key used for auto sync database lists (defaults to `autosync-database`)

## v2.8.0-beta.1 (2025-10-31)

### Added

- **Auto Sync Feature**: Automatically sync notes to Notion when content or frontmatter changes
  - Configurable delay (default: 5 seconds, minimum: 2 seconds)
  - Support for multiple database syncing
  - Smart detection to avoid sync loops when only NotionID is updated
  - Content hash comparison to detect body text changes
  - Works on both desktop and mobile platforms
- Added comprehensive i18n support for all UI elements and notifications
- Added prerelease workflow for beta testing via GitHub Actions and BRAT
- Added setting to customise the frontmatter key used for auto sync database lists (defaults to `autosync-database`)

### Changed

- Enhanced settings tab with auto-sync configuration options
- Improved debug logging for better troubleshooting
- Updated documentation with auto-sync usage guide and troubleshooting section

### Fixed

- Fixed mobile compatibility issues by using `window.setTimeout` instead of `NodeJS.Timeout`
- Fixed sync loop prevention logic to properly handle frontmatter and content changes
- Fixed cache update timing to ensure accurate change detection
