import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DatadogClient, DatadogError } from "../src/datadog-client.js";
import { createServer } from "../src/index.js";
import { getMessages } from "../src/i18n.js";

const API_KEY = "dummy-api-key-for-test-only";
const APP_KEY = "dummy-app-key-for-test-only";
const ENV = { DD_API_KEY: API_KEY, DD_APP_KEY: APP_KEY, DD_LANGUAGE: "en-US" };
const NOW = Date.parse("2026-11-11T08:00:00Z");
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

async function session(t, fetchImpl, overrides = {}, now = () => NOW) {
  const env = { ...ENV, ...overrides };
  const datadog = new DatadogClient({ env, fetchImpl, now });
  const server = createServer({ client: datadog, env });
  const client = new Client({ name: "integration-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function httpFixture(t, handler) {
  const server = createHttpServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return (url, options) => {
    const target = new URL(url);
    assert.equal(target.hostname, "api.datadoghq.com");
    return fetch(`${origin}${target.pathname}${target.search}`, options);
  };
}

function resultOf(response) {
  assert.notEqual(response.isError, true);
  return JSON.parse(response.content[0].text);
}

function assertNoSecrets(value) {
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes(API_KEY));
  assert.ok(!serialized.includes(APP_KEY));
}

test("MCP only exposes three read-only tools without credential arguments", async (t) => {
  const client = await session(t, () => { throw new Error("No HTTP expected"); });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "datadog_query_metrics", "datadog_search_logs", "datadog_search_spans",
  ]);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.ok(!JSON.stringify(tool.inputSchema).includes("DD_API_KEY"));
    assert.ok(!JSON.stringify(tool.inputSchema).includes("DD_APP_KEY"));
  }
  assertNoSecrets(tools);
});

test("MCP -> real HTTP fixture: log request, exact time range, cursor and safe response", async (t) => {
  const fetchImpl = await httpFixture(t, async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/api/v2/logs/events/search");
    assert.equal(request.headers["dd-api-key"], API_KEY);
    assert.equal(request.headers["dd-application-key"], APP_KEY);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.deepEqual(body.filter, {
      query: "service:checkout status:error", from: "2026-11-11T07:45:00.000Z", to: "2026-11-11T08:00:00.000Z",
    });
    assert.deepEqual(body.page, { limit: 1, cursor: "previous-page" });
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({
      data: [{ id: "event-1", attributes: { message: `${API_KEY} / ${APP_KEY}` } }],
      meta: { page: { after: "next-page" } },
    }));
  });
  const client = await session(t, fetchImpl);
  const response = await client.callTool({ name: "datadog_search_logs", arguments: {
    query: "service:checkout status:error", limit: 1, cursor: "previous-page",
    from: "2026-11-11T07:45:00.000Z", to: "2026-11-11T08:00:00.000Z",
  } });
  const result = resultOf(response);
  assert.equal(result.count, 1);
  assert.equal(result.hasMore, true);
  assert.equal(result.result.meta.page.after, "next-page");
  assert.equal(result.result.data[0].attributes.message, "[REDACTED] / [REDACTED]");
  assertNoSecrets(response);
});

test("span search uses its JSON API envelope and accepts null pagination", async (t) => {
  const client = await session(t, async (url, options) => {
    assert.equal(new URL(url).pathname, "/api/v2/spans/events/search");
    assert.equal(options.method, "POST");
    const body = JSON.parse(options.body);
    assert.equal(body.data.type, "search_request");
    assert.equal(body.data.attributes.filter.query, "service:checkout");
    return json({ data: [], meta: { status: "done", page: null } });
  });
  const result = resultOf(await client.callTool({ name: "datadog_search_spans", arguments: { query: "service:checkout" } }));
  assert.equal(result.count, 0);
  assert.equal(result.hasMore, false);
  assert.equal(result.partial, false);
});

test("metrics sends GET with exact query and time range and returns points", async (t) => {
  const client = await session(t, async (url, options) => {
    const target = new URL(url);
    assert.equal(target.pathname, "/api/v1/query");
    assert.equal(options.method, "GET");
    assert.equal(target.searchParams.get("query"), "avg:system.cpu.user{*}");
    assert.equal(Number(target.searchParams.get("to")), NOW / 1000);
    assert.equal(Number(target.searchParams.get("from")), NOW / 1000 - 60);
    return json({ status: "ok", series: [{ pointlist: [[NOW, 0.5]] }] });
  });
  const result = resultOf(await client.callTool({ name: "datadog_query_metrics", arguments: { query: "avg:system.cpu.user{*}", minutes: 1 } }));
  assert.equal(result.seriesCount, 1);
  assert.deepEqual(result.result.series[0].pointlist, [[NOW, 0.5]]);
});

for (const [label, name, args] of [
  ["zero event limit", "datadog_search_logs", { query: "*", limit: 0 }],
  ["too many events", "datadog_search_spans", { query: "*", limit: 101 }],
  ["fractional event limit", "datadog_search_logs", { query: "*", limit: 1.5 }],
  ["blank query", "datadog_search_logs", { query: "  " }],
  ["oversized query", "datadog_search_logs", { query: "x".repeat(4097) }],
  ["empty cursor", "datadog_search_logs", { query: "*", cursor: "" }],
  ["moving cursor window", "datadog_search_logs", { query: "*", cursor: "next-page" }],
  ["oversized cursor", "datadog_search_logs", { query: "*", cursor: "x".repeat(4097) }],
  ["too long window", "datadog_search_logs", { query: "*", from: "now-25h" }],
  ["reversed window", "datadog_search_spans", { query: "*", from: "now", to: "now-1h" }],
  ["future end", "datadog_search_logs", { query: "*", to: "2099-01-01T00:00:00Z" }],
  ["missing timezone", "datadog_search_logs", { query: "*", from: "2026-11-11T07:00:00" }],
  ["nonexistent calendar day", "datadog_search_logs", { query: "*", from: "2026-02-30T00:00Z" }],
  ["invalid clock hour", "datadog_search_logs", { query: "*", from: "2026-11-11T24:00Z" }],
  ["zero minutes", "datadog_query_metrics", { query: "x", minutes: 0 }],
  ["too many minutes", "datadog_query_metrics", { query: "x", minutes: 1441 }],
]) {
  test(`MCP rejects ${label} before making any HTTP request`, async (t) => {
    let requests = 0;
    const client = await session(t, async () => { requests += 1; return json({ data: [] }); });
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError, true);
    assert.equal(requests, 0);
  });
}

