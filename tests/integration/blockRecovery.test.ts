import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {Upload2Notion} from "../../src/upload/Upload2Notion";
import {causedByNotionBlockLimit} from "../../src/upload/sync/NotionBlockClient";
import {AttachmentUploader} from "../../src/upload/common/AttachmentUploader";
import {createHarness, EDIT_TIME, type Harness, markdown, mockNotion, page, PAGE_ID, response, serveMarkdown, unexpected} from "./harness";

let harness: Harness;
beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	harness = await createHarness();
	harness.plugin.settings.autoSync = false;
	harness.plugin.setupAutoSync();
});
afterEach(() => harness?.plugin.onunload());

function blockRemote(initialMarkdown?: (read: number) => string) {
	let reads = 0;
	const blocks = new Map<string, any>();
	const siblings = new Map<string, string[]>();
	let sequence = 0;
	let timestamp = Date.parse(EDIT_TIME);
	const getChildren = (id: string) => siblings.get(id) ?? [];
	const updatePageTime = () => { timestamp += 60_000; };
	const add = (parent: string, type: string, data: any = {}, id = `remote-${++sequence}`) => {
		blocks.set(id, {object: "block", id, type, in_trash: false, [type]: data});
		siblings.set(parent, [...getChildren(parent), id]);
		return id;
	};
	const snapshot = (id: string) => {
		const block = blocks.get(id);
		const result = {...block, has_children: getChildren(id).length > 0};
		if (block.type === "paragraph") {
			result.paragraph = {icon: null, color: "default", ...block.paragraph};
		}
		return result;
	};
	let fault: {type: "append" | "patch" | "delete"; missingId?: boolean; committedIds?: boolean} | undefined;
	let rejectBlockRead = false;
	let rejectedUpload: string | undefined;
	let allowedAppendsBeforeLimit: number | undefined;
	let incompleteMarkdown = false;
	let fingerprintError = false;
	let rejectMetadata = false;
	let properties: Record<string,unknown> = {};
	const fingerprintBody = (parent: string): any[] => getChildren(parent).map(id => {
		const block = blocks.get(id);
		return [block.type, block[block.type], fingerprintBody(id)];
	});
	const reportedFailure = (type: NonNullable<typeof fault>["type"], result: any) => {
		if (fault?.type !== type) return response(result);
		const missing = fault.missingId;
		const committedIds = fault.committedIds;
		fault = undefined;
		return missing
			? response({results: [{type: result.results[0].type}]})
			: response({code: "test_interruption", message: "response lost after commit",
				...(committedIds ? {additional_data: {committed_resource_id: PAGE_ID, committed_child_ids: result.results.map((block: any) => block.id)}} : {})}, 503);
	};

	const requests = mockNotion(request => {
		if (request.path === "/v1/pages" && request.method === "POST") {
			properties = request.body.properties;
			return response(page({properties}));
		}
		if (request.path === `/v1/pages/${PAGE_ID}`) {
			if (request.method === "PATCH" && rejectMetadata) return response({code: "validation_error"}, 400);
			if (request.method === "PATCH") properties = {...properties, ...request.body.properties};
			return response(page({properties, last_edited_time: new Date(timestamp).toISOString()}));
		}
		if (request.path === `/v1/pages/${PAGE_ID}/markdown` && request.method === "GET") {
			if (fingerprintError) return response({code: "internal_server_error"}, 500);
			const body = initialMarkdown && timestamp === Date.parse(EDIT_TIME)
				? initialMarkdown(++reads) : JSON.stringify(fingerprintBody(PAGE_ID));
			return response(markdown(body, {truncated: incompleteMarkdown}));
		}
		const match = /^\/v1\/blocks\/([^/]+)(\/children)?$/.exec(request.path);
		if (!match) return unexpected(request);
		const [, id, children] = match;
		if (request.method === "PATCH" && rejectedUpload && JSON.stringify(request.body).includes(rejectedUpload)) {
			return response({code: "validation_error", message: `File upload ${rejectedUpload} does not exist`}, 400);
		}

		if (children && request.method === "GET") {
			const offset = Number(request.query.get("start_cursor") ?? 0);
			const all = getChildren(id).filter(key => !blocks.get(key).in_trash);
			const has_more = offset + 2 < all.length;
			return response({results: all.slice(offset, offset + 2).map(snapshot), has_more, next_cursor: has_more ? String(offset + 2) : null});
		}
		if (children && request.method === "PATCH") {
			if (allowedAppendsBeforeLimit !== undefined && allowedAppendsBeforeLimit-- <= 0) {
				return response({code: "restricted_resource", message: "Limited", additional_data: {block_limit: "block_creation"}}, 403);
			}
			const prior = getChildren(id);
			const position = request.body.position;
			const offset = position?.type === "start" ? 0
				: position?.type === "after_block" ? prior.indexOf(position.after_block.id) + 1 : prior.length;
			const created = request.body.children.map((block: any) => add(id, block.type, block[block.type]));
			siblings.set(id, [...prior.slice(0, offset), ...created, ...prior.slice(offset)]);
			updatePageTime();
			return reportedFailure("append", {results: created.map(snapshot)});
		}
		if (!blocks.has(id)) return unexpected(request);
		if (request.method === "GET") return rejectBlockRead ? response({code: "restricted_resource"}, 403) : response(snapshot(id));
		const block = blocks.get(id);
		updatePageTime();
		if (request.method === "DELETE") {
			block.in_trash = true;
			siblings.forEach((ids, parent) => { if (ids.includes(id)) siblings.set(parent, ids.filter(key => key !== id)); });
			return reportedFailure("delete", snapshot(id));
		}
		if (request.method === "PATCH") {
			Object.assign(block[block.type], request.body[block.type]);
			return reportedFailure("patch", snapshot(id));
		}
		return unexpected(request);
	});

	return {
		add, getChildren, blocks, requests, updatePageTime,
		setRejectBlockRead(value: boolean) { rejectBlockRead = value; },
		failNext(value: NonNullable<typeof fault>) { fault = value; },
		rejectUpload(id: string) { rejectedUpload = id; },
		limitAfter(numAppends: number) { allowedAppendsBeforeLimit = numAppends; },
		setFingerprintError(value: boolean) { fingerprintError = value; },
		setIncompleteMarkdown(value: boolean) { incompleteMarkdown = value; },
		setRejectMetadata(value: boolean) { rejectMetadata = value; },
	};
}

