import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

const root = new URL("../", import.meta.url);
const steps = [
	["Unit and integration tests", "node_modules/vitest/vitest.mjs", "run"],
	["TypeScript", "node_modules/typescript/bin/tsc", "--noEmit", "--skipLibCheck"],
	["Production bundle", "esbuild.config.mjs", "production"],
	["Mobile compatibility", "scripts/check-mobile-bundle.mjs"],
];

for (const [label, entry, ...args] of steps) {
	console.log(`\n[local test] ${label}`);
	const result = spawnSync(process.execPath, [fileURLToPath(new URL(entry, root)), ...args], {
		cwd: fileURLToPath(root), stdio: "inherit",
	});
	if (result.error) console.error(result.error.message);
	if (result.status !== 0) process.exit(result.status ?? 1);
}

console.log("\nLocal tests and production build passed.");