for (const status of [301, 400, 401, 403, 429, 500]) {
  test(`HTTP ${status} reports a safe MCP error, without upstream content`, async (t) => {
    const client = await session(t, async (_url, options) => {
      assert.equal(options.redirect, "error");
      return new Response(API_KEY + APP_KEY, { status });
    });
    const response = await client.callTool({ name: "datadog_search_logs", arguments: { query: "*" } });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, new RegExp(`HTTP ${status}`));
    assertNoSecrets(response);
  });
}

for (const [label, response] of [
  ["invalid JSON", () => new Response(API_KEY)],
  ["nonobject JSON", () => json(null)],
  ["missing events", () => json({})],
  ["HTTP-200 API error", () => json({ status: "error", errors: [API_KEY] })],
  ["oversized body", () => new Response("x".repeat(2 * 1024 * 1024 + 1))],
]) {
  test(`${label} is not reported as a successful query`, async (t) => {
    const client = await session(t, async () => response());
    const result = await client.callTool({ name: "datadog_search_logs", arguments: { query: "*" } });
    assert.equal(result.isError, true);
    assertNoSecrets(result);
  });
}

test("network exceptions cannot leak credentials", async (t) => {
  const client = await session(t, async () => { throw new Error(API_KEY + APP_KEY); });
  const response = await client.callTool({ name: "datadog_query_metrics", arguments: { query: "x" } });
  assert.equal(response.isError, true);
  assertNoSecrets(response);
});

test("real HTTP request timeout becomes a safe MCP error", async (t) => {
  const fetchImpl = await httpFixture(t, () => {});
  const client = await session(t, fetchImpl, { DD_TIMEOUT_MS: "30" });
  const response = await client.callTool({ name: "datadog_search_logs", arguments: { query: "*" } });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /timed out/);
});

test("partial span results are explicitly marked", async (t) => {
  const client = await session(t, async () => json({ data: [], meta: { status: "timeout" } }));
  const result = resultOf(await client.callTool({ name: "datadog_search_spans", arguments: { query: "*" } }));
  assert.equal(result.partial, true);
});

test("pagination reuses the first absolute range after the clock advances", async (t) => {
  let now = NOW;
  const ranges = [];
  const client = await session(t, async (_url, options) => {
    ranges.push(JSON.parse(options.body).filter);
    return json({ data: [], meta: { page: { after: "next-page" } } });
  }, {}, () => now);
  const first = resultOf(await client.callTool({ name: "datadog_search_logs", arguments: { query: "*" } }));
  now += 60000;
  resultOf(await client.callTool({ name: "datadog_search_logs", arguments: {
    query: "*", cursor: "next-page", from: first.from, to: first.to,
  } }));
  assert.deepEqual(ranges[1], ranges[0]);
});

test("timezone-aware historical times normalize without changing the instant", async (t) => {
  const client = await session(t, async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body).filter, {
      query: "*", from: "2026-11-10T07:00:00.000Z", to: "2026-11-10T08:00:00.000Z",
    });
    return json({ data: [] });
  });
  resultOf(await client.callTool({ name: "datadog_search_logs", arguments: {
    query: "*", from: "2026-11-10T15:00:00+08:00", to: "2026-11-10T16:00:00+08:00",
  } }));
});

for (const override of [
  { DD_API_KEY: "" }, { DD_APP_KEY: "" }, { DD_API_KEY: "key\nheader" },
  { DD_SITE: "https://attacker.example" }, { DD_SITE: "toString" },
  { DD_TIMEOUT_MS: "0" }, { DD_TIMEOUT_MS: "60001" }, { DD_LANGUAGE: "toString" },
]) {
  test(`invalid environment is rejected safely (${Object.keys(override).join()})`, () => {
    assert.throws(() => new DatadogClient({ env: { ...ENV, ...override } }), (error) => {
      assert.ok(error instanceof DatadogError);
      assertNoSecrets(error.message);
      return true;
    });
  });
}

test("entrypoint fails closed on missing credentials without printing secrets", () => {
  const run = spawnSync(process.execPath, [new URL("../src/index.js", import.meta.url).pathname], {
    env: { ...process.env, ...ENV, DD_API_KEY: "" }, encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /environment variables/);
  assertNoSecrets(run.stderr);
});

test("private client fields are not serializable", () => {
  assert.equal(JSON.stringify(new DatadogClient({ env: ENV })), "{}");
});

test("Chinese and English catalogs contain matching messages", () => {
  const chinese = getMessages("zh-CN");
  const english = getMessages("en-US");
  assert.deepEqual(Object.keys(chinese).sort(), Object.keys(english).sort());
  assert.notEqual(chinese.logs, english.logs);
  assert.ok(Object.values(chinese).every((value) => typeof value === "string" && value));
  assert.ok(Object.values(english).every((value) => typeof value === "string" && value));
});
