import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const destination = resolve("dist/pages");
const apiAddress = process.env.NUTRITION_API_BASE_URL?.trim();
if (!apiAddress) {
  throw new Error("请设置 NUTRITION_API_BASE_URL，填写后端 HTTPS 地址。");
}
let url;
try {
  url = new URL(apiAddress);
} catch {
  throw new Error("NUTRITION_API_BASE_URL 必须是有效的后端 HTTPS 地址。");
}
if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
  throw new Error("NUTRITION_API_BASE_URL 必须是 HTTPS 源地址，不能包含路径、凭据或查询参数。");
}

await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp("public", destination, { recursive: true });
await writeFile(resolve(destination, "config.js"), "export const API_BASE_URL = " + JSON.stringify(url.origin) + ";\n");
console.log("GitHub Pages 前端已生成。");
