# Cloudflare Worker 临时邮箱后端

这个 Worker 提供本工具需要的 Cloudflare Temp Mail API：

- `GET /open_api/settings`
- `GET /health_check`
- `GET /api/domains`
- `POST /api/new_address` -> `{ address, jwt }`
- `POST /admin/new_address` -> 使用 `x-admin-auth` 创建 `{ address, jwt }`
- `POST /api/token` -> 已存在地址重新签发 `{ token }`
- `GET /api/mails`，需要 `Authorization: Bearer <jwt>`
- `GET /api/mail/:id`，需要 `Authorization: Bearer <jwt>`
- `GET /admin/mails`，需要 `x-admin-auth`，兼容 FlowPilot 风格的 admin 查信
- `GET /admin/mail/:id`，需要 `x-admin-auth`
- `DELETE /admin/mails/:id`，需要 `x-admin-auth`，用于删除已用验证码邮件

## 1. 准备域名

1. 域名必须托管到 Cloudflare。
2. 进入 Cloudflare Dashboard -> Email -> Email Routing。
3. 启用 Email Routing，并按提示添加/确认 MX、TXT 记录。
4. 在 Routing rules 里添加 Catch-all 或指定地址规则，目标选择这个 Worker。

## 2. 创建 KV

```bash
cd cloudflare-worker
npm install
npm run kv:create
```

先复制示例配置为本地配置文件：

```bash
copy wrangler.example.toml wrangler.toml
```

把命令输出里的 `id` 填入 `wrangler.toml`：

```toml
[[kv_namespaces]]
binding = "MAILBOX"
id = "你的 KV namespace id"
```

## 3. 配置域名和密钥

编辑本地 `wrangler.toml`：

```toml
[vars]
MAIL_DOMAINS = "你的域名.com"
ADDRESS_TTL_SECONDS = "86400"
MESSAGE_TTL_SECONDS = "3600"
```

设置 JWT 签名密钥和 admin 密码：

```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put ADMIN_PASSWORD
```

`JWT_SECRET` 输入一段足够长的随机字符串，例如 32 位以上；`ADMIN_PASSWORD` 就是 Python GUI 里要填写的 `CF admin 密码`。

## 4. 部署 Worker

```bash
npm run deploy
```

部署完成后会得到类似下面的地址：

```text
https://grok-temp-mail-worker.<你的账号>.workers.dev
```

## 5. 配置 Python GUI

在主程序 GUI 或 `config.json` 中填写：

```json
{
  "email_provider": "cloudflare",
  "cloudflare_api_base": "https://grok-temp-mail-worker.<你的账号>.workers.dev",
  "cloudflare_admin_password": "你的 ADMIN_PASSWORD",
  "defaultDomains": "你的域名.com"
}
```

## 6. 自检

```bash
curl https://你的-worker地址/health_check
curl https://你的-worker地址/open_api/settings
curl -X POST https://你的-worker地址/admin/new_address \
  -H "Content-Type: application/json" \
  -H "x-admin-auth: 你的 ADMIN_PASSWORD" \
  -d '{"domain":"你的域名.com"}'
```

拿到返回的 `jwt` 后：

```bash
curl https://你的-worker地址/api/mails \
  -H "Authorization: Bearer 返回的jwt"
```

也可以按 FlowPilot 的 admin 方式查信：

```bash
curl "https://你的-worker地址/admin/mails?address=test@你的域名.com&limit=20" \
  -H "x-admin-auth: 你的 ADMIN_PASSWORD"
```

## 注意

- Worker 只负责临时收信和验证码拉取，不负责绕过 Cloudflare Turnstile。
- 邮件保存在 KV 中，默认 1 小时过期；地址 JWT 默认 24 小时过期。
- 生产使用建议给 Worker 绑定自定义域名，并只在 GUI 中保存这个 Worker 后端地址和 admin 密码。
