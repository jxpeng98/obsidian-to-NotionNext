import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {
	createHarness,
	type Harness,
	markdown,
	mockNotion,
	page,
	PAGE_ID,
	response,
	serveMarkdown,
	unexpected,
} from "./harness";
import {AttachmentUploader} from "../../src/upload/common/AttachmentUploader";
import {recoveryHash} from "../../src/upload/sync/RecoveryCheck";
import {markdownToBlocksWithSync} from "@jxpeng98/martian";

let h: Harness;
beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	h = await createHarness();
	h.plugin.settings.autoSync = false;
	h.plugin.setupAutoSync();
});
afterEach(() => h.plugin.onunload());

const title = (name: string) => ({title: [{type: "text", text: {content: name}, plain_text: name}]});
const tags = (name: string) => ({multi_select: [{name, id: "tag", color: "red"}]});
const status = (name: string) => ({select: {name, id: "status"}});
const state = () => h.plugin.getPageSyncState("notes", PAGE_ID);
const linked = (body: string) => "---\nNotionID-notes: " + PAGE_ID + "\n---\n" + body;

it("only patches the changed field after restart, preserving remote status, icon and cover", async () => {
	serveMarkdown();
	const f = h.addFile("Walk.md", "Body");
	await h.sync(f, {dataset: "next", tags: ["A"]});
	await h.plugin.loadSettings();
	const requests = mockNotion((r) =>
		r.path.endsWith("/markdown")
			? response(markdown("Body"))
			: response(
					page({
						properties: {status: status("Published"), tags: tags("A")},
						icon: {type: "emoji", emoji: "🌱"},
					}),
				),
	);
	await h.sync(f, {dataset: "next", tags: ["B"]});
	expect(requests.filter((r) => r.method !== "GET").map((r) => r.body)).toEqual([
		{properties: {tags: {multi_select: [{name: "B"}]}}},
	]);
});

it("refuses diverging changes before writing the body and accepts convergence", async () => {
	serveMarkdown();
	const f = h.addFile("Walk.md", "Body");
	await h.sync(f, {dataset: "next", stats: "Draft"});
	const saved = structuredClone(state());
	const requests = mockNotion((r) =>
		r.path.endsWith("/markdown")
			? response(markdown("Body"))
			: response(page({properties: {status: status("Published")}})),
	);
	h.modify(f, linked("Changed"));
	await expect(h.sync(f, {dataset: "next", stats: "Review"})).rejects.toThrow(/status/);
	expect(state()).toEqual(saved);
	h.modify(f, linked("Body"));
	await h.sync(f, {dataset: "next", stats: "Published"});
	expect(requests.every((r) => r.method === "GET")).toBe(true);
});

it("keeps an unverified non-empty new page and durable link instead of trashing or recreating it", async () => {
	const req = mockNotion((r) =>
		r.path.endsWith("/markdown") ? response(markdown("Other editor")) : response(page()),
	);
	const f = h.addFile("Walk.md", "Body");
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	await h.plugin.loadSettings();
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(req.filter((r) => r.method !== "GET").map((r) => r.method)).toEqual(["POST"]);
});

it.each(["valid", "wrong source", "wrong title", "already populated", "inaccessible"])(
	"checks a committed 503 create without replay: %s",
	async (fault) => {
		const req = mockNotion((r) => {
			if (r.method === "POST")
				return response({code: "service_unavailable", additional_data: {committed_resource_id: PAGE_ID}}, 503);
			if (r.path.endsWith(PAGE_ID) && r.method === "GET") {
				if (fault === "inaccessible") return response({code: "object_not_found"}, 404);
				return response(
					page({
						properties: {title: title(fault === "wrong title" ? "Other" : "Walk")},
						...(fault === "wrong source" ? {parent: {type: "page_id"}} : {}),
					}),
				);
			}
			if (r.path.endsWith("/markdown"))
				return response(
					markdown(r.method === "PATCH" ? "Body" : fault === "already populated" ? "Remote" : ""),
				);
			return unexpected(r);
		});
		const f = h.addFile("Walk.md", "Body");
		if (fault === "valid") {
			await h.sync(f);
			expect(h.content(f)).toContain(PAGE_ID);
			expect(state()?.engine).toBe("markdown");
		} else {
			await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
			await h.plugin.loadSettings();
			await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
			expect(req.some((r) => r.method === "PATCH")).toBe(false);
		}
		expect(req.filter((r) => r.method === "POST")).toHaveLength(1);
	},
);

