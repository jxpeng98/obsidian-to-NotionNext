import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createHarness, DATA_SOURCE_ID, type Harness, PAGE_ID, serveMarkdown} from "./harness";
import {makePayload, stateFromPayload} from "../unit/helpers";

const statePath = ".obsidian/plugins/share-to-notionnext/sync-state.json";
let harness: Harness;

beforeEach(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	harness = await createHarness();
});
afterEach(() => harness?.plugin.onunload());

async function seedLegacyState() {
	const page = stateFromPayload(makePayload("Original"));
	const state = {version: 1, pages: {"notes:page1": page}, attachmentUploads: {'["db","file.png",4,7]': "upload-1"}};
	harness.pluginFiles.clear();
	await harness.plugin.saveData({...harness.plugin.settings, syncState: state});
	return state;
}

describe("moving state out of data.json", () => {
	it("upgrades a 2.8.4 database without a data source or baseline and keeps the linked page", async () => {
		const {dataSourceID, ...oldDatabase} = harness.database;
		const oldSettings = {autoSync: true, autoSyncDelay: 7, autoSyncSuccessNotice: false,
			NotionLinkDisplay: false, autoCopyNotionLink: false, autoSyncFrontmatterKey: "my-target",
			databaseDetails: {notes: oldDatabase}};
		harness.pluginFiles.clear();
		await harness.plugin.saveData(oldSettings);
		await harness.plugin.loadSettings();
		const {requests} = serveMarkdown("Original");
		const file = harness.addFile("Legacy.md", `---\nmy-target: [notes]\nNotionID-notes: ${PAGE_ID}\n---\nOriginal`);
		await harness.plugin.autoSyncFile(file);
		await harness.plugin.loadSettings();
		expect(await harness.plugin.loadData()).toMatchObject(oldSettings);
		expect(harness.plugin.settings.databaseDetails.notes.dataSourceID).toBe(DATA_SOURCE_ID);
		expect(harness.plugin.getPageSyncState("notes", PAGE_ID)).toMatchObject({filePath: file.path, engine: "markdown"});
		expect(requests.some(r => r.method === "POST" || r.method === "DELETE" ||
			(r.method === "PATCH" && r.path.endsWith("/markdown")))).toBe(false);
		expect(harness.app.fileManager.processFrontMatter).not.toHaveBeenCalled();
	});

	it.each(["different", "corrupt"])("preserves both copies and blocks sync when the migration target is %s", async fault => {
		const legacy = await seedLegacyState();
		const raw = fault === "corrupt" ? '{"version":' : JSON.stringify({version: 1, pages: {}});
		harness.pluginFiles.set(statePath, raw);
		harness.pluginFiles.set(statePath + ".bak", JSON.stringify(legacy));
		await harness.plugin.loadSettings();
		await harness.plugin.saveSettings();
		await harness.plugin.loadSettings();
		const {requests} = serveMarkdown();
		await expect(harness.sync(harness.addFile("Blocked.md", "Draft"))).rejects.toThrow("sync state could not be loaded");
		expect(requests).toEqual([]);
		expect((await harness.plugin.loadData()).syncState).toEqual(legacy);
		expect(harness.pluginFiles.get(statePath)).toBe(raw);
		expect(harness.pluginFiles.get(statePath + ".bak")).toBe(JSON.stringify(legacy));
	});

	it("verifies the new file and removes legacy state only after that write", async () => {
		const legacy = await seedLegacyState();
		const saveData = vi.spyOn(harness.plugin, "saveData");
		await harness.plugin.loadSettings();
		expect(JSON.parse(harness.pluginFiles.get(statePath)!)).toEqual(legacy);
		expect(await harness.plugin.loadData()).not.toHaveProperty("syncState");
		const reads = harness.app.vault.adapter.read.mock.invocationCallOrder;
		expect(reads[reads.length - 1]).toBeLessThan(saveData.mock.invocationCallOrder[0]);
	});

	it("preserves legacy settings and retries migration when it could not write the new file", async () => {
		const legacy = await seedLegacyState();
		harness.app.vault.adapter.write.mockRejectedValueOnce(new Error("Disk write failed"));
		await harness.plugin.loadSettings();
		expect((await harness.plugin.loadData()).syncState).toEqual(legacy);
		expect(harness.pluginFiles.has(statePath)).toBe(false);
		const file = harness.addFile("Notes/CannotSync.md", "Body");
		await expect(harness.sync(file)).rejects.toThrow("sync state could not be loaded");
		await harness.plugin.loadSettings();
		expect(JSON.parse(harness.pluginFiles.get(statePath)!)).toEqual(legacy);
		expect(await harness.plugin.loadData()).not.toHaveProperty("syncState");
	});

	it("loads the previous checkpoint if interrupted while replacing the live file", async () => {
		const legacy = await seedLegacyState();
		await harness.plugin.loadSettings();
		harness.pluginFiles.set(statePath + ".bak", harness.pluginFiles.get(statePath)!);
		harness.pluginFiles.delete(statePath);
		await harness.plugin.loadSettings();
		expect(harness.plugin.getPageSyncState("notes", "page-1")).toEqual(legacy.pages["notes:page1"]);
		expect(harness.pluginFiles.has(statePath)).toBe(true);
	});

	it("coalesces queued saves without losing changes for different pages", async () => {
		const first = stateFromPayload(makePayload("First"));
		const second = {...stateFromPayload(makePayload("Second")), pageId: "page-2"};
		harness.app.vault.adapter.write.mockClear();
		await Promise.all([harness.plugin.setPageSyncState(first), harness.plugin.setPageSyncState(second)]);
		expect(harness.app.vault.adapter.write).toHaveBeenCalledTimes(1);
		await harness.plugin.loadSettings();
		expect(harness.plugin.getPageSyncState("notes", "page-1")).toEqual(first);
		expect(harness.plugin.getPageSyncState("notes", "page-2")).toEqual(second);
	});
});

