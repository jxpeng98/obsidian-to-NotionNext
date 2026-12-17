# Incremental Block Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement real incremental upload for Obsidian-to-Notion sync: preserve the existing Notion page and update only changed blocks where the Notion API allows it, instead of deleting/recreating the page or clearing all content on every sync.

**Architecture:** Keep the current upload commands and page property builders, but replace the content-update path with a sync pipeline. The pipeline converts Markdown through martian's sync document API, compares it with stored Notion block mappings, applies block-level operations, and persists the new mapping after a successful sync. When mapping is missing or unsupported block types make a precise update unsafe, use a controlled page-preserving replace fallback (`erase_content + append`) and rebuild the mapping.

**Tech Stack:** TypeScript, Obsidian plugin APIs, Notion REST API, `@jxpeng98/martian@^1.3.2-beta.4`, `pnpm`, `vitest` for unit tests.

---

## Target Behavior

- First upload still creates a Notion page and writes `NotionID-{abName}` / `link-{abName}` to frontmatter.
- Later uploads with `incrementalSync: true` and an existing `NotionID-{abName}` update the same page ID.
- `general`, `custom`, and `next` formats all preserve the page when incremental sync is enabled. If NotionNext must keep delete/recreate for a separate publishing reason, that behavior should be controlled by an explicit setting and documented in the UI.
- The common path must not call `deletePage()` and must not call `erase_content` on every update.
- `erase_content` is allowed only as a recovery fallback: missing mapping, invalid mapping, unsupported reorder, or Notion API conflict that cannot be repaired safely.
- martian sync metadata (`syncKey`, `order`, `path`, `contentHash`, `subtreeHash`) is the canonical local identity model.
- Persist `syncKey -> Notion block id` mappings per Notion page, not in markdown frontmatter.
- Do not overwrite unrelated user edits in plugin settings.

## File Map

- Modify: `package.json`
  - Add `test` and `test:unit` scripts.
  - Add `vitest` as a dev dependency.
- Modify: `src/ui/settingTabs.ts`
  - Add persistent sync state type to plugin settings.
  - Add optional `dataSourceID` to `DatabaseDetails` if the project keeps `Notion-Version: 2025-09-03`.
- Modify: `src/main.ts`
  - Initialize and validate `syncState`.
  - Add helper methods to read/write sync state safely.
- Modify: `src/upload/Upload2Notion.ts`
  - Use a new sync payload builder.
  - Call the block sync service for create/update paths when `incrementalSync` is enabled.
  - Keep legacy full-create/full-replace path behind disabled incremental sync.
- Modify: `src/upload/common/UploadBase.ts`
  - Expose Notion request helpers needed by sync code through protected methods or a small injected client.
  - Add page-content clear fallback and block API wrappers.
- Create: `src/upload/sync/types.ts`
  - Shared types for sync documents, stored mappings, operations, and Notion request results.
- Create: `src/upload/sync/MarkdownSyncPayload.ts`
  - Converts Obsidian markdown into martian sync document + render blocks after attachment processing.
- Create: `src/upload/sync/SyncStateStore.ts`
  - Pure helpers for state keys, migration, validation, and immutable updates.
- Create: `src/upload/sync/BlockDiff.ts`
  - Pure diff from previous mapping + current martian document to block operations.
- Create: `src/upload/sync/NotionBlockClient.ts`
  - Thin wrapper over Notion block/page endpoints.
- Create: `src/upload/sync/BlockSyncService.ts`
  - Applies diff operations, handles fallbacks, and returns updated state.
- Create: `tests/upload/sync/BlockDiff.test.ts`
- Create: `tests/upload/sync/SyncStateStore.test.ts`
- Create: `tests/upload/sync/MarkdownSyncPayload.test.ts`
- Create: `tests/upload/sync/BlockSyncService.test.ts`

---

## Task 1: Add Unit Test Harness

**Files:**
- Modify: `package.json`
- Create: `tests/setup.ts`

- [ ] **Step 1: Add test scripts and Vitest dependency**

Edit `package.json` so scripts include:

```json
{
  "scripts": {
    "dev": "node esbuild.config.mjs",
    "build": "tsc -noEmit -skipLibCheck && node esbuild.config.mjs production",
    "test": "vitest run",
    "test:unit": "vitest run tests/upload/sync",
    "version": "node version-bump.mjs && git add manifest.json versions.json CHANGELOG.md"
  },
  "devDependencies": {
    "vitest": "^3.2.4"
  }
}
```

Run:

```bash
pnpm install
```

Expected: `pnpm-lock.yaml` updates and `pnpm test` is available.

- [ ] **Step 2: Create the Obsidian test shim**

Create `tests/setup.ts`:

```ts
import { vi } from "vitest";

vi.mock("obsidian", () => ({
  Notice: class Notice {
    message: string;
    timeout?: number;
    noticeEl = { style: {} };

    constructor(message: string, timeout?: number) {
      this.message = message;
      this.timeout = timeout;
    }
  },
  normalizePath: (path: string) => path.replace(/\\/g, "/"),
  requestUrl: vi.fn(),
  TFile: class TFile {
    path: string;
    name: string;
    basename: string;
    extension: string;

    constructor(path = "note.md") {
      this.path = path;
      this.name = path.split("/").pop() ?? path;
      this.basename = this.name.replace(/\.[^.]+$/, "");
      this.extension = this.name.includes(".") ? this.name.split(".").pop() ?? "" : "";
    }
  },
}));
```

- [ ] **Step 3: Add Vitest config**

Create `vitest.config.ts`:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["tests/setup.ts"],
    include: ["tests/**/*.test.ts"],
  },
  resolve: {
    alias: {
      src: "./src",
    },
  },
});
```

- [ ] **Step 4: Verify test harness**

Run:

```bash
pnpm test
```

Expected: Vitest starts and reports no tests or all existing tests pass.

- [ ] **Step 5: Commit**

```bash
git add package.json pnpm-lock.yaml vitest.config.ts tests/setup.ts
git commit -m "test: add unit test harness"
```

---

## Task 2: Define Sync Types and State Store

**Files:**
- Create: `src/upload/sync/types.ts`
- Create: `src/upload/sync/SyncStateStore.ts`
- Create: `tests/upload/sync/SyncStateStore.test.ts`
- Modify: `src/ui/settingTabs.ts`
- Modify: `src/main.ts`

- [ ] **Step 1: Write state-store tests first**

Create `tests/upload/sync/SyncStateStore.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  buildSyncStateKey,
  emptyIncrementalSyncState,
  getPageSyncState,
  setPageSyncState,
} from "../../../src/upload/sync/SyncStateStore";
import type { PageSyncState } from "../../../src/upload/sync/types";