const existing = (body: string) => `---\nNotionID-notes: ${PAGE_ID}\n---\n${body}`;
const blockBody = (body: string) => `> [!note]- Block engine\n\n${body}`;
const state = () => harness.plugin.getPageSyncState("notes", PAGE_ID);

it("preflights a large initial note and preserves all ordered blocks in bounded batches",async()=>{
	const remote=blockRemote();
	const paragraphs=Array.from({length:185},(_,i)=>"段落 "+i+" "+"字".repeat(1000));
	const file=harness.addFile("Notes/Large.md",paragraphs.join("\n\n"));
	await harness.sync(file);
	expect(state()?.engine).toBe("blocks");
	const writes=remote.requests.filter(r=>r.method==="PATCH" && r.path.endsWith("/children"));
	expect(writes.length).toBeGreaterThan(1);
	for(const w of writes){
		expect(w.body.children.length).toBeLessThanOrEqual(100);
		expect(new TextEncoder().encode(JSON.stringify(w.body)).length).toBeLessThanOrEqual(500000);
	}
	expect(remote.getChildren(PAGE_ID).map(id=>remote.blocks.get(id).paragraph.rich_text[0].text.content)).toEqual(paragraphs);
});
it("rejects an oversize equation in a block document before creating a page",async()=>{
	const remote=blockRemote();
	const file=harness.addFile("Notes/Invalid.md",blockBody("$$\n"+"x".repeat(1001)+"\n$$"));
	await expect(harness.sync(file)).rejects.toThrow();
	expect(remote.requests.every(r=>r.method==="GET")).toBe(true);
});

describe("recovering committed block writes", () => {
	it.each([
		[{type: "append", missingId: true}, "A\n\nB\n\nC\n\nD", "A\n\nB\n\nC\n\nD\n\nNew"],
		[{type: "patch"}, "A", "Changed A"],
		[{type: "delete"}, "A\n\nB", "A"],
	] as const)("reconciles a lost %j response before checking the page timestamp", async (fault, before, after) => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Recover.md", blockBody(before));
		await harness.sync(file);
		remote.failNext(fault);
		harness.modify(file, existing(blockBody(after)));
		await expect(harness.sync(file)).rejects.toThrow();
		expect(state()?.pending?.inFlight?.type).toBe(fault.type);
		await harness.plugin.loadSettings();
		remote.requests.length = 0;
		const expectedIds = remote.getChildren(PAGE_ID).slice();
		await harness.sync(file);
		expect(remote.getChildren(PAGE_ID)).toEqual(expectedIds);
		expect(state()?.rootKeys.map(key => state()!.nodes[key].blockId)).toEqual(expectedIds);
		expect(state()?.pending).toBeUndefined();
		expect(remote.requests.some(request => request.method === "GET" && request.path.startsWith("/v1/blocks/"))).toBe(true);
		expect(remote.requests.filter(request => request.method !== "GET" && request.path.startsWith("/v1/blocks/"))).toEqual([]);
		if (fault.type === "append") expect(remote.requests.some(request => request.query.has("start_cursor"))).toBe(true);
	});
});

describe("efficient conflict detection and checkpoint persistence", () => {
	it("reuses the database cover lookup across uploads until its ten-minute expiry", async () => {
		const remote = blockRemote();
		const clock = vi.spyOn(Date, "now");
		const now = Date.parse(EDIT_TIME);
		clock.mockReturnValue(now);
		const file = harness.addFile("Notes/Cached cover.md", blockBody("A"));
		await harness.sync(file);
		const databases = () => remote.requests.filter(request => request.path.startsWith("/v1/databases/"));
		expect(databases()).toHaveLength(1);
		await harness.sync(file);
		await harness.sync(file);
		expect(databases()).toHaveLength(1);
		clock.mockReturnValue(now + 10 * 60_000);
		await harness.sync(file);
		expect(databases()).toHaveLength(2);
	});
	it("patches a paragraph with five requests and two durable state writes after the cover lookup is cached", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Budget.md", blockBody("A"));
		await harness.sync(file);
		await harness.sync(file);
		remote.requests.length = 0;
		harness.app.vault.adapter.write.mockClear();
		harness.modify(file, existing(blockBody("Changed A")));
		await harness.sync(file);
		expect(remote.requests.map(request => [request.method, request.path.replace(PAGE_ID, "page")])).toEqual([
			["GET", "/v1/pages/page"],
			["GET", "/v1/pages/page/markdown"],
			["PATCH", `/v1/blocks/${remote.getChildren(PAGE_ID)[1]}`],
			["GET", "/v1/pages/page/markdown"],
			["GET", "/v1/pages/page"],
		]);
		expect(harness.app.vault.adapter.write).toHaveBeenCalledTimes(2);
		const beforeWrite = JSON.parse(harness.app.vault.adapter.write.mock.calls[0][1]);
		expect(Object.values(beforeWrite.pages)[0]).toMatchObject({pending: {uncertain: true, inFlight: {type: "patch"}}});
	});

	it("detects a remote edit at an unchanged page edit timestamp", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Remote Edit.md", blockBody("A"));
		await harness.sync(file);
		const remoteParagraph = remote.blocks.get(remote.getChildren(PAGE_ID)[1]);
		remoteParagraph.paragraph.rich_text[0].text.content = "Other edit within the minute";
		harness.modify(file, existing(blockBody("Local edit")));
		remote.requests.length = 0;
		await expect(harness.sync(file)).rejects.toThrow("page changed after the last block sync");
		expect(remote.requests.every(request => request.method === "GET")).toBe(true);
	});

	it("patches metadata only after the body and keeps the new body baseline on metadata failure", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Metadata.md", blockBody("A"));
		await harness.sync(file);
		harness.modify(file, existing(blockBody("Changed")));
		remote.requests.length = 0;
		remote.setRejectMetadata(true);
		const rejected = await harness.sync(file, {title: "Changed title"});
		expect(rejected.response.status).toBe(400);
		const writes = remote.requests.filter(request => request.method === "PATCH");
		expect(writes.map(request => request.path)).toEqual([`/v1/blocks/${remote.getChildren(PAGE_ID)[1]}`, `/v1/pages/${PAGE_ID}`]);
		remote.requests.length = 0;
		remote.setRejectMetadata(false);
		await harness.sync(file, {title: "Changed title"});
		expect(remote.requests.filter(request => request.method === "PATCH").map(request => request.path)).toEqual([`/v1/pages/${PAGE_ID}`]);
	});

	it("falls back to a page timestamp when Notion reports truncated Markdown", async () => {
		const remote = blockRemote();
		remote.setIncompleteMarkdown(true);
		const file = harness.addFile("Notes/Fallback.md", blockBody("A"));
		await harness.sync(file);
		expect(state()?.remoteFingerprint).toBeUndefined();
		expect(state()?.lastEditedTime).toBeDefined();
		harness.modify(file, existing(blockBody("Changed A")));
		await harness.sync(file);
		expect(state()?.lastEditedTime).toBeDefined();
	});

	it.each([0, 1])("reports block limits and retains progress only after %i confirmed writes", async confirmed => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Limit.md", blockBody("A"));
		await harness.sync(file);
		remote.limitAfter(confirmed);
		harness.modify(file, existing(blockBody("B\n\nA\n\nC")));
		await expect(harness.sync(file)).rejects.toThrow("block creation limit");
		if (confirmed) {
			expect(state()?.pending?.uncertain).toBe(false);
			expect(state()?.pending?.done).toHaveLength(1);
		} else expect(state()?.pending).toBeUndefined();
	});
});

