# web-ssh

自建 Web SSH 网关:浏览器里管理 VPS 连接、SSH 终端、SFTP 文件面板。单二进制(Go),前端内嵌,数据默认只存在你自己的浏览器本地。

- 纯前端保存 VPS 信息和命令板:连接配置、密码、私钥、命令都存在 localStorage,导出/导入完全不经过服务端
- WebSocket 隧道承载终端与文件传输
- 二进制固定监听 `127.0.0.1:23456`,无多余选项

## 一键部署

在目标 VPS 上执行一条命令(自动识别 amd64/arm64,拉取最新 Release,部署为 systemd 服务):

```bash
curl -fsSL https://github.com/bitscr/web-ssh/releases/latest/download/install.sh | sudo bash
```

部署完成后仅在服务器本机监听 `http://127.0.0.1:23456/`。请将域名的 HTTPS 反向代理指向 `127.0.0.1:23456`,然后通过该域名访问;不能再通过服务器公网 IP 直接访问该端口。

安装路径与系统服务:

- 二进制: `/opt/web-ssh/webssh`
- systemd: `web-ssh.service`

指定版本(默认 latest):

```bash
curl -fsSL https://github.com/bitscr/web-ssh/releases/download/v0.2.0/install.sh | sudo TAG=v0.2.0 bash
```

## 迁移与本地数据

连接和命令都保存在浏览器里,不在部署服务器上:

- 连接: `webssh.conns.v1`;命令板: `webssh.cmds.v1`。
- 浏览器按完整来源(协议 + 域名 + 端口)隔离存储。仅将同一来源的域名从机器 A 指向机器 B,不会清空这些数据;HTTP/HTTPS、子域名或端口变化则属于不同来源。
- 兼容旧版直接存储的命令数组:这些命令作为全局共享命令显示,读取不会改写原数据;保存时保留在 `*` 分组中。有独立命令组的 SSH 目标继续使用自己的命令。
- 新版命令板按 SSH 目标的 `user@host:port` 分组,不是按部署 Web SSH 的服务器分组。更换 SSH 目标地址、用户或端口后,原目标的命令不会显示在新目标下。
- 首页“导出”会备份所有连接(含密码/私钥)和整份命令板,包括未保存为连接的目标。“导入”合并命令、不覆盖现有连接和密码;连接已存在时也能单独恢复命令。命令仍沿用每个目标最多 200 条的限制,确认及结果提示会显示实际恢复条数。
- 兼容旧的仅连接备份,导入旧备份不会清空已有命令。但旧版本导出的 JSON 没有包含命令板,无法从这样的备份恢复丢失的命令。

如果连接还在而命令为空,先在原访问来源、原浏览器中检查 `webssh.cmds.v1` 是否仍有数据,并确认 SSH 目标没有变化。请勿清除站点数据。如果命令已经从浏览器存储删除且没有包含命令的备份,服务器 A/B 都没有副本可恢复。

## 发版(维护者)

二进制由 GitHub Actions 手动构建发布:

1. Actions → `release` → Run workflow
2. 输入 tag(格式 `vX.Y.Z`,如 `v0.2.0`),测试包勾 pre-release
3. Action 自动跑 `go vet` + 后端测试 + 前端 JS 回归,全过才构建
4. 产出 `webssh-linux-amd64.tar.gz` / `webssh-linux-arm64.tar.gz`(内含 `webssh` + `install.sh`)+ sha256,发到该 tag 的 Release

## 开发

```bash
git clone git@github.com:bitscr/web-ssh.git
cd web-ssh
go vet ./...                 # 静态检查
go build -o /tmp/webssh .    # 构建
go test ./internal/...       # 后端测试
node --test tests/*.test.js  # 前端 JS 回归
```

前端改动后浏览器会缓存资源,记得 bump `assets/index.html` 里 `app.css?v=N` / `app.js?v=N` 的版本号。

## 安全说明

- 凭据默认只存浏览器 localStorage,导出/导入是纯前端行为,不经服务端。
- 服务器端不存储任何用户凭据,不提供多用户/登录界面。
- 二进制仅监听 `127.0.0.1:23456`,浏览器到网关的 HTTP/WebSocket 需通过 HTTPS/TLS 反向代理保护;网关到目标服务器使用 SSH 加密。