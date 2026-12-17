# 本机测试

在插件仓库根目录执行（已安装依赖时不需要联网）：

```sh
node scripts/test-local.mjs
```

此命令依次运行单元/集成测试、TypeScript 检查、生产构建和移动端 Node 内建依赖检查。任一步失败就立即返回非零退出码。成功后更新根目录的 `main.js`；不会安装插件到你的 Vault，也不会上传笔记。

首次克隆请先准备 Node.js 22.12+ 和仓库指定的 pnpm 11.11.0，再安装依赖：

```sh
pnpm install --frozen-lockfile
pnpm test:local
```

`node scripts/test-local.mjs` 直接调用项目内已安装的工具；如果全局 pnpm 的版本管理器或 store 路径配置异常，依赖已安装时仍可用这个命令测试，无须修改系统设置。

## 本地发布包

以下命令可复验 2.9.0 正式包。下面的命令不会创建标签、推送或发布。

```sh
pnpm run release:check 2.9.0
pnpm test
pnpm run release:pack 2.9.0
cd local-data/releases/2.9.0
shasum -a 256 -c SHA256SUMS
```

准备下一版时，把新增说明写入 `CHANGELOG.md` 的 `Unreleased`。运行 `pnpm run release:prepare <版本号>` 或 `./release.sh <版本号>`，再用新版本号复验上面的步骤。两个入口只改本地版本文件。脚本会拒绝重复、降级或不完整的版本号。候选版使用如 `2.9.0-rc.4` 的完整编号，正式版使用如 `2.9.0` 的三段数字。切换到同一系列的下一候选版或正式版时，保留本系列已有说明，并合入新增说明。

插件清单使用三段数字，因此在 Obsidian 中看到的版本号不含候选后缀。核对完整编号请使用压缩包名称、校验值和发布说明。只有正式版准备步骤会把对应最低客户端版本加入 `versions.json`。详见[第十四轮候选包验收](./live-test-round-14-2026-12-12.md)和[第十五轮体验验收](./live-test-round-15-2026-12-12.md)。

## 单独运行

```sh
# 只运行本次新增的完整上传和自动同步测试
node node_modules/vitest/vitest.mjs run tests/integration

# 开发时监听修改，自动重跑
node node_modules/vitest/vitest.mjs tests/integration

# 定位第四级列表更新用例
node node_modules/vitest/vitest.mjs run tests/integration/uploadFlow.test.ts -t "edited leaf"
```

也可使用 `pnpm test` 或 `pnpm test:integration`。

## Markdown 到 Block 的原地切换

运行 `node node_modules/vitest/vitest.mjs run tests/integration/blockRecovery.test.ts -t "adopting an existing Markdown page"` 可单独检查切换流程。用例覆盖分页与嵌套映射、图片、PDF、Callout、歧义和远端改动时零写入，以及中断后重载、重试和首个请求被拒后的状态恢复。真实 API 回归结果见[第五轮验证记录](./live-test-round-5-2026-12-11.md)。

## 中断与重启

运行 `node node_modules/vitest/vitest.mjs run tests/integration/inPlaceSync.test.ts tests/integration/uploadFlow.test.ts tests/integration/autoSync.test.ts` 检查写入后响应丢失、同步记录未落盘、结果不明时阻止重复建页，以及明确拒绝后允许修正和重试。真实客户端的并发计时和故障注入结果见[第十一轮验证记录](./live-test-round-11-2026-12-12.md)。

## 后台读取和状态排队

运行 `node node_modules/vitest/vitest.mjs run tests/integration/autoSync.test.ts tests/integration/syncStateFile.test.ts`。测试会暂停一次笔记读取或临时文件写入，在此期间送入新的修改，核对实际请求和文件操作次数。无需让机器休眠。最小化真实客户端后的分阶段耗时见[第十二轮验证记录](./live-test-round-12-2026-12-12.md)。

## 覆盖的行为

测试直接执行实际插件的 `onload()`、设置保存/重载、`Upload2Notion.sync()`、上传命令和自动同步事件处理，使用锁文件固定的 npm 包 `@jxpeng98/martian@1.3.2`。Obsidian 宿主和 HTTP 响应由内存 mock 提供。