describe("SyncStateStore", () => {
  it("keys state by page id and database short name", () => {
    expect(buildSyncStateKey("db", "page-1")).toBe("db:page-1");
  });

  it("returns undefined when no state exists", () => {
    expect(getPageSyncState(emptyIncrementalSyncState(), "db", "page-1")).toBeUndefined();
  });

  it("stores page sync state immutably", () => {
    const state = emptyIncrementalSyncState();
    const pageState: PageSyncState = {
      version: 1,
      pageId: "page-1",
      databaseAbName: "db",
      filePath: "Notes/A.md",
      rootKeys: ["heading:intro"],
      nodes: {
        "heading:intro": {
          syncKey: "heading:intro",
          blockId: "block-1",
          nodeType: "heading",
          parentKey: undefined,
          childKeys: [],
          order: 0,
          path: [0],
          contentHash: "h1",
          subtreeHash: "s1",
        },
      },
      updatedAt: "2026-04-30T00:00:00.000Z",
    };

    const next = setPageSyncState(state, pageState);
    expect(next).not.toBe(state);
    expect(getPageSyncState(next, "db", "page-1")).toEqual(pageState);
  });
});
```

Run:

```bash
pnpm test:unit tests/upload/sync/SyncStateStore.test.ts
```

Expected: FAIL because `SyncStateStore` does not exist.

- [ ] **Step 2: Create sync type definitions**

Create `src/upload/sync/types.ts`:

```ts
import type { SyncDocument, SyncFlatNode } from "@jxpeng98/martian";

export interface SyncBlockRecord {
  syncKey: string;
  blockId: string;
  nodeType: SyncFlatNode["nodeType"];
  parentKey?: string;
  childKeys: string[];
  order: number;
  path: number[];
  contentHash: string;
  subtreeHash: string;
}

export interface PageSyncState {
  version: 1;
  pageId: string;
  databaseAbName: string;
  filePath: string;
  rootKeys: string[];
  nodes: Record<string, SyncBlockRecord>;
  updatedAt: string;
}

export interface IncrementalSyncState {
  version: 1;
  pages: Record<string, PageSyncState>;
}

export interface MarkdownSyncPayload {
  content: string;
  blocks: any[];
  sync: SyncDocument;
  rootKeys: string[];
}

export type BlockOperation =
  | { type: "keep"; syncKey: string; blockId: string }
  | { type: "patch"; syncKey: string; blockId: string; block: any }
  | { type: "delete"; syncKey: string; blockId: string }
  | { type: "append"; syncKey: string; parentKey?: string; afterKey?: string; block: any }
  | { type: "replace"; syncKey: string; blockId: string; parentKey?: string; afterKey?: string; block: any };

export interface BlockDiffResult {
  operations: BlockOperation[];
  requiresFullReplace: boolean;
  reason?: string;
}
```

- [ ] **Step 3: Implement the state store**

Create `src/upload/sync/SyncStateStore.ts`:

```ts
import type { IncrementalSyncState, PageSyncState } from "./types";

export function emptyIncrementalSyncState(): IncrementalSyncState {
  return { version: 1, pages: {} };
}

export function buildSyncStateKey(databaseAbName: string, pageId: string): string {
  return `${databaseAbName}:${pageId}`;
}

export function normalizeIncrementalSyncState(value: unknown): IncrementalSyncState {
  if (!value || typeof value !== "object") {
    return emptyIncrementalSyncState();
  }

  const state = value as Partial<IncrementalSyncState>;
  if (state.version !== 1 || !state.pages || typeof state.pages !== "object") {
    return emptyIncrementalSyncState();
  }

  return {
    version: 1,
    pages: { ...state.pages },
  };
}

export function getPageSyncState(
  state: IncrementalSyncState,
  databaseAbName: string,
  pageId: string,
): PageSyncState | undefined {
  return state.pages[buildSyncStateKey(databaseAbName, pageId)];
}

export function setPageSyncState(
  state: IncrementalSyncState,
  pageState: PageSyncState,
): IncrementalSyncState {
  return {
    version: 1,
    pages: {
      ...state.pages,
      [buildSyncStateKey(pageState.databaseAbName, pageState.pageId)]: pageState,
    },
  };
}
```

- [ ] **Step 4: Add state to settings**

In `src/ui/settingTabs.ts`, add this import:

```ts
import type { IncrementalSyncState } from "src/upload/sync/types";
```

Add this property to `PluginSettings`:

```ts
syncState: IncrementalSyncState;
```

Add this field to `DEFAULT_SETTINGS`:

```ts
syncState: {
  version: 1,
  pages: {},
},
```

- [ ] **Step 5: Normalize state in plugin settings**

In `src/main.ts`, import:

```ts
import {
    getPageSyncState,
    normalizeIncrementalSyncState,
    setPageSyncState,
} from "src/upload/sync/SyncStateStore";
import type { PageSyncState } from "src/upload/sync/types";
```

In `loadSettings()` after merging defaults, add:

```ts
this.settings.syncState = normalizeIncrementalSyncState(this.settings.syncState);
```

Add methods to `ObsidianSyncNotionPlugin`:

```ts
getPageSyncState(databaseAbName: string, pageId: string) {
    return getPageSyncState(this.settings.syncState, databaseAbName, pageId);
}

async setPageSyncState(pageState: PageSyncState) {
    this.settings.syncState = setPageSyncState(this.settings.syncState, pageState);
    await this.saveSettings();
}
```

- [ ] **Step 6: Run tests and build**

Run:

```bash
pnpm test:unit tests/upload/sync/SyncStateStore.test.ts
pnpm run build
```

Expected: both commands exit 0.

- [ ] **Step 7: Commit**

```bash
git add src/upload/sync/types.ts src/upload/sync/SyncStateStore.ts tests/upload/sync/SyncStateStore.test.ts src/ui/settingTabs.ts src/main.ts
git commit -m "feat: add incremental sync state store"
```

---

## Task 3: Build Martian Sync Payload Adapter

**Files:**
- Create: `src/upload/sync/MarkdownSyncPayload.ts`
- Create: `tests/upload/sync/MarkdownSyncPayload.test.ts`
- Modify: `src/upload/Upload2Notion.ts`

- [ ] **Step 1: Write sync payload tests**

Create `tests/upload/sync/MarkdownSyncPayload.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { buildMarkdownSyncPayload } from "../../../src/upload/sync/MarkdownSyncPayload";

