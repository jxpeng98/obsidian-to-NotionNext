import {hashContent} from "@jxpeng98/martian";
import {i18nConfig} from "../../lang/I18n";
import {SyncNoticeError} from "../../lang/syncNotice";

export interface PageMetadata {
	properties: Record<string, unknown>;
	icon?: unknown;
	cover?: unknown;
}

type Field = {key: string; name: string; value: any; property: boolean};
function fields(metadata: PageMetadata): Field[] {
	const entries: Field[] = Object.entries(metadata.properties).map(([name, value]) => ({
		key: "property:" + name,
		name,
		value,
		property: true,
	}));
	for (const name of ["icon", "cover"] as const) {
		if (metadata[name] !== undefined) entries.push({key: name, name, value: metadata[name], property: false});
	}
	return entries;
}

// Compare writable values, excluding Notion's assigned IDs, colors and display metadata.
// Preserve styled text, mentions and hosted media as distinct from plain local values.
function digest(field: Field, value: any): string {
	if (value == null) return hashContent(null);
	if (!field.property) {
		if (value.emoji) return hashContent(["emoji", value.emoji]);
		if (value.external) return hashContent(["external", value.external.url]);
		return hashContent(["hosted", value.type]);
	}
	const type = value.type ?? Object.keys(value)[0];
	const raw = value[type];
	let normalized = raw;
	switch (type) {
		case "title":
		case "rich_text":
			if (
				Array.isArray(raw) &&
				raw.every(
					(item) =>
						item.text &&
						!item.text.link &&
						!Object.entries(item.annotations ?? {}).some(([k, v]) =>
							k === "color" ? v !== "default" : !!v,
						),
				)
			) {
				normalized = raw.map((item) => item.text.content).join("");
			}
			break;
		case "select":
		case "status":
			normalized = raw?.name ?? null;
			break;
		case "multi_select":
			normalized = raw?.map((o: any) => o.name).sort();
			break;
		case "date": {
			if (raw) {
				const instant = (date?: string) =>
					date && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(date) && Number.isFinite(Date.parse(date))
						? new Date(date).toISOString()
						: (date ?? null);
				normalized = [instant(raw.start), instant(raw.end), raw.time_zone ?? null];
			}
			break;
		}
		case "files":
			normalized = raw?.map((o: any) => o.external?.url ?? o.type);
			break;
		case "relation":
			normalized = raw?.map((o: any) => o.id);
			break;
	}
	return hashContent([type, normalized]);
}

function read(page: any, field: Field) {
	return field.property ? page.properties?.[field.name] : page[field.name];
}

export function propertyDigests(metadata: PageMetadata): Record<string, string> {
	return Object.fromEntries(fields(metadata).map((field) => [field.key, digest(field, field.value)]));
}

export function matchesMetadata(page: any, expected: PageMetadata): boolean {
	return fields(expected).every((field) => {
		const actual = read(page, field);
		return actual !== undefined && digest(field, actual) === digest(field, field.value);
	});
}

export function planPropertyUpdate(
	page: any,
	target: PageMetadata,
	baseline?: Record<string, string>,
): PageMetadata | undefined {
	const changes: PageMetadata = {properties: {}};
	const properties: [string, unknown][] = [];
	for (const field of fields(target)) {
		const previous = baseline?.[field.key];
		const local = digest(field, field.value);
		if (previous === local) continue;
		const actual = read(page, field);
		if (actual === undefined) {
			// A legacy page may not expose every configured property. Never
			// infer from a missing field that its current value is empty.
			if (previous === undefined) continue;
			throw new SyncNoticeError(i18nConfig.SyncPropertyConflict.replace("{field}", () => field.name));
		}
		const remote = digest(field, actual);
		if (remote === local) continue;
		// Files have already passed the stricter whole-list check in preserveFiles.
		// With legacy state only an empty or already matching field can be adopted.
		if (!field.value?.files && remote !== previous) {
			const empty =
				actual === null ||
				(field.property &&
					Object.keys(field.value).some(
						(key) => actual[key] === null || (Array.isArray(actual[key]) && actual[key].length === 0),
					));
			if (previous !== undefined || !empty) {
				throw new SyncNoticeError(i18nConfig.SyncPropertyConflict.replace("{field}", () => field.name));
			}
		}
		if (field.property) properties.push([field.name, field.value]);
		else if (field.name === "cover") changes.cover = field.value;
		else changes.icon = field.value;
	}
	changes.properties = Object.fromEntries(properties);
	return properties.length || changes.cover !== undefined || changes.icon !== undefined ? changes : undefined;
}
