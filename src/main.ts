import {Diagnostics, problem} from "./utils/diagnostics";
import {SyncFeedback} from "./upload/sync/SyncFeedback";
import {SyncNoticeError} from "src/lang/syncNotice";
import { App, Editor, MarkdownView, Notice, Plugin, PluginSettingTab, Setting, TFile, TAbstractFile, EventRef, normalizePath } from "obsidian";
import { addIcons } from 'src/ui/icon';
import { i18nConfig } from "src/lang/I18n";
import ribbonCommands from "src/commands/NotionCommands";
import { ObsidianSettingTab, PluginSettings, DEFAULT_SETTINGS, DatabaseDetails } from "src/ui/settingTabs";
import { uploadCommandNext, uploadCommandGeneral, uploadCommandCustom } from "src/upload/uploadCommand";
import {
    DEFAULT_AUTO_SYNC_DATABASE_KEY,
    markdownBody,
    markdownFrontmatter,
    onlyGeneratedNotionFieldsChanged,
    parseAutoSyncDatabaseList,
    resolveAutoSyncKey,
} from "src/utils/frontmatter";
import {
    getPageSyncState as readPageSyncState,
    validatePersistedSyncState,
    removePageSyncState as deletePageSyncState,
    setPageSyncState as writePageSyncState,
} from "src/upload/sync/SyncStateStore";
import type { PageSyncState } from "src/upload/sync/types";
import { reportSlowStage, timeSyncStage } from "src/upload/sync/SyncTiming";
import { SyncStateFile, type SyncStateChange } from "src/upload/sync/SyncStateFile";
import { AutoSyncCache } from "src/upload/sync/AutoSyncCache";
import { notionIdsEqual } from "src/upload/common/notionPage";

function databaseKey(database: DatabaseDetails) {
    return JSON.stringify([database.databaseID, database.notionAPI]);
}

interface ScheduledAutoSync {
    file: TFile;
    dueAt: number;
    hidden: boolean;
    timer?: number;
}

export default class ObsidianSyncNotionPlugin extends Plugin {
    settings!: PluginSettings;
    readonly diagnostics = new Diagnostics(() => this.settings?.debugLogging === true);
    commands!: ribbonCommands;
    app!: App;
    modifyEventRef: EventRef | null = null;
    private autoSyncTimeouts = new Map<string, ScheduledAutoSync>();
    private hiddenSince?: number;
    private fileLocks = new Map<string, Promise<void>>();
    private dirtyAutoSyncFiles = new Map<string, ScheduledAutoSync>();
    private lastSyncCache = new AutoSyncCache();
    private changedAttachments = new Set<string>();
    private dependents = new Map<string, Set<string>>();
    private indexedPages?: Record<string, PageSyncState>;

    private scheduleDependents(asset: TFile) {
        const pages = this.settings.syncState.pages;
        if (this.indexedPages !== pages) {
            this.dependents.clear();
            for (const page of Object.values(pages)) {
                for (const path of page.attachmentPaths ?? []) {
                    if (!this.dependents.has(path)) this.dependents.set(path, new Set());
                    this.dependents.get(path)!.add(page.filePath);
                }
            }
            this.indexedPages = pages;
        }
        for (const path of this.dependents.get(asset.path) ?? []) {
            const note = this.app.vault.getAbstractFileByPath(path);
            if (!(note instanceof TFile) || note.extension !== "md") continue;
            this.changedAttachments.add(path);
            this.lastSyncCache.take(note);
            this.scheduleAutoSync(note, asset.stat.mtime);
        }
    }
    private syncStateFile?: SyncStateFile;
    private syncStateError?: Error;
    private legacySyncState?: unknown;
    private databaseCache = new Map<string, {expiresAt: number; value: Promise<any>}>();