it.each(["unsupported_tag", "future_warning", "normalized_content", "silent loss", "wrong page"])(
	"does not acknowledge an unverified edit: %s",
	async (fault) => {
		serveMarkdown();
		const f = h.addFile("Walk.md", "Original");
		await h.sync(f);
		const first = structuredClone(state());
		h.modify(f, linked("Changed"));
		mockNotion((r) => {
			if (r.path.endsWith(PAGE_ID)) return response(page());
			if (r.method === "GET") return response(markdown("Original"));
			if (fault === "wrong page") return response(markdown("Changed", {id: "different"}));
			return response(
				markdown(
					fault === "future_warning" ? "Changed" : "Original",
					fault === "silent loss" ? {} : {warnings: [{code: fault, message: "ignored"}]},
				),
			);
		});
		await expect(h.sync(f)).rejects.toThrow();
		expect(state()).toEqual(first);
	},
);

it("verifies a Markdown 503 by reading the saved body without repeating the PATCH", async () => {
	serveMarkdown();
	const f = h.addFile("Walk.md", "Original");
	await h.sync(f);
	h.modify(f, linked("**Changed**"));
	let applied = false;
	const req = mockNotion((r) => {
		if (r.path.endsWith(PAGE_ID)) return response(page());
		if (r.method === "GET") return response(markdown(applied ? "<b>Changed</b>" : "Original"));
		applied = true;
		return response({code: "service_unavailable"}, 503);
	});
	await h.sync(f);
	await h.sync(f);
	expect(req.filter((r) => r.method === "PATCH")).toHaveLength(1);
});

it("does not confuse empty API table defaults with real merges or changed cells", () => {
	const block: any = markdownToBlocksWithSync("|A|B|\n|---|---|\n|1|2|", {sync: {identityVersion: 2}}).blocks[0];
	const remote = structuredClone(block);
	Object.assign(remote.table, {merged_cells: [], has_row_header: false});
	expect(recoveryHash(remote)).toBe(recoveryHash(block));
	remote.table.merged_cells = [{row: 0, column: 0, row_span: 1, column_span: 2}];
	expect(recoveryHash(remote)).not.toBe(recoveryHash(block));
	remote.table.merged_cells = [];
	remote.table.children[1].table_row.cells[0] = [];
	expect(recoveryHash(remote)).not.toBe(recoveryHash(block));
});

it.each([true, false])("verifies a 503 property update by its actual value (saved: %s)", async (committed) => {
	serveMarkdown();
	const file = h.addFile("Walk.md", "Body");
	await h.sync(file);
	const previous = structuredClone(state());
	let attempted = false;
	const req = mockNotion((r) => {
		if (r.path.endsWith("/markdown")) return response(markdown("Body"));
		if (r.method === "PATCH") {
			attempted = true;
			return response({code: "service_unavailable"}, 503);
		}
		return response(page({properties: {title: title(attempted && committed ? "New" : "Walk")}}));
	});
	if (committed) {
		await h.sync(file, {title: "New"});
		await h.sync(file, {title: "New"});
		expect(state()?.propertyHash).not.toBe(previous?.propertyHash);
	} else {
		await expect(h.sync(file, {title: "New"})).rejects.toThrow();
		expect(state()?.propertyHash).toBe(previous?.propertyHash);
	}
	expect(req.filter((r) => r.method !== "GET")).toHaveLength(1);
});

