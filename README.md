# 每日营养记录 MVP

手机网页识别每 100 克营养标签，支持人工核对、按食用克数计算摄入，以及在当前浏览器的 IndexedDB 保存今日记录。前端可部署到 GitHub Pages，Node.js 识别接口可部署到 Render。

## 本地启动

1. 安装 Node.js 24 和 npm，在项目根目录执行 `npm ci`。
2. 复制 `.env.example` 为 `.env`，在本机填写 `DEEPSEEK_API_KEY`。也可以通过系统环境变量设置，已有环境变量优先。不要将 `.env` 或密钥提交到仓库。
3. 执行 `npm run dev`，访问 `http://localhost:3000`。本地 `public/config.js` 的 `API_BASE_URL` 留空时使用同源接口。
4. 执行 `npm test`，检查上传校验、识别异常、CORS 和用量限制。

识别服务调用 DeepSeek `deepseek-flash`。需要代理时，可在启动前将 `HTTPS_PROXY` 配置为本机代理地址。程序支持 Node 的环境代理和系统证书。

## 部署后端到 Render

1. 将项目源码推送到 GitHub 仓库，确保不包含 `.env`、密钥、测试照片或个人文档。Render 连接仓库后，新建 Web Service 并选择 Free 实例。
2. Node 版本使用 24，构建命令填写 `npm ci`，启动命令填写 `npm run dev`。服务监听 Render 提供的 `PORT`，使用其分配的 `https://...onrender.com` 地址。
3. 在 Render 的 Environment 页面设置 `DEEPSEEK_API_KEY` 为密钥，设置 `VISION_MODEL=deepseek-flash`、`ALLOWED_ORIGINS=https://<GitHub用户名>.github.io`。`ALLOWED_ORIGINS` 填网页的源地址，不含仓库路径，多个来源以逗号分隔。
4. 可选设置 `VISION_TIMEOUT_MS=20000`、`VISION_MAX_PER_HOUR=60`、`VISION_MAX_CONCURRENT=3`。保存配置并部署，验证 `/api/labels/recognize`。

`VISION_MAX_PER_HOUR` 和 `VISION_MAX_CONCURRENT` 限制单个进程的模型调用总数，重启后计数重置，多实例之间互不共享。CORS 约束浏览器读取响应，公开 API 的非浏览器调用仍可能发生。上线时应结合 DeepSeek 的账户用量限制，并按实际使用量调整上限。

## 部署前端到 GitHub Pages

1. 将仓库的 Pages 来源设为 GitHub Actions。工作流 `.github/workflows/deploy-pages.yml` 将 `public/` 构建并发布到 Pages。
2. 在 GitHub 仓库的 Settings → Secrets and variables → Actions → Variables 添加 `NUTRITION_API_BASE_URL`，值为 Render 分配的 HTTPS 源地址，例如 `https://example.onrender.com`。这是公开的接口地址，不能填写密钥，也不能包含路径。
3. 推送到 `main` 或在 Actions 手动运行 `Deploy GitHub Pages`。工作流将该地址写入部署产物的 `config.js`，源码里的本地配置仍为空。发布后的地址通常为 `https://<用户名>.github.io/<仓库名>/`。
4. 更换后端地址时，更新仓库变量并重新运行工作流。更换 Pages 域名或 GitHub 用户名时，同步更新 Render 的 `ALLOWED_ORIGINS` 并重新部署或重启。

也可在本机执行 `$env:NUTRITION_API_BASE_URL='https://example.onrender.com'; node scripts/build-pages.mjs` 生成 `dist/pages`，用于检查最终静态文件。该目录由构建脚本生成，不提交到源码。

## 验收和运行条件

意面每 100 克为 1515 kJ、蛋白质 14.8 克、脂肪 1.2 克、碳水 71.7 克。输入 50 克应显示 181.05 kcal、7.4 克、0.6 克和 35.85 克。识别失败时可手动填写，保存后刷新同一浏览器和站点应恢复记录。

GitHub Pages 和 Render Free 分别受平台的带宽、构建和服务时长限制。Render 免费 Web Service 闲置 15 分钟后休眠，下一次请求唤醒约需一分钟，免费实例时间每工作区每月 750 小时。DeepSeek 调用单独计费。请在各平台检查当前额度和账单条件。

记录保存在当前浏览器，不随站点地址或设备迁移。手机相机和完整在线识别需在发布完成后使用实际 HTTPS 地址验收。

