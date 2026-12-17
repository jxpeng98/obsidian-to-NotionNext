// Only pass controlled event names and scalar metadata. Never forward Error,
// response bodies, request options, settings or note content to DevTools.
type Fields = Record<string, string | number | boolean | undefined>;

export function problem(error: unknown): Fields {
	const info = error as {status?: unknown; data?: {code?: unknown; request_id?: unknown}};
	const code = info?.data?.code;
	const requestId = info?.data?.request_id;
	const fields: Fields = {kind: error instanceof Error ? error.constructor.name : "Unknown"};
	if (typeof info?.status === "number") fields.status = info.status;
	if (typeof code === "string" && /^[a-z][a-z_]{1,55}$/.test(code)) fields.code = code;
	if (typeof requestId === "string" && /^[a-f\d-]{32,36}$/i.test(requestId)) fields.requestId = requestId;
	// Retain a source location without the message or full stack (which may contain user data).
	const frame = error instanceof Error && error.stack?.split("\n").slice(1)
		.find(line => /^\s+at /.test(line))?.match(/:(\d+):(\d+)\)?$/);
	if (frame) fields.at = frame[1] + ":" + frame[2];
	return fields;
}

export class Diagnostics {
	constructor(private readonly enabled: () => boolean, private readonly scope = "") {}

	child(scope: string) {
		return new Diagnostics(this.enabled, this.scope + scope + " ");
	}

	debug(event: string, fields: Fields = {}) {
		if (this.enabled()) console.debug("[NotionNext] " + this.scope + event, fields);
	}

	warn(event: string, fields: Fields = {}) {
		console.warn("[NotionNext] " + this.scope + event, fields);
	}

	error(event: string, fields: Fields, targets?: Fields[]) {
		console.error("[NotionNext] " + this.scope + event, targets ? {...fields, targets} : fields);
	}
}

export const systemLog = new Diagnostics(() => false);
