import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "dotenv";
import express from "express";
import multer from "multer";
import sharp from "sharp";

config({ quiet: true });

const prompt = [
  "你是食品包装营养标签的数据提取助手。请只读取用户提供的图片中实际可见的营养成分表，提取“每100克”这一列的能量、蛋白质、脂肪和碳水化合物。",
  "1. 先找到明确标注“每100克”或“每100g”的列头。基准确认后，basis.amount 返回 100，basis.unit 返回 g，basis.columnLabel 保留图片中的原始列头文字。",
  "2. 四项数据必须来自同一个“每100克”列。不使用“每份”、NRV%、其他列或图片外的信息补全数值。",
  "3. 只返回图片中明确可读的数值。标签明确标为 0 时返回数字 0。缺失、遮挡、模糊、不能确定列归属，或包含无法确定精确值的“<”等标记时，对应数值返回 null，并在 reviewFields 中说明。",
  "4. 能量保留包装原始数值及单位。图片同一基准同时明确标有 kcal 和 kJ 时，返回 kcal 数值和单位。只有 kJ 时，返回 kJ 数值和单位。无法确定数值或单位时，相应字段返回 null。",
  "5. proteinG、fatG、carbsG 表示该列中蛋白质、脂肪和碳水的克数。如果包装单位并非克，或无法明确换算为克，返回 null 并提示核对。",
  "6. 若无法确认是否存在“每100克”列，basis 返回 null，四项营养数值返回 null，status 返回 needs_review。若能明确确认标签只有其他基准，status 返回 unsupported_basis，basis 和四项营养数值返回 null。",
  "7. status 的取值：所有字段完整、列归属明确，返回 complete。有字段或基准需要核对，返回 needs_review。明确只有其他基准，返回 unsupported_basis。",
  "8. reviewFields 仅包含确实需要用户核对的接口字段，field 只能使用 basis、energy.value、energy.unit、proteinG、fatG、carbsG。每项附简短中文原因。完整识别时返回空数组。",
  "9. 返回符合指定 JSON Schema 的结果。不要编造数值，不添加食品名称、计算结果、解释或其他字段。",
].join("\n");

const object = (properties) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});
const nullableNumber = { type: ["number", "null"] };
const reviewNames = ["basis", "energy.value", "energy.unit", "proteinG", "fatG", "carbsG"];
const schema = object({
  status: { type: "string", enum: ["complete", "needs_review", "unsupported_basis"] },
  basis: { anyOf: [
    object({ amount: { type: "number" }, unit: { type: "string" }, columnLabel: { type: "string" } }),
    { type: "null" },
  ] },
  energy: object({
    value: nullableNumber,
    unit: { type: ["string", "null"], enum: ["kcal", "kJ", null] },
  }),
  proteinG: nullableNumber,
  fatG: nullableNumber,
  carbsG: nullableNumber,
  reviewFields: { type: "array", items: object({
    field: { type: "string", enum: reviewNames },
    reason: { type: "string" },
  }) },
});

function validResult(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keysMatch = (target, keys) => target && typeof target === "object" && !Array.isArray(target)
    && Object.keys(target).length === keys.length && keys.every((key) => Object.hasOwn(target, key));
  if (!keysMatch(value, ["status", "basis", "energy", "proteinG", "fatG", "carbsG", "reviewFields"])) return false;
  if (!["complete", "needs_review", "unsupported_basis"].includes(value.status)) return false;
  if (value.basis !== null && (!keysMatch(value.basis, ["amount", "unit", "columnLabel"])
    || value.basis.amount !== 100 || value.basis.unit !== "g"
    || typeof value.basis.columnLabel !== "string" || !value.basis.columnLabel.trim())) return false;
  if (!keysMatch(value.energy, ["value", "unit"])) return false;
  if (![null, "kcal", "kJ"].includes(value.energy.unit)) return false;
  const values = [value.energy.value, value.proteinG, value.fatG, value.carbsG];
  if (!values.every((item) => item === null || (typeof item === "number" && Number.isFinite(item) && item >= 0))) return false;
  if (!Array.isArray(value.reviewFields) || value.reviewFields.some((item) =>
    !keysMatch(item, ["field", "reason"]) || !reviewNames.includes(item.field)
    || typeof item.reason !== "string" || !item.reason.trim())) return false;
  const needs = [];
  if (value.basis === null) needs.push("basis");
  if (value.energy.value === null) needs.push("energy.value");
  if (value.energy.unit === null) needs.push("energy.unit");
  for (const field of ["proteinG", "fatG", "carbsG"]) if (value[field] === null) needs.push(field);
  const reviewed = value.reviewFields.map((item) => item.field);
  if (new Set(reviewed).size !== reviewed.length || reviewed.some((field) => !needs.includes(field))
    || needs.some((field) => !reviewed.includes(field))) return false;
  if (value.basis === null && (values.some((item) => item !== null) || value.energy.unit !== null)) return false;
  if (value.status === "complete") return needs.length === 0;
  if (value.status === "unsupported_basis") return value.basis === null;
  return needs.length > 0;
}

class ServiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 0 } });

// CORS restricts browser access. The process-wide quota also covers clients
// that do not send an Origin header and cannot be protected by CORS.
const windowMs = 60 * 60 * 1000;
let windowStart = Date.now();
let requestsInWindow = 0;
let activeRequests = 0;

function positiveLimit(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ServiceError(503, "RECOGNITION_NOT_CONFIGURED", "识别暂不可用，请手动填写。");
  }
  return value;
}

function reserveRecognition() {
  const maxPerHour = positiveLimit("VISION_MAX_PER_HOUR", 60);
  const maxConcurrent = positiveLimit("VISION_MAX_CONCURRENT", 3);
  const now = Date.now();
  if (now - windowStart >= windowMs) {
    windowStart = now;
    requestsInWindow = 0;
  }
  if (requestsInWindow >= maxPerHour) return "hourly";
  if (activeRequests >= maxConcurrent) return "busy";
  requestsInWindow += 1;
  activeRequests += 1;
  return null;
}

app.use("/api/labels/recognize", (req, res, next) => {
  req.requestId = randomUUID();
  res.vary("Origin");
  const origin = req.get("Origin");
  if (origin) {
    const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean);
    let sameOrigin = false;
    try {
      const parsed = new URL(origin);
      sameOrigin = parsed.origin === origin && ["http:", "https:"].includes(parsed.protocol)
        && parsed.host === req.get("Host");
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin && !allowedOrigins.includes(origin)) {
      return next(new ServiceError(403, "ORIGIN_NOT_ALLOWED", "当前网站无法使用识别服务。"));
    }
    res.set("Access-Control-Allow-Origin", origin);
  }
  if (req.method === "OPTIONS") {
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    return res.status(204).end();
  }
  next();
});

