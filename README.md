# R2 Manager & Pool Scheduler

多账号 Cloudflare R2 管理后台、虚拟存储池自动调度网关与本地 MCP Server。

- 纯 ESM JavaScript，无构建步骤，直接由 Node.js 22.13+（内置 `node:sqlite`）运行
- 使用 AES-256-GCM 加密存储 R2 S3 凭据与 API Token
- 默认按 Cloudflare Account ID 去重监控 10 GB 免费额度，保留 100 MB 安全空间：达到 9 GB 提醒，达到或超过 9.9 GB 自动锁定写入，清理后自动恢复
- 支持按分组隔离的虚拟存储池（`sequential` 顺序填满 / `most_free` 最大余量优先）、逻辑键路由索引、SHA-256 去重与分片直传
- 内置独立对外网关（`/o/:pool/*`、`/f/*`、`/v1/*`、`/docs`、`/docs/openapi.json`），兼容前置任意 CDN 与反向代理
- 内置 Stdio MCP Server，可直接供本地 Agent 调用

## 环境要求

- **Node.js >= 22.13.0**（使用内置 `node:sqlite`）
- 一个或多个 Cloudflare R2 账号及对应 S3 凭据（可选：具备 R2 读取权限的 Cloudflare API Token，用于查询账号级容量指标）

## 快速启动

```sh
npm install
```

### 方式一：本地开发预览（无鉴权，仅监听 `127.0.0.1`）

```sh
R2_LOCAL_PREVIEW=1 R2_MANAGER_DATA_DIR="$(mktemp -d)" PORT=8796 PUBLIC_PORT=8797 npm start
```

- 管理后台：<http://127.0.0.1:8796/>
- 对外网关与文档站：<http://127.0.0.1:8797/docs>

### 方式二：带管理员口令的自托管部署（推荐）

```sh
R2_ADMIN_TOKEN="请替换为至少16位的随机口令" \
R2_MANAGER_DATA_DIR=./.r2-data \
PORT=8796 \
PUBLIC_PORT=8797 \
npm start
```

浏览器访问管理台时输入 `R2_ADMIN_TOKEN` 登录；调用管理 API `/api/*` 时也支持携带 `Authorization: Bearer <R2_ADMIN_TOKEN>`。

## 环境变量

完整示例见 [.env.example](.env.example)：

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PORT` | 管理后台监听端口（绑定 `127.0.0.1`） | `8796` |
| `PUBLIC_PORT` | 对外网关监听端口（设为 `0` 可禁用网关） | `8797` |
| `R2_MANAGER_DATA_DIR` | SQLite 数据库（`accounts.sqlite`）与加密密钥（`vault.key`）目录 | `./.r2-data` |
| `R2_DEFAULT_BUCKET` | 添加账号时留空默认桶所使用的名称 | `r2-pool` |
| `R2_ADMIN_ORIGIN` | 管理后台对外 Origin（若为 `https://` 将强制校验 HTTPS 与 Secure Cookie） | `http://127.0.0.1:<PORT>` |
| `R2_PUBLIC_ORIGIN` | 对外网关公网 Origin | `http://127.0.0.1:<PUBLIC_PORT>` |
| `R2_CAPACITY_REFRESH_INTERVAL_MS` | 后台自动刷新容量周期（毫秒；`<10000` 关闭） | 生产 `300000` / 预览 `0` |
| `R2_MCP_COMMAND` | 管理台弹窗显示的 MCP 注册命令文案 | 示例命令 |
| `R2_ADMIN_TOKEN` | 管理员访问口令（至少 16 位） | 无 |
| `R2_LOCAL_PREVIEW` | 设为 `1` 时允许无认证启动本机预览 | 未启用 |
| `R2_SSO_ORIGIN` / `R2_SSO_PROVIDER` / `R2_SSO_ISSUER` / `R2_SSO_SUB` | 可选：接入兼容 OneTap/OIDC 的外部 SSO（四项必填） | 无 |
| `R2_SSO_CLIENT_ID` | 可选：SSO 客户端 ID | `r2-manager` |

## 核心功能

### 1. 容量保护与写锁机制

- 系统默认按 **10 GB**（Standard 存储）估算免费额度，保留 **100 MB** 安全空间：
  - **≥ 9 GB**：容量告急提醒
  - **≥ 9.9 GB**：自动锁定 PUT 写入（返回 `423`），调度池无缝切换至下一可用节点；`GET` 与 `DELETE` 不受影响
  - **< 9.9 GB**：刷新或下次写入校验检测到空间释放后自动解锁恢复
- 实际账单以 Cloudflare 按每日峰值计算的 GB-month 为准。

### 2. 多账号虚拟存储池调度

- 账号默认**不加入**调度池（防止误写独立业务桶），编辑账号并填写默认桶后可手动加入指定 `poolGroup`。
- 支持双写入策略：
  - `sequential`（顺序串联填满）：按优先级 `0–9999`（越小越优先）填满当前节点后自动切号
  - `most_free`（最大余量优先）：优先选择安全可写余量最大的节点
- 按 `(pool, logicalKey)` 维护 SQLite 路由索引与元数据索引（支持 `mediaType`、`tags`、`sha256` 去重、关键词检索、批量解析与聚合统计）。

### 3. 对外服务网关（`/o/*`、`/f/*`、`/v1/*`）

- 公开读取开关默认关闭；开启后 `GET /o/{pool}/{logicalKey}` 支持匿名读取并附带 CDN 友好缓存头与 CORS 头。
- 私有读取与 `/v1/*` 接口使用管理台签发的 `r2k_...` API Key（服务端仅保存 SHA-256 哈希），支持按 `poolScope` 与 `read / write / delete` 权限隔离。
- 完整交互文档与 OpenAPI 3.1 规范见启动后的 `/docs` 与 `/docs/openapi.json`。

### 4. 本地 MCP 工具

```sh
codex mcp add r2-manager -- /path/to/r2-manager/deploy/mcp
```

支持账号与容量工具（`r2_accounts`、`r2_capacity`、`r2_test`、`r2_buckets`、`r2_objects`、`r2_object_url`）以及存储池调度工具（`r2_pool_status`、`r2_pool_config`、`r2_pool_put_url`、`r2_pool_get_url`、`r2_pool_objects`、`r2_pool_index_stats`、`r2_pool_index_register`、`r2_pool_delete`）。

## 生产部署模板

`deploy/` 目录提供了去敏后的部署参考模板：

- `deploy/r2-manager.service.example`：systemd 服务单元
- `deploy/mcp.example`：Stdio MCP 启动包装脚本
- `deploy/admin.example.com.nginx.conf.example`：管理后台 Nginx HTTPS 反代配置
- `deploy/r2.example.com.nginx.conf.example`：对外网关 Nginx HTTPS 反代配置

> **备份提示**：`R2_MANAGER_DATA_DIR` 下的 `accounts.sqlite` 与 `vault.key` 必须成对备份并限制权限（`0600`/`0700`），丢失 `vault.key` 将无法解密已保存的 R2 凭据。

## 免责声明

本项目仅提供多账号 Cloudflare R2 / S3 兼容存储的统一管理、容量监控与路由调度工具。使用者应自行确保其账号使用方式及存储策略符合 Cloudflare 及相关服务商的服务条款。

## License

本项目采用 [PolyForm Noncommercial License 1.0.0](LICENSE)（源码可用 / Source-Available）：允许个人学习、研究、非商业自用与二次修改，**禁止任何商业用途**。如需商业授权，请联系作者 **瑶佳乐 (Yao Jiale)**。
