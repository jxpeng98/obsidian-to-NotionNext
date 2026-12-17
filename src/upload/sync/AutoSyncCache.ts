import type {TFile} from "obsidian";

// Count UTF-16 code units, including YAML. Skipping a cache entry only costs
// another sync check. The durable page baseline lives in SyncStateFile.
const MAX_NOTES = 128;
const MAX_CONTENT_LENGTH = 2 * 1024 * 1024;

export class AutoSyncCache {
	private entries = new Map<string, {file: TFile; content: string}>();
	private length = 0;

	get size() { return this.entries.size; }

	clear() {
		this.entries.clear();
		this.length = 0;
	}

	// Invalidate first. A failed or oversized revision must not leave an old hit.
	take(file: TFile): string | undefined {
		const previous = this.remove(file.path);
		return previous?.file === file ? previous.content : undefined;
	}

	remember(file: TFile, content: string) {
		this.remove(file.path);
		if (content.length > MAX_CONTENT_LENGTH) return;
		for (const path of this.entries.keys()) {
			if (this.size < MAX_NOTES && this.length + content.length <= MAX_CONTENT_LENGTH) break;
			this.remove(path);
		}
		this.entries.set(file.path, {file, content});
		this.length += content.length;
	}

	private remove(path: string) {
		const entry = this.entries.get(path);
		if (entry) {
			this.entries.delete(path);
			this.length -= entry.content.length;
		}
		return entry;
	}
}
