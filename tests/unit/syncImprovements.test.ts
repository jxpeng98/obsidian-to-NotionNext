import { describe, expect, it } from "vitest";
import { markdownToSyncDocument } from "@jxpeng98/martian";
import { Upload2Notion } from "../../src/upload/Upload2Notion";
import {
	BlockSyncService,
	FullReplaceRequiredError,
} from "../../src/upload/sync/BlockSyncService";
import { NotionBlockClient } from "../../src/upload/sync/NotionBlockClient";
import { diffBlocks } from "../../src/upload/sync/BlockDiff";
import { rollForward } from "../../src/upload/sync/BlockProgress";
import {
	migratePageIdentity,
	normalizeIncrementalSyncState,
} from "../../src/upload/sync/SyncStateStore";
import type { BlockSyncProgress } from "../../src/upload/sync/types";
import { makePayload, stateFromPayload } from "./helpers";

function api(followingSiblings: any[] = [], readSiblings: any[] = []) {
	const calls: any[] = [];
	let counter = 0;
	let appendCount = 0;
	const fault = { appendAt: 0, status: 400 };
	const client = new NotionBlockClient(
		async (options) => {
			const body = options.body ? JSON.parse(options.body) : undefined;
			calls.push({ ...options, body });
			if (options.method === "GET" && new URL(options.url).pathname.endsWith("/children")) {
				return {status: 200, json: {results: readSiblings, has_more: false}};
			}
			if (options.url.endsWith("/children")) {
				if (++appendCount === fault.appendAt)
					return {
						status: fault.status,
						json: {
							code: "test_failure",
							message: "append failed",
						},
					};
				return {
					status: 200,
					json: {
						results: [
							...body.children.map((block: any) => ({
								...block,
								id: `created-${++counter}`,
							})),
							...(body.position ? followingSiblings : []),
						],
					},
				};
			}
			return { status: 200, json: { id: options.url.split("/").pop() } };
		},
		() => ({}),
	);
	return { calls, fault, service: new BlockSyncService(client) };
}

const params = {
	pageId: "page-1",
	databaseAbName: "notes",
	filePath: "Notes/A.md",
};

