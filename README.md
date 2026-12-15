# aubridge

> aubridge 只做两件事:把**厂商官方免费档**和**你自己付费的订阅**,统一
> 代理给你本机的任意 agent 使用。所有凭据保存在你自己的设备上,不经过
> 任何第三方服务器;不支持多用户、不支持把额度转发给他人。**零遥测——
> 不上报任何用量、错误或统计,所有数字仅在你的本地生成。**社区免费模型
> 源以插件形式提供,默认全部关闭,由用户自行评估开启。

本地运行的桌面客户端,把两类资源汇成一个池,统一代理给本机任意
coding agent 使用:

1. **厂商官方免费档**——各平台免费模型(OpenRouter `:free`、GLM-Flash、
   ModelScope 等),单家不够,集成叠加够日常编码;
2. **用户已付费的订阅**——Claude Pro、ChatGPT Plus、各家 Coding Plan
   (Kimi Code、GLM Coding Plan、Qwen Coding Plan 等)。实际计费取决于厂商套餐与用户设置；
   例如 Kimi Code 启用 Extra Usage 后，套餐耗尽可能另扣余额。跨 agent 复用不等于免费。

同一分组里的可用免费源优先于订阅源。网关会在首段有效内容发送前切源，
已发送内容后的断流则由当前流报告错误。
同一源的不同模型可分别尝试。模型限流只冷却该模型，账号额度耗尽时跳过
该源的全部模型。代理页可查看各次尝试及跳过原因。

订阅分组可选择 Smart（较早重置先用）或 Pace（每小时可用比例较多先用），
均保留免费优先。后台持续采样额度，窗口分别显示读数时间和重置时间；
过期或身份已变化的读数不参与额度排序，未知额度仍可作为候补。

推理请求体上限为 32 MiB，支持 identity、gzip 和 zstd；解压后同样受限。
读取与解码最多 60 秒，入口容量占用时返回 503 和重试提示。完整响应或取消后归还占用。

用量保留缓存读取/创建的报告状态，界面展示计价覆盖率、缓存命中率与 API 等值估算。
未知价格保持空金额，订阅费未扣除。代理页可按本机请求 ID 查找并复制脱敏诊断。

## macOS 下载安装

