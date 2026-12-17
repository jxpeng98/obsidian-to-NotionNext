import {SyncNoticeError} from "src/lang/syncNotice";
import {i18nConfig} from "src/lang/I18n";
import {recoveryHash, verifyRecoveredTree} from "./RecoveryCheck";
import {
	appendBlocksDeep,
	validateBlocksForAppend,
	hashContent,
	type AppendBlocksDeepOptions,
} from "@jxpeng98/martian";
import {assertAdditivePlan} from "./MarkdownAdoption";
import { diffBlocks } from "./BlockDiff";
import { rollForward, snapshotNodes } from "./BlockProgress";
import { containsProtectedContent, hasMergedCells } from "./BlockRebuild";
import { flattenDeepAppendNodes } from "./BlockTree";
import { matchesCommittedPayload, matchesPayload, NotionBlockClient } from "./NotionBlockClient";
import type {
	BlockDiffResult,
	BlockOperation,
	BlockPosition,
	CurrentSyncNode,
	MarkdownSyncPayload,
	PageSyncState,
	SyncBlockRecord,
	BlockSyncProgress,
	PendingBlockWrite,
} from "./types";

type AppendOptions = AppendBlocksDeepOptions & {onCommitted?: (ids: string[]) => Promise<void>};

export class FullReplaceRequiredError extends SyncNoticeError {
	constructor(message: string, notice = i18nConfig.SyncUnsafe) {
		super(notice, message);
		this.name = "FullReplaceRequiredError";
	}
}

export interface SyncBlocksParams {
	pageId: string;
	databaseAbName: string;
	filePath: string;
	previous?: PageSyncState;
	payload: MarkdownSyncPayload;
	plannedDiff?: BlockDiffResult;
	onProgress?: (progress: BlockSyncProgress, checkpoint: "before" | "confirmed" | "rejected" | "clear") => Promise<void>;
}

export function hasConfirmedBlockWrites(progress: BlockSyncProgress | undefined): boolean {
	return !!(progress?.done.length || Object.values(progress?.appended ?? {}).some(mappings => mappings.length));
}

export function blockPayloadHash(payload: MarkdownSyncPayload): string {
	return hashContent({
		version: payload.sync.identityVersion ?? 1,
		nodes: payload.sync.flat.map((node) => [
			node.syncKey,
			node.contentHash,
			node.path,
		]),
	});
}

// Martian splits each run at the actual HTTP byte/count limits. Paths in
// checkpoints are relative to this run, including its nested descendants.
function groupAppends(operations: BlockOperation[]): BlockOperation[] {
	const grouped: BlockOperation[] = [];
	for (const op of operations) {
		const previous = grouped[grouped.length - 1];
		if (op.type === "append" && previous?.type === "append" && previous.parentKey === op.parentKey) {
			(previous.siblingKeys ??= [previous.syncKey]).push(op.syncKey);
		} else grouped.push(op);
	}
	return grouped;
}

function matchesRecoveryPayload(actual: any, expected: any): boolean {
	if (matchesPayload(actual, expected)) return true;
	const digest = recoveryHash(expected);
	return !!digest && digest === recoveryHash(actual);
}

export class BlockSyncService {
	constructor(private readonly client: NotionBlockClient) {}

	async prepare(previous: PageSyncState, payload: MarkdownSyncPayload): Promise<{state: PageSyncState; confirmedWrite: boolean}> {
		if (!previous.pending) return {state: previous, confirmedWrite: false};
		const pending = structuredClone(previous.pending);
		let confirmedWrite = false;
		if (pending.uncertain) {
			const mounted = new Map<string, string>();
			confirmedWrite = await this.reconcileWrite(previous, pending, mounted);
			pending.uncertain = false;
			delete pending.inFlight;
			if (confirmedWrite && !previous.rebuild) {
				// Matching one request proves nothing about edits elsewhere on the page.
				const expected = rollForward(previous, pending);
				for (const node of Object.values(expected.nodes)) {
					node.recoveryHash = mounted.get(node.blockId) ?? node.recoveryHash;
				}
				await verifyRecoveredTree(this.client, expected);
			}
		}
		const state = {...previous, pending};
		if (pending.payloadHash === blockPayloadHash(payload)) return {state, confirmedWrite};
		try {
			return {state: rollForward(state, pending), confirmedWrite};
		} catch (error) {
			throw new FullReplaceRequiredError(`Cannot roll forward the interrupted sync. ${(error as Error).message}`);
		}
	}

