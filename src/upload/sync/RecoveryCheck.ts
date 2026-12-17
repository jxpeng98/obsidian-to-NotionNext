import {hashContent} from "@jxpeng98/martian";
import type {NotionBlockClient} from "./NotionBlockClient";
import type {PageSyncState} from "./types";

// Compare the editable block fields, ignoring response-only metadata and API
// defaults. Missing hashes (older checkpoints) never authorize a blind write.
export function recoveryHash(block: any): string | undefined {
	const fields = block?.[block.type];
	if (!fields) return undefined;
	const {children, ...content} = fields;
	if (block.type === "table") {
		if (!Array.isArray(children)) return undefined;
		// Read-only defaults are absent from create requests. Never discard real merges.
		if (Array.isArray(content.merged_cells) && content.merged_cells.length === 0) delete content.merged_cells;
		if (content.has_row_header === false) delete content.has_row_header;
		content.rows = children.map((row: any) => row.table_row?.cells);
	}
	const normalized = JSON.stringify([block.type, content], (key, value) => {
		if (key === "plain_text" || key === "href") return undefined;
		if (key === "annotations" && value) {
			const {bold, italic, strikethrough, underline, code, color} = value;
			if (!bold && !italic && !strikethrough && !underline && !code && color === "default") return undefined;
		}
		if ((key === "link" || key === "icon") && value === null || key === "color" && value === "default"
			|| key === "is_toggleable" && value === false || key === "caption" && value?.length === 0) return undefined;
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
		}
		return value;
	});
	// Notion coalesces adjacent text spans with identical styling and links.
	// Normalize only that boundary, keeping formatting changes observable.
	return hashContent(JSON.parse(normalized, (_key, value) => {
		if (!Array.isArray(value) || !value.some(item => item?.type === "text")) return value;
		const merged: any[] = [];
		for (const span of value) {
			const last = merged[merged.length - 1];
			if (last?.type === "text" && span?.type === "text" &&
				JSON.stringify(last.annotations) === JSON.stringify(span.annotations) &&
				JSON.stringify(last.text.link) === JSON.stringify(span.text.link)) {
				last.text.content += span.text.content;
			} else merged.push(span);
		}
		return merged;
	}));
}

export async function verifyRecoveredTree(client: NotionBlockClient, expected: PageSyncState): Promise<void> {
	const changed = () => new Error("The Notion page changed or cannot be confirmed after an interrupted write.");
	const visit = async (parent: string, keys: string[]) => {
		const siblings = await client.listChildren(parent);
		if (siblings.length !== keys.length) throw changed();
		for (const [index, key] of keys.entries()) {
			const node = expected.nodes[key];
			const block = siblings[index];
			if (!node?.recoveryHash || node.blockId !== block.id || block.in_trash ||
				node.blockType !== block.type || typeof block.has_children !== "boolean") throw changed();
			if (block.type === "table") {
				block.table = {...block.table, children: await client.listChildren(block.id)};
			} else if (block.has_children || node.childKeys.length) {
				await visit(block.id, node.childKeys);
			}
			if (recoveryHash(block) !== node.recoveryHash) throw changed();
		}
	};
	await visit(expected.pageId, expected.rootKeys);
}
