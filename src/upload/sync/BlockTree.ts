import { LIMITS, paragraph } from "@jxpeng98/martian";
import type { CurrentSyncNode } from "./types";

const DEFERRED_CHILDREN_BLOCK_TYPES = new Set([
	"paragraph",
	"heading_1",
	"heading_2",
	"heading_3",
	"heading_4",
	"bulleted_list_item",
	"numbered_list_item",
	"quote",
	"to_do",
	"toggle",
	"template",
	"callout",
	"synced_block",
	"column",
]);

export interface IndexedSyncBlocks {
	blocksByKey: Record<string, any>;
	incrementalSafe: boolean;
	unsafeReason?: string;
}

export function indexSyncBlocks(
	nodes: CurrentSyncNode[],
	blocks: any[],
): IndexedSyncBlocks {
	const blocksByKey: Record<string, any> = {};
	let unsafeReason: string | undefined;
	const keys = new Set<string>();

	const visit = (siblings: CurrentSyncNode[], siblingBlocks: any[], path: number[]) => {
		if (unsafeReason) {
			return;
		}
		if (siblings.length !== siblingBlocks.length) {
			unsafeReason = `Sync tree and rendered blocks diverged at ${formatPath(path)}: ${siblings.length} nodes vs ${siblingBlocks.length} blocks.`;
			return;
		}

		siblings.forEach((node, index) => {
			if (unsafeReason) {
				return;
			}
			const block = siblingBlocks[index];
			if (!block || typeof block !== "object" || typeof block.type !== "string") {
				unsafeReason = `Rendered block is missing at ${formatPath([...path, index])}.`;
				return;
			}

			if (keys.has(node.syncKey)) {unsafeReason = `Duplicate sync key: ${node.syncKey}`; return;}
			keys.add(node.syncKey);
			blocksByKey[node.syncKey] = block;
			const childBlocks = getDeferredChildren(block);
			if (node.children.length !== childBlocks.length) {
				unsafeReason = `Nested sync tree and rendered blocks diverged at ${formatPath(node.path)}: ${node.children.length} nodes vs ${childBlocks.length} blocks.`;
				return;
			}
			visit(node.children, childBlocks, node.path);
		});
	};

	visit(nodes, blocks, []);
	return {
		blocksByKey,
		incrementalSafe: !unsafeReason,
		unsafeReason,
	};
}

export function splitRichTextParagraphs(blocks: any[]): boolean {
	let split = false;

	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index];
		if (
			block?.type === "paragraph"
			&& Array.isArray(block?.paragraph?.rich_text)
			&& block.paragraph.rich_text.length > LIMITS.RICH_TEXT_ARRAYS
		) {
			const chunks = chunkArray<any>(
				block.paragraph.rich_text,
				LIMITS.RICH_TEXT_ARRAYS,
			);
			const replacements = chunks.map((chunk) => paragraph(chunk));
			blocks.splice(index, 1, ...replacements);
			index += replacements.length - 1;
			split = true;
			continue;
		}

		const children = getDeferredChildren(block);
		if (children.length > 0 && splitRichTextParagraphs(children)) {
			split = true;
		}
	}

	return split;
}

export function getDeferredChildren(block: any): any[] {
	const type = block?.type;
	if (typeof type !== "string" || !DEFERRED_CHILDREN_BLOCK_TYPES.has(type)) {
		return [];
	}
	const children = block?.[type]?.children;
	return Array.isArray(children) ? children : [];
}

export function stripDeferredChildren(block: any): any {
	const type = block?.type;
	if (typeof type !== "string" || !DEFERRED_CHILDREN_BLOCK_TYPES.has(type)) {
		return block;
	}
	const data = block?.[type];
	if (!data || typeof data !== "object" || !("children" in data)) {
		return block;
	}

	const nextData = {...data};
	delete nextData.children;
	return {...block, [type]: nextData};
}

export function flattenDeepAppendNodes(
	nodes: CurrentSyncNode[],
	batchSize = 100,
): CurrentSyncNode[] {
	const flattened: CurrentSyncNode[] = [];
	for (let start = 0; start < nodes.length; start += batchSize) {
		const batch = nodes.slice(start, start + batchSize);
		flattened.push(...batch);
		batch.forEach((node) => {
			flattened.push(...flattenDeepAppendNodes(node.children, batchSize));
		});
	}
	return flattened;
}

function chunkArray<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let index = 0; index < items.length; index += size) {
		chunks.push(items.slice(index, index + size));
	}
	return chunks;
}

function formatPath(path: number[]): string {
	return path.length ? path.join(".") : "root";
}
