import {App, Modal, Notice, Setting} from "obsidian";
import {i18nConfig as t} from "../lang/I18n";
import type {DatabaseDetails, ObsidianSettingTab} from "./settingTabs";
import type Plugin from "../main";

export class DeleteModal extends Modal {
	constructor(app: App, private plugin: Plugin, private tab: ObsidianSettingTab, private db: DatabaseDetails) {
		super(app);
	}

	onOpen() {
		this.titleEl.setText(t.DeleteDatabase);
		new Setting(this.contentEl).setName(`${this.db.fullName} (${this.db.abName})`).setDesc(t.DeleteConfirmation);
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText(t.RebuildCancel).onClick(() => this.close()))
			.addButton(button => button.setButtonText(t.Remove).setWarning().onClick(async () => {
				button.setDisabled(true);
				try {
					await this.plugin.deleteDatabaseDetails(this.db);
				} catch {
					button.setDisabled(false);
					new Notice(t.SetupSaveFailed);
					return;
				}
				this.close();
				await this.plugin.commands.updateCommand();
				this.tab.display();
			}));
	}
}
