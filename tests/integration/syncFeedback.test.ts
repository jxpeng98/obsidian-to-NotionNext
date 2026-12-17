import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {i18nConfig as t} from "../../src/lang/I18n";
import {Upload2Notion} from "../../src/upload/Upload2Notion";
import {Notice} from "../mocks/obsidian";
import {createHarness, type Harness, markdown, mockNotion, page, PAGE_ID, response, serveMarkdown} from "./harness";

let h: Harness;
const auto = "---\nautosync-database: [notes]\n---\n";
const multi = "---\nautosync-database: [notes, other]\n---\n";
const manual = () => h.plugin.commands.Ncommand.find(c => c.id === "share-to-notes")!.editorCallback(undefined!, undefined!);
const success = {response: response(page()), data: page()};
const addTarget = () => {
	h.plugin.settings.databaseDetails.other = {...h.database, abName: "other", fullName: "Second"};
};

beforeEach(async () => {
	vi.useFakeTimers();
	for (const method of ["debug", "log", "info", "warn", "error"] as const) {
		vi.spyOn(console, method).mockImplementation(() => {});
	}
	h = await createHarness();
});
afterEach(() => h.plugin.onunload());

it.each(["next", "general", "custom"] as const)("reports one manual result and no progress for %s", async format => {
	h.database.format = format;
	h.database.customProperties = [{customName: "Name", customType: "title", index: 0}];
	h.plugin.commands.updateCommand();
	h.addFile("Notes/Example.md", "Body");
	serveMarkdown();
	await manual();
	expect(Notice.messages).toEqual([t.SyncDone.replace("{filename}", "Example")]);
	h.plugin.settings.manualSyncSuccessNotice = false;
	await manual();
	expect(Notice.messages).toHaveLength(1);
	for (const method of ["debug", "log", "info", "warn", "error"] as const) expect(console[method]).not.toHaveBeenCalled();
});

it("keeps automatic success quiet by default and combines multiple targets without throttling writes", async () => {
	addTarget();
	const sync = vi.spyOn(Upload2Notion.prototype, "sync").mockResolvedValue(success);
	const file = h.addFile("Report.md", multi + "A");
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages).toEqual([]);
	h.plugin.settings.autoSyncSuccessNotice = true;
	for (const body of ["B", "C", "D"]) {
		h.modify(file, multi + body);
		await h.plugin.autoSyncFile(file);
	}
	expect(Notice.messages).toEqual([t.SyncMany.replace("{filename}", "Report").replace("{count}", "2")]);
	vi.setSystemTime(Date.now() + 30000);
	h.modify(file, multi + "E");
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages).toHaveLength(2);
	expect(sync).toHaveBeenCalledTimes(10);
});

it("reports only failed targets once and never follows them with a success", async () => {
	addTarget();
	h.plugin.settings.autoSyncSuccessNotice = true;
	const sync = vi.spyOn(Upload2Notion.prototype, "sync").mockResolvedValue(success)
		.mockRejectedValueOnce(new Error("private API details"));
	const file = h.addFile("Example.md", multi + "body");
	await h.plugin.autoSyncFile(file);
	expect(sync).toHaveBeenCalledTimes(2);
	expect(Notice.messages).toHaveLength(1);
	expect(Notice.messages[0]).toContain(h.database.fullName);
	expect(Notice.messages[0]).not.toContain("Second");
	sync.mockRejectedValue(new Error("private API details"));
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages).toHaveLength(2);
	expect(Notice.messages[1]).toContain(h.database.fullName);
	expect(Notice.messages[1]).toContain("Second");
	expect(Notice.messages.join()).not.toContain("private API details");
});