app.post("/api/labels/recognize", (req, res, next) => {
  upload.single("image")(req, res, (error) => {
    if (!error) return next();
    if (error.code === "LIMIT_FILE_SIZE") return next(new ServiceError(413, "IMAGE_TOO_LARGE", "图片超过 10 MB，请更换图片。"));
    return next(new ServiceError(400, "INVALID_IMAGE", "请上传一张有效图片。"));
  });
}, async (req, res, next) => {
  const started = Date.now();
  let reserved = false;
  try {
    if (!req.file?.buffer.length) throw new ServiceError(400, "INVALID_IMAGE", "请上传一张有效图片。");
    const buffer = req.file.buffer;
    const jpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const png = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (!jpeg && !png) throw new ServiceError(415, "UNSUPPORTED_IMAGE_TYPE", "请上传 JPEG 或 PNG 图片。");
    try {
      await sharp(buffer, { failOn: "error", limitInputPixels: 40_000_000 }).resize({ width: 1 }).toBuffer();
    } catch {
      throw new ServiceError(400, "INVALID_IMAGE", "图片无法读取，请重新选择。");
    }
    const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) throw new ServiceError(503, "RECOGNITION_NOT_CONFIGURED", "识别暂不可用，请手动填写。");
    const timeout = Number(process.env.VISION_TIMEOUT_MS || 20000);
    if (!Number.isFinite(timeout) || timeout < 1) throw new ServiceError(503, "RECOGNITION_NOT_CONFIGURED", "识别暂不可用，请手动填写。");
    const limitReason = reserveRecognition();
    if (limitReason) {
      const retryAfter = limitReason === "hourly" ? Math.max(1, Math.ceil((windowStart + windowMs - Date.now()) / 1000)) : 5;
      res.set("Retry-After", String(retryAfter));
      throw new ServiceError(429, "RECOGNITION_LIMIT", "识别暂时繁忙或已达使用上限，请稍后重试或手动填写。");
    }
    reserved = true;
    const imageUrl = "data:image/" + (jpeg ? "jpeg" : "png") + ";base64," + buffer.toString("base64");
    let response;
    try {
      response = await fetch("https://api.deepseek.com/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
        signal: AbortSignal.timeout(timeout),
        body: JSON.stringify({
          model: process.env.VISION_MODEL?.trim() || "deepseek-flash",
          instructions: prompt,
          input: [{ role: "user", content: [
            { type: "input_text", text: "请识别图片中的营养标签。" },
            { type: "input_image", image_url: imageUrl, detail: "high" },
          ] }],
          reasoning: { effort: "low" },
          text: { format: { type: "json_schema", name: "nutrition_label", strict: true, schema } },
        }),
      });
    } catch (error) {
      if (error.name === "TimeoutError" || error.name === "AbortError") throw new ServiceError(504, "RECOGNITION_TIMEOUT", "识别超时，请重试或手动填写。");
      throw new ServiceError(502, "RECOGNITION_FAILED", "识别暂不可用，请重试或手动填写。");
    }
    if (!response.ok) {
      console.error(JSON.stringify({ requestId: req.requestId, upstreamStatus: response.status, elapsedMs: Date.now() - started }));
      if (response.status === 401) {
        throw new ServiceError(502, "RECOGNITION_FAILED", "识别服务鉴权失败，请检查服务端密钥。");
      }
      if (response.status === 402) {
        throw new ServiceError(502, "RECOGNITION_FAILED", "识别服务额度不足，请检查服务端账户。");
      }
      throw new ServiceError(502, "RECOGNITION_FAILED", "识别暂不可用，请重试或手动填写。");
    }
    let value;
    try {
      const data = await response.json();
      if (data.status !== "completed") throw new Error("incomplete");
      const content = (data.output || []).flatMap((item) => item.content || []);
      if (content.some((item) => item.type === "refusal")) throw new Error("refused");
      value = JSON.parse(content.filter((item) => item.type === "output_text").map((item) => item.text).join(""));
      if (value?.basis === null && ["needs_review", "unsupported_basis"].includes(value.status)
        && value.energy?.value === null && value.energy?.unit === null
        && value.proteinG === null && value.fatG === null && value.carbsG === null
        && Array.isArray(value.reviewFields)) {
        const reviewed = new Set(value.reviewFields.map((item) => item?.field));
        const reason = value.status === "unsupported_basis" ? "标签没有每100克基准。" : "每100克基准无法确认。";
        for (const field of reviewNames) {
          if (!reviewed.has(field)) value.reviewFields.push({ field, reason });
        }
      }
      if (!validResult(value)) throw new Error("invalid fields");
    } catch (error) {
      if (error.name === "TimeoutError" || error.name === "AbortError") {
        throw new ServiceError(504, "RECOGNITION_TIMEOUT", "识别超时，请重试或手动填写。");
      }
      throw new ServiceError(502, "INVALID_MODEL_RESPONSE", "识别结果异常，请重试或手动填写。");
    }
    console.info(JSON.stringify({ requestId: req.requestId, status: "success", elapsedMs: Date.now() - started }));
    res.json(value);
  } catch (error) {
    next(error);
  } finally {
    if (reserved) activeRequests -= 1;
  }
});


let diagnosticUsed = false;
app.post("/api/diagnostics/key-match", express.json({ limit: "1kb" }), (req, res) => {
  res.set("Cache-Control", "no-store");
  if (diagnosticUsed) return res.sendStatus(404);
  const { nonce, proof } = req.body || {};
  if (typeof nonce !== "string" || typeof proof !== "string" || !/^[0-9a-f]{64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(proof)) return res.sendStatus(400);
  diagnosticUsed = true;
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  if (!key) return res.status(503).json({ configured: false });
  const expected = createHmac("sha256", key).update(Buffer.from(nonce, "hex")).digest();
  return res.json({ match: timingSafeEqual(expected, Buffer.from(proof, "hex")) });
});

app.use(express.static(join(process.cwd(), "public")));
app.use((error, req, res, _next) => {
  const known = error instanceof ServiceError;
  const status = known ? error.status : 500;
  const code = known ? error.code : "INTERNAL_ERROR";
  const message = known ? error.message : "服务暂不可用，请重试。";
  console.error(JSON.stringify({ requestId: req.requestId, code }));
  res.status(status).json({ error: { code, message, requestId: req.requestId || randomUUID() } });
});

export { app };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, "0.0.0.0", () => console.log("每日营养已启动：http://localhost:" + port));
}
