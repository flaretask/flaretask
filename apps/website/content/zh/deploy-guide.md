# 部署全流程与避坑指南

这一页专门为你讲透 **「怎么把 FlareTask 部署到 Cloudflare，以及中间每一步可能遇到什么问题、怎么当场解决」**。无论你是刚跑完 `my-jobs` 入门项目的新手，还是准备把后台任务部署进已有的 Next.js 项目，跟着这一页从头走到尾就够了。

## 1. 部署前：花 2 分钟确认 Cloudflare 账号三项开关

FlareTask 100% 部署在你自己的 Cloudflare 账号下——**不需要装 Docker，不需要买服务器，也不需要手动建数据库**。但在第一次敲部署命令前，请先打开 [Cloudflare 控制台](https://dash.cloudflare.com/) 确认开通了以下三项（只需点一次，以后永久有效）：

| 必开项 | 为什么要开 | 在 Cloudflare 后台哪里点 |
| --- | --- | --- |
| **1. Workers Paid 付费套餐** *（基础月费 $5 起）* | 后台任务运行在 Cloudflare Containers 容器与队列中，免费套餐不支持开启容器 | 左侧菜单 **Workers & Pages** → **Plans（套餐）** → 订阅开通 **Workers Paid** |
| **2. 激活 `workers.dev` 子域名** *（全新账号最容易漏掉！）* | 不用自己买域名配 DNS，就能给你的任务分配一个专属 HTTPS 地址 | 左侧菜单 **Workers & Pages** → **Overview（概览）** → 如果页面右侧提示设置 `*.workers.dev` 名称，填一个保存即可 |
| **3. 开通 R2 对象存储** | 用来存放打包好的任务代码、实时日志和生成的文件（每月自带免费额度，轻量使用通常 $0） | 左侧菜单 **R2 Object Storage** → 点击激活开通 R2 |

> [!TIP] 本机电脑只需确认 Node.js 版本
> 在终端运行 `node -v`，确保版本为推荐的 **Node.js 24**（最低 `22.19.0`）。如果版本偏低，用 `nvm install 24 && nvm use 24` 切换即可；本机**不需要**安装 Docker Desktop，也**不需要**全局安装 Wrangler。

## 2. 选择你的部署起点（新项目 vs 已有网站项目）

### 情况 A：部署 `npm create flaretask@latest` 创建的独立任务项目

在你的 `my-jobs` 文件夹里（如果本地 `npm run dev` 还在跑，先按 **Ctrl+C** 停掉）：

```sh
# 可选：不联网、不登录，先在本机空跑检查一遍哪些任务和定时计划会被打包
npm run deploy -- --dry-run

# 正式一键部署到 Cloudflare
npm run deploy
```

### 情况 B：在已有的 Next.js / Node.js 项目里直接部署

如果你把 `workers/` 任务文件夹直接建在了现有的网站仓库内部：

```sh
# 1. 在项目里安装一次 SDK 与 CLI 工具
npm install @flaretask/sdk
npm install --save-dev @flaretask/cli

# 2. 先本地预览，再一键部署上云
npx flaretask deploy --dry-run
npx flaretask deploy
```

## 3. 敲下部署命令后，终端每一步会发生什么？

第一次部署时了解终端里每一步在干什么，心里就完全有底了：

1. **第一步：浏览器弹出授权登录（`Sign in to Cloudflare in your browser…`）**
   - 浏览器会自动打开 Cloudflare 官方工具 **Wrangler** 的授权页。
   - FlareTask 只申请创建任务资源所需的最小权限（Workers、D1、Queues、Containers），**绝不会申请修改你的域名 DNS 或账单权限**。
   - 点击 **Allow（允许）** 后回到终端；如果你名下有多个 Cloudflare 账号，输入对应的数字序号回车选择。
2. **第二步：核对任务与定时清单（`Deploy to production in account …? [y/N]`）**
   - 终端会列出本次要上线的任务（`Tasks to publish`）和定时任务（`Schedule`）。
   - 入门项目里自带的 `workers/tour.ts` 演示任务和示例定时计划会被**自动跳过**，绝不会误发到线上乱跑。
   - 核对无误后输入 **`y`** 并按回车开始创建资源（如果反悔了，直接按回车即可取消，不会改动云端任何东西）。
3. **第三步：自动建站与 `21 × 2 = 42` 真机自检 *（仅首次部署需等 2～3 分钟）***
   - FlareTask 自动为你创建独立的 D1 数据库、R2 存储桶、消息队列、网关 Worker 以及 Node.js 24 容器池（默认支持 4 个容器同时并行）。
   - 在正式启用你的业务任务之前，系统会先往云端容器发一道无害的算术测试题——当你看到 **`Cloud check passed: 21 × 2 = 42.`**，说明云端容器真的拉起来并算对答案了！
4. **第四步：正式上线（`Your tasks are live.`）**
   - 终端打印出你的云端控制台 `Dashboard` 地址与 `API` 地址，并把连接密钥安全保存在本地 `.flaretask/` 隐藏目录中（已自动写入 `.gitignore` 防止误传 GitHub）。

## 4. 部署开始前与登录阶段的常见报错

### 报错 `Cloudflare GET /containers/me failed (HTTP 403)` 或 `/r2/buckets failed`

- **原因**：当前选中的 Cloudflare 账号还是免费版（未开通 $5 Workers Paid 套餐）、还没点击激活过 R2 存储，或者你登录的是团队子账号且没有容器/R2 管理权限。
- **解决办法**：按上面**第 1 节表格**在 Cloudflare 网页后台把开关补齐，回到原终端重新运行 `npm run deploy` 即可。

### 报错 `Open Workers & Pages in the Cloudflare dashboard and set a workers.dev address`

- **原因**：刚注册的全新 Cloudflare 账号默认还没有生成 `*.workers.dev` 子域名。
- **解决办法**：打开 [Cloudflare 控制台](https://dash.cloudflare.com/) → 点开左侧 **Workers & Pages**，按页面提示取一个子域名名字（10 秒搞定），然后回来重跑 `npm run deploy`。

### 浏览器没弹出来，或者我在远程 SSH / WSL / 云服务器上操作

- **原因**：默认登录方式需要本机有图形界面浏览器来点击授权。
- **解决办法**：
  - **最省心做法**：直接在你自己带浏览器的 Mac / Windows 电脑终端里执行首次部署。
  - **无浏览器服务器做法**：打开 Cloudflare 后台 **My Profile → API Tokens → Create Custom Token**，创建一个包含账号级 `Workers Scripts`、`D1`、`Workers R2 Storage`、`Queues`、`Cloudflare Containers` 编辑权限及 `Account Settings` 读取权限的 API Token；在终端设置环境变量 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN` 后，再运行 `npm run deploy` 即可免浏览器完成部署。

### 提示 `Your sign-in needs more permissions. Sign in again for FlareTask in your browser? [y/N]`

- **原因**：你电脑上以前登录过旧版 Wrangler，当时缓存的旧登录凭证里没有包含新版 Containers 或 Queues 权限。
- **解决办法**：直接输入 **`y`** 回车，在弹出的浏览器里重新点一次 Allow 即可（FlareTask 使用独立的 `flaretask` 登录档案，不会影响你电脑上其他 Wrangler 项目）。

### 提示 `Automatic setup requires a clean terminal`（自动部署需要干净的终端）

- **原因**：你当前这个终端窗口里已经手动 export 过 `TASK_PLATFORM_API_URL` 或 `TASK_PLATFORM_API_KEY` 环境变量，CLI 会以为你要走 CI 模式连接外部已建好的服务器。
- **解决办法**：**新开一个干净的终端窗口**，进入项目目录再跑 `npm run deploy` 即可。

### 提示 `No deployable tasks found`（找不到任务）或 `sharp` 等原生模块报错

- **找不到可部署任务**：检查 `workers/` 目录下是否用固定字符串 ID 直接导出了任务（如 `export const myTask = task({ id: "my.task", ... })`）。注意：未修改过的 `workers/tour.ts` 仅供本地演示，部署时会自动排除！可先跑 `npm run scan` 查看识别出的任务列表。
- **Windows / Mac 打包 Linux 原生依赖报错**：云端容器是 **Linux (`linux/amd64`)** 系统。`openai`、`resend`、`zod` 等纯 JS/TS 包跨平台直接可用；对于 `sharp` 等含 `.node` 原生二进制的依赖，`flaretask build` 会自动识别 `.node` 插件、支持 pnpm 与 Monorepo 工作区，并在 Windows/macOS 上自动将对应的 Linux 可选平台包隔离拉取并缓存至 `.flaretask/cache/linux-deps`。若使用了 npm 上没有预编译 Linux 二进制的私有原生包，请在 Linux CI（如 GitHub Actions `ubuntu-latest`）中执行部署。

## 5. 部署进行到一半卡住、断网或账号冲突怎么办？

### 停在 `Running the cloud check` 或 `Waiting for the new cloud endpoint` 一分多钟没动，是不是死机了？

- **千万别急着按 Ctrl+C！** 第一次部署时，Cloudflare 需要把刚刚新建的 `workers.dev` 地址同步到全球边缘节点，同时第一次冷启动拉起你的容器实例，这个过程正常就需要 **30 秒到 2 分钟**。CLI 内部正在自动重试等待结果，耐心等它跑出 `21 × 2 = 42` 即可。

### 部署到一半家里断网了 / 不小心关掉了窗口，重跑会建出两套重复扣费的资源吗？

- **最重要的一条铁律：中途失败时，千万不要删除项目里的 `.flaretask/` 文件夹！**
- `.flaretask/.local-data/cloud/production/` 里精确记录了已经创建到哪一步、每个云资源叫什么名字。网络恢复后，只要在**同一个文件夹**里再次运行 `npm run deploy`（或 `npx flaretask deploy`），它就会自动复用已建好的资源，从刚才断开的那一步无缝接着往下跑！
- 如果你决定干脆不部署了，在同一个文件夹运行 `npm run remove` 也能把建了一半的资源安全清理掉。

### 提示 `The signed-in account does not match this deployment` 或缺少部署记录

- **账号不一致**：一个项目文件夹首次部署成功后，`.flaretask/` 就会绑定当时的 Cloudflare 账号，防止你下次不小心把代码发错到另一个账号里。若确实想换新账号部署，请先用原账号运行 `npm run remove`（或新建一个干净项目目录）。
- **换电脑开发找不到 `.flaretask/` 记录**：因为安全原因 `.flaretask/` 默认不会提交到 Git。换新电脑拉取仓库后，只需在项目目录运行 **`npx flaretask link`**，CLI 会直接从你的 Cloudflare 账号自动发现已有部署并签发新密钥，无缝接续发布且不影响线上正在使用的旧密钥！

## 6. 部署成功之后：拿密钥、改代码重发、配环境变量与扩容

看到 **`Your tasks are live.`** 之后，日常最高频的 4 个操作都在这里：

```sh
# 1. 一键导出给 Next.js 或网站后端使用的 API 地址与密钥到 .env.local
npm run env -- --write .env.local

# 2. 打开云端可视化控制台，看实时日志、在 Secrets 页填写 OPENAI_API_KEY / RESEND_API_KEY
npm run dashboard

# 3. 改完任务代码后再次发布更新（云资源已就绪，后续更新通常只需 5～15 秒！）
npm run deploy

# 4. 业务量上来了想同时并行跑更多任务？一行命令把最大并行容器数从默认 4 个调大到 8 个
npm run deploy -- --cap 8
```

*（如果在已有网站仓库内使用 `@flaretask/cli`，把上面的 `npm run ...` 换成 `npx flaretask env --write .env.local`、`npx flaretask dashboard` 和 `npx flaretask deploy` 即可。）*

> [!NOTE] 为什么本地好好的，部署上云后任务报错读不到 `OPENAI_API_KEY`？
> 写在你网站 `.env.local` 里的变量只留在你的网站服务器上，**不会自动上传进 Cloudflare 的任务容器里**！运行 `npm run dashboard` 打开云端控制台，切到 **Secrets** 标签页把第三方 API Key 填进去保存，**不需要重新部署代码**立即生效——详见[调用外部 API 与密钥](./secrets)。

## 7. 试用结束：如何一键把所有云资源删干净？

如果只是体验测试，测完想确保 Cloudflare 账号上不留任何残余资源、不再产生后续存储或运行费用：

1. 先停掉向它发请求的网站或脚本，等正在运行的任务跑完。
2. 在当时的项目文件夹里运行：

```sh
npm run remove
```

*（已有项目内运行 `npx flaretask remove`。）*
3. 核对终端显示的 Cloudflare 账号尾号与服务名，手动输入 **`delete production`** 并回车。

FlareTask 会自动把本次部署创建的 Worker、容器应用、消息队列、D1 数据库以及 R2 存储桶里的任务包和日志全部永久清理干净，同时完整保留你电脑上的本地代码。

> [!DETAILS] 下一步：配置 GitHub Actions 自动部署、绑定自定义域名与一键回滚
> 手动部署跑顺之后，如果你想每次 `git push` 自动更新任务（且无需在 GitHub 里存放高权限 Cloudflare 账号 Token！）、绑定自己的正式域名，或者在发版出错时秒级回滚到历史版本，请继续阅读[多环境发布、CI 自动部署与版本回滚](./deployment)。
