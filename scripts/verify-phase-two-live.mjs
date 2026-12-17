// Opt in explicitly. Each scenario owns one new synthetic page and may
// address only its own blocks, uploads and the configured data source.
import {markdownBody, markdownFrontmatter} from "../src/utils/frontmatter";
import {it, vi} from "vitest";
import assert from "node:assert/strict";
import {createHarness, response} from "../tests/integration/harness";
import {requestUrl} from "../tests/mocks/obsidian";
import {NOTION_API_VERSION} from "../src/upload/common/notionApi";
import {notionRequest} from "../src/upload/common/NotionQueue";

const base = "https://api.notion.com/v1/";
const token = process.env.NOTION_API_KEY;
const target = process.env.NOTION_TEST_DATA_SOURCE_ID;
const auth = {Authorization: "Bearer " + token, "Notion-Version": NOTION_API_VERSION};

async function http(path, method = "GET", body, contentType = "application/json") {
	const result = await fetch(base + path, {
		method,
		body,
		headers: {...auth, "Content-Type": contentType},
		redirect: "error",
		signal: AbortSignal.timeout(45000),
	});
	const data = await result.json();
	return response(data, result.status, Object.fromEntries(result.headers));
}

async function read(path) {
	const result = await http(path);
	assert.equal(result.status, 200, "GET " + path.split("/")[0] + " returned " + result.status);
	return result.json;
}

async function source() {
	assert.ok(token && target);
	assert.match(target, /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i);
	const probe = await http("data_sources/" + target);
	if (probe.status === 200) return probe.json;
	assert.equal(probe.status, 404);
	const db = await read("databases/" + target);
	assert.equal(db.data_sources.length, 1);
	return read("data_sources/" + db.data_sources[0].id);
}