it("keeps 10,000 mappings intact across a mixed batch without mutating the previous snapshot", async () => {
	const {plugin, pluginFiles, app} = harness;
	const template = stateFromPayload(makePayload("Initial"));
	const pages = Object.fromEntries(Array.from({length: 10_000}, (_, i) => [
		`notes:page${i}`, {...template, pageId: `page-${i}`, rootKeys: [], nodes: {}, filePath: `Notes/${i}.md`},
	]));
	pluginFiles.set(statePath, JSON.stringify({version: 1, pages}));
	await plugin.loadSettings();
	const before = plugin.settings.syncState;
	const changed = Array.from({length: 100}, (_, i) => ({...pages[`notes:page${i}`], updatedAt: "changed"}));
	app.vault.adapter.write.mockClear();
	await Promise.all([
		...changed.map(page => plugin.setPageSyncState(page)),
		plugin.removePageSyncState("notes", "page-3"),
		plugin.confirmAttachmentUploads({'["image"]': "uploaded"}),
		plugin.setPageSyncState({...changed[0], updatedAt: "latest"}),
		plugin.setPageSyncState({...changed[3], pageId: "extra"}),
	]);
	expect(app.vault.adapter.write).toHaveBeenCalledTimes(1);
	expect(before.pages["notes:page3"]).toEqual(pages["notes:page3"]);
	expect(before.pages["notes:page0"]).toEqual(pages["notes:page0"]);
	expect(before.pages["notes:extra"]).toBeUndefined();
	await plugin.loadSettings();
	expect(Object.keys(plugin.settings.syncState.pages)).toHaveLength(10_000);
	expect(plugin.getPageSyncState("notes", "page-0")?.updatedAt).toBe("latest");
	expect(plugin.getPageSyncState("notes", "page-3")).toBeUndefined();
	expect(plugin.getPageSyncState("notes", "extra")?.updatedAt).toBe("changed");
	expect(plugin.getPageSyncState("notes", "page-9999")).toEqual(pages["notes:page9999"]);
	expect(plugin.getAttachmentUploadId('["image"]')).toBe("uploaded");
	for (const page of changed.slice(1)) {
		if (page.pageId !== "page-3") expect(plugin.getPageSyncState("notes", page.pageId)).toEqual(page);
	}
}, 30_000);