    async onload() {
        await this.loadSettings();

        this.diagnostics.debug("settings.loaded", {databases: Object.keys(this.settings.databaseDetails).length, auto: this.settings.autoSync});

        this.commands = new ribbonCommands(this);

        addIcons();
        // This creates an icon in the left ribbon.
        this.addRibbonIcon(
            "notion-logo",
            i18nConfig.ribbonIcon,
            async (evt: MouseEvent) => {
                // Called when the user clicks the icon.
                // await this.uploadCommand();
                await this.commands.ribbonDisplay();
            }
        );

        // This adds a status bar item to the bottom of the app. Does not work on mobile apps.

        // const statusBarItemEl = this.addStatusBarItem();
        // // statusBarItemEl.setText("share to notion");

        // This adds a settings tab so the user can configure various aspects of the plugin
        this.addSettingTab(new ObsidianSettingTab(this.app, this));

        // Setup auto sync listener
        this.setupAutoSync();

    }

    onunload() {
        this.stopAutoSync();
        this.databaseCache.clear();

    }

    async loadSettings() {
        const loadedData = await this.loadData();

        // Merge loaded data with defaults, ensuring all fields exist
        this.settings = Object.assign(
            {},
            DEFAULT_SETTINGS,
            loadedData || {}
        );
        this.legacySyncState = loadedData?.syncState;
        const directory = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
        this.syncStateFile ??= new SyncStateFile(this.app.vault.adapter, normalizePath(`${directory}/sync-state.json`), this.diagnostics);
        this.syncStateError = undefined;
        const hadLegacyState = loadedData?.syncState !== undefined;
        try {
            const legacy = hadLegacyState ? validatePersistedSyncState(this.legacySyncState) : undefined;
            const stored = await this.syncStateFile.load();
            if (stored && legacy && JSON.stringify(legacy) !== JSON.stringify(stored)) {
                throw new Error("Stored Notion sync state differs from the unfinished migration.");
            }
            if (stored) this.settings.syncState = stored;
            else if (legacy) await this.syncStateFile.migrate(legacy);
            this.legacySyncState = undefined;
        } catch (error) {
            this.syncStateError = error instanceof Error ? error : new Error(String(error));
            this.diagnostics.error("state.load", problem(error));
            new Notice(i18nConfig.SyncStateUnavailable, 8000);
        }

        this.validateSettings();
        this.invalidateSyncCaches();

        // Save settings if any migration was needed
        const needsSave = !loadedData ||
            loadedData.autoSync === undefined ||
            loadedData.autoSyncDelay === undefined ||
            loadedData.autoSyncSuccessNotice === undefined ||
            loadedData.NotionLinkDisplay === undefined ||
            loadedData.autoCopyNotionLink === undefined ||
            (hadLegacyState && !this.syncStateError) ||
            loadedData.autoSyncFrontmatterKey === undefined;

        if (needsSave) await this.saveSettings();
    }

    private invalidateSyncCaches() {
        this.lastSyncCache.clear();
        const active = new Set(Object.values(this.settings.databaseDetails).filter(Boolean).map(databaseKey));
        for (const key of this.databaseCache.keys()) {
            if (!active.has(key)) this.databaseCache.delete(key);
        }
    }

    async saveSettings() {
        // Validate settings before saving
        this.validateSettings();
        this.invalidateSyncCaches();
        const {syncState, ...settings} = this.settings;
        await this.saveData(this.legacySyncState === undefined ? settings : {...settings, syncState: this.legacySyncState});
        this.diagnostics.debug("settings.saved", {databases: Object.keys(this.settings.databaseDetails).length});
    }

