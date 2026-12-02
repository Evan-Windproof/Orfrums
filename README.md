# Orfrums

Orfrums（Orfreon + Forums）是一个独立、轻量、面向开源的中英双语匿名论坛，支持自由表达、开放讨论与有限内容存储。无需账号，无个性化推荐或行为画像。Phase 1 提供板块、主题帖、纯文本发帖、规则草案及双语响应式界面。

Orfrums (Orfreon + Forums) is an independent, lightweight, bilingual anonymous forum focused on free expression, open discussion, and bounded content retention. It requires no accounts and uses no personalized recommendations or behavioral profiles. Discussions are plain text and sorted by activity. Board capacity limits drive automatic eviction. Community Rules are public, and moderation provides a 24-hour review window, author appeals and a public log.

正式站点 / Official site · [orfrums.evanwindproof.top](https://orfrums.evanwindproof.top/)

主题按活动时间排序，板块容量有限，旧主题会自动淘汰。社区规则与管理日志公开，审判提供 24 小时回应期限和作者申辩。

许可证 / License · [GNU General Public License v3.0 only](LICENSE) (`GPL-3.0-only`)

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

部署后在正式域名检查首页和 `/api/boards`。正式域名已绑定，Turnstile Widget 需允许实际访问的主机名。现有生产部署使用负责人测试模式。CI 可使用账号 ID 和具备目标账号 Workers 部署及 D1 权限的 Cloudflare API Token，通过 CI 密钥配置。

After deployment, check the home page and `/api/boards` on the official domain. The bound domain must be allowed on the Turnstile widget. The current production deployment uses owner-only testing mode. For CI, store the account ID and a scoped Cloudflare API token with Workers deployment and D1 permissions in the CI secret store.

### 授权发帖测试 / Authorized posting tests

通过 Wrangler 的 `POSTING_MODE` 变量选择发帖模式。当前生产部署为 `testing`。未设置或配置错误的模式一律回退到 `closed`。

Set the Wrangler variable `POSTING_MODE` to choose who can post. The production deployment uses `testing`. Missing or invalid mode values fall back to `closed`.

| 模式 / Mode | 写入权限 / Write access |
| --- | --- |
| `closed` | 只读 / Read-only |
| `testing` | 仅持有效测试会话的负责人 / Owners with a valid test session |
| `public` | 同源请求可发帖，仍受现有验证、限流和容量限制 / Same-origin posting with existing validation, rate limits and retention |

负责人通过同一个 Worker 的 `OWNER_POSTING_SECRET` 开启测试会话。使用随机的 64 位十六进制字符串，例如通过 `openssl rand -hex 32` 私下生成。用浏览器地址栏直接打开 HTTPS 地址的 `/_owner/test-session`，在浏览器验证提示中输入用户名 `owner` 和该 Secret。跳转到板块后，进入任一板块并选择“发起主题”。会话有效期为 30 分钟。轮换或删除 Secret 可撤销全部会话。测试模式下缺少有效 Secret 时，写入关闭。

In testing mode, use the existing Worker's `OWNER_POSTING_SECRET` to start an owner session. Generate a random 64-character hex value privately, for example with `openssl rand -hex 32`. Open `/_owner/test-session` directly in the browser address bar over HTTPS. Enter `owner` and the secret in the browser prompt, then choose a board and start a thread. The session lasts 30 minutes. Rotating or deleting the secret revokes all sessions. Testing mode denies writes when the secret is absent or invalid.

```sh
npx wrangler secret put OWNER_POSTING_SECRET
npx wrangler secret delete OWNER_POSTING_SECRET
```

测试使用现有论坛数据库。请在空闲板块发测试帖，避免触发容量淘汰。既有全站每 UTC 分钟十帖限额仍适用。浏览器不会通过前端脚本保存或读取授权密钥，Worker 请求日志默认关闭。

Testing writes to the existing forum database. Use a board below capacity to avoid triggering retention. The existing global budget of ten posts per UTC clock minute still applies. Frontend scripts neither store nor read the owner secret, and Worker request logs are disabled by default.

## 数据模型与接口 / Data model and API

- `boards` stores localized board names, descriptions, sort order, and creation time. The seed migration contains seven boards.
- `threads` belongs to `boards` and stores optional titles, plain text, two timestamps, moderation status, and a SHA-256 ownership token hash. The browser generates a 256-bit token for each new thread and keeps it locally per thread. D1 only receives its SHA-256 hash. Threads created before this change still accept replies. Their discarded tokens cannot be recovered for OP identification.
- `replies` belongs to `threads` through a cascading foreign key. A write stores the reply and atomically bumps the thread. Reply IDs use a separate, non-reused namespace, and the original thread URLs keep their existing IDs.
- `posting_budget` stores one global minute and counter. The database updates the budget and enforces retention within the thread insert transaction. Thread lists are sorted by last activity descending, then ID descending. The list returns up to 12 threads per page, at most ten pages, and the database retains up to 120 threads per board.

所有 JSON 接口采用 `{ok:true,data:...}` 或 `{ok:false,error:{code:...}}`。发帖正文最多 2,000 个 Unicode 码点，选填标题最多 120 个码点，请求体最多 32 KiB。公共响应只选择公开字段。管理路径当前返回 403。

JSON responses use `{ok:true,data:...}` or `{ok:false,error:{code:...}}`. Body text is limited to 2,000 Unicode code points, the optional title to 120, and request bodies to 32 KiB. Public responses use explicit field lists. Admin routes return 403.

| Method | Route | Result |
| --- | --- | --- |
| GET | `/api/boards` | Board directory |
| GET | `/api/boards/:slug/threads?page=1` | Paginated threads |
| GET | `/api/threads/:id` | Thread detail |
| POST | `/api/boards/:slug/threads` | 201 for `{content,title?}` with a same-origin request and valid posting-mode authorization |

### 回复与引用 / Replies and references

- `GET /api/threads/:id/replies?page=1` returns 12 replies per page in chronological order. Use `?target=123` to resolve a reply to its page.
- `POST /api/threads/:id/replies` takes `{content, request_id}`. Use a fresh UUID for each new reply and reuse it when retrying the same submission. A replay does not bump the thread. Optionally send the original thread proof in `X-Thread-Ownership` to receive a verified OP badge.
- `>>t123` 引用本主题，`>>r123` 或 `>>123` 引用本主题内的回复。使用创建主题时的同一浏览器和站点才能识别 OP。清除浏览器存储会失去本地凭证。
- `REPLY_LIMIT` 的默认值为 300，可配置为 1 至 1000。主题和回复分别使用每分钟写入配额。已达到上限或锁定的主题拒绝新增回复。

## 验证 / Verification

```sh
npm run check
npm test
npm run deploy -- --dry-run
```

集成测试在独立临时目录运行 Wrangler 和本地 D1。云端部署后的复核请使用独立测试库，避免触发真实帖子的淘汰。

Integration tests run Wrangler and local D1 in a temporary directory. For remote write checks, use the separate test database to avoid evicting live threads.

规则草案 / Policy drafts · [简体中文](docs/zh-CN/community-rules.md) · [English](docs/en/community-rules.md)

## 管理与审判 / Administration and review

- 管理后台位于 `/admin`，公开日志位于 `/moderation`。设置独立的 `ADMIN_SECRET` 后，使用该密钥登录后台。请使用密码管理器生成至少 32 个随机字母、数字、下划线或连字符，建议使用 64 字符十六进制密钥。`OWNER_POSTING_SECRET` 仅供发帖测试，两个密钥必须不同。管理会话最长 8 小时，退出会撤销当前会话，轮换密钥会撤销旧会话。
- Set the separate `ADMIN_SECRET` in **Workers & Pages → orfrums → Settings → Variables and Secrets**, as a Secret. A privately generated 64-character hexadecimal value is recommended. From an authenticated Wrangler terminal, use `npx wrangler secret put ADMIN_SECRET`. Use that secret at `/admin`. Keep production posting in `testing`.
- 普通审判使用服务器 UTC 时间，回应期限为 24 小时。每五分钟运行一次定时检查，API 同时核对到期情况。普通争议提交申辩后会保留在等待复审，管理员可以撤销或记录复审理由。
- Public summaries and evidence descriptions must be redacted. Use a rule identifier and version that actually apply. Any verification rules must be marked `TEST-ONLY`. Emergency public events contain an action and risk category, with private notes kept separate. Use immediate deletion for material that cannot be retained safely, and write only a safe description of the reason.
- 容量淘汰或删除后，审判元数据默认保留 30 天。后台可调整保留期限。公开日志保留处置元数据和脱敏摘要，不保留完整帖子。普通数据库日志是追加式操作记录，并不提供密码学防篡改保证。
- Thread and reply authors can respond from the browser that holds the per-post proof. Credentials discarded by earlier repository versions cannot be recovered. The Phase 3 migration is additive and applies with the existing `npx wrangler d1 migrations apply DB --remote` command.

## 社区规则版本 / Community Rules versions

Community Rules v1.0 is a draft. Its effective date requires the project owner's confirmation. The source documents are [简体中文](docs/rules/v1.0/zh-CN.md) and [English](docs/rules/v1.0/en.md). The server rejects new ordinary reviews until an applicable rule version is effective. Emergency safety actions continue to use the existing separate process.

规则的生效日期和待完善条款记录在 `docs/rules/v1.0/metadata.json`。更新前须获得项目负责人确认。执行 `npm run build:rules` 从双语 Markdown 生成网站和服务端规则数据。更新规则时保留已发布版本和历史案件的原始规则编号及版本。

## Phase 5 security settings

The production Worker uses `TURNSTILE_MODE=required`. Configure its managed widget for the exact production hostname and set the Worker bindings `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET`. Set an independent random `RATE_LIMIT_SECRET` of at least 32 characters. Keep the two secrets out of source control. Local Wrangler tests explicitly set `TURNSTILE_MODE=off`; required mode fails closed if verification is unavailable.

The application uses a 60-second thread cooldown, 15-second reply cooldown and 60-second report cooldown per client. The separate site-wide defaults are 10 threads, 30 replies and 20 reports per UTC minute. Administrator authentication allows five failed attempts in a 15-minute window starting at the first attempt and sessions last eight hours. Site-wide limits can throttle legitimate traffic during bursts, and people sharing a network may share a cooldown. The existing five-minute cron removes expired client cooldown rows without deleting formal moderation events. See [/privacy](/privacy) for the app and hosting data practices.
