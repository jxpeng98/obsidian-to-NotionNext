import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createHarness, type Harness, markdown, mockNotion, page, PAGE_ID, response, serveMarkdown, unexpected} from "./harness";
import {markdownBody, markdownFrontmatter} from "../../src/utils/frontmatter";
import * as martian from "@jxpeng98/martian";
import * as creationRetry from "../../src/ui/CreationRetryModal";
import {uploadCommandGeneral} from "../../src/upload/uploadCommand";

vi.mock("@jxpeng98/martian", async importOriginal => {
	const mod = await importOriginal<typeof martian>();
	return {
		...mod,
		markdownToSyncDocument: vi.fn(mod.markdownToSyncDocument),
		markdownToBlocksWithSync: vi.fn(mod.markdownToBlocksWithSync),
		syncDocumentToBlocks: vi.fn(mod.syncDocumentToBlocks),
	};
});

let h: Harness;
beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	h = await createHarness();
	h.plugin.settings.autoSync = false;
	h.plugin.setupAutoSync();
});
afterEach(() => {h.plugin.onunload(); vi.restoreAllMocks();});

const linked = (body: string) => `---\nNotionID-notes: ${PAGE_ID}\n---\n${body}`;
const state = () => h.plugin.getPageSyncState("notes", PAGE_ID);

