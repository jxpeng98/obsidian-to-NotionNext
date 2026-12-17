import {describe, expect, it} from "vitest";
import {TFile} from "obsidian";
import {rewriteObsidianNoteLinks} from "../../src/upload/common/ObsidianLinks";

describe("Obsidian note links", () => {
	it("uses MetadataCache to link notes to their synced Notion pages", () => {
		const source = Object.assign(new TFile(), {path: "Notes/Source.md"});
		const target = Object.assign(new TFile(), {
			path: "Notes/Target.md",
			basename: "Target",
			extension: "md",
		});
		const app = {
			metadataCache: {
				getFirstLinkpathDest: () => target,
				getFileCache: () => ({
					frontmatter: {
						"NotionID-notes": "01234567-89ab-cdef-0123-456789abcdef",
					},
				}),
			},
		} as any;

		const result = rewriteObsidianNoteLinks(
			"See [[Target|the note]] and [target](Target.md).\n`[[Target]]`",
			source,
			app,
			"notes",
		);

		expect(result).toBe(
			"See [the note](https://www.notion.so/0123456789abcdef0123456789abcdef) and "
			+ "[target](https://www.notion.so/0123456789abcdef0123456789abcdef).\n`[[Target]]`",
		);
	});
});
