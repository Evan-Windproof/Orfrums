# Orfrums

Orfrums（Orfreon + Forums）是一个独立、轻量、面向开源的中英双语匿名论坛，支持自由表达、开放讨论与有限内容存储。无需账号，无个性化推荐或行为画像。Phase 1 提供板块、主题帖、纯文本发帖、规则草案及双语响应式界面。

Orfrums (Orfreon + Forums) is an independent, lightweight, bilingual anonymous forum focused on free expression, open discussion, and bounded content retention. It requires no accounts and uses no personalized recommendations or behavioral profiles. Phase 1 includes boards, threads, gated plain-text posting, draft policies, and a responsive bilingual interface. The project owner will choose the final license.

## Cloudflare 云端部署 / Cloud deployment

使用 Cloudflare Workers Free 与 D1 Free。前端采用 Workers Static Assets。需要 Node.js 22 或更高版本和 Cloudflare 账号，用户无需运行本地 Web 服务器。先在 Wrangler 登录并确认账号，再在该账号下创建数据库。

Use a Cloudflare account with Workers Free and D1 Free. The frontend uses Workers Static Assets. Install Node.js 22 or later. No local web server is needed for cloud deployment. Authenticate Wrangler and check the account before creating the database.

```sh
npm ci
npx wrangler login
npx wrangler whoami
npx wrangler d1 create orfrums-db --binding DB
```

当前配置绑定已创建的 `orfrums-db`。首次部署到其他账号时，在该账号中创建同名数据库，把返回的 `database_id` 填入 [wrangler.jsonc](wrangler.jsonc) 的现有 `DB` 绑定。保留该条目的 `migrations_dir`。使用现有项目账号时可跳过上面的创建命令，直接执行远端迁移和部署。

The checked-in configuration binds the provisioned `orfrums-db`. On a different account, create a database of the same name and copy its `database_id` into the existing `DB` binding in [wrangler.jsonc](wrangler.jsonc), retaining `migrations_dir`. On the existing project account, skip database creation and run the remote migration and deployment commands.

```sh
npx wrangler d1 migrations apply DB --remote
npm run deploy
```

打开部署命令返回的 `workers.dev` 地址，检查首页和 `/api/boards`。自定义域名候选为 `orfrums.evanwindproof.top`，项目负责人确认后可在 Workers & Pages 的 Domains & Routes 中添加。生产部署默认只读。CI 可使用账号 ID 和具备目标账号 Workers 部署及 D1 权限的 Cloudflare API Token，通过 CI 密钥配置。

Open the `workers.dev` URL returned by Wrangler and check the home page and `/api/boards`. After owner confirmation, add the proposed domain `orfrums.evanwindproof.top` through Domains & Routes in Workers & Pages. Deployment is read-only by default. For CI, store the account ID and a scoped Cloudflare API token with Workers deployment and D1 permissions in the CI secret store.

### 授权发帖测试 / Authorized posting tests

未设置 `OWNER_POSTING_SECRET` 时站点只读。负责人可在现有 Worker 中添加同名 Secret，使用随机的 64 位十六进制字符串，例如通过 `openssl rand -hex 32` 私下生成。使用 HTTPS，在浏览器地址栏直接打开 `/_owner/test-session`，在浏览器验证提示中输入用户名 `owner` 和该 Secret。浏览器随后跳转到板块目录。普通发帖表单无需输入密钥。会话有效期为 30 分钟，轮换或删除 Secret 可立即撤销全部会话。关闭测试后请删除 Secret。

The site is read-only without `OWNER_POSTING_SECRET`. Add this secret to the existing Worker to test posting as the owner. Use a random 64-character hex value generated privately, for example with `openssl rand -hex 32`. Open `/_owner/test-session` directly in the browser address bar over HTTPS and use the username `owner` and the secret in the browser prompt. The browser redirects to the boards, and the regular posting form uses a 30-minute session cookie. Rotate or delete the secret to revoke all sessions. Delete the secret when testing ends.

```sh
npx wrangler secret put OWNER_POSTING_SECRET
npx wrangler secret delete OWNER_POSTING_SECRET
```

测试使用现有论坛数据库。请在空闲板块发测试帖，避免触发容量淘汰。既有全站每 UTC 分钟十帖限额仍适用。浏览器不会通过前端脚本保存或读取授权密钥，Worker 请求日志默认关闭。

Testing writes to the existing forum database. Use a board below capacity to avoid triggering retention. The existing global budget of ten posts per UTC clock minute still applies. Frontend scripts neither store nor read the owner secret, and Worker request logs are disabled by default.

## 数据模型与接口 / Data model and API

- `boards` stores localized board names, descriptions, sort order, and creation time. The seed migration contains seven boards.
- `threads` belongs to `boards` and stores optional titles, plain text, two timestamps, moderation status, and a SHA-256 ownership token hash. Phase 1 generates the 256-bit token and discards its plaintext after hashing; owner claims for these posts do not exist in Phase 1.
- `replies` belongs to `threads` through a cascading foreign key. The index and reply count are active. Reply submission, display, and activity bump integration are reserved for Phase 2.
- `posting_budget` stores one global minute and counter. The database updates the budget and enforces retention within the thread insert transaction. Thread lists are sorted by last activity descending, then ID descending. The list returns up to 12 threads per page, at most ten pages, and the database retains up to 120 threads per board.

所有 JSON 接口采用 `{ok:true,data:...}` 或 `{ok:false,error:{code:...}}`。发帖正文最多 2,000 个 Unicode 码点，选填标题最多 120 个码点，请求体最多 32 KiB。公共响应只选择公开字段。管理路径当前返回 403。

JSON responses use `{ok:true,data:...}` or `{ok:false,error:{code:...}}`. Body text is limited to 2,000 Unicode code points, the optional title to 120, and request bodies to 32 KiB. Public responses use explicit field lists. Admin routes return 403.

| Method | Route | Result |
| --- | --- | --- |
| GET | `/api/boards` | Board directory |
| GET | `/api/boards/:slug/threads?page=1` | Paginated threads |
| GET | `/api/threads/:id` | Thread detail |
| POST | `/api/boards/:slug/threads` | 201 for `{content,title?}` with a valid owner session and same-origin request |

## 验证 / Verification

```sh
npm run check
npm test
npm run deploy -- --dry-run
```

集成测试在独立临时目录运行 Wrangler 和本地 D1。云端部署后的复核请使用独立测试库，避免触发真实帖子的淘汰。

Integration tests run Wrangler and local D1 in a temporary directory. For remote write checks, use the separate test database to avoid evicting live threads.

规则草案 / Policy drafts · [简体中文](docs/zh-CN/community-rules.md) · [English](docs/en/community-rules.md)
