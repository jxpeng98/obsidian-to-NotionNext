import {readSchema,SchemaMapping} from "./common/NotionSchema";
import {SyncNoticeError, syncNoticeText} from "src/lang/syncNotice";
import type {SyncFeedback} from "./sync/SyncFeedback";
import { App, TFile } from "obsidian";
import { i18nConfig } from "src/lang/I18n";
import {
	analyzeMarkdown, markdownBudget, hashContent, MarkdownReader, markdownToBlocksWithSync, markdownToSyncDocument,
	stripObsidianComments, syncDocumentToBlocks, validateBlocksForAppend, type SyncDocument,
} from "@jxpeng98/martian";
import MyPlugin from "src/main";
import { markdownBody, markdownFrontmatter } from "src/utils/frontmatter";
import { DatabaseDetails } from "../ui/settingTabs";
import { updateYamlInfo } from "./updateYaml";
import { UploadBase, NotionPageResponse, type ResolvedCover } from "./common/UploadBase";
import { attachmentHash, AttachmentProcessor, prepareAttachmentBlocks, type AttachmentPrepareResult } from "./common/AttachmentProcessor";
import { stripCodeAnnotationsDeep } from "./common/blockPayload";
import { AttachmentWrites } from "./common/AttachmentWrites";
import {
	notionIdsEqual,
	isExpectedDatabaseParent,
	isPageInTrash,
	pageLastEditedTimeChanged,
} from "./common/notionPage";
import { rewriteObsidianNoteLinks } from "./common/ObsidianLinks";
import { blockPayloadHash, BlockSyncService, FullReplaceRequiredError, hasConfirmedBlockWrites } from "./sync/BlockSyncService";
import {causedByNotionBlockLimit} from "./sync/NotionBlockClient";
import {adoptMarkdownBlocks} from "./sync/MarkdownAdoption";
import { diffBlocks } from "./sync/BlockDiff";
import { indexSyncBlocks, splitRichTextParagraphs } from "./sync/BlockTree";
import {
	verifyMarkdownForAdoption,
	fingerprintPageMarkdown,
	initializeMarkdownSync,
	MarkdownSyncConflictError,
	rebuildPageMarkdown,
	syncPageMarkdown,
	toNotionEnhancedMarkdown,
	toNotionEnhancedMarkdownV1,
	type MarkdownWarning,
} from "./sync/EnhancedMarkdownSync";
import { partitionRebuildBlocks } from "./sync/BlockRebuild";
import type { BlockDiffResult, BlockSyncProgress, MarkdownSyncPayload, PageSyncState } from "./sync/types";
import {reportSlowStage, timeSyncStage} from "./sync/SyncTiming";
import {matchesMetadata, planPropertyUpdate, propertyDigests, type PageMetadata} from "./sync/PageProperties";
import {migratePageIdentity} from "./sync/SyncStateStore";
import {confirmCreationRetry, CreationRetryCancelled} from "../ui/CreationRetryModal";

export type DatasetType = "general" | "next" | "custom";

interface BaseSyncRequest {
	dataset: DatasetType;
	markdown: string;
	nowFile: TFile;
	app: App;
	isAutoSync?: boolean;
}

interface GeneralSyncRequest extends BaseSyncRequest {
	dataset: "general";
	title: string;
	cover: string;
	tags: string[];
}

interface NextSyncRequest extends BaseSyncRequest {
	dataset: "next";
	title: string;
	emoji: string;
	cover: string;
	tags: string[];
	type: string;
	slug: string;
	stats: string;
	category: string;
	summary: string;
	password: string;
	favicon: string;
	datetime: string;
}

interface CustomSyncRequest extends BaseSyncRequest {
	dataset: "custom";
	cover: string;
	customValues: Record<string, unknown>;
}

export type SyncRequest =
	| GeneralSyncRequest
	| NextSyncRequest
	| CustomSyncRequest;

type TextPayload = Pick<MarkdownSyncPayload, "enhancedMarkdown" | "legacyEnhancedMarkdown" | "markdownMigrationNeedsRewrite">;
type ContentPayload = TextPayload | MarkdownSyncPayload;

function attachmentPaths(payload: ContentPayload) {
	if (!("blocks" in payload) || !payload.attachmentSources) return undefined;
	const paths = Array.from(new Set(Object.values(payload.attachmentSources).map(source=>source.filePath)));
	return paths.length ? paths : undefined;
}

export class Upload2Notion extends UploadBase {

	private mapping?: SchemaMapping;
	constructor(plugin: MyPlugin, dbDetails: DatabaseDetails, feedback?: SyncFeedback) {
		super(plugin, dbDetails, feedback);
	}

	async sync(request: SyncRequest): Promise<NotionPageResponse> {
		this.background = !!request.isAutoSync;
		if (this.feedback) this.feedback.stage = "connection";
		this.plugin.assertSyncStateAvailable();
		await this.ensureDataSourceId();
		this.mapping = this.dbDetails.schema ? new SchemaMapping(this.dbDetails,await readSchema(this.plugin,this.dbDetails,this.background)) : undefined;
		const linkKey = JSON.stringify([this.dbDetails.abName, request.nowFile.path]);
		const pendingId = this.plugin.settings.syncState.pendingLinks?.[linkKey];
		if (pendingId !== undefined) await this.checkPendingCreation(request, pendingId);
		let response: NotionPageResponse;
		try {
			response = await this.upsert(request, linkKey);
		} catch (error) {
			if (causedByNotionBlockLimit(error)) throw new SyncNoticeError(i18nConfig.NotionBlockLimit);
			throw error;
		}

		if (response.response && response.response.status === 200) {
			if (this.feedback) this.feedback.stage = "frontmatter";
			const createdId = this.plugin.settings.syncState.pendingLinks?.[linkKey];
			try {
				await timeSyncStage(this.log, "frontmatter", () => updateYamlInfo(request.markdown, request.nowFile, response.data, request.app,
					this.plugin, this.dbDetails, request.isAutoSync, createdId !== undefined, this.feedback));
			} catch (error) {
				if (createdId) throw this.pendingLinkError(createdId, error);
				throw error;
			}
			if (createdId !== undefined) await this.plugin.clearPendingLink(linkKey, createdId);
		}

		return response;
	}

