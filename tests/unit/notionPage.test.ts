import {describe, expect, it} from "vitest";
import {
	isExpectedDatabaseParent,
	isPageInTrash,
	notionIdsEqual,
	pageLastEditedTimeChanged,
	selectDataSourceId,
} from "../../src/upload/common/notionPage";

describe("notion page helpers", () => {
	it("compares IDs with or without UUID separators", () => {
		expect(
			notionIdsEqual(
				"d9824bdc-8445-4327-be8b-5b47500af6ce",
				"d9824bdc84454327be8b5b47500af6ce",
			),
		).toBe(true);
	});

	it("requires the selected 2026 data source when one is configured", () => {
		expect(
			isExpectedDatabaseParent(
				{type: "database_id", database_id: "database-id"},
				"database-id",
			),
		).toBe(true);
		expect(
			isExpectedDatabaseParent(
				{
					type: "data_source_id",
					data_source_id: "source-id",
					database_id: "database-id",
				},
				"database-id",
				"source-id",
			),
		).toBe(true);
		expect(
			isExpectedDatabaseParent(
				{
					type: "data_source_id",
					data_source_id: "other-source-id",
					database_id: "database-id",
				},
				"database-id",
				"source-id",
			),
		).toBe(false);
	});

	it("auto-selects only an unambiguous data source", () => {
		expect(selectDataSourceId([{id: "source-id"}])).toBe("source-id");
		expect(selectDataSourceId([{id: "source-id"}], "source-id")).toBe("source-id");
		expect(() => selectDataSourceId([{id: "source-id"}], "other-source")).toThrow(
			"does not belong",
		);
		expect(() => selectDataSourceId([{id: "one"}, {id: "two"}])).toThrow(
			"multiple data sources",
		);
	});

	it("uses the 2026 in_trash field", () => {
		expect(isPageInTrash({in_trash: true})).toBe(true);
		expect(isPageInTrash({in_trash: false})).toBe(false);
	});

	it("detects remote edits only when a baseline exists", () => {
		expect(pageLastEditedTimeChanged("before", "after")).toBe(true);
		expect(pageLastEditedTimeChanged(undefined, "after")).toBe(false);
		expect(pageLastEditedTimeChanged("same", "same")).toBe(false);
	});
});