describe("in-place page updates", () => {
	it.each(["general", "next", "custom"] as const)("preserves page and link with the old toggle off for %s", async dataset => {
		Object.assign(h.plugin.settings, {incrementalSync: false});
		const {remote, requests} = serveMarkdown();
		const build = martian.markdownToSyncDocument;
		const legacy = martian.markdownToBlocksWithSync;
		const render = martian.syncDocumentToBlocks;
		const options = {dataset, customValues: {Name: "Sample"}};
		h.database.customProperties = [{customName: "Name", customType: "title", index: 0}];
		const initial = "# Title\n\nOld\n\nLast";
		const f = h.addFile("Notes/Sample.md", initial);
		await h.sync(f, options);
		expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
		requests.length = 0;
		const edited = initial.replace("Old", "New");
		h.modify(f, linked(edited));
		await h.sync(f, options);
		expect(requests.map(r => r.method)).toEqual(["GET", "GET", "PATCH"]);
		expect(requests[2].body.update_content.content_updates).toEqual([{old_str: "Old", new_str: "New"}]);
		h.modify(f, linked(edited + "\n\nAdded"));
		await h.sync(f, options);
		expect(requests[5].body.insert_content).toEqual({position: {type: "end"}, content: "Added"});
		await h.sync(f, options);
		expect(requests.slice(6).map(r => r.method)).toEqual(["GET", "GET"]);
		expect(requests.every(r => r.path.startsWith(`/v1/pages/${PAGE_ID}`) && !r.body?.in_trash)).toBe(true);
		expect(state()?.pageId).toBe(PAGE_ID);
		expect(h.content(f)).toContain(PAGE_ID);
		expect(remote.content).toBe(edited + "\n\nAdded");
		for (const call of [build, legacy, render]) expect(call).not.toHaveBeenCalled();
	});

	// Keep the original file and the plugin's own frontmatter through every revision.
	it.each(["general", "next", "custom"] as const)("continues on one page after reload and conflict resolution for %s", async dataset => {
		const {remote, requests} = serveMarkdown();
		h.database.format = dataset;
		h.database.customProperties = [{customName: "Name", customType: "title", index: 0}];
		const first = "开头\n\n重复内容\n\n中间锚点\n\n重复内容\n\n结尾";
		const f = h.addFile("Notes/History.md", "---\nlocal: keep\n---\n" + first);
		const sync = () => h.sync(f, {dataset, customValues: {Name: "History"}});
		const edit = (before: string, after: string) => {
			const current = h.content(f);
			expect(markdownBody(current)).toBe(before);
			h.modify(f, current.slice(0, -before.length) + after);
		};
		const writes = () => requests.filter(r => r.method !== "GET");
		await sync();
		const link = markdownFrontmatter(h.content(f));
		expect(link).toMatchObject({local: "keep", "NotionID-notes": PAGE_ID});
		await h.plugin.saveSettings();
		await h.plugin.loadSettings();
		const initialWrites = writes().length;
		await sync();
		expect(writes()).toHaveLength(initialWrites);
		const second = first.replace("重复内容\n\n结尾", "第二处已改 🌲\n\n结尾");
		const third = second.replace("中间锚点", "临时段落\n\n中间锚点");
		const fourth = third.replace("开头", "新开头").replace("结尾", "新结尾");
		const last = fourth.replace("临时段落\n\n", "");
		let current = first;
		for (const next of [second, third, fourth, last]) {
			edit(current, next);
			await sync();
			expect(remote.content).toBe(next);
			expect(markdownFrontmatter(h.content(f))).toEqual(link);
			expect(state()?.pageId).toBe(PAGE_ID);
			current = next;
		}

		const baseline = structuredClone(state());
		const checkpoint = writes().length;
		const other = last.replace("中间锚点", "远端修改");
		const draft = last.replace("中间锚点", "本地草稿");
		remote.content = other;
		edit(last, draft);
		await expect(sync()).rejects.toThrow(/Notion page changed|Notion has newer edits/);
		expect(remote.content).toBe(other);
		expect(markdownBody(h.content(f))).toBe(draft);
		expect(state()).toEqual(baseline);
		await h.plugin.loadSettings();
		edit(draft, other);
		await sync();
		expect(writes()).toHaveLength(checkpoint);
		edit(other, other + "\n\n恢复后追加");
		await sync();
		expect(remote.content).toBe(other + "\n\n恢复后追加");
		expect(writes().filter(r => r.method === "POST")).toHaveLength(1);
		expect(writes().slice(1).every(r => r.method === "PATCH" &&
			r.path === "/v1/pages/" + PAGE_ID + "/markdown" &&
			["update_content", "insert_content"].includes(r.body.type))).toBe(true);
		expect(markdownFrontmatter(h.content(f))).toEqual(link);
	});

	it("inserts in the middle using a unique following paragraph", async () => {
		const {remote, requests} = serveMarkdown();
		const f = h.addFile("Notes/A.md", "First\n\nNext\n\nLast");
		await h.sync(f);
		requests.length = 0;
		h.modify(f, linked("First\n\nMiddle\n\nNext\n\nLast"));
		await h.sync(f);
		expect(requests[2].body.insert_content).toEqual({position: {type: "before_content", anchor: "Next"}, content: "Middle"});
		expect(remote.content).toBe("First\n\nMiddle\n\nNext\n\nLast");
	});

	it.each(["same", "blank", "different", "empty remote"])("protects remote files on a title edit (%s)", async issue => {
		const url = "https://example.org/a.pdf";
		h.database.customProperties = [{customName: "Name", customType: "title", index: 0},
			{customName: "Files", customType: "files", index: 1}];
		const requests = mockNotion(r => {
			if (r.path.endsWith("/markdown")) return response(markdown("Original"));
			if (r.path.endsWith(PAGE_ID)) return response(page({properties: {Name: {title: []}, Files: {files: issue === "empty remote" ? [] :
				[{external: {url}}, {file: {url: "signed"}}]}}}));
			return unexpected(r);
		});
		const file = h.addFile("Notes/A.md", linked("Original"));
		const result = h.sync(file, {dataset: "custom", customValues: {Name: "Updated", Files:
			issue === "blank" ? [] : issue === "different" ? "https://example.org/b.pdf" : url}});
		if (issue === "different") {
			await expect(result).rejects.toThrow(/Files/);
			expect(requests.every(r => r.method === "GET")).toBe(true);
		} else {
			await result;
			const properties = requests.find(r => r.method === "PATCH")?.body.properties;
			expect(properties.Name.title[0].text.content).toEqual("Updated");
			if (issue === "empty remote") expect(properties.Files.files[0].external.url).toEqual(url);
			else expect(properties).not.toHaveProperty("Files");
		}
	});

	it.each(["missing", "trash", "moved", "wrong id"])("stops with no writes for a %s linked page", async issue => {
		serveMarkdown();
		const f = h.addFile("Notes/A.md", "Before");
		await h.sync(f);
		const before = structuredClone(state());
		h.modify(f, linked("Edited"));
		const requests = mockNotion(() => issue === "missing" ? response({code: "object_not_found"}, 404)
			: response(page(issue === "trash" ? {in_trash: true} : issue === "moved" ? {parent: {type: "page_id"}} : {id: "other"})));
		await expect(h.sync(f)).rejects.toThrow();
		expect(requests.every(r => r.method === "GET")).toBe(true);
		expect(state()).toEqual(before);
		expect(h.content(f)).toEqual(linked("Edited"));
	});

	it("uses the note page ID when the metadata cache has not caught up", async () => {
		const {requests} = serveMarkdown("Before");
		const f = h.addFile("Notes/A.md", linked("Before"));
		h.app.metadataCache.getFileCache.mockReturnValue({frontmatter: {}});
		await h.sync(f);
		expect(requests.some(r => r.method === "POST" || r.body?.in_trash)).toBe(false);
		expect(state()?.pageId).toBe(PAGE_ID);
	});

	it.each(["indentation_mismatch", "concurrent edit"])("does not adopt an unverified baseline on %s", async issue => {
		serveMarkdown();
		const f = h.addFile("Notes/A.md", "Stable\n\nOld");
		await h.sync(f);
		const before = structuredClone(state());
		h.modify(f, linked("Stable\n\nNew"));
		const requests = mockNotion(r => {
			if (r.path.endsWith(PAGE_ID)) return response(page());
			if (!r.path.endsWith("/markdown")) return unexpected(r);
			if (r.method === "GET") return response(markdown("Stable\n\nOld"));
			return response(issue === "concurrent edit" ? markdown("Remote\n\nNew")
				: markdown("Stable\n\nOld", {warnings: [{code: issue, message: issue}]}));
		});
		await expect(h.sync(f)).rejects.toThrow(/indentation_mismatch|outside the edited range/);
		expect(requests.filter(r => r.method !== "GET")).toHaveLength(1);
		expect(state()).toEqual(before);
	});

	it("checks duplicate IDs before creating a page even on the Markdown path", async () => {
		const {requests} = serveMarkdown();
		await expect(h.sync(h.addFile("Notes/A.md", "First ^same\n\nSecond ^same"))).rejects.toThrow("Duplicate block ID");
		expect(requests.every(r => r.method === "GET")).toBe(true);
	});
});

