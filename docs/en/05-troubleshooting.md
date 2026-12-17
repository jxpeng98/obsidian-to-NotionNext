---
title: Troubleshooting
description: Common issues and solutions for the Obsidian to NotionNext plugin
---

# Troubleshooting

## Auto Sync Issues

### Auto sync not working?

**Possible causes and solutions:**

- **Auto sync not enabled**: Ensure auto sync is enabled in plugin settings under General Settings
- **Check the destination.** Add a configured database abbreviation to the auto-sync key (default `autosync-database`) in frontmatter. A new note can sync without a NotionID.
- **Invalid database configuration**: Check that your database configuration is valid and the API credentials are correct
- **Console errors**: Look for errors in the developer console (`Ctrl+Shift+I` / `Cmd+Option+I`)

### Why does sync slow down when Obsidian is minimized?

The auto-sync delay controls how long to wait after the last edit. Obsidian may deliver a file event late while the window is hidden. If the file was modified during the current hidden interval and within the last 60 seconds, the plugin counts the elapsed time toward the delay. Older, invalid or future timestamps get the full delay from event delivery. Overdue queued edits can start when the window becomes visible again.

Enable detailed debug logs as described below, then filter for `[NotionNext]` and `timing`. Only stages lasting at least one second produce timing records.

- `mtimeAge` measures the age of a recent file timestamp at event delivery. Copy and sync tools can preserve timestamps, so this only estimates delivery lag.
- `timer` and `lock` measure extra time waiting for a callback or a file lock after the deadline. `read` measures the first read of the note. `payload` measures preparation of the outgoing body. If Obsidian reports another edit while the read is pending, the plugin skips the older revision and reads again when the latest edit is due.
- `request` includes the time the host takes to return a result. If only `read` is slow, shortening the auto-sync delay won't make that read faster.
- `checkpoint` measures the total wait for one state update. `stateQueue` measures the wait from the first update in a batch until processing starts. `stateWrite` covers merging and saving a batch. Several notes can share one save, and queue and write times may overlap.
- `frontmatter` and `verify` cover note properties and the final read. These steps may still be running after Notion shows the new text. Let the current sync finish before retrying.
- `sync` includes the stages during execution and excludes the initial wait to start. All timings include time waiting for Obsidian to resume execution. Avoid adding a total to its component stages.

### Sync too frequent?

If auto sync is triggering too often while you're editing:

- **Increase the delay**: Go to plugin settings and increase the "Auto Sync Delay" value (default is 5 seconds)
- **Understanding the delay**: The delay timer resets each time you make an edit, so sync only triggers after you stop editing for the configured duration

### How can I reduce notifications?

In **Notifications and diagnostics**, choose whether to show successful manual and automatic syncs separately. These switches do not change how often the plugin syncs.

- Manual sharing shows one confirmation by default. Automatic success notices are off by default. When enabled, the same success for a note appears at most once every 30 seconds.
- One result covers all databases for the note. Clipboard and single-file warnings appear in that result. Recovered Markdown warnings go to detailed logs only.
- Errors and actionable warnings still appear. An identical automatic issue is muted for 60 seconds. A different issue, a failure after recovery or a manual retry can notify immediately.

### How do I trace a sync in DevTools?

Turn on **Detailed debug logs**. Open the Console with `Ctrl+Shift+I` or `Cmd+Option+I`, enable **Verbose**, and filter for `[NotionNext]`. Reproduce the issue and find the `target` entry with the note name and database alias. Filter by its number (for example `#42`) to see the payload type, requests and outcome. Shared queue and storage timings may have no operation number.

By default, only warnings and errors are logged. Look for the stage, reason and available HTTP status, API code or request ID. Hide note names and aliases before sharing logs. Turn off detailed logging after troubleshooting.

### Incremental sync paused

Save both copies and the sync state files, then follow the [conflict recovery steps](./04-sync.md#when-notion-has-newer-edits). For access errors, check the database ID, data source ID and integration permissions.

## General Sync Issues

### Sync failed with error message

If you see error messages during sync:

1. **Check API credentials**: Verify your Notion API token and Database ID are correct
2. **Check permissions**: Ensure the integration has access to the target database
3. **Network issues**: Check your internet connection
4. **Rate limiting**: Notion has API rate limits; wait a moment and try again
5. **Check console**: Open developer tools to see detailed error information

### Multiple database sync issues

When syncing to multiple databases:

- **Partial failures**: If one database fails, others will still continue syncing
- The combined notice identifies failed targets and their reasons.
- **Check frontmatter**: Verify all NotionID fields are present and correct (e.g., `NotionID-blog`, `NotionID-portfolio`)

## Getting Help

If the problem persists, you can [open an issue on GitHub](https://github.com/jxpeng98/obsidian-to-NotionNext/issues) with detailed error information and the steps you took.

You can find the error logs in Obsidian by going to developer tools (`Ctrl+Shift+I` or `Cmd+Option+I`) and checking the console for any error messages related to the NotionNext plugin.

### What to include in bug reports:

1. **Error messages**: Copy the exact error message from notifications or console
2. Include relevant `[NotionNext]` logs after hiding note names and aliases.
3. **Steps to reproduce**: Describe what you were doing when the issue occurred
4. **Configuration**: Mention which database format you're using (NotionNext, General, or Custom)
5. **Settings**: Note if auto sync is enabled and what delay is configured
