import {it, vi} from "vitest";
import assert from "node:assert/strict";
import {requestUrl} from "../tests/mocks/obsidian";
import {response} from "../tests/integration/harness";
import {bindSchema, listSources, readSchema, SchemaMapping} from "../src/upload/common/NotionSchema";
import {databaseDraft} from "../src/ui/databaseForm";
import {NOTION_API_VERSION} from "../src/upload/common/notionApi";

it("checks the configured isolated schema with GET only", async () => {
	vi.stubGlobal("document", {hidden: false});
	const target = process.env.NOTION_TEST_DATA_SOURCE_ID;
	const key = process.env.NOTION_API_KEY;
	assert.ok(target && key);
	assert.match(target, /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i);
	const db = databaseDraft();
	Object.assign(db, {format: "custom", databaseID: target, notionAPI: key});
	const owner = {};
	requestUrl.mockImplementation(async (options) => {
		assert.equal(options.method, "GET");
		assert.match(options.url, /^https:\/\/api\.notion\.com\/v1\/(databases|data_sources)\/[a-f\d-]+$/i);
		const result = await fetch(options.url, {headers: options.headers, redirect: "error"});
		return response(await result.json(), result.status);
	});
	const probe = await requestUrl({
		url: "https://api.notion.com/v1/data_sources/" + target,
		method: "GET",
		headers: {Authorization: "Bearer " + key, "Notion-Version": NOTION_API_VERSION},
	});
	if (probe.status === 200) {
		db.databaseID = probe.json.parent.database_id;
		db.dataSourceID = probe.json.id;
	} else assert.equal(probe.status, 404);
	const sources = await listSources(owner, db);
	if (!db.dataSourceID) {
		assert.equal(sources.length, 1);
		db.dataSourceID = sources[0].id;
	}
	assert.ok(sources.some((s) => s.id === db.dataSourceID));
	const fields = await readSchema(owner, db);
	bindSchema(db, fields);
	new SchemaMapping(db, fields);
	assert.equal(db.customProperties[0].customType, "title");
	console.info("Schema validated", {
		sources: sources.length,
		fields: fields.length,
		mapped: db.customProperties.length,
	});
}, 30000);
