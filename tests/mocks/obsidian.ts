import {vi} from "vitest";
import type {RequestUrlParam, RequestUrlResponse} from "obsidian";

export class TFile {}

// Only the host boundaries are simulated; the plugin lifecycle and sync code run normally.
export class Plugin {
	private data: unknown;
	constructor(public app: unknown, public manifest: unknown) {}
	async loadData() { return structuredClone(this.data); }
	async saveData(data: unknown) { this.data = structuredClone(data); }
	addRibbonIcon() {}
	addSettingTab() {}
	addCommand() {}
}

export class Notice {
	static messages: string[] = [];
	constructor(message: string) { Notice.messages.push(message); }
	noticeEl = {style: {color: ""}};
}

export class PluginSettingTab {}
export class Modal {}
export class FuzzySuggestModal {}
export function addIcon() {}

export function normalizePath(path: string): string {
	return path;
}

export const requestUrl = vi.fn(async (_options: RequestUrlParam): Promise<RequestUrlResponse> => {
	throw new Error("requestUrl is not implemented in unit tests");
});