	private async reconcileWrite(previous: PageSyncState, pending: BlockSyncProgress, mounted: Map<string, string>): Promise<boolean> {
		const write = pending.inFlight;
		const unresolved = () => new FullReplaceRequiredError("Cannot confirm the result of an interrupted block write.");
		if (!write) throw unresolved();
		if (write.type === "patch" || write.type === "delete") {
			const block = await this.client.retrieveBlock(write.blockId);
			if (block?.id !== write.blockId) throw unresolved();
			if (write.type === "delete") {
				if (block.in_trash === false) return false;
				if (block.in_trash !== true) throw unresolved();
			} else {
				if (block.in_trash || !matchesRecoveryPayload(block, write.block)) throw unresolved();
				const operation = pending.operations[Number(write.operationId.slice("write-".length))];
				if (operation?.type !== "patch" || operation.blockId !== write.blockId) throw unresolved();
				pending.blockIds[operation.syncKey] = write.blockId;
			}
			pending.done.push(write.operationId);
			return true;
		}

		const siblings = await this.client.listChildren(write.parentId);
		const known = new Set([
			...Object.values(previous.nodes).map(node => node.blockId),
			...Object.values(pending.blockIds),
			...Object.values(pending.appended).flatMap(mappings => mappings.map(mapping => mapping.block.id)),
			...previous.rebuild?.oldBlockIds ?? [],
			...previous.rebuild?.protectedBlockIds ?? [],
		]);
		const position = write.position;
		let index = 0;
		if (position.type === "end") index = Math.max(0, siblings.length - write.children.length);
		if (position.type === "after_block") {
			index = siblings.findIndex(block => block.id === position.after_block.id) + 1;
			if (!index) throw unresolved();
		}
		const window = siblings.slice(index, index + write.children.length);
		if (write.committedIds && write.committedIds.some((id, i) => window[i]?.id !== id)) throw unresolved();
		if (window.every(block => known.has(block.id))) return false;
		if (window.length !== write.children.length || window.some(block => known.has(block.id) || block.in_trash)) throw unresolved();
		const next = siblings[index + window.length];
		const prior = siblings[index - 1];
		if ((position.type === "end" && prior && !known.has(prior.id))
			|| (position.type !== "end" && next && !known.has(next.id))) throw unresolved();
		for (const [i, expected] of write.children.entries()) {
			const actual = window[i];
			const children = expected[expected.type]?.children;
			if (children?.length) {
				actual[actual.type] = {...actual[actual.type], children: await this.client.listChildren(actual.id)};
			}
			if (!(write.committedIds ? matchesCommittedPayload(actual, expected) : matchesRecoveryPayload(actual, expected))) throw unresolved();
			// The local placeholder is replaced only at send time. Pin this
			// verified upload to its actual block for the second, whole-tree read.
			if (expected[expected.type]?.type === "file_upload") {
				const digest = recoveryHash(actual);
				if (!digest) throw unresolved();
				mounted.set(actual.id, digest);
			}
		}
		(pending.appended[write.operationId] ??= []).push(...write.paths.map((path, i) => ({
			path,
			block: {id: window[i].id, type: window[i].type},
		})));
		return true;
	}