	private pendingLinkError(id: string, cause?: unknown): Error {
		const message = i18nConfig.PendingPageLink.replace("{key}", `NotionID-${this.dbDetails.abName}`).replace("{id}", id);
		return new SyncNoticeError(message, cause instanceof Error ? `${message} ${cause.message}` : message);
	}

	private uncertainCreationMessage(): string {
		return i18nConfig.UncertainCreation.replace("{key}", `NotionID-${this.dbDetails.abName}`);
	}

	private async checkPendingCreation(request: SyncRequest, pendingId: string | null): Promise<void> {
		// Paths can be reused. Only an explicit ID in the note can recover a link.
		const {app, nowFile, markdown} = request;
		const key = `NotionID-${this.dbDetails.abName}`;
		const explicitId = markdownFrontmatter(markdown)[key];
		if (pendingId !== null) {
			if (!notionIdsEqual(explicitId, pendingId)) throw this.pendingLinkError(pendingId);
			return;
		}
		if (explicitId) return;
		const message = this.uncertainCreationMessage();
		const path = nowFile.path;
		if (request.isAutoSync) throw new SyncNoticeError(message);
		if (!await confirmCreationRetry(app, nowFile.basename, this.dbDetails.fullName, message)) {
			throw new CreationRetryCancelled(i18nConfig.RetryCreationCancelled);
		}
		if (await app.vault.read(nowFile) !== markdown || app.vault.getAbstractFileByPath(path) !== nowFile ||
			app.metadataCache.getFileCache(nowFile)?.frontmatter?.[key]) throw new SyncNoticeError(message);
	}

	private async upsert(request: SyncRequest, linkKey: string): Promise<NotionPageResponse> {
		const {nowFile, app, markdown} = request;
		const pageId = this.getNotionId(app, nowFile, markdown);
		const previous = pageId ? this.plugin.getPageSyncState(this.dbDetails.abName, pageId) : undefined;
		const started = Date.now();
		const hidden = document.hidden;
		if (this.feedback) this.feedback.stage = "payload";
		const payload = await this.buildSyncPayload(markdown, nowFile, request.dataset === "custom", previous);
		reportSlowStage(this.log, "payload", started, hidden);
		this.log.debug("payload", {action: pageId ? "update" : "create", engine: "blocks" in payload ? "blocks" : "markdown",
			blocks: "blocks" in payload ? payload.blocks.length : undefined});
		if (this.feedback) this.feedback.stage = pageId ? "update" : "create";
		const body = request.dataset === "general" ? this.buildGeneralBody(request)
			: request.dataset === "next" ? this.buildNextBody(request)
			: this.buildCustomBody(request);
		const cover = pageId ? await this.resolveCoverForUpdate(request.cover) : this.localCover(request.cover);
		const properties = body.properties;
		this.mapping?.outgoing(properties);
		const icon = request.dataset === "next" ? body.icon ?? null : undefined;
		if (pageId) {
			return this.syncExistingPage(pageId, {properties, icon, cover, payload, nowFile});
		}
		this.applyCover(body, cover.url);
		if (request.dataset === "next" && !request.datetime) {
			body.properties = {...properties, date: {date: {start: new Date().toISOString()}}};
		}
		return this.submitPageWithSync(body, payload, nowFile, linkKey, cover, icon, properties);
	}