describe("rebuilding existing page content", () => {
	it("preserves a merged table during a block rebuild", async () => {
		const remote = blockRemote();
		const merged = remote.add(PAGE_ID, "table", {merged_cells:[{row:0,column:0,row_span:1,column_span:2}]});
		const f = harness.addFile("Notes/Merged.md", existing(blockBody("Body")));
		const result = await new Upload2Notion(harness.plugin,harness.database).rebuildPageContent(f);
		expect(result.protectedBlockIds).toContain(merged);
		expect(remote.getChildren(PAGE_ID)).toContain(merged);
	});

	it("resumes deletion without appending duplicate content and preserves nested child pages", async () => {
		const remote = blockRemote();
		const old = remote.add(PAGE_ID, "paragraph");
		const protectedParent = remote.add(PAGE_ID, "toggle");
		const childPage = remote.add(protectedParent, "child_page");
		const childDatabase = remote.add(PAGE_ID, "child_database");
		const file = harness.addFile("Notes/Rebuild.md", existing(blockBody("New body")));
		const uploader = new Upload2Notion(harness.plugin, harness.database);
		remote.failNext({type: "delete"});
		await expect(uploader.rebuildPageContent(file)).rejects.toThrow("response lost");
		expect(state()?.pending?.inFlight).toMatchObject({type: "delete", blockId: old});
		const newIds = remote.getChildren(PAGE_ID).slice(2);
		harness.modify(file, existing(blockBody("New body")));
		await harness.plugin.loadSettings();
		remote.requests.length = 0;
		await expect(uploader.rebuildPageContent(file)).resolves.toEqual({protectedBlockIds: [protectedParent, childDatabase]});
		expect(remote.getChildren(PAGE_ID)).toEqual([protectedParent, childDatabase, ...newIds]);
		expect(remote.getChildren(protectedParent)).toEqual([childPage]);
		expect(remote.requests.filter(request => request.method !== "GET")).toEqual([]);
		expect(state()?.pageId).toBe(PAGE_ID);
		expect(state()?.rebuild).toBeUndefined();
		expect(state()?.pending).toBeUndefined();
	});

	it("rebuilds Markdown in place and allows the API to protect child pages", async () => {
		const file = harness.addFile("Notes/Markdown rebuild.md", existing("New body"));
		const uploader = new Upload2Notion(harness.plugin, harness.database);
		let protectedPage = true;
		const requests = mockNotion(request => {
			if (request.path === `/v1/pages/${PAGE_ID}`) return response(page());
			if (request.path.endsWith("/markdown") && request.method === "PATCH") {
				return protectedPage
					? response({code: "validation_error", message: "Cannot delete a child page"}, 400)
					: response({object: "page_markdown", id: PAGE_ID, markdown: "New body", truncated: false, unknown_block_ids: []});
			}
			return unexpected(request);
		});
		await expect(uploader.rebuildPageContent(file)).rejects.toThrow("Cannot delete a child page");
		expect(state()).toBeUndefined();
		protectedPage = false;
		await uploader.rebuildPageContent(file);
		expect(requests.filter(request => request.method === "PATCH").map(request => request.body)).toEqual([
			{type: "replace_content", markdown_version: "v2", replace_content: {new_str: "New body"}},
			{type: "replace_content", markdown_version: "v2", replace_content: {new_str: "New body"}},
		]);
		expect(state()).toMatchObject({pageId: PAGE_ID, engine: "markdown", markdownVersion: 2});
	});

	it("rebuilds a previously Markdown-synced note with the block engine when it needs one", async () => {
		const file = harness.addFile("Notes/Switch.md", "Original Markdown");
		mockNotion(request => {
			if (request.path === "/v1/pages") return response(page());
			if (request.path.endsWith("/markdown")) return response({
				object: "page_markdown", id: PAGE_ID, markdown: request.method === "GET" ? "" : "Original Markdown", truncated: false, unknown_block_ids: [],
			});
			return unexpected(request);
		});
		await harness.sync(file);
		expect(state()?.engine).toBe("markdown");
		harness.modify(file, existing(blockBody("Needs blocks")));
		const remote = blockRemote();
		const old = remote.add(PAGE_ID, "paragraph");
		await expect(harness.sync(file)).rejects.toThrow("Rebuild Notion page content");
		await new Upload2Notion(harness.plugin, harness.database).rebuildPageContent(file);
		expect(remote.blocks.get(old).in_trash).toBe(true);
		expect(state()).toMatchObject({pageId: PAGE_ID, engine: "blocks"});
	});
});

