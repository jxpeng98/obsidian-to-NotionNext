import { App, PluginSettingTab, Setting } from "obsidian";
import { i18nConfig } from "../lang/I18n";
import ObsidianSyncNotionPlugin from "../main";
import { SettingModal } from "./settingModal";
import { PreviewModal } from "./PreviewModal";
import {databaseFormats} from "./databaseForm";
import { DeleteModal } from "./DeleteModal";
import { DEFAULT_AUTO_SYNC_DATABASE_KEY } from "src/utils/frontmatter";
import type { IncrementalSyncState } from "src/upload/sync/types";

export interface PluginSettings {
	NextButton: boolean;
	notionAPINext: string;
	databaseIDNext: string;
	bannerUrl: string;
	notionUser: string;
	NotionLinkDisplay: boolean;
	autoCopyNotionLink: boolean;
	syncState: IncrementalSyncState;
	autoSync: boolean;
	autoSyncDelay: number;
	autoSyncSuccessNotice: boolean;
	manualSyncSuccessNotice: boolean;
	debugLogging: boolean;
	autoSyncFrontmatterKey: string;
	proxy: string;
	GeneralButton: boolean;
	tagButton: boolean;
	customTitleButton: boolean;
	customTitleName: string;
	notionAPIGeneral: string;
	databaseIDGeneral: string;
	CustomButton: boolean;
	CustomValues: string;
	notionAPICustom: string;
	databaseIDCustom: string;
	[key: string]: any;
	databaseDetails: Record<string, DatabaseDetails>
}

export interface DatabaseDetails {
	format: string;
	fullName: string;
	abName: string;
	notionAPI: string;
	databaseID: string;
	dataSourceID?: string;
	tagButton: boolean;
	customTitleButton: boolean;
	customTitleName: string;
	schema?: {databaseID:string; sourceID:string; format:string; fields: {local:string;name:string;id:string;type:string}[]};
	customProperties: { customName: string, customType: string, index: number }[];
	// customValues: string;
	saved: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	NextButton: true,
	notionAPINext: "",
	databaseIDNext: "",
	bannerUrl: "",
	notionUser: "",
	NotionLinkDisplay: true,
	autoCopyNotionLink: true,
	syncState: {version: 1, pages: {}},
	autoSync: false,
	autoSyncDelay: 5,
	autoSyncSuccessNotice: false,
	manualSyncSuccessNotice: true,
	debugLogging: false,
	autoSyncFrontmatterKey: DEFAULT_AUTO_SYNC_DATABASE_KEY,
	proxy: "",
	GeneralButton: true,
	tagButton: true,
	customTitleButton: false,
	customTitleName: "",
	notionAPIGeneral: "",
	databaseIDGeneral: "",
	CustomButton: false,
	CustomValues: "",
	notionAPICustom: "",
	databaseIDCustom: "",
	databaseDetails: {},
};


export class ObsidianSettingTab extends PluginSettingTab {
	plugin: ObsidianSyncNotionPlugin;
	autoSyncDelayContainer: HTMLElement | null = null;