describe("buildMarkdownSyncPayload", () => {
  it("strips frontmatter and exposes martian sync keys", async () => {
    const payload = await buildMarkdownSyncPayload({
      markdown: "---\ntags: [a]\n---\n# Title\n\nBody",
      processAttachments: async (content) => ({
        content,
        imageUrlToUploadId: {},
        filePlaceholderToUpload: {},
      }),
      renderOptions: { notionLimits: { truncate: false } },
    });

    expect(payload.content).toContain("# Title");
    expect(payload.content).not.toContain("tags:");
    expect(payload.blocks.length).toBeGreaterThan(0);
    expect(payload.sync.flat.length).toBeGreaterThan(0);
    expect(payload.sync.flat[0].syncKey).toEqual(expect.any(String));
    expect(payload.rootKeys).toEqual(payload.sync.root.map((node) => node.syncKey));
  });

  it("uses processed attachment content before martian conversion", async () => {
    const payload = await buildMarkdownSyncPayload({
      markdown: "# Title\n\n![[local.png]]",
      processAttachments: async () => ({
        content: "# Title\n\n![local](https://example.com/local.png)",
        imageUrlToUploadId: {},
        filePlaceholderToUpload: {},
      }),
      renderOptions: { strictImageUrls: true, notionLimits: { truncate: false } },
    });

    expect(JSON.stringify(payload.blocks)).toContain("https://example.com/local.png");
  });
});
```

Run:

```bash
pnpm test:unit tests/upload/sync/MarkdownSyncPayload.test.ts
```

Expected: FAIL because `MarkdownSyncPayload` does not exist.

- [ ] **Step 2: Implement payload builder**

Create `src/upload/sync/MarkdownSyncPayload.ts`:

```ts
import { markdownToBlocksWithSync } from "@jxpeng98/martian";
import * as yamlFrontMatter from "yaml-front-matter";
import { applyBlockRewrites } from "../common/AttachmentProcessor";
import type { MarkdownSyncPayload } from "./types";

interface AttachmentProcessResult {
  content: string;
  imageUrlToUploadId: Record<string, string>;
  filePlaceholderToUpload: Record<string, { id: string; name: string }>;
}

export interface BuildMarkdownSyncPayloadParams {
  markdown: string;
  processAttachments: (content: string) => Promise<AttachmentProcessResult>;
  renderOptions: Record<string, unknown>;
}

export async function buildMarkdownSyncPayload(
  params: BuildMarkdownSyncPayloadParams,
): Promise<MarkdownSyncPayload> {
  const yamlContent: any = yamlFrontMatter.loadFront(params.markdown);
  const rawContent: string = yamlContent.__content ?? "";
  const attachmentResult = await params.processAttachments(rawContent);

  const { blocks, sync } = markdownToBlocksWithSync(attachmentResult.content, {
    ...params.renderOptions,
    sync: {
      includeSourceRange: true,
      keyStrategy: "semantic-with-position",
    },
  });

  if (
    Object.keys(attachmentResult.imageUrlToUploadId).length > 0 ||
    Object.keys(attachmentResult.filePlaceholderToUpload).length > 0
  ) {
    applyBlockRewrites(blocks, {
      imageUrlToUploadId: attachmentResult.imageUrlToUploadId,
      filePlaceholderToUpload: attachmentResult.filePlaceholderToUpload,
    });
  }

  return {
    content: attachmentResult.content,
    blocks,
    sync,
    rootKeys: sync.root.map((node) => node.syncKey),
  };
}
```

- [ ] **Step 3: Preserve rich text splitting**

Move `splitRichTextParagraphs()` and `chunkArray()` out of `src/upload/Upload2Notion.ts` into `src/upload/sync/MarkdownSyncPayload.ts`:

```ts
import { LIMITS, paragraph } from "@jxpeng98/martian";

export function splitRichTextParagraphs(blocks: any[]): void {
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    if (
      block?.type === "paragraph" &&
      Array.isArray(block?.paragraph?.rich_text) &&
      block.paragraph.rich_text.length > LIMITS.RICH_TEXT_ARRAYS
    ) {
      const paragraphChunks = chunkArray<any>(block.paragraph.rich_text, LIMITS.RICH_TEXT_ARRAYS);
      const newParagraphBlocks = paragraphChunks.map((chunk) => paragraph(chunk));
      blocks.splice(index, 1, ...newParagraphBlocks);
      index += newParagraphBlocks.length - 1;
      continue;
    }

    const children = block?.[block?.type]?.children;
    if (Array.isArray(children) && children.length > 0) {
      splitRichTextParagraphs(children);
    }
  }
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    result.push(items.slice(i, i + size));
  }
  return result;
}
```

Call `splitRichTextParagraphs(blocks)` before returning from `buildMarkdownSyncPayload()`.

- [ ] **Step 4: Run adapter tests and build**

Run:

```bash
pnpm test:unit tests/upload/sync/MarkdownSyncPayload.test.ts
pnpm run build
```

Expected: both commands exit 0.

- [ ] **Step 5: Commit**

```bash
git add src/upload/sync/MarkdownSyncPayload.ts tests/upload/sync/MarkdownSyncPayload.test.ts src/upload/Upload2Notion.ts
git commit -m "feat: build martian sync payloads"
```

---

## Task 4: Implement Pure Block Diff

**Files:**
- Create: `src/upload/sync/BlockDiff.ts`
- Create: `tests/upload/sync/BlockDiff.test.ts`

- [ ] **Step 1: Write diff tests**

Create `tests/upload/sync/BlockDiff.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { diffBlocks } from "../../../src/upload/sync/BlockDiff";
import type { PageSyncState } from "../../../src/upload/sync/types";

const previous: PageSyncState = {
  version: 1,
  pageId: "page-1",
  databaseAbName: "db",
  filePath: "note.md",
  rootKeys: ["a", "b"],
  nodes: {
    a: {
      syncKey: "a",
      blockId: "block-a",
      nodeType: "paragraph",
      childKeys: [],
      order: 0,
      path: [0],
      contentHash: "a1",
      subtreeHash: "a1",
    },
    b: {
      syncKey: "b",
      blockId: "block-b",
      nodeType: "paragraph",
      childKeys: [],
      order: 1,
      path: [1],
      contentHash: "b1",
      subtreeHash: "b1",
    },
  },
  updatedAt: "2026-04-30T00:00:00.000Z",
};

const flatNode = (syncKey: string, order: number, contentHash: string, subtreeHash = contentHash) => ({
  syncKey,
  nodeType: "paragraph" as const,
  stability: "stable" as const,
  contentHash,
  subtreeHash,
  parentKey: undefined,
  order,
  path: [order],
  identity: {
    semanticKey: syncKey,
    fallbackKey: syncKey,
  },
  render: {
    type: "paragraph" as const,
    richText: [{ type: "text", text: { content: syncKey } }],
  },
  childKeys: [],
});