describe("attachment writes after diffing", () => {
	function trackUploads() {
		let next = 0;
		return vi.spyOn(AttachmentUploader.prototype, "uploadFile").mockImplementation(async file => ({
			id: `upload-${++next}`, filename: file.name,
		}));
	}

	it("reuses a confirmed digest across paths and updates the persisted dependency", async()=>{
		blockRemote();
		const upload=trackUploads();
		harness.addFile("Notes/first.png","abcd");
		harness.addFile("Notes/copy.png","abcd");
		const note=harness.addFile("Notes/Test.md","![[first.png]]");
		await harness.sync(note);
		harness.modify(note, existing("![[copy.png]]"));
		await harness.sync(note);
		expect(upload).toHaveBeenCalledTimes(1);
		expect(state()?.attachmentPaths).toEqual(["Notes/copy.png"]);
		expect(Object.keys(harness.plugin.settings.syncState.attachmentUploads!)[0]).toMatch(/[a-f0-9]{64}/);
	});

	it("schedules an unchanged note after the referenced bytes change, including after reloading",async()=>{
		vi.useFakeTimers();
		blockRemote();
		const upload=trackUploads();
		const image=harness.addFile("Notes/pic.png","abc");
		const ignored=harness.addFile("Notes/ignored.png","123");
		const note=harness.addFile("Notes/Main.md","---\nautosync-database: [notes]\n---\n![[pic.png]]");
		await harness.sync(note);
		await harness.plugin.loadSettings();
		harness.plugin.settings.autoSync=true;
		harness.plugin.settings.autoSyncDelay=1;
		harness.plugin.setupAutoSync();
		harness.modify(ignored,"345");
		await harness.tick();
		expect(harness.autoSync).not.toHaveBeenCalled();
		harness.modify(image,"xyz");
		harness.modify(image,"qrs");
		await harness.tick();
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		expect(harness.autoSync).toHaveBeenCalledWith(note);
		expect(upload).toHaveBeenCalledTimes(2);
	});

	it("uploads only the new or changed attachment", async () => {
		const remote = blockRemote();
		const upload = trackUploads();
		const first = harness.addFile("Notes/first.png", "first image");
		const second = harness.addFile("Notes/second.png", "second image");
		const file = harness.addFile("Notes/Attachment.md", "![[first.png]]\n\nBefore");
		await harness.sync(file);
		expect(upload.mock.calls.map(([attachment]) => attachment.path)).toEqual([first.path]);
		const firstId = state()!.nodes[state()!.rootKeys[0]].blockId;
		harness.modify(file, existing("![[first.png]]\n\nEdited"));
		await harness.sync(file);
		expect(upload).toHaveBeenCalledTimes(1);
		harness.modify(file, existing("![[first.png]]\n\nEdited\n\n![[second.png]]"));
		await harness.sync(file);
		expect(upload.mock.calls.map(([attachment]) => attachment.path)).toEqual([first.path, second.path]);
		first.stat.mtime = 5;
		await harness.sync(file);
		expect(upload).toHaveBeenCalledTimes(2);
		harness.modify(first,"other image");
		await harness.sync(file);
		expect(upload.mock.calls.map(([attachment]) => attachment.path)).toEqual([first.path, second.path, first.path]);
		expect(remote.blocks.get(firstId).image.file_upload.id).toBe("upload-3");
	});

	it("reuses a mounted upload for later inserts, then refreshes it during rebuild when Notion rejects it", async () => {
		const remote = blockRemote();
		const upload = trackUploads();
		harness.addFile("Notes/image.png", "image");
		const file = harness.addFile("Notes/Move.md", "![[image.png]]\n\nA\n\nB\n\nC");
		await harness.sync(file);
		await harness.plugin.loadSettings();
		harness.modify(file, existing("A\n\nB\n\nC\n\n![[image.png]]"));
		remote.requests.length = 0;
		await harness.sync(file);
		expect(upload).toHaveBeenCalledTimes(1);
		expect(remote.requests.find(request => request.method === "PATCH" && request.path.endsWith("/children"))?.body.children[0].image.file_upload.id).toBe("upload-1");
		remote.rejectUpload("upload-1");
		await new Upload2Notion(harness.plugin, harness.database).rebuildPageContent(file);
		expect(upload).toHaveBeenCalledTimes(2);
		await harness.plugin.loadSettings();
		expect(Object.values(harness.plugin.settings.syncState.attachmentUploads ?? {})).toEqual(["upload-2"]);
		const imageId = state()!.nodes[state()!.rootKeys[3]].blockId;
		expect(remote.blocks.get(imageId).image.file_upload.id).toBe("upload-2");
	});

	it("does not cache an upload when attachment creation is unconfirmed", async () => {
		const remote = blockRemote();
		const upload = trackUploads();
		harness.addFile("Notes/image.png", "image");
		const file = harness.addFile("Notes/Interrupted.md", blockBody("Intro"));
		await harness.sync(file);
		harness.modify(file, existing(blockBody("Intro\n\n![[image.png]]")));
		remote.failNext({type: "append", missingId: true});
		await expect(harness.sync(file)).rejects.toThrow();
		expect(upload).toHaveBeenCalledTimes(1);
		expect(harness.plugin.settings.syncState.attachmentUploads).toBeUndefined();
		expect(state()?.pending?.inFlight).toMatchObject({type: "append", children: [{image: {file_upload: {id: "upload-1"}}}]});
		await harness.sync(file);
		expect(upload).toHaveBeenCalledTimes(1);
		expect(remote.getChildren(PAGE_ID)).toHaveLength(3);
	});
});

