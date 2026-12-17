import type {SyncFeedback} from "../sync/SyncFeedback";
import {SyncNoticeError} from "src/lang/syncNotice";
import { notionRequest } from "./NotionQueue";
import { appendBlocksDeep } from "@jxpeng98/martian";
import MyPlugin from "src/main";
import { DatabaseDetails } from "../../ui/settingTabs";
import { i18nConfig } from "../../lang/I18n";
import { NotionRequestError, NotionBlockClient } from "../sync/NotionBlockClient";

import { NOTION_API_VERSION } from "./notionApi";
import { selectDataSourceId } from "./notionPage";
import type {AttachmentWrites} from "./AttachmentWrites";

const NOTION_RATE_LIMIT_STATUSES = [429, 529];

export interface NotionPageResponse {
	response: any;
	data: any;
}

export interface ResolvedCover {
	url?: string;
	source: "note" | "database" | "banner" | "none";
}

export abstract class UploadBase {
	protected plugin: MyPlugin;
	protected dbDetails: DatabaseDetails;

	protected get log() {
		return this.feedback?.log ?? this.plugin.diagnostics;
	}

	protected constructor(plugin: MyPlugin, dbDetails: DatabaseDetails, protected readonly feedback?: SyncFeedback) {
		this.plugin = plugin;
		this.dbDetails = dbDetails;
	}

	protected async fetchPage(pageId: string): Promise<NotionPageResponse> {
		const response = await this.requestNotion(
			{
				url: `https://api.notion.com/v1/pages/${pageId}`,
				method: "GET",
				headers: this.notionHeaders({ includeContentType: false }),
			},
			`Fetching Notion page ${pageId}`,
		);
		const data = await response.json;
		// A 404 is handled alongside inaccessible or trashed pages by the link check.
		if (response.status !== 200 && response.status !== 404) {
			throw new NotionRequestError(response.status, data, response.headers ?? {}, "Fetching Notion page");
		}
		return { response, data };
	}

	protected async updatePage(pageId: string, body: any): Promise<NotionPageResponse> {
		const response = await this.requestNotion(
			{
				url: `https://api.notion.com/v1/pages/${pageId}`,
				method: "PATCH",
				headers: this.notionHeaders(),
				body: JSON.stringify(body),
			},
			`Updating Notion page ${pageId}`,
		);
		const data = await response.json;
		return { response, data };
	}

	protected async ensureDataSourceId(fresh = false): Promise<string> {
		const database = await this.fetchDatabase(fresh);
		const dataSourceId = selectDataSourceId(
			database?.data_sources ?? [],
			this.dbDetails.dataSourceID,
		);
		if (this.dbDetails.dataSourceID === dataSourceId) {
			return dataSourceId;
		}
		this.dbDetails.dataSourceID = dataSourceId;
		await this.plugin.updateDatabaseDetails(this.dbDetails);
		return dataSourceId;
	}

	protected createNotionBlockClient(attachments?: AttachmentWrites): NotionBlockClient {
		return new NotionBlockClient(
			(options, context) => this.requestNotion(options, context),
			() => this.notionHeaders(),
			attachments,
		);
	}

	protected applyCover(body: any, cover?: string) {
		if (cover) {
			body.cover = {
				type: "external",
				external: {
					url: cover,
				},
			};
		} else if (!body.cover && this.plugin.settings.bannerUrl) {
			body.cover = {
				type: "external",
				external: {
					url: this.plugin.settings.bannerUrl,
				},
			};
		}

	}

	protected localCover(cover?: string): ResolvedCover {
		if (cover) return {url: cover, source: "note"};
		const banner = this.plugin.settings.bannerUrl;
		return banner ? {url: banner, source: "banner"} : {source: "none"};
	}

	protected async resolveCoverForUpdate(cover?: string): Promise<ResolvedCover> {
		if (cover) {
			return this.localCover(cover);
		}
		const databaseCover = await this.fetchDatabaseCover();
		return databaseCover ? {url: databaseCover, source: "database"} : this.localCover();
	}

