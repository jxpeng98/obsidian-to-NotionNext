import {SyncNoticeError} from "src/lang/syncNotice";
import {i18nConfig} from "src/lang/I18n";
import {NotionRequestError, type NotionRequest} from "./NotionBlockClient";
import type {PageSyncState} from "./types";
import {NOTION_API_VERSION_MARKDOWN_V1} from "../common/notionApi";
import {notionIdsEqual} from "../common/notionPage";
import {equivalentMarkdown, hasUnknownBlock, planMarkdownEdit, markdownBudget, segmentMarkdown} from "@jxpeng98/martian";
export {isNotionMarkdownV2Safe, toNotionEnhancedMarkdown, toNotionEnhancedMarkdownV1} from "@jxpeng98/martian";

export interface MarkdownWarning {
	code: string;
	message: string;
}

interface PageMarkdown {
	object: "page_markdown";
	id: string;
	markdown: string;
	truncated: boolean;
	unknown_block_ids: string[];
	warnings?: MarkdownWarning[];
}

interface MarkdownSyncParams {
	request: NotionRequest;
	headers: () => Record<string, string>;
	pageId: string;
	databaseAbName: string;
	filePath: string;
	localMarkdown: string;
	propertyHash?: string;
	legacyLocalMarkdown?: string;
	migrationNeedsRewrite?: boolean;
	onWarnings?: (warnings: MarkdownWarning[]) => void;
	previous?: PageSyncState;
	onPartial?: (state: PageSyncState) => Promise<void>;
}

export class MarkdownSyncConflictError extends SyncNoticeError {
	constructor(message: string, notice = i18nConfig.SyncUnsafe) {
		super(notice, message);
		this.name = "MarkdownSyncConflictError";
	}
}

export async function initializeMarkdownSync(
	params: Omit<MarkdownSyncParams, "previous">,
): Promise<PageSyncState> {
	const remote = await retrievePageMarkdown(params);
	if (remote.markdown.trim()) {
		throw new MarkdownSyncConflictError("The newly created Notion page is not empty. Initial content sync stopped.");
	}
	const written = await updatePageMarkdown(params, "", normalizeLineEndings(params.localMarkdown));
	return buildMarkdownState(params, written.markdown);
}

export async function rebuildPageMarkdown(params: Omit<MarkdownSyncParams, "previous">): Promise<PageSyncState> {
	const written = await writeMarkdown(params, {
		type: "replace_content",
		replace_content: {new_str: normalizeLineEndings(params.localMarkdown)},
	}, params.localMarkdown);
	return buildMarkdownState(params, written.markdown);
}

export async function syncPageMarkdown(params: MarkdownSyncParams): Promise<PageSyncState> {
	const localMarkdown = normalizeLineEndings(params.localMarkdown);
	if (!params.previous) {
		const remote = await retrievePageMarkdown(params);
		if (normalizeComparableMarkdown(remote.markdown) !== normalizeComparableMarkdown(localMarkdown)) {
			throw new MarkdownSyncConflictError(
				"No markdown sync baseline exists and the Notion page content differs from the local note.",
			);
		}
		return buildMarkdownState(params, remote.markdown);
	}
	if (params.previous.engine !== "markdown" || !params.previous.markdown) {
		throw new MarkdownSyncConflictError("The stored page state does not use markdown sync.");
	}
	if (params.previous.filePath !== params.filePath) {
		throw new MarkdownSyncConflictError(
			`Stored markdown state belongs to ${params.previous.filePath}, not ${params.filePath}.`,
			i18nConfig.SyncWrongFile,
		);
	}
	const version = params.previous.markdownVersion ?? 1;
	const previousRemote = await retrievePageMarkdown(params, version);
	const remoteHash = await hashMarkdown(previousRemote.markdown);
	if (remoteHash !== params.previous.markdown.remoteHash) {
		// A PATCH may have reached Notion before its response or checkpoint was lost.
		// Only restore a baseline when doing so cannot trigger a metadata write.
		if (version === 2 && !params.previous.pending && !params.previous.rebuild &&
			params.propertyHash && params.propertyHash === params.previous.propertyHash &&
			params.databaseAbName === params.previous.databaseAbName &&
			notionIdsEqual(params.pageId, params.previous.pageId) && notionIdsEqual(previousRemote.id, params.pageId) &&
			remoteHash !== params.previous.markdown.localHash &&
			normalizeLineEndings(previousRemote.markdown) === localMarkdown) {
			return buildMarkdownState(params, previousRemote.markdown);
		}
		throw new MarkdownSyncConflictError(
			"The Notion page changed after the last sync. Resolve the remote edits before uploading again.",
			i18nConfig.SyncRemoteChanged,
		);
	}

	const localHash = await hashMarkdown(version === 1 ? (params.legacyLocalMarkdown ?? localMarkdown) : localMarkdown);
	const remote = version === 1 ? await retrievePageMarkdown(params) : previousRemote;
	if (localHash === params.previous.markdown.localHash) {
		const state = await buildMarkdownState(params, remote.markdown);
		if (version === 1 && params.migrationNeedsRewrite && state.markdown) {
			state.markdown.localHash = localHash;
		}
		return state;
	}

	const updated = await updatePageMarkdown(params, remote.markdown, localMarkdown, async partial => {
		if (!params.onPartial) return;
		const progress = await buildMarkdownState({...params,localMarkdown:partial},partial);
		await params.onPartial({...params.previous!, ...progress});
	});
	return buildMarkdownState(params, updated.markdown);
}

