import {en} from "./locale/en";
import {zh} from "./locale/zh";
import {ja} from "./locale/ja";

export const I18n = {en, zh, ja} satisfies Record<string, typeof en>;

export function resolveLanguage(stored?: string | null, browser?: string): keyof typeof I18n {
	for (const value of [stored, browser]) {
		const code = value?.toLowerCase().split(/[-_]/)[0];
		if (code === "en" || code === "zh" || code === "ja") return code;
	}
	return "en";
}

function storedLanguage(): string | null {
	try {
		return window.localStorage.getItem("language");
	} catch {
		return null;
	}
}

export const i18nConfig = {...I18n[resolveLanguage(storedLanguage(), globalThis.navigator?.language)]};

export function shareCommandName(fullName: string, alias: string): string {
	return i18nConfig.ShareCommand.replace(/\{database\}|\{alias\}/g, key => key === "{database}" ? fullName : alias);
}