describe("round two review regressions", () => {
	it.each([true, false])("checks the partial checkpoint before resuming (remote changed: %s)", async changed => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Partial.md", blockBody("A"));
		await harness.sync(file);
		const a = remote.blocks.get(remote.getChildren(PAGE_ID)[1]);
		remote.limitAfter(1);
		harness.modify(file, existing(blockBody("B\n\nA\n\nC")));
		await expect(harness.sync(file)).rejects.toThrow("block creation limit");
		const partialIds = [...remote.getChildren(PAGE_ID)];
		if (changed) a.paragraph.rich_text[0].text.content = "Remote edit";
		remote.limitAfter(10);
		await harness.plugin.loadSettings();
		harness.modify(file, existing(blockBody("B\n\nLocal edit\n\nC")));
		remote.requests.length = 0;
		if (changed) {
			await expect(harness.sync(file)).rejects.toThrow("page changed");
			expect(remote.requests.every(r => r.method === "GET")).toBe(true);
			expect(a.paragraph.rich_text[0].text.content).toBe("Remote edit");
			expect(remote.getChildren(PAGE_ID)).toEqual(partialIds);
		} else {
			await harness.sync(file);
			expect(remote.getChildren(PAGE_ID).slice(0, 3)).toEqual(partialIds);
			expect(remote.getChildren(PAGE_ID)).toHaveLength(4);
		}
	});

	it("keeps the committed append IDs when their readback is denied", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Committed.md", blockBody("A"));
		await harness.sync(file);
		remote.failNext({type: "append", committedIds: true});
		remote.setRejectBlockRead(true);
		harness.modify(file, existing(blockBody("A\n\nB")));
		await expect(harness.sync(file)).rejects.toThrow();
		const ids = [...remote.getChildren(PAGE_ID)];
		expect(state()?.pending?.inFlight).toMatchObject({committedIds: [ids[2]]});
		await harness.plugin.loadSettings();
		remote.setRejectBlockRead(false);
		remote.requests.length = 0;
		await harness.sync(file);
		expect(remote.getChildren(PAGE_ID)).toEqual(ids);
		expect(state()?.pending).toBeUndefined();
		expect(remote.requests.some(r => r.method === "PATCH" && r.path.endsWith("/children"))).toBe(false);
	});

	it.each([true, false])("uses a verified page time on transition to truncated Markdown (changed: %s)", async changed => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Truncated.md", blockBody("A"));
		await harness.sync(file);
		remote.setIncompleteMarkdown(true);
		if (changed) remote.updatePageTime();
		harness.modify(file, existing(blockBody("Local")));
		if (changed) await expect(harness.sync(file)).rejects.toThrow("page changed");
		else {
			await harness.sync(file);
			remote.setIncompleteMarkdown(false);
			await harness.sync(file);
			expect(state()?.remoteFingerprint).toBeDefined();
		}
	});

	it("can rebuild again after an unidentifiable mounted image response", async () => {
		vi.spyOn(AttachmentUploader.prototype, "uploadFile").mockResolvedValue({id: "upload", filename: "image.png"});
		const remote = blockRemote();
		const child = remote.add(PAGE_ID, "child_page");
		harness.addFile("Notes/image.png", "image");
		const file = harness.addFile("Notes/Rebuild.md", existing("![[image.png]]"));
		const uploader = new Upload2Notion(harness.plugin, harness.database);
		remote.failNext({type: "append"});
		await expect(uploader.rebuildPageContent(file)).rejects.toThrow();
		const image = remote.blocks.get(remote.getChildren(PAGE_ID)[1]);
		image.image = {type: "file", file: {url: "https://example.invalid/signed"}};
		await harness.plugin.loadSettings();
		await uploader.rebuildPageContent(file);
		expect(remote.getChildren(PAGE_ID)).toHaveLength(2);
		expect(remote.getChildren(PAGE_ID)[0]).toBe(child);
		expect(remote.blocks.get(remote.getChildren(PAGE_ID)[1]).type).toBe("image");
		expect(state()?.pending).toBeUndefined();
	});

	it("keeps the creation date for an undated NotionNext note", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Date.md", blockBody("A"));
		const sync = (datetime = "") => harness.sync(file, {dataset: "next", title: "Date", tags: [], datetime});
		await sync();
		await new Promise(resolve => setTimeout(resolve, 5));
		remote.requests.length = 0;
		await sync();
		expect(remote.requests.filter(r => r.path === `/v1/pages/${PAGE_ID}` && r.method === "PATCH")).toEqual([]);
		await sync("2026-12-11");
		expect(remote.requests.find(r => r.path === `/v1/pages/${PAGE_ID}` && r.method === "PATCH")?.body.properties.date.date.start).toBe("2026-12-11");
	});
});

it("reports the block limit for Markdown updates and rebuilds", async () => {
	const file = harness.addFile("Notes/Limit-markdown.md", "A");
	let deny = false;
	mockNotion(request => {
		if (request.path === "/v1/pages" || request.path === `/v1/pages/${PAGE_ID}`) return response(page());
		if (request.path.endsWith("/markdown")) {
			if (deny && request.method === "PATCH") return response({
				code: "restricted_resource", additional_data: {block_limit: "block_creation"}, message: "limited",
			}, 403);
			return response(markdown(deny || request.method === "PATCH" ? "A" : ""));
		}
		return unexpected(request);
	});
	await harness.sync(file);
	deny = true;
	harness.modify(file, existing("B"));
	await expect(harness.sync(file)).rejects.toThrow("block creation limit");
	const uploader = new Upload2Notion(harness.plugin, harness.database);
	await expect(uploader.rebuildPageContent(file)).rejects.toSatisfy(causedByNotionBlockLimit);
});