async function retrievePageMarkdown(params: Pick<MarkdownSyncParams, "request" | "headers" | "pageId">, version: 1 | 2 = 2): Promise<PageMarkdown> {
	const data = await requestPageMarkdown(params, version);
	if (!isCompleteMarkdown(data)) throw new SyncNoticeError(i18nConfig.SyncIncomplete, "Retrieving page markdown returned incomplete or unsupported markdown content.");
	if (!notionIdsEqual(data.id, params.pageId)) throw new MarkdownSyncConflictError("Markdown belongs to a different page.");
	return data;
}

export async function verifyMarkdownForAdoption(
	params: Pick<MarkdownSyncParams, "request" | "headers" | "pageId">,
	previous: PageSyncState,
): Promise<{empty: boolean; fingerprint: string}> {
	if (previous.markdownVersion !== 2 || !previous.markdown || previous.pending || previous.rebuild ||
		!notionIdsEqual(params.pageId, previous.pageId)) {
		throw new MarkdownSyncConflictError("A complete Markdown v2 baseline is required to adopt existing blocks.");
	}
	const remote = await retrievePageMarkdown(params);
	if (!notionIdsEqual(remote.id, previous.pageId) || await hashMarkdown(remote.markdown) !== previous.markdown.remoteHash) {
		throw new MarkdownSyncConflictError("The Notion page changed after the last Markdown sync.", i18nConfig.SyncBlockChanged);
	}
	return {empty: !remote.markdown.trim(), fingerprint: await blockFingerprint(remote.markdown)};
}

export async function fingerprintPageMarkdown(params: Pick<MarkdownSyncParams, "request" | "headers" | "pageId">): Promise<string | undefined> {
	const data = await requestPageMarkdown(params, 2);
	if (!isCompleteMarkdown(data)) {
		const partial = data as Partial<PageMarkdown>;
		if (partial?.object === "page_markdown" && (partial.truncated === true ||
			Array.isArray(partial.unknown_block_ids) && partial.unknown_block_ids.length > 0 ||
			typeof partial.markdown === "string" && hasUnknownBlock(partial.markdown))) return undefined;
		throw new Error("Notion returned a malformed page markdown fingerprint.");
	}
	return blockFingerprint(data.markdown);
}

function blockFingerprint(source: string): Promise<string> {
	const markdown = source.replace(/https:\/\/[^\s<>"')]+/g, value => {
		try {
			const url = new URL(value.replace(/&amp;/g, "&"));
			const signed = url.searchParams.has("X-Amz-Signature")
				|| url.searchParams.has("Signature") && url.searchParams.has("Expires")
				|| (url.hostname === "notion.so" || url.hostname.endsWith(".notion.so")) && url.pathname.startsWith("/signed/");
			return signed ? `${url.origin}${url.pathname}${url.hash}` : value;
		} catch {
			return value;
		}
	});
	return hashMarkdown(markdown);
}

async function requestPageMarkdown(params: Pick<MarkdownSyncParams, "request" | "headers" | "pageId">, version: 1 | 2): Promise<unknown> {
	const headers = params.headers();
	const response = await params.request(
		{
			url: `https://api.notion.com/v1/pages/${encodeURIComponent(params.pageId)}/markdown?markdown_version=v${version}`,
			method: "GET",
			headers: version === 1 ? {...headers, "Notion-Version": NOTION_API_VERSION_MARKDOWN_V1} : headers,
		},
		`Retrieving page markdown ${params.pageId}`,
	);
	const data = await response.json;
	if (version === 1 && (response.status === 410 || (response.status === 400
		&& data?.code === "validation_error" && /markdown.version|\bv1\b|enhanced markdown/i.test(data?.message ?? "")))) {
		throw new MarkdownSyncConflictError("Notion no longer accepts v1 Markdown reads.");
	}
	ensureSuccessfulStatus(response.status, data, "Retrieving page markdown");
	return data;
}

