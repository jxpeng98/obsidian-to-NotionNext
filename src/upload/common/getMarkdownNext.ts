import {SyncNoticeError} from "../../lang/syncNotice";
import { App, TFile } from "obsidian";
import { i18nConfig } from "../../lang/I18n";
import { PluginSettings } from "../../ui/settingTabs";

export async function getNowFileMarkdownContentNext(
    app: App,
    settings: PluginSettings,
    file?: TFile,
    sourceMarkdown?: string,
) {
    const nowFile = file ?? app.workspace.getActiveFile();
    let emoji = '';
    let cover = '';
    let tags = [];
    let type = '';
    let slug = '';
    let stats = '';
    const status = '';
    let category = '';
    let summary = '';
    let paword = '';
    let favicon = '';
    let datetime = '';

    const FileCache = nowFile ? app.metadataCache.getFileCache(nowFile) : null;
    const frontmatter = FileCache?.frontmatter || {};
    try {
        emoji = frontmatter.titleicon;
        cover = frontmatter.coverurl;
        tags = frontmatter.tags;
        type = frontmatter.type;
        slug = frontmatter.slug;
        stats = frontmatter.stats || frontmatter.status;
        category = frontmatter.category;
        summary = frontmatter.summary;
        paword = frontmatter.password;
        favicon = frontmatter.icon;
        datetime = frontmatter.date;
    } catch (error) {
        throw new SyncNoticeError(i18nConfig["set-tags-fail"]);
    }
    if (nowFile) {
        const markDownData = sourceMarkdown ?? await nowFile.vault.read(nowFile);
        return {
            markDownData,
            nowFile,
            emoji,
            cover,
            tags,
            type,
            slug,
            stats,
            category,
            summary,
            paword,
            favicon,
            datetime,
        };
    } else {
        throw new SyncNoticeError(i18nConfig["open-file"]);
    }
}
