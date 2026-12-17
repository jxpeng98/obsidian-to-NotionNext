import {SyncNoticeError} from "../../lang/syncNotice";
import { App, TFile } from "obsidian";
import { i18nConfig } from "../../lang/I18n";
import { PluginSettings } from "../../ui/settingTabs";

export async function getNowFileMarkdownContentGeneral(
	app: App,
	settings: PluginSettings,
	file?: TFile,
	sourceMarkdown?: string,
) {
	const nowFile = file ?? app.workspace.getActiveFile();
	let cover = '';
	let tags = [];

	const FileCache = nowFile ? app.metadataCache.getFileCache(nowFile) : null;
    const frontmatter = FileCache?.frontmatter || {};
	try {
		cover = frontmatter.coverurl;
		tags = frontmatter.tags;
	} catch (error) {
		throw new SyncNoticeError(i18nConfig["set-tags-fail"]);
	}

	if (nowFile) {
		const markDownData = sourceMarkdown ?? await nowFile.vault.read(nowFile);
		return {
			markDownData,
			nowFile,
			cover,
			tags,
		};
	} else {
		throw new SyncNoticeError(i18nConfig["open-file"]);
	}
}
