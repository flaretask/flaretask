# 在电脑上运行第一个任务

先在自己的电脑上跑通一个真实的后台任务。你会传给 FlareTask 两个数字（`2` 和 `3`），只要看到 **2.50** 出现，就说明本地环境一切正常——不用注册 Cloudflare 账号，不花钱，也不用安装 Docker。

## 1. 打开终端

如果电脑上还没有 [Node.js 24](https://nodejs.org/zh-cn/download)，先下载安装（安装包里自带 `npm`）。Mac 用户打开「终端（Terminal）」，Windows 用户打开「PowerShell」或「命令提示符」。如果刚装完 Node.js，记得关掉旧窗口、重新打开一个终端。

## 2. 创建并启动示例项目

每输入一行按一次回车。如果终端询问是否安装 `create-flaretask`，输入 `y` 回车；提示选择模板时，直接按回车使用默认模板。

```sh
npm create flaretask@latest my-jobs
cd my-jobs
npm run dev
```

新建的 `my-jobs` 文件夹里最关键的只有两个文件：
- `workers/report.ts`：你的后台任务代码（定义了一个叫 `report.summary` 的平均值计算任务）。
- `trigger.ts`：模拟你的网站后端，负责把 `[2, 3]` 发给 `report.summary`。
- `npm run dev` 会在本机启动完整的本地调度器与可视化控制台，并自动跑一次示例。

## 3. 查看运行结果

在终端里找到 **Succeeded** 和 **2.50**。同时浏览器会自动打开本地控制台（如果没自动弹出，直接点终端里的 **Dashboard** 链接）。点开 **report.summary** 这条记录，就能看到任务的返回值：

```json
{ "count": 2, "mean": "2.50" }
```

`count` 表示一共传了几个数字，`mean` 是算出来的平均值。

回到终端按 **Ctrl+C** 即可停止本地服务，刚才生成的代码都保存在 `my-jobs` 文件夹里。接下来，你可以[一键把它部署到自己的 Cloudflare 账号](./deploy)，也可以先[在本地改改代码试试](./customize)。

## 如果哪一步卡住了

- **提示找不到 `npm`，或提示 Node.js 版本过低。** 新开一个终端窗口运行 `node -v`。本地开发运行器推荐 **Node.js 24**（最低 `22.19.0`），一行命令切换版本的方法见[常见问题排查](./troubleshooting)。
- **提示 `my-jobs already exists`（文件夹已存在）。** 想继续用刚才的项目，直接执行 `cd my-jobs` 和 `npm run dev`；想全新创建一个，把命令里的 `my-jobs` 换成新名字即可。
- **网络拉取 `npm create` 不顺畅，想直接用压缩包？** 点击[下载入门项目 ZIP](/flaretask-starter.zip)，解压后在 `flaretask-starter` 文件夹内打开终端，运行这两行命令：

```sh
npm install
npm run dev
```
