import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import sharp from "sharp";
import { app } from "../server.mjs";

let server;
let baseUrl;
let validImage;
const originalFetch = globalThis.fetch;
const originalKey = process.env.DEEPSEEK_API_KEY;
const originalOrigins = process.env.ALLOWED_ORIGINS;
const originalHourLimit = process.env.VISION_MAX_PER_HOUR;
const originalConcurrentLimit = process.env.VISION_MAX_CONCURRENT;
const label = {
  status: "needs_review",
  basis: { amount: 100, unit: "g", columnLabel: "每100克" },
  energy: { value: 418.4, unit: "kJ" },
  proteinG: 0,
  fatG: null,
  carbsG: 23.6,
  reviewFields: [{ field: "fatG", reason: "数值被遮挡" }],
};

before(async () => {
  validImage = await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer();
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = originalKey;
  for (const [key, value] of Object.entries({
    ALLOWED_ORIGINS: originalOrigins,
    VISION_MAX_PER_HOUR: originalHourLimit,
    VISION_MAX_CONCURRENT: originalConcurrentLimit,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

function imageForm(bytes, type = "image/png") {
  const form = new FormData();
  form.append("image", new Blob([bytes], { type }), "sample.png");
  return form;
}

test("缺图、错误格式、损坏文件和服务未配置返回对应错误", async () => {
  delete process.env.DEEPSEEK_API_KEY;
  const cases = [
    [new FormData(), 400, "INVALID_IMAGE"],
    [imageForm(Buffer.from("not an image")), 415, "UNSUPPORTED_IMAGE_TYPE"],
    [imageForm(Buffer.from("89504e470d0a1a0a00000000", "hex")), 400, "INVALID_IMAGE"],
    [imageForm(validImage), 503, "RECOGNITION_NOT_CONFIGURED"],
    [imageForm(Buffer.alloc(10 * 1024 * 1024 + 1)), 413, "IMAGE_TOO_LARGE"],
  ];
  for (const [body, status, code] of cases) {
    const response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
  }
});

test("模型真零与缺失返回草稿，格式不一致时返回错误", async () => {
  process.env.DEEPSEEK_API_KEY = "test-key";
  let upstreamValue = label;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://api.deepseek.com/responses");
    const body = JSON.parse(options.body);
    assert.equal(body.model, "deepseek-flash");
    assert.ok(body.input[0].content[1].image_url.startsWith("data:image/png;base64,"));
    return Response.json({
      status: "completed",
      output: [{ content: [{ type: "output_text", text: JSON.stringify(upstreamValue) }] }],
    });
  };
  let response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), label);

  upstreamValue = { ...label, reviewFields: [] };
  response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, "INVALID_MODEL_RESPONSE");

  globalThis.fetch = async () => { throw new DOMException("timed out", "TimeoutError"); };
  response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, "RECOGNITION_TIMEOUT");

  globalThis.fetch = async () => ({
    ok: true,
    json: async () => { throw new DOMException("timed out reading body", "AbortError"); },
  });
  response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, "RECOGNITION_TIMEOUT");
});

test("未知或不支持的基准与上游服务异常有明确结果", async () => {
  process.env.DEEPSEEK_API_KEY = "test-key";
  const missingFields = ["basis", "energy.value", "energy.unit", "proteinG", "fatG", "carbsG"];
  const unknown = {
    status: "needs_review", basis: null, energy: { value: null, unit: null },
    proteinG: null, fatG: null, carbsG: null,
    reviewFields: missingFields.map((field) => ({ field, reason: "无法确定" })),
  };
  let upstream = unknown;
  globalThis.fetch = async () => Response.json({
    status: "completed",
    output: [{ content: [{ type: "output_text", text: JSON.stringify(upstream) }] }],
  });
  for (const status of ["needs_review", "unsupported_basis"]) {
    upstream = { ...unknown, status };
    const response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), upstream);
  }

  upstream = { ...unknown, status: "unsupported_basis", reviewFields: [] };
  let response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 200);
  const normalized = await response.json();
  assert.equal(normalized.status, "unsupported_basis");
  assert.deepEqual(normalized.reviewFields.map((entry) => entry.field), missingFields);
  assert.equal(normalized.proteinG, null);

  upstream = { ...unknown, proteinG: 15 };
  response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, "INVALID_MODEL_RESPONSE");

  globalThis.fetch = async () => Response.json({ error: { message: "private message" } }, { status: 401 });
  response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 502);
  const error = await response.json();
  assert.equal(error.error.code, "RECOGNITION_FAILED");
  assert.match(error.error.message, /鉴权失败/);
  assert.doesNotMatch(JSON.stringify(error), /private message|test-key/);

  globalThis.fetch = async () => { throw new TypeError("network failed"); };
  response = await originalFetch(baseUrl + "/api/labels/recognize", { method: "POST", body: imageForm(validImage) });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, "RECOGNITION_FAILED");
});

test("CORS 仅允许配置的网页和本地同源，预检不调用模型", async () => {
  process.env.ALLOWED_ORIGINS = "https://example.github.io";
  for (const origin of ["https://example.github.io", baseUrl]) {
    const response = await originalFetch(baseUrl + "/api/labels/recognize", {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.match(response.headers.get("access-control-allow-methods"), /POST/);
  }
  for (const method of ["OPTIONS", "POST"]) {
    const response = await originalFetch(baseUrl + "/api/labels/recognize", {
      method,
      headers: { Origin: "https://untrusted.example" },
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    assert.equal((await response.json()).error.code, "ORIGIN_NOT_ALLOWED");
  }
});

test("进程级识别配额限制并发和每小时请求，不信任转发 IP", async () => {
  process.env.DEEPSEEK_API_KEY = "test-key";
  process.env.VISION_MAX_PER_HOUR = "1000";
  process.env.VISION_MAX_CONCURRENT = "1";
  let unblock;
  let entered;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const upstreamPromise = new Promise((resolve) => { unblock = resolve; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    entered();
    await upstreamPromise;
    return Response.json({
      status: "completed",
      output: [{ content: [{ type: "output_text", text: JSON.stringify(label) }] }],
    });
  };
  const first = originalFetch(baseUrl + "/api/labels/recognize", {
    method: "POST", body: imageForm(validImage), headers: { "X-Forwarded-For": "192.0.2.1" },
  });
  await enteredPromise;
  try {
    const second = await originalFetch(baseUrl + "/api/labels/recognize", {
      method: "POST", body: imageForm(validImage), headers: { "X-Forwarded-For": "192.0.2.2" },
    });
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("retry-after"), "5");
    assert.equal((await second.json()).error.code, "RECOGNITION_LIMIT");
  } finally {
    unblock();
  }
  assert.equal((await first).status, 200);
  assert.equal(calls, 1);

  process.env.VISION_MAX_PER_HOUR = "1";
  const overBudget = await originalFetch(baseUrl + "/api/labels/recognize", {
    method: "POST", body: imageForm(validImage), headers: { "X-Forwarded-For": "192.0.2.3" },
  });
  assert.equal(overBudget.status, 429);
  assert.equal((await overBudget.json()).error.code, "RECOGNITION_LIMIT");
  assert.equal(calls, 1);
});