describe("diffBlocks", () => {
  it("keeps unchanged nodes", () => {
    const result = diffBlocks(previous, {
      flat: [flatNode("a", 0, "a1"), flatNode("b", 1, "b1")],
      blocksByKey: {
        a: { type: "paragraph", paragraph: { rich_text: [] } },
        b: { type: "paragraph", paragraph: { rich_text: [] } },
      },
      rootKeys: ["a", "b"],
    });

    expect(result.requiresFullReplace).toBe(false);
    expect(result.operations).toEqual([
      { type: "keep", syncKey: "a", blockId: "block-a" },
      { type: "keep", syncKey: "b", blockId: "block-b" },
    ]);
  });

  it("patches same-key changed nodes", () => {
    const result = diffBlocks(previous, {
      flat: [flatNode("a", 0, "a2"), flatNode("b", 1, "b1")],
      blocksByKey: {
        a: { type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "changed" } }] } },
        b: { type: "paragraph", paragraph: { rich_text: [] } },
      },
      rootKeys: ["a", "b"],
    });

    expect(result.operations[0]).toMatchObject({
      type: "patch",
      syncKey: "a",
      blockId: "block-a",
    });
  });

  it("appends new nodes after the previous sibling", () => {
    const result = diffBlocks(previous, {
      flat: [flatNode("a", 0, "a1"), flatNode("c", 1, "c1"), flatNode("b", 2, "b1")],
      blocksByKey: {
        a: { type: "paragraph", paragraph: { rich_text: [] } },
        b: { type: "paragraph", paragraph: { rich_text: [] } },
        c: { type: "paragraph", paragraph: { rich_text: [] } },
      },
      rootKeys: ["a", "c", "b"],
    });

    expect(result.operations).toContainEqual({
      type: "append",
      syncKey: "c",
      parentKey: undefined,
      afterKey: "a",
      block: { type: "paragraph", paragraph: { rich_text: [] } },
    });
  });

  it("requires full replace when an existing root node changes order", () => {
    const result = diffBlocks(previous, {
      flat: [flatNode("b", 0, "b1"), flatNode("a", 1, "a1")],
      blocksByKey: {
        a: { type: "paragraph", paragraph: { rich_text: [] } },
        b: { type: "paragraph", paragraph: { rich_text: [] } },
      },
      rootKeys: ["b", "a"],
    });

    expect(result.requiresFullReplace).toBe(true);
    expect(result.reason).toContain("reordered");
  });
});
```

Run:

```bash
pnpm test:unit tests/upload/sync/BlockDiff.test.ts
```

Expected: FAIL because `BlockDiff` does not exist.

- [ ] **Step 2: Implement conservative diff**

Create `src/upload/sync/BlockDiff.ts`:

```ts
import type { SyncFlatNode } from "@jxpeng98/martian";
import type { BlockDiffResult, BlockOperation, PageSyncState } from "./types";

export interface CurrentSyncSnapshot {
  flat: SyncFlatNode[];
  blocksByKey: Record<string, any>;
  rootKeys: string[];
}

export function diffBlocks(
  previous: PageSyncState | undefined,
  current: CurrentSyncSnapshot,
): BlockDiffResult {
  if (!previous) {
    return {
      operations: current.flat.map((node) => ({
        type: "append",
        syncKey: node.syncKey,
        parentKey: node.parentKey,
        afterKey: findPreviousSiblingKey(current.flat, node),
        block: current.blocksByKey[node.syncKey],
      })),
      requiresFullReplace: false,
    };
  }

  const reorderReason = findUnsupportedRootReorder(previous.rootKeys, current.rootKeys);
  if (reorderReason) {
    return {
      operations: [],
      requiresFullReplace: true,
      reason: reorderReason,
    };
  }

  const operations: BlockOperation[] = [];
  const currentKeys = new Set(current.flat.map((node) => node.syncKey));

  for (const oldKey of Object.keys(previous.nodes)) {
    if (!currentKeys.has(oldKey)) {
      operations.push({
        type: "delete",
        syncKey: oldKey,
        blockId: previous.nodes[oldKey].blockId,
      });
    }
  }

  for (const node of current.flat) {
    const old = previous.nodes[node.syncKey];
    if (!old) {
      operations.push({
        type: "append",
        syncKey: node.syncKey,
        parentKey: node.parentKey,
        afterKey: findPreviousSiblingKey(current.flat, node),
        block: current.blocksByKey[node.syncKey],
      });
      continue;
    }

    if (old.subtreeHash === node.subtreeHash) {
      operations.push({
        type: "keep",
        syncKey: node.syncKey,
        blockId: old.blockId,
      });
      continue;
    }

    if (old.nodeType === node.nodeType && canPatchNodeType(node.nodeType)) {
      operations.push({
        type: "patch",
        syncKey: node.syncKey,
        blockId: old.blockId,
        block: current.blocksByKey[node.syncKey],
      });
      continue;
    }

    operations.push({
      type: "replace",
      syncKey: node.syncKey,
      blockId: old.blockId,
      parentKey: node.parentKey,
      afterKey: findPreviousSiblingKey(current.flat, node),
      block: current.blocksByKey[node.syncKey],
    });
  }

  return {
    operations,
    requiresFullReplace: false,
  };
}

function findUnsupportedRootReorder(previousRootKeys: string[], currentRootKeys: string[]): string | undefined {
  const previousExisting = previousRootKeys.filter((key) => currentRootKeys.includes(key));
  const currentExisting = currentRootKeys.filter((key) => previousRootKeys.includes(key));
  if (previousExisting.join("\n") !== currentExisting.join("\n")) {
    return "Existing root blocks were reordered; Notion block API cannot move blocks safely.";
  }
  return undefined;
}

function findPreviousSiblingKey(flat: SyncFlatNode[], node: SyncFlatNode): string | undefined {
  const siblings = flat
    .filter((candidate) => candidate.parentKey === node.parentKey)
    .sort((a, b) => a.order - b.order);
  const index = siblings.findIndex((candidate) => candidate.syncKey === node.syncKey);
  if (index <= 0) {
    return undefined;
  }
  return siblings[index - 1].syncKey;
}