it("deduplicates equal auto failures per note, then resets after recovery, reason change or timeout", async () => {
	const file = h.addFile("Example.md", auto + "text");
	const other = h.addFile("Other.md", auto + "text");
	const sync = vi.spyOn(Upload2Notion.prototype, "sync").mockRejectedValue(new Error("disk"));
	await h.plugin.autoSyncFile(file);
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages).toHaveLength(1);
	expect(console.error).toHaveBeenCalledTimes(1);
	await h.plugin.autoSyncFile(other);
	expect(Notice.messages).toHaveLength(2);
	vi.setSystemTime(Date.now() + 60000);
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages).toHaveLength(3);
	sync.mockResolvedValueOnce({response: response({}, 401), data: {}});
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages[3]).toContain(t.SyncToken);
	sync.mockResolvedValueOnce(success);
	await h.plugin.autoSyncFile(file);
	h.modify(file, auto + "changed");
	sync.mockResolvedValueOnce({response: response({}, 401), data: {}});
	await h.plugin.autoSyncFile(file);
	expect(Notice.messages[4]).toContain(t.SyncToken);
	await manual();
	expect(Notice.messages).toHaveLength(6);
});

it("combines clipboard failure with the result even if manual confirmations are off", async () => {
	h.plugin.settings.autoCopyNotionLink = true;
	h.plugin.settings.manualSyncSuccessNotice = false;
	const saved = globalThis.navigator;
	vi.stubGlobal("navigator", {clipboard: {writeText: vi.fn().mockRejectedValue(new Error("denied"))}});
	try {
		serveMarkdown();
		h.addFile("File.md", "hello");
		await manual();
		expect(Notice.messages).toEqual([t.SyncDone.replace("{filename}", "File") + "\n" + t.CopyErrorMessage]);
		expect(console.warn).toHaveBeenCalledOnce();
	} finally {
		vi.stubGlobal("navigator", saved);
	}
});

it.each(["normalized_content", "indentation_mismatch"])("shows only the verified result for %s", async code => {
	mockNotion(r => {
		if (!r.path.endsWith("/markdown")) return response(page());
		return response(r.method === "GET" ? markdown("") : markdown("Body", {warnings: [{code, message: "secret"}]}));
	});
	h.addFile("Demo.md", "Body");
	await manual();
	expect(Notice.messages).toHaveLength(1);
	expect(Notice.messages[0]).not.toContain("secret");
	if (code === "normalized_content") expect(Notice.messages[0]).toBe(t.SyncDone.replace("{filename}", "Demo"));
	else expect(Notice.messages[0]).not.toContain(t.SyncDone.replace("{filename}", "Demo"));
});

it("persists opt-in tracing and emits searchable, scoped events without payloads or raw errors", async () => {
	h.plugin.settings.debugLogging = true;
	h.plugin.settings.manualSyncSuccessNotice = false;
	await h.plugin.saveSettings();
	await h.plugin.loadSettings();
	h.plugin.commands.updateCommand();
	expect(h.plugin.settings.debugLogging).toBe(true);
	expect(h.plugin.settings.manualSyncSuccessNotice).toBe(false);
	h.addFile("PrivateFolder/Example.md", "---\npassword: private-value\n---\nsecret body");
	serveMarkdown();
	await manual();
	mockNotion(() => response({code: "unauthorized", message: "Bearer key-secret https://signed.test/x"}, 401));
	await manual();
	const log = vi.mocked(console.debug).mock.calls;
	const names = log.map(([name]) => name);
	const target = names.find(name => name.endsWith("manual target"));
	expect(target).toMatch(/^\[NotionNext\] #\d+ manual target$/);
	const scope = target!.slice(0, -6);
	expect(names).toContain(scope + "payload");
	expect(names).toContain(scope + "request.markdown");
	expect(names).toContain(scope + "success");
	expect(console.error).toHaveBeenCalledTimes(1);
	expect(console.error).toHaveBeenCalledWith(expect.stringContaining("failed SyncToken"),
		expect.objectContaining({status: 401, code: "unauthorized", stage: "update"}));
	const all = [...log, ...vi.mocked(console.error).mock.calls];
	expect(all.every(([name]) => name.startsWith("[NotionNext] "))).toBe(true);
	for (const secret of ["PrivateFolder", "private-value", "secret body", "Bearer", "key-secret", "https://", PAGE_ID, h.database.notionAPI]) {
		expect(JSON.stringify(all)).not.toContain(secret);
	}
});