	private async buildSyncPayload(markdown: string, nowFile: TFile, strictImageUrls: boolean, previous?: PageSyncState, rebuild = false): Promise<ContentPayload> {
		const source = markdownBody(markdown);
		const reader = new MarkdownReader();
		const ranges = reader.literalRanges;
		const originalContent = rewriteObsidianNoteLinks(source, nowFile, this.plugin.app, this.dbDetails.abName, ranges);
		const publicContent = stripObsidianComments(originalContent, originalContent.includes("%%") ? ranges(originalContent) : undefined);
		const result = new AttachmentProcessor(this.plugin).prepareContent(publicContent, nowFile, ranges);
		const {content} = result;
		const hasAttachments = Object.keys(result.assetSources).length > 0;
		const capabilities = analyzeMarkdown(content);
		const initialOrRebuild = !previous || rebuild;
		const candidate = !hasAttachments && !capabilities.requiresBlocks && (!previous || previous.engine==="markdown")
			? toNotionEnhancedMarkdown(content) : undefined;
		const needsBlocks = (previous && previous.engine !== "markdown") || previous?.pending
			|| hasAttachments || capabilities.requiresBlocks
			|| (initialOrRebuild && candidate!==undefined && markdownBudget(candidate).large);
		const options = {strictImageUrls, notionLimits: {truncate: false}};
		const buildDocument = (text: string) => {
			const doc = markdownToSyncDocument(text, {
				strictImageUrls, identityVersion: 2, includeSourceRange: true, keyStrategy: "semantic-with-position",
			}, reader);
			const invalid = doc.diagnostics.find(item => item.level === "error" || item.code === "unsupported-flow-node");
			if (invalid) throw new FullReplaceRequiredError(invalid.message);
			return doc;
		};
		// A rewrite can split an anchored paragraph or remove an anchor. Validate
		// the original in that case. Plain text never needs a sync tree.
		if (source !== content && analyzeMarkdown(source).needsIdentityCheck) buildDocument(source);
		const sync = needsBlocks || capabilities.needsIdentityCheck ? buildDocument(content) : undefined;
		if (!sync || !needsBlocks) {
			const enhancedMarkdown = candidate ?? toNotionEnhancedMarkdown(content);
			if (publicContent.trim() && !enhancedMarkdown.trim()) {
				throw new FullReplaceRequiredError("Cannot safely convert a non-empty note to an empty Notion page.");
			}
			if (previous?.engine !== "markdown" || previous.markdownVersion === 2 || rebuild) return {enhancedMarkdown};
			return {
				enhancedMarkdown,
				legacyEnhancedMarkdown: toNotionEnhancedMarkdownV1(originalContent),
				markdownMigrationNeedsRewrite: originalContent !== publicContent || enhancedMarkdown !== toNotionEnhancedMarkdown(content, false),
			};
		}
		const blocks = syncDocumentToBlocks(sync, options);
		stripCodeAnnotationsDeep(blocks);
		if (publicContent.trim() && !blocks.length) {
			throw new FullReplaceRequiredError("Cannot safely convert a non-empty note to an empty Notion page.");
		}

		if (hasAttachments) {
			// Always hash the bytes. Obsidian can replace a file without changing its
			// path, size or timestamp. Read one file at a time and never persist bytes.
			const hashes = new Map<string,string>();
			for (const source of Object.values(result.assetSources)) {
				let digest=hashes.get(source.filePath);
				if (!digest) {
					const file=this.plugin.app.vault.getAbstractFileByPath(source.filePath);
					if (!(file instanceof TFile)) throw new SyncNoticeError(i18nConfig.SyncAttachment);
					digest=await attachmentHash(await this.plugin.app.vault.readBinary(file));
					hashes.set(source.filePath,digest);
				}
				source.sha256=digest;
			}
			prepareAttachmentBlocks(blocks, result.assetSources);
			this.attachSourceHashes(sync, result.assetSources);
		}

		const richTextWasSplit = splitRichTextParagraphs(blocks);
		validateBlocksForAppend(blocks);
		const indexed = indexSyncBlocks(sync.root, blocks);
		const incrementalSafe = indexed.incrementalSafe && !richTextWasSplit;
		const unsafeReason = richTextWasSplit
			? "A paragraph exceeded Notion's rich-text array limit and rendered as multiple blocks."
			: indexed.unsafeReason;

		const payload: MarkdownSyncPayload = {
			blocks, blocksByKey: indexed.blocksByKey, sync, rootKeys: sync.root.map(node => node.syncKey),
			incrementalSafe, unsafeReason, enhancedMarkdown: content, enhancedMarkdownSafe: false,
			attachmentSources: result.assetSources,
		};
		if (!rebuild && previous && previous.engine !== "markdown" && (previous.identityVersion ?? 1) === 1) {
			payload.legacy = this.buildLegacyPayload(content, options, result);
			if (!previous.pending) payload.identityOnlySync = markdownToSyncDocument(content, {
				identityVersion: 2, preserveLegacyRendering: true, includeSourceRange: true, keyStrategy: "semantic-with-position",
			});
		}
		return payload;
	}

	private buildLegacyPayload(content: string, options: Record<string, unknown>, rewrites: AttachmentPrepareResult): MarkdownSyncPayload {
		const {blocks, sync} = markdownToBlocksWithSync(content, {...options, notionLimits: {truncate: false}, sync: {identityVersion: 1}});
		stripCodeAnnotationsDeep(blocks);
		prepareAttachmentBlocks(blocks, rewrites.assetSources);
		const indexed = indexSyncBlocks(sync.root, blocks);
		return {blocks, sync, blocksByKey: indexed.blocksByKey, rootKeys: sync.root.map(node => node.syncKey), incrementalSafe: indexed.incrementalSafe, unsafeReason: indexed.unsafeReason, enhancedMarkdown: content, enhancedMarkdownSafe: false, attachmentSources: rewrites.assetSources};
	}

	private attachmentsFor(payload: MarkdownSyncPayload): AttachmentWrites | undefined {
		const sources = payload.attachmentSources;
		if (sources && Object.keys(sources).length) return new AttachmentWrites(this.plugin, this.dbDetails, sources, this.background, this.log);
		return undefined;
	}

	private attachSourceHashes(sync: SyncDocument, sources: NonNullable<AttachmentPrepareResult["assetSources"]>): void {
		const flat = new Map(sync.flat.map(node => [node.syncKey, node]));
		const visit = (node: SyncDocument["root"][number]): boolean => {
			const hadSubtreeHash = node.subtreeHash !== node.contentHash;
			let changed = node.children.map(visit).some(Boolean);
			const ref = node.render.type === "asset" ? node.render.originalRef : node.identity.plainText;
			const source = ref ? sources[ref] : undefined;
			if (source) {
				node.contentHash = source.sha256 ? hashContent({contentHash:node.contentHash, sha256:source.sha256})
					: hashContent({contentHash:node.contentHash,source});
				changed = true;
			}
			if (changed) {
				node.subtreeHash = hadSubtreeHash ? hashContent({contentHash: node.contentHash, childSubtreeHashes: node.children.map(child => child.subtreeHash)}) : node.contentHash;
				Object.assign(flat.get(node.syncKey)!, {contentHash: node.contentHash, subtreeHash: node.subtreeHash});
			}
			return changed;
		};
		sync.root.forEach(visit);
	}

