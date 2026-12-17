import type {
	IncrementalSyncState,
	PageSyncState,
	MarkdownSyncPayload,
	SyncBlockRecord,
} from "./types";

export function migratePageIdentity(
	previous: PageSyncState,
	payload: MarkdownSyncPayload,
): PageSyncState | undefined {
	const legacy = payload.legacy;
	const next = payload.identityOnlySync;
	if (
		previous.pending ||
		(previous.identityVersion ?? 1) !== 1 ||
		!legacy ||
		!next ||
		next.diagnostics.some((item) => item.level === "error") ||
		Object.keys(previous.nodes).length !== legacy.sync.flat.length ||
		next.flat.length !== legacy.sync.flat.length
	)
		return undefined;
	const records: Record<string, SyncBlockRecord> = {};
	for (let index = 0; index < legacy.sync.flat.length; index++) {
		const oldNode = legacy.sync.flat[index];
		const nextNode = next.flat[index];
		const record = previous.nodes[oldNode.syncKey];
		if (
			!record ||
			record.contentHash !== oldNode.contentHash ||
			record.subtreeHash !== oldNode.subtreeHash ||
			record.nodeType !== oldNode.nodeType ||
			record.blockType !== legacy.blocksByKey[oldNode.syncKey]?.type ||
			JSON.stringify(record.path) !== JSON.stringify(oldNode.path) ||
			record.parentKey !== oldNode.parentKey ||
			JSON.stringify(record.childKeys) !==
				JSON.stringify(oldNode.childKeys) ||
			nextNode.nodeType !== oldNode.nodeType ||
			JSON.stringify(nextNode.path) !== JSON.stringify(oldNode.path)
		)
			return undefined;
		if (records[nextNode.syncKey]) return undefined;
		records[nextNode.syncKey] = {
			...record,
			syncKey: nextNode.syncKey,
			parentKey: nextNode.parentKey,
			childKeys: nextNode.childKeys,
			explicitKey: nextNode.identity.explicitKey,
			matchText: nextNode.identity.plainText?.slice(0, 256),
		};
	}
	if (JSON.stringify(previous.rootKeys) !== JSON.stringify(legacy.rootKeys))
		return undefined;
	return {
		...previous,
		identityVersion: 2,
		nodes: records,
		rootKeys: next.root.map((node) => node.syncKey),
	};
}

export function emptyIncrementalSyncState(): IncrementalSyncState {
	return { version: 1, pages: {} };
}

export function buildSyncStateKey(
	databaseAbName: string,
	pageId: string,
): string {
	return `${databaseAbName}:${normalizePageId(pageId)}`;
}

function validPendingLinks(value: unknown): value is Record<string, string | null> {
	return isRecord(value) && Object.entries(value).every(([key, id]) => {
		try {
			const pair = JSON.parse(key);
			return Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === "string")
				&& JSON.stringify(pair) === key && (id === null || (typeof id === "string" && id.length > 0));
		} catch {
			return false;
		}
	});
}

export function normalizeIncrementalSyncState(
	value: unknown,
): IncrementalSyncState {
	if (!isRecord(value) || value.version !== 1 || !isRecord(value.pages)) {
		return emptyIncrementalSyncState();
	}

	const pages: Record<string, PageSyncState> = {};
	for (const page of Object.values(value.pages)) {
		if (isPageSyncState(page)) {
			pages[buildSyncStateKey(page.databaseAbName, page.pageId)] = page;
		}
	}

	const attachmentUploads = isRecord(value.attachmentUploads)
		? Object.fromEntries(Object.entries(value.attachmentUploads).filter(([key, id]) => key.startsWith("[") && typeof id === "string" && id.length > 0))
		: undefined;
	return {version: 1, pages, ...(attachmentUploads ? {attachmentUploads} : {}),
		...(validPendingLinks(value.pendingLinks) ? {pendingLinks: value.pendingLinks} : {})};
}

export function validatePersistedSyncState(value: unknown): IncrementalSyncState {
	if (!isRecord(value) || value.version !== 1 || !isRecord(value.pages)) {
		throw new Error("Invalid Notion sync state file.");
	}
	for (const [key, page] of Object.entries(value.pages)) {
		if (!isPageSyncState(page) || key !== buildSyncStateKey(page.databaseAbName, page.pageId)) {
			throw new Error(`Invalid Notion sync mapping: ${key}`);
		}
	}
	if (value.pendingLinks !== undefined && !validPendingLinks(value.pendingLinks)) {
		throw new Error("Invalid pending Notion page links.");
	}
	const uploads = value.attachmentUploads;
	if (uploads !== undefined && (!isRecord(uploads) || Object.entries(uploads).some(([key, id]) =>
		!key.startsWith("[") || typeof id !== "string" || !id))) throw new Error("Invalid Notion attachment mappings.");
	return value as IncrementalSyncState;
}