    validateSettings() {
        for (const key of ["manualSyncSuccessNotice", "debugLogging"] as const) {
            if (typeof this.settings[key] !== "boolean") this.settings[key] = DEFAULT_SETTINGS[key];
        }
        if (typeof this.settings.autoSync !== 'boolean') {
            this.settings.autoSync = DEFAULT_SETTINGS.autoSync;
        }
        if (typeof this.settings.autoSyncDelay !== 'number' || this.settings.autoSyncDelay < 2) {
            this.settings.autoSyncDelay = DEFAULT_SETTINGS.autoSyncDelay;
        }
        if (typeof this.settings.autoSyncSuccessNotice !== 'boolean') {
            this.settings.autoSyncSuccessNotice = DEFAULT_SETTINGS.autoSyncSuccessNotice;
        }
        if (typeof this.settings.NotionLinkDisplay !== 'boolean') {
            this.settings.NotionLinkDisplay = DEFAULT_SETTINGS.NotionLinkDisplay;
        }
        if (typeof this.settings.autoCopyNotionLink !== 'boolean') {
            this.settings.autoCopyNotionLink = DEFAULT_SETTINGS.autoCopyNotionLink;
        }
        if (!this.settings.databaseDetails || typeof this.settings.databaseDetails !== 'object') {
            this.settings.databaseDetails = {};
        }
        if (typeof this.settings.autoSyncFrontmatterKey !== 'string' || this.settings.autoSyncFrontmatterKey.trim().length === 0) {
            this.settings.autoSyncFrontmatterKey = DEFAULT_AUTO_SYNC_DATABASE_KEY;
        } else {
            this.settings.autoSyncFrontmatterKey = resolveAutoSyncKey(this.settings.autoSyncFrontmatterKey);
        }
    }

    getPageSyncState(databaseAbName: string, pageId: string): PageSyncState | undefined {
        return readPageSyncState(this.settings.syncState, databaseAbName, pageId);
    }

    async setPageSyncState(pageState: PageSyncState): Promise<void> {
        await this.updateSyncState(pageState);
    }

    // Before POST, null guards against replay after a crash or lost response.
    // Persist the ID before initialization, then the baseline before touching YAML.
    async recordPageCreation(key: string, pageId: string | null, page?: PageSyncState): Promise<void> {
        await this.updateSyncState(state => ({
            ...(page ? writePageSyncState(state, page) : state),
            pendingLinks: {...state.pendingLinks, [key]: pageId},
        }));
    }

    async clearPendingLink(key: string, pageId: string | null): Promise<void> {
        await this.updateSyncState(state => {
            if (state.pendingLinks?.[key] !== pageId) return state;
            const pendingLinks = {...state.pendingLinks};
            delete pendingLinks[key];
            return {...state, pendingLinks: Object.keys(pendingLinks).length ? pendingLinks : undefined};
        });
    }

    async removePageSyncState(databaseAbName: string, pageId: string): Promise<void> {
        await this.updateSyncState(state => deletePageSyncState(state, databaseAbName, pageId));
    }

    getAttachmentUploadId(key: string): string | undefined {
        return this.settings.syncState.attachmentUploads?.[key];
    }

    async confirmAttachmentUploads(entries: Record<string, string>): Promise<void> {
        await this.updateSyncState(state => {
            const uploads = state.attachmentUploads ?? {};
            if (Object.entries(entries).every(([key, id]) => uploads[key] === id)) return state;
            return {...state, attachmentUploads: {...uploads, ...entries}};
        });
    }

    async invalidateAttachmentUploads(entries: Record<string, string>): Promise<void> {
        await this.updateSyncState(state => {
            const uploads = state.attachmentUploads;
            if (!uploads) return state;
            const keys = Object.keys(entries).filter(key => uploads[key] === entries[key]);
            if (!keys.length) return state;
            const remaining = {...uploads};
            for (const key of keys) delete remaining[key];
            return {...state, attachmentUploads: remaining};
        });
    }

    private async updateSyncState(change: SyncStateChange): Promise<void> {
        this.assertSyncStateAvailable();
        this.settings.syncState = await timeSyncStage(this.diagnostics, "checkpoint", () => this.syncStateFile!.update(change));
    }

    assertSyncStateAvailable(): void {
        if (this.syncStateError || !this.syncStateFile) throw new SyncNoticeError(i18nConfig.SyncStateUnavailable);
    }

    loadCachedDatabase(database: DatabaseDetails, fresh: boolean, load: () => Promise<any>): Promise<any> {
        const key = databaseKey(database);
        const now = Date.now();
        const cached = this.databaseCache.get(key);
        if (!fresh && cached && cached.expiresAt > now) return cached.value;
        for (const [id, entry] of this.databaseCache) {
            if (entry.expiresAt <= now) this.databaseCache.delete(id);
        }
        const value = load().catch(error => {
            if (this.databaseCache.get(key)?.value === value) this.databaseCache.delete(key);
            throw error;
        });
        this.databaseCache.set(key, {value, expiresAt: now + 10 * 60 * 1000});
        return value;
    }



