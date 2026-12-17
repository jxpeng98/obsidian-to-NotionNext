import {bindSchema, readSchema} from "../src/upload/common/NotionSchema";
import {vi, it} from "vitest";
import {createHarness, response} from "../tests/integration/harness";
import {requestUrl} from "../tests/mocks/obsidian";
import {recoveryHash} from "../src/upload/sync/RecoveryCheck";
import {markdownToBlocksWithSync} from "@jxpeng98/martian";
import assert from "node:assert/strict";
it("verifies linked edits on the disposable test page", async () => {
	vi.stubGlobal("window", {localStorage: {getItem: () => "en"}, navigator: {language: "en"}, setTimeout});
	vi.stubGlobal("document", Object.assign(new EventTarget(), {hidden: false}));
	vi.spyOn(console, "log").mockImplementation(() => {});
	const key = process.env.NOTION_API_KEY;
	const target = process.env.NOTION_TEST_DATA_SOURCE_ID;
	assert.ok(key && target, "Set NOTION_API_KEY and NOTION_TEST_DATA_SOURCE_ID for an isolated test database.");
	assert.match(target, /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i);
	async function api(path, method = "GET", body) {
		const response = await fetch("https://api.notion.com/v1/" + path, {
			method,
			headers: {
				Authorization: "Bearer " + key,
				"Notion-Version": "2026-12-01",
				"Content-Type": "application/json",
			},
			body: body ? JSON.stringify(body) : undefined,
		});
		const d = await response.json();
		if (!response.ok)
			throw Object.assign(new Error(method + " " + path.split("/")[0] + " " + response.status + " " + d.code), {
				status: response.status,
			});
		return d;
	}
	let db, src;
	try {
		src = await api("data_sources/" + target);
	} catch (e) {
		if (e.status !== 404) throw e;
		db = await api("databases/" + target);
		assert.equal(db.data_sources.length, 1);
		src = await api("data_sources/" + db.data_sources[0].id);
	}
	db ??= await api("databases/" + src.parent.database_id);
	const title = Object.keys(src.properties).find((p) => src.properties[p].type === "title");
	const unique = "Sync synthetic " + crypto.randomUUID();
	async function cleanup(id) {
		const p = await api("pages/" + id);
		assert.equal(p.parent.data_source_id, src.id);
		assert.equal(p.properties[title].title[0].plain_text, unique);
		await api("pages/" + id, "PATCH", {in_trash: true});
		assert.equal((await api("pages/" + id)).in_trash, true);
		console.info("Verified synthetic page in trash");
	}

	const h = await createHarness();
	h.plugin.settings.autoSync = false;
	h.plugin.setupAutoSync();
	const rich = Object.keys(src.properties).find((p) => src.properties[p].type === "rich_text");
	const date = Object.keys(src.properties).find((p) => src.properties[p].type === "date");
	assert.ok(title && rich && date);
	Object.assign(h.database, {
		format: "custom",
		notionAPI: key,
		databaseID: db.id,
		dataSourceID: src.id,
		customProperties: [
			{customName: title, customType: "title"},
			{customName: rich, customType: "rich_text"},
			{customName: date, customType: "date"},
		],
	});
	let id,
		creates = 0,
		edits = 0;

	requestUrl.mockImplementation(async (o) => {
		const u = new URL(o.url),
			path = u.pathname.slice(4) + u.search;
		const body = o.body ? JSON.parse(o.body) : undefined;
		assert.equal(u.origin, "https://api.notion.com");
		assert.equal(o.headers["Notion-Version"], "2026-12-01");
		if (o.method === "POST") {
			assert.ok(
				!id &&
					path === "pages" &&
					body.parent.data_source_id === src.id &&
					body.properties[title].title[0].text.content === unique,
			);
			// Simulate a lost acknowledgement only after Notion has committed the real write.
			const p = await api(path, "POST", body);
			id = p.id;
			creates++;
			return response({code: "service_unavailable", additional_data: {committed_resource_id: id}}, 503);
		}
		assert.ok(
			o.method === "GET" ||
				(id &&
					o.method === "PATCH" &&
					!body.in_trash &&
					(path === "pages/" + id || path === "pages/" + id + "/markdown")),
		);
		const result = await api(path, o.method, body);
		if (o.method === "PATCH" && path.endsWith("/markdown") && ++edits === 2)
			return response({code: "service_unavailable"}, 503);
		return response(result);
	});
	bindSchema(h.database, await readSchema(h.plugin, h.database));
	const read = async () => api("pages/" + id + "/markdown?markdown_version=v2");
	const children = async () => (await api("blocks/" + id + "/children")).results;
	const initial =
		"# Trip\n\n**Bold** _italic_ ~~del~~ `x` [site](https://example.com) and $x^2$\n\n- A\n\t- B\n\n$$\n    -  x\n$$\n\n````md\n```\n    -   x\n```\n````\n\n|甲|乙|\n|---|---|\n|1|2|\n\nLine\\\nBreak\n\n---\n\n> quoted\n\nLast";
	const f = h.addFile("Notes/Walk.md", initial);
	const sync = (day = "2026-12-15", note = "Draft") =>
		h.sync(f, {dataset: "custom", customValues: {[title]: unique, [date]: day, [rich]: note}});
	try {
		await sync();
		assert.ok(h.content(f).includes(id));
		assert.equal(creates, 1);
		const list = await children();
		const table = list.find((b) => b.type === "table");
		table.table.children = (await api("blocks/" + table.id + "/children")).results;
		const local = markdownToBlocksWithSync("|甲|乙|\n|---|---|\n|1|2|", {sync: {identityVersion: 2}}).blocks[0];
		assert.equal(recoveryHash(table), recoveryHash(local));
		console.info("503 create readback, literal formatting and live table hashes passed");
		h.modify(f, h.content(f).replace("Last", "Revised"));
		await sync();
		assert.ok((await read()).markdown.endsWith("Revised"));
		assert.deepEqual(
			(await children()).map((b) => b.id),
			list.map((b) => b.id),
		);
		console.info("503 markdown readback and original block IDs verified", list.length);
		await api("pages/" + id, "PATCH", {properties: {[rich]: {rich_text: [{text: {content: "Published"}}]}}});
		await sync("2026-12-16");
		const changed = await api("pages/" + id);
		assert.equal(changed.properties[rich].rich_text[0].plain_text, "Published");
		assert.equal(changed.properties[date].date.start, "2026-12-16");
		await assert.rejects(sync("2026-12-16", "Review"), /conflicts with local edits/);
		assert.equal(creates, 1);
		assert.equal(edits, 2);
		assert.equal((await api("pages/" + id)).properties[rich].rich_text[0].plain_text, "Published");
		console.info("Remote field preserved, independent field updated and conflicting change refused");
		h.modify(
			f,
			h.content(f) + "\n\n> [!tip] Safety\n> Save a copy.\n\nFirst marker\n\nUntouched middle\n\nLast marker",
		);
		await sync("2026-12-16");
		const inserted = await children();
		assert.ok(inserted.some((b) => b.type === "callout"));
		const middle = inserted.find((b) => b.paragraph?.rich_text?.[0]?.plain_text === "Untouched middle");
		assert.ok(middle);
		h.modify(f, h.content(f).replace("First marker", "First edit").replace("Last marker", "Last edit"));
		await sync("2026-12-16");
		const body = (await read()).markdown;
		assert.ok(body.includes("First edit") && body.includes("Last edit"));
		assert.ok((await children()).some((b) => b.id === middle.id));
		assert.equal(creates, 1);
		assert.equal(edits, 4);
		console.info("Callout, disjoint edits, unchanged middle ID and schema verified");
	} finally {
		try {
			h.plugin.onunload();
		} finally {
			if (id) await cleanup(id);
		}
	}
}, 90000);
