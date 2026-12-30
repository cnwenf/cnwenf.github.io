# cnwenf · 工程笔记

[中文首页](https://cnwenf.github.io/) · [English](https://cnwenf.github.io/en/) · [中文 RSS](https://cnwenf.github.io/zh/rss.xml) · [English RSS](https://cnwenf.github.io/en/rss.xml)

使用 Node.js 24 和 npm。运行 `npm ci` 安装依赖，`npm run dev` 启动开发服务器。运行 `npm run build` 构建页面、Pagefind 索引、站点地图和订阅源并检查链接。用 `npm run preview` 查看带全文搜索的构建结果。

## 管理文章

- 中文 Markdown 放在 `src/content/blog/zh/`，英文放在 `src/content/blog/en/`。文件名只用小写英文字母、数字和短横线。同名文件自动互链，单语文章可独立发布。
- Markdown 顶部用两行 `---` 包住 YAML 元数据。填写 `title`、`description` 和带引号的 `date`（YYYY-MM-DD）。只有显式设置 `draft: true` 才会隐藏。静态图片放在 `public/images/`。
- 本仓库公开。草稿标记只影响站点展示，仓库文件和提交历史仍然公开。私人材料和未获授权的工作内容保留在仓库之外。
- 推送至 `main` 后 [Actions](https://github.com/cnwenf/cnwenf.github.io/actions) 自动构建并发布到 GitHub Pages。
- 站点地图为 [sitemap-index.xml](https://cnwenf.github.io/sitemap-index.xml)。配置独立域名时一起更新 `astro.config.mjs`、`public/robots.txt` 和 Pages 域名。

## 文章阅读量

文章页在首次可见时向 [Vercount](https://www.vercount.one/) 发送一次公开的规范网址，按中英文版本分别累计浏览次数（PV）。刷新会再次计数，跳转章节不会。首页、RSS 和本地预览不计数。

请求不带 Cookie、来源页、查询参数或锚点，不统计独立访客。服务端可以看到访问 IP。统计被拦截或超时时只显示日期，不重试。

## Publishing

Use Node.js 24. Run `npm ci`, then `npm run dev`. Run `npm run build` and `npm run preview` to test full-text search. Add Markdown under `src/content/blog/en/` or `zh/`. Use the same slug for translations and supply a title, description and quoted ISO date in front matter. A push to main deploys the site. All repository files, including drafts, are public.