    getAutoSyncFrontmatterKey(): string {
        return resolveAutoSyncKey(this.settings.autoSyncFrontmatterKey);
    }

    async addDatabaseDetails(dbDetails: DatabaseDetails) {
        await this.updateDatabaseDetails(dbDetails);
    }

    async deleteDatabaseDetails(dbDetails: DatabaseDetails) {
        const next = {...this.settings.databaseDetails};
        delete next[dbDetails.abName];
        await this.saveDatabases(next);
    }

    async updateDatabaseDetails(dbDetails: DatabaseDetails, previousName = dbDetails.abName) {
        const next = {...this.settings.databaseDetails};
        if (previousName !== dbDetails.abName) delete next[previousName];
        next[dbDetails.abName] = dbDetails;
        await this.saveDatabases(next);
    }

    private async saveDatabases(next: Record<string, DatabaseDetails>) {
        const previous = this.settings.databaseDetails;
        this.settings.databaseDetails = next;
        try {
            await this.saveSettings();
        } catch (error) {
            if (this.settings.databaseDetails === next) this.settings.databaseDetails = previous;
            throw error;
        }
    }

    private stopAutoSync() {
        document.removeEventListener("visibilitychange", this.resumeAutoSync);
        if (this.modifyEventRef) {
            this.app.vault.offref(this.modifyEventRef);
            this.modifyEventRef = null;
        }
        this.autoSyncTimeouts.forEach(({timer}) => clearTimeout(timer));
        this.autoSyncTimeouts.clear();
        this.dirtyAutoSyncFiles.clear();
        this.changedAttachments.clear();
        this.dependents.clear();
        this.indexedPages = undefined;
        this.lastSyncCache.clear();
    }

    setupAutoSync() {
        this.stopAutoSync();
        if (!this.settings.autoSync) return;

        this.hiddenSince = document.hidden ? Date.now() : undefined;
        document.addEventListener("visibilitychange", this.resumeAutoSync);
        this.modifyEventRef = this.app.vault.on('modify', async (file: TAbstractFile) => {
            if (!(file instanceof TFile)) return;
            if (file.extension !== 'md') {
                this.scheduleDependents(file);
                return;
            }

            this.scheduleAutoSync(file, file.stat.mtime);
        });
    }

    private scheduleAutoSync(file: TFile, modifiedAt?: number): void {
        if (!this.settings.autoSync || !this.modifyEventRef) return;
        const now = Date.now();
        const hidden = document.hidden;
        const delay = (this.settings.autoSyncDelay || 2) * 1000;
        let dueAt = now + delay;
        // Imported files can retain old timestamps. Only credit recent disk edits
        // observed within this hidden interval, never synthetic follow-up work.
        if (hidden && this.hiddenSince !== undefined && modifiedAt !== undefined
            && modifiedAt >= this.hiddenSince && modifiedAt <= now && now - modifiedAt <= 60_000) {
            reportSlowStage(this.diagnostics, "mtimeAge", modifiedAt, hidden);
            const pending = this.autoSyncTimeouts.get(file.path) ?? this.dirtyAutoSyncFiles.get(file.path);
            dueAt = Math.max(now, modifiedAt + delay, pending?.file === file ? pending.dueAt : 0);
        }
        this.armAutoSync(file.path, {file, dueAt, hidden});
    }

    // Hidden windows can delay callbacks. Preserve the deadline of the last
    // edit and only re-arm queued work. Running uploads own their file lock.
    private resumeAutoSync = () => {
        if (document.hidden) {
            this.hiddenSince ??= Date.now();
            return;
        }
        this.hiddenSince = undefined;
        for (const [path, pending] of this.autoSyncTimeouts) {
            this.armAutoSync(path, pending);
        }
    };

