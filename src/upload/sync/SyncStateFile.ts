import {systemLog, problem} from "../../utils/diagnostics";
import type {DataAdapter} from "obsidian";
import {buildSyncStateKey, emptyIncrementalSyncState, validatePersistedSyncState} from "./SyncStateStore";
import {reportSlowStage, timeSyncStage} from "./SyncTiming";
import type {IncrementalSyncState, PageSyncState} from "./types";

export type SyncStateChange = PageSyncState | ((state: IncrementalSyncState) => IncrementalSyncState);
interface Batch {
	changes: SyncStateChange[];
	finished: Promise<IncrementalSyncState>;
	queuedAt: number;
	hidden: boolean;
	installed?: boolean;
}

// Copy the page index once per consecutive group of upserts. Other changes can
// replace the index (e.g. a deletion), so preserve their order and start afresh.
function applyChanges(base: IncrementalSyncState, changes: SyncStateChange[]): IncrementalSyncState {
	let next = base;
	let writablePages: IncrementalSyncState["pages"] | undefined;
	for (const change of changes) {
		if (typeof change === "function") {
			next = change(next);
			writablePages = undefined;
		} else {
			if (!writablePages) {
				writablePages = {...next.pages};
				next = {...next, pages: writablePages};
			}
			writablePages[buildSyncStateKey(change.databaseAbName, change.pageId)] = change;
		}
	}
	return next;
}

export class SyncStateFile {
	private tail = Promise.resolve();
	private committed = emptyIncrementalSyncState();
	private useBackup = false;
	private queued?: Batch;

	constructor(private readonly adapter: DataAdapter, private readonly path: string, private readonly log = systemLog) {}

	async load(): Promise<IncrementalSyncState | undefined> {
		await this.tail;
		const backup = `${this.path}.bak`;
		if (!await this.adapter.exists(this.path)) {
			if (!await this.adapter.exists(backup)) {
				this.committed = emptyIncrementalSyncState();
				return undefined;
			}
			await this.adapter.rename(backup, this.path);
		}
		const parsed = JSON.parse(await this.adapter.read(this.path));
		this.committed = validatePersistedSyncState(parsed);
		return this.committed;
	}

	// Apply each batch to the last durable snapshot, even when a previous
	// write was still in flight when these changes arrived and later failed.
	update(change: SyncStateChange): Promise<IncrementalSyncState> {
		if (this.queued) {
			this.queued.changes.push(change);
			return this.queued.finished;
		}
		const batch: Batch = {
			changes: [change],
			queuedAt: Date.now(),
			hidden: document.hidden,
			finished: this.tail.then(() => {
				if (batch.installed) return this.committed;
				this.take(batch);
				return timeSyncStage(this.log, "stateWrite", () => this.commit(batch));
			}),
		};
		this.queued = batch;
		this.tail = batch.finished.then(() => undefined, () => undefined);
		return batch.finished;
	}

	private take(batch: Batch) {
		if (this.queued === batch) this.queued = undefined;
		reportSlowStage(this.log, "stateQueue", batch.queuedAt, batch.hidden);
	}

	private async commit(batch: Batch): Promise<IncrementalSyncState> {
		let next = applyChanges(this.committed, batch.changes);
		if (next === this.committed) return next;

		const temporary = `${this.path}.tmp`;
		await this.adapter.write(temporary, JSON.stringify(next));
		// On backup-only adapters a second rotation costs three extra operations.
		// Fold in at most one waiting batch before moving the live file. Later
		// edits get their own batch, so a busy vault cannot postpone installation.
		const waiting = this.useBackup ? this.queued : undefined;
		if (waiting) {
			this.take(waiting);
			const combined = applyChanges(next, waiting.changes);
			if (combined !== next) await this.adapter.write(temporary, JSON.stringify(combined));
			next = combined;
		}
		await this.install(temporary);
		this.committed = next;
		// If either write or installation failed, the waiting batch still runs
		// against the last durable state when its turn in the queue arrives.
		if (waiting) waiting.installed = true;
		return next;
	}

	async migrate(state: IncrementalSyncState): Promise<void> {
		await this.update(() => state);
		const persisted = await this.load();
		if (JSON.stringify(persisted) !== JSON.stringify(state)) {
			throw new Error("Migrated Notion sync state could not be verified.");
		}
	}

	private async install(temporary: string): Promise<void> {
		const backup = `${this.path}.bak`;
		// Remember a successful backup replacement for this adapter. A missing
		// live file or a stale backup invalidates the shortcut.
		if (this.useBackup) {
			try {
				await this.adapter.rename(this.path, backup);
			} catch {
				this.useBackup = false;
			}
		}
		if (!this.useBackup) {
			try {
				await this.adapter.rename(temporary, this.path);
			} catch (error) {
				if (!await this.adapter.exists(this.path)) throw error;
				if (await this.adapter.exists(backup)) await this.adapter.remove(backup);
				await this.adapter.rename(this.path, backup);
				this.useBackup = true;
			}
		}
		if (this.useBackup) {
			try {
				await this.adapter.rename(temporary, this.path);
			} catch (writeError) {
				this.useBackup = false;
				await this.adapter.rename(backup, this.path);
				throw writeError;
			}
		}
		// The live file is already committed. A stale backup can be removed
		// during the next replacement and must not roll back in-memory state.
		try {
			if (this.useBackup || await this.adapter.exists(backup)) await this.adapter.remove(backup);
		} catch (error) {
			this.log.warn("state.backupRemoval", problem(error));
		}
	}
}
