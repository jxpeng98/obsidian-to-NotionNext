import {App, Modal, Setting} from "obsidian";
import {i18nConfig} from "../lang/I18n";

export class CreationRetryCancelled extends Error {}

export function confirmCreationRetry(app: App, note: string, destination: string, message: string): Promise<boolean> {
	return new Promise(resolve => {
		const modal = new Modal(app);
		modal.setTitle(i18nConfig.RetryCreationTitle);
		modal.contentEl.createEl("p", {text: i18nConfig.RetryCreationTarget
			.replace("{note}", note).replace("{database}", destination)});
		modal.contentEl.createEl("p", {text: message});
		modal.onClose = () => resolve(false);
		new Setting(modal.contentEl)
			.addButton(button => button.setButtonText(i18nConfig.RebuildCancel).onClick(() => modal.close()))
			.addButton(button => button.setButtonText(i18nConfig.RetryCreationConfirm).setWarning().onClick(() => {
				resolve(true);
				modal.close();
			}));
		modal.open();
	});
}
