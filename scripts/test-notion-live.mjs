import assert from "node:assert/strict";
import { appendBlocksDeep, markdownToBlocksWithSync } from "@jxpeng98/martian";

// Opt-in: creates a synthetic parent and child, then trashes the test tree.
const token = process.env.NOTION_API_KEY;
const dataSourceId = process.env.NOTION_TEST_DATA_SOURCE_ID;
const apiVersion = "2026-12-01";
assert.ok(
	token && dataSourceId,
	"Set NOTION_API_KEY and NOTION_TEST_DATA_SOURCE_ID for an isolated test database.",
);

async function request(path, method = "GET", body) {
	const multipart = body instanceof FormData;
	const response = await fetch(`https://api.notion.com/v1/${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			"Notion-Version": apiVersion,
			...(multipart ? {} : {"Content-Type": "application/json"}),
		},
		body: multipart || body === undefined ? body : JSON.stringify(body),
	});
	const result = await response.json();
	if (!response.ok)
		throw new Error(
			`Notion ${response.status}: ${result.code ?? "unknown"}: ${result.message ?? "request failed"}`,
			{cause: {status: response.status, code: result.code}},
		);
	return result;
}

async function readTree(parentId) {
	const nodes = [];
	let cursor;
	do {
		const result = await request(
			`blocks/${parentId}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`,
		);
		for (const block of result.results)
			nodes.push({
				id: block.id,
				type: block.type,
				text: (block[block.type]?.rich_text ?? [])
					.map((item) => item.plain_text ?? item.text?.content ?? "")
					.join(""),
				children: block.has_children ? await readTree(block.id) : [],
			});
		cursor = result.has_more ? result.next_cursor : undefined;
	} while (cursor);
	return nodes;
}

async function testSource(id) {
	assert.match(id, /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i);
	try {
		return await request(`data_sources/${id}`);
	} catch (error) {
		if (error.cause?.status !== 404) throw error;
		const db = await request(`databases/${id}`);
		assert.equal(db.data_sources?.length, 1, "Set the exact test data source ID for multi-source databases.");
		return request(`data_sources/${db.data_sources[0].id}`);
	}
}
const source = await testSource(dataSourceId);
const probeTitle = `Incremental sync API probe ${new Date().toISOString()}`;
async function verifyProbe(id) {
	const probe = await request(`pages/${id}`);
	assert.equal(probe.parent.data_source_id, source.id);
	assert.equal(probe.properties[titleKey].title[0]?.plain_text, probeTitle);
}
const titleKey = Object.entries(source.properties).find(
	([, value]) => value.type === "title",
)?.[0];
assert.ok(titleKey, "The test data source has no title property.");
let pageId, childId;
const childTitle = "Protected probe " + crypto.randomUUID();
try {
	const page = await request("pages", "POST", {
		parent: { type: "data_source_id", data_source_id: source.id },
		properties: {
			[titleKey]: {
				title: [
					{
						type: "text",
						text: {
							content: probeTitle,
						},
					},
				],
			},
		},
	});
	pageId = page.id;
	await verifyProbe(pageId);
	assert.deepEqual(await readTree(pageId), []);
	const markdownPath = `pages/${pageId}/markdown`;
	await request(markdownPath, "PATCH", {
		type: "insert_content",
		markdown_version: "v2",
		insert_content: {
			content: "# Leading heading\n\n- Level 1\n\t- Level 2\n\t\t- Level 3\n\t\t\t- Level 4\n\nFirst paragraph.",
			position: {type: "start"},
		},
	});
	const markdownTree = await readTree(pageId);
	assert.equal(markdownTree[0].type, "heading_1");
	assert.equal(markdownTree[0].text, "Leading heading");
	assert.equal(markdownTree[1].children[0].children[0].children[0].text, "Level 4");
	const markdownUpdate = await request(markdownPath, "PATCH", {
		type: "update_content",
		markdown_version: "v2",
		update_content: {content_updates: [
			{old_str: "First paragraph.", new_str: "Updated paragraph."},
			{old_str: "Absent paragraph.", new_str: "Unexpected paragraph."},
		]},
	});
	assert.ok(markdownUpdate.warnings?.some(warning => warning.code === "no_match"));
	const markdownRead = await request(`${markdownPath}?markdown_version=v2`);
	assert.ok(markdownRead.markdown.includes("Updated paragraph."));
	assert.equal(markdownRead.truncated, false);
	await request(markdownPath, "PATCH", {
		type: "replace_content", markdown_version: "v2", replace_content: {new_str: ""},
	});

	const payload = markdownToBlocksWithSync(
		"#### Fourth heading\n\n- 一级 ^one\n  - 二级 ^two\n    - 三级 ^three\n      - 四级 ^four\n- 旁支 ^sibling",
		{ sync: { identityVersion: 2 } },
	);
	assert.equal(payload.sync.diagnostics.length, 0);
	const appended = await appendBlocksDeep(
		{
			blocks: {
				children: {
					append: ({ block_id, ...body }) =>
						request(`blocks/${block_id}/children`, "PATCH", body),
				},
			},
		},
		pageId,
		payload.blocks,
	);
	const before = await readTree(pageId);
	assert.equal(before[0].type, "heading_4");
	const leaf = before[1].children[0].children[0].children[0];
	assert.equal(leaf.text, "四级");
	await request(`blocks/${leaf.id}`, "PATCH", {
		bulleted_list_item: {
			rich_text: [{ type: "text", text: { content: "四级已更新" } }],
		},
	});
	const after = await readTree(pageId);
	const ids = (tree) =>
		tree.flatMap((node) => [node.id, ...ids(node.children)]);
	assert.deepEqual(ids(after), ids(before));
	assert.equal(
		after[1].children[0].children[0].children[0].text,
		"四级已更新",
	);
	assert.equal(after[2].text, "旁支");

	const protectedPage = await request("pages", "POST", {
		parent: {type: "page_id", page_id: pageId},
		properties: {title: {type: "title", title: [{type: "text", text: {content: childTitle}}]}},
	});
	childId = protectedPage.id;
	await assert.rejects(request(markdownPath, "PATCH", {
		type: "replace_content", markdown_version: "v2", replace_content: {new_str: "Rebuild would remove a child."},
	}), error => error.cause?.status === 400 && error.cause?.code === "validation_error");
	const upload = await request("file_uploads", "POST", {
		mode: "single_part", filename: "rebuild-probe.png", content_type: "image/png",
	});
	const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
	const form = new FormData();
	form.set("file", new Blob([pixel], {type: "image/png"}), "rebuild-probe.png");
	await request(`file_uploads/${upload.id}/send`, "POST", form);
	const image = {type: "image", image: {type: "file_upload", file_upload: {id: upload.id}}};
	const originalImage = await request(`blocks/${pageId}/children`, "PATCH", {position: {type: "end"}, children: [image]});

	const replacement = await request(`blocks/${pageId}/children`, "PATCH", {
		position: {type: "end"},
		children: [{type: "paragraph", paragraph: {rich_text: [{type: "text", text: {content: "Rebuilt body"}}]}}, image],
	});
	assert.ok(replacement.results[0]?.id);
	for (const root of after) await request(`blocks/${root.id}`, "DELETE");
	await request(`blocks/${originalImage.results[0].id}`, "DELETE");
	const rebuilt = await readTree(pageId);
	assert.deepEqual(rebuilt.map(node => node.id), [protectedPage.id, ...replacement.results.map(node => node.id)]);
	assert.equal(rebuilt[0].type, "child_page");
	assert.equal(rebuilt[1].text, "Rebuilt body");
	assert.equal(rebuilt[2].type, "image");
	assert.notEqual(rebuilt[2].id, originalImage.results[0].id);
	const rebuiltPage = await request(`pages/${pageId}`);
	assert.equal(rebuiltPage.id, pageId);
	assert.deepEqual(rebuiltPage.properties[titleKey].title, page.properties[titleKey].title);
	console.log(
		JSON.stringify({
			apiVersion,
			markdownVersion: "v2",
			leadingHeading: "retained",
			markdownBulletDepth: 4,
			markdownWarning: "no_match",
			filePropertyCount: Object.values(source.properties).filter(property => property.type === "files").length,
			heading4: "passed",
			bulletDepth: 4,
			retainedBlockIds: ids(after).length,
			appendRequests: appended.requestCount,
			leafUpdates: 1,
			protectedChildDuringRebuild: true,
			attachmentReuseDuringRebuild: true,
			retainedPageId: true,
		}),
	);
} finally {
	if (pageId) {
		await verifyProbe(pageId);
		if (childId) {
			const child = await request(`pages/${childId}`);
			assert.equal(child.parent.page_id, pageId);
			assert.equal(child.properties.title.title[0]?.plain_text, childTitle);
			if (!child.in_trash) await request(`pages/${childId}`, "PATCH", {in_trash: true});
			assert.equal((await request(`pages/${childId}`)).in_trash, true);
			console.log("Verified synthetic child in trash.");
		}
		await request(`pages/${pageId}`, "PATCH", { in_trash: true });
		assert.equal((await request(`pages/${pageId}`)).in_trash, true);
		console.log("Synthetic test page moved to trash.");
	}
}
