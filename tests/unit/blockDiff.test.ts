import {describe, expect, it} from "vitest";
import {diffBlocks} from "../../src/upload/sync/BlockDiff";
import {makePayload, stateFromPayload} from "./helpers";

describe("block diff", () => {
	it("patches a text edit even when the semantic sync key changes", () => {
		const before = makePayload("# Title\n\nOld body");
		const after = makePayload("# Title\n\nNew body");
		const result = diffBlocks(stateFromPayload(before), after);

		expect(result.requiresFullReplace).toBe(false);
		expect(result.operations.map((operation) => operation.type)).toEqual([
			"keep",
			"patch",
		]);
	});

	it("appends and deletes unmatched sibling subtrees", () => {
		const before = makePayload("Alpha\n\nBravo");
		const inserted = makePayload("Alpha\n\nNew\n\nBravo");
		const insertDiff = diffBlocks(stateFromPayload(before), inserted);
		expect(insertDiff.operations.filter((operation) => operation.type === "append"))
			.toHaveLength(1);

		const deleteDiff = diffBlocks(stateFromPayload(inserted), before);
		expect(deleteDiff.operations.filter((operation) => operation.type === "delete"))
			.toHaveLength(1);
	});

	it("patches a changed nested list item without replacing its parents", () => {
		const before = makePayload("- Parent\n  - Old child");
		const after = makePayload("- Parent\n  - New child");
		const result = diffBlocks(stateFromPayload(before), after);

		expect(result.operations.map((operation) => operation.type)).toEqual([
			"keep",
			"patch",
		]);
	});

	it("recreates only the moved sibling while retaining the anchor", () => {
		const before = makePayload("Alpha\n\nBravo");
		const after = makePayload("Bravo\n\nAlpha");
		const result = diffBlocks(stateFromPayload(before), after);

		expect(result.requiresFullReplace).toBe(false);
		expect(result.operations.map(operation => operation.type)).toEqual(["append", "keep", "delete"]);
	});

	it("patches code and equation blocks in place", () => {
		const before = makePayload("```ts\nconst a = 1\n```");
		const after = makePayload("```ts\nconst a = 2\n```");
		const result = diffBlocks(stateFromPayload(before), after);

		expect(result.operations).toHaveLength(1);
		expect(result.operations[0].type).toBe("patch");
		const equation = diffBlocks(stateFromPayload(makePayload("$$\nx=1\n$$")), makePayload("$$\nx=2\n$$"));
		expect(equation.operations.map(operation => operation.type)).toEqual(["patch"]);
	});

	it.each([
		["Alpha paragraph", "Alpha paragraph edited\n\nAdded paragraph", ["patch", "append"]],
		["# Before\n\n- Parent\n  - Child", "# After\n\n- Parent\n  - Child", ["patch", "keep", "keep"]],
		["Paragraph stays mostly the same.", "Added.\n\nParagraph stays mostly the same!", ["append", "patch"]],
		["Old a\n\nOld b", "New a\n\nNew b\n\nNew c", ["patch", "patch", "append"]],
		["- Remain\n- Gone a\n- Gone b\n- Last", "- Remain\n- Last", ["keep", "keep", "delete", "delete"]],
		["One paragraph", "- One list item", ["replace"]],
		["A\n\n---\n\n---\n\nB", "A\n\n---\n\n---\n\n---\n\nB", ["keep", "keep", "keep", "append", "keep"]],
		["- [ ] todo\n- [ ] todo\n\nOld", "- [ ] todo\n- [ ] todo\n\nNew", ["keep", "keep", "patch"]],
	] as const)("aligns a block edit from %s", (before, after, expected) => {
		const result = diffBlocks(stateFromPayload(makePayload(before)), makePayload(after));
		expect(result.requiresFullReplace).toBe(false);
		expect(result.operations.map(operation => operation.type)).toEqual(expected);
	});
});