	private getNotionId(app: App, nowFile: TFile, markdown: string): string | undefined {
		const key = `NotionID-${this.dbDetails.abName}`;
		const cached = app.metadataCache.getFileCache(nowFile)?.frontmatter?.[key];
		const current = markdownFrontmatter(markdown)[key];
		if (cached && current && !notionIdsEqual(cached, current)) {
			throw new SyncNoticeError(i18nConfig.SyncPageIdChanged, "Notion page ID changed. Wait for Obsidian to refresh the note metadata and retry.");
		}
		const id = String(current || cached || "").trim();
		if (!id && (current || cached)) throw new SyncNoticeError(i18nConfig.SyncInvalidId, "Invalid Notion page ID. Check the note metadata.");
		if (id && !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(id)) {
			throw new SyncNoticeError(i18nConfig.SyncInvalidId, "Invalid Notion page ID. Check the note metadata.");
		}
		return id || undefined;
	}

	private async fetchIncrementalPage(pageId: string): Promise<NotionPageResponse> {
		const page = await this.fetchPage(pageId);
		if (page.response.status !== 200 || !notionIdsEqual(page.data?.id, pageId) || isPageInTrash(page.data)) {
			throw new SyncNoticeError(i18nConfig.RebuildPageMissing);
		}
		const parent = page.data?.parent;
		if (!isExpectedDatabaseParent(parent, this.dbDetails.databaseID, this.dbDetails.dataSourceID)) {
			await this.ensureDataSourceId(true);
		}
		if (!isExpectedDatabaseParent(
			parent,
			this.dbDetails.databaseID,
			this.dbDetails.dataSourceID,
		)) {
			throw new SyncNoticeError(i18nConfig.RebuildPageMissing);
		}
		if (this.mapping) return {...page,data:{...page.data,properties:this.mapping.incoming(page.data.properties)}};
		return page;
	}

	async rebuildPageContent(nowFile: TFile): Promise<{protectedBlockIds: string[]}> {
		this.plugin.assertSyncStateAvailable();
		const app = this.plugin.app;
		const markdown = await app.vault.read(nowFile);
		const pageId = this.getNotionId(app, nowFile, markdown);
		if (!pageId) throw new SyncNoticeError(i18nConfig.RebuildPageMissing);
		await this.ensureDataSourceId();
		await this.fetchIncrementalPage(pageId);
		const previous = this.plugin.getPageSyncState(this.dbDetails.abName, pageId);
		if (previous && previous.filePath !== nowFile.path) {
			throw new FullReplaceRequiredError(`Stored sync state belongs to ${previous.filePath}.`, i18nConfig.SyncWrongFile);
		}
		const blockClient = this.createNotionBlockClient();
		const payload = await this.buildSyncPayload(markdown, nowFile, this.dbDetails.format === "custom", previous, true);
		if (!("blocks" in payload)) {
			const next = await rebuildPageMarkdown({
				request: (options, context) => this.requestNotion(options, context),
				headers: () => this.notionHeaders(),
				pageId, databaseAbName: this.dbDetails.abName, filePath: nowFile.path,
				localMarkdown: payload.enhancedMarkdown,
				onWarnings: warnings => this.notifyMarkdownWarnings(warnings),
			});
			await this.plugin.setPageSyncState({...next, propertyHash: previous?.propertyHash, propertyDigests: previous?.propertyDigests, managedCover: previous?.managedCover});
			return {protectedBlockIds: []};
		}
		// A new confirmation applies to today's note. Re-enumerate the current
		// tree (including any partial writes) if the saved snapshot is stale.
		let base = previous;
		if (base?.rebuild && blockPayloadHash(base.rebuild.payload) !== blockPayloadHash(payload)) base = undefined;
		if (base?.rebuild && base.pending?.uncertain) {
			try {
				base = (await new BlockSyncService(blockClient).prepare(base, base.rebuild.payload)).state;
			} catch (error) {
				if (!(error instanceof FullReplaceRequiredError)) throw error;
				// The confirmed rebuild starts a fresh plan if the original append
				// cannot be identified. Enumerate and protect the current tree again.
				base = undefined;
			}
		}
		if (!base?.rebuild) {
			validateBlocksForAppend(payload.blocks);
			const diff = diffBlocks(undefined, payload);
			if (diff.requiresFullReplace) throw new FullReplaceRequiredError(diff.reason ?? "Cannot map rebuilt blocks.");
			const partition = await partitionRebuildBlocks(blockClient, pageId);
			const {legacy, identityOnlySync, ...rebuildPayload} = payload;
			base = {
				version: 1, engine: "blocks", identityVersion: payload.sync.identityVersion,
				pageId, databaseAbName: this.dbDetails.abName, filePath: nowFile.path,
				rootKeys: [], nodes: {}, updatedAt: new Date().toISOString(),
				propertyHash: previous?.propertyHash, propertyDigests: previous?.propertyDigests, managedCover: previous?.managedCover,
				rebuild: {...partition, payload: rebuildPayload},
			};
			await this.plugin.setPageSyncState(base);
		}

		const rebuild = base.rebuild!;
		const service = new BlockSyncService(this.createNotionBlockClient(this.attachmentsFor(rebuild.payload)));
		const next = await service.sync({
			pageId, databaseAbName: this.dbDetails.abName, filePath: nowFile.path,
			previous: base, payload: rebuild.payload,
			onProgress: (pending, checkpoint) => this.persistBlockProgress(base, pending, checkpoint),
		});
		await this.captureBlockBaseline(pageId, next);
		next.attachmentPaths = attachmentPaths(rebuild.payload);
		next.propertyHash = base.propertyHash;
		next.propertyDigests = base.propertyDigests;
		next.managedCover = base.managedCover;
		await this.plugin.setPageSyncState(next);
		return {protectedBlockIds: rebuild.protectedBlockIds};
	}