	constructor(app: App, plugin: ObsidianSyncNotionPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;

		containerEl.empty();

		const databases = Object.values(this.plugin.settings.databaseDetails);
		containerEl.createEl("h2", {text: databases.length ? i18nConfig.DatabaseList : i18nConfig.SetupTitle});
		new Setting(containerEl)
			.setDesc(databases.length ? i18nConfig.AddNewDatabaseDesc : i18nConfig.SetupGuide)
			.addButton(button => button.setButtonText(i18nConfig.AddNewDatabase).setCta()
				.onClick(() => new SettingModal(this.app, this.plugin, this).open()));
		for (const db of databases) {
			new Setting(containerEl)
				.setName(`${db.fullName} (${db.abName})`)
				.setDesc(databaseFormats()[db.format] ?? db.format)
				.addExtraButton(button => button.setTooltip(i18nConfig.Preview).setIcon("eye")
					.onClick(() => new PreviewModal(this.app, db).open()))
				.addExtraButton(button => button.setTooltip(i18nConfig.EditDatabase).setIcon("pencil")
					.onClick(() => new SettingModal(this.app, this.plugin, this, db).open()))
				.addExtraButton(button => button.setTooltip(i18nConfig.DeleteDatabase).setIcon("trash")
					.onClick(() => new DeleteModal(this.app, this.plugin, this, db).open()));
		}

		// General Settings
		containerEl.createEl('h2', { text: i18nConfig.GeneralSetting });

		this.createSettingEl(containerEl, i18nConfig.BannerUrl, i18nConfig.BannerUrlDesc, 'text', i18nConfig.BannerUrlText, this.plugin.settings.bannerUrl, 'bannerUrl')

		this.createSettingEl(containerEl, i18nConfig.NotionUser, i18nConfig.NotionUserDesc, 'text', i18nConfig.NotionUserText, this.plugin.settings.notionUser, 'notionUser')

		this.createSettingEl(containerEl, i18nConfig.NotionLinkDisplay, i18nConfig.NotionLinkDisplayDesc, 'toggle', i18nConfig.NotionLinkDisplay, this.plugin.settings.NotionLinkDisplay, 'NotionLinkDisplay')

		this.createSettingEl(containerEl, i18nConfig.AutoCopyNotionLink, i18nConfig.AutoCopyNotionLinkDesc, 'toggle', i18nConfig.AutoCopyNotionLink, this.plugin.settings.autoCopyNotionLink, 'autoCopyNotionLink')

		new Setting(containerEl).setName(i18nConfig.IncrementalSync).setDesc(i18nConfig.IncrementalSyncDesc)

		this.createSettingEl(containerEl, i18nConfig.AutoSync, i18nConfig.AutoSyncDesc, 'toggle', i18nConfig.AutoSync, this.plugin.settings.autoSync, 'autoSync')

		new Setting(containerEl)
			.setName(i18nConfig.AutoSyncFrontmatterKey)
			.setDesc(i18nConfig.AutoSyncFrontmatterKeyDesc)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_AUTO_SYNC_DATABASE_KEY)
					.setValue(this.plugin.settings.autoSyncFrontmatterKey ?? "")
					.onChange(async (value) => {
						this.plugin.settings.autoSyncFrontmatterKey = value;
						await this.plugin.saveSettings();
					})
			);

		// Auto Sync Delay setting - only visible when autoSync is enabled
		this.autoSyncDelayContainer = containerEl.createDiv();
		new Setting(this.autoSyncDelayContainer)
			.setName(i18nConfig.AutoSyncDelay)
			.setDesc(i18nConfig.AutoSyncDelayDesc)
			.addText((text) =>
				text
					.setPlaceholder(i18nConfig.AutoSyncDelayText)
					.setValue(String(this.plugin.settings.autoSyncDelay))
					.onChange(async (value) => {
						const delay = parseFloat(value);
						if (!isNaN(delay) && delay >= 2) {
							this.plugin.settings.autoSyncDelay = delay;
							await this.plugin.saveSettings();
						} else if (!isNaN(delay) && delay < 2) {
							// If user enters less than 2 seconds, set it to 2
							this.plugin.settings.autoSyncDelay = 2;
							await this.plugin.saveSettings();
							text.setValue('2');
						}
					})
			);

		containerEl.createEl("h2", {text: i18nConfig.SyncFeedback});
		for (const [key, name, desc] of [
			["manualSyncSuccessNotice", i18nConfig.ManualSyncSuccessNotice, i18nConfig.ManualSyncSuccessNoticeDesc],
			["autoSyncSuccessNotice", i18nConfig.AutoSyncSuccessNotice, i18nConfig.AutoSyncSuccessNoticeDesc],
			["debugLogging", i18nConfig.DebugLogging, i18nConfig.DebugLoggingDesc],
		]) {
			this.createSettingEl(containerEl, name, desc, "toggle", name, this.plugin.settings[key], key);
		}

		// Set initial visibility
		this.updateAutoSyncDelayVisibility();
	}

	// create a function to create a div with a style for pop over elements
	// public createStyleDiv(className: string, commandValue: boolean = false) {
	//     return this.containerEl.createDiv(className, (div) => {
	//         this.updateSettingEl(div, commandValue);
	//     });
	// }

	// update the setting display style in the setting tab
	public updateSettingEl(element: HTMLElement, commandValue: boolean) {
		element.style.borderTop = commandValue ? "1px solid var(--background-modifier-border)" : "none";
		element.style.paddingTop = commandValue ? "0.75em" : "0";
		element.style.display = commandValue ? "block" : "none";
		element.style.alignItems = "center";
	}

	// Update visibility of autoSyncDelay setting based on autoSync toggle
	public updateAutoSyncDelayVisibility() {
		if (this.autoSyncDelayContainer) {
			this.autoSyncDelayContainer.style.display = this.plugin.settings.autoSync ? "block" : "none";
		}
	}

	// function to add one setting element in the setting tab.
	public createSettingEl(containerEl: HTMLElement, name: string, desc: string, type: string, placeholder: string, holderValue: any, settingsKey: string) {
		if (type === 'password') {
			return new Setting(containerEl)
				.setName(name)
				.setDesc(desc)
				.addText((text) => {
					text.inputEl.type = type;
					return text
						.setPlaceholder(placeholder)
						.setValue(holderValue)
						.onChange(async (value) => {
							this.plugin.settings[settingsKey] = value; // Update the plugin settings directly
							await this.plugin.saveSettings();
						})
				});
		} else if (type === 'toggle') {
			return new Setting(containerEl)
				.setName(name)
				.setDesc(desc)
				.addToggle((toggle) =>
					toggle
						.setValue(holderValue)
						.onChange(async (value) => {
							this.plugin.settings[settingsKey] = value; // Update the plugin settings directly
							await this.plugin.saveSettings();

							// If autoSync setting changed, update the listener and visibility
							if (settingsKey === 'autoSync') {
								this.plugin.setupAutoSync();
								this.updateAutoSyncDelayVisibility();
							}
						})
				);
		} else if (type === 'text') {
			return new Setting(containerEl)
				.setName(name)
				.setDesc(desc)
				.addText((text) =>
					text
						.setPlaceholder(placeholder)
						.setValue(holderValue)
						.onChange(async (value) => {
							this.plugin.settings[settingsKey] = value; // Update the plugin settings directly
							await this.plugin.saveSettings();
						})
				);
		}
	}
}
