import {App, Modal, Notice, Setting} from "obsidian";
import {i18nConfig as t} from "../lang/I18n";
import type {DatabaseDetails} from "./settingTabs";
import {databaseFormats, propertyTypes} from "./databaseForm";

export class PreviewModal extends Modal {
	constructor(app: App, private db: DatabaseDetails) { super(app); }

	onOpen() {
		this.titleEl.setText(t.Preview);
		const db = this.db;
		new Setting(this.contentEl).setName(t.DatabaseFormatLabel).setDesc(databaseFormats()[db.format]);
		new Setting(this.contentEl).setName(t.DatabaseFullNameLabel).setDesc(db.fullName);
		new Setting(this.contentEl).setName(t.DatabaseAbbreviateNameLabel).setDesc(db.abName);
		this.secret(t.NotionAPILabel, db.notionAPI, t.ToggleAPIKeyVisibility, t.CopyAPIKey, t.APIKeyCopied);
		this.secret(t.DatabaseIDLabel, db.databaseID, t.ToggleDatabaseIDVisibility, t.CopyDatabaseID, t.DatabaseIDCopied);
		if (db.dataSourceID) this.secret(t.DataSourceID, db.dataSourceID, t.ToggleSourceID, t.CopySourceID, t.SourceIDCopied);
		if (db.format === "custom") {
			db.customProperties.forEach((row, index) => {
				new Setting(this.contentEl).setName(row.customName)
					.setDesc(index ? propertyTypes()[row.customType] ?? row.customType : t.CustomPropertyFirstColumn);
			});
		}
	}

	private secret(name: string, value: string, toggle: string, copy: string, copied: string) {
		let visible = false;
		const setting = new Setting(this.contentEl).setName(name).setDesc("••••••••");
		setting.addExtraButton(button => button.setTooltip(toggle).setIcon("eye").onClick(() => {
			visible = !visible;
			setting.setDesc(visible ? value : "••••••••");
			button.setIcon(visible ? "eye-off" : "eye");
		})).addExtraButton(button => button.setTooltip(copy).setIcon("clipboard").onClick(async () => {
			try {
				await navigator.clipboard.writeText(value);
				new Notice(copied);
			} catch {
				new Notice(t.ClipboardFailed);
			}
		}));
	}

	onClose() { this.contentEl.empty(); }
}
