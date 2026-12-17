import {readFile} from "node:fs/promises";
import builtins from "builtin-modules";

const bundle = await readFile(new URL("../main.js", import.meta.url), "utf8");
const nodeRequire = [...bundle.matchAll(/\brequire\(["']([^"']+)["']\)/g)]
	.find((match) => builtins.includes(match[1].replace(/^node:/, "")));
if (nodeRequire) {
	throw new Error(`Mobile-incompatible Node import remains in main.js: ${nodeRequire[0]}`);
}