1. 打开 [Aubridge 正式发行页](https://github.com/elex-fu/aubridge/releases)，先查看发行说明中标有自己芯片的下载入口。也可在附件中选择以 `-distribution.zip` 结尾的包。「关于本机」显示 Apple 芯片时选 `aarch64-apple-darwin`，显示 Intel 时选 `x86_64-apple-darwin`。若页面为空或没有匹配的附件，该版本暂未向你的 Mac 提供正式下载。
2. 在访达中双击 ZIP，把解压出的 `aubridge.app` 拖入「应用程序」。只为当前用户安装时，可以在个人文件夹中创建 `Applications` 文件夹，再将应用拖进去。
3. 从安装位置打开 Aubridge。若 macOS 询问是否打开从互联网下载的应用，请核对来源后点「打开」。若提示无法验证开发者或无法检查恶意软件，请点「完成」并回发行页核对版本。[Apple 对首次打开提示的说明](https://support.apple.com/zh-cn/102445)
4. 进入「应用」，选择账号或厂商 Key，点「连接其他应用」，为 Cherry Studio 单独领取凭据。在 Cherry Studio 新增 OpenAI 兼容服务，填入 Aubridge 显示的地址、应用凭据和模型 ID。发出第一条消息后，回到 Aubridge 查看这次请求的模型和用量。

## Windows 安装

在 Windows x64 上，从一次成功的 Windows desktop 验收记录下载 `aubridge-windows-x64-…` 附件，解压后运行 `aubridge_…_x64-setup.exe`。安装范围为当前 Windows 用户。打开 aubridge 后，在「应用」页选择来源并连接聊天软件。开发构建的签名状态和 SHA-256 记录在附件的 `package.json` 中。[Windows 安装包与验收记录](https://github.com/elex-fu/aubridge/actions/workflows/windows-desktop.yml)

## 快速开始(源码运行)

前置为 Rust stable 和 Node.js 20+。在项目根目录运行。

```sh
npm --prefix crates/smoke/web ci
npm --prefix crates/smoke/web run build
cargo run -p smoke
```

桌面壳启动同进程的回环网关。只接入本机聊天软件时，无需先安装命令行工具。

1. 在「应用」点「选择账号或厂商 Key」，按厂商名搜索。内置来源已填好地址、协议和模型。将厂商 Key 保存到系统钥匙串，或使用本机已有的订阅登录。OpenRouter 和智谱首次填 Key 时可选择「验证并保存」。自定义来源可直接粘贴完整的 Chat Completions、Messages 或 Responses 地址，核对识别出的基础地址和协议后保存。
2. 返回「应用」，点「连接其他应用」，保存全局费用范围。「发消息前检查」会显示当前能尝试的模型，或提示缺少凭据、免费定价依据、订阅授权等原因。OpenRouter 可在来源页刷新免费模型目录。智谱国内标准接口可在同页核对 [官方价目](https://docs.bigmodel.cn/cn/guide/start/pricing)，当前只对 GLM-4.7-Flash 的基础文本对话采信该价格。预览不会消耗模型额度。
3. 给每个聊天应用单独命名、领取凭据。临时试用可选 1 天或 7 天有效，也可在签发时设置每日请求次数，保护从第一条消息开始。选择要填写的客户端，按照签发页指引，将本机地址、模型 ID 和**应用专属凭据**填进客户端的 OpenAI 兼容服务。Mac 已安装 Cherry Studio 时，可从签发页直接打开它，来回切换窗口复制三项。填完再点「我已填入应用」。关闭签发页后如需再复制 Key，须换发。厂商 Key 留在 Aubridge。
4. 从目标应用发一条消息。回「应用」刷新连接状态，打开最近回执即可核对实际来源、模型及报告用量。换发会使旧凭据失效，停用只影响对应的授权。若多处共用同一份凭据，这些副本会一起失效。

如果聊天软件的错误里有 `req_` 开头的编号，可在「应用 → 按错误信息找回执」粘贴整段错误，本机会查到对应的应用和请求。若没有编号，直接在查找结果中选择出错的应用，把客户端中实际使用的地址、模型和应用 Key 填回来。核对只访问本机网关，可识别填错地址、误用另一应用的 Key 或模型不在允许范围内。

在应用卡片打开「此应用的用量保护」，即可查看本日、本周和本月已报告的 token、已发送的请求数、尚在结算的请求和 API 等值估算。日、周、月按 UTC 划分，周一 00:00 UTC 开始新一周，页面用本机时区显示恢复时间。可设置 token 提醒、每月 API 等值提醒或请求次数上限。达到提醒值的 80% 会在应用卡上提示。金额仅包括可定价的已知用量。

启用「达到 token 提醒值后暂停新请求」后，同一应用一次只放行一条。单条回复可能跨过阈值，下一条会收到 429。厂商漏报或进程意外退出时，会保留相应周期的保护。若需要严格限制请求次数，可分别设置每日、每周或每月请求次数上限。换发访问凭据、清除回执和重启均保留该连接的计数。

「应用」页的「用量提醒」可集中查看接近阈值和已经受限的应用。次数用完时，打开该请求的回执，点「按当前用量再留 1 次」核对此次涉及的日、周或月上限，保存后用原 Key 重试。新上限在后续周期继续生效。

在「完整使用统计」选择「按应用」，可按回执数或已报告 token 排序，点进应用后按成功、失败或取消筛选。一次聊天可能触发模型验证、回复和后台请求。用途或 token 没有记录时，界面会标明未知。同名应用按编号分别统计。选择「导出应用用量 CSV」可保存当前日期范围的精简对账表，粘贴文件内的对账编号可找到对应应用。在应用明细中点「导出匹配回执 CSV」，可保存当前日期和结果类型的所有匹配记录，包含后续分页。「应用」页可以按名称或编号搜索、改名、筛选状态与归档。归档只整理列表，原凭据和限额继续生效。

签发时就可限定应用可用的模型，把选定的模型 ID 填入聊天软件。以后可在「此应用可用的模型」中修改。想暂时停用时，在该连接中暂停。继续使用后仍是原 Key、原模型范围和原用量。

换电脑时，在「设置 → 备份与恢复」选择保存位置，按应用勾选并核对将写入的来源、模型分组和应用保护，再确认导出。点「检查刚导出的备份」从磁盘读回文件。新电脑预览时可按编号选入需要重连的应用，并与本机现有的名称和保护规则对照。已有同编号连接保留本机设置。应用归档后，在重连清单勾选「只看待处理」，再逐个核对原限额、模型和费用规则。确认重新计数后才签发新的应用 Key。原 Key、厂商凭据、聊天内容和累计用量留在原机，两台设备分别执行上限。如需停用旧机的授权，请在旧机操作。

替换已有厂商 Key 前可以查看可能受影响的已授权应用。OpenRouter 会用新 Key 查询[官方凭据信息](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key)。当厂商返回有效期，来源页会显示到期时间，并在到期前 7 天提示。智谱在价格依据有效时会发送一条极短的基础文本请求。通过验证后才保存替换值。其他来源须明确确认手动替换。

来源详情列出各模型是否符合全局费用和路由条件。短请求检测遇到 401 时可更正该来源凭据并重新检测原模型，403 时可检查模型权限。OpenRouter 的 Key 预算与免费请求状态分开展示。
可在模型源页刷新 OpenRouter 免费模型，再到「应用」页同步已受管的 OpenCode 模型列表。
Provider 的“厂商目录与能力”显示上下文、输出、工具、推理与免费依据；订阅可选择目录内模型。
新鲜目录确认模型可用性，读取失败保留上次结果，未知能力保持未知。
代理页显示实际监听地址。首次使用 `3427`，被占用时由系统分配端口。
重启时优先复用上次端口。换端口时会更新仍指向原受管地址的接线配置。
关窗后网关继续运行，可从系统托盘重新打开窗口或退出。macOS 13 及以上可在安装好的应用设置中选「登录 Mac 时启动网关」，以系统显示的登记状态为准。断开前可预览恢复操作。
全新数据目录只接受已登记的应用凭据以及桌面内置短测凭据。已有账本升级后先保留兼容模式。在「应用」页选择「预览旧安装迁移」，逐个给已接线的 Claude Code、Codex、OpenCode 和 Gemini CLI 换成独立凭据。若预览提示配置已被修改，请先核对该工具的接线。手工填过旧凭据的其他应用需要分别创建连接并更新配置。
确认后切换到严格模式，所有旧凭据都会失效，包括未列出的手工应用持有的旧值。重新打开 CLI 会话即可使用新配置。此后停用某个连接只撤销这一份凭据，重启网关后仍然生效。兼容期间，停用只影响该卡签发的新凭据。
OpenCode 接线后通过 `opencode models aubridge` 查看可用模型和分组。
Codex CLI 接线后用 `codex --profile aubridge` 启动。该 profile 使用本机 HTTP Responses，
已受管的工具可在「应用」页选择模型或分组。最近真实验收版本为 `0.169.0-alpha.11.1`。

命令行启动可用 `cargo run -p gateway --bin aubridged`。命令行读取当前目录的
`.env`，实际地址和本次管理 token 写入 `~/.aubridge/gateway-session.json`。
开发时可以在 `.env` 中填写 `KEY_OPENROUTER`、`KEY_MODELSCOPE` 或 `KEY_KIMI_CODE`。
Unix 下会话文件权限为 `0600`，正常退出时自动清理。

设置页和 `aubridged status` 从当前网关读取相同的构建身份：版本、commit/tree、
构建模式、profile 与已实现能力。源码运行显示 `source_verified=false`，不代表
已通过干净发行门禁；安装器将新包的运行身份与发行回执逐项核对。
「应用」页支持 OpenCode 固定 CLI 测试；V2 使用 standalone 和临时数据目录，
在受管模型上收到预期文本且无 JSON 错误才通过。完整真实免费工具任务与
受控限流回放的验收范围见 [0104](docs/iterations/0104.md)。

订阅源(Codex/ChatGPT):本机已 `codex login` 后默认只读使用;在设置页
开启"与 CLI 共享登录"才会把刷新得到的 token 写回 CLI 凭据文件(开启时
自动备份,可一键还原)。

## 设计与文档

`docs/` 为仅保留在本机的临时资料，不随远端提交。以下及文中相关链接仅供本地查阅；全新克隆没有该目录属于正常情况。

- `docs/product-design.md` —— 唯一权威方案(含变更记录)
- `docs/crate-layout.md` —— 工程结构与 crate 分层
- `docs/engineering-constraints.md` —— 已拍板的工程约束
- [Magpie 功能对齐与 macOS 小白交付路线图](docs/magpie-parity-roadmap-2026-11-19.md) —— 17 项固定口径、体验目标与工作包（已授权开发，统一候选尚待验收）

## 状态

开发中。客户端支持 Claude Code 的 Messages 和 `count_tokens`、OpenCode 的 Chat Completions、
Codex CLI 的流式 HTTP Responses，以及 Gemini CLI 的 Google 原生 generate/stream 与本地估算 `countTokens`。
0110 开发包已通过完整门禁并安装，运行身份与回执一致；官方 Gemini CLI 0.68.0 在已安装 App 上的
显式选模、真实工具回填和账本对账通过，最终已恢复自动模型并通过 UI 测试，见 [0110](docs/iterations/0110.md)。
前批次验收见 [0104](docs/iterations/0104.md)。正式 Developer ID/公证、三平台公开发行与自动更新仍待交付。
Claude 订阅 CLI 来源默认关闭，真实订阅验收按用户决定延期。

Gemini CLI 保留官方环境文件优先级：项目 `.env` 可能遮蔽 HOME 中的接线，本轮私有 cwd 验收不覆盖此情况。
用户可另选 `advanced.ignoreLocalEnv=true`，但会忽略项目环境文件；本轮未启用该可选设置。

## 源码门禁与 macOS 发行

`scripts/check.zsh` 从锁文件安装前端依赖，再执行前端构建、格式检查、
严格 Clippy 和工作区全目标测试。它可在有或没有 RTK 的环境中运行。

```sh
zsh scripts/check.zsh
```

macOS 上可用本机 Chrome 跑首次接入回归。先执行前面的前端构建，再运行以下命令。测试使用临时 HOME、独立测试钥匙串和示例密钥，验证费用保护、回执归属、换发、单独停用与重启。回归还在隔离目录使用一个输出固定流事件的测试程序，验证并发拦截、跨过 token 阈值、厂商漏报和重启后的用量保护，全程不访问真实厂商账户。构建产物在自定义位置时可设置 `AUBRIDGE_DESKTOP_BIN`。

```sh
cargo build --locked -p smoke
npm --prefix crates/smoke/web run test:onboarding:macos
```

另外可对已安装或只读挂载的 Cherry Studio 运行独立桌面验收。脚本从全新配置完成添加服务商、验证模型、选默认助手、聊天、超限和单独停用。它使用隔离的本机上游，不接触日常聊天记录或厂商 Key。测试过的 macOS ARM64 客户端版本为 2.2.7。

```sh
CHERRY_STUDIO_APP="/Applications/Cherry Studio.app" npm --prefix crates/smoke/web run test:cherry:macos
```

提交源码后，固定 commit 的干净检出和打包可独立执行。打包先执行相同
完整门禁，再在独立 target 中构建；回执包含 commit/tree、工具链、归档
SHA 和全量 manifest。需要 Python 3.9+、Xcode Command Line Tools 及
Tauri CLI 2.12.4。Rust/Node 版本已固定。

```sh
python3 scripts/check-clean.py
python3 scripts/release-macos.py build --mode development
```

从应用菜单退出 aubridge，等待在途请求完成，再用上一步输出的回执安装。
安装器拒绝替换运行中的应用，核对归档和应用后再交换文件。健康检查绑定
启动 PID、可执行文件和监听 socket；失败会恢复并重启旧包，中断可 recover。
凭据、用户配置和账本沿用原数据目录。

```sh
python3 scripts/release-macos.py install .local/releases/<build>/receipt.json --allow-development
python3 scripts/release-macos.py verify .local/releases/<build>/receipt.json --app ~/Applications/aubridge.app
python3 scripts/release-macos.py recover
```

`--mode distribution` 要求 Developer ID、指定 Team、Apple 公证票据与 Gatekeeper 验证。
维护者可先运行 `python3 scripts/release-macos.py preflight` 检查签名环境，再从手动打包工作流选择 `distribution`。
在与版本相符的 `vX.Y.Z` 标签上打正式包时，可勾选 `prepare_release_draft`。工作流会复核标签、签名回执和 ZIP 校验值，准备带芯片下载链接、安装步骤及附件的发行草稿。维护者在 Releases 审阅后手动公开。开发模式产物供本机调试。[macOS 打包工作流](https://github.com/elex-fu/aubridge/actions/workflows/release-macos.yml)

三平台公开发行、自动更新与零断流交接仍待交付。
首次安装依赖需要 npm registry 可达；受限网络下可为本次命令设置
`npm_config_https_proxy` 指向已有代理。构建回执保留失败日志，锁文件不随重试改变。
