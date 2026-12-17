import {SyncNoticeError} from "../lang/syncNotice";
import {NotionRequestError} from "./sync/NotionBlockClient";
import {i18nConfig} from "../lang/I18n";
import {App, Notice, TFile} from "obsidian";
import {Upload2Notion, type DatasetType, type SyncRequest} from "./Upload2Notion";
import {CreationRetryCancelled} from "../ui/CreationRetryModal";
import {DatabaseDetails, PluginSettings} from "../ui/settingTabs";
import type ObsidianSyncNotionPlugin from "../main";
import {getNowFileMarkdownContentNext} from "./common/getMarkdownNext";
import {getNowFileMarkdownContentGeneral} from "./common/getMarkdownGeneral";
import {getNowFileMarkdownContentCustom} from "./common/getMarkdownCustom";
import {SyncFeedback} from "./sync/SyncFeedback";

interface UploadCommandOptions {
	isAutoSync?: boolean;
	file?: TFile;
	sourceMarkdown?: string;
	feedback?: SyncFeedback;
}

async function prepare(dataset: DatasetType, app: App, settings: PluginSettings, db: DatabaseDetails,
	file: TFile, options?: UploadCommandOptions): Promise<SyncRequest> {
	const common = {nowFile: file, app, isAutoSync: options?.isAutoSync};
	const source = options?.sourceMarkdown;
	if (dataset === "custom") {
		const data = await getNowFileMarkdownContentCustom(app, db, file, source);
		return {...common, dataset, cover: data.cover || "", customValues: data.customValues, markdown: data.markDownData};
	}
	const title = file.basename;
	if (dataset === "next") {
		const data = await getNowFileMarkdownContentNext(app, settings, file, source);
		return {...common, dataset, title, markdown: data.markDownData, tags: data.tags || [], cover: data.cover || "",
			emoji: data.emoji || "", type: data.type || "", slug: data.slug || "", stats: data.stats || "",
			category: data.category || "", summary: data.summary || "", password: data.paword || "",
			favicon: data.favicon || "", datetime: data.datetime || ""};
	}
	const data = await getNowFileMarkdownContentGeneral(app, settings, file, source);
	return {...common, dataset, title, cover: data.cover || "", tags: data.tags || [], markdown: data.markDownData};
}

function command(dataset: DatasetType) {
	return async (plugin: ObsidianSyncNotionPlugin, settings: PluginSettings, db: DatabaseDetails,
		app: App, options?: UploadCommandOptions) => {
		const file = options?.file ?? app.workspace.getActiveFile();
		if (!file) {
			new Notice(i18nConfig["open-file"]);
			return;
		}
		const feedback = options?.feedback ?? new SyncFeedback(file, options?.isAutoSync ? "auto" : "manual",
			settings, plugin.diagnostics);
		feedback.target(db);
		try {
			if (!db.notionAPI || !db.databaseID) throw new SyncNoticeError(i18nConfig["set-api-id"]);
			const request = await prepare(dataset, app, settings, db, file, options);
			if (!request.markdown) {
				if (!options?.isAutoSync) throw new SyncNoticeError(i18nConfig.SyncEmpty);
				return;
			}
			const result = await new Upload2Notion(plugin, db, feedback).sync(request);
			if (result.response.status !== 200) {
				throw new NotionRequestError(result.response.status, result.data, {}, "Sync");
			}
			feedback.success();
			return result;
		} catch (error) {
			if (options?.isAutoSync) throw error;
			if (error instanceof CreationRetryCancelled) {
				feedback.log.debug("cancelled");
				return;
			}
			feedback.fail(error, db);
		} finally {
			// The automatic caller waits for all targets and verifies the local ID first.
			if (!options?.feedback) feedback.finish();
		}
	};
}

export const uploadCommandNext = command("next");
export const uploadCommandGeneral = command("general");
export const uploadCommandCustom = command("custom");