describe("round three safeguards", () => {
	it("does not overwrite another paragraph when an interrupted append was committed", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Concurrent.md", blockBody("Original"));
		await harness.sync(file);
		remote.failNext({type: "append"});
		harness.modify(file, existing(blockBody("Original\n\nAdded")));
		await expect(harness.sync(file)).rejects.toThrow();
		const original = remote.blocks.get(remote.getChildren(PAGE_ID)[1]);
		original.paragraph.rich_text[0].text.content = "Remote";
		remote.updatePageTime();
		await harness.plugin.loadSettings();
		harness.modify(file, existing(blockBody("Local\n\nAdded")));
		remote.requests.length = 0;
		await expect(harness.sync(file)).rejects.toThrow(/changed|confirm/i);
		expect(remote.requests.every(request => request.method === "GET")).toBe(true);
		expect(original.paragraph.rich_text[0].text.content).toBe("Remote");
		expect(state()?.pending).toBeDefined();
	});

	it("stops on a failed fingerprint read at an unchanged timestamp", async () => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Fingerprint.md", blockBody("Original"));
		await harness.sync(file);
		const before = state();
		remote.setFingerprintError(true);
		harness.modify(file, existing(blockBody("Local")));
		remote.requests.length = 0;
		await expect(harness.sync(file)).rejects.toThrow(/markdown/i);
		expect(remote.requests.every(request => request.method === "GET")).toBe(true);
		expect(state()).toEqual(before);
	});

	it("rejects a foreign configured data source before creating a page", async () => {
		const remote = blockRemote();
		harness.database.dataSourceID = "44444444-4444-4444-4444-444444444444";
		const file = harness.addFile("Notes/Destination.md", blockBody("Private"));
		await expect(harness.sync(file)).rejects.toThrow("does not belong");
		expect(remote.requests.every(request => request.method === "GET")).toBe(true);
	});

	it("does not advance either hash after a Markdown no_match response", async () => {
		const file = harness.addFile("Notes/Markdown.md", "Original");
		let body = "";
		mockNotion(request => {
			if (!request.path.endsWith("/markdown")) return response(page());
			if (request.method === "PATCH") {
				if (request.body.insert_content) body = "Original";
				else {
					body = "Remote";
					return response(markdown(body, {warnings: [{code: "no_match", message: "No match"}]}));
				}
			}
			return response(markdown(body));
		});
		await harness.sync(file);
		const before = state();
		harness.modify(file, existing("New text"));
		await expect(harness.sync(file)).rejects.toThrow(/no_match/);
		await expect(harness.sync(file)).rejects.toThrow(/page changed/);
		expect(state()).toEqual(before);
	});

	it.each(["<div>important text</div>", "Body[^1]\n\n[^1]: important text"])("preserves unsupported source during rebuild: %s", async body => {
		const remote = blockRemote();
		remote.add(PAGE_ID, "paragraph");
		const file = harness.addFile("Notes/Source.md", existing(body));
		await new Upload2Notion(harness.plugin, harness.database).rebuildPageContent(file);
		const contents = remote.getChildren(PAGE_ID).map(id => remote.blocks.get(id).paragraph.rich_text.map((t: any) => t.text.content).join(""));
		expect(contents.join("\n\n")).toBe(body);
	});

	it.each([1, 20, 100, 101])("batches %i new consecutive paragraphs by HTTP request", async count => {
		const remote = blockRemote();
		const file = harness.addFile("Notes/Batch.md", blockBody("A"));
		await harness.sync(file);
		await harness.sync(file);
		remote.requests.length = 0;
		harness.app.vault.adapter.write.mockClear();
		const lines = Array.from({length: count}, (_, i) => "Paragraph " + i);
		harness.modify(file, existing(blockBody(["A", ...lines].join("\n\n"))));
		await harness.sync(file);
		const batches = Math.ceil(count / 100);
		expect(remote.requests.filter(request => request.method === "PATCH")).toHaveLength(batches);
		expect(harness.app.vault.adapter.write).toHaveBeenCalledTimes(batches + 1);
		expect(state()!.rootKeys.map(key => state()!.nodes[key].blockId)).toEqual(remote.getChildren(PAGE_ID));
	});

	it("does not rewrite the state file on an unchanged sync", async () => {
		blockRemote();
		const file = harness.addFile("Notes/Unchanged.md", blockBody("A"));
		await harness.sync(file);
		harness.app.vault.adapter.write.mockClear();
		await harness.sync(file);
		expect(harness.app.vault.adapter.write).not.toHaveBeenCalled();
	});
});

it("replans a confirmed rebuild from the latest note after an interrupted delete", async () => {
	const remote = blockRemote();
	const file = harness.addFile("Notes/Retry.md", existing(blockBody("Earlier")));
	const uploader = new Upload2Notion(harness.plugin, harness.database);
	remote.add(PAGE_ID, "paragraph");
	const child = remote.add(PAGE_ID, "child_page");
	remote.failNext({type: "delete"});
	await expect(uploader.rebuildPageContent(file)).rejects.toThrow();
	harness.modify(file, existing(blockBody("Latest")));
	await harness.plugin.loadSettings();
	await uploader.rebuildPageContent(file);
	const ids = remote.getChildren(PAGE_ID);
	expect(ids).toHaveLength(3);
	expect(ids[0]).toBe(child);
	expect(remote.blocks.get(ids[2]).paragraph.rich_text[0].text.content).toBe("Latest");
	expect(state()?.pending).toBeUndefined();
});

it("rolls forward a lost batch in order before applying new local edits", async () => {
	const remote = blockRemote();
	const file = harness.addFile("Notes/Lost.md", blockBody("A\n\nD"));
	await harness.sync(file);
	remote.failNext({type: "append"});
	harness.modify(file, existing(blockBody("A\n\nB\n\nC\n\nD")));
	await expect(harness.sync(file)).rejects.toThrow();
	const ids = remote.getChildren(PAGE_ID);
	expect(ids).toHaveLength(5);
	await harness.plugin.loadSettings();
	harness.modify(file, existing(blockBody("A\n\nChanged\n\nC\n\nD")));
	await harness.sync(file);
	expect(remote.getChildren(PAGE_ID)).toEqual(ids);
	expect(remote.blocks.get(ids[2]).paragraph.rich_text[0].text.content).toBe("Changed");
	expect(state()!.rootKeys.map(key => state()!.nodes[key].blockId)).toEqual(ids);
});

