import { getMessages } from "./i18n.js";

const API_HOSTS = new Map([
  ["datadoghq.com", "api.datadoghq.com"],
  ["datadoghq.eu", "api.datadoghq.eu"],
  ["us3.datadoghq.com", "api.us3.datadoghq.com"],
  ["us5.datadoghq.com", "api.us5.datadoghq.com"],
  ["ap1.datadoghq.com", "api.ap1.datadoghq.com"],
  ["ap2.datadoghq.com", "api.ap2.datadoghq.com"],
  ["ddog-gov.com", "api.ddog-gov.com"],
  ["us2.ddog-gov.com", "api.us2.ddog-gov.com"],
]);
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_QUERY_LENGTH = 4096;
const MAX_EVENTS = 100;
const TIME_UNITS = new Map([["s", 1000], ["m", 60000], ["h", 3600000], ["d", 86400000]]);
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export class DatadogError extends Error {}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,1024}$/.test(value);
}

function validateQuery(query, messages) {
  if (typeof query !== "string" || !query.trim() || query.length > MAX_QUERY_LENGTH) {
    throw new DatadogError(messages.queryInvalid);
  }
}

function parseTime(value, now, messages) {
  if (value === "now") return now;
  if (typeof value !== "string") throw new DatadogError(messages.timeInvalid);
  const relative = /^now-(\d{1,10})([smhd])$/.exec(value);
  if (relative) return now - Number(relative[1]) * TIME_UNITS.get(relative[2]);
  return parseAbsoluteTime(value, messages);
}

function parseAbsoluteTime(value, messages) {
  const match = ISO_TIME.exec(value);
  if (!match) throw new DatadogError(messages.timeInvalid);
  const fields = match.slice(1, 7).map((part) => Number(part ?? 0));
  const [year, month, day, hour, minute, second] = fields;
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  const normalized = [
    calendar.getUTCFullYear(), calendar.getUTCMonth() + 1, calendar.getUTCDate(),
    calendar.getUTCHours(), calendar.getUTCMinutes(), calendar.getUTCSeconds(),
  ];
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || fields.some((field, index) => field !== normalized[index])) {
    throw new DatadogError(messages.timeInvalid);
  }
  return parsed;
}

function timeWindow(from, to, now, messages) {
  const start = parseTime(from, now, messages);
  const end = parseTime(to, now, messages);
  if (start >= end || end > now || end - start > MAX_WINDOW_MS) {
    throw new DatadogError(messages.windowInvalid);
  }
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString() };
}

/** 固定只读端点和可信站点，避免查询参数变成任意网络请求。 */
export class DatadogClient {
  #apiKey;
  #appKey;
  #baseUrl;
  #timeoutMs;
  #fetch;
  #now;
  #messages;

  constructor({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
    this.#messages = getMessages(env.DD_LANGUAGE);
    if (env.DD_LANGUAGE && !["zh-CN", "en-US"].includes(env.DD_LANGUAGE)) {
      throw new DatadogError(this.#messages.languageInvalid);
    }
    if (!validKey(env.DD_API_KEY) || !validKey(env.DD_APP_KEY)) {
      throw new DatadogError(this.#messages.credentialsMissing);
    }
    const host = API_HOSTS.get(env.DD_SITE ?? "datadoghq.com");
    if (!host) throw new DatadogError(this.#messages.siteInvalid);
    const timeout = env.DD_TIMEOUT_MS ?? "30000";
    if (!/^\d{1,5}$/.test(timeout) || Number(timeout) < 1 || Number(timeout) > 60000) {
      throw new DatadogError(this.#messages.timeoutInvalid);
    }
    this.#apiKey = env.DD_API_KEY;
    this.#appKey = env.DD_APP_KEY;
    this.#baseUrl = `https://${host}`;
    this.#timeoutMs = Number(timeout);
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  async searchLogs(options) {
    return this.#search("/api/v2/logs/events/search", options, false);
  }

  async searchSpans(options) {
    return this.#search("/api/v2/spans/events/search", options, true);
  }

  async #search(path, { query, from = "now-15m", to = "now", limit = 20, cursor }, spans) {
    validateQuery(query, this.#messages);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS) {
      throw new DatadogError(this.#messages.limitInvalid);
    }
    if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 4096)) {
      throw new DatadogError(this.#messages.cursorInvalid);
    }
    const range = timeWindow(from, to, this.#now(), this.#messages);
    // 首次查询允许相对时间；翻页必须显式复用首屏返回的绝对时间，防止 now 移动后漏数据。
    if (cursor !== undefined && (
      typeof from !== "string" || typeof to !== "string" ||
      from.startsWith("now") || to.startsWith("now")
    )) {
      throw new DatadogError(this.#messages.cursorWindowInvalid);
    }
    const page = cursor === undefined ? { limit } : { limit, cursor };
    const details = { filter: { ...range, query }, page, sort: "-timestamp" };
    const body = spans ? { data: { type: "search_request", attributes: details } } : details;
    const result = await this.#request(path, { method: "POST", body: JSON.stringify(body) });
    if (!Array.isArray(result.data) || result.data.length > limit) {
      throw new DatadogError(this.#messages.invalidResponse);
    }
    const status = result.meta?.status;
    return this.#redact({
      ok: true, query, ...range, count: result.data.length,
      hasMore: Boolean(result.meta?.page?.after),
      partial: Boolean(status && status !== "done"), result,
    });
  }

  async queryMetrics({ query, minutes = 15 }) {
    validateQuery(query, this.#messages);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      throw new DatadogError(this.#messages.minutesInvalid);
    }
    const to = Math.floor(this.#now() / 1000);
    const from = to - minutes * 60;
    const params = new URLSearchParams({ query, from: String(from), to: String(to) });
    const result = await this.#request(`/api/v1/query?${params}`, { method: "GET" });
    if (result.status !== "ok" || !Array.isArray(result.series)) {
      throw new DatadogError(this.#messages.invalidResponse);
    }
    return this.#redact({ ok: true, query, from, to, seriesCount: result.series.length, result });
  }

  async #request(path, options) {
    try {
      const response = await this.#fetch(`${this.#baseUrl}${path}`, {
        ...options,
        headers: {
          Accept: "application/json", "Content-Type": "application/json",
          "DD-API-KEY": this.#apiKey, "DD-APPLICATION-KEY": this.#appKey,
        },
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new DatadogError(this.#messages.httpFailed.replace("{status}", String(response.status)));
      }
      return await this.#readResponse(response);
    } catch (error) {
      if (error instanceof DatadogError) throw error;
      throw new DatadogError(this.#messages.requestFailed);
    }
  }

  async #readResponse(response) {
    const chunks = [];
    let size = 0;
    if (!response.body) throw new DatadogError(this.#messages.invalidResponse);
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new DatadogError(this.#messages.responseTooLarge);
      chunks.push(chunk);
    }
    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new DatadogError(this.#messages.invalidResponse);
    }
    if (!isRecord(data)) throw new DatadogError(this.#messages.invalidResponse);
    const errors = data.errors;
    if (data.status === "error" || data.error || (errors && (!Array.isArray(errors) || errors.length))) {
      throw new DatadogError(this.#messages.apiFailed);
    }
    return data;
  }

  #redact(value) {
    // 连同嵌套数据和查询回显一起脱敏，不将原始上游错误放进工具响应。
    const serialized = JSON.stringify(value)
      .replaceAll(this.#apiKey, "[REDACTED]")
      .replaceAll(this.#appKey, "[REDACTED]");
    return JSON.parse(serialized);
  }
}
