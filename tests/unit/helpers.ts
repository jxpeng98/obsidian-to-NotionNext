import {markdownToBlocksWithSync} from "@jxpeng98/martian";
import {indexSyncBlocks} from "../../src/upload/sync/BlockTree";
import {toNotionEnhancedMarkdown} from "../../src/upload/sync/EnhancedMarkdownSync";
import type {
	MarkdownSyncPayload,
	PageSyncState,
	SyncBlockRecord,
} from "../../src/upload/sync/types";

export function makePayload(markdown: string, identityVersion: 1 | 2 = 2): MarkdownSyncPayload {
	const {blocks, sync} = markdownToBlocksWithSync(markdown, {
		notionLimits: {truncate: false},
		sync: {identityVersion, includeSourceRange: true, keyStrategy: "semantic-with-position"},
	});
	const indexed = indexSyncBlocks(sync.root, blocks);
	return {
		blocks,
		blocksByKey: indexed.blocksByKey,
		sync,
		rootKeys: sync.root.map((node) => node.syncKey),
		incrementalSafe: indexed.incrementalSafe,
		unsafeReason: indexed.unsafeReason,
		enhancedMarkdown: toNotionEnhancedMarkdown(markdown),
		enhancedMarkdownSafe: true,
	};
}

export function stateFromPayload(payload: MarkdownSyncPayload): PageSyncState {
	const nodes: Record<string, SyncBlockRecord> = {};
	payload.sync.flat.forEach((node, index) => {
		nodes[node.syncKey] = {
			explicitKey: node.identity.explicitKey,
			syncKey: node.syncKey,
			blockId: `block-${index + 1}`,
			nodeType: node.nodeType,
			blockType: payload.blocksByKey[node.syncKey].type,
			stability: node.stability,
			parentKey: node.parentKey,
			childKeys: node.childKeys,
			order: node.order,
			path: node.path,
			contentHash: node.contentHash,
			subtreeHash: node.subtreeHash,
			matchText: node.identity.plainText?.slice(0, 256),
		};
	});
	return {
		version: 1,
		identityVersion: payload.sync.identityVersion,
		pageId: "page-1",
		databaseAbName: "notes",
		filePath: "Notes/A.md",
		rootKeys: payload.rootKeys,
		nodes,
		updatedAt: "2026-07-11T00:00:00.000Z",
	};
}
