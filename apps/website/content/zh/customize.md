# 修改你的任务

在写全新业务之前，我们先动手做两个极小的改动，感受一下「改代码 → 保存自动验证 → 一键更新上云」的完整手感：先换一组输入的数字，再让任务多返回一个总和 `total`。

## 1. 换一组输入的数字

在 `my-jobs` 文件夹里重新启动本地开发模式：

```sh
npm run dev
```

用 VS Code、Cursor 或任意编辑器打开 `my-jobs` 文件夹。打开 `trigger.ts`，找到 `rows: [2, 3]`，把它改成 `rows: [4, 8]` 并**保存文件**。

看一眼终端：每次保存文件，FlareTask 都会自动帮你重跑一次，终端里立刻算出了新的平均值 **6.00**。

## 2. 修改任务的返回值

接着打开 `workers/report.ts`。找到 `run` 函数里的 `return` 那一行，在末尾加上 `total: sum`：

```ts
return { count: rows.length, mean: (sum / rows.length).toFixed(decimals), total: sum }
```

保存文件，再看终端或本地浏览器控制台，返回值已经实时变成了：

```json
{ "count": 2, "mean": "6.00", "total": 12 }
```

> [!TIP] 一句话分清这两个文件的角色
> - `workers/report.ts` 是**干活的后台任务**：决定收到数据后怎么处理，上线后运行在 Cloudflare 容器里。
> - `trigger.ts` 是**派活的调用方**：在真实项目里，你的 Next.js Server Action 或后端接口就扮演这个角色，把用户提交的数据传给后台任务。

## 3. 把改动发布到云端

按 **Ctrl+C** 停止本地 `npm run dev`。如果你前面已经[部署到了 Cloudflare](./deploy)，依次执行下面三行命令，就能把新代码更新上云并验证：

```sh
npm run deploy
npm run trigger
npm run dashboard
```

打开云端控制台里最新的一条 **report.summary** 记录，就能看到 `"total": 12` 已经生效。接下来，我们看看怎么[从你自己的网站后端调用它](./connect)！