function probe(name, test) {
	it(
		name,
		async () => {
			assert.equal(process.env.NOTION_PHASE_TWO_LIVE, "1");
			vi.stubGlobal("window", {localStorage: {getItem: () => "en"}, navigator: {language: "en"}, setTimeout});
			vi.stubGlobal("document", Object.assign(new EventTarget(), {hidden: false}));
			const quiet = ["log", "debug", "error", "warn"].map((k) =>
				vi.spyOn(console, k).mockImplementation(() => {}),
			);
			const src = await source();
			const dbId = src.parent.database_id;
			const title = Object.keys(src.properties).find((n) => src.properties[n].type === "title");
			assert.ok(title && dbId && src.id);
			const unique = "P1 " + name + " " + crypto.randomUUID();
			const h = await createHarness();
			h.plugin.settings.autoSync = false;
			h.plugin.setupAutoSync();
			Object.assign(h.database, {
				databaseID: dbId,
				dataSourceID: src.id,
				notionAPI: token,
				customTitleButton: true,
				customTitleName: title,
			});
			const uploads = new Set(),
				blocks = new Set();
			let id;
			const events = [];
			const hooks = {};
			const verifyPage = async () => {
				const page = await read("pages/" + id);
				assert.equal(page.parent.data_source_id, src.id);
				assert.equal(page.properties[title].title.map((t) => t.plain_text).join(""), unique);
				assert.equal(page.id, id);
				return page;
			};
			const children = async () => {
				const all = [];
				let cursor;
				do {
					const data = await read(
						"blocks/" +
							id +
							"/children?page_size=100" +
							(cursor ? "&start_cursor=" + encodeURIComponent(cursor) : ""),
					);
					all.push(...data.results);
					cursor = data.has_more ? data.next_cursor : undefined;
				} while (cursor);
				return all;
			};
			requestUrl.mockImplementation(async (options) => {
				const u = new URL(options.url);
				assert.ok(u.href.startsWith(base) && options.headers.Authorization === auth.Authorization);
				assert.equal(options.headers["Notion-Version"], NOTION_API_VERSION);
				const path = u.pathname.slice(4);
				const method = options.method;
				const json = typeof options.body === "string" ? JSON.parse(options.body) : undefined;
				const ownedBlock = path.startsWith("blocks/") && blocks.has(path.slice(7));
				const send =
					method === "POST" &&
					path.startsWith("file_uploads/") &&
					path.endsWith("/send") &&
					uploads.has(path.split("/")[1]);
				if (method === "GET") {
					assert.ok(
						path === "databases/" + dbId ||
							path === "data_sources/" + src.id ||
							path === "users/me" ||
							(id &&
								(path === "pages/" + id ||
									path === "pages/" + id + "/markdown" ||
									path === "blocks/" + id + "/children" ||
									ownedBlock ||
									(path.startsWith("file_uploads/") && uploads.has(path.slice(13))))),
					);
				} else if (method === "POST" && path === "pages") {
					assert.ok(
						!id &&
							json.parent.data_source_id === src.id &&
							json.properties[title].title[0].text.content === unique,
					);
				} else if (method === "POST" && path === "file_uploads") {
					assert.ok(id && json.mode === "single_part" && /^probe[12]\.svg$/.test(json.filename));
				} else if (send) {
					assert.equal(path, "file_uploads/" + path.split("/")[1] + "/send");
					assert.ok(options.body.byteLength < 4096);
				} else {
					assert.ok(
						id &&
							!json?.in_trash &&
							((method === "PATCH" &&
								(path === "pages/" + id + "/markdown" ||
									path === "blocks/" + id + "/children" ||
									ownedBlock)) ||
								(method === "DELETE" && ownedBlock)),
					);
				}
				const event = {
					method,
					resource: path.split("/")[0],
					op: json?.type,
					updates: json?.update_content?.content_updates?.length,
					count: json?.children?.length,
					send,
				};
				events.push(event);
				hooks.before?.(event, json);
				const body = json ? JSON.stringify(json) : options.body;
				event.bytes = typeof body === "string" ? Buffer.byteLength(body) : body?.byteLength;
				if (json) assert.ok(event.bytes <= 500000);
				const result = await http(path + u.search, method, body, options.headers["Content-Type"]);
				const d = result.json;
				if (result.status >= 200 && result.status < 300) {
					if (method === "POST" && path === "pages") {
						id = d.id;
						await verifyPage();
					}
					if (method === "POST" && path === "file_uploads") uploads.add(d.id);
					if (path === "blocks/" + id + "/children" && method === "PATCH")
						for (const block of d.results) blocks.add(block.id);
				} else console.info("Response", method, event.resource, result.status, d.code);
				event.warnings = d.warnings?.map((w) => w.code);
				event.position = json?.insert_content?.position?.type;
				return result;
			});
			try {
				const file = h.addFile("Notes/" + unique + ".md", "");
				const set = (body) =>
					h.modify(
						file,
						(id ? "---\nautosync-database: [notes]\nNotionID-notes: " + id + "\n---\n" : "") + body,
					);
				const sync = async (body) => {
					set(body);
					const result = await h.sync(file);
					assert.equal(result.response.status, 200);
					assert.ok(id && h.content(file).includes(id));
				};
				await test({
					h,
					file,
					sync,
					events,
					hooks,
					children,
					verifyPage,
					uploads,
					state: () => h.plugin.getPageSyncState("notes", id),
					markdown: () => read("pages/" + id + "/markdown?markdown_version=v2"),
					pageUrl: () => base + "pages/" + id,
				});
				assert.equal(events.filter((e) => e.method === "POST" && e.resource === "pages").length, 1);
				assert.equal((await verifyPage()).in_trash, false);
			} finally {
				try {
					h.plugin.onunload();
				} finally {
					for (const spy of quiet) spy.mockRestore();
					if (id) {
						const page = await verifyPage();
						if (!page.in_trash) await http("pages/" + id, "PATCH", JSON.stringify({in_trash: true}));
						assert.equal((await verifyPage()).in_trash, true);
						console.info(name, "verified in trash");
					}
				}
			}
		},
		240000,
	);
}

