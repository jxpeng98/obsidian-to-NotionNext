import type {NotionBlockClient} from "./NotionBlockClient";

export async function partitionRebuildBlocks(client: NotionBlockClient, pageId: string): Promise<{
	oldBlockIds: string[];
	protectedBlockIds: string[];
}> {
	const oldBlockIds: string[] = [];
	const protectedBlockIds: string[] = [];
	for (const block of await client.listChildren(pageId)) {
		if (await containsProtectedContent(client, block)) protectedBlockIds.push(block.id);
		else oldBlockIds.push(block.id);
	}
	return {oldBlockIds, protectedBlockIds};
}

export async function containsProtectedContent(client: NotionBlockClient, block: {id: string; type?: string; has_children?: boolean; table?: {merged_cells?:unknown}}): Promise<boolean> {
	if (block.type === "table" && hasMergedCells(block.table)) return true;
	if (block.type === "child_page" || block.type === "child_database") return true;
	if (typeof block.type !== "string" || typeof block.has_children !== "boolean") {
		throw new Error("Notion did not return enough information to check a block for child pages or databases.");
	}
	if (!block.has_children) return false;
	for (const child of await client.listChildren(block.id)) {
		if (await containsProtectedContent(client, child)) return true;
	}
	return false;
}

export function hasMergedCells(table?: {merged_cells?: unknown}): boolean {
	return table?.merged_cells !== undefined &&
		(!Array.isArray(table.merged_cells) || table.merged_cells.length !== 0);
}