it("retains invalid legacy records through a settings save and restart", async () => {
	const legacy = await seedLegacyState();
	const raw = {...legacy, pages: {...legacy.pages, broken: {pending: {uncertain: true}}}};
	await harness.plugin.saveData({...harness.plugin.settings, syncState: raw});
	await harness.plugin.loadSettings();
	await harness.plugin.saveSettings();
	await harness.plugin.loadSettings();
	expect((await harness.plugin.loadData()).syncState).toEqual(raw);
	expect(harness.pluginFiles.has(statePath)).toBe(false);
	expect(() => harness.plugin.assertSyncStateAvailable()).toThrow();
});

it("discards all changes in a failed batch before the next save", async () => {
	const first = stateFromPayload(makePayload("First"));
	const second = {...first, pageId: "page-2"};
	await harness.plugin.confirmAttachmentUploads({'["existing"]': "kept"});
	harness.app.vault.adapter.write.mockRejectedValueOnce(new Error("Disk full"));
	const results = await Promise.allSettled([harness.plugin.setPageSyncState(first), harness.plugin.setPageSyncState(second)]);
	expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
	expect(harness.plugin.settings.syncState.pages).toEqual({});
	await harness.plugin.confirmAttachmentUploads({'["new"]': "confirmed"});
	await harness.plugin.loadSettings();
	expect(harness.plugin.settings.syncState.pages).toEqual({});
	expect(harness.plugin.getAttachmentUploadId('["existing"]')).toBe("kept");
});

it("rebases concurrent edits on the last successful write when an in-flight save fails", async () => {
	let rejectWrite!: (error: Error) => void;
	let started!: () => void;
	const writing = new Promise<void>(resolve => { started = resolve; });
	harness.app.vault.adapter.write.mockImplementationOnce(() => new Promise<void>((_, reject) => {
		rejectWrite = reject;
		started();
	}));
	const failed = harness.plugin.setPageSyncState(stateFromPayload(makePayload("First")));
	await writing;
	const next = harness.plugin.confirmAttachmentUploads({'["new"]': "confirmed"});
	rejectWrite(new Error("Disk full"));
	await expect(failed).rejects.toThrow("Disk full");
	await next;
	await harness.plugin.loadSettings();
	expect(harness.plugin.getAttachmentUploadId('["new"]')).toBe("confirmed");
	expect(harness.plugin.settings.syncState.pages).toEqual({});
});

it("keeps a successful replacement when only backup cleanup fails", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const page = stateFromPayload(makePayload("First"));
	await harness.plugin.setPageSyncState(page);
	harness.app.vault.adapter.rename.mockRejectedValueOnce(new Error("Destination exists"));
	harness.app.vault.adapter.remove.mockRejectedValueOnce(new Error("Busy"));
	await harness.plugin.confirmAttachmentUploads({'["new"]': "confirmed"});
	expect(harness.plugin.getAttachmentUploadId('["new"]')).toBe("confirmed");
	await harness.plugin.loadSettings();
	expect(harness.plugin.getAttachmentUploadId('["new"]')).toBe("confirmed");
	expect(harness.plugin.getPageSyncState("notes", "page-1")).toEqual(page);
});

function refuseOverwrite() {
	const adapter = harness.app.vault.adapter;
	const rename = adapter.rename.getMockImplementation()!;
	adapter.rename.mockImplementation(async (from, to) => {
		if (harness.pluginFiles.has(to)) throw new Error("Destination exists");
		return rename(from, to);
	});
	return adapter;
}

