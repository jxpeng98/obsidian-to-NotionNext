import {describe, expect, it, vi} from "vitest";
import {TFile} from "obsidian";
import {AttachmentProcessor, prepareAttachmentBlocks} from "../../src/upload/common/AttachmentProcessor";
import {AttachmentUploader} from "../../src/upload/common/AttachmentUploader";
import {AttachmentWrites} from "../../src/upload/common/AttachmentWrites";
import {makePayload} from "./helpers";

function fixtures() {
	const image = Object.assign(new TFile(), {path: "Notes/image.png", name: "image.png", extension: "png", stat: {size: 100, mtime: 123}});
	const source = Object.assign(new TFile(), {path: "Notes/A.md", name: "A.md", extension: "md", stat: {size: 10}});
	const plugin = {
		app: {metadataCache: {getFirstLinkpathDest: () => image}, vault: {readBinary: async ()=>new ArrayBuffer(100), getAbstractFileByPath: () => image}},
		getAttachmentUploadId: vi.fn(() => undefined),
		confirmAttachmentUploads: vi.fn(),
	} as any;
	return {image, source, plugin};
}

describe("attachment processing", () => {
	it("resolves stable placeholders and records changed fingerprints without uploading", () => {
		const {image, source, plugin} = fixtures();
		const upload = vi.spyOn(AttachmentUploader.prototype, "uploadFile");
		const processor = new AttachmentProcessor(plugin);
		const input = "![[image.png]]\n\n[File link](image.png)\n\n`![[image.png]]`";
		const first = processor.prepareContent(input, source);
		image.stat.mtime++;
		const second = processor.prepareContent(input, source);
		expect(first.content).toBe(second.content);
		expect(first.content).toContain("`![[image.png]]`");
		expect(Object.values(first.assetSources).map(info => info.mtime)).toEqual([123, 123]);
		expect(Object.values(second.assetSources).map(info => info.mtime)).toEqual([124, 124]);
		expect(upload).not.toHaveBeenCalled();

		const {blocks} = makePayload(first.content);
		prepareAttachmentBlocks(blocks, first.assetSources);
		expect(blocks.map(block => block.type)).toEqual(["image", "file", "paragraph"]);
	});

	it("leaves attachments inside fenced code alone", () => {
		const {source, plugin} = fixtures();
		const input = "~~~md\n![[image.png]]\n~~~\n\n" + "```md\n![[image.png]]";
		expect(new AttachmentProcessor(plugin).prepareContent(input, source)).toEqual({content: input, assetSources: {}});
	});

	it("stops before sending a block or saving a cache entry when its file upload fails", async () => {
		const {source, plugin} = fixtures();
		vi.spyOn(AttachmentUploader.prototype, "uploadFile").mockRejectedValue(new Error("upload rejected"));
		const prepared = new AttachmentProcessor(plugin).prepareContent("![[image.png]]", source);
		const {blocks} = makePayload(prepared.content);
		const writes = new AttachmentWrites(plugin, {databaseID: "database"} as any, prepared.assetSources);
		const send = vi.fn();
		await expect(writes.write(blocks, send, () => true)).rejects.toThrow("Notes/image.png: upload rejected");
		expect(send).not.toHaveBeenCalled();
		expect(plugin.confirmAttachmentUploads).not.toHaveBeenCalled();
	});
});