上方的自动同步和状态文件测试还覆盖模拟 24 小时的连续修改、7 天内每小时的后台编辑与重复恢复、同路径替换、卸载时仍未结束的读取、旧版设置升级及 1 万条记录的混合更新。缓存上限、打包验收和测量范围见[第十三轮发布前稳定性审核](./live-test-round-13-2026-12-12.md)。

| 测试文件 | 覆盖内容 |
| --- | --- |
| `tests/integration/phaseTwo.test.ts` | 连接队列、共享限流、Callout、多区间部分成功、分段插入、改名与类型变化 |
| `tests/integration/schemaSettings.test.ts` | 多数据源选择、草稿和保存重载 |
| `tests/integration/syncSafety.test.ts` | 字段级冲突、初始化保护、503 回读、正文警告和丢失、表格合并信息、附件重试 |
| `tests/integration/experience.test.ts` | 三语键名及占位符、空配置和无活动笔记、手动与自动冲突、令牌失效、配置校验及写入失败回滚 |
| `tests/integration/inPlaceSync.test.ts` | 三种格式保留页面 ID、部分更新和插入、旧配置、无效目标零写入、远端文件属性保护、并发编辑和匹配失败、建页中断后的保护及手动确认 |
| `tests/integration/uploadFlow.test.ts` | general/next/custom 新建页面；API 版本及 data source；frontmatter 与基线保存/重载；正文不变时不写正文；远端冲突；400/401/403/409/500 失败；截断/未知 block；多数据源歧义；四级列表叶节点更新；101 个 root block 分批；新建失败保留待关联页面；已有页面失败后停止；429 的 Retry-After 和重试上限 |
| `tests/integration/autoSync.test.ts` | 两文件独立防抖、切换活动文件、快速连续编辑、生成 frontmatter 不循环、上传中再次编辑、建页被明确拒绝后允许重试、建页结果不明时暂停自动重试、本地附件按需上传及代码示例保护、卸载清除待执行定时器和监听器 |
| `tests/integration/syncStateFile.test.ts` | 状态迁移、合并排队记录、区分排队和写入耗时、磁盘满、替换失败回滚、备份恢复 |
| `tests/integration/blockRecovery.test.ts` | 恢复时核对整棵树、分批追加和中断续传、旧页重建、指纹读取失败、附件缓存、状态写入次数 |
| `tests/unit/` | 既有的 block diff、block tree、Markdown 同步、映射状态、frontmatter、附件失败和内链测试 |
| `tests/unit/syncImprovements.test.ts` | 身份 v2 迁移、中文前插、显式 ID、重复诊断、替换失败保留原文、确定/不确定的中断、503 已提交 ID 确认、大表格、稳定附件源 hash 和新附件 ID 续传 |

不需要 Token 或测试数据库。`requestUrl` 默认拒绝未配置的调用；`fetch` 在测试期间被禁止。防抖和限流测试使用虚拟时钟，不需要真实等待数秒。

新增场景时，在 `harness.ts` 的宿主 mock 边界配置数据或响应，在测试中断言实际 HTTP 请求、最终笔记和持久化状态；不要 mock 掉被测的上传/同步函数。异常响应必须显式指定状态码，避免默认成功掩盖失败。

## 结果与边界

当前测试数量以本机验证输出为准。包含 general/next/custom 首次 H1 保留、仅有标题的正文、非空页面初始化拒绝，以及首次正文写入失败时保留页面的检查。单测通过后还必须通过一键命令中的编译、构建和 bundle 检查。

Martian beta.13 的 sourcemap 已内嵌 TypeScript 源码；本轮压缩包联调未出现 beta.5 的缺失源码警告。已在空缓存目录按锁文件安装并复验，见[第十六轮同步安全验收](./live-test-round-16-2026-12-15.md)。

这些测试不能证明真实 Notion 服务接受所有请求，也不运行真实 Obsidian 界面、MetadataCache 的异步更新或手机 WebView。Markdown 冲突用例验证正文和同步基线不被覆盖；当前增量上传流程先完成正文再更新页面属性，属性与正文不属于原子事务。自动同步卸载用例覆盖待执行定时器，不模拟取消已经发出的请求。