async function updatePageMarkdown(
	params: Pick<MarkdownSyncParams, "request" | "headers" | "pageId" | "onWarnings">,
	currentMarkdown: string,
	localMarkdown: string,
	checkpoint?: (partial: string) => Promise<void>,
): Promise<PageMarkdown> {
	const edit = planMarkdownEdit(currentMarkdown, localMarkdown);
	if (!edit) {
		return {object: "page_markdown", id: params.pageId, markdown: currentMarkdown, truncated: false, unknown_block_ids: []};
	}
	if (edit.type === "insert_content" && markdownBudget(edit.insert_content.content).large) {
		const parts = segmentMarkdown(edit.insert_content.content);
		const position = edit.insert_content.position;
		if (!parts || position.type==="before_content" && parts.some(part=>part.includes(position.anchor))) throw new MarkdownSyncConflictError("Insertion needs a block rebuild.");
		let result: PageMarkdown | undefined;
		let previous = currentMarkdown;
		for (const [i, content] of parts.entries()) {
			const anchor=position.type==="before_content" ? position.anchor : undefined;
			if(anchor && (previous.indexOf(anchor)<0 || previous.indexOf(anchor)!==previous.lastIndexOf(anchor)))throw new MarkdownSyncConflictError("Insertion anchor changed.");
			const expected = anchor ? previous.replace(anchor,()=>content+"\n\n"+anchor) : previous ? previous + "\n\n" + content : content;
			result = await writeMarkdown(params,{type:"insert_content",insert_content:{content,position:anchor?position:{type:previous?"end":"start"}}},expected);
			previous=result.markdown;
			if(i<parts.length-1) await checkpoint?.(previous);
		}
		if (!result || !equivalentMarkdown(localMarkdown,result.markdown)) throw new MarkdownSyncConflictError("Incomplete segmented insertion.");
		return result;
	}
	if (edit.type==="update_content" && edit.update_content.content_updates.length>1) {
		const changes = edit.update_content.content_updates;
		// Preflight the complete plan before the first write. A 2xx response can
		// contain both successful updates and no_match for the remaining ranges.
		const batches: typeof changes[] = [[]];
		const body = (items:typeof changes) => ({type:"update_content",update_content:{content_updates:items}});
		for (const change of changes) {
			if (requestSize(body([change]))>490000) throw new MarkdownSyncConflictError("A range needs a block rebuild.");
			const batch=batches[batches.length-1];
			if(requestSize(body([...batch,change]))>490000) batches.push([change]);
			else batch.push(change);
		}
		let previous=currentMarkdown;
		let result:PageMarkdown | undefined;
		const apply = (source:string,items:typeof changes)=>items.reduce((s,item)=>s.replace(item.old_str,()=>item.new_str),source);
		for (const [i,batch] of batches.entries()){
			const expected=apply(previous,batch);
			result=await writeMarkdown(params,body(batch),expected,async observed=>{
				const live=await retrievePageMarkdown(params);
				// Match at the original boundaries, accounting for length changes in
				// prior ranges. New text may still contain the entire old string.
				let shift=0;
				const missing=batch.filter((item,index)=>{
					const at=previous.indexOf(item.old_str);
					const end=batch[index+1] ? previous.indexOf(batch[index+1].old_str) : previous.length;
					const gap=previous.slice(at+item.old_str.length,end);
					if (live.markdown.startsWith(item.new_str+gap,at+shift)){
						shift+=item.new_str.length-item.old_str.length;
						return false;
					}
					return true;
				});
				const done=batch.filter(item=>!missing.includes(item));
				if(live.markdown!==observed || !missing.length || !done.length ||
					apply(previous,done)!==live.markdown || apply(live.markdown,missing)!==expected ||
					missing.some(item=>live.markdown.indexOf(item.old_str)!==live.markdown.lastIndexOf(item.old_str))) {
					throw new MarkdownSyncConflictError("Unverified partial update.",i18nConfig.SyncUnverified);
				}
				await checkpoint?.(live.markdown);
				return writeMarkdown(params,body(missing),expected);
			});
			previous=result.markdown;
			if(i<batches.length-1) await checkpoint?.(previous);
		}
		if(!result || !equivalentMarkdown(localMarkdown,result.markdown)) throw new MarkdownSyncConflictError("Incomplete Markdown ranges.");
		return result;
	}
	const result = await writeMarkdown(params, edit, localMarkdown);
	// A concurrent edit outside a local match must never become our new baseline.
	if (currentMarkdown && edit.type === "insert_content") {
		const {position} = edit.insert_content;
		const at = position.type === "before_content" ? currentMarkdown.indexOf(position.anchor) : currentMarkdown.length;
		const prefix = currentMarkdown.slice(0, at) + (position.type === "end" ? "\n\n" : "");
		const suffix = position.type === "before_content" ? "\n\n" + currentMarkdown.slice(at) : "";
		if (!result.markdown.startsWith(prefix) || !result.markdown.endsWith(suffix)
			|| result.markdown.length <= prefix.length + suffix.length) {
			throw new MarkdownSyncConflictError("The Notion page changed during insertion. Check the remote content.");
		}
	} else if (edit.type === "update_content") {
		const {old_str} = edit.update_content.content_updates[0];
		const start = currentMarkdown.indexOf(old_str);
		const prefix = currentMarkdown.slice(0, start);
		const suffix = currentMarkdown.slice(start + old_str.length);
		if (!result.markdown.startsWith(prefix) || !result.markdown.endsWith(suffix)
			|| result.markdown.length < prefix.length + suffix.length) {
			throw new MarkdownSyncConflictError("The Notion page changed outside the edited range.");
		}
	}
	return result;
}

