# FlareTask website

Static English-first product pages, examples, release notes and searchable developer documentation. The Chinese site lives under `/zh`. The dashboard is served separately at `/console` on a FlareTask control plane. The live task panel on the homepage and Examples page calls [a dedicated gateway](../playground/README.md). The animated architecture diagram illustrates dispatch without provisioning hosts.

## Run locally

Use Node.js 24 (minimum 22.19.0) and npm. From the repository root, run the following commands.

```sh
npm ci
npm run site:dev
```

Open [the homepage](http://127.0.0.1:8790/), [docs](http://127.0.0.1:8790/docs) or [Chinese quickstart](http://127.0.0.1:8790/zh/docs/quickstart). The build generates the static assets in `apps/website/dist`. Run `npm run site:build` after editing source content.

## Verify

```sh
npm run site:check
npm -w @flaretask/website run test:ui
```

Local static builds do not have a production service binding. The UI tests provide test responses for the task panel. To exercise the deployed site, run `node apps/website/live.test.mjs --live` from the root. This explicit smoke test sends three real jobs to the public sandbox and consumes its quota.

The first command builds the SDK, CLI, site and downloadable starter, checks links, sections and the ZIP, and runs a Wrangler deployment dry run. The second exercises the running local site in headless Chrome, including mobile viewports. It needs a local Chrome or Playwright Chromium installation.

## Publish only the website

The [Wrangler configuration](./wrangler.jsonc) targets a separate Worker named `flaretask-website` with [Cloudflare Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). It binds no databases, queues, buckets or secrets. Review the account and Worker name before the first deployment. Set `SITE_ORIGIN` to the final HTTPS origin to emit a sitemap and absolute canonical and social metadata. Omit this optional variable for a preview with no fixed domain.

```sh
npm run site:deploy
```

The deploy command validates the build and uploads the generated assets. With Workers Builds, run `npm ci` at the repository root and use `npm run site:build` and `npm run site:deploy`. Never upload the repository root as static content.

## Create a portable release

Run `npm run site:pack` at the repository root to create `dist/FlareTask-website.zip`. This includes the checked site assets, the standalone configuration and deployment instructions. Extract it to a new folder and run `npx wrangler@4 deploy --dry-run` there. Confirm your target Cloudflare account and Worker name before running `npx wrangler@4 deploy`. To enable live runs on your own domain, deploy the gateway separately and route the same-origin API to it. Without it, execution reports an unavailable service. For a custom origin, set `SITE_ORIGIN` before packaging.

## Edit content

- `architecture.mjs` renders the pixel-art task diagram. `flow.css` and `flow.js` load only on the homepage. The mode selector changes the Cloudflare boundary around one live task tree. Managed execution uses three simulated container slots. Self-hosted execution uses zero to four simulated servers. The scheduler, queue and counters persist when switching. Active runs finish on their original executor. A simulated website or API submits a request every 750 ms and pauses while there are 12 waiting runs. The demo does not provision hosts, use credentials or submit tasks.
- `pages.mjs` renders the homepage, examples, changes and documentation layout. `theme.mjs` contains navigation, metadata and code highlighting.
- Add each guide in `content/en` and `content/zh` with a shared slug. Start with an H1, an introductory paragraph, then H2 sections. Use `[link](./tasks)` for internal guides. Register the slug once in `theme.mjs`.
- English and Chinese search indexes are generated at build time. Raw Markdown is available under `/docs/<slug>.md` and `/zh/docs/<slug>.md`. The language index is `/llms.txt`.
- `landscape.mjs` renders the original pixel artwork locally. Lucide icons, Geist and Geist Mono ship with their license files. The website loads no external fonts, scripts or trackers.
- `starter.mjs` packages the SDK, protocol and CLI module graphs, the local Worker and Supervisor bundles, migrations, tour tasks and MIT license. It excludes operator credentials and deployment state. `check.mjs` validates links and ZIP contents. After a full `npm run build`, run `npm run test:first-run` from the repository root to check that the website and project generator ship the same working project.