it("prevents a duplicate after frontmatter fails and allows explicit recovery after restart", async () => {
	const {requests, remote} = serveMarkdown();
	const f = h.addFile("Notes/New.md", "New note");
	h.app.fileManager.processFrontMatter.mockRejectedValueOnce(new Error("Read only"));
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(h.content(f)).toBe("New note");
	await h.plugin.loadSettings();
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(requests.filter(r => r.method !== "GET")).toHaveLength(2);
	h.modify(f, linked("Recovered"));
	await h.sync(f);
	await h.plugin.loadSettings();
	expect(h.plugin.settings.syncState.pendingLinks).toBeUndefined();
	expect(remote.content).toBe("Recovered");
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
});

it("does not repeat an unacknowledged create after restart and accepts a verified link", async () => {
	const f = h.addFile("Notes/Unknown.md", "Body");
	const requests = mockNotion(r => {
		if (r.method === "POST") throw new Error("Lost POST response");
		return unexpected(r);
	});
	await expect(h.sync(f)).rejects.toThrow(/Lost POST response/);
	await h.plugin.loadSettings();
	await expect(h.sync(f)).rejects.toThrow(/creation/i);
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
	h.modify(f, linked("Body"));
	const recovered = serveMarkdown("Body");
	await h.sync(f);
	expect(recovered.requests.some(r => r.method === "POST")).toBe(false);
	await h.plugin.loadSettings();
	expect(state()?.pageId).toBe(PAGE_ID);
	expect(h.plugin.settings.syncState.pendingLinks).toBeUndefined();
});

it.each([408, 500, 502, 503, 504])("does not replay page creation after HTTP %i and a restart", async status => {
	const f = h.addFile("Notes/Timeout.md", "Body");
	const requests = mockNotion(r => r.method === "POST" ? response({status}, status) : unexpected(r));
	await expect(h.sync(f)).rejects.toThrow(String(status));
	await h.plugin.loadSettings();
	await expect(h.sync(f)).rejects.toThrow(/creation/i);
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
});

it.each([400, 429, 529])("allows a corrected request after Notion rejects page creation with HTTP %i", async status => {
	const f = h.addFile("Notes/Rejected.md", "Body");
	const data = status === 400 ? {code: "validation_error"} :
		{code: "rate_limited", additional_data: {rate_limit_reason: "public_api_request_blocked"}};
	mockNotion(r => r.method === "POST" ? response(data, status) : unexpected(r));
	expect((await h.sync(f)).response.status).toBe(status);
	await h.plugin.loadSettings();
	expect(h.plugin.settings.syncState.pendingLinks).toBeUndefined();
	const {requests} = serveMarkdown();
	await h.sync(f);
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
});

