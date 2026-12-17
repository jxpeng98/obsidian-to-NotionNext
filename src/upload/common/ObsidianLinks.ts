import {markdownLiteralRanges} from "@jxpeng98/martian";
import {App, TFile} from "obsidian";

export function rewriteObsidianNoteLinks(
	markdown: string,
	sourceFile: TFile,
	app: App,
	databaseAbName: string,
	ranges = markdownLiteralRanges,
): string {
	const rewrite = (text: string): string => text
		.replace(/(?<!!)\[([^\]]+)\]\(([^)]+)\)/g, (original, label, destination) => {
			const url = resolveNotionUrl(parseMarkdownDestination(destination), sourceFile, app, databaseAbName);
			return url ? `[${label}](${url})` : original;
		})
		.replace(/(?<!!)\[\[([^\]]+)\]\]/g, (original, inner) => {
			const [targetPart, alias] = String(inner).split("|", 2);
			const linkpath = targetPart.split("#", 1)[0].trim();
			const target = resolveTarget(linkpath, sourceFile, app);
			const url = target ? notionUrlFromTarget(target, app, databaseAbName) : undefined;
			return url ? `[${alias?.trim() || target?.basename || linkpath}](${url})` : original;
		});

	if (!markdown.includes("[")) return markdown;
	let result = "";
	let offset = 0;
	for (const [start, end] of ranges(markdown)) {
		result += rewrite(markdown.slice(offset, start)) + markdown.slice(start, end);
		offset = end;
	}
	return result + rewrite(markdown.slice(offset));
}

function resolveNotionUrl(
	linkpath: string,
	sourceFile: TFile,
	app: App,
	databaseAbName: string,
): string | undefined {
	const target = resolveTarget(linkpath, sourceFile, app);
	return target ? notionUrlFromTarget(target, app, databaseAbName) : undefined;
}

function resolveTarget(linkpath: string, sourceFile: TFile, app: App): TFile | undefined {
	if (!linkpath || /^(?:https?|obsidian|app):\/\//i.test(linkpath)) {
		return undefined;
	}
	const target = app.metadataCache.getFirstLinkpathDest(linkpath, sourceFile.path);
	return target instanceof TFile && target.extension.toLowerCase() === "md" ? target : undefined;
}

function notionUrlFromTarget(target: TFile, app: App, databaseAbName: string): string | undefined {
	const frontmatter = app.metadataCache.getFileCache(target)?.frontmatter;
	const configuredUrl = frontmatter?.[`link-${databaseAbName}`];
	if (typeof configuredUrl === "string" && /^https:\/\//i.test(configuredUrl.trim())) {
		return configuredUrl.trim();
	}

	const rawId = frontmatter?.[`NotionID-${databaseAbName}`];
	const id = typeof rawId === "string" ? rawId.replace(/-/g, "") : "";
	return /^[0-9a-f]{32}$/i.test(id) ? `https://www.notion.so/${id}` : undefined;
}

function parseMarkdownDestination(destination: string): string {
	const trimmed = destination.trim();
	const raw = trimmed.startsWith("<")
		? trimmed.slice(1, trimmed.indexOf(">") > 0 ? trimmed.indexOf(">") : undefined)
		: trimmed.match(/^\S+/)?.[0] ?? trimmed;
	const withoutAnchor = raw.split(/[?#]/, 1)[0];
	try {
		return decodeURIComponent(withoutAnchor);
	} catch {
		return withoutAnchor;
	}
}
