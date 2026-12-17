import {Notice, type TFile} from "obsidian";
import {i18nConfig as t} from "../../lang/I18n";
import {syncNoticeText} from "../../lang/syncNotice";
import type {DatabaseDetails, PluginSettings} from "../../ui/settingTabs";
import {Diagnostics, problem} from "../../utils/diagnostics";

type Mode = "manual" | "auto" | "rebuild";
const recent = new WeakMap<TFile, {message: string; until: number}>();
let sequence = 0;

// One result per note, including multi-database auto-sync. The cooldown only
// affects presentation. It never cancels a sync or changes the retry policy.
export class SyncFeedback {
	readonly log: Diagnostics;
	private readonly started = Date.now();
	private readonly warnings = new Map<string, string>();
	private readonly failures = new Map<string, ReturnType<typeof problem>>();
	private completed = 0;
	private targetIndex = 0;
	stage = "read";

	constructor(
		private readonly file: TFile,
		private readonly mode: Mode,
		private readonly settings: PluginSettings,
		logger: Diagnostics,
	) {
		this.log = logger.child("#" + ++sequence + " " + mode);
	}

	target(db: DatabaseDetails) {
		this.stage = "metadata";
		this.log.debug("target", {target: ++this.targetIndex, note: this.file.basename, database: db.abName, format: db.format});
	}

	success() {
		this.completed++;
	}

	warn(message: string, reason: "clipboard" | "fileProperty") {
		this.warnings.set(message, reason);
	}

	fail(error: unknown, db?: DatabaseDetails) {
		const reason = syncNoticeText(error);
		const message = this.mode === "rebuild" ? t.RebuildFailed + " " + reason
			: this.mode === "manual" ? t.SyncManualError.replace("{filename}", () => this.file.basename).replace("{error}", () => reason)
			: db ? t.AutoSyncFailed.replace("{filename}", () => this.file.basename)
				.replace("{database}", () => db.fullName).replace("{error}", () => reason)
			: t.AutoSyncError.replace("{filename}", () => this.file.basename).replace("{error}", () => reason);
		const key = Object.entries(t).find(([, text]) => text === reason)?.[0];
		this.failures.set(message, {...problem(error), stage: this.stage, target: this.targetIndex, reason: key ?? "sync"});
	}

	finish(rebuildMessage?: string) {
		const failed = this.failures.size > 0;
		const warning = this.warnings.size > 0;
		if (!failed && !warning && !this.completed) return;
		const result = failed ? "failed" : warning ? "warning" : "success";
		const fields = {completed: this.completed, failed: this.failures.size, warnings: this.warnings.size,
			ms: Date.now() - this.started};
		const summary = rebuildMessage ?? (this.mode === "auto" && this.completed > 1 ? t.SyncMany : t.SyncDone)
			.replace("{filename}", () => this.file.basename).replace("{count}", String(this.completed));
		const message = [...(failed ? this.failures.keys() : [summary]), ...this.warnings.keys()].join("\n");
		const previous = recent.get(this.file);
		const auto = this.mode === "auto";
		const showSuccess = auto ? this.settings.autoSyncSuccessNotice
			: this.mode === "rebuild" || this.settings.manualSyncSuccessNotice;
		if (auto && previous?.message === message && Date.now() < previous.until) {
			this.log.debug(result + " (repeat)", fields);
			return;
		}
		if (this.completed && !failed) recent.delete(this.file);
		if (failed) {
			const issues = [...this.failures.values()];
			if (issues.length === 1) this.log.error("failed " + issues[0].reason, {...fields, ...issues[0]});
			else this.log.error("failed", fields, issues);
		} else if (warning) this.log.warn(result, {...fields, reasons: [...new Set(this.warnings.values())].join(", ")});
		else this.log.debug(result, fields);
		if (!failed && !warning && !showSuccess) return;
		if (auto || !failed) recent.set(this.file, {message, until: Date.now() + (failed || warning ? 60000 : 30000)});
		new Notice(message, failed || warning || rebuildMessage ? 8000 : 3000);
	}
}
