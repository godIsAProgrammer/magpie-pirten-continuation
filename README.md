# Magpie Pirten Continuation 0.5.0

基于 [XiNian-dada/magpie-pirten-continuation](https://github.com/XiNian-dada/magpie-pirten-continuation) 的 Magpie 插件。支持出站文本脱敏、本地规则摘要、媒体预处理和接续结果监控。摘要不调用其他模型。

## 0.5.0 供应商隔离与自定义脱敏

`providerIds` 默认精确匹配 `pirten` 和 `pirten-2`，且只处理 Responses 协议。其他供应商使用原有地址和压缩设置。**白名单只选择处理范围，添加供应商和设置地址仍由 Magpie 管理。**

| 供应商 | Magpie 的 Responses 地址 | 插件转发目标 |
| --- | --- | --- |
| `pirten` | `http://127.0.0.1:18886/v1` | 沿用 `upstreamBase` |
| `pirten-2` | `http://127.0.0.1:18886/pirten-2/v1` | 必须配置 `providerUpstreams["pirten-2"]` |
| 其他显式加入白名单的 ID | `http://127.0.0.1:18886/<id>/v1` | 必须配置对应的 `providerUpstreams[id]` |

- 白名单内的直连请求可使用中间件脱敏。本地摘要和中继统计要求请求实际经过对应的本机地址。端口变更时同步修改 Magpie 的 Responses 地址。
- 两条路由都保留客户端的会话标识、提示缓存键和授权头。第二上游缺少有效配置时返回 503。白名单外的路径返回 404。供应商和路径不匹配时返回 409。直接调用独立中继时由 URL 路径选择供应商。
- 只有明确的模型输入过长错误才能触发同一会话内的自动压缩。上游拒绝继续当前会话、轮数或累计调用已达上限、要求另开会话时，保留原响应。监控计数不改变会话标识，也不会触发额外请求。
- 缓存按供应商、目标地址、会话、授权、模型、指令、工具和历史匹配。没有稳定会话标识时仍可处理完整输入，但不缓存摘要。
- 监控页显示允许的供应商、预期本机地址、接入状态、无效配置数量和最近事件。未添加的供应商不计入已配置总数。`/health` 的 `readyProviders` 表示中继加载了哪些有效路由，不代表远端已通过连通性或登录验证。

### 接入 pirten-2

1. 已通过 GitHub 安装的用户，从 Magpie 插件管理器更新原插件。先在 Magpie 确认 `pirten-2` 已添加并保留它原本的 Responses 上游地址。没有第二供应商时可以保持默认配置，原有 `pirten` 地址无需改动。
2. 在原插件选项中合并下面的配置。示例的 `secondary.example` 是保留域名，使用时替换为第二供应商自己的真实 HTTPS 地址。地址不可包含账号、密码、查询参数或片段。凭据仅由 Magpie 供应商设置管理。

```json
{
  "providerIds": ["pirten", "pirten-2"],
  "providerUpstreams": { "pirten-2": "https://secondary.example/v1" },
  "summaryMode": "local"
}
```

3. 检查 `/health` 的 `version` 和 `readyProviders`。确认新版中继已加载 `pirten-2` 后，才将该供应商的 Responses 地址改为上表中的本机地址。需要启用 Codex 原生本地压缩时，保持 Magpie 的 `compact_model=default` 及对应供应商的 `compaction=magpie`。
4. 在「Pirten 接续」页检查两条路由。恢复直连时，先还原第二供应商自己的 Responses 地址，再将 `providerIds` 改为 `["pirten"]` 并移除相应的上游映射。

### 自定义脱敏

默认开启常见密钥脱敏。可按需合并以下示例配置。词条忽略大小写，正则默认区分大小写，全部匹配都会替换。

```json
{
  "redactTerms": ["internal.example"],
  "redactPatterns": [
    "CASE-[0-9]{5}",
    { "pattern": "TICKET-[0-9]{4,8}", "flags": "gi", "replacement": "[REDACTED_TICKET]" }
  ]
}
```

- 正则支持字面量、字符类、锚点、固定次数和最多一处有界变长重复。源表达式和最大匹配宽度各不超过 256 个字符。标志允许 `g` 和 `i`。拒绝分组、交替、反向引用、零次或无界重复，限制同步中间件的执行成本。
- 默认占位符为 `[REDACTED_PATTERN]`，自定义后缀限 1 至 32 个大写英文字母或下划线。无效项会跳过并计数。有效的 JSON 工具调用参数只改字符串值，保留字段名、数字与结构。无法解析的参数按纯文本处理。
- `redactionHits` 是实际替换次数，`redactedRequests` 是发生过替换的中继请求数。已生成的占位符不重复处理。页面和健康检查均不显示匹配内容、规则原文或上游地址。

## 升级与兼容性

本版仅使用本地规则生成摘要。部署前请检查客户端是否发送完整历史。带有 `previous_response_id` 或 `conversation` 的增量请求将收到 409，插件不会清除这两个字段。旧版按计数更换会话标识、按轮数折叠历史和清除增量引用的选项已停用。

默认的本机计数文件改用 `~/.config/magpie/pirten-continuation/request-counts.json`。它只保存哈希和本地请求次数，最多保留 1024 条记录。旧文件保持原样。若曾手动设置 `stateFile`，请为本版本指定新路径。运行中的旧宿主可能在更新后短暂占用端口，请检查 `/health` 返回的版本及路由。

## 响应处理

| 场景 | 中继行为 |
| --- | --- |
| 首次请求正常 | 原模型回复，历史长度和本地计数不会触发额外请求 |
| HTTP 400、413、422 明确提示输入超过模型上下文窗口 | 保留同一会话，仅在历史完整且能缩小输入时使用本地摘要重试一次 |
| HTTP 200 的事件流开头报告模型输入过长 | 仅在尚无正文、工具调用或未知事件时尝试同样的压缩 |
| 会话轮数或累计次数耗尽、要求另开会话、接近上限、额度不足、原模型 429 或 503 | 直接返回原响应 |
| 出现输出、请求取消、未配对工具、未知依赖、增量引用或不透明检查点 | 不重放请求 |
| 重试仍失败 | 返回最后一次响应，不写入摘要缓存 |

流式探测最多检查开头 64 KiB、256 个数据块，最长等待 1.5 秒。中继整体请求默认最多 300 秒。压缩后发给原模型的请求可能产生上游费用。Magpie 和上游的重试设置独立生效。

`limitsDetected` 统计每个客户端请求首次出现的超限，`localSummaries` 记录重试使用的摘要，`nativeCompactions` 记录原生压缩。`retries` 表示重试次数。`retrySucceeded`、`retryFailed`、`retryCancelled` 分别表示已确认完成、失败、取消。`failed` 不含客户端取消。近期渠道统计来自 Magpie 最近 2 MiB 用量记录，流式是否完成请看中继事件。

### 保留内容与缓存

- 原始客户端历史不变。转发时保留用户、系统和开发者消息、工具定义、当前请求，以及近期约 14 轮的完整调用和结果。短对话保留约后一半。未知依赖和未配对工具会阻止压缩。附件仍按现有媒体策略处理。
- 摘要提取可见文本，排除结构化媒体、隐藏推理和系统或开发者指令。本地规则对旧记录去重，截取长输出首尾、报错和测试结果。摘要可能省略细节，恢复外部操作前应核实进度。
- 使用序列化后 `input` 的 UTF-8 字节数比较压缩前后大小。普通上下文超长时只有缩小输入才能重试。字节数不代表计费 Token。
- 流式重试收到完成事件或非流式重试明确返回 `status: completed` 后，摘要和历史指纹在本进程内缓存，最多 32 条，有效期 24 小时，重启清空。会话、调用凭据、模型、指令、工具和先前历史必须匹配。回退、分叉、原生压缩或修改旧消息会跳过不匹配的缓存。复用前会检查新增的引用和工具调用，无法确认依赖关系时转发完整历史。再次超限时只摘要上一份摘要和新增的早期记录。
- `GET /health` 和监控页提供中继摘要来源、复用次数、续接结果与输入字节变化，不发布对话和摘要正文。原生压缩成功次数单独计入 `nativeCompactions`，不会增加上游请求计数 `attempts`。

### Codex 原生压缩

已验证的 Magpie 0.1.7734 会把 `compaction_trigger` 转成一条没有可用工具的摘要请求。中继在处理媒体和会话状态之前，核对末尾消息、完整的压缩提示和工具字段，在本机提取上下文。Magpie 将摘要封装为 Codex 检查点，后续请求由 Codex 发起。客户端已退出时，插件无法代替客户端继续任务。

如果新版 Magpie 更改了这个请求格式，未匹配的请求会按普通请求转发。升级后可运行 `npm run test:gateway`，核对 Pirten 本地压缩、上下文恢复和另一供应商的独立路由。测试使用临时 HOME、真实 Magpie 和本机模拟上游，覆盖两条独立路由、直连供应商、地址配置错误、流式中断和取消。

## 运行和数据边界

- 中继仅绑定 `127.0.0.1`，提供主路由 `POST /v1/responses`、新增路由 `POST /<id>/v1/responses` 和 `GET /health`。默认并发上限为 32。拒绝浏览器来源的请求和缺少授权头的模型请求。
- Magpie 内置中间件同步处理出站文本。本机中继收到供应商及脱敏计数后会移除内部字段。JSON 参数只替换字符串值。格式匹配可能误判，不能覆盖二进制附件、工具定义、任意元数据和所有格式的敏感内容。不要发送真实凭据。
- 监控页定期读取 `page/data.js`，仅展示供应商 ID、预期本机地址、计数、会话哈希前 8 位、媒体缓存用量与耗时。安装包排除运行时数据文件。
- 由 Magpie 的 Bun 插件宿主托管中继。临时端口或文件锁冲突时每隔 400 毫秒重新检查，含首次最多尝试 8 次。状态文件损坏时报告错误，原文件保持不变。
- Responses 结束事件用于判断流式状态。上游断开记为中断，客户端取消单独统计。Bun 关闭连接复用，避免部分输出后重复发送请求。
- [lib/media.mjs](lib/media.mjs)（供 `pirten-relay` 可选调用的 `message` 媒体预处理）：
  - **仅改写 `message` 项**（`user` 与 checkpoint 附件），**保留 `custom_tool_call_output.output` 中的媒体块原样不变**，避免破坏模型主动调用 `view_image` 读图。
  - 仅处理内联 base64 载荷（严格 MIME/格式白名单 + 解码大小上限 + `0600` 文件权限，不走命令行参数传递 base64，不抓取远程 URL，不读取任意本地路径；`input_file.filename` 仅经清洗后用于提示文本，落盘路径固定为 `<sha256>.<ext>`）。
  - 支持五种模式：
    - `cache`（默认）：同时支持 `input_image`、`input_audio`、`input_video`、`input_file`（含 `data:` URL 与白名单扩展名/格式的原始 base64）。按内容 SHA-256 原子写入 `~/.config/magpie/pirten-continuation/media/<sha256>.<ext>`（目录强制 `0700` / 文件 `0600`，单请求结束统一按 LRU 淘汰，默认上限 `64` 项 / `256 MiB`），原位替换为绝对路径提示：图片引导调用 `view_image` / OCR；视频引导 `ffmpeg` 抽帧配合 `view_image` 及音轨转写；音频引导本地语音转写；文件引导本地解析工具。
    - `auto`：仅处理 `input_image`；每次请求实时读取 Magpie `vision` 配置（无 TTL 缓存），若已配置独立的视觉模型则优先调用 `magpie tool analyze_image`，否则回退本地 OCR。
    - `ocr`：仅处理 `input_image`；使用本地 OCR（macOS 优先编译缓存 Apple Vision `VNRecognizeTextRequest`，含 EXIF 方向校正，共享单次超时预算，回退 `tesseract`）。
    - `magpie`：仅处理 `input_image`；调用 Magpie `vision` 工具（`auto` 与 `magpie` 模式都排除 `pirten/*`、`pirten-2/*`、`group/*` 及白名单中所有供应商，以免递归调用）。
    - `off`：不做媒体预处理（`createRelay()` 编程调用默认 `off`）。
  - 任一媒体处理失败时保留原块并记录失败计数，不静默丢弃；远程 URL 与 `file_id` 原样保留。

## 配置与使用（需手动执行，项目不会自动修改现有 Magpie 配置）

### 1. 运行测试与语法检查

```bash
cd <repo-dir>
npm run check
npm test
npm run test:gateway
```

### 2. 在隔离环境中添加本地开发版

已有 GitHub 版的用户请通过原安装来源更新，跳过下面的本地安装命令。

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add <repo-dir>
```

以下为首次安装示例。已有设置请合并保留，避免清空上游映射或自定义规则。

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin options magpie-pirten-continuation '{
  "enabled": true,
  "providerIds": ["pirten", "pirten-2"],
  "providerUpstreams": {},
  "summaryMode": "local",
  "redactSecrets": true,
  "redactTerms": [],
  "redactPatterns": [],
  "maxRetainedTurns": 14
}'
```

### 3. 检查本地中继

Magpie 通常会自动托管中继。先用 `curl -fsS http://127.0.0.1:18886/health` 确认 `ready` 和 `summaryMode`。如已有旧进程占用该端口，插件会复用它。需要重新加载旧进程才能使用新设置。

仅在没有托管中继时手动启动独立进程。

```bash
node <repo-dir>/bin/pirten-relay.mjs start \
  --upstream https://free.pirten.com/v1 \
  --port 18886 \
  --vision cache
```

检查健康状态：

```bash
node <repo-dir>/bin/pirten-relay.mjs status --port 18886
```

### 4. 选择需要接入的供应商

主供应商继续使用原来的地址。

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=http://127.0.0.1:18886/v1
```

第二供应商仅在完成上文的独立上游配置并确认新版中继已加载后，才执行以下命令。

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten-2 responses=http://127.0.0.1:18886/pirten-2/v1
```

以下命令只适用于原先使用默认上游的主供应商。

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=https://free.pirten.com/v1
```

### 5. （可选）修正 `pirten` 视觉能力声明与配置全局识图模型

```bash
# 如实告知客户端 Pirten 不直接接收图片
/Applications/magpie.app/Contents/MacOS/magpie model spec pirten/gpt-6.3-astra --vision off

# 如希望 --vision auto / magpie 使用独立多模态模型描述图片（使用白名单以外的独立模型）
/Applications/magpie.app/Contents/MacOS/magpie settings set vision <其他支持视觉的provider/model>
```

## 参数参考

### 中间件选项（`ctx.options`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用中间件和托管中继 |
| `providerIds` | `["pirten", "pirten-2"]` | 精确匹配前 16 项，区分大小写。ID 以字母或数字开头，仅允许英文字母、数字、点、下划线和连字符，最多 64 个字符。空数组关闭所有路由 |
| `upstreamBase` | `https://free.pirten.com/v1` | 仅供主路由使用 |
| `providerUpstreams` | `{}` | 新增供应商的独立地址映射。远端必须使用 HTTPS，允许在独立本机端口用 HTTP 测试 |
| `redactSecrets` | `true` | 遮盖出站文本中的常见密钥和令牌。关闭后，自定义词条和摘要原有的过滤仍然有效 |
| `redactTerms` | `[]` | 不区分大小写的字面量列表，最多 64 条，每条最多 256 个字符。例 `["private.example"]`。命中时替换为 `[REDACTED_TERM]`，监控页不显示具体词条 |
| `redactPatterns` | `[]` | 最多检查前 32 条正则，支持字符串或带有 `pattern`、`flags`、`replacement` 的对象，详见上文 |
| `summaryMode` | `local` | `local` 在明确的模型输入过长错误或识别到 Magpie 的 Codex 检查点时使用本地规则压缩，`off` 关闭本地摘要和自动重试 |
| `maxRetainedTurns` | `14` | 近期保留轮数，摘要模式范围为 1 到 98 |

### `pirten-relay` CLI 选项

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--upstream` | `PIRTEN_UPSTREAM_BASE` | `https://free.pirten.com/v1` |
| `--pirten-2-upstream` | `PIRTEN_2_UPSTREAM_BASE` | 无，未配置时第二路由返回 503 |
| `--port` | `PIRTEN_RELAY_PORT` | `18886` |
| `--state` | `PIRTEN_STATE_FILE` | `~/.config/magpie/pirten-continuation/request-counts.json` |
| `--vision` | `PIRTEN_VISION_MODE` | `cache`（可选 `off` / `cache` / `ocr` / `magpie` / `auto`） |
| `--summary-mode` | — | `local`，与插件选项含义一致 |
| `--retain-turns` | — | `14` |
| `--timeout-ms` | — | `300000` |
| `--max-body-bytes` | — | `67108864`（64 MiB） |
| `--max-image-bytes` | — | `16777216`（16 MiB） |
| `--max-media-bytes` | — | `50331648`（48 MiB，音频/视频/文件） |
| `--media-cache-dir` | — | `~/.config/magpie/pirten-continuation/media` |
| `--magpie-bin` | `PIRTEN_MAGPIE_BIN` | `/Applications/magpie.app/Contents/MacOS/magpie` |
| `--ocr-cache-dir` | — | `~/.config/magpie/pirten-continuation/bin` |

## 已知边界与风险

- 中继依赖客户端重发完整 `input`；若上游请求仍携带 `previous_response_id` 或 `conversation`，中继会返回 409。
- `ocr` 模式只能提取图像中的文字，无法替代真正的视觉理解；需要理解图表/布局/物体时应配置白名单外的独立 Magpie `vision` 模型。
- `input_file` 与 `input_audio` 不会被转写；`http(s)` 图片 URL 与 `file_id` 不会由中继代为拉取。
- 启用插件后 `service.mjs` 由 Magpie Bun 插件宿主自动托管中继与监控页（`Pirten 接续`）；终端独立调试可运行 `bin/pirten-relay.mjs start`。
- 涉及 Pirten 账号限额/风控规则变化（例如按账号或 IP 而非会话计数、403 无订阅）时，请按供应商指引处理。
