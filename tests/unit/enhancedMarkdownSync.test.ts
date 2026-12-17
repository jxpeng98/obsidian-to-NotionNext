import {describe, expect, it, vi} from "vitest";
import {
	MarkdownSyncConflictError,
	fingerprintPageMarkdown,
	initializeMarkdownSync,
	isNotionMarkdownV2Safe,
	syncPageMarkdown,
	toNotionEnhancedMarkdown,
	toNotionEnhancedMarkdownV1,
} from "../../src/upload/sync/EnhancedMarkdownSync";
import type {NotionRequest} from "../../src/upload/sync/NotionBlockClient";

function createHarness(initialMarkdown: string) {
	let remoteMarkdown = initialMarkdown;
	let legacyMarkdown: string | undefined;
	let legacyUnavailable = false;
	let warnings: Array<{code: string; message: string}> | undefined;
	const requests: Array<{method: string; body?: any; query: string | null; version?: string}> = [];
	const request: NotionRequest = async (options) => {
		const body = options.body ? JSON.parse(options.body) : undefined;
		const query = new URL(options.url).searchParams.get("markdown_version");
		requests.push({method: options.method, body, query, version: options.headers["Notion-Version"]});
		if (query === "v1" && legacyUnavailable) {
			return {status: 400, json: {code: "validation_error", message: "Markdown version v1 is no longer available"}};
		}

		if (options.method === "PATCH") {
			if (body.type === "update_content") {
				const update = body.update_content.content_updates[0];
				if (!remoteMarkdown.includes(update.old_str)) {
					return {status: 400, json: {code: "validation_error", message: "not found"}};
				}
				remoteMarkdown = remoteMarkdown.replace(update.old_str, () => update.new_str);
			} else {
				remoteMarkdown = (body.insert_content.position.type === "end" ? remoteMarkdown + "\n\n" : "") + body.insert_content.content;
			}
		}

		return {
			status: 200,
			json: {
				object: "page_markdown",
				id: "page-1",
				markdown: query === "v1" ? legacyMarkdown ?? remoteMarkdown : remoteMarkdown,
				truncated: false,
				unknown_block_ids: [],
				warnings: options.method === "PATCH" ? warnings : undefined,
			},
		};
	};

	return {
		request,
		requests,
		setRemote(markdown: string) {
			remoteMarkdown = markdown;
		},
		setLegacy(markdown: string, unavailable = false) {
			legacyMarkdown = markdown;
			legacyUnavailable = unavailable;
		},
		setWarnings(value: NonNullable<typeof warnings>) { warnings = value; },
	};
}