    private armAutoSync(path: string, pending: ScheduledAutoSync, fromLock = false) {
        const existing = this.autoSyncTimeouts.get(path);
        if (existing) clearTimeout(existing.timer);
        if (this.fileLocks.has(path)) {
            this.autoSyncTimeouts.delete(path);
            this.dirtyAutoSyncFiles.set(path, pending);
            return;
        }
        const remaining = pending.dueAt - Date.now();
        const dispatch = () => {
            if (this.autoSyncTimeouts.get(path) !== pending) return;
            this.autoSyncTimeouts.delete(path);
            if (!this.settings.autoSync || this.app.vault.getAbstractFileByPath(path) !== pending.file) return;
            if (this.fileLocks.has(path)) {
                this.dirtyAutoSyncFiles.set(path, pending);
                return;
            }
            reportSlowStage(this.diagnostics, fromLock && remaining <= 0 ? "lock" : "timer", pending.dueAt, pending.hidden);
            void this.autoSyncFile(pending.file);
        };
        this.autoSyncTimeouts.set(path, pending);
        if (remaining <= 0) dispatch();
        else pending.timer = window.setTimeout(dispatch, remaining);
    }

    onlyNotionIDChanged(oldFrontmatter: any, newFrontmatter: any): boolean {
        return onlyGeneratedNotionFieldsChanged(
            oldFrontmatter,
            newFrontmatter,
            Object.values(this.settings.databaseDetails).map((database) => database.abName),
        );
    }