it("stops before sending a create when the recovery record cannot be saved", async () => {
	const f = h.addFile("Notes/ReadOnly.md", "Body");
	const {requests} = serveMarkdown();
	h.app.vault.adapter.write.mockRejectedValueOnce(new Error("Disk full"));
	await expect(h.sync(f)).rejects.toThrow("Disk full");
	expect(requests.every(r => r.method === "GET")).toBe(true);
	expect(h.plugin.settings.syncState.pendingLinks).toBeUndefined();
});

it("does not report a cancelled manual retry as a sync failure", async () => {
	const f = h.addFile("Notes/Cancelled.md", "Body");
	const key = JSON.stringify(["notes", f.path]);
	await h.plugin.recordPageCreation(key, null);
	const confirm = vi.spyOn(creationRetry, "confirmCreationRetry").mockResolvedValue(false);
	const failure = vi.spyOn(console, "error").mockImplementation(() => {});
	const {requests} = serveMarkdown();
	await uploadCommandGeneral(h.plugin, h.plugin.settings, h.database, h.plugin.app, {file: f});
	expect(confirm).toHaveBeenCalledOnce();
	expect(failure).not.toHaveBeenCalled();
	expect(requests.every(r => r.method === "GET")).toBe(true);
	expect(h.plugin.settings.syncState.pendingLinks?.[key]).toBeNull();
});

it("requires a confirmed manual retry for the same note after an interrupted create", async () => {
	const f = h.addFile("Notes/Retry.md", "Body");
	const key = JSON.stringify(["notes", f.path]);
	await h.plugin.recordPageCreation(key, null);
	await h.plugin.loadSettings();
	const {requests} = serveMarkdown();
	const confirm = vi.spyOn(creationRetry, "confirmCreationRetry").mockResolvedValueOnce(false)
		.mockImplementationOnce(async () => { h.modify(f, "Edited"); return true; })
		.mockResolvedValueOnce(true);
	await expect(h.sync(f)).rejects.toThrow(/creation/i);
	expect(confirm).not.toHaveBeenCalled();
	await expect(h.sync(f, {isAutoSync: false})).rejects.toThrow(/creation/i);
	await expect(h.sync(f, {isAutoSync: false})).rejects.toThrow(/creation/i);
	expect(requests.filter(r => r.method === "POST")).toHaveLength(0);
	expect(h.plugin.settings.syncState.pendingLinks?.[key]).toBeNull();
	await h.sync(f, {isAutoSync: false});
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
	expect(h.plugin.settings.syncState.pendingLinks).toBeUndefined();
});

it("retains the page ID when a create succeeds but initialization is disconnected", async () => {
	const f = h.addFile("Notes/Offline.md", "Body");
	const requests = mockNotion(r => {
		if (r.method === "POST") return response(page());
		throw new Error("Disconnected");
	});
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	await h.plugin.loadSettings();
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
});

it("preserves a different ID entered while the first upload was running", async () => {
	const {requests} = serveMarkdown();
	const f = h.addFile("Notes/New.md", "New note");
	const other = "22222222-2222-2222-2222-222222222222";
	const changed = linked("New note").replace(PAGE_ID, other);
	const write = h.app.fileManager.processFrontMatter.getMockImplementation()!;
	h.app.fileManager.processFrontMatter.mockImplementationOnce(async (file, apply) => {
		h.modify(file, changed);
		return write(file, apply);
	});
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(h.content(f)).toBe(changed);
	await h.plugin.loadSettings();
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(requests.filter(r => r.method !== "GET")).toHaveLength(2);
});

it("updates one paragraph in a 2,000-paragraph note without resending the note", async () => {
	const {requests, remote} = serveMarkdown();
	const original = Array.from({length: 2000}, (_, index) => `Paragraph ${index} ends here.`).join("\n\n");
	const f = h.addFile("Notes/Large.md", original);
	await h.sync(f);
	requests.length = 0;
	const edited = original.replace("Paragraph 999 ends here.", "Edited middle.");
	h.modify(f, linked(edited));
	await h.sync(f);
	await h.sync(f);
	expect(remote.content).toBe(edited);
	const writes = requests.filter(r => r.method !== "GET");
	expect(writes).toHaveLength(1);
	expect(writes[0].body.update_content.content_updates).toEqual([{old_str: "Paragraph 999 ends here.", new_str: "Edited middle."}]);
});
