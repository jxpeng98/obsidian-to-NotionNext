import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {I18n, i18nConfig, resolveLanguage} from "../../src/lang/I18n";
import {syncNoticeText} from "../../src/lang/syncNotice";
import {NotionRequestError} from "../../src/upload/sync/NotionBlockClient";
import {Notice} from "../mocks/obsidian";
import {databaseDraft, validateDatabase} from "../../src/ui/databaseForm";
import {createHarness, type Harness, mockNotion, PAGE_ID, response, serveMarkdown} from "./harness";

describe("user-facing language", () => {
	it.each([["zh-Hant", "en", "zh"], ["ja_JP", "en", "ja"], [null, "zh-CN", "zh"], ["de", "fr", "en"]])(
		"resolves %s with %s fallback", (stored, browser, language) => {
			expect(resolveLanguage(stored, browser)).toBe(language);
		},
	);

	it.each([I18n.zh, I18n.ja])("keeps the same keys and placeholders as English", dictionary => {
		const schema = (dict: typeof I18n.en) => Object.fromEntries(Object.entries(dict).map(
			([key, value]) => [key, value.trim() ? (value.match(/\{\w+\}/g) ?? []).sort() : null],
		));
		expect(schema(dictionary)).toEqual(schema(I18n.en));
	});
});

describe.each(["en", "zh", "ja"] as const)("%s notifications", language => {
	let h: Harness;
	const t = I18n[language];
	beforeEach(async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		Object.assign(i18nConfig, t);
		h = await createHarness();
	});
	afterEach(() => {
		h?.plugin.onunload();
		Object.assign(i18nConfig, I18n.en);
	});

	it("uses the same localized explanation for automatic and manual conflicts without a write", async () => {
		const {remote, requests} = serveMarkdown();
		const file = h.addFile("Notes/A.md", "Original");
		await h.sync(file);
		h.setActive(file);
		remote.content = "Remote";
		h.modify(file, `---\nNotionID-notes: ${PAGE_ID}\nautosync-database: [notes]\n---\nLocal`);
		requests.length = 0;
		Notice.messages.length = 0;
		await h.plugin.autoSyncFile(file);
		const command = h.plugin.commands.Ncommand.find(c => c.id === "share-to-notes")!;
		await command.editorCallback(undefined!, undefined!);
		expect(Notice.messages).toContain(t.AutoSyncFailed.replace("{filename}", "A").replace("{database}", h.database.fullName).replace("{error}", t.SyncRemoteChanged));
		expect(Notice.messages).toContain(t.SyncManualError.replace("{filename}", "A").replace("{error}", t.SyncRemoteChanged));
		expect(requests.every(r => r.method === "GET")).toBe(true);
		expect(remote.content).toBe("Remote");
	});

	it("guides users without an active note or connection", async () => {
		await h.plugin.commands.ribbonDisplay();
		expect(Notice.messages.pop()).toBe(t["open-file"]);
		h.plugin.settings.databaseDetails = {};
		await h.plugin.commands.updateCommand();
		await h.plugin.commands.ribbonDisplay();
		expect(Notice.messages.pop()).toBe(t.NoDatabase);
	});

	it("distinguishes a rejected token from a missing linked page before writing", async () => {
		const requests = mockNotion(() => response({message: "internal details"}, 401));
		const file = h.addFile("Notes/A.md", `---\nNotionID-notes: ${PAGE_ID}\nautosync-database: [notes]\n---\nLocal`);
		await h.plugin.autoSyncFile(file);
		expect(requests.some(r => r.path === "/v1/pages/" + PAGE_ID)).toBe(true);
		expect(requests.every(r => r.method === "GET")).toBe(true);
		expect(Notice.messages.pop()).toBe(t.AutoSyncFailed.replace("{filename}", "A").replace("{database}", h.database.fullName).replace("{error}", t.SyncToken));
	});

	it("keeps API diagnostics out of notices", () => {
		for (const [status, expected] of [[400, t.SyncInvalid], [401, t.SyncToken], [403, t.SyncAccess],
			[404, t.SyncAccess], [429, t.SyncThrottled], [500, t.SyncRetry]] as const) {
			const error = new NotionRequestError(status, {message: "internal details"}, {}, "server");
			expect(syncNoticeText(error)).toBe(expected);
		}
		expect(syncNoticeText(new Error("internal details"))).toBe(t.SyncRetry);
	});
});

describe("database setup", () => {
	let h: Harness;
	beforeEach(async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		h = await createHarness();
	});
	afterEach(() => h?.plugin.onunload());

	it("rejects incomplete or ambiguous connections before writing", () => {
		const existing = h.plugin.settings.databaseDetails;
		expect(validateDatabase(databaseDraft(), existing)).toHaveProperty("error");
		for (const bad of [{abName: " NOTES "}, {abName: "one,two"}, {abName: "__proto__"},
			{databaseID: "https://example.com"}, {dataSourceID: "bad"}, {notionAPI: " "},
			{customTitleButton: true, customTitleName: " "}, {format: "custom"}]) {
			const draft = {...h.database, abName: "新笔记", ...bad};
			expect(validateDatabase(draft, existing)).toHaveProperty("error");
		}
		const draft = {...h.database, databaseID: PAGE_ID.replace(/-/g, ""), dataSourceID: " ", abName: " 新笔记 "};
		expect(validateDatabase(draft, existing)).toMatchObject({database: {abName: "新笔记", dataSourceID: ""}});
		expect(validateDatabase(h.database, existing, "notes")).toHaveProperty("database");
	});

	it("keeps edits private and validates unique properties with an explicit title", () => {
		const original = {...h.database, format: "custom", customProperties: [{index: 0, customName: "Name", customType: ""}]};
		const draft = databaseDraft(original);
		draft.customProperties[0].customName = "Title";
		draft.customProperties.push({index: 5, customName: "Title", customType: "number"});
		expect(validateDatabase(draft, {})).toHaveProperty("error");
		draft.customProperties[1].customName = "Count";
		expect(validateDatabase(draft, {})).toMatchObject({database: {customProperties: [
			{customName: "Title", customType: "title"}, {index: 1, customName: "Count"},
		]}});
		expect(original.customProperties).toEqual([{index: 0, customName: "Name", customType: ""}]);
	});

	it("retains the saved connection on write failure and renames in one save on retry", async () => {
		const plugin = h.plugin;
		const save = vi.spyOn(plugin, "saveData").mockRejectedValueOnce(new Error("disk full"));
		const edited = {...h.database, abName: "new"};
		await expect(plugin.updateDatabaseDetails(edited, "notes")).rejects.toThrow("disk full");
		expect(plugin.settings.databaseDetails).toEqual({notes: h.database});
		save.mockClear();
		await plugin.updateDatabaseDetails(edited, "notes");
		expect(save).toHaveBeenCalledTimes(1);
		expect(plugin.settings.databaseDetails).toEqual({new: edited});
		plugin.commands.updateCommand();
		expect(plugin.commands.Ncommand.map(command => command.id)).toEqual(["share-to-new", "rebuild-content-new"]);
	});
});