function canPatchNodeType(nodeType: SyncFlatNode["nodeType"]): boolean {
  return [
    "paragraph",
    "heading",
    "list_item",
    "quote",
    "callout",
    "code",
    "equation",
  ].includes(nodeType);
}
```

- [ ] **Step 3: Run diff tests and build**

Run:

```bash
pnpm test:unit tests/upload/sync/BlockDiff.test.ts
pnpm run build
```

Expected: both commands exit 0.

- [ ] **Step 4: Commit**

```bash
git add src/upload/sync/BlockDiff.ts tests/upload/sync/BlockDiff.test.ts
git commit -m "feat: add block diff planner"
```

---

## Task 5: Add Notion Block Client

**Files:**
- Create: `src/upload/sync/NotionBlockClient.ts`
- Modify: `src/upload/common/UploadBase.ts`
- Create: `tests/upload/sync/BlockSyncService.test.ts`

- [ ] **Step 1: Expose safe Notion request primitives**

In `src/upload/common/UploadBase.ts`, change `requestNotion()` and `notionHeaders()` from `private` to `protected`.

Add:

```ts
protected async clearPageContent(pageId: string): Promise<NotionPageResponse> {
  return this.updatePage(pageId, { erase_content: true });
}
```

Expected: existing build still passes.

- [ ] **Step 2: Implement `NotionBlockClient`**

Create `src/upload/sync/NotionBlockClient.ts`:

```ts
export interface NotionBlockClientRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export interface NotionBlockClientResponse {
  response: any;
  data: any;
}

export type NotionRequest = (
  options: NotionBlockClientRequest,
  context: string,
) => Promise<any>;

export class NotionBlockClient {
  constructor(
    private readonly request: NotionRequest,
    private readonly headers: () => Record<string, string>,
  ) {}

  async appendChildren(parentBlockId: string, children: any[], after?: string): Promise<NotionBlockClientResponse> {
    const response = await this.request(
      {
        url: `https://api.notion.com/v1/blocks/${parentBlockId}/children`,
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({
          children,
          ...(after ? { after } : {}),
        }),
      },
      `Appending children to ${parentBlockId}`,
    );
    return { response, data: await response.json };
  }

  async updateBlock(blockId: string, block: any): Promise<NotionBlockClientResponse> {
    const blockType = block.type;
    const response = await this.request(
      {
        url: `https://api.notion.com/v1/blocks/${blockId}`,
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({ [blockType]: block[blockType] }),
      },
      `Updating block ${blockId}`,
    );
    return { response, data: await response.json };
  }

  async deleteBlock(blockId: string): Promise<NotionBlockClientResponse> {
    const response = await this.request(
      {
        url: `https://api.notion.com/v1/blocks/${blockId}`,
        method: "DELETE",
        headers: this.headers(),
      },
      `Deleting block ${blockId}`,
    );
    return { response, data: await response.json };
  }
}
```

- [ ] **Step 3: Add factory method to `UploadBase`**

In `src/upload/common/UploadBase.ts`, import:

```ts
import { NotionBlockClient } from "../sync/NotionBlockClient";
```

Add:

```ts
protected createNotionBlockClient(): NotionBlockClient {
  return new NotionBlockClient(
    (options, context) => this.requestNotion(options, context),
    () => this.notionHeaders(),
  );
}
```

- [ ] **Step 4: Run build**

Run:

```bash
pnpm run build
```

Expected: build exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/upload/sync/NotionBlockClient.ts src/upload/common/UploadBase.ts
git commit -m "feat: add notion block client"
```

---

## Task 6: Implement Block Sync Service

**Files:**
- Create: `src/upload/sync/BlockSyncService.ts`
- Modify: `tests/upload/sync/BlockSyncService.test.ts`

- [ ] **Step 1: Write service tests**

Create `tests/upload/sync/BlockSyncService.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { BlockSyncService } from "../../../src/upload/sync/BlockSyncService";
import type { MarkdownSyncPayload, PageSyncState } from "../../../src/upload/sync/types";

function payload(keys: string[]): MarkdownSyncPayload {
  return {
    content: keys.join("\n"),
    rootKeys: keys,
    blocks: keys.map((key) => ({ type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: key } }] } })),
    sync: {
      version: 1,
      root: [],
      diagnostics: [],
      flat: keys.map((key, index) => ({
        syncKey: key,
        nodeType: "paragraph",
        stability: "stable",
        contentHash: `${key}-hash`,
        subtreeHash: `${key}-hash`,
        parentKey: undefined,
        order: index,
        path: [index],
        source: undefined,
        identity: { semanticKey: key, fallbackKey: key },
        render: { type: "paragraph", richText: [] },
        childKeys: [],
      })),
    },
  };
}

describe("BlockSyncService", () => {
  it("appends all blocks when no previous state exists and returns block mappings", async () => {
    const calls: any[] = [];
    const client = {
      appendChildren: async (parentId: string, children: any[], after?: string) => {
        calls.push({ parentId, children, after });
        return {
          response: { status: 200 },
          data: {
            results: children.map((_: any, index: number) => ({ id: `created-${calls.length}-${index}` })),
          },
        };
      },
      updateBlock: async () => {
        throw new Error("updateBlock should not be called");
      },
      deleteBlock: async () => {
        throw new Error("deleteBlock should not be called");
      },
    };

    const service = new BlockSyncService(client);
    const state = await service.sync({
      pageId: "page-1",
      databaseAbName: "db",
      filePath: "note.md",
      previous: undefined,
      payload: payload(["a", "b"]),
    });

    expect(calls).toHaveLength(2);
    expect(state.nodes.a.blockId).toBe("created-1-0");
    expect(state.nodes.b.blockId).toBe("created-2-0");
  });

  it("patches changed mapped blocks", async () => {
    const previous: PageSyncState = {
      version: 1,
      pageId: "page-1",
      databaseAbName: "db",
      filePath: "note.md",
      rootKeys: ["a"],
      nodes: {
        a: {
          syncKey: "a",
          blockId: "block-a",
          nodeType: "paragraph",
          childKeys: [],
          order: 0,
          path: [0],
          contentHash: "old",
          subtreeHash: "old",
        },
      },
      updatedAt: "2026-04-30T00:00:00.000Z",
    };
    const patches: string[] = [];
    const client = {
      appendChildren: async () => ({ response: { status: 200 }, data: { results: [] } }),
      updateBlock: async (blockId: string) => {
        patches.push(blockId);
        return { response: { status: 200 }, data: { id: blockId } };
      },
      deleteBlock: async () => ({ response: { status: 200 }, data: {} }),
    };

    const service = new BlockSyncService(client);
    const state = await service.sync({
      pageId: "page-1",
      databaseAbName: "db",
      filePath: "note.md",
      previous,
      payload: payload(["a"]),
    });

    expect(patches).toEqual(["block-a"]);
    expect(state.nodes.a.blockId).toBe("block-a");
  });
});
```

Run:

```bash
pnpm test:unit tests/upload/sync/BlockSyncService.test.ts
```

Expected: FAIL because `BlockSyncService` does not exist.

- [ ] **Step 2: Implement service**

Create `src/upload/sync/BlockSyncService.ts`:

```ts
import { diffBlocks } from "./BlockDiff";
import type { MarkdownSyncPayload, PageSyncState, SyncBlockRecord } from "./types";

interface Client {
  appendChildren(parentBlockId: string, children: any[], after?: string): Promise<{ response: any; data: any }>;
  updateBlock(blockId: string, block: any): Promise<{ response: any; data: any }>;
  deleteBlock(blockId: string): Promise<{ response: any; data: any }>;
}

export interface SyncBlocksParams {
  pageId: string;
  databaseAbName: string;
  filePath: string;
  previous?: PageSyncState;
  payload: MarkdownSyncPayload;
}

export class BlockSyncService {
  constructor(private readonly client: Client) {}

  async sync(params: SyncBlocksParams): Promise<PageSyncState> {
    const blocksByKey = mapBlocksBySyncKey(params.payload);
    const diff = diffBlocks(params.previous, {
      flat: params.payload.sync.flat,
      blocksByKey,
      rootKeys: params.payload.rootKeys,
    });

    if (diff.requiresFullReplace) {
      throw new Error(`Full replace required: ${diff.reason}`);
    }

    const blockIds: Record<string, string> = {};
    if (params.previous) {
      for (const [key, record] of Object.entries(params.previous.nodes)) {
        blockIds[key] = record.blockId;
      }
    }

    for (const operation of diff.operations) {
      if (operation.type === "keep") {
        blockIds[operation.syncKey] = operation.blockId;
        continue;
      }

      if (operation.type === "patch") {
        const result = await this.client.updateBlock(operation.blockId, operation.block);
        ensureOk(result.response, `Updating block ${operation.blockId}`);
        blockIds[operation.syncKey] = operation.blockId;
        continue;
      }

      if (operation.type === "delete") {
        const result = await this.client.deleteBlock(operation.blockId);
        ensureOk(result.response, `Deleting block ${operation.blockId}`);
        delete blockIds[operation.syncKey];
        continue;
      }

      if (operation.type === "replace") {
        const deleted = await this.client.deleteBlock(operation.blockId);
        ensureOk(deleted.response, `Deleting block ${operation.blockId}`);
        delete blockIds[operation.syncKey];
        const created = await this.appendOne(params.pageId, blockIds, operation.parentKey, operation.afterKey, operation.block);
        blockIds[operation.syncKey] = created;
        continue;
      }

      if (operation.type === "append") {
        const created = await this.appendOne(params.pageId, blockIds, operation.parentKey, operation.afterKey, operation.block);
        blockIds[operation.syncKey] = created;
      }
    }

    return buildPageState(params, blockIds);
  }

  private async appendOne(
    pageId: string,
    blockIds: Record<string, string>,
    parentKey: string | undefined,
    afterKey: string | undefined,
    block: any,
  ): Promise<string> {
    const parentBlockId = parentKey ? blockIds[parentKey] : pageId;
    if (!parentBlockId) {
      throw new Error(`Cannot append block because parent ${parentKey} has no Notion block id`);
    }

    const afterBlockId = afterKey ? blockIds[afterKey] : undefined;
    const result = await this.client.appendChildren(parentBlockId, [block], afterBlockId);
    ensureOk(result.response, `Appending block to ${parentBlockId}`);

    const created = result.data?.results?.[0];
    if (!created?.id) {
      throw new Error("Notion append response did not include created block id");
    }
    return created.id;
  }
}

function mapBlocksBySyncKey(payload: MarkdownSyncPayload): Record<string, any> {
  const result: Record<string, any> = {};
  payload.sync.flat.forEach((node, index) => {
    result[node.syncKey] = payload.blocks[index];
  });
  return result;
}

function buildPageState(params: SyncBlocksParams, blockIds: Record<string, string>): PageSyncState {
  const nodes: Record<string, SyncBlockRecord> = {};
  for (const node of params.payload.sync.flat) {
    const blockId = blockIds[node.syncKey];
    if (!blockId) {
      throw new Error(`Missing block id for ${node.syncKey}`);
    }
    nodes[node.syncKey] = {
      syncKey: node.syncKey,
      blockId,
      nodeType: node.nodeType,
      parentKey: node.parentKey,
      childKeys: node.childKeys,
      order: node.order,
      path: node.path,
      contentHash: node.contentHash,
      subtreeHash: node.subtreeHash,
    };
  }

  return {
    version: 1,
    pageId: params.pageId,
    databaseAbName: params.databaseAbName,
    filePath: params.filePath,
    rootKeys: params.payload.rootKeys,
    nodes,
    updatedAt: new Date().toISOString(),
  };
}

function ensureOk(response: any, context: string): void {
  if (response.status !== 200) {
    throw new Error(`${context} failed with status ${response.status}`);
  }
}
```

- [ ] **Step 3: Run service tests and build**

Run:

```bash
pnpm test:unit tests/upload/sync/BlockSyncService.test.ts
pnpm run build
```

Expected: both commands exit 0.

- [ ] **Step 4: Commit**

```bash
git add src/upload/sync/BlockSyncService.ts tests/upload/sync/BlockSyncService.test.ts
git commit -m "feat: apply block-level sync operations"
```

---

## Task 7: Integrate Incremental Sync Into Upload2Notion

**Files:**
- Modify: `src/upload/Upload2Notion.ts`
- Modify: `src/upload/common/UploadBase.ts`
- Modify: `src/main.ts`

- [ ] **Step 1: Replace `buildBlocks()` with sync payload builder**

In `src/upload/Upload2Notion.ts`, import:

```ts
import { buildMarkdownSyncPayload } from "./sync/MarkdownSyncPayload";
import { BlockSyncService } from "./sync/BlockSyncService";
```

Replace each call to `this.buildBlocks(...)` with:

```ts
const payload = await this.buildSyncPayload(request.markdown, request.nowFile, {
  notionLimits: { truncate: false },
});
```

For custom, keep:

```ts
const payload = await this.buildSyncPayload(request.markdown, request.nowFile, {
  strictImageUrls: true,
  notionLimits: { truncate: false },
});
```

Pass `payload` instead of `childArr`.

- [ ] **Step 2: Add payload method**

Add this method to `Upload2Notion`:

```ts
private async buildSyncPayload(markdown: string, nowFile: TFile, options: Record<string, unknown>) {
  return buildMarkdownSyncPayload({
    markdown,
    renderOptions: options,
    processAttachments: async (content) => {
      const processor = new AttachmentProcessor(this.plugin, this.dbDetails);
      return processor.processContent(content, nowFile);
    },
  });
}
```

- [ ] **Step 3: Change params interfaces**

Change `GeneralParams`, `NextParams`, and `CustomParams` from:

```ts
childArr: any[];
```

to:

```ts
payload: MarkdownSyncPayload;
```

Add the import:

```ts
import type { MarkdownSyncPayload } from "./sync/types";
```

- [ ] **Step 4: Use payload blocks for legacy create**

Where existing code uses `params.childArr`, replace with `params.payload.blocks`.