export function getPageSyncState(
	state: IncrementalSyncState,
	databaseAbName: string,
	pageId: string,
): PageSyncState | undefined {
	return state.pages[buildSyncStateKey(databaseAbName, pageId)];
}

export function setPageSyncState(
	state: IncrementalSyncState,
	pageState: PageSyncState,
): IncrementalSyncState {
	return {
		...state,
		pages: {
			...state.pages,
			[buildSyncStateKey(pageState.databaseAbName, pageState.pageId)]:
				pageState,
		},
	};
}

export function removePageSyncState(
	state: IncrementalSyncState,
	databaseAbName: string,
	pageId: string,
): IncrementalSyncState {
	const key = buildSyncStateKey(databaseAbName, pageId);
	if (!(key in state.pages)) {
		return state;
	}

	const pages = { ...state.pages };
	delete pages[key];
	return {...state, pages};
}

function normalizePageId(pageId: string): string {
	return pageId.trim().replace(/-/g, "").toLowerCase();
}

function isPageSyncState(value: unknown): value is PageSyncState {
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		(value.identityVersion !== undefined &&
			value.identityVersion !== 1 &&
			value.identityVersion !== 2) ||
		(value.markdownVersion !== undefined && value.markdownVersion !== 1 && value.markdownVersion !== 2) ||
		typeof value.pageId !== "string" ||
		typeof value.databaseAbName !== "string" ||
		typeof value.filePath !== "string" ||
		(value.engine !== undefined &&
			value.engine !== "blocks" &&
			value.engine !== "markdown") ||
		(value.lastEditedTime !== undefined &&
			typeof value.lastEditedTime !== "string") ||
		(value.remoteFingerprint !== undefined && typeof value.remoteFingerprint !== "string") ||
		(value.attachmentPaths !== undefined && (!Array.isArray(value.attachmentPaths) ||
			!value.attachmentPaths.every(path => typeof path === "string"))) ||
		(value.propertyHash !== undefined && typeof value.propertyHash !== "string") ||
		(value.propertyDigests !== undefined && (!isRecord(value.propertyDigests) ||
			!Object.values(value.propertyDigests).every(item => typeof item === "string" && /^[a-f0-9]{32}$/.test(item)))) ||
		(value.managedCover !== undefined && typeof value.managedCover !== "boolean") ||
		!Array.isArray(value.rootKeys) ||
		!value.rootKeys.every((key) => typeof key === "string") ||
		!isRecord(value.nodes) ||
		typeof value.updatedAt !== "string"
	) {
		return false;
	}
	if (value.adoptingMarkdown !== undefined && (value.adoptingMarkdown !== true ||
		value.engine !== "blocks" || value.identityVersion !== 2 || value.rebuild !== undefined || !value.remoteFingerprint)) return false;
	if (value.pending !== undefined && !isPending(value.pending)) return false;
	if (value.rebuild !== undefined && !isRebuildPlan(value.rebuild)) return false;
	if (
		value.engine === "markdown" &&
		(!isRecord(value.markdown) ||
			typeof value.markdown.localHash !== "string" ||
			typeof value.markdown.remoteHash !== "string")
	) {
		return false;
	}

	return Object.values(value.nodes).every(isSyncBlockRecord);
}

function isPending(value: unknown): boolean {
	return (
		isRecord(value) &&
		typeof value.payloadHash === "string" &&
		typeof value.uncertain === "boolean" &&
		Array.isArray(value.done) &&
		value.done.every((item) => typeof item === "string") &&
		Array.isArray(value.operations) &&
		value.operations.every(isOperation) &&
		isRecord(value.blockIds) &&
		Object.values(value.blockIds).every((id) => typeof id === "string") &&
		isRecord(value.appended) &&
		Object.values(value.appended).every(
			(items) =>
				Array.isArray(items) &&
				items.every(
					(item) =>
						isRecord(item) &&
						Array.isArray(item.path) &&
						item.path.every(
							(part) => Number.isInteger(part) && part >= 0,
						) &&
						isRecord(item.block) &&
						typeof item.block.id === "string",
				),
		) &&
		(value.lastEditedTime === undefined || typeof value.lastEditedTime === "string") &&
		(value.targetNodes === undefined || (isRecord(value.targetNodes) && Object.values(value.targetNodes).every(isNodeSnapshot))) &&
		(value.appendAnchors === undefined || (isRecord(value.appendAnchors) && Object.values(value.appendAnchors).every(isAppendAnchor))) &&
		(value.inFlight === undefined || (value.uncertain && isPendingWrite(value.inFlight, value.operations)))
	);
}