	async sync(params: SyncBlocksParams): Promise<PageSyncState> {
		validateBlocksForAppend(params.payload.blocks);
		const diagnostic = params.payload.sync.diagnostics.find(
			(item) => item.level === "error",
		);
		if (diagnostic) throw new FullReplaceRequiredError(diagnostic.message);
		if (!params.previous) {
			const result = await this.appendDeep(
				params.pageId,
				params.payload.blocks,
			);
			const expectedNodes = flattenDeepAppendNodes(
				params.payload.sync.root,
			);
			const blockIds = mapNestedBlockIds(
				{ syncKey: "page", path: [] },
				expectedNodes,
				result,
			);
			return buildPageState(params, blockIds);
		}

		const {state: baseline} = await this.prepare(params.previous, params.payload);
		const pending = baseline.pending;
		const diff = pending
			? { operations: pending.operations, requiresFullReplace: false }
			: params.plannedDiff ?? diffBlocks(baseline, params.payload);
		if (diff.requiresFullReplace) {
			throw new FullReplaceRequiredError(
				diff.reason ?? "Full page replacement is required.",
			);
		}
		if (baseline.rebuild && !pending) {
			diff.operations.push(...baseline.rebuild.oldBlockIds.map((id): BlockOperation => ({
				type: "delete", previousKey: id, blockId: id,
			})));
		}
		if (baseline.adoptingMarkdown) assertAdditivePlan(diff.operations);
		for (const operation of diff.operations) {
			if (
				(operation.type === "patch" ||
					operation.type === "append" ||
					operation.type === "replace") &&
				params.payload.blocksByKey[operation.syncKey]?.type !==
					operation.block?.type
			)
				throw new FullReplaceRequiredError(
					"The interrupted operation no longer matches the current block payload.",
				);
		}

		const progress: BlockSyncProgress = pending
			? structuredClone(pending)
			: {
					payloadHash: blockPayloadHash(params.payload),
					operations: groupAppends(diff.operations),
					done: [],
					blockIds: {},
					appended: {},
					uncertain: false,
					targetNodes: snapshotNodes(params.payload),
					appendAnchors: {},
				};
		// A Markdown fingerprint may not encode table merges. Check affected
		// tables before appending any replacements, including inside a deleted parent.
		if (!baseline.rebuild) {
			const checkTables = async (key: string): Promise<void> => {
				const node = baseline.nodes[key];
				if (!node) throw new FullReplaceRequiredError("Missing block to verify before removal.");
				if (node.blockType === "table") {
					const remote = await this.client.retrieveBlock(node.blockId);
					if (remote.id !== node.blockId || remote.type !== "table" || !remote.table || hasMergedCells(remote.table)) {
						throw new FullReplaceRequiredError("Cannot safely replace a merged or unverifiable Notion table.", i18nConfig.SyncBlockChanged);
					}
				}
				for (const child of node.childKeys) await checkTables(child);
			};
			for (const [index, op] of progress.operations.entries()) {
				if ((op.type === "delete" || op.type === "replace") && !progress.done.includes("delete-" + index)) {
					await checkTables(op.previousKey);
				}
			}
		}
		const save = async (checkpoint: "before" | "confirmed" | "rejected" | "clear") => {
			await params.onProgress?.(structuredClone(progress), checkpoint);
		};
		const startWrite = async (write: PendingBlockWrite) => {
			progress.uncertain = true;
			progress.inFlight = write;
			await save("before");
		};
		const finishWrite = async (id?: string) => {
			progress.uncertain = false;
			delete progress.inFlight;
			if (id) progress.done.push(id);
			await save("confirmed");
		};
		const blockIds = progress.blockIds;
		const nodesByKey = indexCurrentNodes(params.payload.sync.root);
		try {
			for (const [index, operation] of progress.operations.entries()) {
				const operationId = `write-${index}`;
				if (progress.done.includes(operationId)) continue;
				switch (operation.type) {
					case "delete":
						break;
					case "keep":
						blockIds[operation.syncKey] = operation.blockId;
						break;
					case "patch": {
						const block = params.payload.blocksByKey[operation.syncKey];
						await this.client.updateBlock(
							operation.blockId,
							block,
							async outgoing => {
								const fields = {...outgoing[outgoing.type]};
								delete fields.children;
								await startWrite({type: "patch", operationId, blockId: operation.blockId, block: {type: outgoing.type, [outgoing.type]: fields}});
							},
						);
						blockIds[operation.syncKey] = operation.blockId;
						await finishWrite(operationId);
						break;
					}
					case "append":
					case "replace": {
						const node = nodesByKey[operation.syncKey];
						if (!node) {
							throw new Error(
								`Current sync node ${operation.syncKey} is missing.`,
							);
						}
						const parentId = operation.parentKey
							? blockIds[operation.parentKey]
							: params.pageId;
						if (!parentId) {
							throw new Error(
								`Cannot append ${operation.syncKey}: parent mapping is missing.`,
							);
						}
						const position = resolvePosition(
							node,
							params.payload,
							nodesByKey,
							blockIds,
							!!baseline.rebuild,
						);
						const keys = operation.type === "append" && operation.siblingKeys || [operation.syncKey];
						const roots = keys.map(key => nodesByKey[key]);
						if (roots.some((root, i) => !root || root.parentKey !== node.parentKey || root.order !== node.order + i)) {
							throw new FullReplaceRequiredError("Interrupted append no longer matches the sibling order.");
						}
						const created = await this.appendSubtrees(
							parentId,
							roots,
							keys.map(key => params.payload.blocksByKey[key]),
							position,
							{
								resumeMappings: progress.appended[
									operationId
								] as any,
								beforeAppend: async (request) => {
									const anchor = {
										parentId: request.parentId,
										position: (request.position as BlockPosition | undefined) ?? {type: "end" as const},
									};
									if (progress.appendAnchors && request.paths[0].length === 1) {
										progress.appendAnchors[operationId] ??= anchor;
									}
									await startWrite({type: "append", operationId, ...anchor, children: request.children, paths: request.paths});
								},
								onCommitted: async ids => {
									if (progress.inFlight?.type !== "append") throw new Error("Missing append checkpoint.");
									progress.inFlight.committedIds = ids;
									await save("before");
								},
								onAppend: async (event) => {
									(progress.appended[operationId] ??=
										[]).push(
										...event.paths.map((path, index) => ({
											path,
											block: {
												id: event.result.results[index]
													.id,
												type:
													"type" in
													event.result.results[index]
														? (
																event.result
																	.results[
																	index
																] as any
															).type
														: undefined,
											},
										})),
									);
									await finishWrite();
								},
							},
						);
						Object.assign(blockIds, created);
						await finishWrite(operationId);
						break;
					}
				}
			}
			for (const [index, operation] of progress.operations.entries()) {
				const operationId = `delete-${index}`;
				if (
					(operation.type === "delete" ||
						operation.type === "replace") &&
					!progress.done.includes(operationId)
				) {
					if (baseline.rebuild && await containsProtectedContent(this.client, await this.client.retrieveBlock(operation.blockId))) {
						baseline.rebuild.protectedBlockIds.push(operation.blockId);
						baseline.rebuild.oldBlockIds = baseline.rebuild.oldBlockIds.filter(id => id !== operation.blockId);
						await finishWrite(operationId);
						continue;
					}
					await startWrite({type: "delete", operationId, blockId: operation.blockId});
					await this.client.deleteBlock(operation.blockId);
					await finishWrite(operationId);
				}
			}
		} catch (error) {
			const status =
				(error as any)?.cause?.status ?? (error as any)?.status;
			if ([400, 401, 403, 404, 429, 529].includes(status)) {
				progress.uncertain = false;
				delete progress.inFlight;
				await save(status === 403 && !hasConfirmedBlockWrites(progress) ? "clear" : "rejected");
			}
			throw error;
		}

		return buildPageState(params, blockIds);
	}

