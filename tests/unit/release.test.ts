import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {execFileSync} from "node:child_process";
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {checkRelease, prepareRelease, readMetadata} from "../../scripts/release-metadata.mjs";

const name = "share-to-notionnext";
let root: string;
function save(file: string, content: string) {
	writeFileSync(join(root, file), content);
}
function verify(tag?: string) {
	return checkRelease(readMetadata(root), tag);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "plugin-version-"));
	save("package.json", JSON.stringify({name, version: "2.8.4"}));
	save("manifest.json", JSON.stringify({id: name, version: "2.8.4", minAppVersion: "1.5.7"}));
	save("versions.json", JSON.stringify({"2.8.4": "0.0.1"}));
	save("CHANGELOG.md", "# Changes\n\n## Unreleased\n\n- New work\n\n## 2.8.4 (2026-03-04)\n\n- Old work\n");
});
afterEach(() => rmSync(root, {recursive: true, force: true}));

describe("release preparation", () => {
	it("keeps candidates out of stable fallback and promotes all changes exactly once", () => {
		prepareRelease(root, "2.9.0-rc.1");
		expect(verify("2.9.0-rc.1")).toMatchObject({prerelease: true, notes: "- New work"});
		expect(readMetadata(root).manifest.version).toBe("2.9.0");
		expect(readMetadata(root).versions).toEqual({"2.8.4": "0.0.1"});
		expect(() => verify("2.9.0")).toThrow(/mismatch/);
		save("CHANGELOG.md", readMetadata(root).changelog.replace("## Unreleased", "## Unreleased\n\n- Another fix"));
		expect(() => verify("2.9.0-rc.1")).toThrow(/pending/);
		prepareRelease(root, "2.9.0-rc.2");
		expect(() => prepareRelease(root, "2.9.0-rc.1")).toThrow();
		prepareRelease(root, "2.9.0");
		expect(verify("2.9.0")).toMatchObject({prerelease: false, notes: "- Another fix\n\n- New work"});
		expect(readMetadata(root).versions).toEqual({"2.8.4": "0.0.1", "2.9.0": "1.5.7"});
		expect(readMetadata(root).changelog).toContain("- Old work");
		expect(() => verify("2.9.0-rc.2")).toThrow(/mismatch/);
	});

	it.each(["", "v2.9.0", "02.9.0", "2.8.4", "2.8.3", "2.9.0-rc", "2.9.0/other"])(
		"rejects %s before modifying any metadata", tag => {
			const before = readMetadata(root);
			expect(() => prepareRelease(root, tag)).toThrow();
			expect(readMetadata(root)).toEqual(before);
		},
	);

	it("rejects a missing changelog section, empty notes and a tag/manifest mismatch", () => {
		const {changelog} = readMetadata(root);
		for (const invalid of [changelog.replace("Unreleased", "Missing"), changelog.replace("- New work", "")]) {
			save("CHANGELOG.md", invalid);
			expect(() => prepareRelease(root, "2.9.0")).toThrow();
			expect(readMetadata(root).pkg.version).toBe("2.8.4");
		}
		save("CHANGELOG.md", changelog);
		prepareRelease(root, "2.9.0");
		save("versions.json", "{}");
		expect(() => verify()).toThrow(/mapping/);
		save("manifest.json", JSON.stringify({id: name, version: "2.8.4"}));
		expect(() => verify()).toThrow(/mismatch/);
	});

	it("supports the version hook when the package manager already changed package.json", () => {
		save("package.json", JSON.stringify({name, version: "2.10.0"}));
		prepareRelease(root, "2.10.0");
		expect(verify("2.10.0").notes).toBe("- New work");
	});

	it("builds the same ZIP in different time zones and excludes local settings", () => {
		mkdirSync(join(root, "scripts"));
		for (const file of ["scripts/package-release.mjs", "scripts/release-metadata.mjs"]) {
			copyFileSync(file, join(root, file));
		}
		save("main.js", "module.exports = {};");
		save("obsidian_template.md", "# Template");
		save("data.json", "LOCAL_ONLY");
		prepareRelease(root, "2.9.0-rc.1");
		const archive = join(root, "local-data/releases/2.9.0-rc.1/share-to-notionnext-2.9.0-rc.1.zip");
		const build = (TZ: string) => {
			execFileSync(process.execPath, ["scripts/package-release.mjs", "2.9.0-rc.1"], {
				cwd: root, env: {...process.env, TZ},
			});
			return readFileSync(archive);
		};
		expect(build("America/Los_Angeles")).toEqual(build("Asia/Tokyo"));
		expect(execFileSync("unzip", ["-Z1", archive], {encoding: "utf8"}).trim().split("\n")).toEqual([
			name + "/main.js", name + "/manifest.json",
		]);
	}, 30_000);

	it("routes both legacy entry points through local preparation without requiring a git repository", () => {
		mkdirSync(join(root, "scripts"));
		for (const file of ["scripts/release-metadata.mjs", "release.sh", "version-bump.mjs", "update-version.js"]) {
			copyFileSync(file, join(root, file));
		}
		save("package.json", JSON.stringify({name, version: "2.8.4", type: "module"}));
		save(".env", "LOCAL_ONLY=synthetic");
		execFileSync(process.execPath, [join(root, "update-version.js"), "2.9.0-rc.1"], {cwd: root});
		expect(verify().prerelease).toBe(true);
		execFileSync("sh", [join(root, "release.sh"), "2.9.0"], {cwd: root});
		expect(verify().prerelease).toBe(false);
		expect(readFileSync(join(root, ".env"), "utf8")).toBe("LOCAL_ONLY=synthetic");
	}, 30_000);
});
