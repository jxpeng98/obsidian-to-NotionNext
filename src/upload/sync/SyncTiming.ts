import type {Diagnostics} from "../../utils/diagnostics";

// Wall-clock latency includes time spent waiting for the host to resume.
// Keep slow-stage diagnostics local and independent of note and request data.
type Stage = "mtimeAge" | "timer" | "lock" | "read" | "payload" | "verify" | "requestQueue" | "request" | "backoff"
	| "checkpoint" | "stateQueue" | "stateWrite" | "frontmatter" | "sync";

export function reportSlowStage(log: Diagnostics, stage: Stage, start: number, startedHidden: boolean) {
	const elapsedMs = Date.now() - start;
	if (elapsedMs < 1000) return;
	log.debug("timing", {stage, elapsedMs, startedHidden, endedHidden: document.hidden});
}

export async function timeSyncStage<T>(log: Diagnostics, stage: Exclude<Stage, "mtimeAge" | "timer" | "lock">, run: () => Promise<T>): Promise<T> {
	const start = Date.now();
	const hidden = document.hidden;
	try {
		return await run();
	} finally {
		reportSlowStage(log, stage, start, hidden);
	}
}
