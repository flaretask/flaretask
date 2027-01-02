# 部署到 Cloudflare

现在把刚才在本地跑通的任务一键部署到你自己的 Cloudflare 账号上。部署完成后，就算你合上电脑，云端任务也会 24 小时待命，随时供你的网站调用。

## 部署前确认一件事

确保你已经跟着上一篇[在电脑上运行](./quickstart)看到了 `2.50`，并在终端按了 **Ctrl+C** 停止本地服务，终端当前仍停留在 `my-jobs` 文件夹里。

> [!NOTE] Cloudflare 账号一次性检查清单
> FlareTask 使用 **Cloudflare Workers** 与 **Cloudflare Containers** 运行你的代码，这需要开通 Cloudflare 的 [Workers 付费套餐](https://developers.cloudflare.com/containers/platform/pricing/)（基础月费 $5 起，按实际用量计费）。第一次部署前，打开 [Cloudflare 控制台](https://dash.cloudflare.com/) 确认两件事：
> 1. 点开左侧 **Workers & Pages**，确认账号已经激活过默认的 `workers.dev` 子域名（全新账号点进去设置一次名称即可）。
> 2. 点开左侧 **R2 Object Storage**，确认已开通 R2 存储。
>
> 只需确认这两项，剩下的数据库、队列、容器镜像和密钥全部由 FlareTask 自动创建，电脑上**不需要安装 Docker**。

## 1. 一条命令部署上云

```sh
npm run deploy
```

跟着终端里的三步中文/英文提示走即可：
1. **浏览器授权登录**：如果弹出浏览器窗口，登录你的 Cloudflare 账号并点击授权官方工具 **Wrangler**。回到终端（如果你有多个账号，按提示选一个）。
2. **核对上线清单**：终端会列出即将发布的任务。如果你没改过示例，清单里只有 **report.summary**——本地体验用的演示任务和示例定时计划都会被自动排除，不会误上线。
3. **输入 `y` 确认**：看到 `[y/N]` 时输入 `y` 并回车。第一次部署需要创建云资源并预热容器，大约需要 2～3 分钟，请稍等片刻。

首次部署途中你会看到 `Cloud check passed: 21 × 2 = 42.`，表示云端容器已经成功跑通了内置自检。**一直等到终端显示 `Your tasks are live.`**，你的任务就正式上线了！

> [!TIP] 部署中途卡住了、没弹出浏览器，或者想从已有的 Next.js 项目部署？
> 直接打开专门整理的 **[《部署全流程与避坑指南》](./deploy-guide)**，里面把每一步界面准备、终端提示含义和所有常见报错的解决办法都集中在了一起。

## 2. 在云端跑一次真实任务

```sh
npm run trigger
```

终端很快会打印出 **2.50** 和一个 `runId`（运行编号）。这一次计算已经不是在你电脑上跑的，而是在 Cloudflare 的云端容器里完成的。

## 3. 打开云端可视化控制台

```sh
npm run dashboard
```

终端询问是否帮你复制项目密钥时直接按回车同意，然后在自动打开的网页里把密钥粘贴进 **Project API key（项目 API 密钥）**，点击 **Connect（连接）**。点开列表里的 **report.summary**，就能看到状态为 **Succeeded（成功）**，输出里正是 **2.50**。

## 接下来怎么做？

- **随时改代码、几秒钟更新**：去试试[修改你的任务](./customize)，或者直接看[怎么从你的网站调用它](./connect)。以后改完任务代码，只需再次运行 `npm run deploy`，几秒钟就能更新上线。
- **妥善保留 `.flaretask/` 文件夹**：连接云端所需的项目密钥和资源记录都保存在本地的 `.flaretask/` 目录里（默认已加入 `.gitignore` 不会上传 Git）。如果换电脑开发记得私下备份它，切勿发到公开仓库。
- **不想用了可以一键删干净**：测试完如果想彻底删除本次部署创建的所有云端资源以免继续计费，在 `my-jobs` 里运行 `npm run remove`，按提示输入 `delete production` 即可永久清理，本地代码会完好保留。

> [!NOTE] 开发者预览版说明
> FlareTask 目前处于开发者预览阶段，默认的 `workers.dev` 地址可以直接用于个人产品和服务端后台任务。面向正式客户大规模上线前，可进一步阅读[自定义域名、CI 自动发布与版本回滚](./deployment)。
