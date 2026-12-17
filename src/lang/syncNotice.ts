import {i18nConfig as t} from "./I18n";
import {causedByNotionBlockLimit, NotionRequestError} from "../upload/sync/NotionBlockClient";

// Keep diagnostic details for logs. Only translated, user-facing text goes into a Notice.
export class SyncNoticeError extends Error {
	constructor(readonly notice: string, diagnostic = notice) {
		super(diagnostic);
	}
}

export function syncNoticeText(error: unknown, fallback = t.SyncRetry): string {
	if (causedByNotionBlockLimit(error)) return t.NotionBlockLimit;
	if (error instanceof SyncNoticeError) return error.notice;
	if (error instanceof NotionRequestError) {
		switch (error.status) {
			case 400: return t.SyncInvalid;
			case 401: return t.SyncToken;
			case 403:
			case 404: return t.SyncAccess;
			case 529:
			case 429: return t.SyncThrottled;
		}
	}
	return fallback;
}
