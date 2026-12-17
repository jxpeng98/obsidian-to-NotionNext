import base from "../vitest.config";

// Only run the isolated, explicitly selected live probe. The standard suite blocks all fetches.
export default {
	...base,
	test: {
		...base.test,
		setupFiles: [],
		include: [
			process.env.NOTION_SCHEMA_ONLY === "1"
				? "scripts/verify-schema-live.mjs"
				: process.env.NOTION_PHASE_TWO_LIVE === "1"
					? "scripts/verify-phase-two-live.mjs"
					: "scripts/verify-sync-live.mjs",
		],
	},
};
