import {fileURLToPath} from "node:url";
import {checkRelease, prepareRelease, readMetadata} from "./scripts/release-metadata.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
if (args[0] === "--check") {
	if (args.length > 2) throw new Error("Usage: --check [tag]");
	const result = checkRelease(readMetadata(root), args[1]);
	console.log("Release metadata verified", result.tag);
} else {
	const tag = args[0] ?? (process.env.npm_lifecycle_event === "version" ? process.env.npm_package_version : undefined);
	if (!tag || args.length > 1) throw new Error("Supply one release version.");
	prepareRelease(root, tag);
	console.log("Prepared release metadata for", tag);
}
