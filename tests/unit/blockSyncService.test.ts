import {describe, expect, it} from "vitest";
import {
	BlockSyncService,
	mapNestedBlockIds,
} from "../../src/upload/sync/BlockSyncService";
import {flattenDeepAppendNodes} from "../../src/upload/sync/BlockTree";
import {NotionBlockClient} from "../../src/upload/sync/NotionBlockClient";
import {makePayload} from "./helpers";

interface RecordedRequest {
	url: string;
	method: string;
	body?: any;
}

function createHarness() {
	const requests: RecordedRequest[] = [];
	let counter = 0;
	const client = new NotionBlockClient(
		async (options) => {
			const body = options.body ? JSON.parse(options.body) : undefined;
			requests.push({url: options.url, method: options.method, body});
			if (options.method === "PATCH" && options.url.endsWith("/children")) {
				return {
					status: 200,
					json: {
						object: "list",
						type: "block",
						next_cursor: null,
						has_more: false,
						results: body.children.map((block: any) => ({
							object: "block",
							id: `created-${++counter}`,
							type: block.type,
							has_children: false,
						})),
						block: {},
					},
				};
			}
			return {status: 200, json: {object: "block", id: options.url.split("/").pop()}};
		},
		() => ({Authorization: "Bearer test", "Notion-Version": "2026-03-11"}),
	);
	return {requests, service: new BlockSyncService(client)};
}

describe("block sync service", () => {
	it("prefers Martian path mappings over response traversal order", () => {
		const payload = makePayload("- Parent\n  - First\n  - Second");
		const parent = payload.sync.root[0];
		const expectedNodes = flattenDeepAppendNodes(parent.children);
		const mappings = mapNestedBlockIds(parent, expectedNodes, {
			appendedBlocks: [{id: "wrong-second"}, {id: "wrong-first"}],
			blockMappings: [
				{path: [1], block: {id: "second-id"}},
				{path: [0], block: {id: "first-id"}},
			],
		});

		expect(mappings[expectedNodes[0].syncKey]).toBe("first-id");
		expect(mappings[expectedNodes[1].syncKey]).toBe("second-id");
	});

	it("captures mappings for an initially appended deep list", async () => {
		const {requests, service} = createHarness();
		const payload = makePayload("- Level 1\n  - Level 2\n    - Level 3\n      - Level 4");

		const state = await service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload,
		});

		expect(Object.keys(state.nodes)).toHaveLength(4);
		expect(Object.values(state.nodes).map((node) => node.blockId)).toEqual([
			"created-1",
			"created-2",
			"created-3",
			"created-4",
		]);
		expect(requests[0].body.position).toEqual({type: "start"});
	});

	it("batches initial top-level blocks into one append request", async () => {
		const {requests, service} = createHarness();
		const payload = makePayload("Alpha\n\nBravo\n\nCharlie");

		const state = await service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload,
		});

		const appends = requests.filter((request) => request.url.endsWith("/children"));
		expect(appends).toHaveLength(1);
		expect(appends[0].body.children).toHaveLength(3);
		expect(Object.keys(state.nodes)).toHaveLength(3);
	});

	it("patches only the changed nested list item", async () => {
		const harness = createHarness();
		const before = makePayload("- Parent\n  - Old child");
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: before,
		});
		harness.requests.length = 0;

		const after = makePayload("- Parent\n  - New child");
		const next = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: after,
		});

		const blockUpdates = harness.requests.filter(
			(request) => request.method === "PATCH" && !request.url.endsWith("/children"),
		);
		expect(blockUpdates).toHaveLength(1);
		const previousChild = Object.values(previous.nodes).find((node) => node.path.length === 2);
		const nextChild = Object.values(next.nodes).find((node) => node.path.length === 2);
		expect(nextChild?.blockId).toBe(previousChild?.blockId);
	});

	it("keeps the mapping when only a fourth-level bullet changes", async () => {
		const harness = createHarness();
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: makePayload("- One\n  - Two\n    - Three\n      - Old four"),
		});
		const previousLeaf = Object.values(previous.nodes).find((node) => node.path.length === 4);
		harness.requests.length = 0;

		const next = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: makePayload("- One\n  - Two\n    - Three\n      - New four"),
		});
		const nextLeaf = Object.values(next.nodes).find((node) => node.path.length === 4);

		expect(harness.requests).toHaveLength(1);
		expect(harness.requests[0]).toMatchObject({
			method: "PATCH",
			url: `https://api.notion.com/v1/blocks/${previousLeaf?.blockId}`,
		});
		expect(nextLeaf?.blockId).toBe(previousLeaf?.blockId);
	});

	it("updates a list parent without sending its nested children in the PATCH body", async () => {
		const harness = createHarness();
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: makePayload("- Old parent\n  - Child"),
		});
		harness.requests.length = 0;

		const next = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: makePayload("- New parent\n  - Child"),
		});

		const update = harness.requests.find(
			(request) => request.method === "PATCH" && !request.url.endsWith("/children"),
		);
		expect(update?.body.bulleted_list_item.children).toBeUndefined();
		const previousChild = Object.values(previous.nodes).find((node) => node.path.length === 2);
		const nextChild = Object.values(next.nodes).find((node) => node.path.length === 2);
		expect(nextChild?.blockId).toBe(previousChild?.blockId);
	});

	it("normalizes media creation payloads before PATCH", async () => {
		const harness = createHarness();
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: makePayload("![](https://example.com/before.png)"),
		});
		harness.requests.length = 0;

		await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: makePayload("![](https://example.com/after.png)"),
		});

		const update = harness.requests.find(
			(request) => request.method === "PATCH" && !request.url.endsWith("/children"),
		);
		expect(update?.body.image).toEqual({
			external: {url: "https://example.com/after.png"},
		});
	});

	it("inserts a new sibling after the preceding mapped block", async () => {
		const harness = createHarness();
		const before = makePayload("Alpha\n\nBravo");
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: before,
		});
		harness.requests.length = 0;

		await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: makePayload("Alpha\n\nNew\n\nBravo"),
		});

		const append = harness.requests.find((request) => request.url.endsWith("/children"));
		expect(append?.body.position).toEqual({
			type: "after_block",
			after_block: {id: previous.nodes[previous.rootKeys[0]].blockId},
		});
	});

	it("deletes only the removed sibling block", async () => {
		const harness = createHarness();
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: makePayload("Alpha\n\nRemoved\n\nBravo"),
		});
		harness.requests.length = 0;

		await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: makePayload("Alpha\n\nBravo"),
		});

		const removedId = previous.nodes[previous.rootKeys[1]].blockId;
		expect(harness.requests).toEqual([
			{
				url: `https://api.notion.com/v1/blocks/${removedId}`,
				method: "DELETE",
				body: undefined,
			},
		]);
	});

	it("appends a moved block before removing the old copy", async () => {
		const harness = createHarness();
		const before = makePayload("Alpha\n\nBravo");
		const previous = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			payload: before,
		});
		harness.requests.length = 0;

		const next = await harness.service.sync({
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			previous,
			payload: makePayload("Bravo\n\nAlpha"),
		});
		expect(harness.requests.map(request => request.method)).toEqual(["PATCH", "DELETE"]);
		expect(next.nodes[next.rootKeys[1]].blockId).toBe(previous.nodes[previous.rootKeys[0]].blockId);
	});
});