describe("sync improvement regressions", () => {
	it("fingerprints attachment sources consistently and propagates changes through parent hashes", () => {
		const hash = (mtime: number) => {
			const payload = makePayload(
				"- Parent ![x](https://example.com/x.png)",
			);
			(Upload2Notion.prototype as any).attachSourceHashes(payload.sync, {
				"https://example.com/x.png": {
					filePath: "Assets/x.png",
					size: 10,
					mtime,
				},
			});
			expect(payload.sync.flat[1].contentHash).toBe(
				payload.sync.root[0].children[0].contentHash,
			);
			return payload.sync.root[0].subtreeHash;
		};
		expect(hash(1)).toBe(hash(1));
		expect(hash(2)).not.toBe(hash(1));
	});
	it("migrates unchanged legacy mappings without changing IDs or hashes", () => {
		const body = "- 苹果\n  - 子项 ^child\n- 香蕉";
		const legacy = makePayload(body, 1);
		const previous = stateFromPayload(legacy);
		delete previous.identityVersion;
		const payload = {
			...makePayload(body),
			legacy,
			identityOnlySync: markdownToSyncDocument(body, {
				identityVersion: 2,
				preserveLegacyRendering: true,
			}),
		};
		const migrated = migratePageIdentity(previous, payload)!;
		expect(migrated.identityVersion).toBe(2);
		expect(
			Object.values(migrated.nodes).map((node) => [
				node.blockId,
				node.contentHash,
			]),
		).toEqual(
			Object.values(previous.nodes).map((node) => [
				node.blockId,
				node.contentHash,
			]),
		);
		expect(migrated.nodes["root/explicit/child"].explicitKey).toBe("child");
		expect(
			migratePageIdentity(previous, {
				...payload,
				legacy: makePayload("- changed", 1),
			}),
		).toBeUndefined();
		expect(
			normalizeIncrementalSyncState({
				version: 1,
				pages: { old: migrated },
			}).pages["notes:page1"],
		).toEqual(migrated);
	});

	it.each([
		["start", "- 西瓜\n- 苹果\n- 香蕉"],
		["middle", "- 苹果\n- 西瓜\n- 香蕉"],
	])(
		"inserts Chinese siblings at %s despite existing siblings in the response",
		async (position, body) => {
			const harness = api([
				{ id: "existing-tail", type: "bulleted_list_item" },
			]);
			const previous = stateFromPayload(makePayload("- 苹果\n- 香蕉"));
			let progress: BlockSyncProgress | undefined;
			const next = await harness.service.sync({
				...params,
				previous,
				payload: makePayload(body),
				onProgress: async (p) => {
					progress = p;
				},
			});
			expect(harness.calls).toHaveLength(1);
			expect(harness.calls[0].url).toMatch(/\/children$/);
			expect(harness.calls[0].body.position).toEqual(
				position === "start"
					? { type: "start" }
					: {
							type: "after_block",
							after_block: {
								id: previous.nodes[previous.rootKeys[0]]
									.blockId,
							},
						},
			);
			for (const node of Object.values(previous.nodes))
				expect(next.nodes[node.syncKey].blockId).toBe(node.blockId);
			expect(Object.keys(next.nodes)).toHaveLength(3);
			expect(progress?.uncertain).toBe(false);
			expect(Object.values(progress?.appended ?? {}).flat()).toHaveLength(
				1,
			);
			expect(next.pending).toBeUndefined();
			harness.calls.length = 0;
			await harness.service.sync({
				...params,
				previous: next,
				payload: makePayload(body),
			});
			expect(harness.calls).toHaveLength(0);
		},
	);

	it("patches explicit IDs and aligns previously ambiguous edits by block type", () => {
		const previous = stateFromPayload(
			makePayload("# Old\n\nBefore ^stable"),
		);
		const diff = diffBlocks(
			previous,
			makePayload("# New\n\nAfter ^stable"),
		);
		expect(
			diff.operations.filter((operation) => operation.type === "patch"),
		).toHaveLength(2);
		expect(
			diff.operations.some((operation) =>
				["append", "delete", "replace"].includes(operation.type),
			),
		).toBe(false);
		expect(
			diffBlocks(
				stateFromPayload(makePayload("Alpha\n\nBravo")),
				makePayload("New A\n\nNew B"),
			).operations.map(operation => operation.type),
		).toEqual(["patch", "patch"]);
	});

	it("does not issue writes for duplicate explicit IDs", async () => {
		const harness = api();
		await expect(
			harness.service.sync({
				...params,
				payload: makePayload("- A ^same\n- B ^same"),
			}),
		).rejects.toBeInstanceOf(FullReplaceRequiredError);
		expect(harness.calls).toHaveLength(0);
	});

	it("keeps old content when replacement creation fails", async () => {
		const harness = api();
		harness.fault.appendAt = 1;
		await expect(
			harness.service.sync({
				...params,
				previous: stateFromPayload(makePayload("```ts\nold\n```")),
				payload: makePayload("New paragraph"),
			}),
		).rejects.toThrow("append failed");
		expect(harness.calls.some((call) => call.method === "DELETE")).toBe(
			false,
		);
	});

	it("resumes confirmed subtree appends after a known rejection without duplicating the parent", async () => {
		const harness = api();
		harness.fault.appendAt = 2;
		const previous = stateFromPayload(makePayload("Alpha"));
		const payload = makePayload("Alpha\n\n- New\n  - Child");
		let progress: BlockSyncProgress | undefined;
		const onProgress = async (next: BlockSyncProgress) => {
			progress = structuredClone(next);
		};
		await expect(
			harness.service.sync({ ...params, previous, payload, onProgress }),
		).rejects.toThrow("append failed");
		expect(progress?.uncertain).toBe(false);
		expect(progress?.appended["write-1"]).toHaveLength(1);
		const persisted = { ...previous, pending: progress };
		expect(
			Object.values(
				normalizeIncrementalSyncState({
					version: 1,
					pages: { old: persisted },
				}).pages,
			)[0].pending,
		).toEqual(progress);
		harness.calls.length = 0;
		const next = await harness.service.sync({
			...params,
			previous: persisted,
			payload,
			onProgress,
		});
		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0].url).toBe(
			"https://api.notion.com/v1/blocks/created-1/children",
		);
		expect(Object.values(next.nodes).map((node) => node.blockId)).toEqual([
			"block-1",
			"created-1",
			"created-2",
		]);
		expect(next.pending).toBeUndefined();
	});

	it("reads the append window and stops for indistinguishable candidates", async () => {
		const existing = makePayload("Alpha").blocks[0];
		const candidate = makePayload("New").blocks[0];
		const harness = api([], [{...existing, id: "block-1"}, {...candidate, id: "candidate-1"}, {...candidate, id: "candidate-2"}]);
		harness.fault.appendAt = 1;
		harness.fault.status = 503;
		const previous = stateFromPayload(makePayload("Alpha"));
		const payload = makePayload("Alpha\n\nNew");
		let pending: BlockSyncProgress | undefined;
		await expect(
			harness.service.sync({
				...params,
				previous,
				payload,
				onProgress: async (p) => {
					pending = p;
				},
			}),
		).rejects.toThrow("append failed");
		expect(pending?.uncertain).toBe(true);
		harness.calls.length = 0;
		await expect(
			harness.service.sync({
				...params,
				previous: { ...previous, pending },
				payload,
			}),
		).rejects.toThrow("Cannot confirm");
		expect(harness.calls.map(call => call.method)).toEqual(["GET"]);
	});

	it("rolls a confirmed parent forward when the note is edited before resuming its children", async () => {
		const harness = api();
		harness.fault.appendAt = 2;
		const previous = stateFromPayload(makePayload("Alpha"));
		const payload = makePayload("Alpha\n\n- Parent\n  - Old child");
		let pending!: BlockSyncProgress;
		await expect(harness.service.sync({
			...params, previous, payload, onProgress: async value => { pending = value; },
		})).rejects.toThrow("append failed");
		const snapshot = structuredClone(previous);
		const rolled = rollForward(previous, pending);
		expect(rolled.rootKeys.map(key => rolled.nodes[key].blockId)).toEqual(["block-1", "created-1"]);
		expect(rolled.nodes[rolled.rootKeys[1]].childKeys).toEqual([]);
		expect(previous).toEqual(snapshot);

		harness.calls.length = 0;
		const next = await harness.service.sync({
			...params, previous: {...previous, pending}, payload: makePayload("Alpha\n\n- Parent\n  - Edited child"),
		});
		expect(harness.calls.map(call => call.url)).toEqual(["https://api.notion.com/v1/blocks/created-1/children"]);
		expect(next.nodes[next.rootKeys[1]].blockId).toBe("created-1");
	});

	it("resumes old pending progress only if its logical payload is unchanged", async () => {
		const harness = api();
		harness.fault.appendAt = 2;
		const previous = stateFromPayload(makePayload("Alpha"));
		const payload = makePayload("Alpha\n\n- Parent\n  - Child");
		let pending!: BlockSyncProgress;
		await expect(harness.service.sync({
			...params, previous, payload, onProgress: async value => { pending = value; },
		})).rejects.toThrow("append failed");
		delete pending.targetNodes;
		delete pending.appendAnchors;
		harness.calls.length = 0;
		await expect(harness.service.sync({
			...params, previous: {...previous, pending}, payload: makePayload("Alpha\n\n- Parent\n  - Edited"),
		})).rejects.toThrow("Cannot roll forward");
		expect(harness.calls).toHaveLength(0);
		await harness.service.sync({...params, previous: {...previous, pending}, payload});
		expect(harness.calls.map(call => call.url)).toEqual(["https://api.notion.com/v1/blocks/created-1/children"]);
	});

	it("uses the current rendered attachment in an unfinished operation", async () => {
		const harness = api();
		harness.fault.appendAt = 2;
		const previous = stateFromPayload(makePayload("Alpha"));
		const payload = makePayload(
			"Alpha\n\n- New ![x](https://example.com/x.png)",
		);
		let pending: BlockSyncProgress | undefined;
		await expect(
			harness.service.sync({
				...params,
				previous,
				payload,
				onProgress: async (p) => {
					pending = p;
				},
			}),
		).rejects.toThrow("append failed");
		const fresh = makePayload(
			"Alpha\n\n- New ![x](https://example.com/x.png)",
		);
		const asset = fresh.sync.flat.find(
			(node) => node.render.type === "asset",
		)!;
		fresh.blocksByKey[asset.syncKey].image = {
			type: "file_upload",
			file_upload: { id: "fresh-upload" },
		};
		harness.calls.length = 0;
		await harness.service.sync({
			...params,
			previous: { ...previous, pending },
			payload: fresh,
		});
		expect(harness.calls).toHaveLength(1);
		expect(harness.calls[0].body.children[0].image.file_upload.id).toBe(
			"fresh-upload",
		);
	});

	it("confirms committed 503 children by ID instead of repeating the append", async () => {
		const block = makePayload("Saved").blocks[0];
		const calls: string[] = [];
		const client = new NotionBlockClient(
			async (options) => {
				calls.push(options.method);
				return options.method === "PATCH"
					? {
							status: 503,
							json: {
								additional_data: {
									committed_resource_id: "parent",
									committed_child_ids: ["saved-id"],
								},
							},
						}
					: {
							status: 200,
							json: { ...block, id: "saved-id", in_trash: false },
						};
			},
			() => ({}),
		);
		expect(
			(await client.appendChildren("parent", [block])).results[0].id,
		).toBe("saved-id");
		expect(calls).toEqual(["PATCH", "GET"]);
	});

	it("keeps the table header first and appends deferred rows at the end", async () => {
		const harness = api();
		const body =
			"| Header |\n| --- |\n" +
			Array.from({ length: 102 }, (_, i) => `| row ${i} |`).join("\n");
		const next = await harness.service.sync({
			...params,
			payload: makePayload(body),
		});
		expect(Object.keys(next.nodes)).toHaveLength(1);
		expect(harness.calls.map((call) => call.body.children.length)).toEqual([
			1, 100, 2,
		]);
		expect(harness.calls[0].body.position).toEqual({ type: "start" });
		expect(harness.calls[1].body.position).toBeUndefined();
		expect(harness.calls[2].body.position).toEqual({
			type: "after_block",
			after_block: { id: "created-101" },
		});
		expect(
			harness.calls[0].body.children[0].table.children[0].table_row
				.cells[0][0].text.content,
		).toBe("Header");
		expect(
			harness.calls
				.slice(1)
				.flatMap((call) =>
					call.body.children.map(
						(row: any) => row.table_row.cells[0][0].text.content,
					),
				),
		).toEqual(Array.from({ length: 102 }, (_, i) => `row ${i}`));
	});
});
