import {it, vi, expect} from "vitest";
import {SettingModal} from "../../src/ui/settingModal";
import {createHarness, DATA_SOURCE_ID, DATABASE_ID, response} from "./harness";
import {requestUrl} from "../mocks/obsidian";
import {i18nConfig as t} from "../../src/lang/I18n";

const controls = vi.hoisted(() => new Map<string, (value?: string) => unknown>());

vi.mock("obsidian", async (original) => {
	const mod = await original<typeof import("obsidian")>();
	class Element {
		createDiv() {
			return new Element();
		}
		setText() {}
		empty() {}
	}
	class Setting {
		inputEl = {};
		label = "";
		setName(name: string) {
			this.label = name;
			return this;
		}
		setButtonText(name: string) {
			return this.setName(name);
		}
		setValue() {
			return this;
		}
		setDesc() {
			return this;
		}
		setPlaceholder() {
			return this;
		}
		setDisabled() {
			return this;
		}
		setIcon() {
			return this;
		}
		setTooltip() {
			return this;
		}
		setCta() {
			return this;
		}
		addOptions() {
			return this;
		}
		addOption() {
			return this;
		}
		addButton(fn: (control: Setting) => void) {
			fn(this);
			return this;
		}
		addText = this.addButton;
		addDropdown = this.addButton;
		addExtraButton = this.addButton;
		addToggle = this.addButton;
		onClick(fn: () => unknown) {
			controls.set(this.label, fn);
			return this;
		}
		onChange(fn: (value?: string) => unknown) {
			controls.set(this.label, fn);
			return this;
		}
	}
	return {
		...mod,
		Setting,
		Modal: class {
			contentEl = new Element();
			titleEl = new Element();
			close() {}
		},
	};
});

it("requires an explicit choice for multiple sources and commits mapped properties only on Save", async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	const h = await createHarness();
	try {
		Object.assign(h.database, {format: "custom", dataSourceID: ""});
		const display = vi.fn();
		vi.spyOn(h.plugin.commands, "updateCommand").mockResolvedValue(undefined);
		const modal = new SettingModal(h.plugin.app, h.plugin, {display} as any, h.database);
		modal.onOpen();
		requestUrl.mockImplementation(async ({url}) => {
			if (url.endsWith(DATABASE_ID))
				return response({
					id: DATABASE_ID,
					data_sources: [
						{id: DATA_SOURCE_ID, name: "Chosen"},
						{id: DATABASE_ID, name: "Other"},
					],
				});
			if (url.endsWith(DATA_SOURCE_ID))
				return response({
					id: DATA_SOURCE_ID,
					parent: {database_id: DATABASE_ID},
					properties: {
						Name: {type: "title", id: "title"},
						Info: {type: "rich_text", id: "info"},
						Created: {type: "created_by", id: "created_by"},
					},
				});
			throw new Error("Unexpected URL");
		});
		await controls.get(t.SchemaRead)!();
		expect(requestUrl).toHaveBeenCalledTimes(1);
		controls.get(t.SchemaSource)!(DATA_SOURCE_ID);
		await controls.get(t.SchemaRead)!();
		expect(h.database.schema).toBeUndefined();
		expect(h.database.customProperties).toHaveLength(0);
		await controls.get(t.Save)!();
		expect(display).toHaveBeenCalledOnce();
		await h.plugin.loadSettings();
		const saved = h.plugin.settings.databaseDetails.notes;
		expect(saved.dataSourceID).toBe(DATA_SOURCE_ID);
		expect(saved.schema?.fields.map((f) => f.id)).toEqual(["title", "info"]);
		expect(saved.customProperties.map((f) => f.customName)).toEqual(["Name", "Info"]);
		expect(requestUrl.mock.calls.every(([options]) => options.method === "GET")).toBe(true);
	} finally {
		h.plugin.onunload();
	}
});
