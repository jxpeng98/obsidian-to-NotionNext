import {SyncFeedback} from "src/upload/sync/SyncFeedback";
import { i18nConfig, shareCommandName } from "src/lang/I18n";
import { Editor, MarkdownView, MarkdownFileInfo, Notice } from "obsidian";
import { FuzzySuggester, DatabaseList } from "./FuzzySuggester";
import { uploadCommandCustom, uploadCommandGeneral, uploadCommandNext } from "../upload/uploadCommand";
import ObsidianSyncNotionPlugin from "src/main";
import { DatabaseDetails } from "../ui/settingTabs";
import { RebuildContentModal } from "../ui/RebuildContentModal";
import { Upload2Notion } from "../upload/Upload2Notion";


interface Command {
	id: string;
	name: string;
	editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => Promise<void>;
}


// create the commands list
export default class RibbonCommands {
	plugin: ObsidianSyncNotionPlugin;

	Ncommand: Command[] = [];

	constructor(plugin: ObsidianSyncNotionPlugin) {
		this.plugin = plugin;

		this.updateCommand();
	}

	async ribbonDisplay() {
		if (!this.Ncommand.length) {
			new Notice(i18nConfig.NoDatabase);
			return;
		}
		if (!this.plugin.app.workspace.getActiveFile()) {
			new Notice(i18nConfig["open-file"]);
			return;
		}
		const list: DatabaseList[] = this.Ncommand.map(command => ({name: command.name, match: command.editorCallback}));
		const suggester = new FuzzySuggester(this.plugin);
		suggester.setSuggesterData(list);
		await suggester.display(async result => { await result.match(); });
	}

	updateCommand() {
		const previous = this.Ncommand;
		this.Ncommand = [];
		for (const db of Object.values(this.plugin.settings.databaseDetails)) this.addCommandForDatabase(db);
		// removeCommand was added in Obsidian 1.7.2. Older hosts keep an inert callback until reload.
		const host = this.plugin as ObsidianSyncNotionPlugin & {removeCommand?(id: string): void};
		for (const command of previous) {
			if (!this.Ncommand.some(current => current.id === command.id)) host.removeCommand?.(command.id);
		}
		for (const command of this.Ncommand) this.plugin.addCommand({...command});
	}

	private addCommandForDatabase(dbDetails: DatabaseDetails) {
		const commandId = `share-to-${dbDetails.abName}`;
		const commandName = shareCommandName(dbDetails.fullName, dbDetails.abName);

		const upload = {next: uploadCommandNext, general: uploadCommandGeneral, custom: uploadCommandCustom}[dbDetails.format];
		if (!upload) return;
		const editorCallback: Command["editorCallback"] = async () => {
			const {app} = this.plugin;
			const file = app.workspace.getActiveFile();
			if (!file || this.plugin.settings.databaseDetails[dbDetails.abName] !== dbDetails) return;
			await this.plugin.withFileLock(file.path, () => upload(this.plugin, this.plugin.settings, dbDetails, app, {file}));
		};

		this.Ncommand.push({ id: commandId, name: commandName, editorCallback });
		this.Ncommand.push({
			id: `rebuild-content-${dbDetails.abName}`,
			name: `${i18nConfig.RebuildContentName} (${dbDetails.abName})`,
			editorCallback: async () => {
				const {app} = this.plugin;
				const file = app.workspace.getActiveFile();
				if (!file || this.plugin.settings.databaseDetails[dbDetails.abName] !== dbDetails) return;
				new RebuildContentModal(app, file.basename, dbDetails.fullName, async () => {
					const feedback = new SyncFeedback(file, "rebuild", this.plugin.settings, this.plugin.diagnostics);
					feedback.target(dbDetails);
					feedback.stage = "rebuild";
					try {
						const result = await this.plugin.withFileLock(file.path, () => new Upload2Notion(this.plugin, dbDetails, feedback).rebuildPageContent(file));
						const protectedBlocks = result.protectedBlockIds;
						feedback.success();
						feedback.finish(protectedBlocks.length
							? `${i18nConfig.RebuildComplete}\n${i18nConfig.RebuildProtected.replace("{blocks}", protectedBlocks.join(", "))}`
							: i18nConfig.RebuildComplete);
					} catch (error) {
						feedback.fail(error, dbDetails);
						feedback.finish();
					}
				}).open();
			},
		});
	}


}