	private async appendSubtrees(
		parentId: string,
		roots: CurrentSyncNode[],
		blocks: any[],
		position: BlockPosition,
		options: AppendOptions = {},
	): Promise<Record<string, string>> {
		const result = await this.appendDeep(parentId, blocks, {
			...options,
			position,
		});
		const expected = roots.flatMap((node, index) => flattenDeepAppendNodes([node]).map(child => ({
			...child,
			path: [index, ...child.path.slice(node.path.length)],
		})));
		return mapNestedBlockIds(
			{ syncKey: roots[0].syncKey, path: [] },
			expected,
			result,
		);
	}

	private async appendDeep(
		parentId: string,
		blocks: any[],
		options: AppendOptions = {},
	) {
		let request: Parameters<NonNullable<AppendBlocksDeepOptions["beforeAppend"]>>[0] | undefined;
		return appendBlocksDeep(
			{
				blocks: {
					children: {
						append: async (args: any) => {
							const position = normalizeAppendPosition(
								args.position,
								args.after,
							);
							return this.client.appendChildren(
								args.block_id,
								args.children,
								position,
								async children => {
									if (request) await options.beforeAppend?.({...request, children});
								},
								options.onCommitted,
							);
						},
					},
				},
			},
			parentId,
			blocks,
			{
				...options,
				position: options.position ?? {type: "start"},
				beforeAppend: options.beforeAppend ? event => { request = event; } : undefined,
			},
		);
	}
}

