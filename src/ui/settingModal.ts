import {bindSchema, listSources, readSchema} from "../upload/common/NotionSchema";
import {syncNoticeText} from "../lang/syncNotice";
import {notionIdsEqual} from "../upload/common/notionPage";
import {App, Modal, Notice, Setting} from "obsidian";
import {i18nConfig as t, shareCommandName} from "../lang/I18n";
import type Plugin from "../main";
import type {DatabaseDetails, ObsidianSettingTab} from "./settingTabs";
import {databaseDraft, databaseFormats, propertyTypes, validateDatabase} from "./databaseForm";

export class SettingModal extends Modal {
	private readonly draft: DatabaseDetails;
	private saving = false;
	private loading = false;
	private revision = 0;

	constructor(
		app: App,
		private plugin: Plugin,
		private tab: ObsidianSettingTab,
		private original?: DatabaseDetails,
	) {
		super(app);
		this.draft = databaseDraft(original);
	}

	onOpen() {
		const el = this.contentEl;
		const db = this.draft;
		this.titleEl.setText(this.original ? t.EditDatabase : t.AddNewDatabaseModal);
		new Setting(el)
			.setName(t.databaseFormat)
			.setDesc(t.databaseFormatDesc)
			.addDropdown((list) =>
				list
					.addOptions(databaseFormats())
					.setValue(db.format)
					.onChange((value) => {
						db.format = value;
						delete db.schema;
						this.revision++;
						preview.empty();
						this.renderOptions(options);
					}),
			);
		this.field(el, "fullName", t.databaseFullName, t.databaseFullNameDesc, t.databaseFullNameText);
		this.field(el, "abName", t.databaseAbbreviateName, t.databaseAbbreviateNameDesc, t.databaseAbbreviateNameText);
		this.field(el, "notionAPI", t.NotionAPI, t.NotionAPIDesc, t.NotionAPIText);
		this.field(el, "databaseID", t.DatabaseID, t.DatabaseIDDesc, t.DatabaseIDText);
		const sourceInput = this.field(el, "dataSourceID", t.DataSourceID, t.DataSourceIDDesc, t.DataSourceIDText);
		const loader = new Setting(el).setDesc(t.SchemaDesc);
		const preview = el.createDiv();
		const options = el.createDiv();
		loader.addButton((button) =>
			button.setButtonText(t.SchemaRead).onClick(async () => {
				if (this.loading || this.saving) return;
				this.loading = true;
				const revision = ++this.revision;
				button.setDisabled(true);
				preview.empty();
				try {
					const sources = await listSources(this.plugin, db);
					if (revision !== this.revision) return;
					const source =
						sources.find((s) => notionIdsEqual(s.id, db.dataSourceID?.trim())) ??
						(!db.dataSourceID?.trim() && sources.length === 1 ? sources[0] : undefined);
					if (!source) {
						new Setting(preview).setName(t.SchemaSource).addDropdown((drop) => {
							drop.addOption("", t.SchemaSource);
							for (const choice of sources) drop.addOption(choice.id, choice.name);
							drop.onChange((id) => {
								db.dataSourceID = id;
								sourceInput.inputEl.value = id;
								delete db.schema;
							});
						});
						return;
					}
					db.dataSourceID = source.id;
					sourceInput.inputEl.value = source.id;
					const fields = await readSchema(this.plugin, db);
					if (revision !== this.revision) return;
					for (const field of fields) {
						const mode = field.supported
							? t.SchemaWritable
							: field.readOnly
								? t.SchemaReadOnly
								: t.SchemaUnsupported;
						new Setting(preview)
							.setName(field.name)
							.setDesc([field.type, mode, ...field.options, field.relation].filter(Boolean).join(" · "));
					}
					bindSchema(db, fields);
					this.renderOptions(options);
				} catch (error) {
					new Notice(syncNoticeText(error));
				} finally {
					this.loading = false;
					button.setDisabled(false);
				}
			}),
		);

		this.renderOptions(options);
		new Setting(el)
			.addButton((button) => button.setButtonText(t.RebuildCancel).onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText(t.Save)
					.setCta()
					.onClick(async () => {
						if (this.saving || this.loading) return;
						const result = validateDatabase(
							db,
							this.plugin.settings.databaseDetails,
							this.original?.abName,
						);
						if ("error" in result) {
							new Notice(result.error);
							return;
						}
						this.saving = true;
						button.setDisabled(true);
						const {database} = result;
						try {
							await this.plugin.updateDatabaseDetails(database, this.original?.abName);
						} catch {
							new Notice(t.SetupSaveFailed);
							return;
						} finally {
							this.saving = false;
							button.setDisabled(false);
						}
						this.close();
						await this.plugin.commands.updateCommand();
						this.tab.display();
						if (!this.original) {
							const command = shareCommandName(database.fullName, database.abName);
							new Notice(
								t.SetupReady.replace("{command}", () => command),
								8000,
							);
						}
					}),
			);
	}

