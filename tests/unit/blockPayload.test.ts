import {describe, expect, it} from "vitest";
import {stripCodeAnnotationsDeep} from "../../src/upload/common/blockPayload";

describe("block payload cleanup", () => {
	it("removes annotations from code blocks nested inside list items", () => {
		const codeText: Record<string, any> = {
			type: "text",
			text: {content: "const value = 1;"},
			annotations: {bold: false, code: true},
		};
		const blocks = [{
			type: "bulleted_list_item",
			bulleted_list_item: {
				rich_text: [],
				children: [{
					type: "code",
					code: {rich_text: [codeText]},
				}],
			},
		}];

		stripCodeAnnotationsDeep(blocks);

		expect(codeText.annotations).toBeUndefined();
	});
});
