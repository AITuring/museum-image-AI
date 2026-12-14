# 微博图文独立同步服务

这一目录可单独部署为 Cloudflare Worker。它每小时检查微博账号 `7734200964` 的近期原创、公开、带图微博，把正文和图片存入独立的 D1 与 R2，提供带管理密钥的只读图文页面。它不调用主项目的文物入库 API，也不修改主图库中的原图或人工整理信息。

## 当前能力边界

- 定时与“立即检查新微博”都使用微博旧版 OAuth API `GET https://api.weibo.com/2/statuses/user_timeline.json`。需要**对此接口有读取权限的 OAuth access token**。不能假定微博新版 CLI 的登录凭据适用于这个接口。接口对当前账号的开放权限、长期有效性以及图片字段，还须用真实授权验证。
- 账号只保存原创、公开、带图微博。视频、转发、私密微博与纯文字微博会被跳过。
- 同步会读取前 `SYNC_PAGES` 页（默认 2 页），每轮最多保存或重试 `SYNC_POST_LIMIT` 条带图微博（默认 2 条；已保存且未变化的帖子不占这个额度）。这个小批量配置给 Cloudflare 免费计划的子请求额度留出空间。这是近期增量同步，不是 1804 条历史微博的完整回填。帖子更新后只要仍在检查范围内，正文新版本会留在 `post_versions`。
- 图片采用接口返回的最佳明确地址。若接口只给缩略图，本服务不会声称已获得原片。图片下载、长文或媒体列表不完整时，该帖不写入已完成档案，下次检查重试。
- 图片和页面只对持管理密钥的浏览器开放。密钥登录后使用 7 天有效的 HttpOnly Cookie，不存浏览器 localStorage。微博 access token 只放 Worker Secret。
- 微博授权过期或额度不足时，本服务保留已经保存的图文，记录失败状态。它不会自动刷新微博 token；续期方式取决于实际获批接口。

微博官方说明当前接口访问需要开发者认证、授权与相应服务额度：<https://open.weibo.com/cli/quickstart>。部署 Cloudflare 不会代替这些微博侧条件，也不会自动购买服务。

## 部署

需要 Cloudflare 账号以及可用的微博只读 OAuth token。以下命令均在 `weibo-sync/` 目录运行；不会改动主项目的 `CLOUD_API_BASE_URL`、Vercel 前端或现有 Docker 部署。

1. 运行 `npm install`，再执行 `npm test`。
2. 运行 `npx wrangler login`，在 Cloudflare 控制台完成授权。
3. 运行 `npx wrangler d1 create museum-weibo-sync`，把返回的 database ID 填入 `wrangler.jsonc` 的 `database_id`。再运行 `npx wrangler r2 bucket create museum-weibo-media`。
4. 运行 `npm run db:migrate:remote`，创建帖子、图片版本与同步记录表。
5. 运行 `npx wrangler secret put WEIBO_ACCESS_TOKEN` 和 `npx wrangler secret put ADMIN_TOKEN`。后者使用至少 32 个随机字符；两种密钥都不要贴到对话、日志或 Git 仓库中。
6. 检查 `wrangler.jsonc` 中的 UID、Cron 周期和查询上限，运行 `npm run deploy`。定时任务的时间使用 UTC；默认 `15 * * * *` 表示每小时第 15 分钟运行一次。
7. 打开部署后的 Worker 地址，输入管理密钥，在页面点击“立即检查新微博”，用一条真实长文多图帖核对全文、张数、顺序和大图尺寸。再次检查时应报告跳过，且不新增重复图文。

本地调试：复制 `.dev.vars.example` 为 `.dev.vars` 并自行填入本机测试密钥，运行 `npm run db:migrate:local`、`npm run dev`。`.dev.vars` 已被本目录的 `.gitignore` 排除。仅模拟数据时可以运行 `npm test`，无需微博和 Cloudflare 凭据。

## 验收与上线边界

真实账号尚未在这个 Worker 上完成读取、图片下载、Token 续期、定时任务和云端存储验收。部署需要你自己的 Cloudflare 和微博授权；此仓库目前没有替你创建资源或发布 Worker。正式使用前至少验证一条长文多图、重复运行、源站限流/授权失效恢复，并确认保存的图片符合需要的分辨率。Cloudflare 的 [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) 会按计划调用 `scheduled()`；D1 和 R2 分别负责[索引](https://developers.cloudflare.com/d1/worker-api/)与[图片](https://developers.cloudflare.com/r2/api/workers/workers-api-usage/)。
