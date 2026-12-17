import {problem, systemLog} from "../../utils/diagnostics";
import {SyncNoticeError} from "src/lang/syncNotice";
import {i18nConfig} from "../../lang/I18n";
import {TFile} from "obsidian";
import type MyPlugin from "src/main";
import type {DatabaseDetails} from "../../ui/settingTabs";
import type {AttachmentSource} from "../sync/types";
import {attachmentSourceForBlock, attachmentHash} from "./AttachmentProcessor";
import {AttachmentUploader} from "./AttachmentUploader";

export class AttachmentWrites {
	private readonly uploader: AttachmentUploader;
	private readonly uploaded = new Map<string, string>();

	constructor(
		private readonly plugin: MyPlugin,
		private readonly database: DatabaseDetails,
		private readonly sources: Record<string, AttachmentSource>,
		background = false,
		private readonly log = plugin.diagnostics ?? systemLog,
	) {
		this.uploader = new AttachmentUploader(plugin, database, background, this.log);
	}

	async write<T>(blocks: any[], send: (blocks: any[]) => Promise<T>, confirmed: (value: T) => boolean): Promise<T> {
		let retried = false;
		while (true) {
			const used: Record<string, string> = {};
			const cached: Record<string, string> = {};
			const outgoing = [];
			for (const block of blocks) {
				const source = attachmentSourceForBlock(block, this.sources);
				if (!source) {
					outgoing.push(block);
					continue;
				}
				const {key, id, fromCache} = await this.resolve(source);
				used[key] = id;
				if (fromCache) cached[key] = id;
				const fields = {...block[block.type], type: "file_upload", file_upload: {id}};
				delete fields.external;
				outgoing.push({...block, [block.type]: fields});
			}
			let result: T;
			try {
				result = await send(outgoing);
			} catch (error) {
				if (retried || !Object.keys(cached).length || !rejectsFileUpload(error)) throw error;
				retried = true;
				const message = (error as Error).message;
				const candidates = Object.entries(cached);
				let rejected = candidates.filter(([, id]) => message.includes(id));
				if (rejected.length === 0 && candidates.length === 1) rejected = candidates;
				if (rejected.length === 0) {
					for (const entry of candidates) {
						if (await this.uploader.isUnavailableUpload(entry[1])) rejected.push(entry);
					}
				}
				if (!rejected.length) throw error;
				for (const [key, id] of rejected) {
					if (this.uploaded.get(key) === id) this.uploaded.delete(key);
				}
				await this.plugin.invalidateAttachmentUploads(Object.fromEntries(rejected));
				continue;
			}
			if (Object.keys(used).length && confirmed(result)) {
				await this.plugin.confirmAttachmentUploads(used).catch(error =>
					this.log.warn("attachment.cacheWrite", problem(error)));
			}
			return result;
		}
	}

	private async resolve(source: AttachmentSource): Promise<{key: string; id: string; fromCache: boolean}> {
		const file = this.plugin.app.vault.getAbstractFileByPath(source.filePath);
		if (!(file instanceof TFile)) throw new SyncNoticeError(i18nConfig.SyncAttachment, "Missing attachment: "+source.filePath);
		const bytes = await this.plugin.app.vault.readBinary(file);
		const digest = await attachmentHash(bytes);
		if (source.sha256 && source.sha256 !== digest) throw new SyncNoticeError(i18nConfig.SyncAttachment, "Attachment changed during sync.");
		const key = JSON.stringify([this.database.databaseID.replace(/-/g, "").toLowerCase(), "sha256", file.extension.toLowerCase(),digest]);
		const cached = this.plugin.getAttachmentUploadId(key);
		if (cached) return {key, id: cached, fromCache: true};
		const session = this.uploaded.get(key);
		if (session) return {key, id: session, fromCache: false};
		try {
			const {id} = await this.uploader.uploadFile(file, bytes);
			this.uploaded.set(key, id);
			return {key, id, fromCache: false};
		} catch (error) {
			throw new SyncNoticeError(i18nConfig.SyncAttachment, `${file.path}: ${(error as Error).message}`);
		}
	}
}

function rejectsFileUpload(error: unknown): boolean {
	const {status, data} = error as {status?: number; data?: {code?: string; message?: string}};
	return (status === 400 && data?.code === "validation_error" || status === 404 && data?.code === "object_not_found")
		&& /file[_ /-]*upload/i.test(data?.message ?? "");
}