describe("enhanced markdown sync", () => {
	it("normalizes four-level Obsidian lists to Notion tab indentation", () => {
		const markdown = [
			"- Level 1",
			"  - Level 2",
			"    - Level 3",
			"      - Level 4",
			"",
			"```text",
			"  - keep code indentation",
			"```",
		].join("\n");

		expect(toNotionEnhancedMarkdown(markdown)).toBe([
			"- Level 1",
			"\t- Level 2",
			"\t\t- Level 3",
			"\t\t\t- Level 4",
			"",
			"```text",
			"  - keep code indentation",
			"```",
		].join("\n"));
	});

	it("updates through an optimistic markdown search-and-replace", async () => {
		const harness = createHarness("");
		const previous = await initializeMarkdownSync({
			request: harness.request,
			headers: () => ({}),
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			localMarkdown: "Old",
		});
		harness.requests.length = 0;

		const next = await syncPageMarkdown({
			request: harness.request,
			headers: () => ({}),
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			localMarkdown: "New",
			previous,
		});

		expect(harness.requests.map(({method}) => method)).toEqual(["GET", "PATCH"]);
		expect(harness.requests[1].body).toEqual({
			markdown_version: "v2",
			type: "update_content",
			update_content: {
				content_updates: [{old_str: "Old", new_str: "New"}],
			},
		});
		expect(next.markdown?.localHash).not.toBe(previous.markdown?.localHash);
	});

	it("does not overwrite a page edited remotely", async () => {
		const harness = createHarness("");
		const previous = await initializeMarkdownSync({
			request: harness.request,
			headers: () => ({}),
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			localMarkdown: "Original",
		});
		harness.requests.length = 0;
		harness.setRemote("Edited in Notion");

		await expect(syncPageMarkdown({
			request: harness.request,
			headers: () => ({}),
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			localMarkdown: "Edited in Obsidian",
			previous,
		})).rejects.toBeInstanceOf(MarkdownSyncConflictError);
		expect(harness.requests.map(({method}) => method)).toEqual(["GET"]);
	});

	it("writes a heading-only body to a new empty page before saving its baseline", async () => {
		const harness = createHarness("");
		const state = await initializeMarkdownSync({
			request: harness.request, headers: () => ({}), pageId: "page-1",
			databaseAbName: "notes", filePath: "Notes/A.md", localMarkdown: "# Heading only",
		});
		expect(harness.requests.map(({method}) => method)).toEqual(["GET", "PATCH"]);
		expect(harness.requests[1].body).toEqual({
			markdown_version: "v2",
			type: "insert_content", insert_content: {content: "# Heading only", position: {type: "start"}},
		});
		expect(state.markdown?.localHash).toBe(state.markdown?.remoteHash);
	});

	it("does not insert initial content into a nonempty page", async () => {
		const harness = createHarness("Unexpected remote content");
		await expect(initializeMarkdownSync({
			request: harness.request, headers: () => ({}), pageId: "page-1",
			databaseAbName: "notes", filePath: "Notes/A.md", localMarkdown: "# Heading",
		})).rejects.toThrow("not empty");
		expect(harness.requests.map(({method}) => method)).toEqual(["GET"]);
	});

	it("inserts into an empty page without enabling destructive deletion", async () => {
		const harness = createHarness("");
		const previous = await initializeMarkdownSync({
			request: harness.request,
			headers: () => ({}),
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			localMarkdown: "",
		});
		harness.requests.length = 0;

		await syncPageMarkdown({
			request: harness.request,
			headers: () => ({}),
			pageId: "page-1",
			databaseAbName: "notes",
			filePath: "Notes/A.md",
			localMarkdown: "First",
			previous,
		});

		expect(harness.requests[1].body).toEqual({
			markdown_version: "v2",
			type: "insert_content",
			insert_content: {content: "First", position: {type: "start"}},
		});
		expect(JSON.stringify(harness.requests[1].body)).not.toContain("allow_deleting_content");
	});

	it("separates v2 blocks without changing fenced code or the v1 hash input", () => {
		const body = "# Title\nParagraph\n- Parent\n  - Child\n```md\n# Literal\n- literal\n```\nNext";
		expect(toNotionEnhancedMarkdown(body)).toBe("# Title\n\nParagraph\n\n- Parent\n\t- Child\n\n```md\n# Literal\n- literal\n```\n\nNext");
		expect(toNotionEnhancedMarkdownV1(body)).toBe(body.replace("  - Child", "\t- Child"));
		expect(isNotionMarkdownV2Safe("```html\n<div>foo</div>\n```\n\n`<div>`")).toBe(true);
		expect(isNotionMarkdownV2Safe("a ![image](https://example.com/img.png) b")).toBe(false);
		expect(isNotionMarkdownV2Safe("a footnote[^example]")).toBe(false);
		expect(isNotionMarkdownV2Safe("<div>HTML</div>")).toBe(false);
	});

	it.each([false, true])("migrates an old baseline (local edit: %s)", async (changed) => {
		const harness = createHarness("");
		const params = {
			request: harness.request, headers: () => ({"Notion-Version": "2026-12-01"}),
			pageId: "page-1", databaseAbName: "notes", filePath: "Notes/A.md",
		};
		const oldBody = "# Heading\n**Old**";
		const previous = await initializeMarkdownSync({...params, localMarkdown: oldBody});
		delete previous.markdownVersion;
		harness.setLegacy(oldBody);
		harness.setRemote("# Heading\n\n<b>Old</b>");
		harness.requests.length = 0;
		const source = changed ? oldBody.replace("Old", "New") : oldBody;
		const state = await syncPageMarkdown({
			...params, previous, localMarkdown: toNotionEnhancedMarkdown(source), legacyLocalMarkdown: toNotionEnhancedMarkdownV1(source),
		});
		expect(harness.requests.slice(0, 2)).toEqual([
			{method: "GET", body: undefined, query: "v1", version: "2026-03-11"},
			{method: "GET", body: undefined, query: "v2", version: "2026-12-01"},
		]);
		expect(harness.requests.map(request => request.method)).toEqual(changed ? ["GET", "GET", "PATCH"] : ["GET", "GET"]);
		if (changed) expect(harness.requests[2].body.update_content.content_updates).toEqual([
			{old_str: "<b>Old</b>", new_str: "**New**"},
		]);
		expect(state).toMatchObject({markdownVersion: 2});
		expect(state.markdown?.localHash).not.toBe(previous.markdown?.localHash);
	});

	it("reports a conflict when the old API can no longer supply the v1 baseline", async () => {
		const harness = createHarness("");
		const params = {request: harness.request, headers: () => ({}), pageId: "page-1", databaseAbName: "notes", filePath: "Notes/A.md"};
		const previous = await initializeMarkdownSync({...params, localMarkdown: "Old"});
		delete previous.markdownVersion;
		harness.setLegacy("Old", true);
		harness.requests.length = 0;
		await expect(syncPageMarkdown({...params, previous, localMarkdown: "Old"})).rejects.toThrow(MarkdownSyncConflictError);
		expect(harness.requests.map(request => request.query)).toEqual(["v1"]);
	});

	it("migrates an unchanged v1 note without writing and rewrites obsolete markup on the next sync", async () => {
		const harness = createHarness("");
		const params = {request: harness.request, headers: () => ({}), pageId: "page-1", databaseAbName: "notes", filePath: "Notes/A.md"};
		const original = "%%private%%\n\nPublic";
		const legacy = await initializeMarkdownSync({...params, localMarkdown: original});
		delete legacy.markdownVersion;
		harness.requests.length = 0;
		const localMarkdown = toNotionEnhancedMarkdown(original);
		const migrated = await syncPageMarkdown({...params, previous: legacy, localMarkdown, legacyLocalMarkdown: original, migrationNeedsRewrite: true});
		expect(harness.requests.map(request => request.method)).toEqual(["GET", "GET"]);
		harness.requests.length = 0;
		await syncPageMarkdown({...params, previous: migrated, localMarkdown});
		expect(harness.requests.map(request => request.method)).toEqual(["GET", "PATCH"]);
		expect(harness.requests[1].body.update_content.content_updates[0].new_str).not.toContain("private");
	});

	it("reports warnings and saves the readback from a successful write", async () => {
		const harness = createHarness("");
		const warnings = [{code: "normalized_content", message: "The API normalized formatting."}];
		harness.setWarnings(warnings);
		const onWarnings = vi.fn();
		const state = await initializeMarkdownSync({
			request: harness.request, headers: () => ({}), pageId: "page-1", databaseAbName: "notes", filePath: "Notes/A.md",
			localMarkdown: "First", onWarnings,
		});
		expect(onWarnings).toHaveBeenCalledWith(warnings);
		expect(state.markdownVersion).toBe(2);
		expect(state.markdown?.remoteHash).toBe(state.markdown?.localHash);
	});

	it("preserves code and math while dropping comments and IDs and converting highlights", () => {
		const converted = toNotionEnhancedMarkdown("%%private%%\n\n==重点==  ^id\n\n`==keep== ^code` and $==math==$\n\n```md\n%%literal%%\ncode ^literal\n```");
		expect(converted).toContain('<span color="yellow_bg">重点</span>');
		expect(converted).not.toContain("private");
		expect(converted).not.toContain("^id");
		expect(converted).toContain("`==keep== ^code` and $==math==$");
		expect(converted).toContain("%%literal%%\ncode ^literal");
	});

	it("ignores refreshed upload signatures while retaining ordinary link queries in the fingerprint", async () => {
		const image = `![image](https://files.example.com/attachment.png?X-Amz-Signature=`;
		const request = createHarness(`${image}first)\n[Link](https://example.com/?q=1)`);
		const args = {request: request.request, headers: () => ({}), pageId: "page-1"};
		const original = await fingerprintPageMarkdown(args);
		request.setRemote(`${image}second)\n[Link](https://example.com/?q=1)`);
		await expect(fingerprintPageMarkdown(args)).resolves.toBe(original);
		request.setRemote(`${image}second)\n[Link](https://example.com/?q=2)`);
		await expect(fingerprintPageMarkdown(args)).resolves.not.toBe(original);
		request.setRemote("<unknown />");
		await expect(fingerprintPageMarkdown(args)).resolves.toBeUndefined();
	});
});
