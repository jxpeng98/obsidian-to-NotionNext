import {markdownLiteralRanges} from "@jxpeng98/martian";
import {TFile, normalizePath} from "obsidian";
import type MyPlugin from "src/main";
import type {AttachmentSource} from "../sync/types";

export interface AttachmentPrepareResult {
	content: string;
	assetSources: Record<string, AttachmentSource>;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "tif", "tiff", "bmp"]);
const FILE_PLACEHOLDER = "__NOTION_FILE_UPLOAD__:";
const ATTACHMENT_URL = "https://notion-file-upload.local/";

export class AttachmentProcessor {
	constructor(private readonly plugin: MyPlugin) {}

	prepareContent(content: string, sourceFile: TFile, ranges = markdownLiteralRanges): AttachmentPrepareResult {
		const assetSources: Record<string, AttachmentSource> = {};
		if (!content.includes("[")) return {content, assetSources};
		const literals = ranges(content);
		let range = 0;
		const references = /(!?)\[\[([^\]]+)\]\]|(!?)\[([^\]]*)\]\(([^)]+)\)/g;
		const rewritten = content.replace(references, (
			match: string,
			wikiEmbed: string | undefined, wiki: string | undefined,
			linkEmbed: string | undefined, title: string | undefined, destination: string | undefined,
			offset: number,
		) => {
			while (range < literals.length && literals[range][1] <= offset) range++;
			if (range < literals.length && literals[range][0] < offset + match.length) return match;
			const link = wiki ? wiki.split("|", 1)[0] : parseDestination(destination ?? "");
			const path = decodePath(link.trim());
			if (!path || /^(?:https?|obsidian|app):\/\//i.test(path)) return match;
			const file = this.resolveFile(path, sourceFile);
			const extension = file?.extension.toLowerCase() ?? "";
			if (!file || (!IMAGE_EXTENSIONS.has(extension) && extension !== "pdf")) return match;
			const encodedPath = encodeURIComponent(file.path);
			const embed = wikiEmbed || linkEmbed;
			if (embed && IMAGE_EXTENSIONS.has(extension)) {
				const url = ATTACHMENT_URL + encodedPath;
				assetSources[url] = fingerprintAttachment(file);
				const image = `![${title ?? ""}](${url})`;
				const lineStart = content.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
				const lineEnd = content.indexOf("\n", offset + match.length);
				const standalone = !content.slice(lineStart, offset).trim()
					&& !content.slice(offset + match.length, lineEnd < 0 ? content.length : lineEnd).trim();
				return standalone ? `\n\n${image}\n\n` : image;
			}
			const token = FILE_PLACEHOLDER + encodedPath;
			assetSources[token] = fingerprintAttachment(file);
			return `\n\n\`${token}\`\n\n`;
		});
		return {content: rewritten, assetSources};
	}

	private resolveFile(path: string, sourceFile: TFile): TFile | undefined {
		const {vault, metadataCache} = this.plugin.app;
		const directory = sourceFile.path.includes("/") ? sourceFile.path.slice(0, sourceFile.path.lastIndexOf("/")) : "";
		const linked = metadataCache.getFirstLinkpathDest(path, sourceFile.path);
		if (linked instanceof TFile) return linked;
		const absolute = vault.getAbstractFileByPath(normalizePath(path));
		if (absolute instanceof TFile) return absolute;
		const relative = vault.getAbstractFileByPath(normalizePath(directory ? `${directory}/${path}` : path));
		return relative instanceof TFile ? relative : undefined;
	}
}

export async function attachmentHash(bytes:ArrayBuffer):Promise<string>{
	const digest=await crypto.subtle.digest("SHA-256",bytes);
	return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
}

export function fingerprintAttachment(file: TFile): AttachmentSource {
	return {filePath: file.path, size: file.stat.size, mtime: file.stat.mtime ?? 0};
}

function parseDestination(destination: string): string {
	const trimmed = destination.trim();
	if (trimmed.startsWith("<") && trimmed.includes(">")) return trimmed.slice(1, trimmed.indexOf(">"));
	return trimmed.match(/^\S+/)?.[0] ?? trimmed;
}

function decodePath(path: string): string {
	const stripped = path.split(/[?#]/, 1)[0];
	try { return decodeURIComponent(stripped); } catch { return stripped; }
}

// A rendered link token needs a stable file block type before indexing and diffing.
export function prepareAttachmentBlocks(blocks: any[], sources: AttachmentPrepareResult["assetSources"]): void {
	blocks.forEach((block, index) => {
		const data = block[block.type];
		if (block.type === "paragraph") {
			const token = (data.rich_text ?? []).map((text: any) => text.plain_text ?? text.text?.content ?? "").join("").trim();
			if (token.startsWith(FILE_PLACEHOLDER) && sources[token]) {
				blocks[index] = {
					object: "block", type: "file",
					file: {type: "external", external: {url: ATTACHMENT_URL + token.slice(FILE_PLACEHOLDER.length)}},
				};
				return;
			}
		}
		if (Array.isArray(data?.children)) prepareAttachmentBlocks(data.children, sources);
	});
}

export function attachmentSourceForBlock(block: any, sources: AttachmentPrepareResult["assetSources"]): AttachmentSource | undefined {
	if (block.type !== "image" && block.type !== "file") return undefined;
	const url = block[block.type]?.external?.url;
	if (typeof url !== "string" || !url.startsWith(ATTACHMENT_URL)) return undefined;
	const key = block.type === "image" ? url : FILE_PLACEHOLDER + url.slice(ATTACHMENT_URL.length);
	return sources[key];
}
