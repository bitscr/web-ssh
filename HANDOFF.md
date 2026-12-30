# Web SSH 安全修复与 AI 协作交接（2026-12-29，已验收并推送 main，未发版、未部署）

## 1. 当前总目标与验收标准
在已核对指纹的 Web SSH 网关上提供可发给 AI 的短期协作链接，支持逐条审批、三条只读预批及单客户端配对后使用原 SSH 账号权限，浏览器波动或重开不撤销，原浏览器能在首页独立续期和撤销，后端、前端回归与三平台构建通过。

## 2. 已完成改动清单
### 最新推送状态
2026-12-29 已按用户要求提交并推送 35 个文件到 origin/main，提交 f51e86ef41c20afacce76e62a4793a67a2ad3a40；git ls-remote 已确认远端与本地一致。仅 HANDOFF.md 留在本地。下文未提交的表述为推送前的历史记录。

### 本次续接：补齐真实浏览器与竞态验证
- `internal/server/ai_browser_test.go`：带 `browser` 构建标签的 `TestAIInBrowser` 复用 `localSSHWithExec`，启动只监听回环的模拟 SSH、HTTP 网关和带认证的 HTTPS/WSS 反代，校验未认证请求返回 401 和工作台退出后的 SSH 租约状态。没有连接真实 VPS，也没有执行本地 shell 命令作为访客命令。
- `tests/ai-browser.cjs`：使用 Playwright Core 驱动两个临时 Chrome 配置文件。独立比对模拟 SSH 指纹，实测逐条审批、预批检查、访客管理隔离、配对、所有者断网与恢复、退出后访客操作、重启同一配置后续期 30 分钟及撤销，撤销后访客 GET 和 POST 均为 410。
- `README.md` 开发章节增加可选测试的运行方式。此次未改生产逻辑、发布配置和系统安全设置，保留全部原工作树修改。

### 前次功能开发
本轮与之前未提交安全修复共用一个工作树，未提交、未发版、未部署。以下本轮说明优先于此前记录（最新 app.js?v=43，app.css?v=38，ai-guest.js?v=2）。
- `internal/server/ai.go`：`aiRoutes`、`aiGuest`、`aiOwner`、`startAI`、`finishAI`，GET `/ai/{link}` 只返回使用说明和表单，POST 同一 URL 提交命令、配对、回执查询。原页面用 `/api/ai` 审批，单命令、只读精确白名单或配对模式。配对后仅持私有客户端凭据者有权执行，服务端仅保留该凭据摘要。原登录用户权限，非提权；单行 2048 字节，30 秒，32 KiB。命令历史最多 10 条，回执保留最近两条。初始有效期 30 分钟。
- `internal/server/ai_manage.go`：`managerCookie`、`issueManager`、`manageAI`、`nextExpiry`、`extend`、`revokeAI`。单链接独立 HttpOnly、SameSite=Strict 管理 Cookie 仅限 `/api/ai/manage`，非本机需 HTTPS；列表仅回传管理编号、目标、模式、到期信息。只能查看/续期/撤销，不可读取命令输出、批准、执行或获取分享 URL。`expectedExpiry` 精确比较防重复续期，每次从原到期时间加 30 分钟，不能超过原 SSH 生命周期（应用默认从 SSH 登录起 3 小时）。
- `internal/server/server.go`、`internal/server/ws.go`：`Registry.assists`、`release`、`reapAt`、`Handler`、`Pump`，已发 AI 链接的终端掉线只关 PTY，保留独立执行所需的 SSH 传输和原配额；有效租约不被 10 分钟空闲规则误清理。原终端 POST 取得独立审批密钥，页面增加防嵌套和来源保护。
- `internal/sshx/session.go`、`internal/sshx/review.go`：`ReviewKey`、`HasAttached`、`RunReviewed`、`reviewOutput`，独立非交互 SSH exec 通道，有界合并输出和超时保护。
- `assets/assets.go`、`assets/ai.html`、`assets/js/ai-guest.js`：嵌入访客页与无需 JS 也可阅读的 HTTP JSON 操作说明。客户端凭据仅保留于访客页闭包，展示短配对码，回执轮询不重放命令。
- `assets/index.html`、`assets/js/app.js`、`assets/css/app.css`：`openAI`、`renderAI`、`aiAction`、`stopAI`、`openAIManager`、`aiTimeLeft`，首页顶部「AI 授权管理」和终端「AI 协作」支持查看剩余时间、延长和撤销。切换首页、关闭终端标签不再自动撤销；恢复联网自动同步。`README.md` 已更新三种模式、有效期、重开网页和安全边界。
- `internal/server/gateway_integration_test.go`、`internal/server/ai_test.go`、`tests/ai-link.test.js`：基于本地 SSH 模拟 exec、真实 WebSocket 与 HTTP 处理器、Node VM，覆盖中途断开、审批/配对、隔离、撤销、续期、防重放、仅凭管理 Cookie 模拟浏览器重开和空闲保活。