export function mapNestedBlockIds(
	parentNode: Pick<CurrentSyncNode, "path" | "syncKey">,
	expectedNodes: CurrentSyncNode[],
	result: {
		appendedBlocks: Array<{ id?: string }>;
		blockMappings?: Array<{ path: number[]; block: { id?: string } }>;
	},
): Record<string, string> {
	if (Array.isArray(result.blockMappings)) {
		const nodeMappings = result.blockMappings.filter(
			(mapping) => (mapping.block as any).type !== "table_row",
		);
		if (expectedNodes.length !== nodeMappings.length) {
			throw new Error(
				`Notion returned ${result.blockMappings.length} nested path mappings for ${expectedNodes.length} sync nodes under ${parentNode.syncKey}.`,
			);
		}

		const blocksByPath = new Map<string, string>();
		for (const mapping of nodeMappings) {
			const pathKey = serializePath(mapping.path);
			if (blocksByPath.has(pathKey)) {
				throw new Error(
					`Notion returned a duplicate nested path ${pathKey} under ${parentNode.syncKey}.`,
				);
			}
			if (!mapping.block?.id) {
				throw new Error(
					`Notion block ID is missing for nested path ${pathKey}.`,
				);
			}
			blocksByPath.set(pathKey, mapping.block.id);
		}

		const mappings: Record<string, string> = {};
		for (const childNode of expectedNodes) {
			const relativePath = childNode.path.slice(parentNode.path.length);
			const blockId = blocksByPath.get(serializePath(relativePath));
			if (!blockId) {
				throw new Error(
					`Notion block mapping is missing for ${childNode.syncKey}.`,
				);
			}
			mappings[childNode.syncKey] = blockId;
		}
		return mappings;
	}

	if (expectedNodes.length !== result.appendedBlocks.length) {
		throw new Error(
			`Notion returned ${result.appendedBlocks.length} nested blocks for ${expectedNodes.length} sync nodes under ${parentNode.syncKey}.`,
		);
	}

	const mappings: Record<string, string> = {};
	expectedNodes.forEach((childNode, index) => {
		const blockId = result.appendedBlocks[index]?.id;
		if (!blockId) {
			throw new Error(
				`Notion block ID is missing for ${childNode.syncKey}.`,
			);
		}
		mappings[childNode.syncKey] = blockId;
	});
	return mappings;
}

function serializePath(path: number[]): string {
	return path.join(".");
}

function normalizeAppendPosition(
	position: BlockPosition | undefined,
	after: string | undefined,
): BlockPosition | undefined {
	if (position) {
		return position;
	}
	return after
		? { type: "after_block", after_block: { id: after } }
		: undefined;
}

function resolvePosition(
	node: CurrentSyncNode,
	payload: MarkdownSyncPayload,
	nodesByKey: Record<string, CurrentSyncNode>,
	blockIds: Record<string, string>,
	appendAtEnd = false,
): BlockPosition {
	const siblings = node.parentKey
		? (nodesByKey[node.parentKey]?.children ?? [])
		: payload.sync.root;
	const nodeIndex = siblings.findIndex(
		(sibling) => sibling.syncKey === node.syncKey,
	);
	for (let index = nodeIndex - 1; index >= 0; index--) {
		const previousId = blockIds[siblings[index].syncKey];
		if (previousId) {
			return { type: "after_block", after_block: { id: previousId } };
		}
	}
	return { type: appendAtEnd && !node.parentKey ? "end" : "start" };
}

function indexCurrentNodes(
	nodes: CurrentSyncNode[],
): Record<string, CurrentSyncNode> {
	const result: Record<string, CurrentSyncNode> = {};
	const visit = (node: CurrentSyncNode) => {
		result[node.syncKey] = node;
		node.children.forEach(visit);
	};
	nodes.forEach(visit);
	return result;
}

function buildPageState(
	params: SyncBlocksParams,
	blockIds: Record<string, string>,
): PageSyncState {
	const nodes: Record<string, SyncBlockRecord> = {};
	const snapshots = snapshotNodes(params.payload);
	for (const node of params.payload.sync.flat) {
		const blockId = blockIds[node.syncKey];
		const blockType = params.payload.blocksByKey[node.syncKey]?.type;
		if (!blockId || typeof blockType !== "string") {
			throw new Error(`Cannot persist sync mapping for ${node.syncKey}.`);
		}
		nodes[node.syncKey] = {...snapshots[node.syncKey], blockId};
	}

	return {
		version: 1,
		identityVersion: params.payload.sync.identityVersion ?? 1,
		engine: "blocks",
		pageId: params.pageId,
		databaseAbName: params.databaseAbName,
		filePath: params.filePath,
		rootKeys: params.payload.rootKeys,
		nodes,
		updatedAt: new Date().toISOString(),
	};
}