    async withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
        const result = (this.fileLocks.get(path) ?? Promise.resolve()).then(fn);
        const tail = result.then(() => undefined, () => undefined);
        this.fileLocks.set(path, tail);
        try {
            return await result;
        } finally {
            if (this.fileLocks.get(path) === tail) {
                this.fileLocks.delete(path);
                const pending = this.dirtyAutoSyncFiles.get(path);
                if (pending) {
                    this.dirtyAutoSyncFiles.delete(path);
                    this.armAutoSync(path, pending, true);
                }
            }
        }
    }

    async autoSyncFile(file: TFile): Promise<void> {
        if (this.fileLocks.has(file.path)) {
            this.scheduleAutoSync(file);
            return;
        }
        const listener = this.modifyEventRef;
        await this.withFileLock(file.path, () => timeSyncStage(this.diagnostics, "sync", () => this.syncAutoFile(file, listener)));
    }

    private async syncAutoFile(file: TFile, listener: EventRef | null): Promise<void> {
        const path = file.path;
        const isCurrent = () => listener === this.modifyEventRef && file.path === path
            && this.app.vault.getAbstractFileByPath(path) === file;
        if (!isCurrent()) return;
        let sourceBody: string | undefined;
        let sourceFrontmatter: Record<string, any> | undefined;
        const foundDatabases: Array<{ dbDetails: DatabaseDetails, notionId: string | undefined }> = [];
        let syncCompleted = false;
        const feedback = new SyncFeedback(file, "auto", this.settings, this.diagnostics);

        const upload = async () => {
            const content = await timeSyncStage(feedback.log, "read", () => this.app.vault.read(file));
            // A background read may outlive the file or its revision. The lock
            // already owns the latest edit and will dispatch it at its deadline.
            if (!isCurrent() || this.dirtyAutoSyncFiles.has(path)) return;
            const forced = this.changedAttachments.delete(path);
            const previous = forced ? undefined : this.lastSyncCache.take(file);
            if (previous === content) {
                this.lastSyncCache.remember(file, content);
                return;
            }
            sourceBody = markdownBody(content);
            sourceFrontmatter = markdownFrontmatter(content);
            const frontMatter = sourceFrontmatter;
            const autoSyncKey = this.getAutoSyncFrontmatterKey();
            const autoSyncTargets = parseAutoSyncDatabaseList(frontMatter[autoSyncKey]);
            if (autoSyncTargets.length === 0) {
                return;
            }

            if (previous !== undefined && markdownBody(previous) === sourceBody &&
                this.onlyNotionIDChanged(markdownFrontmatter(previous), sourceFrontmatter)) {
                this.lastSyncCache.remember(file, content);
                return;
            }

            const dbByShortName = new Map<string, DatabaseDetails>();
            for (const key in this.settings.databaseDetails) {
                const dbDetails = this.settings.databaseDetails[key];
                dbByShortName.set(dbDetails.abName.toLowerCase(), dbDetails);
            }

            const unresolvedTargets: string[] = [];

            for (const target of autoSyncTargets) {
                const lookupKey = target.toLowerCase();
                const dbDetails = dbByShortName.get(lookupKey);

                if (!dbDetails) {
                    unresolvedTargets.push(target);
                    continue;
                }

                const notionIDKey = `NotionID-${dbDetails.abName}`;
                // Include database even if no NotionID exists (for first-time upload)
                foundDatabases.push({
                    dbDetails,
                    notionId: frontMatter[notionIDKey] ? String(frontMatter[notionIDKey]) : undefined
                });
            }

            if (unresolvedTargets.length) {
                feedback.log.debug("targets.unconfigured", {count: unresolvedTargets.length});
            }
            if (!foundDatabases.length) return;
            let failed = false;
            for (const [index, { dbDetails }] of foundDatabases.entries()) {
                if (!isCurrent()) return;
                // Earlier targets may have written new IDs or links to this note.
                const options = { isAutoSync: true, file, feedback, sourceMarkdown: index === 0 ? content : undefined };

                try {
                    if (dbDetails.format === 'next') {
                        await uploadCommandNext(this, this.settings, dbDetails, this.app, options);
                    } else if (dbDetails.format === 'general') {
                        await uploadCommandGeneral(this, this.settings, dbDetails, this.app, options);
                    } else if (dbDetails.format === 'custom') {
                        await uploadCommandCustom(this, this.settings, dbDetails, this.app, options);
                    } else {
                        throw new Error(`Unsupported database format: ${dbDetails.format}`);
                    }
                } catch (error) {
                    failed = true;
                    feedback.fail(error, dbDetails);
                }
            }
            syncCompleted = !failed;
        };

        try {
            await upload();
        } catch (error) {
            feedback.fail(error);
        }

        if (isCurrent()) {
            // A new listener or a replacement file owns its own queued edits.
            // Leave them for withFileLock to dispatch after this run settles.
            const eventDuringSync = this.dirtyAutoSyncFiles.get(path);
            this.dirtyAutoSyncFiles.delete(path);
            let userChangedDuringSync = false;
            if (foundDatabases.length && sourceBody !== undefined && sourceFrontmatter) {
                try {
                    feedback.stage = "verify";
                    const latestContent = await timeSyncStage(feedback.log, "verify", () => this.app.vault.read(file));
                    if (!isCurrent()) return;
                    const latestBody = markdownBody(latestContent);
                    const latestFrontmatter = markdownFrontmatter(latestContent);
                    // The metadata cache may have lagged behind a concurrent relink.
                    // Never cache success or forward an in-flight edit to a different page.
                    const relinked = foundDatabases.some(({dbDetails, notionId}) => notionId &&
                        !notionIdsEqual(notionId, latestFrontmatter[`NotionID-${dbDetails.abName}`]));
                    if (relinked && syncCompleted) {
                        feedback.fail(new SyncNoticeError(i18nConfig.SyncPageIdChanged));
                    }
                    userChangedDuringSync = !relinked && (latestBody !== sourceBody
                        || !this.onlyNotionIDChanged(sourceFrontmatter, latestFrontmatter));

                    if (syncCompleted && !relinked && !userChangedDuringSync) {
                        this.lastSyncCache.remember(file, latestContent);
                    }
                } catch (error) {
                    feedback.fail(error);
                    userChangedDuringSync = !!eventDuringSync;
                }
            } else {
                userChangedDuringSync = !!eventDuringSync;
            }

            if ((userChangedDuringSync || this.changedAttachments.has(path)) && listener && isCurrent() && !this.dirtyAutoSyncFiles.has(path)) {
                if (eventDuringSync) this.dirtyAutoSyncFiles.set(path, eventDuringSync);
                else this.scheduleAutoSync(file);
            }
            feedback.finish();
        }
    }
}
