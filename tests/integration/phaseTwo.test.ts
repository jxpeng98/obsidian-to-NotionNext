import {beforeEach, afterEach, it, expect, vi} from "vitest";
import {
	createHarness,
	type Harness,
	serveMarkdown,
	markdown,
	mockNotion,
	page,
	response,
	PAGE_ID,
	DATABASE_ID,
	DATA_SOURCE_ID,
} from "./harness";
import {notionRequest} from "../../src/upload/common/NotionQueue";
import {listSources, readSchema, bindSchema, SchemaMapping} from "../../src/upload/common/NotionSchema";
import {requestUrl} from "../mocks/obsidian";

let h: Harness;
beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	h = await createHarness();
	h.plugin.settings.autoSync = false;
	h.plugin.setupAutoSync();
});
afterEach(() => h.plugin.onunload());
const state = () => h.plugin.getPageSyncState("notes", PAGE_ID);
const linked = (body: string) => "---\nNotionID-notes: " + PAGE_ID + "\n---\n" + body;
const options = (url: string, key = "A", method = "GET") => ({url, method, headers: {Authorization: key}});

it("serializes a connection, coalesces reads and prioritizes manual work", async () => {
	const order: string[] = [];
	let unblock!: () => void;
	const gate = new Promise<void>((resolve) => {
		unblock = resolve;
	});
	requestUrl.mockImplementation(async ({url}) => {
		order.push(url);
		if (url === "hold") await gate;
		return response({});
	});
	const run = (url: string, auto = true, key = "A") => notionRequest(h.plugin, options(url, key), auto);
	const all = [run("hold"), run("hold"), run("background"), run("manual", false), run("other", true, "B")];
	expect(order).toEqual(["hold", "other"]);
	unblock();
	await Promise.all(all);
	expect(order).toEqual(["hold", "other", "manual", "background"]);
});
it("does not deduplicate a GET across a write or retry ambiguous writes", async () => {
	requestUrl.mockResolvedValue(response({}, 503));
	await Promise.all(["GET", "PATCH", "GET"].map((method) => notionRequest(h.plugin, options("page", "A", method))));
	expect(requestUrl).toHaveBeenCalledTimes(3);
});
it("shares the throttle deadline between reads and writes", async () => {
	vi.useFakeTimers();
	requestUrl.mockResolvedValueOnce(response({}, 529, {"retry-after": "2"})).mockResolvedValue(response({}));
	const done = Promise.all([
		notionRequest(h.plugin, options("page")),
		notionRequest(h.plugin, options("file", "A", "POST")),
	]);
	await vi.advanceTimersByTimeAsync(1999);
	expect(requestUrl).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1);
	await done;
	expect(requestUrl).toHaveBeenCalledTimes(3);
});
it("applies a rolling connection budget independently of service throttles", async () => {
	vi.useFakeTimers();
	requestUrl.mockResolvedValue(response({}));
	const done = Promise.all(Array.from({length: 181}, (_, i) => notionRequest(h.plugin, options(String(i)))));
	await vi.advanceTimersByTimeAsync(59999);
	expect(requestUrl).toHaveBeenCalledTimes(180);
	await vi.advanceTimersByTimeAsync(1);
	await done;
	expect(requestUrl).toHaveBeenCalledTimes(181);
});
it("keeps native callouts on the original Markdown page", async () => {
	const {remote, requests} = serveMarkdown();
	const file = h.addFile("One.md", "Head");
	await h.sync(file);
	h.modify(file, linked("Head\n\n> [!warning] Alert\n> Backup"));
	await h.sync(file);
	expect(remote.content).toContain('<callout icon="⚠️" color="yellow_bg">\nAlert\n\nBackup\n</callout>');
	expect(state()?.engine).toBe("markdown");
	expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
});
const before = "North\n\nMiddle\n\nSouth";
const after = "Top\n\nMiddle\n\nBottom";
it.each(["success", "partial", "concurrent", "interrupted", "503", "prefix"])(
	"verifies every changed range: %s",
	async (scenario) => {
		serveMarkdown();
		const file = h.addFile("Edit.md", before);
		await h.sync(file);
		const oldState = state();
		const first = scenario === "prefix" ? "North Pole" : "Top";
		const target = after.replace("Top", first);
		h.modify(file, linked(target));
		let current = before;
		const patches: any[] = [];
		mockNotion((r) => {
			if (!r.path.endsWith("/markdown")) return response(page());
			if (r.method === "GET") return response(markdown(current));
			const updates = r.body.update_content.content_updates;
			patches.push(updates);
			if (patches.length === 1 && scenario !== "success") {
				current = scenario === "concurrent" ? "Top\n\nOther\n\nSouth" : first + "\n\nMiddle\n\nSouth";
				return scenario === "503"
					? response({}, 503)
					: response(markdown(current, {warnings: [{code: "no_match"}]}));
			}
			if (patches.length === 2 && scenario === "interrupted") return response({}, 400);
			for (const item of updates) current = current.replace(item.old_str, item.new_str);
			return response(markdown(current));
		});
		if (scenario === "concurrent") {
			await expect(h.sync(file)).rejects.toThrow(/partial/);
			expect(patches).toHaveLength(1);
			expect(state()).toEqual(oldState);
			return;
		}
		if (scenario === "interrupted") {
			await expect(h.sync(file)).rejects.toThrow();
			await h.plugin.loadSettings();
		}
		await h.sync(file);
		expect(patches[0]).toHaveLength(2);
		for (const patch of patches.slice(1)) expect(patch).toEqual([{old_str: "South", new_str: "Bottom"}]);
		expect(current).toBe(target);
	},
);
it.each([false, true])("splits a large UTF-8 insertion at complete paragraphs (middle=%s)", async (middle) => {
	const {remote, requests} = serveMarkdown();
	const suffix = middle ? "\n\nTail" : "";
	const file = h.addFile("Append.md", "Start" + suffix);
	await h.sync(file);
	const body = "Start\n\n" + Array.from({length: 170}, (_, i) => i + "汉".repeat(1000)).join("\n\n") + suffix;
	h.modify(file, linked(body));
	await h.sync(file);
	expect(remote.content).toBe(body);
	const edits = requests.filter((r) => r.method === "PATCH");
	expect(edits).toHaveLength(3);
	for (const edit of edits) expect(new TextEncoder().encode(JSON.stringify(edit.body)).length).toBeLessThan(490000);
});
const schema = (name = "Title") => ({
	id: DATA_SOURCE_ID,
	parent: {database_id: DATABASE_ID},
	properties: {
		[name]: {type: "title", id: "title"},
		Stage: {id: "s", type: "status", status: {options: [{name: "Draft"}]}},
		Calc: {id: "f", type: "formula"},
		Other: {id: "r", type: "relation", relation: {data_source_id: DATABASE_ID}},
	},
});
it("lists sources, reads options, excludes unsupported fields and follows stable IDs after a rename", async () => {
	let source = schema();
	const req = mockNotion(() => response(source));
	const db = h.database;
	db.format = "custom";
	expect((await listSources(h.plugin, db))[0].id).toBe(DATA_SOURCE_ID);
	const fields = await readSchema(h.plugin, db);
	expect(fields.find((f) => f.name === "Calc")?.readOnly).toBe(true);
	expect(fields.find((f) => f.name === "Other")?.relation).toBe(DATABASE_ID);
	expect(fields.find((f) => f.name === "Stage")?.options).toEqual(["Draft"]);
	bindSchema(db, fields);
	expect(db.customProperties.map((f) => f.customName)).toEqual(["Title", "Stage"]);
	source = schema("New title");
	const mapping = new SchemaMapping(db, await readSchema(h.plugin, db));
	expect(mapping.outgoing({Title: {title: []}})).toEqual({"New title": {title: []}});
	expect(mapping.incoming(source.properties).Title.id).toBe("title");
	expect(req.every((r) => r.method === "GET")).toBe(true);
});
it("sends the right status and title names through the sync entry and blocks changed types before writes", async () => {
	let source = schema();
	mockNotion(() => response(source));
	h.database.format = "custom";
	bindSchema(h.database, await readSchema(h.plugin, h.database));
	source = schema("New name");
	const requests = mockNotion((r) => {
		if (r.path.includes("data_sources")) return response(source);
		if (r.path.endsWith("/markdown")) return response(markdown(r.method === "GET" ? "" : "Body"));
		return response(page());
	});
	const f = h.addFile("Mapped.md", "Body");
	const sync = () => h.sync(f, {dataset: "custom", customValues: {Title: "Hello", Stage: "Draft"}});
	await sync();
	expect(requests.find((r) => r.method === "POST")?.body.properties).toMatchObject({
		"New name": {title: [{text: {content: "Hello"}}]},
		Stage: {status: {name: "Draft"}},
	});
	source.properties.Stage.type = "number";
	requests.length = 0;
	await expect(sync()).rejects.toThrow(/schema/i);
	expect(requests.every((r) => r.method === "GET")).toBe(true);
});