	private withRebuildHint(reason: string): string {
		return `${reason} ${i18nConfig.RebuildContentHint}`;
	}

	private async syncExistingPage(pageId: string, params: {
		properties: Record<string, unknown>;
		payload: ContentPayload;
		nowFile: TFile;
		cover: ResolvedCover;
		icon?: unknown;
	}): Promise<NotionPageResponse> {
		const currentPage = await this.fetchIncrementalPage(pageId);
		const propertyHash = this.pagePropertyHash(params.properties, params.icon, params.cover);
		let plannedDiff: BlockDiffResult | undefined;
		const stored = this.plugin.getPageSyncState(this.dbDetails.abName, pageId);
		const target: PageMetadata = {properties: params.properties, icon: params.icon};
		if (params.cover.url) target.cover = {type:"external", external:{url:params.cover.url}};
		else if (stored?.managedCover) target.cover = null;
		const plan = (page: any) => planPropertyUpdate(page, {...target,
			properties: this.preserveFiles(params.properties, page.properties, stored?.propertyDigests)}, stored?.propertyDigests);
		const metadataChanged = propertyHash !== stored?.propertyHash && !!plan(currentPage.data);
		let previous = stored;
		let observedFingerprint: string | undefined;
		let bodyChanged = true;
		let reconciledWrite = false;
		if (previous && previous.filePath !== params.nowFile.path) {
			throw new FullReplaceRequiredError(
				`Stored sync state belongs to ${previous.filePath}, not ${params.nowFile.path}.`,
				i18nConfig.SyncWrongFile,
			);
		}
		if (previous?.engine === "markdown" && "blocks" in params.payload) {
			try {
				const remote = await verifyMarkdownForAdoption({
					request: (options, context) => this.requestNotion(options, context),
					headers: () => this.notionHeaders(), pageId,
				}, previous);
				previous = await adoptMarkdownBlocks(this.createNotionBlockClient(), previous, params.payload, remote);
			} catch (error) {
				throw new FullReplaceRequiredError(this.withRebuildHint((error as Error).message), syncNoticeText(error, i18nConfig.SyncUnsafe));
			}
		}
		if (!previous && "blocks" in params.payload) {
			throw new FullReplaceRequiredError(this.withRebuildHint("No stored block mapping exists for this page."));
		}
		if (previous?.rebuild) throw new FullReplaceRequiredError(this.withRebuildHint("A rebuild is already in progress."));
		if (previous && previous.engine !== "markdown") {
			if (!("blocks" in params.payload)) throw new FullReplaceRequiredError("Stored engine changed during sync.");
			let blockPayload = params.payload;
			if ((previous.identityVersion ?? 1) === 1) {
				const migrated = migratePageIdentity(previous, blockPayload);
				if (migrated) previous = migrated;
				else if (blockPayload.legacy) blockPayload = blockPayload.legacy;
			}
			if (previous.pending) {
				try {
					const prepared = await new BlockSyncService(this.createNotionBlockClient()).prepare(previous, blockPayload);
					previous = prepared.state;
					reconciledWrite = prepared.confirmedWrite;
				} catch (error) {
					throw new FullReplaceRequiredError(this.withRebuildHint((error as Error).message), syncNoticeText(error, i18nConfig.SyncUnsafe));
				}
			}
			params.payload = blockPayload;
			const diff = previous.pending ? {operations: previous.pending.operations, requiresFullReplace: false, reason: undefined}
				: (plannedDiff = diffBlocks(previous, blockPayload));
			if (diff.requiresFullReplace) {
				throw new FullReplaceRequiredError(diff.reason ?? "The block update cannot be applied safely.");
			}
			bodyChanged = reconciledWrite || hasConfirmedBlockWrites(stored?.pending) || diff.operations.some(operation => operation.type !== "keep");
			if (!reconciledWrite) {
				if (previous.remoteFingerprint) observedFingerprint = await this.readBlockFingerprint(pageId);
				if (previous.adoptingMarkdown && !observedFingerprint) {
					throw new FullReplaceRequiredError("Cannot verify the Notion page during engine migration.");
				}
				const editedAt = currentPage.data?.last_edited_time;
				const changed = observedFingerprint ? observedFingerprint !== previous.remoteFingerprint
					: pageLastEditedTimeChanged(previous.lastEditedTime, editedAt);
				if (changed) throw new FullReplaceRequiredError(this.withRebuildHint("The Notion page changed after the last block sync. Resolve the remote edits before uploading again."), i18nConfig.SyncBlockChanged);
				if (!observedFingerprint && (!previous.lastEditedTime || typeof editedAt !== "string")) {
					throw new FullReplaceRequiredError(this.withRebuildHint("Cannot verify the current Notion page against its block sync baseline."));
				}
			}
		}

		let next: PageSyncState;
		try {
			next = await this.syncExistingPageContent(pageId, params.payload, params.nowFile, propertyHash, previous, plannedDiff, stored);
		} catch (error) {
			let reason = causedByNotionBlockLimit(error) ? i18nConfig.NotionBlockLimit : (error as Error).message;
			if (error instanceof MarkdownSyncConflictError) reason = this.withRebuildHint(reason);
			throw new SyncNoticeError(syncNoticeText(error),
				`Incremental content sync stopped without clearing the Notion page: ${reason}`,
			);
		}
		next.attachmentPaths=attachmentPaths(params.payload);
		next.propertyHash = previous?.propertyHash;
		next.propertyDigests = previous?.propertyDigests;
		next.managedCover = previous?.managedCover;
		let updated = currentPage;
		try {
			// The body may have taken several requests. Check the affected fields
			// again before writing, including after a resumed or failed update.
			const metadata = metadataChanged ? plan((await this.fetchIncrementalPage(pageId)).data) : undefined;
			if (metadata) {
				updated = await this.updatePage(pageId, this.mapping ? {...metadata,properties:this.mapping.outgoing(metadata.properties)} : metadata);
				if (updated.response.status === 503) {
					const confirmed = await this.fetchIncrementalPage(pageId);
					if (!matchesMetadata(confirmed.data, metadata)) throw new SyncNoticeError(i18nConfig.SyncUnverified);
					updated = confirmed;
				}
			}
			if (updated.response.status === 200) {
				next.propertyHash = propertyHash;
				next.propertyDigests = {...stored?.propertyDigests, ...propertyDigests(target)};
				next.managedCover = !!params.cover.url;
			}
		} finally {
			if (next.engine === "blocks") {
				if (!bodyChanged && !metadataChanged && observedFingerprint && currentPage.data?.last_edited_time) {
					next.remoteFingerprint = observedFingerprint;
					next.lastEditedTime = currentPage.data.last_edited_time;
				} else {
					await this.captureBlockBaseline(pageId, next, bodyChanged ? undefined : observedFingerprint);
				}
			}
			// Ignore only the bookkeeping timestamp. Compare against the actual
			// durable state so completing a pending write always clears it.
			const current = this.plugin.getPageSyncState(this.dbDetails.abName, pageId);
			if (!current || comparableState(next) !== comparableState(current)) {
				await this.plugin.setPageSyncState(next);
			}
		}
		return updated;
	}

