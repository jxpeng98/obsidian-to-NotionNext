import {describe, expect, it} from "vitest";
import {indexSyncBlocks, splitRichTextParagraphs} from "../../src/upload/sync/BlockTree";
import {makePayload} from "./helpers";

describe("sync block tree", () => {
	it("maps deeply nested list nodes to their rendered blocks", () => {
		const payload = makePayload("- Level 1\n  - Level 2\n    - Level 3\n      - Level 4");

		expect(payload.incrementalSafe).toBe(true);
		expect(Object.keys(payload.blocksByKey)).toHaveLength(4);
		expect(payload.sync.flat.map((node) => node.path)).toEqual([
			[0],
			[0, 0],
			[0, 0, 0],
			[0, 0, 0, 0],
		]);
	});

	it("marks split rich-text paragraphs as unsafe for one-to-one mapping", () => {
		const payload = makePayload("Paragraph");
		const paragraph = payload.blocks[0];
		paragraph.paragraph.rich_text = Array.from({length: 101}, (_, index) => ({
			type: "text",
			text: {content: String(index)},
		}));

		expect(splitRichTextParagraphs(payload.blocks)).toBe(true);
		const indexed = indexSyncBlocks(payload.sync.root, payload.blocks);
		expect(indexed.incrementalSafe).toBe(false);
	});
});