Example:

```ts
const { firstChunk, extraChunks } = this.prepareBlocks(params.payload.blocks);
```

- [ ] **Step 5: Add incremental content sync helper**

Add to `Upload2Notion`:

```ts
private async syncExistingPageContent(pageId: string, payload: MarkdownSyncPayload, nowFile: TFile): Promise<void> {
  const previous = this.plugin.getPageSyncState(this.dbDetails.abName, pageId);
  const service = new BlockSyncService(this.createNotionBlockClient());
  const nextState = await service.sync({
    pageId,
    databaseAbName: this.dbDetails.abName,
    filePath: nowFile.path,
    previous,
    payload,
  });
  await this.plugin.setPageSyncState(nextState);
}
```

- [ ] **Step 6: Add fallback content replace helper**

Add to `Upload2Notion`:

```ts
private async replaceExistingPageContentAndRebuildState(pageId: string, payload: MarkdownSyncPayload, nowFile: TFile): Promise<void> {
  const cleared = await this.clearPageContent(pageId);
  if (cleared.response.status !== 200) {
    throw new Error(`Clearing page content failed (${cleared.response.status})`);
  }

  const service = new BlockSyncService(this.createNotionBlockClient());
  const nextState = await service.sync({
    pageId,
    databaseAbName: this.dbDetails.abName,
    filePath: nowFile.path,
    previous: undefined,
    payload,
  });
  await this.plugin.setPageSyncState(nextState);
}
```

- [ ] **Step 7: Update existing-page paths**

In `tryUpdateGeneralPage()` and `tryUpdateCustomPage()`, remove `erase_content: true` from `updatePayload`.

After `updatePage()` succeeds, call:

```ts
try {
  await this.syncExistingPageContent(pageId, params.payload, params.nowFile);
} catch (error) {
  console.warn("[Upload2Notion] Block-level sync failed; falling back to page-preserving replace", error);
  await this.replaceExistingPageContentAndRebuildState(pageId, params.payload, params.nowFile);
}
```

Update the method params so both methods receive `payload` and `nowFile`.

- [ ] **Step 8: Update create paths to capture block ids**

For incremental sync enabled, create the page without children, then append through `BlockSyncService`.

In `upsertGeneral()`, after building `body`, use:

```ts
if (this.incrementalSyncEnabled()) {
  const createBody = { ...body, children: [] };
  const created = await this.submitPage(createBody, []);
  if (created.response.status === 200) {
    await this.syncExistingPageContent(created.data.id, params.payload, params.nowFile);
  }
  return created;
}
```

Keep the current `submitPage(body, extraChunks)` path for non-incremental sync.

Repeat for `upsertCustom()` and `upsertNext()` if NotionNext is in scope.

- [ ] **Step 9: Make NotionNext policy explicit**

Change `incrementalSyncEnabled()` from:

```ts
return !!this.plugin.settings.incrementalSync
  && (this.dbDetails.format === "general" || this.dbDetails.format === "custom");
```

to:

```ts
return !!this.plugin.settings.incrementalSync;
```

Then remove unconditional delete in `upsertNext()` when incremental sync is enabled:

```ts
if (params.notionId && this.incrementalSyncEnabled()) {
  const updated = await this.tryUpdateNextPage(params.notionId, {
    payload: params.payload,
    nowFile: params.nowFile,
    cover,
    title: params.title,
    emoji: params.emoji,
    tags: params.tags,
    type: params.type,
    slug: params.slug,
    stats: params.stats,
    category: params.category,
    summary: params.summary,
    password: params.password,
    favicon: params.favicon,
    datetime: params.datetime,
  });
  if (updated) {
    return updated;
  }
}

if (params.notionId && !this.incrementalSyncEnabled()) {
  await this.deletePage(params.notionId);
}
```

Create `tryUpdateNextPage()` using `buildNextBody({ firstChunk: [], ... }).properties`, then call `syncExistingPageContent()`.

- [ ] **Step 10: Run build**

Run:

```bash
pnpm run build
```

Expected: build exits 0.

- [ ] **Step 11: Commit**

```bash
git add src/upload/Upload2Notion.ts src/upload/common/UploadBase.ts src/main.ts
git commit -m "feat: wire block sync into uploads"
```

---

## Task 8: Handle Notion API 2025 Data Source Parent Compatibility

**Files:**
- Modify: `src/ui/settingTabs.ts`
- Modify: `src/ui/settingModal.ts`
- Modify: `src/ui/EditModal.ts`
- Modify: `src/ui/PreviewModal.ts`
- Modify: `src/upload/Upload2Notion.ts`
- Modify: `src/upload/common/UploadBase.ts`

- [ ] **Step 1: Add `dataSourceID` to database details**

In `src/ui/settingTabs.ts`, update `DatabaseDetails`:

```ts
dataSourceID?: string;
```

When creating or editing database details, persist `dataSourceID` from modal data. If the UI does not add a separate input in this task, set:

```ts
dataSourceID: modal.data.dataSourceID || modal.data.databaseID,
```

- [ ] **Step 2: Add helper for page parent**

In `src/upload/common/UploadBase.ts`, add:

```ts
protected buildDataSourceParent(): any {
  const targetId = this.dbDetails.dataSourceID || this.dbDetails.databaseID;
  return {
    type: "data_source_id",
    data_source_id: targetId,
  };
}
```

- [ ] **Step 3: Replace create page parents**

In `src/upload/Upload2Notion.ts`, replace every:

```ts
parent: {
  database_id: databaseID,
},
```

with:

```ts
parent: this.buildDataSourceParent(),
```

This applies to `buildGeneralBody()`, `buildNextBody()`, and `buildCustomBody()`.

- [ ] **Step 4: Accept both old and new parent shapes during update validation**

In `canIncrementallyUpdatePage()`, replace:

```ts
const parentType = page.data?.parent?.type;
const parentDbId = page.data?.parent?.database_id;
if (parentType !== "database_id" || !parentDbId) {
  ...
}

if (parentDbId !== this.dbDetails.databaseID) {
  ...
}
```

with:

```ts
const parentType = page.data?.parent?.type;
const parentDbId = page.data?.parent?.database_id;
const parentDataSourceId = page.data?.parent?.data_source_id;
const expectedDataSourceId = this.dbDetails.dataSourceID || this.dbDetails.databaseID;

if (parentType !== "database_id" && parentType !== "data_source_id") {
  this.debugLog("Upload2Notion", "Existing Notion page is not a database/data-source item; will create a new page", {
    pageId,
    parentType: parentType ?? null,
  });
  return false;
}

if (parentType === "database_id" && parentDbId !== this.dbDetails.databaseID) {
  this.debugLog("Upload2Notion", "Existing Notion page belongs to a different database; will create a new page", {
    pageId,
    parentDbId,
    expectedDbId: this.dbDetails.databaseID,
  });
  return false;
}

if (parentType === "data_source_id" && parentDataSourceId !== expectedDataSourceId) {
  this.debugLog("Upload2Notion", "Existing Notion page belongs to a different data source; will create a new page", {
    pageId,
    parentDataSourceId,
    expectedDataSourceId,
  });
  return false;
}
```