function requestSize(body:Record<string,unknown>){
	return new TextEncoder().encode(JSON.stringify({...body,markdown_version:"v2"})).length;
}

async function writeMarkdown(
	params: Pick<MarkdownSyncParams, "request" | "headers" | "pageId" | "onWarnings">,
	body: Record<string, unknown>,
	expected: string,
	recover?: (observed:string)=>Promise<PageMarkdown>,
): Promise<PageMarkdown> {
	if(requestSize(body)>490000)throw new MarkdownSyncConflictError("Markdown request too large. Use a block rebuild.", i18nConfig.SyncUnsafe);
	const response = await params.request(
		{
			url: `https://api.notion.com/v1/pages/${encodeURIComponent(params.pageId)}/markdown`,
			method: "PATCH",
			headers: params.headers(),
			body: JSON.stringify({...body, markdown_version: "v2"}),
		},
		`Updating page markdown ${params.pageId}`,
	);
	// A 503 can arrive after the write committed. Read once, never replay the edit.
	const data = response.status === 503 ? await retrievePageMarkdown(params) : await response.json;
	if (response.status !== 503) ensureSuccessfulStatus(response.status, data, "Updating page markdown");
	if (!isCompleteMarkdown(data)) throw new SyncNoticeError(i18nConfig.SyncIncomplete, "Updating page markdown returned incomplete or unsupported markdown content.");
	if (!notionIdsEqual(data.id, params.pageId)) throw new MarkdownSyncConflictError("Markdown returned for a different page.");
	if (data.warnings !== undefined) {
		if (!Array.isArray(data.warnings)) throw new MarkdownSyncConflictError("Malformed markdown warnings.");
		if (data.warnings.length) params.onWarnings?.(data.warnings);
		if(recover && data.warnings.some(w=>w?.code==="no_match") &&
			data.warnings.every(w=>w?.code==="no_match" || w?.code==="normalized_content"))return recover(data.markdown);
		for (const warning of data.warnings) {
			if (warning?.code !== "normalized_content") {
				throw new MarkdownSyncConflictError("Unverified Markdown update (" + warning?.code + ").", i18nConfig.SyncUnverified);
			}
		}
	}
	if (!equivalentMarkdown(normalizeLineEndings(expected), normalizeLineEndings(data.markdown))) {
		if(recover && response.status===503)return recover(data.markdown);
		throw new MarkdownSyncConflictError("Unverified Markdown result: content changed inside or outside the edited range.", i18nConfig.SyncUnverified);
	}
	return data;
}

async function buildMarkdownState(
	params: Pick<MarkdownSyncParams, "pageId" | "databaseAbName" | "filePath" | "localMarkdown">,
	remoteMarkdown: string,
): Promise<PageSyncState> {
	return {
		version: 1,
		engine: "markdown",
		markdownVersion: 2,
		pageId: params.pageId,
		databaseAbName: params.databaseAbName,
		filePath: params.filePath,
		rootKeys: [],
		nodes: {},
		markdown: {
			localHash: await hashMarkdown(params.localMarkdown),
			remoteHash: await hashMarkdown(remoteMarkdown),
		},
		updatedAt: new Date().toISOString(),
	};
}

async function hashMarkdown(markdown: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(normalizeLineEndings(markdown)),
	);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function ensureSuccessfulStatus(status: number, data: any, context: string): void {
	if (status < 200 || status >= 300) {
		throw new NotionRequestError(status, data, {}, context);
	}
}

function isCompleteMarkdown(data: any): data is PageMarkdown {
	return data?.object === "page_markdown" && typeof data.markdown === "string" && data.truncated === false
		&& Array.isArray(data.unknown_block_ids) && data.unknown_block_ids.length === 0
		&& !hasUnknownBlock(data.markdown);
}

function normalizeComparableMarkdown(markdown: string): string {
	return normalizeLineEndings(markdown).trimEnd();
}

function normalizeLineEndings(markdown: string): string {
	return markdown.replace(/\r\n?/g, "\n");
}
