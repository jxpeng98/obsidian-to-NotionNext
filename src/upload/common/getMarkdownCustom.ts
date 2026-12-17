import {SyncNoticeError} from "../../lang/syncNotice";
import {App, TFile} from "obsidian";
import {i18nConfig} from "../../lang/I18n";
import {DatabaseDetails} from "../../ui/settingTabs";

export async function getNowFileMarkdownContentCustom(
	app: App,
	dbDetails: DatabaseDetails,
	file?: TFile,
	sourceMarkdown?: string,
) {
	const nowFile = file ?? app.workspace.getActiveFile();
	if (!nowFile) throw new SyncNoticeError(i18nConfig["open-file"]);
	let cover = '';
	const customValues: Record<string, any> = {};

	const FileCache = app.metadataCache.getFileCache(nowFile);
    const frontmatter = FileCache?.frontmatter || {};
	try {
		cover = frontmatter.coverurl;

		// Get custom property names from dbDetails excluding the title type property
		const customPropertyNames = dbDetails.customProperties
			.filter(property => property.customType !== 'title') // Exclude 'title' type property
			.map(property => property.customName);

		// Extract custom values from the front matter based on the names
		// Only collect data 'Relation' should be handled separately in the function buildBodyString
		customPropertyNames.forEach(propertyName => {
			if (frontmatter[propertyName] !== undefined) {
				customValues[propertyName] = frontmatter[propertyName];
			}
		});

		// Check if any of the customProperties has a customType of 'title'
		const titleProperty = dbDetails.customProperties
			.find(property => property.customType === 'title');

		// If a 'title' type property exists, use the file's basename as its value
		if (titleProperty) {
			customValues[titleProperty.customName] =
				(frontmatter[titleProperty.customName]) ?
					frontmatter[titleProperty.customName] : // use the front matter value if it exists
					nowFile.basename; // Use 'basename' for the file name without extension
		}

	} catch (error) {
		throw new SyncNoticeError(i18nConfig["set-tags-fail"]);
	}

	const markDownData = sourceMarkdown ?? await nowFile.vault.read(nowFile);
	return {markDownData, nowFile, cover, customValues};
}