it("resumes a rejected second HTTP batch without replaying the first 100 roots", async () => {
	const remote = blockRemote();
	const file = harness.addFile("Notes/PartialBatch.md", blockBody("A"));
	await harness.sync(file);
	const lines = Array.from({length: 101}, (_, i) => "Paragraph " + i);
	harness.modify(file, existing(blockBody(["A", ...lines].join("\n\n"))));
	remote.limitAfter(1);
	await expect(harness.sync(file)).rejects.toThrow("block creation limit");
	const ids = [...remote.getChildren(PAGE_ID)];
	expect(ids).toHaveLength(102);
	remote.limitAfter(1);
	await harness.plugin.loadSettings();
	remote.requests.length = 0;
	await harness.sync(file);
	expect(remote.getChildren(PAGE_ID).slice(0, 102)).toEqual(ids);
	expect(remote.requests.filter(r => r.method === "PATCH").map(r => r.body.children.length)).toEqual([1]);
	expect(state()!.rootKeys.map(key => state()!.nodes[key].blockId)).toEqual(remote.getChildren(PAGE_ID));
});

it("keeps the old body when the converted HTML cannot be written", async () => {
	const remote = blockRemote();
	const old = remote.add(PAGE_ID, "paragraph");
	const file = harness.addFile("Notes/Html.md", existing("<div>important text</div>"));
	remote.limitAfter(0);
	await expect(new Upload2Notion(harness.plugin, harness.database).rebuildPageContent(file)).rejects.toThrow();
	expect(remote.getChildren(PAGE_ID)).toEqual([old]);
	expect(remote.requests.some(request => request.method === "DELETE")).toBe(false);
});

it("stops before deleting old content when an inline-only note renders no blocks", async () => {
	const remote = blockRemote();
	const old = remote.add(PAGE_ID, "paragraph");
	const file = harness.addFile("Notes/Empty.md", existing("<span></span>"));
	await expect(new Upload2Notion(harness.plugin, harness.database).rebuildPageContent(file)).rejects.toThrow(/empty Notion page/);
	expect(remote.getChildren(PAGE_ID)).toEqual([old]);
	expect(remote.requests.every(request => request.method === "GET")).toBe(true);
});

it("maps nested children to the correct roots in a batched insert", async () => {
	const remote = blockRemote();
	const file = harness.addFile("Notes/Nested.md", blockBody("A\n\nD"));
	await harness.sync(file);
	harness.modify(file, existing(blockBody("A\n\n- B\n  - First\n- C\n  - Second\n\nD")));
	await harness.sync(file);
	const initialIds = remote.getChildren(PAGE_ID);
	const b = remote.getChildren(initialIds[2])[0];
	const c = remote.getChildren(initialIds[3])[0];
	expect(remote.blocks.get(b).bulleted_list_item.rich_text[0].text.content).toBe("First");
	remote.requests.length = 0;
	harness.modify(file, existing(blockBody("A\n\n- B\n  - First\n- C\n  - Changed\n\nD")));
	await harness.sync(file);
	expect(remote.requests.filter(request => request.method === "PATCH").map(request => request.path)).toEqual(["/v1/blocks/" + c]);
	expect(remote.getChildren(PAGE_ID)).toEqual(initialIds);
});

it("reuses both reads on an unchanged block page, then keeps old IDs when appending", async () => {
	const remote = blockRemote();
	const file = harness.addFile("Notes/A.md", blockBody("Original"));
	await harness.sync(file);
	const before = [...remote.getChildren(PAGE_ID)];
	remote.requests.length = 0;
	await harness.sync(file);
	expect(remote.requests.map(r => r.method)).toEqual(["GET", "GET"]);
	remote.requests.length = 0;
	harness.modify(file, existing(blockBody("Edited\n\nExtra")));
	await harness.sync(file);
	expect(remote.getChildren(PAGE_ID).slice(0, 2)).toEqual(before);
	expect(remote.requests.some(r => r.method === "POST" || r.body?.in_trash || r.method === "DELETE")).toBe(false);
});

