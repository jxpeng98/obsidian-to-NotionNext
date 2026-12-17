import {type Diagnostics, systemLog} from "../../utils/diagnostics";
import {requestUrl, type RequestUrlParam, type RequestUrlResponse} from "obsidian";
import {timeSyncStage, reportSlowStage} from "../sync/SyncTiming";

type Job = {background: boolean; run: () => Promise<void>};
type Response = Promise<RequestUrlResponse>;
const owners = new WeakMap<object, Map<string, Connection>>();
const delay = (log: Diagnostics, ms: number) => timeSyncStage(log, "backoff", () => new Promise<void>((resolve) => setTimeout(resolve, ms)));

// A single in-flight request per integration keeps writes ordered and makes
// server backoff apply to pages, schema, blocks and uploads together.
class Connection {
	constructor(private readonly log = systemLog) {}

	private starts: number[] = [];
	private pending: Job[] = [];
	private reads = new Map<string, Response>();
	private running = false;
	private resumeAt = 0;

	enqueue(options: RequestUrlParam, background: boolean, retries: number, retryReads: boolean): Response {
		const key = options.method === "GET" ? JSON.stringify([options.url, options.headers?.["Notion-Version"]]) : "";
		if (!key) this.reads.clear(); // do not share a stale read across a write
		const shared = this.reads.get(key);
		if (shared) return shared;
		const queued = Date.now(),
			hidden = document.hidden;
		const result = new Promise<RequestUrlResponse>((resolve, reject) => {
			this.pending.push({
				background,
				run: async () => {
					reportSlowStage(this.log, "requestQueue", queued, hidden);
					try {
						resolve(await this.send(options, retries, retryReads));
					} catch (error) {
						reject(error);
					}
				},
			});
			void this.drain();
		});
		if (key) {
			this.reads.set(key, result);
			const clear = () => {
				if (this.reads.get(key) === result) this.reads.delete(key);
			};
			result.then(clear, clear);
		}
		return result;
	}

	private async drain() {
		if (this.running) return;
		this.running = true;
		try {
			while (this.pending.length) {
				const manual = this.pending.findIndex((job) => !job.background);
				await this.pending.splice(Math.max(0, manual), 1)[0].run();
			}
		} finally {
			this.running = false;
		}
	}

	private async send(options: RequestUrlParam, retries: number, retryReads: boolean) {
		const read = retryReads && options.method === "GET";
		for (let attempt = 0; ; attempt++) {
			for (;;) {
				const now = Date.now();
				while (this.starts.length && this.starts[0] <= now - 60000) this.starts.shift();
				const wait = Math.max(this.resumeAt, this.starts.length >= 180 ? this.starts[0] + 60000 : 0) - now;
				if (wait <= 0) break;
				await delay(this.log, wait);
			}
			this.starts.push(Date.now());
			const backoff = Math.min(1000 * 2 ** attempt, 8000) + Math.floor(Math.random() * 250);
			let response: RequestUrlResponse;
			try {
				response = await timeSyncStage(this.log, "request", () => requestUrl({...options, throw: false}));
			} catch (error) {
				if (!read || attempt >= retries) throw error;
				this.log.debug("request.retry", {attempt: attempt + 1, ms: backoff});
				this.resumeAt = Date.now() + backoff;
				continue;
			}
			const limited = response.status === 429 || response.status === 529;
			if (!limited && !(read && [500, 502, 503, 504].includes(response.status))) return response;
			const extra = response.json?.additional_data;
			if (extra?.rate_limit_reason === "public_api_request_blocked") return response;
			const retry = Number(
				response.headers?.["retry-after"] ?? response.headers?.["Retry-After"] ?? extra?.retry_after,
			);
			this.resumeAt = Date.now() + (Number.isFinite(retry) && retry > 0 ? retry * 1000 : backoff);
			if (attempt >= retries) return response;
			this.log.debug("request.retry", {status: response.status, attempt: attempt + 1, ms: this.resumeAt - Date.now()});
		}
	}
}

export function notionRequest(
	owner: object,
	options: RequestUrlParam,
	background = false,
	retries = 5,
	retryReads = false,
) {
	let connections = owners.get(owner);
	if (!connections) owners.set(owner, (connections = new Map()));
	const key = options.headers?.Authorization ?? "";
	let connection = connections.get(key);
	if (!connection) connections.set(key, (connection = new Connection((owner as {diagnostics?: Diagnostics}).diagnostics)));
	return connection.enqueue(options, background, retries, retryReads);
}