async function slowTemporaryWrite() {
	const adapter = refuseOverwrite();
	await harness.plugin.confirmAttachmentUploads({'["old"]': "kept"});
	await harness.plugin.confirmAttachmentUploads({'["more"]': "kept"});
	adapter.rename.mockClear();
	adapter.remove.mockClear();
	adapter.write.mockClear();
	const write = adapter.write.getMockImplementation()!;
	let resume!: () => void;
	const paused = new Promise<void>(resolve => { resume = resolve; });
	let started!: () => void;
	const staging = new Promise<void>(resolve => { started = resolve; });
	adapter.write.mockImplementationOnce(async (path, data) => {
		await write(path, data);
		started();
		await paused;
	});
	const save = (id: string) => harness.plugin.setPageSyncState({...stateFromPayload(makePayload(id)), pageId: id});
	const first = save("A");
	await staging;
	return {adapter, first, resume, save};
}

it("installs three checkpoints once when two arrive during a slow temporary write", async () => {
	const {adapter, first, resume, save} = await slowTemporaryWrite();
	const second = save("B");
	const third = save("C");
	expect(harness.plugin.settings.syncState.pages).toEqual({});
	resume();
	await Promise.all([first, second, third]);
	expect(adapter.write).toHaveBeenCalledTimes(2);
	expect(adapter.rename.mock.calls).toEqual([[statePath, statePath + ".bak"], [statePath + ".tmp", statePath]]);
	expect(adapter.remove).toHaveBeenCalledTimes(1);
	await harness.plugin.loadSettings();
	for (const id of ["A", "B", "C"]) expect(harness.plugin.getPageSyncState("notes", id)?.pageId).toBe(id);
});

it("separates time waiting to join a batch from the actual state write without logging identifiers", async () => {
	harness.plugin.settings.debugLogging = true;
	const log = vi.spyOn(console, "debug").mockImplementation(() => {});
	const now = vi.spyOn(Date, "now").mockReturnValue(10000);
	const {first, resume, save} = await slowTemporaryWrite();
	now.mockReturnValue(11000);
	const second = save("Private");
	now.mockReturnValue(14000);
	resume();
	await Promise.all([first, second]);
	const stages = log.mock.calls.filter(([label]) => label === "[NotionNext] timing").map(([, data]) => data);
	expect(stages).toContainEqual({stage: "stateQueue", elapsedMs: 3000, startedHidden: false, endedHidden: false});
	expect(stages).toContainEqual({stage: "stateWrite", elapsedMs: 4000, startedHidden: false, endedHidden: false});
	expect(JSON.stringify(stages)).not.toContain("Private");
});

it("replays the queued batch alone after a failed installation", async () => {
	const {adapter, first, resume, save} = await slowTemporaryWrite();
	const rename = adapter.rename.getMockImplementation()!;
	adapter.rename.mockImplementationOnce(rename).mockRejectedValueOnce(new Error("Install failed"));
	const second = save("B");
	resume();
	await expect(first).rejects.toThrow("Install failed");
	await second;
	await harness.plugin.loadSettings();
	expect(harness.plugin.getPageSyncState("notes", "A")).toBeUndefined();
	expect(harness.plugin.getPageSyncState("notes", "B")?.pageId).toBe("B");
	expect(harness.plugin.getAttachmentUploadId('["old"]')).toBe("kept");
});

it("does not acknowledge either checkpoint if the second staging write fails and the disk stays full", async () => {
	const {adapter, first, resume, save} = await slowTemporaryWrite();
	const stable = harness.pluginFiles.get(statePath);
	const second = save("B");
	adapter.write.mockRejectedValue(new Error("Disk full"));
	resume();
	const results = await Promise.allSettled([first, second]);
	expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
	expect(adapter.rename).not.toHaveBeenCalled();
	expect(harness.pluginFiles.get(statePath)).toBe(stable);
	await harness.plugin.loadSettings();
	expect(harness.plugin.settings.syncState.pages).toEqual({});
});

