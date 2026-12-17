import {expect, it} from "vitest";
import {recoveryHash} from "../../src/upload/sync/RecoveryCheck";
import {makePayload} from "./helpers";

it("accepts merged Notion spans without ignoring changes to content, links or formatting", () => {
	const payload = makePayload("Body[^1]\n\n[^1]: important text");
	const expected = recoveryHash(payload.blocks[0]);
	const span = {
		type: "text", text: {content: "Body[^1]", link: null}, plain_text: "Body[^1]", href: null,
		annotations: {bold: false, code: false, color: "default", underline: false, strikethrough: false, italic: false},
	};
	const remote = (item: any) => recoveryHash({type: "paragraph", paragraph: {icon: null, color: "default", rich_text: [item]}});
	expect(remote(span)).toBe(expected);
	expect(remote({...span, text: {content: "New"}})).not.toBe(expected);
	expect(remote({...span, annotations: {...span.annotations, bold: true}})).not.toBe(expected);
	expect(remote({...span, text: {...span.text, link: {url: "https://example.com"}}})).not.toBe(expected);
});
