import type { BlockPosition } from "./types";
import type {AttachmentWrites} from "../common/AttachmentWrites";

export interface NotionRequestOptions {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
}

export type NotionRequest = (
	options: NotionRequestOptions,
	context: string,
) => Promise<any>;

export class NotionRequestError extends Error {
	constructor(
		readonly status: number,
		readonly data: any,
		readonly headers: Record<string, string>,
		context: string,
	) {
		super(
			`${context} failed (${data?.code ?? status}): ${data?.message ?? "Unknown Notion API error"}`,
		);
		this.name = "NotionRequestError";
	}
}

export function isNotionBlockLimit(status: number, data: any): boolean {
	return status === 403 && data?.code === "restricted_resource" && data?.additional_data?.block_limit === "block_creation";
}

export function causedByNotionBlockLimit(error: unknown): boolean {
	const cause = (error as {cause?: unknown} | undefined)?.cause ?? error;
	return cause instanceof NotionRequestError && isNotionBlockLimit(cause.status, cause.data);
}

export class NotionBlockClient {
	constructor(
		private readonly request: NotionRequest,
		private readonly headers: () => Record<string, string>,
		private readonly attachments?: AttachmentWrites,
	) {}

	async appendChildren(
		parentBlockId: string,
		children: any[],
		position?: BlockPosition,
		beforeSend?: (children: any[]) => Promise<void>,
		onCommitted?: (ids: string[]) => Promise<void>,
	): Promise<any> {
		const send = async (outgoing: any[]) => {
			await beforeSend?.(outgoing);
			return this.appendChildrenRequest(parentBlockId, outgoing, position, onCommitted);
		};
		return this.attachments ? this.attachments.write(children, send, result => {
			const results = result?.results;
			const blocks = (position?.type === "start" || position?.type === "after_block") && Array.isArray(results)
				? results.slice(0, children.length) : results;
			return Array.isArray(blocks) && blocks.length === children.length
				&& blocks.every((block, index) => typeof block?.id === "string" && (!block.type || block.type === children[index].type))
				&& new Set(blocks.map(block => block.id)).size === children.length;
		}) : send(children);
	}

	private async appendChildrenRequest(parentBlockId: string, children: any[], position?: BlockPosition, onCommitted?: (ids: string[]) => Promise<void>): Promise<any> {
		const response = await this.request(
			{
				url: `https://api.notion.com/v1/blocks/${parentBlockId}/children`,
				method: "PATCH",
				headers: this.headers(),
				body: JSON.stringify({
					children,
					...(position ? { position } : {}),
				}),
			},
			`Appending children to ${parentBlockId}`,
		);
		const data = await response.json;
		const committed = data?.additional_data;
		if (
			response.status === 503 &&
			committed?.committed_resource_id === parentBlockId &&
			Array.isArray(committed.committed_child_ids) &&
			committed.committed_child_ids.length === children.length &&
			committed.committed_child_ids.every(
				(id: unknown) => typeof id === "string",
			) &&
			new Set(committed.committed_child_ids).size === children.length
		) {
			await onCommitted?.(committed.committed_child_ids);
			const results = [];
			for (const [index, id] of committed.committed_child_ids.entries()) {
				// A readback rejection cannot undo a server-confirmed append.
				const block = await this.retrieveBlock(id).catch(() => {
					throw new NotionRequestError(response.status, data, response.headers, "Cannot verify committed append");
				});
				if (
					block.id !== id ||
					block.in_trash ||
					block.archived ||
					!matchesCommittedPayload(block, children[index])
				)
					throw new NotionRequestError(
						response.status,
						data,
						response.headers ?? {},
						"Cannot confirm committed append",
					);
				results.push(block);
			}
			return {
				object: "list",
				type: "block",
				has_more: false,
				next_cursor: null,
				results,
			};
		}
		ensureSuccessful(
			response.status,
			data,
			`Appending children to ${parentBlockId}`,
			response.headers,
		);
		return data;
	}

	async retrieveBlock(blockId: string): Promise<any> {
		const response = await this.request(
			{
				url: `https://api.notion.com/v1/blocks/${blockId}`,
				method: "GET",
				headers: this.headers(),
			},
			`Reading block ${blockId}`,
		);
		const data = await response.json;
		ensureSuccessful(
			response.status,
			data,
			`Reading block ${blockId}`,
			response.headers,
		);
		return data;
	}

