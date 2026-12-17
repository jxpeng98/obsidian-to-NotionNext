import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {requestUrl} from "../mocks/obsidian";
import {markdownFrontmatter} from "../../src/utils/frontmatter";
import {
	createHarness, DATA_SOURCE_ID, EDIT_TIME, type Harness, markdown, mockNotion,
	page, PAGE_ID, response, serveMarkdown, unexpected,
} from "./harness";

let harness: Harness;
beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	harness = await createHarness();
	harness.plugin.settings.autoSync = false;
	harness.plugin.setupAutoSync();
});
afterEach(() => harness?.plugin.onunload());

const state = () => harness.plugin.getPageSyncState("notes", PAGE_ID);
const existingNote = (body: string) => `---\nNotionID-notes: ${PAGE_ID}\n---\n${body}`;
const deepList = (leaf = "Four") => `> [!note]- Block engine\n\n- One\n  - Two\n    - Three\n      - ${leaf}`;

describe("local upload flow (real plugin + Martian, mocked host and HTTP)", () => {
	it.each(["general", "next", "custom"] as const)("preserves the first H1 on the first %s upload and an unchanged resync", async (dataset) => {
		const {remote, requests} = serveMarkdown();
		const content = "# Keep this body heading\n\n- One\n\t- Two\n\t\t- Three\n\t\t\t- Four";
		const file = harness.addFile("Notes/A.md", content);
		harness.database.customProperties = [{customName: "Name", customType: "title", index: 0}];
		await harness.sync(file, {dataset, customValues: {Name: "A"}});
		expect(remote.content).toBe(content);
		expect(requests.find((request) => request.method === "POST")!.body).not.toHaveProperty("markdown");
		requests.length = 0;
		await harness.sync(file, {dataset, customValues: {Name: "A"}});
		expect(remote.content).toBe(content);
		expect(requests.filter((request) => request.method === "POST" || (request.method === "PATCH" && request.path.endsWith("/markdown")))).toEqual([]);
	});

	it.each(["general", "next", "custom"] as const)("creates a %s page and persists its Markdown baseline and frontmatter", async (dataset) => {
		const {requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", "- One\n  - Two\n    - Three\n      - Four");
		harness.database.customProperties = [{customName: "Name", customType: "title", index: 0}];
		await harness.sync(file, {dataset, customValues: {Name: "A"}});

		const create = requests.find((request) => request.method === "POST")!;
		expect(create.body.parent).toEqual({type: "data_source_id", data_source_id: DATA_SOURCE_ID});
		expect(create.body).not.toHaveProperty("markdown");
		expect(requests.find((request) => request.method === "PATCH" && request.path.endsWith("/markdown"))?.body.insert_content.content).toContain("\t\t\t- Four");
		expect(create.body).not.toHaveProperty("children");
		expect(requests.every((request) => request.headers["Notion-Version"] === "2026-12-01")).toBe(true);
		expect(requests.find(request => request.method === "GET" && request.path.endsWith("/markdown"))?.query.get("markdown_version")).toBe("v2");
		expect(requests.find(request => request.method === "PATCH" && request.path.endsWith("/markdown"))?.body.markdown_version).toBe("v2");
		expect(markdownFrontmatter(harness.content(file))).toMatchObject({
			"NotionID-notes": PAGE_ID, "link-notes": page().url, "autosync-database": ["notes"],
		});
		expect(state()).toMatchObject({engine: "markdown", filePath: file.path});
		const saved = structuredClone(state());
		await harness.plugin.loadSettings();
		expect(state()).toEqual(saved);
	});

	it("does not write content when the local and remote bodies are unchanged", async () => {
		const {requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", "Original");
		await harness.sync(file);
		requests.length = 0;
		await harness.sync(file);
		expect(requests.filter((request) => request.method !== "GET" && request.path !== `/v1/pages/${PAGE_ID}`)).toEqual([]);
		expect(requests.some((request) => request.path.endsWith("/markdown") && request.method === "GET")).toBe(true);
	});

	it("sends the first file from a custom Files & media property", async () => {
		const {requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", "Body");
		harness.database.customProperties = [
			{customName: "Name", customType: "title", index: 0},
			{customName: "Files", customType: "files", index: 1},
		];
		const firstUrl = "https://example.com/first.pdf";
		await harness.sync(file, {dataset: "custom", customValues: {Name: "A", Files: [firstUrl, "https://example.com/second.pdf"]}});
		expect(requests.find(request => request.method === "POST")?.body.properties.Files).toEqual({
			files: [{name: firstUrl, type: "external", external: {url: firstUrl}}],
		});
	});

	it("preserves remote Markdown and the old baseline on a conflict", async () => {
		const {remote, requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", "Original");
		await harness.sync(file);
		const previous = structuredClone(state());
		remote.content = "Edited in Notion";
		harness.modify(file, existingNote("Edited locally"));
		requests.length = 0;
		harness.app.fileManager.processFrontMatter.mockClear();
		await expect(harness.sync(file)).rejects.toThrow("changed after the last sync");
		expect(remote.content).toBe("Edited in Notion");
		expect(state()).toEqual(previous);
		expect(requests.filter((request) => request.path.endsWith("/markdown") && request.method === "PATCH")).toEqual([]);
		expect(harness.app.fileManager.processFrontMatter).not.toHaveBeenCalled();
	});

	it.each(["lost response", "interrupted checkpoint"])("recovers an already applied v2 edit after %s without another PATCH", async fault => {
		const {remote, requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", "Original");
		await harness.sync(file);
		const previous = structuredClone(state());
		harness.modify(file, existingNote("Updated"));
		if (fault === "lost response") {
			const send = requestUrl.getMockImplementation()!;
			requestUrl.mockImplementation(async options => {
				const result = await send(options);
				if (options.method === "PATCH") throw new Error("Disconnected");
				return result;
			});
		} else {
			harness.app.vault.adapter.write.mockRejectedValueOnce(new Error("Interrupted"));
		}
		await expect(harness.sync(file)).rejects.toThrow(/Disconnected|Interrupted/);
		expect(remote.content).toBe("Updated");
		expect(state()).toEqual(previous);
		await harness.plugin.loadSettings();
		expect(state()).toEqual(previous);
		requests.length = 0;
		await harness.sync(file);
		expect(requests.map(r => r.method)).toEqual(["GET", "GET"]);
		expect(state()?.markdown?.localHash).not.toBe(previous?.markdown?.localHash);
		expect(state()?.markdown?.remoteHash).toBe(state()?.markdown?.localHash);
		const recovered = structuredClone(state());
		await harness.plugin.loadSettings();
		expect(state()).toEqual(recovered);
	});

	it.each(["other page", "different whitespace", "new metadata", "partial read"])(
		"refuses to accept an ambiguous v2 checkpoint with %s", async fault => {
			serveMarkdown();
			const file = harness.addFile("Notes/A.md", "Original");
			await harness.sync(file);
			const before = structuredClone(state());
			harness.modify(file, existingNote("Updated"));
			const requests = mockNotion(r => {
				if (r.path === `/v1/pages/${PAGE_ID}` && r.method === "GET") return response(page({properties:{title:{title:[{text:{content:"A"}}]}}}));
				if (r.path.endsWith("/markdown") && r.method === "GET") {
					return response(markdown(fault === "different whitespace" ? "Updated  " : "Updated",
						fault === "other page" ? {id: "another-page"} : {truncated: fault === "partial read"}));
				}
				return unexpected(r);
			});
			await expect(harness.sync(file, fault === "new metadata" ? {title: "Changed title"} : {}))
				.rejects.toThrow(/changed after the last sync|incomplete or unsupported|different page/);
			expect(requests.every(r => r.method === "GET")).toBe(true);
			expect(state()).toEqual(before);
		},
	);

	it.each([400, 401, 403, 409, 500])("keeps the last successful baseline when a Markdown write returns %i", async (status) => {
		serveMarkdown();
		const file = harness.addFile("Notes/A.md", "Original");
		await harness.sync(file);
		const previous = structuredClone(state());
		harness.modify(file, existingNote("Changed"));
		const requests = mockNotion((request) => {
			if (request.path === `/v1/pages/${PAGE_ID}`) return response(page());
			if (request.path.endsWith("/markdown")) return request.method === "GET"
				? response(markdown("Original")) : response({code: "test_error", message: "rejected"}, status);
			return unexpected(request);
		});
		harness.app.fileManager.processFrontMatter.mockClear();
		await expect(harness.sync(file)).rejects.toThrow("rejected");
		expect(state()).toEqual(previous);
		expect(harness.app.fileManager.processFrontMatter).not.toHaveBeenCalled();
		expect(requests.some((request) => request.body?.in_trash)).toBe(false);
	});

	it.each([{truncated: true}, {unknown_block_ids: ["unknown-block"]}])("rejects an incomplete initial Markdown response: %j", async (incomplete) => {
		const requests = mockNotion((request) => {
			if (request.path.endsWith("/markdown")) return request.method === "GET"
				? response(markdown("")) : response(markdown("Partial", incomplete));
			if (request.path === "/v1/pages" || request.body?.in_trash) return response(page());
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", "Original");
		await expect(harness.sync(file)).rejects.toThrow("incomplete or unsupported");
		expect(state()).toBeUndefined();
		expect(harness.content(file)).toBe("Original");
		expect(requests.some(request => request.body?.in_trash)).toBe(false);
		expect(Object.values(harness.plugin.settings.syncState.pendingLinks!)).toEqual([PAGE_ID]);
	});

	it("does not save a baseline or frontmatter when the first Markdown write fails", async () => {
		const requests = mockNotion((request) => {
			if (request.path.endsWith("/markdown")) return request.method === "GET"
				? response(markdown("")) : response({code: "internal_server_error", message: "initial write failed"}, 500);
			if (request.path === "/v1/pages" || request.body?.in_trash) return response(page());
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", "# Keep this heading");
		await expect(harness.sync(file)).rejects.toThrow("initial write failed");
		expect(state()).toBeUndefined();
		expect(harness.content(file)).toBe("# Keep this heading");
		expect(requests.some(request => request.body?.in_trash)).toBe(false);
		expect(Object.values(harness.plugin.settings.syncState.pendingLinks!)).toEqual([PAGE_ID]);
	});

	it("requires an explicit choice when a database contains multiple data sources", async () => {
		delete harness.database.dataSourceID;
		serveMarkdown();
		requestUrl.mockResolvedValueOnce(response({data_sources: [{id: DATA_SOURCE_ID}, {id: "another-source"}]}));
		const file = harness.addFile("Notes/A.md", "Original");
		await expect(harness.sync(file)).rejects.toThrow(/multiple/i);
		expect(requestUrl).toHaveBeenCalledTimes(1);
		expect(state()).toBeUndefined();
	});

	it("maps four levels on first upload and PATCHes only the edited leaf", async () => {
		let nextId = 0;
		const requests = mockNotion((request) => {
			if (request.path.endsWith("/markdown")) return response(markdown("Four levels"));
			if (request.path.includes("/pages")) return response(page());
			if (request.path.endsWith("/children") && request.method === "GET") return response({results: [], has_more: false});			if (request.path.endsWith("/children")) return response({results: request.body.children.map((block: any) => ({...block, id: `block-${++nextId}`}))});
			if (request.path.startsWith("/v1/blocks/")) return response({id: request.path.split("/").pop()});
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", deepList());
		await harness.sync(file);
		const previous = structuredClone(state()!);
		expect(previous.engine).toBe("blocks");
		expect(previous.lastEditedTime).toBe(EDIT_TIME);
		const leaf = Object.values(previous.nodes).find((node) => node.path.length === 4)!;
		expect(leaf).toBeDefined();
		requests.length = 0;
		harness.modify(file, existingNote(deepList("Changed four")));
		await harness.sync(file);
		const writes = requests.filter((request) => request.method !== "GET" && request.path.startsWith("/v1/blocks/"));
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({method: "PATCH", path: `/v1/blocks/${leaf.blockId}`});
		expect(Object.values(state()!.nodes).map((node) => node.blockId)).toEqual(Object.values(previous.nodes).map((node) => node.blockId));
	});

	it("stops before writing when a block page was edited remotely", async () => {
		let nextId = 0;
		mockNotion((request) => request.path.endsWith("/markdown") ? response(markdown("", {truncated: true})) : request.path.endsWith("/children")
			? request.method === "GET" ? response({results: [], has_more: false}) : response({results: request.body.children.map(() => ({id: `block-${++nextId}`}))}) : response(page()));
		const file = harness.addFile("Notes/A.md", deepList());
		await harness.sync(file);
		const previous = structuredClone(state());
		const requests = mockNotion(() => response(page({last_edited_time: "2026-09-22T11:00:00.000Z"})));
		harness.modify(file, existingNote(deepList("Changed four")));
		await expect(harness.sync(file)).rejects.toThrow("changed after the last block sync");
		expect(requests.every((request) => request.method === "GET")).toBe(true);
		expect(state()).toEqual(previous);
	});

	it("retains the new page and its ID after a failed block batch", async () => {
		const requests = mockNotion((request) => {
			if (request.path.endsWith("/children") && request.method === "GET") return response({results: [], has_more: false});			if (request.path.endsWith("/children")) return response({code: "internal_server_error", message: "batch failed"}, 500);
			if (request.path === "/v1/pages" || request.body?.in_trash) return response(page());
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", deepList());
		await expect(harness.sync(file)).rejects.toThrow("batch failed");
		expect(state()).toBeUndefined();
		expect(harness.content(file)).toBe(deepList());
		expect(requests.some(request => request.body?.in_trash)).toBe(false);
		expect(Object.values(harness.plugin.settings.syncState.pendingLinks!)).toEqual([PAGE_ID]);
	});

	it("splits 101 root blocks into batches of 100 and 1 using position", async () => {
		let nextId = 0;
		const requests = mockNotion((request) => {
			if (request.path === "/v1/pages" || request.path === `/v1/pages/${PAGE_ID}`) return response(page());
			if (request.path.endsWith("/children") && request.method === "GET") return response({results: [], has_more: false});			if (request.path.endsWith("/children")) return response({results: request.body.children.map(() => ({id: `block-${++nextId}`}))});
			if (request.path.endsWith("/markdown") && request.method === "GET") return response(markdown("Block content"));
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", ["> [!note]- Block engine", ...Array.from({length: 100}, (_, i) => `Paragraph ${i}`)].join("\n\n"));
		await harness.sync(file);
		const appends = requests.filter((request) => request.method === "PATCH" && request.path === `/v1/blocks/${PAGE_ID}/children`);
		expect(appends.map((request) => request.body.children.length)).toEqual([100, 1]);
		expect(appends[1].body.position).toEqual({type: "after_block", after_block: {id: "block-100"}});
		expect(appends.every((request) => !("after" in request.body))).toBe(true);
		expect(Object.keys(state()!.nodes)).toHaveLength(101);
	});

	it("honours Retry-After and retries the same request after a 429", async () => {
		vi.useFakeTimers();
		serveMarkdown();
		requestUrl.mockResolvedValueOnce(response({code: "rate_limited"}, 429, {"retry-after": "2"}));
		const file = harness.addFile("Notes/A.md", "Original");
		const pending = harness.sync(file);
		await vi.advanceTimersByTimeAsync(1999);
		expect(requestUrl).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(requestUrl.mock.calls[1]).toEqual(requestUrl.mock.calls[0]);
		expect(state()?.engine).toBe("markdown");
	});

	it("stops after the retry budget without creating a page or saving a false baseline", async () => {
		vi.useFakeTimers();
		harness.database.dataSourceID = undefined;
		requestUrl.mockResolvedValue(response({code: "rate_limited", message: "still rate limited"}, 429, {"retry-after": "1"}));
		const file = harness.addFile("Notes/A.md", "Original");
		const rejected = expect(harness.sync(file)).rejects.toThrow("still rate limited");
		await vi.advanceTimersByTimeAsync(5000);
		await rejected;
		expect(requestUrl).toHaveBeenCalledTimes(6);
		expect(requestUrl.mock.calls.every(([request]) => typeof request !== "string" && request.method === "GET")).toBe(true);
		expect(state()).toBeUndefined();
		expect(harness.content(file)).toBe("Original");
	});

	it("retains a failed block mapping and blocks replay of an unconfirmed write", async () => {
		let nextId = 0;
		mockNotion((request) => request.path.endsWith("/markdown") ? response(markdown("", {truncated: true})) : request.path.endsWith("/children")
			? request.method === "GET" ? response({results: [], has_more: false}) : response({results: request.body.children.map(() => ({id: `block-${++nextId}`}))}) : response(page()));
		const file = harness.addFile("Notes/A.md", deepList());
		await harness.sync(file);
		const requests = mockNotion((request) => {
			if (request.path.startsWith("/v1/blocks/")) return response({code: "internal_server_error", message: "block update failed"}, 500);
			if (request.path === `/v1/pages/${PAGE_ID}`) return response(page());
			return unexpected(request);
		});
		harness.modify(file, existingNote(deepList("Changed four")));
		await expect(harness.sync(file)).rejects.toThrow("block update failed");
		expect(state()?.pending?.uncertain).toBe(true);
		expect(Object.keys(state()!.nodes)).toHaveLength(5);
		expect(requests.some((request) => request.method === "DELETE" || request.body?.in_trash || request.method === "POST")).toBe(false);
		requests.length = 0;
		await expect(harness.sync(file)).rejects.toThrow("Rebuild Notion page content");
		expect(requests.every((request) => request.method === "GET")).toBe(true);
	});
});