	private async syncExistingPageContent(
		pageId: string,
		payload: ContentPayload,
		nowFile: TFile,
		propertyHash: string,
		previous?: PageSyncState,
		plannedDiff?: BlockDiffResult,
		stored?: PageSyncState,
	): Promise<PageSyncState> {
		if (!("blocks" in payload)) {
			return syncPageMarkdown({
				request: (options, context) => this.requestNotion(options, context),
				headers: () => this.notionHeaders(),
				pageId,
				databaseAbName: this.dbDetails.abName,
				filePath: nowFile.path,
				localMarkdown: payload.enhancedMarkdown,
				propertyHash,
				onPartial: state=>this.plugin.setPageSyncState(state),
				legacyLocalMarkdown: payload.legacyEnhancedMarkdown,
				migrationNeedsRewrite: payload.markdownMigrationNeedsRewrite,
				onWarnings: warnings => this.notifyMarkdownWarnings(warnings),
				previous,
			});
		}
		if (!previous) {
			throw new FullReplaceRequiredError("No stored block mapping exists for this page.");
		}
		if (previous.filePath !== nowFile.path) {
			throw new FullReplaceRequiredError(
				`Stored block mapping belongs to ${previous.filePath}, not ${nowFile.path}.`,
				i18nConfig.SyncWrongFile,
			);
		}

		const service = new BlockSyncService(this.createNotionBlockClient(this.attachmentsFor(payload)));
		return service.sync({
			pageId,
			databaseAbName: this.dbDetails.abName,
			filePath: nowFile.path,
			previous,
			payload,
			plannedDiff,
			onProgress: (progress, checkpoint) => {
				// Notion declined the very first insert. Keep the original Markdown
				// state so the user can remove the attachment and continue editing.
				if (stored?.engine === "markdown" && (checkpoint === "clear" || checkpoint === "rejected")
					&& !hasConfirmedBlockWrites(progress)) return this.plugin.setPageSyncState(stored);
				return this.persistBlockProgress(previous, progress, checkpoint);
			},
		});
	}

	private async initializePageContent(
		pageId: string,
		payload: MarkdownSyncPayload,
		nowFile: TFile,
	): Promise<PageSyncState | undefined> {
		if (!payload.incrementalSafe) {
			await this.appendDeepBlockChildren(pageId, payload.blocks, this.attachmentsFor(payload));
			await this.plugin.removePageSyncState(this.dbDetails.abName, pageId);
			return;
		}

		const service = new BlockSyncService(this.createNotionBlockClient(this.attachmentsFor(payload)));
		const nextState = await service.sync({
			pageId,
			databaseAbName: this.dbDetails.abName,
			filePath: nowFile.path,
			previous: undefined,
			payload,
		});
		await this.captureBlockBaseline(pageId, nextState);
		return nextState;
	}

	private async readBlockFingerprint(pageId: string): Promise<string | undefined> {
		return fingerprintPageMarkdown({
			request: (options, context) => this.requestNotion(options, context),
			headers: () => this.notionHeaders(), pageId,
		});
	}

	private async captureBlockBaseline(pageId: string, state: PageSyncState, observedFingerprint?: string): Promise<void> {
		const fingerprint = observedFingerprint ?? await this.readBlockFingerprint(pageId);
		const page = await this.fetchPage(pageId);
		if (page.response.status !== 200 || typeof page.data?.last_edited_time !== "string") {
			throw new Error("Cannot record the last edit time after Notion block sync.");
		}
		if (state.adoptingMarkdown && !fingerprint) {
			throw new FullReplaceRequiredError("Cannot verify an interrupted Markdown migration.");
		}
		if (fingerprint) state.remoteFingerprint = fingerprint;
		else delete state.remoteFingerprint;
		state.lastEditedTime = page.data.last_edited_time;
	}

