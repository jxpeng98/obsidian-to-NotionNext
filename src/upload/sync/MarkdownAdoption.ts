import {SyncNoticeError} from "src/lang/syncNotice";
import {i18nConfig} from "../../lang/I18n";
import {hashContent} from "@jxpeng98/martian";
import {notionIdsEqual} from "../common/notionPage";
import {snapshotNodes} from "./BlockProgress";
import type {NotionBlockClient} from "./NotionBlockClient";
import {recoveryHash} from "./RecoveryCheck";
import type {BlockOperation, MarkdownSyncPayload, PageSyncState, SyncBlockRecord} from "./types";

const unsafe = () => new SyncNoticeError(i18nConfig.MarkdownAdoptionUnsafe);

// The old siblings must be a unique subsequence of the new siblings. The
// earliest and latest possible assignments coincide exactly when unique.
function matchSiblings(old: string[], next: Array<string | undefined>): number[] {
	const positions: number[] = [];
	let cursor = 0;
	for (const digest of old) {
		while (cursor < next.length && next[cursor] !== digest) cursor++;
		if (cursor === next.length) throw unsafe();
		positions.push(cursor++);
	}
	cursor = next.length;
	for (let i = old.length - 1; i >= 0; i--) {
		do { cursor--; } while (cursor >= 0 && next[cursor] !== old[i]);
		if (cursor !== positions[i]) throw unsafe();
	}
	return positions;
}

// Build the pre-write mapping in memory. The normal pending checkpoint saves
// it before the first block write, together with the exact insertion request.
export async function adoptMarkdownBlocks(
	client: NotionBlockClient,
	previous: PageSyncState,
	payload: MarkdownSyncPayload,
	remote: {empty: boolean; fingerprint: string},
): Promise<PageSyncState> {
	if (previous.engine !== "markdown" || previous.markdownVersion !== 2 || !previous.markdown?.remoteHash ||
		previous.pending || previous.rebuild || !payload.incrementalSafe || payload.sync.identityVersion !== 2) throw unsafe();
	const snapshots = snapshotNodes(payload);
	const nodes: Record<string, SyncBlockRecord> = {};
	const seen = new Set([previous.pageId.replace(/-/g, "").toLowerCase()]);
	const visit = async (parentId: string, keys: string[], path: number[]): Promise<string[]> => {
		const blocks = await client.listChildren(parentId);
		if (!path.length && remote.empty !== (blocks.length === 0)) throw unsafe();
		if (path.length && !blocks.length) throw unsafe();
		const hashes: string[] = [];
		for (const block of blocks) {
			const id = block.id.replace(/-/g, "").toLowerCase();
			const parent = block.parent;
			if (!id || seen.has(id) || block.in_trash || block.archived || typeof block.has_children !== "boolean" ||
				["child_page", "child_database", "unsupported", "synced_block"].includes(block.type) ||
				(parent && !notionIdsEqual(parent[parent.type], parentId))) throw unsafe();
			seen.add(id);
			if (block.type === "table") {
				const rows = await client.listChildren(block.id);
				if (!block.has_children || !rows.length) throw unsafe();
				for (const row of rows) {
					const rowId = row.id.replace(/-/g, "").toLowerCase();
					if (!rowId || seen.has(rowId) || row.type !== "table_row" || row.has_children !== false ||
						row.in_trash || row.archived || (row.parent && !notionIdsEqual(row.parent.block_id, block.id))) throw unsafe();
					seen.add(rowId);
				}
				block.table = {...block.table, children: rows};
			}
			const digest = recoveryHash(block);
			if (!digest) throw unsafe();
			hashes.push(digest);
		}
		const positions = matchSiblings(hashes, keys.map(key => snapshots[key].recoveryHash));
		const retained: string[] = [];
		for (const [order, index] of positions.entries()) {
			const key = keys[index];
			const snapshot = snapshots[key];
			const block = blocks[order];
			const oldPath = [...path, order];
			const childKeys = block.has_children && block.type !== "table"
				? await visit(block.id, snapshot.childKeys, oldPath) : [];
			const subtreeHash = snapshot.subtreeHash === snapshot.contentHash ? snapshot.contentHash
				: hashContent({contentHash: snapshot.contentHash, childSubtreeHashes: childKeys.map(child => nodes[child].subtreeHash)});
			nodes[key] = {...snapshot, blockId: block.id, childKeys, order, path: oldPath, subtreeHash};
			retained.push(key);
		}
		return retained;
	};
	const rootKeys = await visit(previous.pageId, payload.rootKeys, []);
	return {
		version: 1, engine: "blocks", identityVersion: 2, adoptingMarkdown: true,
		databaseAbName: previous.databaseAbName, pageId: previous.pageId, filePath: previous.filePath,
		propertyHash: previous.propertyHash, propertyDigests: previous.propertyDigests, managedCover: previous.managedCover,
		remoteFingerprint: remote.fingerprint, updatedAt: previous.updatedAt, rootKeys, nodes,
	};
}

// Recheck on retries as well. A changed local note can produce a different
// diff after recovering an interrupted append.
export function assertAdditivePlan(operations: BlockOperation[]): void {
	if (operations.some(op => op.type !== "keep" && op.type !== "append")) throw unsafe();
}
