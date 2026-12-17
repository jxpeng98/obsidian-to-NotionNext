import type { BlockOperation, SyncDocument } from "@jxpeng98/martian";
export type { BlockOperation, BlockDiffResult } from "@jxpeng98/martian";

export type CurrentSyncNode = SyncDocument["root"][number];

export interface SyncBlockRecord {
	explicitKey?: string;
	syncKey: string;
	blockId: string;
	nodeType: CurrentSyncNode["nodeType"];
	blockType: string;
	stability: CurrentSyncNode["stability"];
	parentKey?: string;
	childKeys: string[];
	order: number;
	path: number[];
	contentHash: string;
	subtreeHash: string;
	matchText?: string;
	recoveryHash?: string;
}

export type SyncNodeSnapshot = Omit<SyncBlockRecord, "blockId">;

export interface PageSyncState {
	version: 1;
	identityVersion?: 1 | 2;
	engine?: "blocks" | "markdown";
	markdownVersion?: 1 | 2;
	adoptingMarkdown?: true;
	pageId: string;
	databaseAbName: string;
	filePath: string;
	rootKeys: string[];
	nodes: Record<string, SyncBlockRecord>;
	markdown?: {
		localHash: string;
		remoteHash: string;
	};
	lastEditedTime?: string;
	remoteFingerprint?: string;
	propertyHash?: string;
	propertyDigests?: Record<string,string>;
	managedCover?: boolean;
	attachmentPaths?: string[];
	updatedAt: string;
	pending?: BlockSyncProgress;
	rebuild?: BlockRebuildPlan;
}

export interface BlockRebuildPlan {
	payload: MarkdownSyncPayload;
	oldBlockIds: string[];
	protectedBlockIds: string[];
}

export interface BlockSyncProgress {
	payloadHash: string;
	operations: BlockOperation[];
	done: string[];
	blockIds: Record<string, string>;
	appended: Record<
		string,
		Array<{ path: number[]; block: { id: string; type?: string } }>
	>;
	uncertain: boolean;
	lastEditedTime?: string;
	targetNodes?: Record<string, SyncNodeSnapshot>;
	appendAnchors?: Record<string, AppendAnchor>;
	inFlight?: PendingBlockWrite;
}

export interface AppendAnchor {
	parentId: string;
	position: BlockPosition;
}

export type PendingBlockWrite =
	| (AppendAnchor & {type: "append"; operationId: string; children: any[]; paths: number[][]; committedIds?: string[]})
	| {type: "patch"; operationId: string; blockId: string; block: any}
	| {type: "delete"; operationId: string; blockId: string};

export interface IncrementalSyncState {
	version: 1;
	pages: Record<string, PageSyncState>;
	attachmentUploads?: Record<string, string>;
	// null means a create was started but no durable page ID is available yet.
	pendingLinks?: Record<string, string | null>;
}

export interface AttachmentSource {
	sha256?: string;
	filePath: string;
	size: number;
	mtime: number;
}

export interface MarkdownSyncPayload {
	legacy?: MarkdownSyncPayload;
	identityOnlySync?: SyncDocument;
	blocks: any[];
	blocksByKey: Record<string, any>;
	sync: SyncDocument;
	rootKeys: string[];
	incrementalSafe: boolean;
	unsafeReason?: string;
	enhancedMarkdown: string;
	legacyEnhancedMarkdown?: string;
	markdownMigrationNeedsRewrite?: boolean;
	enhancedMarkdownSafe: boolean;
	attachmentSources?: Record<string, AttachmentSource>;
}

export type BlockPosition =
	| { type: "start" }
	| { type: "end" }
	| { type: "after_block"; after_block: { id: string } };