### 前序安全修复（保留原工作树记录）

工作目录 `E:\Desktop\checkin\web-ssh`，`main` 分支，起始 HEAD `f7f51e7`。以下为包含上一轮未提交修改的合并工作树，未提交、未发布、未部署。
- `main.go`、`internal/server/limits.go`、`internal/server/server.go`：`LimitListener`、`LimitRequests`、`Registry.Create/Remove/Shutdown/reapAt`，限制 TCP、HTTP/WS 与含握手的终端会话，限制请求体、超时并提供主动释放接口；`validatePinField`、`sessionErrorStatus` 拒绝歧义指纹，首次未固定时返回 428。
- `internal/server/ws.go`、`internal/sshx/session.go`：`Pump` 写截止时间、断连收尾、单会话单 WebSocket、未附着终端回收；`dialSSHClient` 共用 6 秒握手及初始化期限，`metadata` 清除凭据。
- `internal/sshx/hostkey.go`：`normalizeFingerprint` 和 `makeHostKeyCallback` 校验完整规范 SHA256，首次中断握手，变化直接拒绝。`internal/server/sftp.go`、`internal/sshx/sftp.go`：`FileRegistry` 预占、首次空闲时间、断线和超时回收；`Upload` 流式读取，`StreamUpload` 临时文件替换，`CopyLimited` 和 `ReadFile` 按实际数据量限流。
- `internal/sshx/archive.go`、`internal/sshx/fsops.go`、`internal/sshx/monitor.go`：ZIP、远程复制和命令输出有界，监控采样并发保护。
- `assets/js/app.js`、`assets/index.html`：`storedConn/readConns/saveConnection` 加载迁移、编辑、导出导入一致过滤，临时凭据仅在本页内存，写前重读并校验快照；`requestSession/knownFingerprint/attachSession` 首次只探测公有信息，核对后认证，按主机+端口共享指纹；快速连接复用已建会话，已保存记录新开标签仅传 ID。`activateTab/openFileManager/refreshMonitor` 等待终端验证，拒绝冲突或过期结果并回收。前端缓存版本 v40。
- `scripts/install.sh`、`README.md`：systemd 资源边界、配置项、凭据和真实的首次确认与轮换流程。
- 回归测试：`internal/server/resource_limits_test.go`、`internal/server/gateway_integration_test.go`、`internal/sshx/hostkey_test.go`、`internal/sshx/limits_test.go`、`tests/connection-security.test.js`、`tests/local-data-transfer.test.js`、`tests/sftp-session.test.js`、`tests/sftp-token-regression.test.js`、`tests/workbench.test.js`。


## 3. 已运行验证与真实结果
### 本次续接（2026-12-29，以此处为准）
- PowerShell 临时为当前进程设置 `$env:Path = "$env:TEMP\go1.26.0\go\bin;" + $env:Path`。普通 `go test -count=1 -timeout=90s -json ./...`：119 个通过事件（含子测试），0 失败，1 跳过。Windows 缺少创建符号链接权限，`TestSearchDoesNotFollowSymlinks` 跳过，原文 `A required privilege is not held by the client.`。
- `go test -tags browser -run '^TestAIInBrowser$' -v -count=1 -timeout=120s ./internal/server` 在安装的 Chrome 中通过。用 `WEBSSH_CHROMIUM` 指向本机 Chrome、`NODE_PATH` 指向含 `playwright-core` 的运行时目录。反代测试域名仅在测试浏览器内映射至回环；仅在该测试浏览器内信任测试服务器的公钥。浏览器确实关闭并重新启动，未手工导入 Cookie。
- Windows 本机补跑 `go test -race -ldflags $raceOnly -count=1 -timeout=120s ./...` 通过；`go test -race -tags browser -ldflags $raceOnly -count=1 -timeout=150s -json ./...` 120 个通过事件（含真实浏览器），0 失败，0 竞态报告，跳过同一个符号链接测试。不是 Linux 竞态检测。
- 竞态工具链排雷：使用现有临时 MinGW，当前进程 PATH 补 Git for Windows 的 MinGW DLL，临时目录解出已有 CRT、头文件及 winpthreads；通过测试专用 GCC specs 去掉缺失的 `default-manifest.o`。默认链接启动时遇到 `ThreadSanitizer failed to allocate ... (error code: 87)`，仅临时竞态测试程序使用 `-extldflags '-specs=<临时 test.specs> -Wl,--disable-dynamicbase,--disable-high-entropy-va'`；未改系统设置，不得将这些选项用于发布构建。普通构建不需要该工具链。
- `node --check` 检查 `assets/js/app.js`、`assets/js/ai-guest.js`、`tests/ai-browser.cjs`，`node --test tests/*.test.js` 180/180 通过；`go vet ./...`、`go vet -tags browser ./...`、`git diff --check`、Git Bash `bash -n scripts/install.sh` 均通过。`CGO_ENABLED=0 go build -trimpath` 对 windows/amd64、linux/amd64、linux/arm64 均通过。测试日志与构建仅放在系统临时目录 `webssh-finish-8c8e21247d304c55ab2c407fe276d875`。