describe("adopting an existing Markdown page without replacing blocks", () => {
	const fields = (content: string) => ({rich_text: [{type: "text", text: {content}, plain_text: content}]});
	async function seed(text = "A\n\nB\n\nC", read?: (n: number) => string) {
		const {remote: md} = serveMarkdown();
		const file = harness.addFile("Notes/Adopt.md", text);
		await harness.sync(file);
		expect(state()?.engine).toBe("markdown");
		const remote = blockRemote(read ?? (() => md.content));
		return {file, remote};
	}
	const trackUploads = () => vi.spyOn(AttachmentUploader.prototype, "uploadFile")
		.mockImplementation(async file => ({id: "new-" + file.name, filename: file.name}));

	it.each(["image", "pdf", "callout"])("retains all paginated IDs when inserting a %s and edits the old text after reload", async kind => {
		const {file, remote} = await seed();
		const ids = ["A", "B", "C"].map(text => remote.add(PAGE_ID, "paragraph", fields(text)));
		const upload = trackUploads();
		harness.addFile("Notes/asset.png", "pixel");
		harness.addFile("Notes/asset.pdf", "sample");
		const insert = kind === "image" ? "![[asset.png]]" : kind === "pdf" ? "[[asset.pdf]]" : "> [!note]- New";
		const body = ["A", insert, "B", "C"].join("\n\n");
		harness.modify(file, existing(body));
		await harness.sync(file);
		const after = remote.getChildren(PAGE_ID);
		expect(after).toEqual([ids[0], expect.any(String), ...ids.slice(1)]);
		expect(remote.blocks.get(after[1]).type).toBe(kind === "pdf" ? "file" : kind);
		expect(remote.requests.filter(r => r.method !== "GET").map(r => r.path)).toEqual([`/v1/blocks/${PAGE_ID}/children`]);
		expect(remote.requests.some(r => r.query.has("start_cursor"))).toBe(true);
		expect(state()).toMatchObject({engine: "blocks", pageId: PAGE_ID, identityVersion: 2});
		expect(state()?.adoptingMarkdown).toBeUndefined();
		await harness.plugin.loadSettings();
		remote.requests.length = 0;
		await harness.sync(file);
		expect(remote.requests.map(r => r.method)).toEqual(["GET", "GET"]);
		harness.modify(file, existing(body.replace("B", "Changed")));
		await harness.sync(file);
		expect(remote.requests.filter(r => r.method !== "GET").map(r => r.path)).toEqual([`/v1/blocks/${ids[1]}`]);
		expect(remote.getChildren(PAGE_ID)).toEqual(after);
		expect(upload).toHaveBeenCalledTimes(kind === "callout" ? 0 : 1);
	});

	it("retains a nested list and its child IDs on insertion at the start", async () => {
		const {file, remote} = await seed("- Parent\n  - Child");
		const parent = remote.add(PAGE_ID, "bulleted_list_item", fields("Parent"));
		const child = remote.add(parent, "bulleted_list_item", fields("Child"));
		harness.modify(file, existing(blockBody("- Parent\n  - Child")));
		await harness.sync(file);
		expect(remote.getChildren(PAGE_ID)[1]).toBe(parent);
		expect(remote.getChildren(parent)).toEqual([child]);
		expect(Object.values(state()!.nodes).find(node => node.blockId === child)?.path).toEqual([1, 0]);
	});

	it.each(["ambiguous", "reordered", "removed", "format", "child page", "missing children", "wrong parent", "truncated", "before", "during"])(
		"stops before uploads and keeps the Markdown baseline when alignment is unsafe (%s)", async issue => {
			const {file, remote} = await seed("A\n\nB", n => issue === "before" || (issue === "during" && n === 2) ? "Other" : "A\n\nB");
			const a = remote.add(PAGE_ID, "paragraph", fields("A"));
			remote.add(PAGE_ID, "paragraph", fields("B"));
			if (issue === "format") remote.blocks.get(a).paragraph.rich_text[0].annotations = {bold: true};
			if (issue === "child page") remote.add(PAGE_ID, "child_page", {title: "Keep"});
			if (issue === "missing children") remote.getChildren(PAGE_ID).length = 0;
			if (issue === "wrong parent") remote.blocks.get(a).parent = {type: "page_id", page_id: "other"};
			if (issue === "truncated") remote.setIncompleteMarkdown(true);
			const old = structuredClone(state());
			const upload = trackUploads();
			harness.addFile("Notes/asset.png", "pixel");
			const text = issue === "ambiguous" ? "A\n\nA\n\nB" : issue === "removed" ? "A" : issue === "reordered" ? "B\n\nA" : "A\n\nB";
			harness.modify(file, existing(text + "\n\n![[asset.png]]"));
			await expect(harness.sync(file, {title: "Changed"})).rejects.toThrow();
			expect(upload).not.toHaveBeenCalled();
			expect(remote.requests.every(r => r.method === "GET")).toBe(true);
			expect(state()).toEqual(old);
		});

	it("reconciles an interrupted handoff without replaying the insert or accepting a destructive replan", async () => {
		const {file, remote} = await seed("Original");
		const id = remote.add(PAGE_ID, "paragraph", fields("Original"));
		const next = existing(blockBody("Original"));
		harness.modify(file, next);
		remote.failNext({type: "append"});
		await expect(harness.sync(file)).rejects.toThrow("response lost");
		expect(state()).toMatchObject({engine: "blocks", adoptingMarkdown: true, pending: {uncertain: true}});
		await harness.plugin.loadSettings();
		remote.requests.length = 0;
		harness.modify(file, existing(blockBody("Changed")));
		await expect(harness.sync(file)).rejects.toThrow();
		harness.modify(file, next);
		await harness.sync(file);
		expect(remote.requests.every(r => r.method === "GET")).toBe(true);
		expect(remote.getChildren(PAGE_ID)).toEqual([expect.any(String), id]);
		expect(state()?.pending).toBeUndefined();
		expect(state()?.adoptingMarkdown).toBeUndefined();
	});

	it("restores the Markdown baseline when Notion rejects the first insertion", async () => {
		const {file, remote} = await seed("Original");
		remote.add(PAGE_ID, "paragraph", fields("Original"));
		const saved = structuredClone(state());
		remote.limitAfter(0);
		harness.modify(file, existing(blockBody("Original")));
		await expect(harness.sync(file)).rejects.toThrow();
		await harness.plugin.loadSettings();
		expect(state()).toEqual(saved);
		expect(remote.getChildren(PAGE_ID)).toHaveLength(1);
	});

	it("resumes a partially rejected switch and never appends the first callout twice", async () => {
		const {file, remote} = await seed("Original");
		const old = remote.add(PAGE_ID, "paragraph", fields("Original"));
		remote.limitAfter(1);
		harness.modify(file, existing(blockBody("Original\n\n> [!note]- Last")));
		await expect(harness.sync(file)).rejects.toThrow();
		const first = remote.getChildren(PAGE_ID)[0];
		expect(remote.getChildren(PAGE_ID)).toEqual([first, old]);
		await harness.plugin.loadSettings();
		expect(state()?.adoptingMarkdown).toBe(true);
		remote.limitAfter(1);
		await harness.sync(file);
		expect(remote.getChildren(PAGE_ID)).toEqual([first, old, expect.any(String)]);
		expect(state()?.pending).toBeUndefined();
		expect(state()?.adoptingMarkdown).toBeUndefined();
	});

	it("supports the first insert on an empty linked page", async () => {
		const {file, remote} = await seed("");
		harness.modify(file, existing("> [!note]- First"));
		await harness.sync(file);
		expect(remote.getChildren(PAGE_ID)).toHaveLength(1);
		expect(state()?.engine).toBe("blocks");
	});
});