	private async persistBlockProgress(
		previous: PageSyncState,
		progress: BlockSyncProgress,
		checkpoint: "before" | "confirmed" | "rejected" | "clear",
	): Promise<void> {
		// The next write saves all preceding confirmations with its in-flight
		// request. Until then the durable in-flight checkpoint is recoverable.
		if (checkpoint === "confirmed") return;
		const state = {...previous, pending: checkpoint === "clear" ? undefined : progress};
		if (checkpoint === "rejected" && hasConfirmedBlockWrites(progress) && !previous.rebuild) {
			await this.captureBlockBaseline(previous.pageId, state);
			progress.lastEditedTime = state.lastEditedTime;
		}
		await this.plugin.setPageSyncState(state);
	}

	// Files properties are whole lists. Never resend or clear remote files as
	// a side effect of updating another property (including the page title).
	private preserveFiles(properties: Record<string, unknown>, remote: Record<string, {files?: {external?: {url?: string}}[]}> | undefined, baseline?: Record<string,string>) {
		const updates = {...properties};
		for (const [key, value] of Object.entries(properties)) {
			if (!value || typeof value !== "object" || !("files" in value) || !Array.isArray(value.files)) continue;
			const files = remote?.[key]?.files;
			if (baseline?.["property:" + key] === propertyDigests({properties: {[key]: value}})["property:" + key]
				|| !value.files.length || value.files.every(file => files?.some(item => item.external?.url === file.external?.url))) {
				delete updates[key];
			} else if (!Array.isArray(files) || files.length > 0) {
				throw new SyncNoticeError(i18nConfig.NotionFilesConflict.replace("{property}", key));
			}
		}
		return updates;
	}

	private pagePropertyHash(properties: Record<string, unknown>, icon: unknown, cover: ResolvedCover): string {
		return hashContent(JSON.stringify({properties, icon, cover}, (_key, value) => {
			if (value && typeof value === "object" && !Array.isArray(value)) {
				return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
			}
			return value;
		}));
	}

	private async submitPageWithSync(
		body: any,
		payload: ContentPayload,
		nowFile: TFile,
		linkKey: string,
		cover: ResolvedCover,
		icon?: unknown,
		managedProperties = body.properties,
	): Promise<NotionPageResponse> {
		// POST /pages with markdown can consume the first H1 even when a title is supplied.
		// Create metadata first; write the body through the markdown endpoint below.
		const outgoing = this.mapping ? {...body, properties:this.mapping.outgoing(body.properties)} : body;
		await this.plugin.recordPageCreation(linkKey, null);
		let created: NotionPageResponse;
		try {
			created = await this.createPage(outgoing);
		} catch (error) {
			throw new SyncNoticeError(this.uncertainCreationMessage(), `${this.uncertainCreationMessage()} ${(error as Error).message}`);
		}
		const recovering = created.response.status === 503;
		if (!recovering && created.response.status !== 200) {
			await this.plugin.clearPendingLink(linkKey, null);
			return created;
		}

		// Persist the ID before any content request. A crash or foreign write must
		// never turn this page into a cleanup target or a second POST.
		const id: string = recovering ? created.data.additional_data.committed_resource_id : created.data.id;
		try {
			await this.plugin.recordPageCreation(linkKey, id);
			if (recovering) {
				created = await this.fetchIncrementalPage(id);
				if (!matchesMetadata(created.data, body)) throw new SyncNoticeError(i18nConfig.SyncUnverified);
			}
			if ("blocks" in payload && (await this.createNotionBlockClient().listChildren(id)).length) {
				throw new SyncNoticeError(i18nConfig.SyncUnverified);
			}
			let state: PageSyncState | undefined;
			if (!("blocks" in payload)) {
				state = await initializeMarkdownSync({
					request: (options, context) => this.requestNotion(options, context),
					headers: () => this.notionHeaders(),
					pageId: created.data.id,
					databaseAbName: this.dbDetails.abName,
					filePath: nowFile.path,
					localMarkdown: payload.enhancedMarkdown,
					onWarnings: warnings => this.notifyMarkdownWarnings(warnings),
				});
			} else {
				state = await this.initializePageContent(created.data.id, payload, nowFile);
			}
			if (state) {
				state.attachmentPaths=attachmentPaths(payload);
				state.propertyHash = this.pagePropertyHash(managedProperties, icon, cover);
				state.propertyDigests = propertyDigests({...body, icon, cover: body.cover ?? null});
				state.managedCover = !!cover.url;
			}
			await this.plugin.recordPageCreation(linkKey, created.data.id, state);
		} catch (error) {
			throw this.pendingLinkError(id, error);
		}
		return created;
	}

	private notifyMarkdownWarnings(warnings: MarkdownWarning[]): void {
		// Normalization and recovered searches require no action. Unverified
		// results are rejected by EnhancedMarkdownSync and reported once at the end.
		this.log.debug("markdown.warnings", {count: warnings.length,
			normalized: warnings.filter(w => w?.code === "normalized_content").length,
			unmatched: warnings.filter(w => w?.code === "no_match").length});
	}

	private buildGeneralBody(params: {title: string; tags: string[]}): any {
		const {
			customTitleButton,
			customTitleName,
			tagButton,
		} = this.dbDetails;

		return {
			parent: this.dataSourceParent(),
			properties: {
				[customTitleButton ? customTitleName : "title"]: this.buildTitleProperty(params.title),
				...(tagButton
					? {
						tags: {
							multi_select:
								params.tags && params.tags.length > 0
									? params.tags.map((tag) => ({name: tag}))
									: [],
						},
					}
					: {}),
			},
		};
	}

