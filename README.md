# R2 Manager

> 多账号 Cloudflare R2 管理后台、虚拟存储池自动调度网关与本地 MCP Server。  
> 纯 ESM JavaScript，无构建步骤，基于 **Node.js 22.13+**（内置 `node:sqlite`）开箱即用。

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933?logo=node.js&logoColor=white)
![Zero Build](https://img.shields.io/badge/Build-Zero%20Build-0ea5e9)
![Storage](https://img.shields.io/badge/Storage-SQLite%20%2B%20AES--256--GCM-64748b)
![MCP](https://img.shields.io/badge/MCP-14%20Tools-8b5cf6)
![License](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-f59e0b)

---

## 为什么做这个项目

Cloudflare R2 免出口流量费，非常适合做个人图床、媒体库、附件托管和备份存储。但当账号和项目变多时，很快会遇到四个痛点：

1. **凭据分散**：多个账号的 S3 Key 散落在各个项目配置里，维护麻烦且容易泄露。
2. **超额风险**：每个账号的 Standard 存储免费额度为 **10 GB**，手动盯用量容易忘。
3. **跨桶寻址繁琐**：切换写入账号后，读取和删除仍需记住文件落在哪个账号、哪个桶。
4. **Agent 接入成本高**：让本地 AI Agent（如 Codex）安全操作 R2，通常需要临时拼环境变量或写脚本。

**R2 Manager** 把这些能力收拢到一个轻量自托管服务里：统一加密管理账号、实时监测额度并自动锁写切号、以逻辑键对外提供一致的虚拟存储池 API，同时内置 Stdio MCP Server 供本地 Agent 直接调用。

---

## 架构概览

```mermaid
flowchart LR
    Admin["管理员浏览器"] -->|"PORT 8796\n(口令 / SSO)"| Panel["管理后台 server.mjs"]
    Client["业务后端 / 浏览器"] -->|"PUBLIC_PORT 8797\n(/o, /f, /v1, /docs)"| GW["对外网关 gateway.mjs"]
    Agent["本地 Agent (Codex)"] -->|"Stdio MCP"| MCP["mcp.mjs"]

    Panel --> Core["核心引擎 core.mjs + scheduler.mjs"]
    GW --> Core
    MCP --> Core

    Core --> DB["SQLite (accounts.sqlite)\n+ AES-256-GCM (vault.key)"]
    Core -->|"S3 预签名 / API"| R2A["Cloudflare R2 账号 A"]
    Core -->|"超过 9.9 GB 自动切号"| R2B["Cloudflare R2 账号 B"]
    Core --> R2N["Cloudflare R2 账号 N"]
```

- **管理面与服务面分离**：管理后台（默认 `127.0.0.1:8796`）与对外网关（默认 `127.0.0.1:8797`）独立监听，便于只把对外网关暴露到公网或前置 CDN。
- **直传架构**：上传与分片上传通过短时预签名 URL 直连 R2，不占用源站中转带宽。

---

## 核心特性

- **🔐 凭据加密托管**：R2 S3 凭据与 Cloudflare API Token 使用 **AES-256-GCM**（按别名绑定 AAD）加密存放在 SQLite；网页、API 与 MCP 列表均只返回元数据。
- **🛡️ 10 GB 免费额度保护**：按 Cloudflare `Account ID` 去重统计 Standard 存储用量，默认保留 **100 MB 安全空间**：
  - `0 ~ 9 GB`：正常参与写入调度。
  - `9 ~ 9.9 GB`：管理台与接口触发容量告急提醒；余量够容纳当前文件时仍可写入。
  - `≥ 9.9 GB`：自动锁定 PUT 写入（返回 `423`），调度池跳过该节点切到下一可用账号；`GET` 与 `DELETE` 不受影响。
  - 清理后 `< 9.9 GB`：刷新容量或下次写入校验检测到回落后，自动解锁恢复。
- **🔀 多账号虚拟存储池**：按 `poolGroup` 分组隔离，默认**不加入**调度池以防误写独立业务桶。支持双策略：
  - `sequential`：按优先级（`0–9999`，越小越优先）填满当前主写节点后顺序切换。
  - `most_free`：每次写入优先选择安全可写余量最大的可用节点。
- **🗂️ 逻辑键路由与媒体库索引**：本地 SQLite 维护 `(pool, logicalKey)` 路由与元数据索引，支持 `mediaType`、`tags`、`sha256` 去重秒传、关键词检索、批量解析、逻辑键移动、聚合统计与大文件分片直传（`drive-uploads`）。
- **🌐 独立对外网关与内置文档**：自带 `/docs` 交互文档站、`/docs/openapi.json`（OpenAPI 3.1）、`Range`（`206`）、`ETag`（`304`）、`HEAD` 与按池控制的公开读取开关（默认关闭）。
- **🔑 细粒度 API Key**：对外接口使用 `r2k_...` Bearer Token，服务端仅保存 **SHA-256 哈希**，支持 `poolScope`（`*` 或单池）与 `read / write / delete` 权限组合。
- **🤖 14 个原生 MCP 工具**：通过 Stdio 直接接入本地 Agent，无需额外分发 API Key。

---

## 快速开始

### 环境要求

- **Node.js >= 22.13.0**（使用内置 `node:sqlite`，无需额外编译原生模块）
- 至少一个 Cloudflare R2 账号及 S3 凭据（可选：带 R2 读取权限的 Cloudflare API Token，用于查询账号级容量指标）

### 安装依赖

```sh
git clone https://github.com/yaoxiovo/r2-manager-oss.git
cd r2-manager-oss
npm install
```

### 启动方式

#### 1. 自托管模式（推荐）

```sh
R2_ADMIN_TOKEN="请替换为至少16位的随机口令" \
R2_MANAGER_DATA_DIR=./.r2-data \
PORT=8796 \
PUBLIC_PORT=8797 \
npm start
```

- 管理后台：<http://127.0.0.1:8796/>（浏览器输入口令登录，`/api/*` 也支持 `Authorization: Bearer <R2_ADMIN_TOKEN>`）
- 对外网关文档站：<http://127.0.0.1:8797/docs>

#### 2. 本地开发预览（无鉴权，仅监听 `127.0.0.1`）

```sh
R2_LOCAL_PREVIEW=1 R2_MANAGER_DATA_DIR="$(mktemp -d)" PORT=8796 PUBLIC_PORT=8797 npm start
```

#### 3. 接入外部 SSO（可选）

同时配置 `R2_SSO_ORIGIN`、`R2_SSO_PROVIDER`、`R2_SSO_ISSUER`、`R2_SSO_SUB` 即可启用兼容 OneTap / OIDC 风格的统一认证（四项必填，详见 [.env.example](.env.example)）。

---

## 环境变量

完整注释模板见 [.env.example](.env.example)：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PORT` | 管理后台监听端口（绑定 `127.0.0.1`） | `8796` |
| `PUBLIC_PORT` | 对外网关监听端口（设为 `0` 可禁用对外网关） | `8797` |
| `R2_MANAGER_DATA_DIR` | SQLite 数据库（`accounts.sqlite`）与加密密钥（`vault.key`）目录 | `./.r2-data` |
| `R2_DEFAULT_BUCKET` | 添加账号时留空默认桶所使用的名称 | `r2-pool` |
| `R2_ADMIN_ORIGIN` | 管理后台外部 Origin（以 `https://` 开头时强制校验 HTTPS 与 Secure Cookie） | `http://127.0.0.1:<PORT>` |
| `R2_PUBLIC_ORIGIN` | 对外网关公网 Origin（用于生成 `publicUrl` 与文档页链接） | `http://127.0.0.1:<PUBLIC_PORT>` |
| `R2_CAPACITY_REFRESH_INTERVAL_MS` | 后台定时刷新容量间隔（毫秒；`< 10000` 关闭） | 生产 `300000` / 预览 `0` |
| `R2_MCP_COMMAND` | 管理台弹窗显示的 MCP 注册命令文案 | 示例命令 |
| `R2_ADMIN_TOKEN` | 管理员访问口令（至少 16 位） | 无 |
| `R2_LOCAL_PREVIEW` | 设为 `1` 时允许无鉴权启动本地预览 | 未启用 |
| `R2_SSO_ORIGIN` / `R2_SSO_PROVIDER` / `R2_SSO_ISSUER` / `R2_SSO_SUB` | 可选：外部 SSO 参数（四项必填，启用时优先于 `R2_ADMIN_TOKEN`） | 无 |
| `R2_SSO_CLIENT_ID` | 可选：SSO 客户端 ID | `r2-manager` |

---

## 对外网关 API 速览

启动后可访问 `/docs` 查看交互说明与命令生成器，或拉取 `/docs/openapi.json`：

| 方法与路径 | 鉴权 / 权限 | 说明 |
| --- | --- | --- |
| `GET /healthz` | 公开 | 服务健康检查 |
| `GET /docs`、`/docs/openapi.json` | 公开 | 内置文档站与 OpenAPI 3.1 规范 |
| `GET / HEAD /o/:pool/*` | 公开池匿名 / 私有池 `read` | 统一对象读取（支持 `Range`、`ETag`、CDN 缓存头） |
| `GET / HEAD /f/*` | 同上 | 默认存储池（`default`）读取简写 |
| `GET /v1/pools` | `read` | 列出已授权存储池总览与安全可写余量 |
| `GET /v1/pools/:pool` | `read` | 查看指定存储池详情与节点链路 |
| `POST /v1/pools/:pool/pick` | `read` | 模拟写入选号（不签发链接、不写索引） |
| `POST /v1/pools/:pool/put-url` | `write` | 自动选号签发 5 分钟 PUT 链接并登记逻辑索引（支持 `dedupe`） |
| `POST /v1/pools/:pool/get-url` | `read` | 按逻辑键寻址签发 5 分钟 GET 预签名链接 |
| `POST /v1/pools/:pool/drive-uploads/:action` | `write` / `read` | 大文件分片直传控制接口 |
| `GET /v1/pools/:pool/objects` | `read` | 多维索引检索（前缀、类型、标签、关键词、SHA-256、排序） |
| `GET / PATCH /v1/pools/:pool/objects/meta` | `read` / `write` | 读取或在线更新逻辑对象元信息与标签 |
| `POST /v1/pools/:pool/objects/batch` | `read` | 批量解析最多 100 个逻辑键或 SHA-256 |
| `POST /v1/pools/:pool/objects/index` | `write` | 将存量 R2 对象登记导入逻辑索引（无需搬运文件） |
| `POST /v1/pools/:pool/objects/move` | `write` | 重命名 / 移动逻辑对象索引键 |
| `GET /v1/pools/:pool/index/stats` | `read` | 索引聚合统计（类型分布、账号分布、热门标签） |
| `DELETE /v1/pools/:pool/objects` | `delete` | 从物理 R2 桶删除对象并移除索引（锁写节点亦可删） |

### 最小调用示例

```sh
# 1. 申请自动调度 PUT 链接
RESP=$(curl -sS -X POST "http://127.0.0.1:8797/v1/pools/default/put-url" \
  -H "Authorization: Bearer r2k_your_api_key" \
  -H "Content-Type: application/json" \
  -d '{"logicalKey":"demo/hello.webp","sizeBytes":245760,"contentType":"image/webp"}')

# 2. 使用返回的 url 直传文件至 R2
curl -sS -X PUT --data-binary @hello.webp "$(echo "$RESP" | jq -r '.url')"

# 3. 通过统一网关读取
curl -I "$(echo "$RESP" | jq -r '.publicUrl')"
```

---

## 本地 MCP 接入

部署机上复制 `deploy/mcp.example` 为可执行脚本并修改路径后，即可注册到支持 Stdio MCP 的客户端：

```sh
codex mcp add r2-manager -- /path/to/r2-manager/deploy/mcp
```

| 分类 | 工具 | 用途 |
| --- | --- | --- |
| 账号与容量 | `r2_accounts` | 查看别名、默认桶、调度配置与缓存余量/写锁状态 |
| 账号与容量 | `r2_capacity` | 查询单个或全部账号用量、安全可写余量及告警状态 |
| 账号与容量 | `r2_test` | 验证账号连接与桶读取权限 |
| 账号与容量 | `r2_buckets` | 列出账号下有权限查看的桶 |
| 账号与容量 | `r2_objects` | 按前缀分页列出桶内对象 |
| 账号与容量 | `r2_object_url` | 签发单账号 5 分钟 GET/PUT 预签名链接（校验安全余量） |
| 存储池调度 | `r2_pool_status` | 查看存储池总览、当前主写节点、策略与近期调度日志 |
| 存储池调度 | `r2_pool_config` | 切换写入策略（`sequential` / `most_free`） |
| 存储池调度 | `r2_pool_put_url` | 校验容量后按策略选号签发 PUT 链接并登记索引 |
| 存储池调度 | `r2_pool_get_url` | 按逻辑键自动寻址签发 GET 下载链接 |
| 存储池调度 | `r2_pool_objects` | 多维索引查询池内逻辑对象 |
| 存储池调度 | `r2_pool_index_stats` | 查看媒体库索引聚合统计 |
| 存储池调度 | `r2_pool_index_register` | 导入存量 R2 对象到逻辑索引 |
| 存储池调度 | `r2_pool_delete` | 按逻辑键删除物理对象并移除索引（锁写账号亦可删） |

---

## 生产部署与目录结构

```text
.
├── server.mjs           # 管理后台入口（Fastify，默认 127.0.0.1:8796）
├── gateway.mjs          # 对外网关与文档站（Fastify，默认 127.0.0.1:8797）
├── core.mjs             # SQLite 初始化、AES-256-GCM 凭据加密、容量计算与 S3 操作
├── scheduler.mjs        # 虚拟存储池调度、API Key、路由与媒体库索引
├── driveUploads.mjs     # 大文件分片直传控制
├── auth.mjs             # 口令登录 / 可选 SSO 鉴权
├── mcp.mjs              # Stdio MCP Server（14 个工具）
├── public/              # 管理后台与 /docs 文档站静态资源
├── deploy/              # systemd、MCP 与 Nginx HTTPS 反代示例模板
└── .env.example         # 环境变量示例
```

> **重要备份提示**：`R2_MANAGER_DATA_DIR` 下的 `accounts.sqlite` 和 `vault.key` 必须**成对备份**并保持受限权限（`0600` / `0700`）。丢失 `vault.key` 将无法解密已保存的 R2 凭据。

---

## 免责声明与注意

- 实际计费以 Cloudflare 按每日峰值计算的 GB-month 与操作次数为准，容量锁写保护为本地防超额机制，不能替代账单监控。
- 本项目仅提供多账号 Cloudflare R2 / S3 兼容存储的统一管理、容量监控与路由调度工具。使用者应自行确认其账号使用方式与存储策略符合 Cloudflare 及相关服务商的服务条款。

## License

本项目采用 **[PolyForm Noncommercial License 1.0.0](LICENSE)**（源码可用 / Source-Available）。

- **允许**：个人学习、研究、非商业自托管、Fork 与二次修改。
- **禁止**：未经书面授权的任何商业用途（包括售卖、付费 SaaS / 托管服务等）。
- **版权署名**：`Copyright (c) 2026 瑶佳乐 (Yao Jiale)`。如需商业授权，请联系作者。
