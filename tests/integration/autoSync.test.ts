import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {markdownBody} from "../../src/utils/frontmatter";
import {AttachmentUploader} from "../../src/upload/common/AttachmentUploader";
import {Upload2Notion} from "../../src/upload/Upload2Notion";
import {
	createHarness, type Harness, markdown, mockNotion, page, PAGE_ID, response, serveMarkdown, unexpected,
} from "./harness";

let harness: Harness;
const note = (body: string) => `---\nautosync-database: [notes]\n---\n${body}`;

beforeEach(async () => {
	vi.useFakeTimers();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	harness = await createHarness();
});
afterEach(() => harness?.plugin.onunload());

describe("local vault modify → debounce → command → upload flow", () => {
	it.each(["general", "next", "custom"] as const)("reads once before %s upload and verifies again afterwards", async format => {
		harness.database.format = format;
		const sync = vi.spyOn(Upload2Notion.prototype, "sync").mockResolvedValue({response: response(page()), data: page()});
		const file = harness.addFile("Notes/A.md", note("Snapshot"));
		await harness.plugin.autoSyncFile(file);
		expect(sync).toHaveBeenCalledWith(expect.objectContaining({nowFile: file, markdown: note("Snapshot")}));
		const read = harness.app.vault.read;
		expect(read).toHaveBeenCalledTimes(2);
		expect(read.mock.invocationCallOrder[0]).toBeLessThan(sync.mock.invocationCallOrder[0]);
		expect(read.mock.invocationCallOrder[1]).toBeGreaterThan(sync.mock.invocationCallOrder[0]);
	});

	it("re-reads the note for later targets after the first upload changes it", async () => {
		harness.plugin.settings.databaseDetails.other = {...harness.database, abName: "other"};
		const original = note("Initial").replace("[notes]", "[notes, other]");
		const linked = original.replace("[notes, other]", `[notes, other]\nNotionID-notes: ${PAGE_ID}`);
		const file = harness.addFile("Notes/A.md", original);
		const ok = {response: response(page()), data: page()};
		const sync = vi.spyOn(Upload2Notion.prototype, "sync").mockResolvedValue(ok).mockImplementationOnce(async () => {
			harness.modify(file, linked);
			return ok;
		});
		await harness.plugin.autoSyncFile(file);
		expect(sync.mock.calls.map(([request]) => request.markdown)).toEqual([original, linked]);
	});

	it("debounces each file independently and uses the changed file after switching tabs", async () => {
		const contents = new Map<string, string>();
		const requests = mockNotion((request) => {
			if (request.path === "/v1/pages" && request.method === "POST") {
				const id = `page-${request.body.properties.title.title[0].text.content}`;
				contents.set(id, "");
				return response(page({id}));
			}
			if (request.path.endsWith("/markdown")) {
				const id = request.path.split("/")[3];
				if (request.method === "PATCH") contents.set(id, request.body.insert_content.content);
				return response(markdown(contents.get(id)!, {id}));
			}
			return unexpected(request);
		});
		const a = harness.addFile("Notes/A.md", note("A original"));
		const b = harness.addFile("Notes/B.md", note("B original"));
		harness.modify(a, note("A latest"));
		await harness.tick(1000);
		harness.modify(b, note("B latest"));
		harness.setActive(b);
		await harness.tick(1000);
		expect(harness.autoSync.mock.calls.map(([file]) => file.path)).toEqual([a.path]);
		await harness.tick(1000);
		expect(harness.autoSync.mock.calls.map(([file]) => file.path)).toEqual([a.path, b.path]);
		expect(requests.filter((request) => request.method === "PATCH").map((request) => request.body.insert_content.content)).toEqual(["A latest", "B latest"]);
		expect(harness.plugin.getPageSyncState("notes", "page-A")).toMatchObject({filePath: a.path, engine: "markdown"});
		expect(harness.plugin.getPageSyncState("notes", "page-B")).toMatchObject({filePath: b.path, engine: "markdown"});
	});

	it("coalesces rapid edits to the same file and uploads the latest content", async () => {
		const {requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", note("First"));
		harness.modify(file);
		await harness.tick(1500);
		harness.modify(file, note("Final"));
		await harness.tick(1500);
		expect(requests).toEqual([]);
		await harness.tick(500);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		expect(requests.find((request) => request.method === "PATCH")?.body.insert_content.content).toBe("Final");
	});

	it("does not loop when syncing writes generated frontmatter or receives an unchanged modify event", async () => {
		const {requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", note("Original"));
		harness.modify(file);
		await harness.tick();
		const requestCount = requests.length;
		await harness.tick(10000);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		harness.modify(file);
		await harness.tick();
		expect(requests).toHaveLength(requestCount);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("skips unchanged generated properties on a body edit but still removes a disabled link", async () => {
		const {remote} = serveMarkdown();
		const f = harness.addFile("Notes/Linked.md", note("Before"));
		await harness.plugin.autoSyncFile(f);
		const write = harness.app.fileManager.processFrontMatter;
		expect(write).toHaveBeenCalledTimes(1);
		write.mockClear();
		harness.modify(f, harness.content(f).replace("Before", "After"));
		await harness.tick();
		expect(remote.content).toBe("After");
		expect(write).not.toHaveBeenCalled();
		harness.plugin.settings.NotionLinkDisplay = false;
		harness.modify(f, harness.content(f).replace("After", "Final"));
		await harness.tick();
		expect(write).toHaveBeenCalledTimes(1);
		expect(harness.content(f)).not.toContain("link-notes:");
		expect(harness.content(f)).toContain(PAGE_ID);
	});

	it("does not forward concurrent edits to a different page when cached properties are stale", async () => {
		const {requests} = serveMarkdown();
		const f = harness.addFile("Notes/Relink.md", note("Before"));
		await harness.plugin.autoSyncFile(f);
		const edited = harness.content(f).replace("Before", "After");
		harness.modify(f, edited);
		const stale = harness.app.metadataCache.getFileCache(f);
		harness.app.metadataCache.getFileCache.mockReturnValue(stale);
		const other = "44444444-4444-4444-4444-444444444444";
		const changed = edited.replace(PAGE_ID, other).replace("After", "Another edit");
		const write = harness.app.vault.adapter.write.getMockImplementation()!;
		harness.app.vault.adapter.write.mockImplementationOnce(async (path, data) => {
			harness.modify(f, changed);
			await write(path, data);
		});
		await harness.tick();
		await harness.tick(5000);
		expect(harness.content(f)).toBe(changed);
		expect(harness.autoSync).toHaveBeenCalledTimes(2);
		expect(requests.some(r => r.path.includes(other))).toBe(false);
	});

	it("queues manual sharing behind auto-sync and syncs the captured file only once", async () => {
		let finishCreate!: () => void;
		const gate = new Promise<void>(resolve => { finishCreate = resolve; });
		let remote = "";
		const requests = mockNotion(async request => {
			if (request.path === "/v1/pages" && request.method === "POST") {
				await gate;
				return response(page());
			}
			if (request.path === `/v1/pages/${PAGE_ID}`) return response(page());
			if (request.path.endsWith("/markdown")) {
				if (request.method === "PATCH") remote = request.body.insert_content.content;
				return response(markdown(remote));
			}
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", note("Shared once"));
		const other = harness.addFile("Notes/B.md", "Different note");
		const auto = harness.plugin.autoSyncFile(file);
		await vi.advanceTimersByTimeAsync(0);
		const manual = harness.plugin.commands.Ncommand[0].editorCallback(undefined!, undefined!);
		harness.setActive(other);
		await vi.advanceTimersByTimeAsync(0);
		expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
		finishCreate();
		await Promise.all([auto, manual]);
		expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
		expect(requests.filter(request => request.method === "PATCH" && request.path.endsWith("/markdown"))).toHaveLength(1);
		expect(requests.filter(request => request.method === "GET" && request.path.endsWith("/markdown"))).toHaveLength(2);
		expect(remote).toBe("Shared once");
	});

	it("queues one further sync when the note changes while an upload is in flight", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let remote = "";
		const requests = mockNotion(async (request) => {
			if (request.path === "/v1/pages" && request.method === "POST") {
				await gate;
				return response(page());
			}
			if (request.path === `/v1/pages/${PAGE_ID}`) return response(page());
			if (request.path.endsWith("/markdown")) {
				if (request.method === "PATCH") remote = request.body.update_content?.content_updates[0].new_str ?? request.body.insert_content.content;
				return response(markdown(remote));
			}
			return unexpected(request);
		});
		const file = harness.addFile("Notes/A.md", note("Original"));
		harness.modify(file);
		await vi.advanceTimersByTimeAsync(2000);
		expect(requests.some((request) => request.method === "POST")).toBe(true);
		harness.modify(file, note("Edited during upload"));
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		release();
		await harness.autoSync.mock.results[0].value;
		await harness.tick();
		expect(harness.autoSync).toHaveBeenCalledTimes(2);
		expect(remote).toBe("Edited during upload");
		expect(markdownBody(harness.content(file))).toBe("Edited during upload");
		expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
	});

	it("retries on the next modify event after a rejected create instead of caching success", async () => {
		mockNotion((request) => request.path === "/v1/pages"
			? response({code: "validation_error", message: "invalid property"}, 400) : unexpected(request));
		const file = harness.addFile("Notes/A.md", note("Original"));
		harness.modify(file);
		await harness.tick();
		expect(harness.plugin.getPageSyncState("notes", PAGE_ID)).toBeUndefined();
		const {requests} = serveMarkdown();
		harness.modify(file);
		await harness.tick();
		expect(requests.filter((request) => request.method === "POST")).toHaveLength(1);
		expect(harness.plugin.getPageSyncState("notes", PAGE_ID)?.engine).toBe("markdown");
	});

	it("does not replay an uncertain create on the next modify event after HTTP 500", async () => {
		const requests = mockNotion(request => request.path === "/v1/pages"
			? response({code: "internal_server_error", message: "try later"}, 500) : unexpected(request));
		const file = harness.addFile("Notes/A.md", note("Original"));
		harness.modify(file);
		await harness.tick();
		harness.modify(file, note("Edited"));
		await harness.tick();
		expect(harness.autoSync).toHaveBeenCalledTimes(2);
		expect(requests.filter(request => request.method === "POST")).toHaveLength(1);
		expect(harness.plugin.getPageSyncState("notes", PAGE_ID)).toBeUndefined();
		expect(harness.plugin.settings.syncState.pendingLinks?.[JSON.stringify(["notes", file.path])]).toBeNull();
	});

	it("uploads local attachments when the note is auto-synced", async () => {
		const upload = vi.spyOn(AttachmentUploader.prototype, "uploadFile").mockResolvedValue({id: "auto-image", filename: "image.png"});
		const requests = mockNotion(request => {
			if (request.path.endsWith("/markdown")) return response(markdown("Image"));
			if (request.path.startsWith("/v1/pages")) return response(page());
			if (request.path.endsWith("/children") && request.method === "GET") return response({results: [], has_more: false});			if (request.path.endsWith("/children")) return response({results: [{id: "image-1", type: "image"}]});
			return unexpected(request);
		});
		harness.addFile("Notes/image.png", "image bytes");
		const file = harness.addFile("Notes/A.md", note("![[image.png]]"));
		harness.modify(file);
		await harness.tick();
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		expect(upload).toHaveBeenCalledTimes(1);
		expect(requests.find(request => request.method === "PATCH" && request.path.endsWith("/children"))?.body.children[0].image.file_upload.id).toBe("auto-image");
	});

	it("clears pending timers and removes the event listener on unload", async () => {
		const {requests} = serveMarkdown();
		const file = harness.addFile("Notes/A.md", note("Original"));
		harness.modify(file);
		expect(vi.getTimerCount()).toBe(1);
		harness.plugin.onunload();
		expect(vi.getTimerCount()).toBe(0);
		harness.modify(file, note("After unload"));
		await harness.tick(5000);
		expect(requests).toEqual([]);
		expect(harness.app.vault.offref).toHaveBeenCalled();
	});
});

it.each([
	"> ```md\n> [[private.pdf]]\n> ```",
	"    [[private.pdf]]",
	"$$\n[[private.pdf]]\n$$",
	"%% [[private.pdf]] %%",
])("does not auto-upload examples in code, math or comments: %s", async example => {
	const upload = vi.spyOn(AttachmentUploader.prototype, "uploadFile").mockResolvedValue({id: "private", filename: "private.pdf"});
	let nextId = 0;
	const requests = mockNotion(request => {
		if (request.path.endsWith("/markdown")) return response(markdown(request.body?.insert_content?.content ?? ""));
		if (request.path.startsWith("/v1/pages")) return response(page());
		if (request.path.endsWith("/children") && request.method === "GET") return response({results: [], has_more: false});		if (request.path.endsWith("/children")) return response({results: request.body.children.map(() => ({id: "block-" + ++nextId}))});
		return unexpected(request);
	});
	harness.addFile("Notes/private.pdf", "synthetic");
	const file = harness.addFile("Notes/Example.md", note("Visible\n\n" + example));
	harness.modify(file);
	await harness.tick();
	expect(harness.autoSync).toHaveBeenCalledTimes(1);
	expect(upload).not.toHaveBeenCalled();
	expect(requests.some(request => request.method === "POST")).toBe(true);
	expect(harness.plugin.getPageSyncState("notes", PAGE_ID)).toBeDefined();
});

it("settles 120 bursts over an hour without extra pages or pending timers", async () => {
	const {requests, remote} = serveMarkdown();
	const file = harness.addFile("Notes/Long.md", note("Draft"));
	for (let i = 1; i <= 120; i++) {
		const head = harness.content(file).match(/^---[\s\S]*?\n---\n/)![0];
		for (const suffix of ["a", "b", "c"]) harness.modify(file, `${head}Revision ${i}${suffix}`);
		await harness.tick(30000);
		expect(remote.content).toBe(`Revision ${i}c`);
		if (i % 30 === 0) await harness.plugin.loadSettings();
	}
	expect(harness.autoSync).toHaveBeenCalledTimes(120);
	expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
	expect(requests.filter(r => r.method === "PATCH")).toHaveLength(120);
	expect(vi.getTimerCount()).toBe(0);
}, 30_000);

describe("long-running auto sync", () => {
	const mockUpload = () => vi.spyOn(Upload2Notion.prototype, "sync")
		.mockResolvedValue({response: response(page()), data: page()});

	it("does not reuse a successful upload when another file takes its path", async () => {
		const sync = mockUpload();
		const original = harness.addFile("Notes/Reused.md", note("Same"));
		await harness.plugin.autoSyncFile(original);
		const replacement = harness.addFile(original.path, note("Same"));
		await harness.plugin.autoSyncFile(replacement);
		expect(sync).toHaveBeenCalledTimes(2);
		expect(sync.mock.calls[1][0].nowFile).toBe(replacement);
	});

	it("abandons a read on unload and leaves the next listener's edit queued", async () => {
		const sync = mockUpload();
		const file = harness.addFile("Notes/Restart.md", note("Before"));
		harness.app.vault.read.mockImplementationOnce(async () => {
			harness.plugin.onunload();
			harness.plugin.setupAutoSync();
			harness.modify(file, note("After"));
			return note("Before");
		});
		await harness.plugin.autoSyncFile(file);
		await harness.tick();
		expect(sync).toHaveBeenCalledTimes(1);
		expect(sync.mock.calls[0][0].markdown).toBe(note("After"));
	});

	it("does not start an upload when a pending read completes after unload", async () => {
		const sync = mockUpload();
		const file = harness.addFile("Notes/Closed.md", note("Before"));
		harness.app.vault.read.mockImplementationOnce(async () => {
			harness.plugin.onunload();
			return note("Before");
		});
		await harness.plugin.autoSyncFile(file);
		expect(sync).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("settles a week of background edits and repeated returns without duplicate uploads", async () => {
		const sync = mockUpload();
		const file = harness.addFile("Notes/Week.md", note("Start"));
		for (let hour = 0; hour < 7 * 24; hour++) {
			Object.assign(document, {hidden: true});
			harness.modify(file, note("Draft " + hour));
			harness.modify(file, note("Revision " + hour));
			await harness.tick(3_600_000);
			Object.assign(document, {hidden: false});
			document.dispatchEvent(new Event("visibilitychange"));
			document.dispatchEvent(new Event("visibilitychange"));
			await harness.tick(0);
			expect(sync).toHaveBeenCalledTimes(hour + 1);
			expect(vi.getTimerCount()).toBe(0);
		}
	}, 30_000);

	it("evicts cold notes but keeps recent hits across 24 hours of edit bursts", async () => {
		const sync = mockUpload();
		const hot = harness.addFile("Notes/Hot.md", note("Hot"));
		const cold = harness.addFile("Notes/Cold.md", note("Cold"));
		await harness.plugin.autoSyncFile(hot);
		await harness.plugin.autoSyncFile(cold);
		for (let hour = 0; hour < 24; hour++) {
			for (let i = 0; i < 32; i++) {
				const file = harness.addFile(`Notes/${hour}-${i}.md`, note("Draft"));
				harness.modify(file);
				harness.modify(file, note("Final"));
			}
			harness.modify(hot);
			await harness.tick(3_600_000);
			expect(vi.getTimerCount()).toBe(0);
			expect(sync).toHaveBeenCalledTimes(2 + 32 * (hour + 1));
		}
		await harness.plugin.autoSyncFile(cold);
		expect(sync).toHaveBeenCalledTimes(3 + 32 * 24);
	}, 30_000);

	it("evicts by total content size and never reuses an old hit after a large revision", async () => {
		const sync = mockUpload();
		const a = harness.addFile("A.md", note("a".repeat(1024 * 1024)));
		const b = harness.addFile("B.md", note("b".repeat(1024 * 1024)));
		await harness.plugin.autoSyncFile(a);
		await harness.plugin.autoSyncFile(b);
		await harness.plugin.autoSyncFile(a);
		expect(sync).toHaveBeenCalledTimes(3);
		const original = harness.content(a);
		harness.modify(a, note("c".repeat(2 * 1024 * 1024)));
		await harness.tick();
		harness.modify(a, original);
		await harness.tick();
		expect(sync).toHaveBeenCalledTimes(5);
	});

	it("rechecks an unchanged note when a missing database is configured", async () => {
		const sync = mockUpload();
		const file = harness.addFile("Notes/Targets.md", note("Text").replace("[notes]", "[notes, more]"));
		await harness.plugin.autoSyncFile(file);
		await harness.plugin.addDatabaseDetails({...harness.database, abName: "more"});
		await harness.plugin.autoSyncFile(file);
		expect(sync).toHaveBeenCalledTimes(3);
	});

	it("drops database metadata on removal but keeps it for unrelated settings saves", async () => {
		const load = vi.fn(async () => ({id: harness.database.databaseID}));
		const lookup = () => harness.plugin.loadCachedDatabase(harness.database, false, load);
		await lookup();
		await harness.plugin.saveSettings();
		await lookup();
		expect(load).toHaveBeenCalledTimes(1);
		await harness.plugin.deleteDatabaseDetails(harness.database);
		await harness.plugin.addDatabaseDetails(harness.database);
		await lookup();
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("does not cache a late verification or start the next target after unload", async () => {
		harness.plugin.settings.databaseDetails.more = {...harness.database, abName: "more"};
		const file = harness.addFile("Targets.md", note("Text").replace("[notes]", "[notes, more]"));
		const sync = mockUpload().mockImplementationOnce(async () => {
			harness.plugin.onunload();
			return {response: response(page()), data: page()};
		});
		await harness.plugin.autoSyncFile(file);
		expect(sync).toHaveBeenCalledTimes(1);
		harness.plugin.setupAutoSync();
		await harness.plugin.autoSyncFile(file);
		expect(sync).toHaveBeenCalledTimes(3);
	});
});

describe("resuming a throttled window", () => {
	function visibility(hidden: boolean) {
		Object.assign(document, {hidden});
		document.dispatchEvent(new Event("visibilitychange"));
	}

	it("drops a superseded slow read and uploads only the newest linked revision", async () => {
		const {remote, requests} = serveMarkdown();
		const f = harness.addFile("Notes/Slow.md", note("Initial"));
		await harness.plugin.autoSyncFile(f);
		requests.length = 0;
		visibility(true);
		const read = harness.app.vault.read.mockClear();
		const stale = harness.content(f).replace("Initial", "Stale");
		let complete!: (text: string) => void;
		read.mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; }));
		harness.modify(f, stale);
		await vi.advanceTimersByTimeAsync(2000);
		harness.modify(f, stale.replace("Stale", "Final"));
		vi.setSystemTime(Date.now() + 75000);
		complete(stale);
		await harness.autoSync.mock.results[1].value;
		await vi.advanceTimersByTimeAsync(0);
		await harness.autoSync.mock.results[2].value;
		expect(remote.content).toBe("Final");
		expect(requests.filter(r => r.method === "PATCH")).toHaveLength(1);
		expect(read).toHaveBeenCalledTimes(3);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not upload a file replaced while its read is pending", async () => {
		const {requests} = serveMarkdown();
		const f = harness.addFile("Notes/Replaced.md", note("Previous"));
		visibility(true);
		harness.app.vault.read.mockImplementationOnce(async () => {
			harness.addFile(f.path, note("Replacement"));
			return note("Previous");
		});
		harness.modify(f);
		await harness.tick();
		expect(requests).toEqual([]);
	});

	it.each(["No properties", "---\nautosync-database: [unknown]\n---\nBody"])(
		"does not queue a verification read when no database matches %s", async content => {
			visibility(true);
			const f = harness.addFile("Notes/Skipped.md", content);
			harness.modify(f);
			await harness.tick();
			expect(harness.app.vault.read).toHaveBeenCalledTimes(1);
		},
	);

	it("counts delayed background delivery toward the quiet period, including a later edit", async () => {
		const {remote} = serveMarkdown();
		const f = harness.addFile("Notes/Late.md", note("First"));
		visibility(true);
		f.stat.mtime = Date.now();
		await harness.tick(1200);
		harness.modify(f);
		await harness.tick(300);
		f.stat.mtime = Date.now();
		await harness.tick(200);
		harness.modify(f, note("Last"));
		await harness.tick(1799);
		expect(harness.autoSync).not.toHaveBeenCalled();
		await harness.tick(1);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		expect(remote.content).toBe("Last");
	});

	it("does not wait a second full delay for an overdue background file event", async () => {
		const {requests} = serveMarkdown();
		const f = harness.addFile("Notes/Overdue.md", note("Late"));
		visibility(true);
		f.stat.mtime = Date.now();
		await harness.tick(3869);
		harness.modify(f);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		visibility(false);
		await harness.autoSync.mock.results[0].value;
		await harness.tick(3000);
		expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
	});

	it.each([
		["visible", false, 3000, 2500],
		["before hiding", true, 3000, 4000],
		["old", true, 70_000, 65_000],
		["future", true, 3000, -500],
		["invalid", true, 3000, NaN],
	] as const)("keeps the full delay for %s timestamps", async (_, hidden, elapsed, age) => {
		serveMarkdown();
		const f = harness.addFile("Notes/Fallback.md", note("Body"));
		if (hidden) visibility(true);
		vi.setSystemTime(Date.now() + elapsed);
		f.stat.mtime = Date.now() - age;
		harness.modify(f);
		await harness.tick(1999);
		expect(harness.autoSync).not.toHaveBeenCalled();
		await harness.tick(1);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
	});

	it("does not let an older timestamp advance a newer pending deadline", async () => {
		serveMarkdown();
		const f = harness.addFile("Notes/Order.md", note("First"));
		visibility(true);
		await harness.tick(3000);
		f.stat.mtime = Date.now();
		harness.modify(f);
		await harness.tick(500);
		f.stat.mtime -= 2500;
		harness.modify(f);
		await harness.tick(1499);
		expect(harness.autoSync).not.toHaveBeenCalled();
		await harness.tick(1);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
	});

	it("runs an overdue edit on return exactly once, even if its original timer fires late", async () => {
		const {requests, remote} = serveMarkdown();
		const f = harness.addFile("Notes/Hidden.md", note("First"));
		visibility(true);
		harness.modify(f);
		await harness.tick(500);
		harness.modify(f, note("Latest"));
		// Advance wall time without giving the suspended timer a turn.
		vi.setSystemTime(Date.now() + 60_000);
		visibility(true);
		expect(harness.autoSync).not.toHaveBeenCalled();
		visibility(false);
		visibility(false);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		await harness.autoSync.mock.results[0].value;
		await harness.tick(3000);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		expect(remote.content).toBe("Latest");
		expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps the remaining delay instead of restarting it or sharing early", async () => {
		serveMarkdown();
		const f = harness.addFile("Notes/Recent.md", note("Latest"));
		visibility(true);
		harness.modify(f);
		vi.setSystemTime(Date.now() + 1500);
		visibility(false);
		await harness.tick(499);
		expect(harness.autoSync).not.toHaveBeenCalled();
		await harness.tick(1);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
	});

	it("drops a queued edit when a different note takes its path", async () => {
		const {requests} = serveMarkdown();
		const f = harness.addFile("Notes/Reused.md", note("Previous"));
		visibility(true);
		harness.modify(f);
		harness.addFile(f.path, note("Replacement"));
		vi.setSystemTime(Date.now() + 5000);
		visibility(false);
		await harness.tick(3000);
		expect(harness.autoSync).not.toHaveBeenCalled();
		expect(requests).toEqual([]);
	});

	it("leaves an in-flight create alone across repeated visibility changes", async () => {
		const {requests} = serveMarkdown();
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const read = harness.app.vault.read.getMockImplementation()!;
		harness.app.vault.read.mockImplementationOnce(async file => {
			await gate;
			return read(file);
		});
		const f = harness.addFile("Notes/Busy.md", note("Draft"));
		harness.modify(f);
		await vi.advanceTimersByTimeAsync(2000);
		visibility(true);
		vi.setSystemTime(Date.now() + 5000);
		visibility(false);
		visibility(false);
		release();
		await harness.autoSync.mock.results[0].value;
		await harness.tick(3000);
		expect(harness.autoSync).toHaveBeenCalledTimes(1);
		expect(requests.filter(r => r.method === "POST")).toHaveLength(1);
	});

	it("does not resurrect a cancelled edit when sync is disabled", async () => {
		const {requests} = serveMarkdown();
		visibility(true);
		harness.modify(harness.addFile("Notes/Disabled.md", note("Draft")));
		harness.plugin.settings.autoSync = false;
		harness.plugin.setupAutoSync();
		vi.setSystemTime(Date.now() + 5000);
		visibility(false);
		await harness.tick(3000);
		expect(requests).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});
});

it("distinguishes a slow request from a late timer without logging note or request details", async () => {
	harness.plugin.settings.debugLogging = true;
	const log = vi.spyOn(console, "debug").mockImplementation(() => {});
	const f = harness.addFile("Notes/Private.md", note("Private text"));
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	mockNotion(async r => {
		if (r.method === "POST") {
			await gate;
			return response({code: "internal_server_error", message: "rejected"}, 500);
		}
		return unexpected(r);
	});
	Object.assign(document, {hidden: true});
	harness.modify(f);
	vi.setSystemTime(Date.now() + 7000);
	Object.assign(document, {hidden: false});
	document.dispatchEvent(new Event("visibilitychange"));
	await vi.advanceTimersByTimeAsync(0);
	vi.setSystemTime(Date.now() + 5000);
	release();
	await harness.autoSync.mock.results[0].value;
	expect(log.mock.calls.filter(([label]) => label === "[NotionNext] timing").map(([,data]) => data)).toEqual([
		{stage: "timer", elapsedMs: 5000, startedHidden: true, endedHidden: false},
		{stage: "request", elapsedMs: 5000, startedHidden: false, endedHidden: false},
		{stage: "sync", elapsedMs: 5000, startedHidden: false, endedHidden: false},
	]);
});

it("counts time spent behind a file lock toward the debounce deadline", async () => {
	const {remote, requests} = serveMarkdown();
	const file = harness.addFile("Notes/Locked.md", note("Before"));
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const busy = harness.plugin.withFileLock(file.path, () => gate);
	harness.modify(file, note("While busy"));
	await harness.tick(10_000);
	expect(requests).toEqual([]);
	release();
	await busy;
	expect(harness.autoSync).toHaveBeenCalledTimes(1);
	await harness.autoSync.mock.results[0].value;
	expect(remote.content).toBe("While busy");
	expect(vi.getTimerCount()).toBe(0);
});
