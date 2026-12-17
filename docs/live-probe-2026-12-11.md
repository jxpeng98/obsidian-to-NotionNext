# Notion Markdown v2 真实 API 探针

2026-12-11。使用 `Notion-Version: 2026-12-01`，在用户确认的隔离测试库新建临时页面。脚本完成后，Notion 确认页面已移入回收站。

## 运行结果

| 探针 | 观察结果 |
| --- | --- |
| Markdown v2 创建并读回 | 粗体和行内代码分别规范化为 `<b>` 和 `<code>`。`<span color="yellow_bg">`、折叠标题、待办和围栏代码块保留。块级公式从 `<equation>` 规范化为 `$$`。请求正文开头的 `# Round 2 Markdown v2 probe` 未出现在读回的正文。响应完整，无 `warnings`。 |
| `update_content` 中一项命中、一项未命中 | 命中的段落成功改写。未命中项返回一条 `no_match` warning。修改段落和未修改段落的 block ID 均保留。 |
| `replace_content` 替换全文 | 样本中，替换的段落和原样保留的段落均保留 block ID。响应完整，无 `warnings`。 |
| `replace_content` 传空字符串 | 请求成功，读回 Markdown 为空，子块列表也为空。 |
| 原地 PATCH 代码和公式 | 代码文本和公式表达式均更新。通过独立 GET 读回，两种 block 均保留 ID。 |
| 两次读取已上传图片 | 两次响应相隔约两秒，图像 URL 的 origin 和路径相同，查询参数不同。 |
| 复用已挂载的 file upload ID | 同一 ID 成功挂载到第二个图片 block。读回确认图片从一个增至两个，第二个 block 有独立 ID。 |

## 实现影响

- 批次 1 使用实际读回的 v2 Markdown 做远端基线，逐条处理 `warnings`。首行 `#` 在这次创建样本中未读回，转换时要验证首个一级标题是否保留，再决定能否用 Markdown 路径发布这类正文。
- 批次 2 允许原地 PATCH 代码和公式。Markdown 重建可用空字符串清空正文，仍由 API 的默认子页面和子数据库保护拦截破坏性操作。段落 ID 的观察限于这次样本，不能据此承诺任意重建保留 ID。 [Notion Markdown 更新文档](https://developers.notion.com/reference/update-page-markdown)
- 批次 3 可在确认挂载后缓存并复用上传 ID。批次 4 的整页指纹在已上传文件的签名 URL 上忽略查询参数，保留 origin 和路径。

## 复现方式

`node --env-file=.env scripts/probe-notion-v2.mjs` 从环境变量读取令牌和隔离测试数据源 ID。此次提供的 ID 实际指向数据库，第一次数据源读取返回 `404 object_not_found`。只读查询确认该库有且仅有一个数据源，第二次运行在进程内传入该数据源 ID。报告不含令牌、测试库标识或签名 URL。

## 批次 1 复测

`scripts/test-notion-live.mjs` 在同一个隔离数据源通过。先创建带属性的空页，再用 v2 `insert_content` 写正文，成功保留开头的一级标题和四层列表。增量写入和 `no_match` 警告符合预期。block API 另验证了四级标题、四层列表和叶子更新后保留 ID。临时测试页已移入回收站。

该数据源没有 Files & media 属性，官方数据源 schema 文档也未描述单文件设置字段。批次 1 选择在多文件输入时提示并只写第一项，以兼容仅允许一个文件的属性。这个行为由本地集成测试覆盖。 [Notion 数据源属性文档](https://developers.notion.com/reference/property-object#files)

## 批次 2 复测

同一实测脚本在临时页面内新建子页面。省略 `allow_deleting_content` 的 Markdown 全文替换返回 `400 validation_error`。通过 block API 先在末尾写入新正文，再删除测试旧块，读回确认父页面 ID、标题属性与子页面 ID 均保留。临时父页面已移入回收站。子页面嵌套保护、追加结果不完整、响应丢失和重建续做由插件本地集成测试覆盖。

## 批次 3 复测

真实重建回归上传一张合成 PNG，并将同一个已挂载的 `file_upload` ID 用在新正文的图片块上。删除旧图片块后，新图片块仍能读回，父页面及受保护子页面 ID 保留。临时父页面已移入回收站。插件本地用例另覆盖了新附件、文件变动、自动同步和只重传被拒绝的缓存 ID。
