import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {checkRelease, readMetadata} from "./release-metadata.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
if (process.argv.length > 3) throw new Error("Expected at most one release tag.");
const metadata = readMetadata(root);
const {tag, date, prerelease, notes} = checkRelease(metadata, process.argv[2]);
const id = metadata.manifest.id;
const zip = id + "-" + tag + ".zip";
const output = join(root, "local-data", "releases", tag);
const temp = mkdtempSync(join(tmpdir(), "notionnext-release-"));
try {
	// A fresh staging directory prevents zip from retaining obsolete entries.
	mkdirSync(join(temp, id));
	const plugin = ["main.js", "manifest.json"];
	// ZIP stores local timestamps even with -X. Use the release date in UTC
	// so identical inputs can be verified across repeat builds.
	const timestamp = new Date(date + "T00:00:00Z");
	for (const name of plugin) {
		const staged = join(temp, id, name);
		copyFileSync(join(root, name), staged);
		chmodSync(staged, 0o644);
		utimesSync(staged, timestamp, timestamp);
	}
	execFileSync("zip", ["-q", "-X", zip, ...plugin.map(name => id + "/" + name)], {
		cwd: temp, env: {...process.env, TZ: "UTC", ZIPOPT: ""},
	});
	execFileSync("unzip", ["-tq", zip], {cwd: temp});
	mkdirSync(output, {recursive: true});
	for (const name of plugin) copyFileSync(join(temp, id, name), join(output, name));
	copyFileSync(join(root, "obsidian_template.md"), join(output, "template.md"));
	copyFileSync(join(temp, zip), join(output, zip));
	const title = prerelease ? "Prerelease " + tag + " for testing only.\n\n" : "";
	writeFileSync(join(output, "release-notes.md"), title + notes + "\n");
	const hashes = [zip, ...plugin, "template.md"].map(name =>
		createHash("sha256").update(readFileSync(join(output, name))).digest("hex") + "  " + name);
	writeFileSync(join(output, "SHA256SUMS"), hashes.join("\n") + "\n");
	console.log("Verified release files in", output);
} finally {
	rmSync(temp, {recursive: true, force: true});
}
