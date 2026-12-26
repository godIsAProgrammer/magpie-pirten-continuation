# Magpie Pirten Continuation 0.4.3

基于 [XiNian-dada/magpie-pirten-continuation](https://github.com/XiNian-dada/magpie-pirten-continuation) 的本地中继和 Magpie 插件。保留原项目的会话管理与附件处理。

## 0.4.3 热更新与出站脱敏

- **热更新时自动接管中继。** 新宿主先检查已有中继。端口或会话文件锁临时被占用时，每隔 400 毫秒重新检查一次，含首次最多尝试 8 次。复用的旧进程退出后，插件会在下次健康检查时尝试接管。状态文件损坏或权限错误会直接报错。可在监控页或 `/health` 的 `version` 字段确认正在运行的版本。
- **默认遮盖出站文本中的常见密钥。** 在消息、指令、工具调用参数和文本结果中，用占位符替换识别到的 API 密钥、访问令牌、JWT、完整 PEM 私钥等。中继也检查本地摘要的输入和附件转换生成的文字。可用 `redactTerms` 添加域名等字面量。脱敏过程不改动原始客户端历史、授权头、会话与工具标识、加密字段或媒体数据。
- **敏感内容拦截单独计数。** 如果上游仍明确返回敏感内容拦截，插件将该错误原样返回客户端，监控页只记录分类 `sensitive_blocked`，不会因此发起重试。
- **仍只处理 `pirten` 的 Responses 请求。** 不匹配 `pirten-2` 或其他供应商。保持本地规则摘要和一次自动续接，不增加摘要模型。此版选取了上游 `d0bcde9` 的热更新处理和 `006ab44` 的脱敏功能，保留 Fork 的会话处理方式。

脱敏基于格式匹配，可能误判或漏掉非标准、拆分的密钥。它不扫描二进制附件、工具定义和任意元数据，也不会清理客户端、媒体缓存或其他系统已经保存的内容。请勿直接发送真实凭据。仅使用独立中继时，脱敏适用于所有显式发给该端口的请求。

## 0.4.2 接续明确要求新开会话的 250K 错误

当 `pirten` 返回「当前会话上下文已接近 250K 上限，请直接新开一个会话继续」时，单独执行 `/compact` 后，旧上游会话仍可能拒绝请求。在默认的 `local` 模式下，中继会保留客户端线程、原模型和凭据，按照提示在新的上游会话重试一次。

- 只处理 HTTP 400 或尚无输出的 Responses 事件流开头的明确拒绝。支持纯文本、JSON 和 `error.message` 内的一层 JSON。按实际错误触发，不根据本地 Token 估算提前切换。
- 能安全缩短历史时，先生成本地摘要。若刚完成原生压缩或已复用摘要，无法进一步缩短时可直接携带完整、自包含的输入。未知引用、未配对工具、已开始输出或已重试过的请求不会重放。
- `/health` 的 `sessionContextRetries` 记录这类重试次数，近期事件标记为 `session_context`，只有原模型确认完成才计入 `continued`。重试仍失败就返回最后一次错误。插件无法重新发起已经结束的客户端请求。

## 0.4.1 只处理 Pirten 的压缩

将 `pirten` 的 Responses 地址单独指向本机中继。Codex 使用 Magpie 的默认压缩路由时，自动压缩与手动 `/compact` 都随会话当前的供应商走。即使两个供应商有同名模型，也只有经过该中继的请求会使用本地摘要。其他供应商保留自己的压缩设置。请勿将其他供应商的地址也指向这个中继。

从 0.4.0 升级前，先运行 `magpie codex compact_model`。**只有结果为 `pirten-compact/summary` 时**，才需要先执行下面两条命令，随后通过 Magpie 插件管理器更新。第一条命令恢复所有 Codex 会话按各自供应商选择压缩路径，第二条注销旧版本的本地占位登录。0.4.1 已移除那个全局入口，无需再登录。普通聊天模型保持不变。

```sh
magpie codex compact_model default
magpie plugin logout pirten-compact
```

若你主动指定了其他全局压缩模型，Magpie 会优先使用它，插件不会更改该设置。要启用下述本地压缩，请确保 `compact_model` 为 `default`，`pirten` 使用默认的 `compaction=magpie`，且 `summaryMode` 为 `local`。

## 0.4.0 自动续接

**摘要完全由本地规则生成，无需额外模型或 API 密钥。** 原模型仍会收到正常请求和压缩后的重试请求，费用由原服务商决定。附件识别使用单独的 `visionMode` 设置。

| 场景 | 中继行为 |
| --- | --- |
| 首次请求正常 | 原模型直接回复，即使超过 90 轮也不主动摘要 |
| HTTP 400 明确提示会话上下文接近上限并要求新开会话 | 按 0.4.2 的规则新建上游会话，重试一次 |
| HTTP 400、413、422 的 JSON 或纯文本错误明确提示普通历史轮数或上下文过长 | 在同一客户端连接内生成摘要，缩短历史，向原模型重试一次 |
| HTTP 200 的 Responses 事件流开头返回明确超限 | 仅在尚未放行正文、工具或其他未知事件时尝试恢复 |
| 已出现输出、请求取消、无安全分割点或无法缩小输入 | 停止自动续接，保留原响应或取消状态 |
| 普通参数错误（包括引述超限文案的报错）、原模型 429 或 503 | 直接透传 |
| 重试仍失败 | 返回重试结果，停止尝试 |
| 服务商独立累计调用次数 | 沿用原中继逻辑，与上下文压缩共用一次重试预算 |

中继检查流式开头最多 64 KiB、256 个数据块，最长等待 1.5 秒。后续事件仍会影响监控结果。中继整体请求默认最多 300 秒。Magpie 及服务商可能自行重试。

### 保留内容与缓存

- 原始客户端历史不变。转发时保留用户、系统和开发者消息、工具定义、当前请求，以及近期约 14 轮的完整调用和结果。短对话保留约后一半。未知依赖和未配对工具会阻止压缩。附件仍按现有媒体策略处理。
- 摘要提取可见文本，排除结构化媒体、隐藏推理和系统或开发者指令。本地规则对旧记录去重，截取长输出首尾、报错和测试结果。摘要可能省略细节，恢复外部操作前应核实进度。
- 使用序列化后 `input` 的 UTF-8 字节数比较压缩前后大小。普通上下文超长时只有缩小输入才能重试。轮数超限时还必须减少模型输出段数。字节数不代表计费 Token。
- 流式重试收到完成事件或非流式重试明确返回 `status: completed` 后，摘要和历史指纹在本进程内缓存，最多 32 条，有效期 24 小时，重启清空。会话、调用凭据、模型、指令、工具和先前历史必须匹配。回退、分叉、原生压缩或修改旧消息会跳过不匹配的缓存。复用前会检查新增的引用和工具调用，无法确认依赖关系时转发完整历史。再次超限时只摘要上一份摘要和新增的早期记录。
- `GET /health` 和监控页提供中继摘要来源、复用次数、续接结果与输入字节变化，不发布对话和摘要正文。原生压缩成功次数单独计入 `nativeCompactions`，不会增加上游请求计数 `attempts`。

### Codex 原生压缩

已验证的 Magpie 0.1.7573 和 0.1.7734 会把 `compaction_trigger` 转成一条没有可用工具的摘要请求。中继在处理媒体和会话状态之前，核对末尾消息、完整的压缩提示和工具字段，在本机提取上下文。Magpie 将摘要封装为 Codex 检查点，后续请求由 Codex 发起。客户端已退出时，插件无法代替客户端继续任务。

如果新版 Magpie 更改了这个请求格式，未匹配的请求会按普通请求转发。升级后可运行 `npm run test:gateway`，核对 Pirten 本地压缩、上下文恢复和另一供应商的独立路由。测试使用临时配置目录和两个本机模拟接口。

## 0.3.0 变更与升级

- 默认保留增量引用。中继需要完整历史，无法处理的增量请求会明确返回 409。升级时检查之前保存的插件选项，已有的显式设置会继续生效。
- 超过折叠阈值后，即使末尾追加了开发者指令，较早的完整轮次仍可分段折叠。指令留在各段之间，最新原生压缩和旧 checkpoint 之前的历史保持不变。
- 中继以 Responses 结束事件判断流式状态，区分成功、失败、未完成和中断。事件头与正文冲突时，不把该事件视为完成。504 计入失败和超时，客户端取消单独计数。页面的近期渠道样本来自 Magpie 日志，其 HTTP 状态与中继观察到的流式结果含义不同。
- Bun 中继关闭上游连接复用，避免复用连接在输出中断后自动重发 POST。每次请求可能增加建连耗时。大响应按块读取结束状态，已收到部分内容后上游断开计为中断，客户端主动取消计为 499。
- 在源码目录执行 `npm run test:gateway` 可启动隔离的 Magpie 和 Bun 进程，使用临时 HOME 和本地模拟上游。

## 原版设计背景

根据上游项目记录，`pirten` 存在两个独立限制：

1. **会话累计调用 100 次上限**
   - 报错：`Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）`（HTTP 400）。
   - 单靠中间件折叠请求历史轮数**无法重置**上游按会话标识累计的请求计数。需要配合独立本地中继 `pirten-relay`，在到达 100 次前轮换上游会话标识（`session_id` / `x-session-id` 等会话头与 `prompt_cache_key`），并携带完整历史继续请求。
2. **直接附带在 `user` 消息尾部的图片被拦截，而工具回传的图片可通过请求校验**
   - `pirten/gpt-6.3-astra` 列表声明 `modalities.input: ["text", "image", "audio"]`（`vision: on`）。
   - `01a2ab81` 中用户直接发图（`role: "user"` 位于请求尾部）时，上游报错：`Pirten: 本站只收文本，请去掉图片、音频、文件等非文本内容`（HTTP 400，`up_parts.images = 407124`）。
   - 同会话随后用户只发 `"继续"`（图片仍在历史里，`up_parts.images = 407321`）返回 HTTP 200，但模型回复出现了幻觉描述（无法确认 `user` 消息中的图片是否被上游忽略）。
   - `01a2ab8a` 中 `view_image` / `node_repl` 通过 `custom_tool_call_output.output[]` 回传的多张 `data:image/*;base64,...`（`up_parts.images` 最高达 `1,746,570` 字节）连续返回 HTTP 200，未再触发“本站只收文本”。
   - **尚未实测确认**：`custom_tool_call_output` 中的像素是否被上游模型真正解析（而非仅通过了网关校验）；本次未在未授权下发起付费实时探测。

## 架构与分层

- [pirten-continuation.middleware.js](pirten-continuation.middleware.js)（运行于 Magpie 内置 `moejs` 引擎，同步、ES2019、零依赖、无 I/O）：
  - 仅作用于 `provider.id === "pirten"` 且 `protocol === "responses"` 的请求。
  - 仅在 `summaryMode` 选为 `off` 的兼容模式下按轮数折叠。当可见模型输出段（`assistant` 与连续 `reasoning` / 工具调用等）达到 `triggerTurns`（默认 `90`）时，将较早历史无损序列化为单条 `user` checkpoint，保留最近 `maxRetainedTurns`（默认 `14`）段完整上下文、工具调用配对及尾部 `reasoning`（含 `encrypted_content`）。
  - 同时从 `message.content` 与 `function_call_output` / `custom_tool_call_output` / `local_shell_call_output` 的数组 `output` 中提取 `input_image` / `input_file` 至 checkpoint 附件区，避免把数 MB 图片的 base64 文本直接序列化进 checkpoint 文本造成 token 爆炸。
  - 折叠时单独保留脱敏后的 `system` / `developer` 消息，最新 `compaction` / 严格匹配完整头部与尾部的既有 checkpoint 作为硬屏障不被跨越（用户粘贴代码片段含标签名不会误触发屏障）；未知结构或孤立工具输出跳过折叠。
  - 默认保留 `previous_response_id` / `conversation` 并跳过折叠。可显式开启 `stripContinuationFields: true`（仅适用于始终重发完整 `input` 的客户端）。
  - **注意**：配合 `pirten-relay` 使用时请保持 `rotatePromptCacheKey: false`，避免无会话头时中继将其误判为新会话、或在有会话头时被中继直接覆盖为 `alias`。
- [service.mjs](service.mjs) + [lib/status-snapshot.mjs](lib/status-snapshot.mjs) + [page/](page/)（Magpie 插件宿主托管中继与监控页）：
  - 由 Magpie 的 Bun 插件宿主加载 `service.mjs`，启动前先探测 `http://127.0.0.1:18886/health`（命中则复用，避免终端 `magpie plugin list` 等临时宿主冲突）。
  - 监控页通过定期原子写入的 `page/data.js` 展示状态（兼容 `connect-src 'none'` 沙箱，不发起 `fetch`），仅展示脱敏计数、SHA-256 前 8 位、图片缓存用量与耗时，不含正文、密钥、别名 UUID 或原会话 ID。
- [lib/relay.mjs](lib/relay.mjs) + [bin/pirten-relay.mjs](bin/pirten-relay.mjs)（亦可独立运行 Node.js >= 22 进程）：
  - Magpie 中间件无法监听端口或发起网络请求，因此伪会话轮换与图片预处理运行在独立中继中。
  - 仅绑定 `127.0.0.1`，仅开放 `POST /v1/responses` 与 `GET /health`（仅返回脱敏计数，无正文、凭据或原始会话 ID），并带并发上限（默认 32）。
  - 拒绝带 `Origin` 的浏览器来源请求（403）和缺失 `Authorization` 的请求（401）；遇到非空 `previous_response_id` / `conversation` 默认返回 409（拒绝静默丢弃）。
  - 持久化文件 `~/.config/magpie/pirten-continuation/sessions.json`（目录 `0700` / 文件 `0600`，原子写 + 带 `O_EXCL` 互斥保护的 PID 死锁回收，会话条目上限 `1024`），仅保存原会话标识的 SHA-256、随机 UUID `alias` 与计数；损坏 JSON 启动失败且不覆盖原文件。
  - 当命中高优先级会话头或 `prompt_cache_key` 时，不再覆盖 `x-client-request-id`。
  - 默认每 `90` 次请求轮换 `alias`。HTTP 400 明确提示累计调用达到 100 次上限，或命中上文要求新开会话的上下文错误时，换新 `alias` 重试一次。同批并发拒绝复用已轮换的新 `alias`。各类错误共用一次重试机会。
- [lib/media.mjs](lib/media.mjs)（供 `pirten-relay` 可选调用的 `message` 媒体预处理）：
  - **仅改写 `message` 项**（`user` 与 checkpoint 附件），**保留 `custom_tool_call_output.output` 中的媒体块原样不变**，避免破坏模型主动调用 `view_image` 读图。
  - 仅处理内联 base64 载荷（严格 MIME/格式白名单 + 解码大小上限 + `0600` 文件权限，不走命令行参数传递 base64，不抓取远程 URL，不读取任意本地路径；`input_file.filename` 仅经清洗后用于提示文本，落盘路径固定为 `<sha256>.<ext>`）。
  - 原位替换为 `input_text`，保持 `<pirten-continuation-checkpoint>` 中 `archived_attachment_index` 的下标对齐。
  - 支持五种模式：
    - `cache`（默认）：同时支持 `input_image`、`input_audio`、`input_video`、`input_file`（含 `data:` URL 与白名单扩展名/格式的原始 base64）。按内容 SHA-256 原子写入 `~/.config/magpie/pirten-continuation/media/<sha256>.<ext>`（目录强制 `0700` / 文件 `0600`，单请求结束统一按 LRU 淘汰，默认上限 `64` 项 / `256 MiB`），原位替换为绝对路径提示：图片引导调用 `view_image` / OCR；视频引导 `ffmpeg` 抽帧配合 `view_image` 及音轨转写；音频引导本地语音转写；文件引导本地解析工具。
    - `auto`：仅处理 `input_image`；每次请求实时读取 Magpie `vision` 配置（无 TTL 缓存），若已配置非 `pirten/*` 且非 `group/*` 的视觉模型则优先调用 `magpie tool analyze_image`，否则回退本地 OCR。
    - `ocr`：仅处理 `input_image`；使用本地 OCR（macOS 优先编译缓存 Apple Vision `VNRecognizeTextRequest`，含 EXIF 方向校正，共享单次超时预算，回退 `tesseract`）。
    - `magpie`：仅处理 `input_image`；调用 Magpie `vision` 工具（实时拒绝对 `pirten/*` 与 `group/*` 的递归调用）。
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

### 2. 添加 Magpie 中间件

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin add <repo-dir>
```

可选参数（示例，仅在客户端始终重发完整 `input` 时才可开启 `stripContinuationFields`）：

```bash
/Applications/magpie.app/Contents/MacOS/magpie plugin options magpie-pirten-continuation '{
  "enabled": true,
  "summaryMode": "local",
  "redactSecrets": true,
  "redactTerms": [],
  "triggerTurns": 90,
  "maxRetainedTurns": 14,
  "rotatePromptCacheKey": false,
  "stripContinuationFields": false
}'
```

### 3. 检查本地中继

Magpie 通常会自动托管中继。先用 `curl -fsS http://127.0.0.1:18886/health` 确认 `ready` 和 `summaryMode`。如已有旧进程占用该端口，插件会复用它。需要重新加载旧进程才能使用新设置。