发布前仍应在独立 Vault 和 Notion 测试数据库中手工检查：首次上传四级列表、修改第四级内容、保持页面链接与其他 block ID、Notion 端编辑后的冲突提示、重启 Obsidian 后继续同步，以及本地附件上传。请勿用生产笔记做破坏性测试。

2026-09-22 真实桌面测试发现的首次 Markdown 上传缺失 H1 已修复并完成真实回归：首次正文和仅含 H1 的正文均保留标题，重复同步不产生重复 block，第四级更新保留 9/9 个 ID。详见[本机 Obsidian / Notion 实测报告](./live-test-2026-09-22.md)；未覆盖的发布测试仍需单独执行。

2026-10-02 [真实桌面测试与同日修复](./live-test-2026-10-02.md)：beta.6 的中间插入与大表格失败已在 beta.7 修复。真实前插、中插和第四层更新均保留旧 ID；表头及 102 条数据行顺序正确，插件重载后的表格重复同步保留 106/106 个 ID。`node scripts/repro-middle-append.mjs` 已转为离线回归检查，退出 0 表示只映射新增前缀；旧不确定任务只有通过读回校验才能恢复，发布未覆盖项仍需验收。

第二阶段的本地测试、候选包和真实 API 读写结果见[第十七轮验收记录](./live-test-round-17-2026-12-15.md)。RC4 在 macOS 中文版 Obsidian 1.15.1 中的设置、同步、冲突恢复、重建和清理结果见[第十八轮桌面验收](./live-test-round-18-2026-12-15.md)。Martian 独立包、插件连续修订及冲突恢复的复验见[第十九轮发布前回归](./live-test-round-19-2026-12-17.md)。

通知优化版的真实桌面写入、自动同步提醒间隔、DevTools 日志与清理结果见[第二十轮桌面验收](./live-test-round-20-2026-12-17.md)。

## 可选的真实 API 验证

以下命令只适用于隔离测试库。本地 `.env` 需设置 `NOTION_API_KEY` 和 `NOTION_TEST_DATA_SOURCE_ID`。请指定数据源 ID，数据库仅含一个数据源时才可使用数据库 ID。不要提交密钥。

仅核对结构时用以下命令。脚本只允许读取配置中的数据库和数据源，不访问页面内容。

```sh
NOTION_SCHEMA_ONLY=1 node --env-file=.env node_modules/vitest/vitest.mjs run --config scripts/vitest-live.config.mts scripts/verify-schema-live.mjs
```

下面三条命令会在隔离库创建和修改临时页面。运行前确认 `.env` 对应隔离库，且终端没有同名变量覆盖它。

```sh
node --env-file=.env scripts/test-notion-live.mjs
node --env-file=.env node_modules/vitest/vitest.mjs run --config scripts/vitest-live.config.mts scripts/verify-sync-live.mjs
NOTION_PHASE_TWO_LIVE=1 node --env-file=.env node_modules/vitest/vitest.mjs run --config scripts/vitest-live.config.mts scripts/verify-phase-two-live.mjs
```

第一条命令创建合成父子页，测试四层列表、图片上传、子页保护和原页重建。第二条通过内存中的 Obsidian 宿主运行插件同步入口，要求数据源含标题、富文本和日期字段。它在真实写入后模拟 503 响应，验证回读、字段冲突、字段映射、原生 Callout、多区间编辑和 ID 保留。第三条分别创建四个合成页面，覆盖重载后连续修订、重复段落定位、远端冲突与恢复、同连接 GET 合并、真实 `no_match` 后的补写、长文分段追加与中间插入、分批建块，以及图片复用与自动更新。脚本用临时文件地址回读合成图片并核对字节，读取图片时不发送集成令牌。仅复验一项时，第三条命令末尾可加 `-t revisions`、`-t ranges`、`-t blocks` 或 `-t assets`。常规本地套件不会运行这些脚本。

三个脚本会核对创建时返回的页面 ID、父级与测试标题，再将各自创建的页面移入回收站并回读确认。若中途退出或清理失败，请在隔离库核对本次测试页。

2026-10-02 实测 API `2026-03-11`：H4 创建通过，深层追加 4 次，第四层更新 1 次，保留 6/6 个 block ID 与旁支内容；临时页已清理。中断与 503 场景采用本机故障注入，未对真实服务制造故障。
