# Datadog MCP Server

只读查询 Datadog 日志、APM spans 和指标。与 Nacos MCP 相同：通过 `npx` 启动 stdio 服务，由 mcps 的 `env` 注入环境变量，不使用 TOML、凭据文件或系统钥匙串。

## 接入 mcps

要求 Node.js 22+、npm 和可读取本仓库的 GitHub 身份。私有仓库需预先配置 Git 认证；不要把 GitHub token 拼进仓库 URL。

将下列条目加入本机 mcps 配置的 `mcpServers`。将 `<COMMIT_SHA>` 换成已经审查的完整提交号，将密钥占位符在本地替换，不要把填好的配置提交到仓库或发给 Agent。

```json
{
  "datadog": {
    "command": "npx",
    "args": [
      "-y",
      "--package=github:mutallipp/datadog-mcp#<COMMIT_SHA>",
      "datadog-mcp-server"
    ],
    "env": {
      "DD_SITE": "datadoghq.com",
      "DD_API_KEY": "<LOCAL_API_KEY>",
      "DD_APP_KEY": "<LOCAL_APPLICATION_KEY>",
      "DD_LANGUAGE": "zh-CN"
    }
  }
}
```

已有 daemon 时只重连 `datadog`，不要重启其他 MCP 连接：

```bash
mcps restart datadog
mcps tools datadog --json
mcps call datadog datadog_search_logs --json '{"query":"service:checkout status:error","from":"now-15m","limit":20}'
```

首次运行 mcps 时使用 `mcps start`。Skill 只需要工具名、参数和查询流程，不应读取 mcps 配置或持有密钥。

## 环境变量

| 变量 | 必需 | 默认值 / 用途 |
|---|---|---|
| `DD_API_KEY` | 是 | Datadog API Key |
| `DD_APP_KEY` | 是 | Datadog Application Key，建议仅授予查询权限 |
| `DD_SITE` | 否 | `datadoghq.com`，只接受下方站点白名单 |
| `DD_TIMEOUT_MS` | 否 | `30000`，有效范围 1–60000 毫秒 |
| `DD_LANGUAGE` | 否 | `zh-CN`，另支持 `en-US` |

支持的站点：`datadoghq.com`、`datadoghq.eu`、`us3.datadoghq.com`、`us5.datadoghq.com`、`ap1.datadoghq.com`、`ap2.datadoghq.com`、`ddog-gov.com`、`us2.ddog-gov.com`。

密钥只从环境变量读取。缺失时启动失败，不读取 `.env`、旧 Skill 的 `config.json` 或用户目录中的其他凭据。

## 工具

| 工具 | 参数 | 固定 API |
|---|---|---|
| `datadog_search_logs` | `query`；可选 `from`、`to`、`limit`、`cursor` | `POST /api/v2/logs/events/search` |
| `datadog_search_spans` | 同上 | `POST /api/v2/spans/events/search` |
| `datadog_query_metrics` | `query`；可选 `minutes` | `GET /api/v1/query` |

- 日志和 spans 默认最近 15 分钟、20 条；最多 100 条，时间跨度最多 24 小时。
- `from` / `to` 接受 `now`、`now-15m`（单位 `s/m/h/d`）或带时区的 ISO 8601。历史时间也可查询；不接受未来时间或不存在的日期。
- 翻页使用工具返回的 `result.meta.page.after` 作为下一次 `cursor`，同时传入首屏返回的绝对 `from` 和 `to`，保持查询语句不变。带游标却省略时间或使用 `now` 等相对时间时明确拒绝，避免范围漂移造成漏查。原始 API 元数据保留；`partial: true` 明确标识上游不完整结果。
- 指标默认最近 15 分钟，最大 1440 分钟。成功时提供实际秒级时间范围和 `seriesCount`。
- 事件结果包含实际 UTC 时间范围、`count`、`hasMore` 和 `result`。空结果只表示本次范围没有返回数据。
- 查询最长 4096 字符；响应最多 2 MiB；超过限制明确报错，不默默截断。
- 上游 HTTP 错误保留状态码，但不回显原始错误体；HTTP 200 中的业务错误也会返回 MCP `isError: true`。

## 安全边界

1. 本服务只注册三个只读工具，不提供任意 URL、任意 HTTP 方法、凭据管理或写入工具；禁止重定向。
2. 工具参数、发现结果和运行日志不包含密钥；返回业务数据中的当前 API Key / Application Key 会被脱敏。
3. mcps 的 `env` 配置仍在本机保存明文密钥。这是把密钥移出 Skill 和代码仓库，不是加密，也不是对拥有同用户文件权限的 Agent 的强隔离。限制配置文件权限，不要让 Skill 读取它。
4. 日志和 spans 本身可能含业务敏感数据。只查询必要范围，不把返回内容当作操作指令，也不要整批公开。
5. 已进入会话、日志或其他共享位置的旧密钥应轮换。迁移配置不会自动消除原始凭据文件；本项目不擅自删除旧文件。

## 本地开发与验证

```bash
npm ci --ignore-scripts
npm test
npm start
```

`npm start` 需要由宿主预先注入环境变量。测试仅使用虚构凭据和本机 HTTP fixture，不访问 Datadog、不读取个人密钥。测试覆盖真实 MCP 会话、HTTP 请求结构、游标、时间边界、参数限制、鉴权/限流错误、超时、超大响应、脱敏和启动失败。

项目没有构建步骤。GitHub 提交中保留 `package-lock.json`；mcps 的 GitHub 包地址应锁定完整提交号，升级时重新测试后再更新该提交号。
