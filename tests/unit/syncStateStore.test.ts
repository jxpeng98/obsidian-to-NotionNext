import {describe, expect, it} from "vitest";
import {
	buildSyncStateKey,
	emptyIncrementalSyncState,
	getPageSyncState,
	normalizeIncrementalSyncState,
	removePageSyncState,
	setPageSyncState,
} from "../../src/upload/sync/SyncStateStore";
import type {PageSyncState} from "../../src/upload/sync/types";

const pageState: PageSyncState = {
	version: 1,
	pageId: "ABCD-1234",
	databaseAbName: "notes",
	filePath: "Notes/A.md",
	rootKeys: ["root/paragraph/a"],
	nodes: {
		"root/paragraph/a": {
			syncKey: "root/paragraph/a",
			blockId: "block-1",
			nodeType: "paragraph",
			blockType: "paragraph",
			stability: "stable",
			childKeys: [],
			order: 0,
			path: [0],
			contentHash: "content",
			subtreeHash: "subtree",
		},
	},
	updatedAt: "2026-07-11T00:00:00.000Z",
};

describe("incremental sync state", () => {
	it("normalizes page IDs in state keys", () => {
		expect(buildSyncStateKey("notes", "ABCD-1234")).toBe("notes:abcd1234");
	});

	it("stores and removes page state immutably", () => {
		const initial = emptyIncrementalSyncState();
		const stored = setPageSyncState(initial, pageState);
		expect(getPageSyncState(stored, "notes", "abcd1234")).toEqual(pageState);
		expect(initial.pages).toEqual({});

		const removed = removePageSyncState(stored, "notes", "abcd-1234");
		expect(removed.pages).toEqual({});
	});

	it("drops malformed stored mappings", () => {
		expect(normalizeIncrementalSyncState({version: 1, pages: {bad: {version: 1}}}))
			.toEqual(emptyIncrementalSyncState());
		expect(normalizeIncrementalSyncState({
			version: 1,
			pages: {bad: {...pageState, engine: "markdown", nodes: {}, rootKeys: []}},
		})).toEqual(emptyIncrementalSyncState());
	});

	it("rebuilds canonical keys while loading valid state", () => {
		const normalized = normalizeIncrementalSyncState({
			version: 1,
			pages: {legacyKey: pageState},
		});
		expect(Object.keys(normalized.pages)).toEqual(["notes:abcd1234"]);
	});
});
