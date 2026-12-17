import {i18nConfig as t} from "../lang/I18n";
import {notionIdsEqual} from "../upload/common/notionPage";
import type {DatabaseDetails} from "./settingTabs";

export function databaseFormats(): Record<string, string> {
	return {general: t.databaseGeneral, next: t.databaseNext, custom: t.databaseCustom};
}

export function propertyTypes(): Record<string, string> {
	return {
		rich_text: t.TypeText, number: t.TypeNumber, select: t.TypeSelect, status: "Status", multi_select: t.TypeMulti,
		date: t.TypeDate, files: t.TypeFile, checkbox: t.TypeCheck, url: "URL", email: t.TypeEmail, phone_number: t.TypePhone,
	};
}

export function databaseDraft(original?: DatabaseDetails): DatabaseDetails {
	return {
		format: "general", fullName: "", abName: "", notionAPI: "", databaseID: "", dataSourceID: "",
		tagButton: false, customTitleButton: false, customTitleName: "", ...original, saved: false,
		customProperties: original?.customProperties?.map(row => ({...row})) ?? [],
	};
}

const notionId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i;

export function validateDatabase(draft: DatabaseDetails, existing: Record<string, DatabaseDetails>, previous?: string):
	{error: string} | {database: DatabaseDetails} {
	const db = databaseDraft(draft);
	const required = (field: string) => ({error: t.SetupRequired.replace("{field}", field)});
	db.fullName = db.fullName.trim();
	db.abName = db.abName.trim();
	db.notionAPI = db.notionAPI.trim();
	db.databaseID = db.databaseID.trim();
	db.dataSourceID = db.dataSourceID?.trim() ?? "";
	if (!db.fullName) return required(t.databaseFullName);
	if (!db.abName) return required(t.databaseAbbreviateName);
	if (/[,\[\]\r\n]/.test(db.abName) || db.abName in Object.prototype ||
		Object.keys(existing).some(key => key !== previous && key.toLowerCase() === db.abName.toLowerCase())) {
		return {error: t.SetupAlias};
	}
	if (!db.notionAPI) return required(t.NotionAPI);
	if (!db.databaseID) return required(t.DatabaseID);
	if (!notionId.test(db.databaseID)) return {error: t.SetupId.replace("{field}", t.DatabaseID)};
	if (db.dataSourceID && !notionId.test(db.dataSourceID)) return {error: t.SetupId.replace("{field}", t.DataSourceID)};
	if (db.format === "general" && db.customTitleButton) {
		db.customTitleName = db.customTitleName?.trim();
		if (!db.customTitleName) return required(t.NotionCustomTitleName);
		if (db.tagButton && db.customTitleName === "tags") return {error: t.SetupProperties};
	}
	if (db.format === "custom") {
		const names = new Set<string>();
		if (!db.customProperties.length) return {error: t.SetupProperties};
		for (const [index, row] of db.customProperties.entries()) {
			row.index = index;
			row.customName = row.customName.trim();
			if (!index) row.customType = "title";
			if (!row.customName || row.customName === "__proto__" || names.has(row.customName) ||
				(index && !Object.prototype.hasOwnProperty.call(propertyTypes(), row.customType))) return {error: t.SetupProperties};
			names.add(row.customName);
		}
	}
	if (db.schema) {
		const schema=db.schema;
		if (!notionIdsEqual(schema.databaseID,db.databaseID) || !notionIdsEqual(schema.sourceID,db.dataSourceID)
			|| schema.format!==db.format) return {error:t.SchemaChanged};
		const expected=db.format==="custom" ? db.customProperties : [
			{customName:db.format==="general"&&db.customTitleButton?db.customTitleName:"title",customType:"title"},
			...(db.format==="general"&&db.tagButton?[{customName:"tags",customType:"multi_select"}]:[])
		];
		if (expected.some(row=>!schema.fields.some(f=>f.local===row.customName && f.type===row.customType)))return {error:t.SchemaChanged};
		if(db.format!=="next") db.schema={...schema,fields:schema.fields.filter(f=>expected.some(row=>row.customName===f.local))};
	}
	db.saved = true;
	return {database: db};
}