- [ ] **Step 5: Run build**

Run:

```bash
pnpm run build
```

Expected: build exits 0.

- [ ] **Step 6: Commit**

```bash
git add src/ui/settingTabs.ts src/ui/settingModal.ts src/ui/EditModal.ts src/ui/PreviewModal.ts src/upload/Upload2Notion.ts src/upload/common/UploadBase.ts
git commit -m "fix: use data source parents for Notion API 2025"
```

---

## Task 9: Add Recovery and Observability

**Files:**
- Modify: `src/upload/sync/BlockSyncService.ts`
- Modify: `src/upload/Upload2Notion.ts`
- Modify: `src/lang/locale/en.ts`
- Modify: `src/lang/locale/zh.ts`
- Modify: `src/lang/locale/ja.ts`

- [ ] **Step 1: Add explicit fallback notices**

Add i18n keys:

```ts
IncrementalSyncFallback: "Incremental sync fell back to full page content replacement for {filename}: {reason}",
IncrementalSyncFailed: "Incremental sync failed for {filename}: {error}",
```

Chinese:

```ts
IncrementalSyncFallback: "增量同步已回退为整页内容替换：{filename}，原因：{reason}",
IncrementalSyncFailed: "增量同步失败：{filename}，错误：{error}",
```

Japanese can use English fallback if no translation is ready:

```ts
IncrementalSyncFallback: "Incremental sync fell back to full page content replacement for {filename}: {reason}",
IncrementalSyncFailed: "Incremental sync failed for {filename}: {error}",
```

- [ ] **Step 2: Log operation summary**

In `BlockSyncService.sync()`, before applying operations:

```ts
console.log("[BlockSyncService] Applying block diff", {
  pageId: params.pageId,
  keep: diff.operations.filter((op) => op.type === "keep").length,
  patch: diff.operations.filter((op) => op.type === "patch").length,
  append: diff.operations.filter((op) => op.type === "append").length,
  replace: diff.operations.filter((op) => op.type === "replace").length,
  delete: diff.operations.filter((op) => op.type === "delete").length,
});
```

- [ ] **Step 3: Classify fallback errors**

In `Upload2Notion`, when catching block sync failures, preserve the reason:

```ts
const reason = error instanceof Error ? error.message : String(error);
console.warn("[Upload2Notion] Block-level sync failed; falling back to page-preserving replace", {
  pageId,
  reason,
});
```

Only show fallback notices when `!this.isAutoSync || this.plugin.settings.autoSyncSuccessNotice`.

- [ ] **Step 4: Run build**

Run:

```bash
pnpm run build
```

Expected: build exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/upload/sync/BlockSyncService.ts src/upload/Upload2Notion.ts src/lang/locale/en.ts src/lang/locale/zh.ts src/lang/locale/ja.ts
git commit -m "feat: report incremental sync fallbacks"
```

---

## Task 10: Manual Verification Matrix

**Files:**
- Create: `docs/incremental-sync-verification.md`

- [ ] **Step 1: Add manual verification document**

Create `docs/incremental-sync-verification.md`:

```md
# Incremental Sync Verification

## Preconditions

- Plugin built with `pnpm run build`.
- Test vault has one configured Notion data source.
- Integration has insert, read, and update content capabilities.
- `incrementalSync` is enabled in plugin settings.

## Cases

### First Upload

1. Create `Incremental Test.md` with:
   ```md
   ---
   tags: [sync-test]
   autosync-database: [general]
   ---
   # A

   First paragraph.
   ```
2. Run manual sync.
3. Confirm frontmatter receives `NotionID-general`.
4. Confirm page exists in Notion.
5. Confirm plugin data has a sync state entry for the page id.

### Text Edit

1. Change `First paragraph.` to `First paragraph changed.`
2. Run manual sync.
3. Confirm page id in frontmatter is unchanged.
4. Confirm console logs one or more `patch` operations and no `deletePage`.
5. Confirm Notion content changed.

### Append Block

1. Add a new paragraph after the first paragraph.
2. Run manual sync.
3. Confirm page id is unchanged.
4. Confirm console logs an `append` operation.

### Delete Block

1. Remove the new paragraph.
2. Run manual sync.
3. Confirm page id is unchanged.
4. Confirm console logs a `delete` operation.

### Reorder Existing Blocks

1. Swap two existing top-level blocks.
2. Run manual sync.
3. Confirm page id is unchanged.
4. Confirm console logs fallback reason containing `reordered`.
5. Confirm content is correct after fallback.

### Auto Sync

1. Enable auto sync and `autosync-database`.
2. Edit markdown body.
3. Wait configured delay.
4. Confirm page id is unchanged and content updates.

## Build Verification

Run:

```bash
pnpm test
pnpm run build
```

Expected: both commands exit 0.
```

- [ ] **Step 2: Run final verification**

Run:

```bash
pnpm test
pnpm run build
```

Expected: both commands exit 0.

- [ ] **Step 3: Commit**

```bash
git add docs/incremental-sync-verification.md
git commit -m "docs: add incremental sync verification matrix"
```

---

## Risks and Decisions

- **Notion cannot move arbitrary blocks.** Existing block reorder should fall back to page-preserving replace unless a later Notion API supports move semantics.
- **Not all block types can be patched.** Unsupported blocks should be replaced at block/subtree level. If that fails, page-preserving replace is the recovery path.
- **Create-page responses do not give reliable child block mappings.** When incremental sync is enabled, create pages without children, then append blocks through `BlockSyncService` to capture created block IDs.
- **State storage can grow.** Store only block IDs and hashes, not full blocks or markdown.
- **Data source migration matters.** With `Notion-Version: 2025-09-03`, new page parents should use `data_source_id`; keeping `database_id` will cause runtime failures for upgraded workspaces.

## Completion Criteria

- `pnpm test` exits 0.
- `pnpm run build` exits 0.
- With incremental sync enabled, updating an existing page does not call `deletePage()`.
- Normal text edits patch existing blocks and preserve the Notion page id.
- Appending blocks adds only new blocks.
- Deleting blocks deletes only removed blocks.
- Reordering existing top-level blocks falls back to `erase_content + append`, keeps the same page id, and rebuilds sync state.
- Manual verification document has been executed against at least one `general` database and one `custom` or `next` database.
