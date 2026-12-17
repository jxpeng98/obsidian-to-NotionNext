import {SyncNoticeError} from "src/lang/syncNotice";
import type {SyncFeedback} from "./sync/SyncFeedback";
import { App, TFile } from "obsidian";
import ObsidianSyncNotionPlugin from "../main";
import { DatabaseDetails } from "../ui/settingTabs";
import { i18nConfig } from "src/lang/I18n";
import { notionIdsEqual } from "./common/notionPage";
import { ensureAutoSyncDatabaseEntry, markdownFrontmatter } from "src/utils/frontmatter";

export async function updateYamlInfo(
    yamlContent: string,
    nowFile: TFile,
    res: any,
    app: App,
    plugin: ObsidianSyncNotionPlugin,
    dbDetails: DatabaseDetails,
    isAutoSync = false,
    pendingLink = false,
    feedback?: SyncFeedback,
) {
    let { url, id } = res;
    // replace www to notionID
    const { notionUser, NotionLinkDisplay } = plugin.settings;
    const { abName } = dbDetails
    const notionIDKey = `NotionID-${abName}`;
    const linkKey = `link-${abName}`;
    const autoSyncKey = plugin.getAutoSyncFrontmatterKey();

    if (notionUser !== "") {
        // replace url str "www" to notionID
        url = url.replace("www.notion.so", `${notionUser}.notion.site`)
    }

    // A body-only auto-sync need not open a frontmatter transaction. Require
    // agreement between the uploaded snapshot and the current metadata cache.
    // First links and recovery always go through the live ID check below.
    if (isAutoSync && !pendingLink && id) {
        const matches = (fields?: Record<string, unknown>) => {
            if (!fields || fields[notionIDKey] !== id) return false;
            if (NotionLinkDisplay ? fields[linkKey] !== url : linkKey in fields) return false;
            const targets = fields[autoSyncKey];
            if (!Array.isArray(targets)) return false;
            const expected = ensureAutoSyncDatabaseEntry(targets, abName);
            return targets.length === expected.length && targets.every((value, index) => value === expected[index]);
        };
        if (matches(markdownFrontmatter(yamlContent)) && matches(app.metadataCache.getFileCache(nowFile)?.frontmatter)) {
            return;
        }
    }

    await app.fileManager.processFrontMatter(nowFile, yamlContent => {
        if (yamlContent[notionIDKey] && !notionIdsEqual(yamlContent[notionIDKey], id)) {
            throw new SyncNoticeError(i18nConfig.SyncPageIdChanged);
        }
        if (yamlContent[linkKey]) {
            delete yamlContent[linkKey]
        }
        // add new notionID and link
        yamlContent[notionIDKey] = id;
        if (NotionLinkDisplay) {
            yamlContent[linkKey] = url;
        }

        // ensure auto sync database list contains current short name
        yamlContent[autoSyncKey] = ensureAutoSyncDatabaseEntry(
            yamlContent[autoSyncKey],
            abName
        );
    });

    // copy url to clipboard only if autoCopyNotionLink is enabled
    if (plugin.settings.autoCopyNotionLink && !isAutoSync) {
        try {
            await navigator.clipboard.writeText(url);
        } catch {
            feedback?.warn(i18nConfig.CopyErrorMessage, "clipboard");
        }
    }
}
