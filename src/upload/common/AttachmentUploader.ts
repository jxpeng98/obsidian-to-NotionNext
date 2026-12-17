import {problem, systemLog} from "../../utils/diagnostics";
import {notionRequest} from "./NotionQueue";
import { TFile } from "obsidian";
import type MyPlugin from "src/main";
import type { DatabaseDetails } from "../../ui/settingTabs";
import { NOTION_API_VERSION } from "./notionApi";

const DEFAULT_WORKSPACE_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const SINGLE_PART_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MULTIPART_PART_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_COUNT = 1000;
const MAX_UPLOAD_READY_POLLS = 20;
const UPLOAD_READY_POLL_MS = 500;
const MAX_FILENAME_BYTES = 900;

interface FileUploadSession {
	id: string;
	status: string;
	upload_url?: string;
	complete_url?: string;
	filename?: string;
}

interface UploadResult {
	id: string;
	filename: string;
}

export class AttachmentUploader {
	private plugin: MyPlugin;
	private dbDetails: DatabaseDetails;
	private textEncoder = new TextEncoder();
	private cachedWorkspaceMaxUploadBytes?: number;

	constructor(plugin: MyPlugin, dbDetails: DatabaseDetails, private background = false, private readonly log = plugin.diagnostics ?? systemLog) {
		this.plugin = plugin;
		this.dbDetails = dbDetails;
	}

	async uploadFile(file: TFile, verifiedBytes?: ArrayBuffer): Promise<UploadResult> {
		const { notionAPI } = this.dbDetails;
		const fileSizeBytes = verifiedBytes?.byteLength ?? file.stat?.size ?? 0;
		const contentType = this.getContentType(file.extension);
		const safeFilename = this.trimFilenameToByteLimit(file.name);
		const workspaceLimitBytes = await this.getWorkspaceMaxUploadBytes(notionAPI);

		if (fileSizeBytes > workspaceLimitBytes) {
			throw new Error(
				`File exceeds workspace upload limit (${(workspaceLimitBytes / 1024 / 1024).toFixed(2)} MB): ${file.path} (${(fileSizeBytes / 1024 / 1024).toFixed(2)} MB)`,
			);
		}

		const binary = verifiedBytes ?? await this.plugin.app.vault.readBinary(file);
		const mode = binary.byteLength > SINGLE_PART_MAX_UPLOAD_BYTES ? "multi_part" : "single_part";
		const partCount = mode==="multi_part" ? Math.ceil(binary.byteLength/MULTIPART_PART_SIZE_BYTES) : 0;
		if(partCount>MAX_MULTIPART_COUNT) throw new Error("Multipart upload exceeds Notion part limit");

		const session = await this.createUploadSession({
			mode,
			notionAPI,
			filename: safeFilename,
			contentType,
			numberOfParts: partCount || undefined,
		});

		if (mode === "single_part") {
			await this.sendFileData({
				fileUploadId: session.id,
				uploadUrl: session.upload_url ?? `https://api.notion.com/v1/file_uploads/${encodeURIComponent(session.id)}/send`,
				binary,
				notionAPI,
				filename: safeFilename,
				contentType,
			});
		} else {
			await this.sendMultipartFileData({
				fileUploadId: session.id,
				uploadUrl: session.upload_url ?? `https://api.notion.com/v1/file_uploads/${encodeURIComponent(session.id)}/send`,
				binary, partCount,
				notionAPI,
				filename: safeFilename,
				contentType,
			});
			await this.completeUpload(session.id, notionAPI, session.complete_url);
		}

		const uploadedSession = await this.waitForUploadReady(session.id, notionAPI);
		this.log.debug("attachment.uploaded", {bytes: binary.byteLength, parts: partCount || 1});

		return {
			id: uploadedSession.id,
			filename: uploadedSession.filename || safeFilename,
		};
	}

	private async createUploadSession(params: {
		mode: string;
		notionAPI: string;
		filename: string;
		contentType: string;
		numberOfParts?: number;
	}): Promise<FileUploadSession> {

		const response = await this.requestWithRetry({
			url: "https://api.notion.com/v1/file_uploads",
			method: "POST",
			headers: {
				accept: "application/json",
				"Content-Type": "application/json",
				Authorization: `Bearer ${params.notionAPI}`,
				"Notion-Version": NOTION_API_VERSION,
			},
			body: JSON.stringify({
				mode: params.mode,
				filename: params.filename,
				content_type: params.contentType,
				...(params.numberOfParts ? { number_of_parts: params.numberOfParts } : {}),
			}),
			throw: false,
		});

		const data = response.json;
		if (response.status < 200 || response.status >= 300) {
			throw new Error(`Failed to create upload session: ${data?.message ?? response.status}`);
		}

		const id = data?.id ?? data?.file_upload?.id;
		if (!id) {
			throw new Error("Upload session response missing id");
		}

		return {
			id,
			status: data.status,
			upload_url: data.upload_url,
			complete_url: data.complete_url,
			filename: data.filename,
		};
	}