### 前次功能验证记录（以下为历史结果）
- 本机 Go 需先执行 PowerShell：`$env:Path = "$env:TEMP\go1.26.0\go\bin;" + $env:Path`。未修改系统 PATH。最终 `gofmt -w internal/server/ai.go internal/server/ai_manage.go internal/server/ai_test.go internal/server/server.go`、`go vet ./...` 和 `git diff --check` 均通过。PowerShell 不能直接把 `ai*.go` 通配符交给 gofmt，已改为明确路径。
- `go test -count=1 -timeout=90s -json ./...` 119 个通过事件（含子测试），0 失败，1 跳过：Windows 上 `TestSearchDoesNotFollowSymlinks` 缺符号链接权限，`A required privilege is not held by the client.`。`TestAIManagerSurvivesBrowserRestartAndIdle` 通过。早期也重复运行过 `go test -count=3 -run TestAI ./internal/server`。采用模拟 SSH 服务，未登录生产 VPS；重启场景为全新请求仅带 Cookie 模拟，不是真实浏览器重启。
- `node --check assets/js/app.js`、`node --check assets/js/ai-guest.js`、`node --test tests/*.test.js`（180/180）通过。`CGO_ENABLED=0 go build -trimpath` 构建 windows/amd64、linux/amd64、linux/arm64 通过，产物和日志在系统临时目录 `webssh-ai-validation`，未写入仓库。

### 前序验证记录（数量及版本以本轮为准）

- 当前机器临时 Go：PowerShell 执行 `$env:Path = "$env:TEMP\go1.26.0\go\bin;" + $env:Path`。未修改系统 PATH。
- `go test -count=1 ./...`、`go test -count=1 -timeout=90s -json ./...` 通过，两测试包共 111 个通过事件（含子测试），0 失败，1 跳过。`TestSearchDoesNotFollowSymlinks` 因 Windows 无创建符号链接权限跳过，原文 `A required privilege is not held by the client.`。本地进程内 SSH、SFTP、HTTP 和 WebSocket 集成测试覆盖认证前拒绝、满额与释放、实际上传和断开回收。中途另跑过 `go test -count=3 ./internal/server ./internal/sshx` 通过。
- 改动 Go 文件 `gofmt -l` 无输出，`go vet ./...` 通过。`CGO_ENABLED=0 go build -trimpath` 对 windows/amd64、linux/amd64、linux/arm64 均成功，产物在系统临时目录，不进仓库。
- `node --check assets/js/app.js`、`node --test tests/*.test.js`（173/173）、Git Bash `bash -n scripts/install.sh`、`git diff --check` 通过。Git 仅有工作副本 LF/CRLF 提示。
- 额外 `go test -race` 未成功运行：默认 `go: -race requires cgo; enable cgo by setting CGO_ENABLED=1`；尝试本机临时 MinGW 后 `runtime/cgo: ...cgo.exe: exit status 2`，独立 gcc 测试也失败，cc1 退出码 -1073741515。不代表通过竞态检测。


## 4. 未完成事项与下一步第一条指令
本地验收和 main 推送已完成，没有待修测试失败。不要重复推送或自动发版、部署。未在生产 VPS、Linux 运行时或公网反代上测试。Windows 跳过的符号链接用例可在已有权限的 Linux 环境中随 `go test -race -count=1 ./...` 补跑，无需修改 Windows 系统权限。

如需重复浏览器验收：先 `git status --short --branch`，阅读本文件、`README.md` 开发和 AI 协作章节、`internal/server/ai_browser_test.go` 及 `tests/ai-browser.cjs`，再按开发章节运行 `TestAIInBrowser`。仅在收到明确要求后开展提交、发版或部署工作。

## 5. 关键约束与已排雷结论
- AI 权限严格等于原 SSH 账号，登录 root 才会有 root 的权限。不要改成凭 URL 即可免审核执行任意命令，不要绕过配对、提权或把 SSH 密码、密钥、审核令牌放进链接。已配对的客户端能持续直接执行，撤销不回滚已执行的操作。
- 仅原终端内存能处理配对和逐条审批；刷新后原浏览器靠管理 Cookie 只能查看、延长和撤销，丢失 Cookie 或切换设备无法恢复；AI 客户端刷新丢失配对凭据须重新配对。网关重启不保留租约，网关至 VPS 的 SSH 断线不自动重放。链接访问不触发自动续期。首页管理使用同源 POST 和 Cookie；需保留 HTTPS 反代鉴权，不要为 AI 放开整个网关。

保留未提交工作；不自动提交、发布或部署。勿自动信任 428、勿让链接或 SFTP 响应改写已固定指纹，勿用 URL 传临时私钥或已建会话令牌。保留空密码、显式保存的凭据与备份兼容。网关无内置用户鉴权，公网必须经受控的认证 HTTPS 反代。Windows 上不要为跑测试擅自改系统安全设置。