	private buildNextBody(params: {
		title: string;
		emoji: string;
		tags: string[];
		type: string;
		slug: string;
		stats: string;
		category: string;
		summary: string;
		password: string;
		favicon: string;
		datetime: string;
	}): any {
		const pageProperties: any = {
			parent: this.dataSourceParent(),
			properties: {
				title: this.buildTitleProperty(params.title),
				type: {
					select: {
						name: params.type || "Post",
					},
				},
				status: {
					[this.dbDetails.schema?.fields.find(f=>f.local==="status")?.type==="status" ? "status" : "select"]: {
						name: params.stats || "Draft",
					},
				},
				category: {
					select: {
						name: params.category || "Obsidian",
					},
				},
				password: this.buildRichTextProperty(this.normalizeTextValue(params.password)),
				icon: this.buildRichTextProperty(this.normalizeTextValue(params.favicon)),
				...(params.datetime ? {date: {date: {start: params.datetime}}} : {}),
			},
		};

		if (params.tags && params.tags.length > 0) {
			pageProperties.properties.tags = {
				multi_select: params.tags.map((tag) => ({name: tag})),
			};
		}

		if (params.emoji) {
			pageProperties.icon = {
				emoji: params.emoji,
			};
		}

		if (params.slug) {
			pageProperties.properties.slug = this.buildRichTextProperty(params.slug);
		}

		if (params.summary) {
			pageProperties.properties.summary = this.buildRichTextProperty(params.summary);
		}

		return {
			...pageProperties,
		};
	}

	private buildCustomBody(params: {
		customValues: Record<string, unknown>;
	}): any {
		const {customProperties} = this.dbDetails;
		const properties: { [key: string]: any } = {};

		if (customProperties) {
			customProperties.forEach(({customName, customType}) => {
				if (params.customValues[customName] !== undefined) {
					const propertyValue = this.buildCustomProperty(customName, customType, params.customValues);
					if (propertyValue !== undefined) {
						properties[customName] = propertyValue;
					}
				}
			});
		}

		return {
			parent: this.dataSourceParent(),
			properties,
		};
	}

	private dataSourceParent(): {type: "data_source_id"; data_source_id: string} {
		const dataSourceId = this.dbDetails.dataSourceID?.trim();
		if (!dataSourceId) {
			throw new Error("Data Source ID was not resolved before building the Notion page.");
		}
		return {type: "data_source_id", data_source_id: dataSourceId};
	}

	private buildCustomProperty(customName: string, customType: string, customValues: Record<string, unknown>) {
		const rawValue = customValues[customName];
		const textValue = this.normalizeTextValue(rawValue);

		switch (customType) {
			case "title":
				return this.buildTitleProperty(textValue);
			case "rich_text":
				return this.buildRichTextProperty(textValue);
			case "date":
				return {
					date: textValue ? { start: textValue } : null,
				};
			case "number":
				return {
					number: this.normalizeNumberValue(rawValue),
				};
			case "phone_number":
				return {
					phone_number: textValue ?? null,
				};
			case "email":
				return {
					email: textValue ?? null,
				};
			case "url":
				return {
					url: textValue ?? null,
				};
			case "files":
				return {
					files: this.normalizeFileList(customName, rawValue),
				};
			case "checkbox":
				return {
					checkbox: this.normalizeCheckboxValue(rawValue),
				};
			case "status":
				return {status: textValue ? {name:textValue} : null};
			case "select":
				return {
					select: textValue ? { name: textValue } : null,
				};
			case "multi_select":
				return {
					multi_select: this.normalizeStringArray(rawValue).map((item) => ({name: item})),
				};
			case "relation":
				return {
					relation: this.normalizeStringArray(rawValue).map((item) => ({id: item})),
				};
			default:
				return undefined;
		}
	}

	private buildTitleProperty(value?: string): any {
		return {
			title: value
				? [
					{
						text: {
							content: value,
						},
					},
				]
				: [],
		};
	}

	private buildRichTextProperty(value?: string): any {
		return {
			rich_text: value
				? [
					{
						text: {
							content: value,
						},
					},
				]
				: [],
		};
	}

	private normalizeTextValue(value: unknown): string | undefined {
		if (value === null || value === undefined) {
			return undefined;
		}
		const text = String(value).trim();
		return text.length > 0 ? text : undefined;
	}

	private normalizeNumberValue(value: unknown): number | null {
		if (value === null || value === undefined || value === "") {
			return null;
		}
		const parsed = Number(value);
		return Number.isFinite(parsed) ? parsed : null;
	}

	private normalizeCheckboxValue(value: unknown): boolean {
		if (typeof value === "boolean") {
			return value;
		}
		if (typeof value === "string") {
			const normalized = value.trim().toLowerCase();
			if (normalized === "true") {
				return true;
			}
			if (normalized === "false") {
				return false;
			}
		}
		return Boolean(value);
	}

	private normalizeStringArray(value: unknown): string[] {
		if (Array.isArray(value)) {
			return value
				.map((item) => this.normalizeTextValue(item))
				.filter((item): item is string => !!item);
		}

		const singleValue = this.normalizeTextValue(value);
		return singleValue ? [singleValue] : [];
	}

	private normalizeFileList(propertyName: string, value: unknown): any[] {
		const urls = this.normalizeStringArray(value);
		if (urls.length > 1) {
			this.feedback?.warn(i18nConfig.NotionSingleFileProperty.replace("{property}", () => propertyName), "fileProperty");
		}
		return urls.slice(0, 1).map((url) => ({
			name: url,
			type: "external",
			external: {
				url,
			},
		}));
	}
}

function comparableState(state: PageSyncState): string {
	const {updatedAt, ...fields} = state;
	return JSON.stringify(Object.entries(fields).filter(([, value]) => value !== undefined)
		.sort(([a], [b]) => a.localeCompare(b)));
}
