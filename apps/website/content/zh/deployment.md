# 多环境发布、CI 自动部署与版本回滚

> [!TIP] 第一次把项目部署上云？
> 请直接看 3 分钟就能跑通的[部署到 Cloudflare](./deploy)（只需一行 `npm run deploy`）。只有当你需要配置 **GitHub Actions 自动部署**、**调整容器并发上限**、**绑定自定义域名**或**一键回滚旧版本**时，才需要阅读本章。

## 1. 日常检查、扩容并发与清理环境

在执行过 `npm run deploy` 的项目文件夹中，你可以随时执行以下运维命令：

```sh
# 不联网、不登录，在本机预览即将发布的任务和定时变化
npm run deploy -- --dry-run

# 在线体检 Cloudflare 上的 Worker、数据库、存储与容器状态
npm run cloud -- doctor --name production --remote

# 调整云端同时并行运行的容器实例上限（默认为 4 个，可按需扩容到 8 个等）
npm run deploy -- --cap 8

# 在同一套 Cloudflare 控制面底座上隔离部署 staging / preview 环境
npx flaretask deploy --env staging

# 换新电脑后直接从云端自发现并恢复连接（不会重置线上签名密钥或影响旧 Key）
npx flaretask link
```

- **换电脑或丢失 `.flaretask/` 时无损恢复（`flaretask link`）**：`.flaretask/.local-data/cloud/` 保存着本机部署记录与项目密钥（`project.env`），且默认已写入 `.gitignore`。如果在新电脑拉取代码或误删了 `.flaretask/`，直接执行 **`npx flaretask link`** 即可从 Cloudflare 账号自动发现已有 Worker/D1/R2/Queue 底座，并安全签发一把新的项目密钥，**无需覆盖 `JWT_SIGNING_SECRET`，线上已运行的网站密钥零中断**。
- **多环境与多项目共享同一套控制面**：使用 `--env staging`（或 `--env preview-pr-42`）即可复用同一套 Cloudflare Worker/D1/R2/Queue 部署逻辑隔离的测试环境；多个业务仓库共用一套控制面时可加 `--shared`。
- **彻底删除测试部署**：先停掉发任务的调用方并等在途任务结束，运行 `npm run remove`（或 `npx flaretask remove`），核对账号信息后输入 `delete production`，平台会把云端代码包、日志产物和关联资源全部清理干净，本机代码完好保留。

## 2. 配置 GitHub Actions 自动发布（CI/CD）

第一次在本机跑过 `npm run deploy` 建好云端基础设施后，**GitHub Actions 里根本不需要放高权限的 Cloudflare 账号 Token**！流水线只需要项目级的四个变量（在本地打开 `.flaretask/.local-data/cloud/production/project.env` 或运行 `npm run env` 就能看到）：

1. 在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中添加 `TASK_PLATFORM_API_URL`、`TASK_PLATFORM_API_KEY`、`TASK_PLATFORM_PROJECT_ID` 和 `TASK_PLATFORM_ENV`。
2. 确保项目开发依赖装有 `@flaretask/cli`（`npm install --save-dev @flaretask/cli`），新建 `.github/workflows/deploy-tasks.yml`：

```yaml
name: Deploy FlareTask
on:
  push:
    branches: [main]

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: npm
      - run: npm ci
      - run: npx flaretask deploy
        env:
          TASK_PLATFORM_API_URL: ${{ secrets.TASK_PLATFORM_API_URL }}
          TASK_PLATFORM_API_KEY: ${{ secrets.TASK_PLATFORM_API_KEY }}
          TASK_PLATFORM_PROJECT_ID: ${{ secrets.TASK_PLATFORM_PROJECT_ID }}
          TASK_PLATFORM_ENV: ${{ secrets.TASK_PLATFORM_ENV }}
```

- **智能去重与秒级恢复**：`npx flaretask deploy` 会对任务源码和锁文件计算内容哈希（`taskContentHash`）。如果你执行了 `git revert` 退回到之前发过的代码，CLI 会自动命中云端已有的 `ready` 版本，免去重复上传，并直接将该版本重新切换为线上默认版本！

