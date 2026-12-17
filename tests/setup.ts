import {afterEach, beforeEach, vi} from "vitest";
import {Notice, requestUrl} from "./mocks/obsidian";

vi.stubGlobal("window", {
	localStorage: {getItem: () => "en"},
	navigator: {language: "en"},
	setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
});

beforeEach(() => {
	Notice.messages.length = 0;
	vi.stubGlobal("document", Object.assign(new EventTarget(), {hidden: false}));
	requestUrl.mockReset().mockRejectedValue(new Error("Unexpected request: configure the local Notion mock"));
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Live network requests are disabled in local tests"));
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});
