import {setTimeout as delay} from "node:timers/promises";

const apiVersion = "2026-12-01";
const apiKey = process.env.NOTION_API_KEY;
const dataSourceId = process.env.NOTION_TEST_DATA_SOURCE_ID;

if (!apiKey || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(dataSourceId ?? "")) {
	console.error("Set NOTION_API_KEY and NOTION_TEST_DATA_SOURCE_ID for the isolated test data source.");
	process.exit(1);
}

const edited = "Probe paragraph before edit.";
const updated = "Probe paragraph after edit.";
const stable = "Probe unchanged paragraph.";
const markdown = [
	"# Round 2 Markdown v2 probe",
	edited,
	stable,
	'**Bold** and `inline code` plus <span color="yellow_bg">highlight</span>.',
	'<toggle heading="h2">\nToggle heading\n\n- Child item\n</toggle>',
	"- [x] Checked item",
	"```javascript\nconst probe = 1;\n```",
	"<equation>x + y = 1</equation>",
].join("\n\n");

const results = {apiVersion};
let pageId;

class NotionResponseError extends Error {
	constructor(method, status, code) {
		super(`${method} returned HTTP ${status} (${code ?? "unknown"})`);
		this.status = status;
		this.code = code;
	}
}

async function request(method, path, body) {
	const headers = {Authorization: `Bearer ${apiKey}`, "Notion-Version": apiVersion};
	const multipart = body instanceof FormData;
	if (body !== undefined && !multipart) headers["Content-Type"] = "application/json";
	// Keep this short probe below Notion's sustained request rate without replaying writes.
	await delay(350);
	const response = await fetch(`https://api.notion.com/v1${path}`, {
		method,
		headers,
		body: multipart ? body : JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	const payload = await response.json().catch(() => null);
	if (!response.ok) throw new NotionResponseError(method, response.status, payload?.code);
	if (payload === null) throw new Error(`${method} returned an empty or non-JSON response`);
	return payload;
}

const richText = content => [{type: "text", text: {content}}];
const markdownPath = () => `/pages/${pageId}/markdown`;
const readMarkdown = () => request("GET", `${markdownPath()}?markdown_version=v2`);
const writeMarkdown = (type, command) => request("PATCH", markdownPath(), {
	type, markdown_version: "v2", [type]: command,
});
const childrenPath = () => `/blocks/${pageId}/children`;
const append = children => request("PATCH", childrenPath(), {children});

async function listBlocks() {
	const blocks = [];
	let cursor;
	do {
		const query = new URLSearchParams({page_size: "100"});
		if (cursor) query.set("start_cursor", cursor);
		const page = await request("GET", `${childrenPath()}?${query}`);
		blocks.push(...page.results);
		cursor = page.has_more ? page.next_cursor : null;
	} while (cursor);
	return blocks;
}

function textOf(block) {
	return block[block.type]?.rich_text?.map(part => part.plain_text ?? part.text?.content).join("");
}

function retainedId(before, after, oldText, newText = oldText) {
	const oldBlock = before.find(block => textOf(block) === oldText);
	const newBlock = after.find(block => textOf(block) === newText);
	return oldBlock && newBlock ? oldBlock.id === newBlock.id : null;
}

function summarizeMarkdown(response) {
	return {
		markdown: response.markdown,
		warnings: response.warnings ?? [],
		truncated: response.truncated,
		unknownBlockCount: response.unknown_block_ids?.length ?? 0,
	};
}

function imageUrls({markdown: content}) {
	return [...content.matchAll(/(?:!\[[^\]]*\]\(([^\s)]+)\)|<image\b[^>]*\bsource="([^"]+)")/g)]
		.map(match => new URL((match[1] ?? match[2]).replaceAll("&amp;", "&")));
}

async function probe(name, run) {
	try {
		results[name] = await run();
	} catch (error) {
		results[name] = {error: error.message};
		process.exitCode = 1;
	}
}

try {
	const source = await request("GET", `/data_sources/${dataSourceId}`);
	const title = Object.values(source.properties).find(property => property.type === "title");
	if (!title) throw new Error("Test data source has no title property");
	const page = await request("POST", "/pages", {
		parent: {type: "data_source_id", data_source_id: dataSourceId},
		properties: {[title.id]: {title: richText(`Round 2 API probe ${new Date().toISOString()}`)}},
		markdown,
		markdown_version: "v2",
	});
	pageId = page.id;

	await probe("markdownV2RoundTrip", async () => summarizeMarkdown(await readMarkdown()));

	await probe("updateContent", async () => {
		const before = await listBlocks();
		const response = await writeMarkdown("update_content", {content_updates: [
			{old_str: edited, new_str: updated},
			{old_str: "Probe marker that was never written.", new_str: "Must not appear."},
		]});
		const after = await listBlocks();
		return {
			...summarizeMarkdown(response),
			editedIdRetained: retainedId(before, after, edited, updated),
			unchangedIdRetained: retainedId(before, after, stable),
		};
	});

	await probe("replaceContent", async () => {
		const before = await listBlocks();
		const replacement = "Probe paragraph replaced.";
		const response = await writeMarkdown("replace_content", {new_str: `${replacement}\n\n${stable}`});
		const after = await listBlocks();
		return {
			...summarizeMarkdown(response),
			editedIdRetained: retainedId(before, after, updated, replacement),
			unchangedIdRetained: retainedId(before, after, stable),
		};
	});

	await probe("replaceContentEmpty", async () => {
		try {
			const response = await writeMarkdown("replace_content", {new_str: ""});
			return {accepted: true, ...summarizeMarkdown(response), blockTypes: (await listBlocks()).map(b => b.type)};
		} catch (error) {
			if (!(error instanceof NotionResponseError) || error.status !== 400 || error.code !== "validation_error") throw error;
			const response = await writeMarkdown("replace_content", {new_str: "<p />"});
			return {accepted: false, emptyError: error.message, minimal: summarizeMarkdown(response), blockTypes: (await listBlocks()).map(b => b.type)};
		}
	});

	await probe("patchCodeAndEquation", async () => {
		const {results: [code, equation]} = await append([
			{type: "code", code: {language: "javascript", rich_text: richText("const round = 1;")}},
			{type: "equation", equation: {expression: "x = 1"}},
		]);
		await probe("patchCode", async () => {
			const patched = await request("PATCH", `/blocks/${code.id}`, {code: {rich_text: richText("const round = 2;")}});
			const readback = await request("GET", `/blocks/${code.id}`);
			return {idRetained: patched.id === code.id && readback.id === code.id, contentChanged: textOf(readback) === "const round = 2;"};
		});
		await probe("patchEquation", async () => {
			const patched = await request("PATCH", `/blocks/${equation.id}`, {equation: {expression: "x = 2"}});
			const readback = await request("GET", `/blocks/${equation.id}`);
			return {idRetained: patched.id === equation.id && readback.id === equation.id, contentChanged: readback.equation?.expression === "x = 2"};
		});
		return {blocksAppended: true};
	});

	let uploadedImage;
	await probe("uploadAndSignedImageUrls", async () => {
		const filename = "round-2-probe.png";
		const mime = "image/png";
		const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
		const upload = await request("POST", "/file_uploads", {mode: "single_part", filename, content_type: mime});
		const form = new FormData();
		form.set("file", new Blob([pixel], {type: mime}), filename);
		await request("POST", `/file_uploads/${upload.id}/send`, form);
		const image = {type: "image", image: {type: "file_upload", file_upload: {id: upload.id}}};
		await append([image]);
		uploadedImage = image;
		const [first] = imageUrls(await readMarkdown());
		await delay(2_000);
		const [second] = imageUrls(await readMarkdown());
		return first && second ? {
			foundInBothReads: true,
			sameOrigin: first.origin === second.origin,
			samePath: first.pathname === second.pathname,
			sameQuery: first.search === second.search,
			hasQueryInBothReads: Boolean(first.search && second.search),
		} : {foundInBothReads: false};
	});

	if (uploadedImage) {
		await probe("reuseAttachedFileUpload", async () => {
			const before = await listBlocks();
			const {results: [newImage]} = await append([uploadedImage]);
			const after = await listBlocks();
			return {
				newImageIdConfirmed: !before.some(b => b.id === newImage.id) && after.some(b => b.id === newImage.id && b.type === "image"),
				imageCountBefore: before.filter(b => b.type === "image").length,
				imageCountAfter: after.filter(b => b.type === "image").length,
			};
		});
	}
} catch (error) {
	results.setupError = error.message;
	process.exitCode = 1;
} finally {
	if (pageId) {
		await probe("cleanup", async () => {
			const page = await request("PATCH", `/pages/${pageId}`, {in_trash: true});
			if (page.in_trash !== true) throw new Error("Notion did not confirm the test page was moved to the trash");
			return {inTrash: true};
		});
		if (results.cleanup?.error) console.error(`The temporary probe page still needs cleanup. Page ID: ${pageId}`);
	}
	console.log(JSON.stringify(results, null, 2));
}
