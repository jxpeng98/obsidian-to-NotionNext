import {parse} from "yaml";

export const DEFAULT_AUTO_SYNC_DATABASE_KEY = "autosync-database";

export function markdownBody(content: string): string {
	const frontmatter = matchFrontmatter(content);
	return frontmatter ? content.slice(frontmatter[0].length) : content;
}

export function markdownFrontmatter(content: string): Record<string, any> {
	const frontmatter = matchFrontmatter(content);
	if (!frontmatter) {
		return {};
	}
	try {
		const value = parse(frontmatter[1]);
		return value && typeof value === "object" && !Array.isArray(value) ? value : {};
	} catch {
		return {};
	}
}

export function onlyGeneratedNotionFieldsChanged(
	before: Record<string, any>,
	after: Record<string, any>,
	databaseAbNames: string[],
): boolean {
	const generatedLinks = new Set(databaseAbNames.map((name) => `link-${name}`));
	const relevant = (value: Record<string, any>) => Object.fromEntries(
		Object.entries(value ?? {}).filter(([key]) => (
			key !== "position"
			&& key !== "NotionID"
			&& !key.startsWith("NotionID-")
			&& !generatedLinks.has(key)
		)),
	);
	return JSON.stringify(relevant(before)) === JSON.stringify(relevant(after));
}

function matchFrontmatter(content: string): RegExpMatchArray | null {
	return content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
}

export function resolveAutoSyncKey(rawKey: unknown): string {
    if (typeof rawKey === "string") {
        const trimmed = rawKey.trim();
        if (trimmed.length > 0) {
            return trimmed;
        }
    }

    return DEFAULT_AUTO_SYNC_DATABASE_KEY;
}

function toCandidateList(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.map(item => String(item ?? "").trim());
    }

    if (typeof value === "string") {
        if (value.includes(",")) {
            return value.split(",").map(item => item.trim());
        }
        return [value.trim()];
    }

    return [];
}

export function parseAutoSyncDatabaseList(value: unknown): string[] {
    const candidates = toCandidateList(value)
        .map(name => name.replace(/^\[|\]$/g, "").trim()) // strip stray brackets
        .filter(Boolean);

    const seen = new Map<string, string>();
    for (const name of candidates) {
        const key = name.toLowerCase();
        if (!seen.has(key)) {
            seen.set(key, name);
        }
    }

    return Array.from(seen.values());
}

export function ensureAutoSyncDatabaseEntry(value: unknown, abName: string): string[] {
    const current = parseAutoSyncDatabaseList(value);
    const lower = abName.toLowerCase();

    let contains = false;
    const updated = current.map(name => {
        if (name.toLowerCase() === lower) {
            contains = true;
            return abName;
        }
        return name;
    });

    if (!contains) {
        updated.push(abName);
    }

    return updated;
}