	async listChildren(parentId: string): Promise<any[]> {
		const blocks: any[] = [];
		let cursor: string | undefined;
		const seen = new Set<string>();
		do {
			const query = new URLSearchParams({page_size: "100"});
			if (cursor) query.set("start_cursor", cursor);
			const response = await this.request({
				url: `https://api.notion.com/v1/blocks/${encodeURIComponent(parentId)}/children?${query}`,
				method: "GET",
				headers: this.headers(),
			}, `Listing children of ${parentId}`);
			const data = await response.json;
			ensureSuccessful(response.status, data, `Listing children of ${parentId}`, response.headers);
			if (!Array.isArray(data?.results) || typeof data.has_more !== "boolean" ||
				(!data.has_more && data.next_cursor != null) || data.results.some((block: any) => typeof block?.id !== "string")) {
				throw new Error("Notion returned an incomplete child block list.");
			}
			blocks.push(...data.results);
			if (!data.has_more) return blocks;
			cursor = data.next_cursor;
			if (!cursor || seen.has(cursor)) throw new Error("Notion returned an invalid pagination cursor.");
			seen.add(cursor);
		} while (cursor);
		return blocks;
	}

	async updateBlock(blockId: string, block: any, beforeSend?: (block: any) => Promise<void>): Promise<any> {
		const send = async ([outgoing]: any[]) => {
			await beforeSend?.(outgoing);
			return this.updateBlockRequest(blockId, outgoing);
		};
		return this.attachments ? this.attachments.write([block], send, result => result?.id === blockId) : send([block]);
	}

	private async updateBlockRequest(blockId: string, block: any): Promise<any> {
		const blockType = block?.type;
		if (typeof blockType !== "string" || !block?.[blockType]) {
			throw new Error(
				`Cannot update block ${blockId}: invalid block payload.`,
			);
		}

		const blockData = { ...block[blockType] };
		delete blockData.children;
		// Creation payloads use a nested discriminator for media blocks, while
		// PATCH /blocks/{id} infers the variant from external/file_upload.
		delete blockData.type;
		const response = await this.request(
			{
				url: `https://api.notion.com/v1/blocks/${blockId}`,
				method: "PATCH",
				headers: this.headers(),
				body: JSON.stringify({ [blockType]: blockData }),
			},
			`Updating block ${blockId}`,
		);
		const data = await response.json;
		ensureSuccessful(
			response.status,
			data,
			`Updating block ${blockId}`,
			response.headers,
		);
		return data;
	}

	async deleteBlock(blockId: string): Promise<any> {
		const response = await this.request(
			{
				url: `https://api.notion.com/v1/blocks/${blockId}`,
				method: "DELETE",
				headers: this.headers(),
			},
			`Deleting block ${blockId}`,
		);
		const data = await response.json;
		ensureSuccessful(
			response.status,
			data,
			`Deleting block ${blockId}`,
			response.headers,
		);
		return data;
	}
}

function ensureSuccessful(
	status: number,
	data: any,
	context: string,
	headers: Record<string, string> = {},
): void {
	if (status >= 200 && status < 300) {
		return;
	}
	throw new NotionRequestError(status, data, headers, context);
}

// Only a server-confirmed new block ID establishes the identity of a mounted upload.
export function matchesCommittedPayload(actual: any, expected: any): boolean {
	const type = expected.type;
	const fields = expected[type];
	if (fields?.type === "file_upload" && actual?.[type]?.type === "file" && actual[type].file?.url) {
		const {file_upload, ...mounted} = fields;
		return matchesPayload(actual, {...expected, [type]: {...mounted, type: "file"}});
	}
	return matchesPayload(actual, expected);
}

export function matchesPayload(actual: any, expected: any): boolean {
	if (Array.isArray(expected))
		return (
			Array.isArray(actual) &&
			actual.length === expected.length &&
			expected.every((value, i) => matchesPayload(actual[i], value))
		);
	if (expected && typeof expected === "object")
		return (
			!!actual &&
			Object.entries(expected).every(
				([key, value]) =>
					value === undefined || matchesPayload(actual[key], value),
			)
		);
	return actual === expected;
}
