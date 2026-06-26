# grok-register-tool

## 交流与支持

如需交流使用经验、参数配置、排障思路，请通过仓库 Issues 或你自行维护的公开联系方式。

---

一个面向 Windows 的 Grok 注册自动化工具，采用 `Tkinter + DrissionPage + curl_cffi` 实现可视化批量流程。

项目目标是把“打开注册页 -> 创建临时邮箱 -> 轮询验证码 -> 填写注册资料 -> 获取 sso”这一整套链路做成可配置、可并发、可落盘、可复现的本地 GUI 工具，方便长期稳定运行与排障。

## 当前版本特性（真实状态）

- GUI 可视化配置与运行日志（实时滚动）
- 支持邮箱提供商：
  - DuckMail
  - YYDS
  - Cloudflare Temp Mail（自定义 API Base / 鉴权模式 / 路径）
- 支持并发注册（线程数可调，带启动节流）
- 注册成功后自动提取并保存：
  - 邮箱地址
  - 注册密码
  - `sso` token
- 支持 grok2api 自动入池：
  - 本地 token 文件入池
  - 远端接口入池（可选）
- 保留详细调试日志，便于定位验证码、邮箱 API、浏览器连接等问题

> 说明：本仓库版本已移除 NSFW 自动开启模块与教程弹窗/教程按钮。

## 运行环境

- 系统：Windows
- Python：3.12 / 3.13（推荐）
- 浏览器：本地 Chromium 内核环境（由 DrissionPage 驱动）

## 安装依赖

如有 `requirements.txt`：

```bash
pip install -r requirements.txt
```

若没有，可先安装最小依赖：

```bash
pip install DrissionPage curl_cffi
```

## 启动方式

```bash
python grok_register_ttk.py
```

## 主要配置项（GUI）

- 邮箱服务商：`duckmail / yyds / cloudflare-temp-email`
- 注册数量：本轮总任务数
- 并发线程：建议先小并发压测，再逐步提升
- 代理（可选）：如 `http://127.0.0.1:7890`
- Cloudflare Temp Email 配置：
  - `Temp API`：后端地址
  - `Admin Auth`：创建邮箱和 admin 查信密码
  - `Custom Auth`：后端额外访问密码，可留空
  - `邮件接收`：转发收件邮箱，按 FlowPilot 的“邮件接收”模式使用
- grok2api 自动入池：
  - 本地入池开关 + token 文件路径
  - 远端入池开关 + base + app key

## Cloudflare Worker 临时邮箱方案

本仓库已内置一套可自部署的 Cloudflare Worker 邮箱后端，目录为 `cloudflare-worker/`。它使用 Cloudflare Email Routing 接收邮件、KV 保存临时邮件，并提供本工具需要的接口：

- `POST /api/new_address`：无 admin 密码时创建临时邮箱并返回 `address/jwt`
- `POST /admin/new_address`：填写 admin 密码时创建临时邮箱并返回 `address/jwt`
- `POST /api/token`：给已创建邮箱重新签发 `token`
- `GET /api/mails`：使用邮箱 `jwt` 拉取邮件列表
- `GET /api/mail/:id`：使用邮箱 `jwt` 拉取邮件详情
- `GET /admin/mails`：使用 `x-admin-auth` 按 `address/original_recipient` 查信，兼容 FlowPilot 方案
- `GET /admin/mail/:id` / `DELETE /admin/mails/:id`：查看或删除已用邮件
- `GET /open_api/settings`：查看域名和服务配置

快速部署：

```bash
cd cloudflare-worker
npm install
npm run kv:create
npx wrangler secret put JWT_SECRET
npx wrangler secret put ADMIN_PASSWORD
npm run deploy
```

部署前先复制 `cloudflare-worker/wrangler.example.toml` 为本地 `cloudflare-worker/wrangler.toml`，再把其中的 `MAIL_DOMAINS` 改成你已接入 Cloudflare Email Routing 的域名，并把 KV namespace id 填入 `MAILBOX`。`wrangler.toml` 会被 git 忽略，避免提交真实域名和 KV 信息。部署后在 Cloudflare Email Routing 里把 Catch-all 或指定收件地址路由到这个 Worker。

Python GUI 中对应填写：

- `Temp API`: Worker 部署后的 URL
- `Admin Auth`: Worker 的 `ADMIN_PASSWORD`，或 cloudflare_temp_email 后端的 admin 密码
- `Custom Auth`: 后端启用额外访问密码时填写；它不替代 `Admin Auth`
- `邮件接收`: 如果注册邮箱转发到固定收件箱，填写实际接收邮箱
- `Temp 域名`: 你的收信域名，支持逗号分隔多域名轮换
- `CF 查信模式`: 默认 `auto`；有 admin 密码时优先走 `/admin/mails` 并兼容 `address/original_recipient`
- `CF 子域`: 随机/固定子域需后端、DNS、Email Routing 覆盖对应子域

完整说明见 `cloudflare-worker/README.md`。

## 输出文件

- `accounts_YYYYMMDD_HHMMSS.txt`
  - 成功账号导出（`email----password----sso`）
- `account_token.txt`
  - 成功账号 token 导出，每行一个 token（追加写入）
- `mail_credentials.txt`
  - 邮箱地址与邮箱侧 token/JWT 记录（用于验证码链路排查）

## 常见排障建议

- 验证码收不到：优先核对邮箱 API 路径、鉴权模式、域名配置
- HTTP 401：通常为 key/JWT/鉴权头不匹配
- 浏览器偶发连接失败：降低并发、提高线程启动间隔、重启后重试
- 使用代理时超时：先直连验证，再决定是否保留代理

## 安全与分发建议

发布给他人前请清理以下敏感文件：

- `config.json`
- `accounts_*.txt`
- `account_token.txt`
- `mail_credentials.txt`

推荐分发时仅保留示例配置（如 `config.example.json`）。