it("seals the combined snapshot before refreshing the temporary file", async () => {
	const {adapter, first, resume, save} = await slowTemporaryWrite();
	const second = save("B");
	const write = adapter.write.getMockImplementation()!;
	let third!: Promise<void>;
	adapter.write.mockImplementationOnce(async (path, data) => {
		third = save("C");
		await write(path, data);
	});
	resume();
	await Promise.all([first, second]);
	await third;
	expect(adapter.rename).toHaveBeenCalledTimes(4);
	await harness.plugin.loadSettings();
	for (const id of ["A", "B", "C"]) expect(harness.plugin.getPageSyncState("notes", id)?.pageId).toBe(id);
});

it("avoids repeated failed overwrites and metadata probes on backup-only adapters", async () => {
	const adapter = refuseOverwrite();
	for (const id of ["1", "2"]) await harness.plugin.confirmAttachmentUploads({[JSON.stringify([id])]: id});
	adapter.exists.mockClear();
	adapter.rename.mockClear();
	await harness.plugin.confirmAttachmentUploads({'["3"]': "3"});
	expect(adapter.rename.mock.calls).toEqual([[statePath, statePath + ".bak"], [statePath + ".tmp", statePath]]);
	expect(adapter.exists).not.toHaveBeenCalled();
	expect(harness.pluginFiles.has(statePath + ".bak")).toBe(false);
	await harness.plugin.loadSettings();
	expect(harness.plugin.getAttachmentUploadId('["3"]')).toBe("3");
});

it("recovers from stale backups and rolls back a failed installation after learning the adapter", async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const adapter = refuseOverwrite();
	await harness.plugin.confirmAttachmentUploads({'["one"]': "1"});
	adapter.remove.mockRejectedValueOnce(new Error("Busy"));
	await harness.plugin.confirmAttachmentUploads({'["two"]': "2"});
	expect(harness.pluginFiles.has(statePath + ".bak")).toBe(true);
	await harness.plugin.confirmAttachmentUploads({'["three"]': "3"});
	const stable = harness.pluginFiles.get(statePath);
	const rename = adapter.rename.getMockImplementation()!;
	adapter.rename.mockImplementationOnce(rename).mockRejectedValueOnce(new Error("Install failed"));
	await expect(harness.plugin.confirmAttachmentUploads({'["four"]': "4"})).rejects.toThrow("Install failed");
	expect(harness.pluginFiles.get(statePath)).toBe(stable);
	await harness.plugin.loadSettings();
	expect(harness.plugin.getAttachmentUploadId('["three"]')).toBe("3");
	expect(harness.plugin.getAttachmentUploadId('["four"]')).toBeUndefined();
});

it("keeps the only recovery copy if the live file is missing and installation fails", async () => {
	const adapter = refuseOverwrite();
	await harness.plugin.confirmAttachmentUploads({'["one"]': "1"});
	await harness.plugin.confirmAttachmentUploads({'["two"]': "2"});
	const stable = harness.pluginFiles.get(statePath)!;
	harness.pluginFiles.set(statePath + ".bak", stable);
	harness.pluginFiles.delete(statePath);
	adapter.rename.mockRejectedValueOnce(new Error("Missing source")).mockRejectedValueOnce(new Error("Disk error"));
	await expect(harness.plugin.confirmAttachmentUploads({'["three"]': "3"})).rejects.toThrow("Disk error");
	expect(harness.pluginFiles.get(statePath + ".bak")).toBe(stable);
	await harness.plugin.loadSettings();
	expect(harness.plugin.getAttachmentUploadId('["two"]')).toBe("2");
	expect(harness.plugin.getAttachmentUploadId('["three"]')).toBeUndefined();
});