	private async sendFileData(params: {
		fileUploadId: string;
		uploadUrl: string;
		binary: ArrayBuffer;
		notionAPI: string;
		filename: string;
		contentType: string;
		partNumber?: number;
	}): Promise<void> {

		const { body, boundary } = this.buildMultipartBody({
			fieldName: "file",
			filename: params.filename,
			contentType: params.contentType || "application/octet-stream",
			binary: params.binary,
			extraFields: params.partNumber ? { part_number: String(params.partNumber) } : undefined,
		});

		const response = await this.requestWithRetry({
			url: params.uploadUrl,
			method: "POST",
			headers: {
				accept: "application/json",
				"Content-Type": `multipart/form-data; boundary=${boundary}`,
				Authorization: `Bearer ${params.notionAPI}`,
				"Notion-Version": NOTION_API_VERSION,
			},
			body,
			throw: false,
		});

		const data = response.json;
		if (response.status === 503 && !params.partNumber) {
			const saved = await this.retrieveUpload(params.fileUploadId, params.notionAPI);
			if (saved.id === params.fileUploadId && saved.status === "uploaded") return;
		}
		if (response.status < 200 || response.status >= 300) {
			throw new Error(`Failed to send file data: ${data?.message ?? response.status}`);
		}

	}

	private async sendMultipartFileData(params: {
		fileUploadId: string;
		uploadUrl: string;
		binary: ArrayBuffer;
		partCount: number;
		notionAPI: string;
		filename: string;
		contentType: string;
	}): Promise<void> {
		for (let index = 0; index < params.partCount; index++) {
			await this.sendFileData({
				fileUploadId: params.fileUploadId,
				uploadUrl: params.uploadUrl,
				binary: params.binary.slice(index * MULTIPART_PART_SIZE_BYTES, (index+1) * MULTIPART_PART_SIZE_BYTES),
				notionAPI: params.notionAPI,
				filename: params.filename,
				contentType: params.contentType,
				partNumber: index + 1,
			});
		}
	}

	private async completeUpload(fileUploadId: string, notionAPI: string, completeUrl?: string): Promise<void> {
		const response = await this.requestWithRetry({
			url: completeUrl ?? `https://api.notion.com/v1/file_uploads/${encodeURIComponent(fileUploadId)}/complete`,
			method: "POST",
			headers: {
				accept: "application/json",
				Authorization: `Bearer ${notionAPI}`,
				"Notion-Version": NOTION_API_VERSION,
			},
			throw: false,
		});

		const data = response.json;
		if (response.status === 503) {
			const saved = await this.retrieveUpload(fileUploadId, notionAPI);
			if (saved.id === fileUploadId && saved.status === "uploaded") return;
		}
		if (response.status < 200 || response.status >= 300) {
			throw new Error(`Failed to complete upload: ${data?.message ?? response.status}`);
		}
	}

	private async waitForUploadReady(fileUploadId: string, notionAPI: string): Promise<FileUploadSession> {
		for (let attempt = 1; attempt <= MAX_UPLOAD_READY_POLLS; attempt++) {
			const upload = await this.retrieveUpload(fileUploadId, notionAPI);
			if (upload.status === "uploaded") {
				return upload;
			}
			if (upload.status === "expired" || upload.status === "failed") {
				throw new Error(`File upload ${fileUploadId} ended with status: ${upload.status}`);
			}

			await this.sleep(UPLOAD_READY_POLL_MS * attempt);
		}

		throw new Error(`Timed out waiting for file upload ${fileUploadId} to become ready`);
	}

	async isUnavailableUpload(fileUploadId: string): Promise<boolean> {
		const result = await this.requestUpload(fileUploadId, this.dbDetails.notionAPI);
		return result.status === 403 || result.status === 404
			|| (result.status === 200 && ["expired", "failed"].includes(result.json?.status));
	}

	private requestUpload(fileUploadId: string, notionAPI: string) {
		return this.requestWithRetry({
			url: `https://api.notion.com/v1/file_uploads/${encodeURIComponent(fileUploadId)}`,
			method: "GET",
			headers: {
				accept: "application/json",
				Authorization: `Bearer ${notionAPI}`,
				"Notion-Version": NOTION_API_VERSION,
			},
			throw: false,
		});
	}

