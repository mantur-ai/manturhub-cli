import { getKey, getBaseUrl } from "./config.js";

// Thin REST client against the ManturHub gateway. Public discovery calls may omit auth.
export async function apiFetch(
  path,
  { method = "GET", body, key, auth = "required", timeoutMs = 30000, headers = {} } = {}
) {
  const apiKey = key === undefined ? getKey() : key;
  if (auth === "required" && !apiKey) {
    throw new Error(
      "未配置 API Key。运行 `manturhub login`，或设置环境变量 MANTURHUB_KEY。"
    );
  }
  const base = new URL(getBaseUrl());
  const url = new URL(path, base.href.endsWith("/") ? base.href : base.href + "/");
  if (url.origin !== base.origin) {
    throw new Error(`拒绝向 ManturHub 之外的地址发送请求: ${url.origin}`);
  }
  const request = (includeKey) =>
    fetch(url, {
      method,
      headers: {
        "X-Mantur-Client": "cli",
        ...(includeKey && apiKey ? { "x-api-key": apiKey } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  const requestWithRetry = async (includeKey) => {
    const attempts = method === "GET" ? 2 : 1;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await request(includeKey);
        const retryable = [429, 502, 503, 504].includes(response.status);
        if (!retryable || attempt === attempts) return response;
        const retryAfterHeader = response.headers.get("retry-after");
        const retryAfter = retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
        await response.body?.cancel();
        await new Promise((resolve) =>
          setTimeout(resolve, Number.isFinite(retryAfter) ? Math.min(retryAfter * 1000, 10000) : 250)
        );
      } catch (error) {
        if (attempt === attempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  };
  let res = await requestWithRetry(true);
  // An expired local key must not block public discovery. Retry only safe optional GETs.
  if (auth === "optional" && method === "GET" && apiKey && res.status === 401) {
    await res.body?.cancel();
    res = await requestWithRetry(false);
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { ok: res.ok, status: res.status, json };
}

// 异步算子只接受已知状态。HTTP 错误、非 JSON object、缺失 status 和未知状态
// 都必须失败关闭，不能因为“不在活动状态集合里”就被误判为成功终态。
const ACTIVE = new Set(["created", "queued", "running", "pending", "processing", "in_progress"]);
const SUCCEEDED = new Set(["succeeded", "success", "completed", "done"]);
const FAILED = new Set(["failed", "error", "cancelled", "canceled"]);

export function classifyJobResponse(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("异步任务状态响应必须是 JSON object");
  }
  if (typeof result.status !== "string" || !result.status.trim()) {
    throw new Error("异步任务状态响应缺少合法的 status");
  }
  const status = result.status.trim().toLowerCase();
  if (ACTIVE.has(status)) return { status, terminal: false, failed: false };
  if (SUCCEEDED.has(status)) return { status, terminal: true, failed: false };
  if (FAILED.has(status)) return { status, terminal: true, failed: true };
  throw new Error(`异步任务返回未知状态: ${result.status}`);
}

export function isFailedJobStatus(status) {
  return FAILED.has(String(status || "").trim().toLowerCase());
}

export function retainBilling(result, fallbackBilling) {
  if (!fallbackBilling || !result || typeof result !== "object" || Array.isArray(result)) return result;
  return result._billing ? result : { ...result, _billing: fallbackBilling };
}

function attachBilling(error, billing) {
  if (billing && error && typeof error === "object" && !error.billing) error.billing = billing;
  return error;
}

export async function pollJob(
  pollUrl,
  { intervalMs = 8000, maxMs = 1200000, onTick, initialBilling } = {}
) {
  const start = Date.now();
  let last = null;
  let lastBilling = initialBilling || null;
  while (Date.now() - start < maxMs) {
    let r;
    try {
      r = await apiFetch(pollUrl, { timeoutMs: 30000 });
    } catch (error) {
      throw attachBilling(error, lastBilling);
    }
    if (!r.ok) {
      throw attachBilling(
        new Error(`异步任务状态查询失败（HTTP ${r.status}）`),
        lastBilling
      );
    }
    last = r.json;
    if (r.json?._billing) lastBilling = r.json._billing;
    let state;
    try {
      state = classifyJobResponse(r.json);
    } catch (error) {
      throw attachBilling(error, lastBilling);
    }
    if (onTick) onTick(r.json);
    if (state.terminal) return retainBilling(r.json, lastBilling);
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  return retainBilling(
    { ...(last || {}), status: (last && last.status) || "timeout", _timeout: true },
    lastBilling
  );
}
