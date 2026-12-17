import {defineConfig} from "vitest/config";
import {fileURLToPath} from "node:url";

export default defineConfig({
	resolve: {
		alias: {
			obsidian: fileURLToPath(new URL("./tests/mocks/obsidian.ts", import.meta.url)),
			src: fileURLToPath(new URL("./src", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		setupFiles: ["./tests/setup.ts"],
		server: {
			deps: {
				inline: ["@jxpeng98/martian"],
			},
		},
	},
});
