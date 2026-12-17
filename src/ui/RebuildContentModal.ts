import {App, Modal, Setting} from "obsidian";
import {i18nConfig} from "../lang/I18n";

export class RebuildContentModal extends Modal {
	constructor(app: App, private readonly note: string, private readonly destination: string, private readonly confirm: () => Promise<void>) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(i18nConfig.RebuildContentName);
		this.contentEl.createEl("p", {text: i18nConfig.RebuildConfirmation
			.replace("{note}", this.note).replace("{database}", this.destination)});
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText(i18nConfig.RebuildCancel).onClick(() => this.close()))
			.addButton(button => button.setButtonText(i18nConfig.RebuildConfirm).setWarning().onClick(async () => {
				this.close();
				await this.confirm();
			}));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
