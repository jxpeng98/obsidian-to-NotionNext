import {SyncNoticeError} from "src/lang/syncNotice";
import {i18nConfig} from "src/lang/I18n";
interface NotionParent {
	type?: unknown;
	database_id?: unknown;
	data_source_id?: unknown;
}

interface NotionPageState {
	in_trash?: unknown;
}

interface NotionDataSource {
	id?: unknown;
}

export function notionIdsEqual(left: unknown, right: unknown): boolean {
	const normalizedLeft = normalizeNotionId(left);
	const normalizedRight = normalizeNotionId(right);
	return !!normalizedLeft && normalizedLeft === normalizedRight;
}

export function isExpectedDatabaseParent(
	parent: NotionParent | null | undefined,
	databaseId: string,
	dataSourceId?: string,
): boolean {
	if (dataSourceId) {
		return parent?.type === "data_source_id"
			&& notionIdsEqual(parent.data_source_id, dataSourceId)
			&& (
				parent.database_id === undefined
				|| notionIdsEqual(parent.database_id, databaseId)
			);
	}

	if (parent?.type === "database_id") {
		return notionIdsEqual(parent.database_id, databaseId);
	}

	if (parent?.type === "data_source_id") {
		return notionIdsEqual(parent.database_id, databaseId)
			|| notionIdsEqual(parent.data_source_id, databaseId);
	}

	return false;
}

export function selectDataSourceId(dataSources: NotionDataSource[], configuredId?: string): string {
	const ids = dataSources
		.map((source) => typeof source?.id === "string" ? source.id.trim() : "")
		.filter(Boolean);
	if (configuredId?.trim()) {
		const matched = ids.find((id) => notionIdsEqual(id, configuredId));
		if (!matched) {
			throw new SyncNoticeError(i18nConfig.SyncSourceMismatch);
		}
		return matched;
	}

	if (ids.length === 1) {
		return ids[0];
	}
	if (ids.length === 0) {
		throw new SyncNoticeError(i18nConfig.SyncSourceMissing);
	}
	throw new SyncNoticeError(i18nConfig.SyncSourceMultiple);
}

export function isPageInTrash(page: NotionPageState | null | undefined): boolean {
	return page?.in_trash === true;
}

export function pageLastEditedTimeChanged(expected: unknown, actual: unknown): boolean {
	return typeof expected === "string"
		&& typeof actual === "string"
		&& expected !== actual;
}

function normalizeNotionId(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}

	const normalized = value.trim().replace(/-/g, "").toLowerCase();
	return normalized || undefined;
}