	private field(
		el: HTMLElement,
		key: "fullName" | "abName" | "notionAPI" | "databaseID" | "dataSourceID" | "customTitleName",
		name: string,
		desc: string,
		placeholder: string,
	) {
		let input!: import("obsidian").TextComponent;
		new Setting(el)
			.setName(name)
			.setDesc(desc)
			.addText((text) => {
				input = text;
				if (key === "notionAPI" || key === "databaseID" || key === "dataSourceID")
					text.inputEl.type = "password";
				text.setPlaceholder(placeholder)
					.setValue(this.draft[key] ?? "")
					.onChange((value) => {
						this.draft[key] = value;
						this.revision++;
					});
			});
		return input;
	}

	private renderOptions(el: HTMLElement) {
		el.empty();
		const db = this.draft;
		if (db.schema)
			new Setting(el).addButton((button) =>
				button.setButtonText(t.SchemaManual).onClick(() => {
					delete db.schema;
					this.revision++;
					this.renderOptions(el);
				}),
			);
		if (db.format === "general") {
			new Setting(el)
				.setName(t.NotionTagButton)
				.setDesc(t.NotionTagButtonDesc)
				.addToggle((toggle) =>
					toggle.setValue(db.tagButton).onChange((value) => {
						db.tagButton = value;
					}),
				);
			new Setting(el)
				.setName(t.NotionCustomTitle)
				.setDesc(t.NotionCustomTitleDesc)
				.addToggle((toggle) =>
					toggle.setValue(db.customTitleButton).onChange((value) => {
						db.customTitleButton = value;
						this.renderOptions(el);
					}),
				);
			if (db.customTitleButton)
				this.field(
					el,
					"customTitleName",
					t.NotionCustomTitleName,
					t.NotionCustomTitleNameDesc,
					t.NotionCustomTitleText,
				);
		}
		if (db.format !== "custom") return;
		const rows = db.customProperties;
		if (!rows.length) rows.push({customName: "", customType: "title", index: 0});
		rows.forEach((row, index) => {
			const setting = new Setting(el)
				.setName(index ? `${t.CustomProperty} ${index}` : t.CustomPropertyFirstColumn)
				.setDesc(
					db.schema?.fields.find((f) => f.local === row.customName)?.name ??
						(index ? "" : t.CustomPropertyFirstColumnDesc),
				)
				.addText((text) =>
					text
						.setPlaceholder(t.CustomPropertyName)
						.setValue(row.customName)
						.onChange((value) => {
							row.customName = value;
						}),
				);
			if (!index) return;
			if (!row.customType) row.customType = "rich_text";
			setting
				.addDropdown((list) =>
					list
						.addOptions(propertyTypes())
						.setValue(row.customType)
						.onChange((value) => {
							row.customType = value;
						}),
				)
				.addExtraButton((button) =>
					button
						.setIcon("trash")
						.setTooltip(t.Remove)
						.onClick(() => {
							rows.splice(index, 1);
							this.renderOptions(el);
						}),
				);
		});
		new Setting(el).setDesc(t.NotionCustomValuesDesc).addButton((button) =>
			button.setButtonText(t.AddCustomProperty).onClick(() => {
				rows.push({customName: "", customType: "rich_text", index: rows.length});
				this.renderOptions(el);
			}),
		);
	}

	onClose() {
		this.revision++;
		this.contentEl.empty();
	}
}