	protected async createPage(body: any): Promise<NotionPageResponse> {
		const createBody = {...body};
		delete createBody.children;

		const response = await this.requestNotion(
			{
				url: `https://api.notion.com/v1/pages`,
				method: "POST",
				headers: this.notionHeaders(),
				body: JSON.stringify(createBody),
			},
			"Creating Notion page",
		);

		const data = await response.json;

		// A timeout or server error can arrive after the page was committed.
		// Pass the committed ID to the caller for verification before writing content.
		if (response.status === 503 && typeof data?.additional_data?.committed_resource_id === "string"
			&& /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(data.additional_data.committed_resource_id)) {
			return {response, data};
		}
		if (response.status === 408 || (response.status >= 500 && !NOTION_RATE_LIMIT_STATUSES.includes(response.status))) {
			throw new Error(`HTTP ${response.status}`);
		}
		if (response.status === 200 && !data?.id) {
			throw new Error("Notion page creation response missing id");
		}

		return {response, data};
	}

	protected async appendDeepBlockChildren(
		pageId: string,
		children: any[],
		attachments?: AttachmentWrites,
	): Promise<void> {
		if (children.length === 0) {
			return;
		}

		const client = this.createNotionBlockClient(attachments);
		const result = await appendBlocksDeep({
			blocks: {children: {
				append: ({block_id, children, position}: any) => client.appendChildren(block_id, children, position),
			}},
		}, pageId, children);
		this.log.debug("blocks.append", {requests: result.requestCount, blocks: result.appendedBlocks.length});
	}

	private async fetchDatabaseCover(): Promise<string | null> {
		const database = await this.fetchDatabase();
		if (database?.cover?.external) {
			return database.cover.external.url;
		}

		return null;
	}

	private fetchDatabase(fresh = false): Promise<any> {
		return this.plugin.loadCachedDatabase(this.dbDetails, fresh, () => {
			const {databaseID} = this.dbDetails;
			return this.requestNotion(
				{
					url: `https://api.notion.com/v1/databases/${databaseID}`,
					method: "GET",
					headers: this.notionHeaders({ includeContentType: false }),
				},
				`Fetching database ${databaseID}`,
			).then(async (response) => {
				const data = await response.json;
				if (response.status < 200 || response.status >= 300) {
					throw new NotionRequestError(response.status, data, response.headers ?? {}, "Fetching database");
				}
				return data;
			});
		});
	}

	private handleRequestError(error: unknown, context: string): never {
		const message = error instanceof Error && error.message
			? error.message
			: String(error);

		throw new SyncNoticeError(i18nConfig.SyncNetwork,
			`${context} failed: ${message}. Please check your network connection or proxy settings.`,
		);
	}

	protected notionHeaders(options?: { includeContentType?: boolean }): Record<string, string> {
		const {notionAPI} = this.dbDetails;
		const includeContentType = options?.includeContentType ?? true;

		return {
			...(includeContentType ? {"Content-Type": "application/json"} : {}),
			Authorization: "Bearer " + notionAPI,
			"Notion-Version": NOTION_API_VERSION,
		};
	}

	protected background = false;

	protected async requestNotion(options: {
		url: string;
		method: string;
		headers: Record<string, string>;
		body?: string;
	}, context: string) {
		const start = Date.now();
		// Resource category only. Request URLs can contain page IDs or signed links.
		const resource = options.url.split("?")[0].endsWith("/markdown") ? "markdown"
			: options.url.includes("/blocks/") ? "blocks" : options.url.includes("/databases/") ? "database" : "page";
		try {
			const response = await notionRequest(this.plugin, options, this.background);
			this.log.debug("request." + resource, {method: options.method, status: response.status, ms: Date.now() - start});
			return response;
		} catch (error) {
			this.log.debug("request." + resource, {method: options.method, networkError: true, ms: Date.now() - start});
			return this.handleRequestError(error, context);
		}
	}
}