仅在没有托管中继时手动启动独立进程。

```bash
node <repo-dir>/bin/pirten-relay.mjs start \
  --upstream https://free.pirten.com/v1 \
  --port 18886 \
  --rotate-every 90 \
  --vision cache
```

检查健康状态：

```bash
node <repo-dir>/bin/pirten-relay.mjs status --port 18886
```

### 4. 将 `pirten` 供应商地址指向本地中继（仅影响 `pirten`）

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=http://127.0.0.1:18886/v1
```

如需回滚：

```bash
/Applications/magpie.app/Contents/MacOS/magpie provider set pirten responses=https://free.pirten.com/v1
```

### 5. （可选）修正 `pirten` 视觉能力声明与配置全局识图模型

```bash
# 如实告知客户端 Pirten 不直接接收图片
/Applications/magpie.app/Contents/MacOS/magpie model spec pirten/gpt-6.3-astra --vision off

# 如希望 --vision auto / magpie 使用独立多模态模型描述图片（切勿设为 pirten/*）
/Applications/magpie.app/Contents/MacOS/magpie settings set vision <其他支持视觉的provider/model>
```

## 参数参考

### 中间件选项（`ctx.options`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用中间件 |
| `redactSecrets` | `true` | 遮盖出站文本中的常见密钥和令牌。关闭后，自定义词条和摘要原有的过滤仍然有效 |
| `redactTerms` | `[]` | 不区分大小写的字面量列表，最多 64 条，每条最多 256 个字符。例 `["private.example"]`。命中时替换为 `[REDACTED_TERM]`，监控页不显示具体词条 |
| `summaryMode` | `local` | `local` 在明确超限或识别到 Magpie 的 Codex 检查点时使用本地规则压缩，`off` 关闭摘要并使用旧版按轮数折叠 |
| `triggerTurns` | `90` | 仅在 `off` 模式触发原文折叠的可见模型输出段阈值（范围 `2..99`） |
| `maxRetainedTurns` | `14` | 近期保留轮数，摘要模式范围为 1 到 98，兼容模式下应小于 `triggerTurns` |
| `rotatePromptCacheKey` | `false` | 是否在每次折叠时按递增 epoch 生成新的 `prompt_cache_key` |
| `stripContinuationFields` | `false` | 确认提供完整历史，允许移除 `previous_response_id` 与 `conversation` |

### `pirten-relay` CLI 选项

| 参数 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--upstream` | `PIRTEN_UPSTREAM_BASE` | `https://free.pirten.com/v1` |
| `--port` | `PIRTEN_RELAY_PORT` | `18886` |
| `--rotate-every` | `PIRTEN_ROTATE_EVERY` | `90` |
| `--state` | `PIRTEN_STATE_FILE` | `~/.config/magpie/pirten-continuation/sessions.json` |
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

- 会话轮换会影响上游基于会话标识的 prompt cache 命中率与亲和性。
- 中继依赖客户端重发完整 `input`；若上游请求仍携带 `previous_response_id` 或 `conversation`，中继会返回 409。
- `ocr` 模式只能提取图像中的文字，无法替代真正的视觉理解；需要理解图表/布局/物体时应配置非 `pirten/*` 的 Magpie `vision` 模型。
- `input_file` 与 `input_audio` 不会被转写；`http(s)` 图片 URL 与 `file_id` 不会由中继代为拉取。
- 启用插件后 `service.mjs` 由 Magpie Bun 插件宿主自动托管中继与监控页（`Pirten 接续`）；终端独立调试可运行 `bin/pirten-relay.mjs start`。
- 涉及 Pirten 账号限额/风控规则变化（例如按账号或 IP 而非会话计数、403 无订阅）时，中继与折叠均无法替代上游权限恢复。
- 若使用 `--vision off` 且发生历史折叠，工具回传的 `input_image` 会被提取至 checkpoint `user` 消息附件区，可能触发上游对 `user` 图片的拦截或忽略。
