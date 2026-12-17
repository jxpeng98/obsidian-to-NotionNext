import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";

const number = "(?:0|[1-9][0-9]*)";
const core = number + "\\." + number + "\\." + number;
const versionPattern = new RegExp("^(" + core + ")(?:-(test|alpha|beta|rc)\\.(" + number + "))?$");

function parseVersion(value) {
	const match = typeof value === "string" && versionPattern.exec(value);
	if (!match) throw new Error("Expected x.y.z or x.y.z-rc.N (also alpha, beta or test).");
	const [, version, channel, revision] = match;
	const rank = ["test", "alpha", "beta", "rc", undefined].indexOf(channel);
	const order = [...version.split(".").map(Number), rank, Number(revision ?? 0)];
	if (!order.every(Number.isSafeInteger)) throw new Error("Version component too large.");
	return {version, channel, order};
}

function sections(changelog) {
	const headings = Array.from(changelog.matchAll(/^## (.+)$/gm));
	if (headings[0]?.[1] !== "Unreleased" || headings.filter(h => h[1] === "Unreleased").length !== 1 || !headings[1]) {
		throw new Error("Expected one leading Unreleased section and a previous release.");
	}
	const heading = /^(\S+) \((\d{4}-\d{2}-\d{2})\)$/.exec(headings[1][1]);
	if (!heading) throw new Error("Expected a dated release heading.");
	const [, tag, date] = heading;
	if (headings.filter(h => h[1].split(" ")[0] === tag).length !== 1) throw new Error("Duplicate release heading.");
	const start = headings[0].index;
	const pending = changelog.slice(start + headings[0][0].length, headings[1].index).trim();
	const end = headings[2]?.index ?? changelog.length;
	const notes = changelog.slice(headings[1].index + headings[1][0].length, end).trim();
	return {tag, date, pending, notes, start, end, current: headings[1].index};
}

export function readMetadata(root) {
	const read = name => readFileSync(join(root, name), "utf8");
	return {
		pkg: JSON.parse(read("package.json")),
		manifest: JSON.parse(read("manifest.json")),
		versions: JSON.parse(read("versions.json")),
		changelog: read("CHANGELOG.md").replace(/\r\n/g, "\n"),
	};
}

export function checkRelease({pkg, manifest, versions, changelog}, expectedTag) {
	const tag = expectedTag ?? pkg.version;
	const {version, channel} = parseVersion(tag);
	const section = sections(changelog);
	if (pkg.version !== tag || manifest.version !== version || section.tag !== tag) {
		throw new Error("Release tag, package, manifest or changelog mismatch.");
	}
	if (expectedTag !== undefined && /^\s*[-*] \S/m.test(section.pending)) {
		throw new Error("Move pending changes into the release notes before tagging.");
	}
	if (pkg.name !== "share-to-notionnext" || manifest.id !== pkg.name) throw new Error("Unexpected plugin ID.");
	if (parseVersion(manifest.minAppVersion).channel) throw new Error("Invalid minimum app version.");
	// Only published stable versions should be eligible for Obsidian fallback.
	if (channel ? Object.hasOwn(versions, version) : versions[version] !== manifest.minAppVersion) {
		throw new Error("Invalid stable version mapping.");
	}
	if (Object.keys(versions).some(key => parseVersion(key).channel)) throw new Error("Unexpected prerelease mapping.");
	if (!/^\s*[-*] \S/m.test(section.notes)) throw new Error("Missing release notes.");
	return {tag, date: section.date, prerelease: Boolean(channel), notes: section.notes};
}

export function prepareRelease(root, tag) {
	const next = parseVersion(tag);
	const metadata = readMetadata(root);
	const {pkg, manifest, versions, changelog} = metadata;
	const section = sections(changelog);
	const previous = parseVersion(section.tag);
	// The package-manager version hook runs after package.json has changed.
	if ((pkg.version !== section.tag && pkg.version !== tag) || manifest.version !== previous.version) {
		throw new Error("Resolve existing version mismatch before preparing a release.");
	}
	const difference = next.order.findIndex((value, i) => value !== previous.order[i]);
	if (difference < 0 || next.order[difference] < previous.order[difference] || Object.hasOwn(versions, next.version)) {
		throw new Error("Choose an unused, higher release version.");
	}
	const promote = previous.channel && previous.version === next.version;
	if (previous.channel && !promote) throw new Error("Finish the current prerelease series first.");
	const notes = [section.pending, promote && section.notes].filter(Boolean).join("\n\n");
	const date = new Date().toISOString().slice(0, 10);
	metadata.changelog = changelog.slice(0, section.start) + "## Unreleased\n\n## " + tag + " (" + date + ")\n\n"
		+ notes + "\n\n" + changelog.slice(promote ? section.end : section.current);
	pkg.version = tag;
	manifest.version = next.version;
	if (!next.channel) versions[next.version] = manifest.minAppVersion;
	checkRelease(metadata, tag);

	// Validate the entire change before writing. Restore previous contents on a failed write.
	const files = {
		"package.json": JSON.stringify(pkg, null, 2) + "\n",
		"manifest.json": JSON.stringify(manifest, null, "\t") + "\n",
		...(!next.channel ? {"versions.json": JSON.stringify(versions, null, "\t") + "\n"} : {}),
		"CHANGELOG.md": metadata.changelog,
	};
	const originals = new Map();
	try {
		for (const [name, content] of Object.entries(files)) {
			const path = join(root, name);
			const original = readFileSync(path, "utf8");
			if (content === original) continue;
			writeFileSync(path, content);
			originals.set(path, original);
		}
	} catch (error) {
		for (const [path, original] of originals) writeFileSync(path, original);
		throw error;
	}
}
