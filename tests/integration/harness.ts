import {vi} from "vitest";
import {TFile, type App, type PluginManifest, type RequestUrlParam} from "obsidian";
import {stringify} from "yaml";
import SyncPlugin from "../../src/main";
import {DEFAULT_SETTINGS, type DatabaseDetails} from "../../src/ui/settingTabs";
import {Upload2Notion, type SyncRequest} from "../../src/upload/Upload2Notion";
import {markdownBody, markdownFrontmatter} from "../../src/utils/frontmatter";
import {requestUrl} from "../mocks/obsidian";

export const PAGE_ID = "11111111-1111-1111-1111-111111111111";
export const DATABASE_ID = "22222222-2222-2222-2222-222222222222";
export const DATA_SOURCE_ID = "33333333-3333-3333-3333-333333333333";
export const EDIT_TIME = "2026-09-22T10:00:00.000Z";

export function response(json: any, status = 200, headers: Record<string, string> = {}) {
	return {status, headers, json: structuredClone(json), text: JSON.stringify(json), arrayBuffer: new ArrayBuffer(0)};
}

export function page(overrides: Record<string, unknown> = {}) {
	return {
		object: "page", id: PAGE_ID, url: `https://www.notion.so/${PAGE_ID}`,
		parent: {type: "data_source_id", data_source_id: DATA_SOURCE_ID, database_id: DATABASE_ID},
		in_trash: false, last_edited_time: EDIT_TIME, ...overrides,
	};
}

export function markdown(content: string, overrides: Record<string, unknown> = {}) {
	return {object: "page_markdown", id: PAGE_ID, markdown: content, truncated: false, unknown_block_ids: [], ...overrides};
}

export interface RecordedRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	body: any;
	headers: Record<string, string>;
}

// Explicit responses: unexpected endpoints fail instead of silently succeeding.
export function mockNotion(handler: (request: RecordedRequest) => ReturnType<typeof response> | Promise<ReturnType<typeof response>>) {
	const requests: RecordedRequest[] = [];
	requestUrl.mockImplementation(async (options: RequestUrlParam) => {
		const url = new URL(options.url);
		const request = {
			method: options.method ?? "GET",
			path: url.pathname,
			query: url.searchParams,
			body: typeof options.body === "string" ? JSON.parse(options.body) : undefined,
			headers: options.headers ?? {},
		};
		requests.push(request);
		if (request.method === "GET" && request.path === `/v1/databases/${DATABASE_ID}`) {
			return response({object: "database", id: DATABASE_ID, data_sources: [{id: DATA_SOURCE_ID}], cover: null});
		}
		return handler(request);
	});
	return requests;
}

export function unexpected(request: RecordedRequest): never {
	throw new Error(`Unexpected Notion request: ${request.method} ${request.path}`);
}