function isAppendAnchor(value: unknown): boolean {
	return isRecord(value) && typeof value.parentId === "string" && isRecord(value.position) && (
		value.position.type === "start" || value.position.type === "end"
		|| (value.position.type === "after_block" && isRecord(value.position.after_block) && typeof value.position.after_block.id === "string")
	);
}

function isPendingWrite(value: unknown, operations: Record<string, any>[]): boolean {
	if (!isRecord(value) || typeof value.operationId !== "string") return false;
	const id = /^(write|delete)-(\d+)$/.exec(value.operationId);
	const operation = id && operations[Number(id[2])];
	if (!operation) return false;
	if (value.type === "delete") {
		return id[1] === "delete" && ["delete", "replace"].includes(operation.type) && operation.blockId === value.blockId;
	}
	if (id[1] !== "write") return false;
	if (value.type === "patch") return operation.type === "patch" && operation.blockId === value.blockId && isRecord(value.block);
	return value.type === "append" && ["append", "replace"].includes(operation.type) && isAppendAnchor(value)
		&& Array.isArray(value.children) && value.children.length > 0 && value.children.every(child => isRecord(child) && typeof child.type === "string")
		&& (value.committedIds === undefined || Array.isArray(value.committedIds)
			&& value.committedIds.length === value.children.length
			&& value.committedIds.every(id => typeof id === "string") && new Set(value.committedIds).size === value.children.length)
		&& Array.isArray(value.paths) && value.paths.length === value.children.length
		&& value.paths.every(path => Array.isArray(path) && path.length > 0 && path.every(part => Number.isInteger(part) && part >= 0));
}

function isRebuildPlan(value: unknown): boolean {
	return isRecord(value) && Array.isArray(value.oldBlockIds) && value.oldBlockIds.every(id => typeof id === "string")
		&& Array.isArray(value.protectedBlockIds) && value.protectedBlockIds.every(id => typeof id === "string" && !value.oldBlockIds.includes(id))
		&& isRecord(value.payload) && Array.isArray(value.payload.blocks) && isRecord(value.payload.blocksByKey)
		&& Array.isArray(value.payload.rootKeys) && isRecord(value.payload.sync) && Array.isArray(value.payload.sync.root)
		&& Array.isArray(value.payload.sync.diagnostics) && Array.isArray(value.payload.sync.flat);
}

function isOperation(value: unknown): boolean {
	if (
		!isRecord(value) ||
		!["keep", "patch", "append", "replace", "delete"].includes(value.type)
	)
		return false;
	if (
		value.type !== "append" &&
		(typeof value.previousKey !== "string" ||
			typeof value.blockId !== "string")
	)
		return false;
	if (
		value.type !== "delete" &&
		(typeof value.syncKey !== "string" ||
			(value.parentKey !== undefined &&
				typeof value.parentKey !== "string"))
	)
		return false;
	if (value.siblingKeys !== undefined && (value.type !== "append" ||
		!Array.isArray(value.siblingKeys) || value.siblingKeys[0] !== value.syncKey ||
		!value.siblingKeys.every(key => typeof key === "string") ||
		new Set(value.siblingKeys).size !== value.siblingKeys.length)) return false;
	return (
		!["patch", "append", "replace"].includes(value.type) ||
		(isRecord(value.block) && typeof value.block.type === "string")
	);
}

function isSyncBlockRecord(value: unknown): boolean {
	return isRecord(value) && typeof value.blockId === "string" && isNodeSnapshot(value);
}

function isNodeSnapshot(value: unknown): boolean {
	return (
		isRecord(value) &&
		(value.explicitKey === undefined ||
			typeof value.explicitKey === "string") &&
		typeof value.syncKey === "string" &&
		typeof value.nodeType === "string" &&
		typeof value.blockType === "string" &&
		(value.stability === "stable" || value.stability === "opaque") &&
		(value.parentKey === undefined ||
			typeof value.parentKey === "string") &&
		Array.isArray(value.childKeys) &&
		value.childKeys.every((key) => typeof key === "string") &&
		typeof value.order === "number" &&
		Array.isArray(value.path) &&
		value.path.every((part) => typeof part === "number") &&
		typeof value.contentHash === "string" &&
		typeof value.subtreeHash === "string" &&
		(value.recoveryHash === undefined || typeof value.recoveryHash === "string") &&
		(value.matchText === undefined || typeof value.matchText === "string")
	);
}

function isRecord(value: unknown): value is Record<string, any> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
