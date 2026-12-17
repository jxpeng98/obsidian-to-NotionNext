export function stripCodeAnnotationsDeep(blocks: any[]): void {
	blocks.forEach((block: any) => {
		if (block?.type === "code" && Array.isArray(block?.code?.rich_text)) {
			block.code.rich_text.forEach((item: any) => {
				if (item?.type === "text" && item.annotations) {
					delete item.annotations;
				}
			});
		}

		const children = block?.[block?.type]?.children;
		if (Array.isArray(children)) {
			stripCodeAnnotationsDeep(children);
		}
	});
}
