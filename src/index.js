#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DatadogClient, DatadogError } from "./datadog-client.js";
import { getMessages } from "./i18n.js";

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

/** 导入模块时不启动进程，测试和运行使用同一套工具注册与错误边界。 */
export function createServer({ client, env = process.env } = {}) {
  const messages = getMessages(env.DD_LANGUAGE);
  const datadog = client ?? new DatadogClient({ env });
  const server = new McpServer(
    { name: "datadog-mcp-server", version: "1.0.0" },
    { instructions: messages.instructions },
  );
  const query = z.string().min(1).max(4096).describe(messages.query);
  const search = {
    query,
    from: z.string().max(64).optional().describe(messages.from),
    to: z.string().max(64).optional().describe(messages.to),
    limit: z.number().int().min(1).max(100).optional().describe(messages.limit),
    cursor: z.string().min(1).max(4096).optional().describe(messages.cursor),
  };
  server.registerTool("datadog_search_logs", {
    description: messages.logs, inputSchema: search, annotations: READ_ONLY,
  }, queryHandler((args) => datadog.searchLogs(args), messages));
  server.registerTool("datadog_search_spans", {
    description: messages.spans, inputSchema: search, annotations: READ_ONLY,
  }, queryHandler((args) => datadog.searchSpans(args), messages));
  server.registerTool("datadog_query_metrics", {
    description: messages.metrics,
    inputSchema: { query, minutes: z.number().int().min(1).max(1440).optional().describe(messages.minutes) },
    annotations: READ_ONLY,
  }, queryHandler((args) => datadog.queryMetrics(args), messages));
  return server;
}

function queryHandler(run, messages) {
  return async (args) => {
    try {
      const result = await run(args);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return {
        isError: true,
        content: [{ type: "text", text: error instanceof DatadogError ? error.message : messages.unexpected }],
      };
    }
  };
}

export async function start() {
  const messages = getMessages(process.env.DD_LANGUAGE);
  // 未预料的异常也只输出固定文案，避免异常对象携带请求头或凭据。
  const fatal = () => {
    console.error(messages.unexpected);
    process.exit(1);
  };
  process.once("uncaughtException", fatal);
  process.once("unhandledRejection", fatal);
  try {
    const server = createServer();
    await server.connect(new StdioServerTransport());
    console.error(messages.started);
  } catch (error) {
    console.error(error instanceof DatadogError ? error.message : messages.startupFailed);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await start();
}
