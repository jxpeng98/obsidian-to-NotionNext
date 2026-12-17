import {recoveryHash} from "./RecoveryCheck";
import {hashContent} from "@jxpeng98/martian";
import type {BlockSyncProgress, MarkdownSyncPayload, PageSyncState, SyncBlockRecord, SyncNodeSnapshot} from "./types";

export function snapshotNodes(payload: MarkdownSyncPayload): Record<string, SyncNodeSnapshot> {
	return Object.fromEntries(payload.sync.flat.map(node => [node.syncKey, {
		explicitKey: node.identity.explicitKey,
		syncKey: node.syncKey,
		nodeType: node.nodeType,
		blockType: payload.blocksByKey[node.syncKey]?.type,
		stability: node.stability,
		parentKey: node.parentKey,
		childKeys: node.childKeys,
		order: node.order,
		path: node.path,
		contentHash: node.contentHash,
		recoveryHash: recoveryHash(payload.blocksByKey[node.syncKey]),
		subtreeHash: node.subtreeHash,
		matchText: node.identity.plainText?.slice(0, 256),
	}]));
}

interface RemoteNode {
	target: SyncNodeSnapshot;
	children: string[];
}

export function rollForward(previous: PageSyncState, progress: BlockSyncProgress): PageSyncState {
	if (progress.uncertain || !progress.targetNodes || !progress.appendAnchors) {
		throw new Error("The interrupted sync does not contain confirmed write details.");
	}
	const targetNodes = progress.targetNodes;
	const appendAnchors = progress.appendAnchors;
	const entries = new Map<string, RemoteNode>();
	const roots = previous.rootKeys.map(key => previous.nodes[key].blockId);
	for (const record of Object.values(previous.nodes)) {
		entries.set(record.blockId, {
			target: record,
			children: record.childKeys.map(key => previous.nodes[key].blockId),
		});
	}
	const done = new Set(progress.done);

	for (const [index, operation] of progress.operations.entries()) {
		const writeId = `write-${index}`;
		if (operation.type === "patch" && done.has(writeId)) {
			const current = entries.get(operation.blockId);
			if (!current || !targetNodes[operation.syncKey]) throw new Error("Confirmed patch mapping is incomplete.");
			current.target = targetNodes[operation.syncKey];
		}
		if (operation.type !== "append" && operation.type !== "replace") continue;
		const mappings = progress.appended[writeId];
		if (!mappings?.length) continue;
		const placement = appendAnchors[writeId];
		const keys = operation.type === "append" && operation.siblingKeys || [operation.syncKey];
		if (!placement) throw new Error("Confirmed append mapping is incomplete.");
		const siblings = placement.parentId === previous.pageId ? roots : entries.get(placement.parentId)?.children;
		if (!siblings) throw new Error("Confirmed append parent is missing from the old mapping.");

		const paths = new Map<string, string>();
		for (const mapping of mappings) {
			if (mapping.block.type === "table_row") continue;
			const root = targetNodes[keys[mapping.path[0]]];
			const target = root && targetAtPath(root, mapping.path, targetNodes);
			if (!target) throw new Error("Confirmed append path is missing from the target mapping.");
			const blockId = mapping.block.id;
			if (entries.has(blockId)) throw new Error("Confirmed append reused a known block ID.");
			if (mapping.path.length === 1) {
				const position = placement.position;
				let insertAt = position.type === "start" ? 0 : siblings.length;
				if (position.type === "after_block") {
					insertAt = siblings.indexOf(position.after_block.id) + 1;
					if (insertAt === 0) throw new Error("Confirmed append anchor is missing from the old mapping.");
				}
				if (position.type !== "end") insertAt += mapping.path[0];
				siblings.splice(insertAt, 0, blockId);
			} else {
				const parent = paths.get(mapping.path.slice(0, -1).join("."));
				const children = parent ? entries.get(parent)?.children : undefined;
				if (!children) throw new Error("Confirmed append child has no mapped parent.");
				children.push(blockId);
			}
			paths.set(mapping.path.join("."), blockId);
			// Table rows can land in multiple requests even though the table is one sync node.
			const snapshot = target.blockType === "table" && !done.has(writeId)
				? {...target, contentHash: hashContent(["partial-table", target.contentHash])}
				: target;
			entries.set(blockId, {target: snapshot, children: []});
		}
	}

	const removed = new Set(progress.operations.flatMap((operation, index) =>
		(operation.type === "delete" || operation.type === "replace") && done.has(`delete-${index}`)
			? [operation.blockId] : []));
	const nodes: Record<string, SyncBlockRecord> = {};
	const taken = new Set<string>();
	const visit = (ids: string[], parentKey: string | undefined, parentPath: number[]): string[] => {
		return ids.filter(id => !removed.has(id)).map((id, order) => {
			const entry = entries.get(id);
			if (!entry) throw new Error("Confirmed block is missing from the rolled-forward mapping.");
			const {target, children} = entry;
			const syncKey = taken.has(target.syncKey) ? `${target.syncKey}@remote-${id}` : target.syncKey;
			taken.add(syncKey);
			const path = [...parentPath, order];
			const childKeys = visit(children, syncKey, path);
			nodes[syncKey] = {
				...target, syncKey, blockId: id, parentKey, order, path, childKeys,
				subtreeHash: hashContent({contentHash: target.contentHash, childSubtreeHashes: childKeys.map(key => nodes[key].subtreeHash)}),
			};
			return syncKey;
		});
	};

	const rootKeys = visit(roots, undefined, []);
	const {pending, ...state} = previous;
	return {...state, nodes, rootKeys, lastEditedTime: progress.lastEditedTime ?? state.lastEditedTime};
}

function targetAtPath(
	root: SyncNodeSnapshot,
	path: number[],
	target: Record<string, SyncNodeSnapshot>,
): SyncNodeSnapshot | undefined {
	return path.slice(1).reduce<SyncNodeSnapshot | undefined>((node, index) =>
		node ? target[node.childKeys[index]] : undefined, root);
}
