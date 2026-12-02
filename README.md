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

复制该配置到独立测试 Worker，修改 Worker 名并绑定一个独立的测试 D1，完成迁移和部署。对该测试 Worker 执行以下命令，根据提示输入至少 32 字符的随机共享密钥。通过私下渠道向授权测试者提供密钥，测试者可从任意板块的发帖表单匿名投稿。设置或删除密钥时请确认目标 Worker。

For authorized writes, copy the config for a separately named test Worker with a separate D1 database, then apply migrations and deploy that test instance. Run the following against the test config and enter a random shared key of at least 32 characters when prompted. Give the key privately to test participants. The form accepts it without user accounts or identity data.

```sh
npx wrangler secret put POSTING_KEY --config wrangler.test.jsonc
# 关闭测试写入 / Disable test posting
npx wrangler secret delete POSTING_KEY --config wrangler.test.jsonc
```

共享密钥授权整个测试组。数据库以 UTC 分钟为单位提供全站每分钟 10 条成功写入的配额。分钟边界两侧各有独立配额。密钥泄露可由运营方轮换或删除。应用层不收集 IP、不保存发帖密钥到浏览器存储，Worker 请求日志和追踪在默认配置中关闭。D1 平台恢复能力遵循 Cloudflare 自身的数据保留服务。

The shared key grants posting access to the test group. The database allows ten successful posts per UTC clock minute across all boards, with a separate allowance on either side of a minute boundary. Rotate or delete a compromised key. The application collects no IP addresses and does not retain the key in browser storage. Worker request logs and traces are disabled in the supplied configuration. Provider-level recovery retention follows Cloudflare's D1 service.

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
| POST | `/api/boards/:slug/threads` | 201 for `{content,title?}` with a valid bearer posting key |

## 验证 / Verification

```sh
npm run check
npm test
npm run deploy -- --dry-run
```

集成测试在独立临时目录运行 Wrangler 和本地 D1。云端部署后的复核请使用独立测试库，避免触发真实帖子的淘汰。

Integration tests run Wrangler and local D1 in a temporary directory. For remote write checks, use the separate test database to avoid evicting live threads.

规则草案 / Policy drafts · [简体中文](docs/zh-CN/community-rules.md) · [English](docs/en/community-rules.md)