// Keep the frontmatter that the plugin actually wrote, including across reload.
// No synthetic page ID is added to the note after creation.
probe("revisions", async ({h, file, sync, events, state, children, markdown, verifyPage}) => {
	const start = "第一段\n\n重复内容\n\n中间锚点\n\n重复内容\n\n最后一段";
	await sync(start);
	const id = (await verifyPage()).id;
	const initial = await children();
	assert.equal(initial.length, 5);
	const writes = () => events.filter((event) => event.method !== "GET").length;
	const check = async (expected) => {
		const remote = await markdown();
		assert.equal(remote.id, id);
		assert.equal(remote.truncated, false);
		assert.equal(remote.markdown, expected);
		assert.equal(state().pageId, id);
		assert.equal(markdownFrontmatter(h.content(file))["NotionID-notes"], id);
		assert.equal(markdownBody(h.content(file)), expected);
	};
	const edit = async (from, to) => {
		const text = h.content(file);
		assert.equal(markdownBody(text), from);
		h.modify(file, text.slice(0, -from.length) + to);
		await h.sync(file);
		await check(to);
	};
	await check(start);
	await h.plugin.saveSettings();
	await h.plugin.loadSettings();
	const unchanged = writes();
	await h.sync(file);
	assert.equal(writes(), unchanged);
	const revised = start.replace("重复内容\n\n最后一段", "第二处已改 🌲\n\n最后一段");
	await edit(start, revised);
	const next = revised.replace("第一段", "开头已改").replace("最后一段", "结尾已改");
	await edit(revised, next);
	const extra = next.replace("中间锚点", "新增内容\n\n中间锚点");
	await edit(next, extra);
	const rows = await children();
	assert.equal(rows.length, 6);
	assert.deepEqual(rows.filter((_, i) => i !== 2).map((b) => b.id), initial.map((b) => b.id));
	console.info("Reload, unchanged note, duplicate text, two edits, insertion and 5 original IDs verified");

	// A separate writer changes only this page. Verify the parent and title immediately before writing.
	assert.equal((await verifyPage()).in_trash, false);
	const path = "pages/" + id + "/markdown";
	const changed = await http(path, "PATCH", JSON.stringify({
		markdown_version: "v2",
		type: "update_content",
		update_content: {content_updates: [{old_str: "中间锚点", new_str: "远端修改"}]},
	}));
	assert.equal(changed.status, 200);
	const other = extra.replace("中间锚点", "远端修改");
	assert.equal((await markdown()).markdown, other);
	const baseline = structuredClone(state());
	const beforeConflict = writes();
	const draft = extra.replace("中间锚点", "本地草稿");
	h.modify(file, h.content(file).replace("中间锚点", "本地草稿"));
	await assert.rejects(h.sync(file), /Notion page changed|Notion has newer edits/);
	assert.equal(writes(), beforeConflict);
	assert.deepEqual(state(), baseline);
	assert.equal(markdownBody(h.content(file)), draft);
	assert.equal((await markdown()).markdown, other);
	await edit(draft, other);
	assert.equal(writes(), beforeConflict);
	const final = other + "\n\n恢复后追加";
	await edit(other, final);
	const finalRows = await children();
	assert.equal(finalRows.length, 7);
	assert.deepEqual(finalRows.slice(0, 6).map((b) => b.id), rows.map((b) => b.id));
	assert(!events.some((e) => e.method === "DELETE" || e.op === "replace_content"));
	console.info("Conflict refused without writes, remote adopted, append verified with all 6 IDs intact");
});

probe("ranges", async ({h, sync, hooks, events, children, markdown, pageUrl}) => {
	await sync("North\n\nMiddle\n\nSouth");
	const ids = (await children()).map((b) => b.id);
	const n = events.length;
	const get = {url: pageUrl(), headers: auth, method: "GET"};
	await Promise.all([notionRequest(h.plugin, get), notionRequest(h.plugin, get)]);
	assert.equal(events.length - n, 1);
	// Deliberately miss only one search on the wire. Notion itself must report
	// partial success. The plugin must read back and complete just that range.
	let injected = false;
	hooks.before = (event, json) => {
		if (!injected && event.updates === 2) {
			injected = true;
			json.update_content.content_updates[1].old_str = "absent " + crypto.randomUUID();
		}
	};
	const target = "North Pole\n\nMiddle\n\nBottom";
	await sync(target);
	const edits = events.filter((e) => e.updates);
	assert.deepEqual(
		edits.map((e) => e.updates),
		[2, 1],
	);
	assert.ok(edits[0].warnings.includes("no_match"));
	assert.equal((await markdown()).markdown, target);
	assert.deepEqual(
		(await children()).map((b) => b.id),
		ids,
	);
	console.info(
		"Two concurrent reads shared one GET. Real no_match recovered with one update. Retained IDs",
		ids.length,
	);
	const more = Array.from({length: 156}, (_, i) => "Line " + i + " " + "山".repeat(1000)).join("\n\n");
	const final = target + "\n\n" + more;
	const from = events.length;
	await sync(final);
	const inserts = events.slice(from).filter((e) => e.op === "insert_content");
	assert.equal(inserts.length, 2);
	const saved = await markdown();
	assert.equal(saved.truncated, false);
	assert.ok(saved.markdown === final, "Segmented append mismatch");
	assert.deepEqual(
		(await children()).slice(0, 3).map((b) => b.id),
		ids,
	);
	console.info(
		"Markdown bytes",
		Buffer.byteLength(final),
		"PATCH bytes",
		inserts.map((e) => e.bytes),
	);
	const start = events.length;
	const added = more.replaceAll("山", "林").replaceAll("Line ", "Inserted ");
	const middle = final.replace("Middle", added + "\n\nMiddle");
	await sync(middle);
	const patches = events.slice(start).filter((e) => e.method === "PATCH");
	assert.deepEqual(
		patches.map((e) => e.position),
		["before_content", "before_content"],
	);
	const complete = await markdown();
	assert.ok(!complete.truncated && complete.markdown === middle, "Segmented middle insertion mismatch");
	const rows = await children();
	assert.deepEqual([rows[0].id, rows[157].id, rows[158].id], ids);
	console.info(
		"Middle insert verified",
		rows.length,
		"paragraphs",
		Buffer.byteLength(middle),
		"bytes",
		patches.map((e) => e.bytes),
	);
});

