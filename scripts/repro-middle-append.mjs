import assert from "node:assert/strict";
import { appendBlocksDeep } from "@jxpeng98/martian";

// Offline reproduction of the 2026-10-02 live API response: a middle append
// returned the new block followed by existing siblings. No live API is called.
const paragraph = (text) => ({
	object: "block",
	type: "paragraph",
	paragraph: { rich_text: [{ type: "text", text: { content: text } }] },
});
let calls = 0;
const client = {
	blocks: {
		children: {
			append: async () => {
				calls++;
				return {
					object: "list",
					results: [
						{ ...paragraph("new"), id: "created" },
						{ ...paragraph("existing A"), id: "existing-a" },
						{ ...paragraph("existing B"), id: "existing-b" },
					],
					has_more: false,
					next_cursor: null,
				};
			},
		},
	},
};
const events = [];
const result = await appendBlocksDeep(client, "page", [paragraph("new")], {
	position: { type: "after_block", after_block: { id: "heading" } },
	onAppend: (event) => {
		events.push(event);
	},
});
assert.deepEqual(
	result.blockMappings.map((mapping) => [mapping.path, mapping.block.id]),
	[[[0], "created"]],
);
assert.deepEqual(
	result.topLevelBlocks.map((block) => block.id),
	["created"],
);
assert.deepEqual(
	events[0].result.results.map((block) => block.id),
	["created"],
);
assert.equal(calls, 1);
console.log(
	"Middle append regression passed: only the new block is mapped and reported; existing siblings are excluded.",
);
