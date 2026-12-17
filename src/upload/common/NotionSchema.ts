import type {DatabaseDetails} from "../../ui/settingTabs";
import {propertyTypes} from "../../ui/databaseForm";
import {notionRequest} from "./NotionQueue";
import {NOTION_API_VERSION} from "./notionApi";
import {notionIdsEqual} from "./notionPage";
import {i18nConfig as t} from "../../lang/I18n";
import {SyncNoticeError} from "../../lang/syncNotice";
import {NotionRequestError} from "../sync/NotionBlockClient";

type Source = {id: string; name: string};
export type SchemaField = {
	name: string;
	id: string;
	type: string;
	options: string[];
	relation?: string;
	readOnly: boolean;
	supported: boolean;
};
type Binding = NonNullable<DatabaseDetails["schema"]>["fields"][number];
const fail = (): never => {
	throw new SyncNoticeError(t.SchemaChanged);
};

async function retrieve(owner: object, db: DatabaseDetails, resource: string, id: string, background = false) {
	if (!db.notionAPI.trim() || !/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(id)) return fail();
	const result = await notionRequest(
		owner,
		{
			url: "https://api.notion.com/v1/" + resource + "/" + id,
			method: "GET",
			headers: {"Notion-Version": NOTION_API_VERSION, Authorization: "Bearer " + db.notionAPI.trim()},
		},
		background,
	);
	if (result.status !== 200)
		throw new NotionRequestError(result.status, result.json, result.headers, "Reading schema");
	if (!notionIdsEqual(result.json.id, id)) return fail();
	return result.json;
}

export async function listSources(owner: object, db: DatabaseDetails): Promise<Source[]> {
	const database = await retrieve(owner, db, "databases", db.databaseID.trim());
	if (!database.data_sources?.length) throw new SyncNoticeError(t.SyncSourceMissing);
	return database.data_sources.map(({id, name}: Source) => ({id, name: name || id}));
}

export async function readSchema(owner: object, db: DatabaseDetails, background = false): Promise<SchemaField[]> {
	const source = await retrieve(owner, db, "data_sources", db.dataSourceID?.trim() ?? "", background);
	if (!notionIdsEqual(source.parent?.database_id, db.databaseID)) return fail();
	const fields = Object.entries(source.properties ?? {}).map(([name, p]: [string, any]) => {
		const type: string = p.type;
		if (typeof p.id !== "string" || !p.id || !name || name === "__proto__") return fail();
		return {
			name,
			id: p.id as string,
			type,
			readOnly: [
				"formula",
				"rollup",
				"created_time",
				"created_by",
				"last_edited_time",
				"last_edited_by",
				"unique_id",
				"verification",
				"button",
			].includes(type),
			supported: type === "title" || Object.prototype.hasOwnProperty.call(propertyTypes(), type),
			options: (p[type]?.options ?? []).map((option: {name: string}) => option.name),
			relation: p.relation?.data_source_id ?? p.relation?.database_id,
		};
	});
	if (fields.filter((field) => field.type === "title").length !== 1) return fail();
	return fields.sort((a, b) => Number(b.type === "title") - Number(a.type === "title"));
}

export function bindSchema(db: DatabaseDetails, fields: SchemaField[]) {
	const old = db.schema;
	const same =
		old &&
		old.format === db.format &&
		notionIdsEqual(old.databaseID, db.databaseID) &&
		notionIdsEqual(old.sourceID, db.dataSourceID);
	const bindings: Binding[] = [];
	function bind(local: string, type?: string) {
		if (!local || local === "__proto__") return fail();
		const id = same && old.fields.find((b) => b.local === local)?.id;
		const field = fields.find((f) => (id ? f.id === id : type === "title" ? f.type === "title" : f.name === local));
		if (!field?.supported || (type && field.type !== type) || bindings.some((b) => b.id === field.id))
			return fail();
		bindings.push({local, id: field.id, name: field.name, type: field.type});
	}
	if (db.format === "custom") {
		const rows = db.customProperties.filter((row) => row.customName.trim());
		if (rows.length) {
			for (const row of rows) bind(row.customName.trim(), row.customType);
		} else {
			for (const field of fields.filter((f) => f.supported)) bind(field.name, field.type);
		}
		db.customProperties = bindings.map((b, index) => ({customName: b.local, customType: b.type, index}));
	} else {
		bind(db.format === "general" && db.customTitleButton ? db.customTitleName : "title", "title");
		if (db.format === "general" && db.tagButton) bind("tags", "multi_select");
		if (db.format === "next") {
			for (const name of ["type", "status", "category", "date", "tags", "password", "icon", "slug", "summary"]) {
				if (fields.some((f) => f.name === name) || (same && old.fields.some((b) => b.local === name)))
					bind(name);
			}
		}
	}
	db.schema = {
		databaseID: db.databaseID.trim(),
		sourceID: db.dataSourceID!.trim(),
		format: db.format,
		fields: bindings,
	};
}

// Keep the frontmatter keys and local field baselines stable after a remote rename.
export class SchemaMapping {
	private fields: Binding[] = [];
	constructor(db: DatabaseDetails, current: SchemaField[]) {
		const schema = db.schema!;
		if (
			!notionIdsEqual(schema.databaseID, db.databaseID) ||
			!notionIdsEqual(schema.sourceID, db.dataSourceID) ||
			schema.format !== db.format
		)
			return fail();
		this.fields = schema.fields
			.filter((b) => db.format !== "custom" || db.customProperties.some((p) => p.customName === b.local))
			.map((binding) => {
				const field = current.find((f) => f.id === binding.id);
				if (!field?.supported || field.type !== binding.type) return fail();
				return {...binding, name: field.name};
			});
		if (
			db.format === "custom" &&
			db.customProperties.some(
				(row) => !this.fields.some((f) => f.local === row.customName && f.type === row.customType),
			)
		)
			fail();
	}
	outgoing(props: Record<string, any>) {
		return Object.fromEntries(
			Object.entries(props).map(([name, value]) => {
				const field = this.fields.find((f) => f.local === name);
				if (!field) return fail();
				if (!Object.prototype.hasOwnProperty.call(value, field.type)) return fail();
				return [field.name, value];
			}),
		);
	}
	incoming(props: Record<string, any>) {
		return Object.fromEntries(
			this.fields.map((f) => {
				const value = props?.[f.name];
				if (!value || value.id !== f.id || value.type !== f.type) return fail();
				return [f.local, value];
			}),
		);
	}
}