export function serveMarkdown(initial = "") {
	const remote = {content: initial};
	const requests = mockNotion((request) => {
		if (request.path === "/v1/pages" && request.method === "POST") {
			// Observed on the live API: creation consumes the leading H1, even with an explicit title.
			remote.content = (request.body.markdown ?? "").replace(/^# [^\n]*(?:\n+|$)/, "");
			return response(page());
		}
		if (request.path === `/v1/pages/${PAGE_ID}`) return response(page());
		if (request.path === `/v1/pages/${PAGE_ID}/markdown`) {
			if (request.method === "PATCH") {
				const updates = request.body.update_content?.content_updates;
				for(const update of updates ?? []) {
					if (!remote.content.includes(update.old_str) || remote.content.indexOf(update.old_str) !== remote.content.lastIndexOf(update.old_str)) {
						return response({code: "validation_error", message: "old_str does not match"}, 400);
					}
					remote.content = remote.content.replace(update.old_str, () => update.new_str);
				}
				const insert = request.body.insert_content;
				if(!updates) remote.content = insert.position.type === "before_content"
						? remote.content.replace(insert.position.anchor, () => insert.content + "\n\n" + insert.position.anchor)
					: request.body.insert_content.position.type === "end"
						? remote.content + "\n\n" + request.body.insert_content.content
						: request.body.insert_content.content;
			}
			return response(markdown(remote.content));
		}
		return unexpected(request);
	});
	return {remote, requests};
}

export async function createHarness() {
	const documents = new Map<string, string>();
	const files = new Map<string, TFile>();
	const pluginFiles = new Map<string, string>();
	const listeners = new Set<(file: TFile) => void>();
	let activeFile: TFile | null = null;
	const read = vi.fn(async (file: TFile) => {
		if (!documents.has(file.path)) throw new Error(`File not found: ${file.path}`);
		return documents.get(file.path)!;
	});
	const app = {
		vault: {
			read,
			readBinary: async (file:TFile)=> new TextEncoder().encode(await read(file)).buffer,
			configDir: ".obsidian",
			adapter: {
				exists: vi.fn(async (path: string) => pluginFiles.has(path)),
				read: vi.fn(async (path: string) => {
					if (!pluginFiles.has(path)) throw new Error(`File does not exist: ${path}`);
					return pluginFiles.get(path)!;
				}),
				write: vi.fn(async (path: string, content: string) => { pluginFiles.set(path, content); }),
				rename: vi.fn(async (from: string, to: string) => {
					if (!pluginFiles.has(from)) throw new Error(`File does not exist: ${from}`);
					pluginFiles.set(to, pluginFiles.get(from)!);
					pluginFiles.delete(from);
				}),
				remove: vi.fn(async (path: string) => { pluginFiles.delete(path); }),
			},
			on: vi.fn((event: string, callback: (file: TFile) => void) => {
				if (event !== "modify") throw new Error(`Unsupported test event: ${event}`);
				listeners.add(callback);
				return callback;
			}),
			offref: vi.fn((callback: (file: TFile) => void) => listeners.delete(callback)),
			getAbstractFileByPath: (path: string) => files.get(path) ?? null,
		},
		metadataCache: {
			getFileCache: vi.fn((file: TFile) => ({frontmatter: markdownFrontmatter(documents.get(file.path) ?? "")})),
			getFirstLinkpathDest: (path: string) => files.get(path) ?? files.get(`Notes/${path}`) ?? null,
		},
		workspace: {getActiveFile: () => activeFile},
		fileManager: {
			processFrontMatter: vi.fn(async (file: TFile, update: (frontmatter: Record<string, any>) => void) => {
				const content = await read(file);
				const frontmatter = markdownFrontmatter(content);
				update(frontmatter);
				documents.set(file.path, `---\n${stringify(frontmatter)}---\n${markdownBody(content)}`);
				listeners.forEach((callback) => callback(file));
			}),
		},
	};
	const database: DatabaseDetails = {
		format: "general", fullName: "Test notes", abName: "notes", notionAPI: "test-token-not-a-secret",
		databaseID: DATABASE_ID, dataSourceID: DATA_SOURCE_ID,
		tagButton: false, customTitleButton: false, customTitleName: "", customProperties: [], saved: true,
	};
	const plugin = new SyncPlugin(app as unknown as App, {id: "share-to-notionnext"} as PluginManifest);
	await plugin.saveData({...structuredClone(DEFAULT_SETTINGS), autoSync: true,
		autoSyncDelay: 2, autoCopyNotionLink: false, databaseDetails: {notes: database}});
	await plugin.onload();
	const autoSync = vi.spyOn(plugin, "autoSyncFile");

	function addFile(path: string, content: string) {
		const name = path.split("/").pop()!;
		const file = Object.assign(new TFile(), {path, name, basename: name.replace(/\.[^.]+$/, ""),
			extension: name.split(".").pop(), vault: app.vault, stat: {size: content.length}});
		files.set(path, file);
		documents.set(path, content);
		activeFile ??= file;
		return file;
	}

	return {
		plugin, app, pluginFiles, database: plugin.settings.databaseDetails.notes, autoSync, addFile,
		content: (file: TFile) => documents.get(file.path)!,
		setActive: (file: TFile) => { activeFile = file; },
		modify(file: TFile, content = documents.get(file.path)!) {
			documents.set(file.path, content);
			listeners.forEach((callback) => callback(file));
		},
		async tick(ms = 2000) {
			const start = autoSync.mock.results.length;
			await vi.advanceTimersByTimeAsync(ms);
			await Promise.all(autoSync.mock.results.slice(start).map((result) => result.value));
		},
		async sync(file: TFile, overrides: Partial<SyncRequest> = {}) {
			return new Upload2Notion(plugin, plugin.settings.databaseDetails.notes).sync({
				dataset: "general", title: file.basename, cover: "", tags: [], markdown: documents.get(file.path)!,
				nowFile: file, app: app as unknown as App, isAutoSync: true, ...overrides,
			} as SyncRequest);
		},
	};
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