	private async retrieveUpload(fileUploadId: string, notionAPI: string): Promise<FileUploadSession> {
		const response = await this.requestUpload(fileUploadId, notionAPI);
		const data = response.json;
		if (response.status < 200 || response.status >= 300) {
			throw new Error(`Failed to retrieve upload status: ${data?.message ?? response.status}`);
		}

		return {
			id: data?.id ?? fileUploadId,
			status: data?.status ?? "unknown",
			upload_url: data?.upload_url,
			complete_url: data?.complete_url,
			filename: data?.filename,
		};
	}

	private buildMultipartBody(params: {
		fieldName: string;
		filename: string;
		contentType: string;
		binary: ArrayBuffer;
		extraFields?: Record<string, string>;
	}): { body: ArrayBuffer; boundary: string } {
		const boundary = `----NotionFormBoundary${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
		const safeFilename = params.filename.replace(/"/g, '\\"');
		const extraFields = Object.entries(params.extraFields ?? {})
			.map(([key, value]) => [
				`--${boundary}\r\n`,
				`Content-Disposition: form-data; name="${key}"\r\n`,
				`\r\n`,
				`${value}\r\n`,
			].join(""))
			.join("");
		const prefix = [
			extraFields,
			`--${boundary}\r\n`,
			`Content-Disposition: form-data; name="${params.fieldName}"; filename="${safeFilename}"\r\n`,
			`Content-Type: ${params.contentType}\r\n`,
			`\r\n`,
		].join("");
		const suffix = `\r\n--${boundary}--\r\n`;

		const prefixBytes = this.textEncoder.encode(prefix);
		const fileBytes = new Uint8Array(params.binary);
		const suffixBytes = this.textEncoder.encode(suffix);

		const out = new Uint8Array(prefixBytes.length + fileBytes.length + suffixBytes.length);
		out.set(prefixBytes, 0);
		out.set(fileBytes, prefixBytes.length);
		out.set(suffixBytes, prefixBytes.length + fileBytes.length);
		return { body: out.buffer, boundary };
	}

	private async getWorkspaceMaxUploadBytes(notionAPI: string): Promise<number> {
		if (this.cachedWorkspaceMaxUploadBytes) {
			return this.cachedWorkspaceMaxUploadBytes;
		}

		try {
			const response = await this.requestWithRetry({
				url: "https://api.notion.com/v1/users/me",
				method: "GET",
				headers: {
					accept: "application/json",
					Authorization: `Bearer ${notionAPI}`,
					"Notion-Version": NOTION_API_VERSION,
				},
				throw: false,
			});

			const limit = response.json?.bot?.workspace_limits?.max_file_upload_size_in_bytes;
			if (Number.isFinite(limit) && limit > 0) {
				this.cachedWorkspaceMaxUploadBytes = Number(limit);
				return this.cachedWorkspaceMaxUploadBytes;
			}
		} catch (error) {
			this.log.debug("attachment.limitFallback", problem(error));
		}

		this.cachedWorkspaceMaxUploadBytes = DEFAULT_WORKSPACE_MAX_UPLOAD_BYTES;
		return this.cachedWorkspaceMaxUploadBytes;
	}

	private trimFilenameToByteLimit(filename: string): string {
		if (this.textEncoder.encode(filename).length <= MAX_FILENAME_BYTES) {
			return filename;
		}

		const dotIndex = filename.lastIndexOf(".");
		const extension = dotIndex > 0 ? filename.slice(dotIndex) : "";
		const basename = dotIndex > 0 ? filename.slice(0, dotIndex) : filename;
		let trimmed = basename;

		while (trimmed.length > 0 && this.textEncoder.encode(trimmed + extension).length > MAX_FILENAME_BYTES) {
			trimmed = trimmed.slice(0, -1);
		}

		return `${trimmed || "file"}${extension}`;
	}

	private requestWithRetry(params: any, maxAttempts = 4): Promise<any> {
		return notionRequest(this.plugin, params, this.background, maxAttempts - 1, true).then(response => {
			if (response.status >= 400) this.log.debug("attachment.request", {method: params.method, status: response.status});
			return response;
		});
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => setTimeout(resolve, ms));
	}

	private getContentType(extension: string): string {
		const ext = extension.toLowerCase();
		const mimeTypes: Record<string, string> = {
			png: "image/png",
			jpg: "image/jpeg",
			jpeg: "image/jpeg",
			gif: "image/gif",
			webp: "image/webp",
			svg: "image/svg+xml",
			heic: "image/heic",
			tif: "image/tiff",
			tiff: "image/tiff",
			bmp: "image/bmp",
			pdf: "application/pdf",
		};
		return mimeTypes[ext] ?? "application/octet-stream";
	}
}