## 3. 一键回滚到历史版本

每次部署都会生成一个不可变的 `releaseId`。已经在跑的任务会稳妥地用它启动时的旧版本跑完；新触发的任务和 Cron 定时计划则统一走当前的 `defaultReleaseId`。

发现刚上线的新版有 Bug 想立刻切回上一版：
1. 查看最近处于 `ready` 状态的历史版本 ID：

```sh
curl -fsS -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases"
```

2. 将目标 `TARGET_RELEASE_ID` 重新设为默认版本（同时会自动恢复该版本对应的定时任务）：

```sh
curl -fsS -X POST -H "Authorization: Bearer $TASK_PLATFORM_API_KEY" \
  "$TASK_PLATFORM_API_URL/v1/releases/$TARGET_RELEASE_ID/rollback"
```

*（如果需要彻底淘汰某个不再回滚的老版本，可调用 `POST /v1/releases/$OLD_RELEASE_ID/drain` 停止它接收任何锁定版本的新请求。）*

## 4. 蓝绿发布时的版本选择策略（`releaseMode`）

默认情况下，`@flaretask/sdk` 始终调用云端当前激活的默认版本。如果你的网站和后台任务在 CI 里同时发布、希望指定特定版本 `preferredReleaseId` 并允许新请求优雅等待新版本就绪，可选择三种策略：

| `releaseMode` | 行为说明 |
| --- | --- |
| `"strict-with-grace"` *（默认）* | 若指定的版本正在构建校验中，先收下请求（`waiting_release`）最多等 `120 秒`（可设 `5–600` 秒），就绪后立即开跑 |
| `"strict"` | 若指定的版本尚未就绪，立即返回 `409 RELEASE_NOT_READY` |
| `"latest"` | 忽略任何指定版本号，始终使用环境当前的默认版本 `defaultReleaseId` |

## 5. 自定义域名与正式上线建议

- **绑定自定义域名**：一键引导部署默认使用公开的 `workers.dev` 地址，不会改动你的任何现有 DNS。面向正式客户上线时，建议在 Cloudflare 控制台为该网关 Worker 绑定一个[自定义域名（Custom Domain）](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)，实测跑通后再将你网站的 `TASK_PLATFORM_API_URL` 切过去（注意：请保持原 `workers.dev` 开启供容器内部回调，除非同步更新了容器的 `CONTROL_PLANE_CALLBACK_URL`）。
- **配置死信失败告警 Webhook**：通过 [`PUT /v1/webhooks`](./http-releases)（或在 Worker 上配置 `ALERT_WEBHOOK_URL` / `ALERT_WEBHOOK_SECRET`）注册告警地址，当任务因 OOM 内存溢出、超时或重试耗尽进入死信队列（`run.dlq`）时，平台会自动推送带 HMAC-SHA256 签名（`x-flaretask-signature`）的 JSON 告警通知。
- **预览版上线核查**：FlareTask 目前处于开发者预览阶段，建议通过 `--env staging` 与生产隔离、配置死信告警 Webhook，承载核心账务负载前请查阅 [GitHub Roadmap](https://github.com/flaretask/flaretask/blob/main/ROADMAP.md)。

> [!DETAILS] 平台运维参考：从 FlareTask 源码仓库手动管理多套云环境
> 如果你是基础设施维护者，需要从 [FlareTask 源码仓库](https://github.com/flaretask/flaretask) 使用 `CLOUDFLARE_ACCOUNT_ID` 与 `CLOUDFLARE_API_TOKEN` 精细管理命名环境，可使用 `scripts/cloud.mjs`：
>
> ```sh
> node scripts/cloud.mjs plan --name staging-pool --cap 4 --save
> node scripts/cloud.mjs doctor --name staging-pool --remote
> node scripts/cloud.mjs setup --name staging-pool --apply --confirm staging-pool
> ```
>
> 后续扩容或升级使用 `upgrade --name staging-pool --cap 8`，销毁清理使用 `destroy --name staging-pool --apply --confirm delete:staging-pool`。