it("rechecks metadata after writing the body and protects a concurrent rename", async () => {
	serveMarkdown();
	const file = h.addFile("Walk.md", "Body");
	await h.sync(file);
	h.modify(file, linked("Edited"));
	const old = structuredClone(state());
	let body = "Body";
	const req = mockNotion((r) => {
		if (r.path.endsWith(PAGE_ID))
			return response(page({properties: {title: title(body === "Body" ? "Walk" : "Remote")}}));
		if (r.method === "PATCH") body = "Edited";
		return response(markdown(body));
	});
	await expect(h.sync(file, {title: "Local"})).rejects.toThrow(/title/);
	expect(req.filter((r) => r.method === "PATCH").map((r) => r.path)).toEqual(["/v1/pages/" + PAGE_ID + "/markdown"]);
	expect(state()?.propertyHash).toEqual(old?.propertyHash);
	expect(state()?.markdown).not.toEqual(old?.markdown);
});

it.each([200, 503])("guards initial block upload against foreign content after HTTP %i", async (statusCode) => {
	const f = h.addFile("Walk.md", "> [!note]- hello");
	const req = mockNotion((r) => {
		if (r.method === "POST")
			return statusCode === 200
				? response(page())
				: response({additional_data: {committed_resource_id: PAGE_ID}}, 503);
		if (r.path.endsWith(PAGE_ID)) return response(page({properties: {title: title("Walk")}}));
		if (r.path.endsWith("/children")) return response({results: [{id: "foreign"}], has_more: false});
		return unexpected(r);
	});
	await expect(h.sync(f)).rejects.toThrow(PAGE_ID);
	expect(req.filter((r) => r.method !== "GET").map((r) => r.method)).toEqual(["POST"]);
});

it("rejects an uncertain Markdown 503 when readback differs", async () => {
	serveMarkdown();
	const file = h.addFile("Walk.md", "Body");
	await h.sync(file);
	h.modify(file, linked("Edited"));
	const old = structuredClone(state());
	const req = mockNotion((r) =>
		r.path.endsWith(PAGE_ID)
			? response(page())
			: r.method === "GET"
				? response(markdown("Body"))
				: response({code: "service_unavailable"}, 503),
	);
	await expect(h.sync(file)).rejects.toThrow();
	expect(state()).toEqual(old);
	expect(req.filter((r) => r.method === "PATCH")).toHaveLength(1);
});

it.each(["session", "send", "confirmed", "throttled"])("avoids blind attachment retries at %s", async (fault) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const f = h.addFile("A.png", "abc");
	Object.assign(h.app.vault, {readBinary: async () => new ArrayBuffer(3)});
	const uploader = new AttachmentUploader(h.plugin, h.database);
	let sessionAttempts = 0;
	const req = mockNotion((r) => {
		if (r.path.endsWith("/users/me")) return response({});
		if (r.path.endsWith("/file_uploads")) {
			sessionAttempts++;
			if (fault === "session") return response({}, 503);
			if (fault === "throttled" && sessionAttempts === 1)
				return response({additional_data: {retry_after: "0"}}, 529);
			return response({id: "file-upload", status: "pending"});
		}
		if (r.path.endsWith("/send")) return response({}, fault === "throttled" ? 200 : 503);
		return response({id: "file-upload", status: fault === "send" ? "pending" : "uploaded"});
	});
	if (fault === "confirmed" || fault === "throttled")
		await expect(uploader.uploadFile(f)).resolves.toMatchObject({id: "file-upload"});
	else await expect(uploader.uploadFile(f)).rejects.toThrow(/503/);
	expect(sessionAttempts).toBe(fault === "throttled" ? 2 : 1);
	expect(req.filter((r) => r.path.endsWith("/send"))).toHaveLength(fault === "session" ? 0 : 1);
});