probe("blocks", async ({sync, children, state, events}) => {
	const text = Array.from({length: 125}, (_, i) => "Block " + i + " " + "水".repeat(1300));
	await sync(text.join("\n\n"));
	assert.equal(state().engine, "blocks");
	const first = await children();
	const batches = events.filter((e) => e.count);
	assert.ok(batches.length > 1 && batches.every((e) => e.count <= 100));
	const plain = (b) => b.paragraph.rich_text.map((t) => t.plain_text).join("");
	assert.ok(first.length === text.length && first.every((b, i) => plain(b) === text[i]));
	console.info(
		"Ordered blocks",
		first.length,
		"batch sizes",
		batches.map((e) => [e.count, e.bytes]),
	);
	text[102] = "Revised block";
	await sync(text.join("\n\n"));
	const revised = await children();
	assert.ok(revised.length === first.length && revised.every((b, i) => plain(b) === text[i] && b.id === first[i].id));
	console.info("Retained block IDs on second sync", revised.length);
});

probe("assets", async ({h, file, sync, state, children, uploads, events}) => {
	const one = h.addFile("Notes/probe1.svg", "");
	const two = h.addFile("Notes/probe2.svg", "");
	const icon = (color) =>
		new TextEncoder().encode(
			'<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="' +
				color +
				'"/></svg>',
		);
	const original = icon("#009933"),
		changed = icon("#990033");
	let bytes = original;
	one.stat.size = two.stat.size = original.byteLength;
	one.stat.mtime = two.stat.mtime = 100;
	h.app.vault.readBinary = async (f) => (f === one ? original : bytes).slice().buffer;
	await sync("Assets\n\n![[probe1.svg]]");
	assert.equal(uploads.size, 1);
	await sync("Assets\n\n![[probe1.svg]]\n\n![[probe2.svg]]");
	const before = await children();
	assert.equal(before.filter((b) => b.type === "image").length, 2);
	assert.equal(uploads.size, 1);
	assert.deepEqual(state().attachmentPaths, [one.path, two.path]);
	// Notion may return identical edit timestamps for consecutive changes.
	// Compare the hosted file bytes, without sending any integration headers.
	async function checkImage(block, expected) {
		assert.equal(block.type, "image");
		assert.equal(block.image.type, "file");
		const url = new URL(block.image.file.url);
		assert.ok(
			url.protocol === "https:" && /\.(amazonaws\.com|notion\.so|notion-static\.com)$/.test(url.hostname),
			"Unknown file host",
		);
		const data = await fetch(url, {redirect: "error", signal: AbortSignal.timeout(15000)}).catch(() => null);
		assert.ok(data?.ok, "Could not read hosted synthetic image");
		const actual = new Uint8Array(await data.arrayBuffer());
		assert.deepEqual(actual, expected);
	}
	await checkImage(before[1], original);
	await checkImage(before[2], original);
	const cachedCount = Object.keys(h.plugin.settings.syncState.attachmentUploads).length;
	assert.equal(cachedCount, 1);
	// The harness persists plugin data in memory only.
	await h.plugin.saveSettings();
	await h.plugin.loadSettings();
	assert.deepEqual(state().attachmentPaths, [one.path, two.path]);
	h.plugin.settings.autoSync = true;
	h.plugin.settings.autoSyncDelay = 0.1;
	h.plugin.setupAutoSync();
	bytes = changed;
	h.modify(two);
	for (let i = 0; i < 100 && !h.autoSync.mock.calls.length; i++)
		await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(h.autoSync.mock.calls.length, 1);
	assert.ok(h.autoSync.mock.calls[0][0] === file);
	await h.autoSync.mock.results[0].value;
	const after = await children();
	assert.equal(uploads.size, 2);
	assert.equal(events.filter((e) => e.send).length, 2);
	assert.equal(Object.keys(h.plugin.settings.syncState.attachmentUploads).length, 2);
	assert.deepEqual(
		after.map((b) => b.id),
		before.map((b) => b.id),
	);
	assert.equal(after[2].type, "image");
	await checkImage(after[1], original);
	await checkImage(after[2], changed);
	console.info("Both original and modified hosted SVG files verified byte-for-byte");
	console.info(
		"Cross-path reuse and equal-size automatic replacement confirmed",
		uploads.size,
		"sends, stable IDs",
		after.length,
	);
});
