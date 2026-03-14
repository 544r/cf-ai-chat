# cf-ai-chat（Cloudflare Workers AI Chat + Gateway）

一个可免费部署在 **Cloudflare Workers + KV** 上的轻量项目：提供 **类 Claude 的聊天前端**、**/admin 管理后台**，以及 **OpenAI Chat Completions 风格的网关**。

> 本仓库不包含任何个人域名 / KV ID / 上游密钥 / 管理员密码等敏感信息：请在本地自行创建 `wrangler.toml` 并通过 `wrangler secret` 写入密码与 Key。

---

## 功能

- 用户端：`/`
  - 暖白极简（类 Claude）聊天 UI（本地会话、重命名/删除）
  - SSE 流式输出、停止/重试
  - 支持粘贴/拖拽图片（Vision）
  - Thinking/Reasoning 提取与自动折叠（尽量兼容不同上游输出习惯）
- 管理端：`/admin`
  - 渠道（上游 `base_url`）管理
  - **单渠道多 Key**（轮询 Round-robin）
  - “统一模型映射池”：`user_model_id` → 多 Targets（渠道 + 上游模型 + 权重）
  - Access Keys（可用模型白名单、启用/禁用、额度）
- 网关：`/api/chat`
  - Access Key 鉴权、额度校验
  - 加权路由、故障转移
  - SSE 返回；上游非 SSE 时提供 JSON→SSE 兜底

---

## 部署（Wrangler）

### 0) 前置

- Node.js（建议 18+）
- Cloudflare 账号
- Wrangler CLI

安装 Wrangler：

```bash
npm i -g wrangler
```

Windows PowerShell 若遇到执行策略导致 `wrangler.ps1` 无法运行，请使用：

```bash
wrangler.cmd --version
```

### 1) 登录 Cloudflare

```bash
wrangler login
```

### 2) 创建 KV Namespace

```bash
wrangler kv namespace create KV
wrangler kv namespace create KV --preview
```

### 3) 创建 `wrangler.toml`

本仓库提供模板：`wrangler.toml.example`。

复制一份并填入你的 KV id：

```bash
cp wrangler.toml.example wrangler.toml
```

然后把第 2 步输出的 `id` / `preview_id` 写入 `wrangler.toml` 的 `[[kv_namespaces]]`。

> 注意：请不要把你自己的 `wrangler.toml`（可能包含域名/KV id）提交到 Git；本仓库默认已在 `.gitignore` 忽略它。

### 4) 设置后台管理员密码（Secret）

```bash
wrangler secret put ADMIN_PASSWORD
```

### 5) 部署

```bash
wrangler deploy
```

部署成功后 Wrangler 会打印访问地址，例如：`https://<worker-name>.<subdomain>.workers.dev`。

### 6) 绑定自定义域名（可选，推荐）

如果你的域名已托管在 Cloudflare，可以绑定例如 `chat.example.com`：

- 方式 A：在 `wrangler.toml` 写入（参考模板中的 `routes` 注释）后 `wrangler deploy`
- 方式 B：Cloudflare Dashboard → Workers → Settings → Triggers → Custom Domains → Add

---

## 初始化（必须做）

打开 `https://<你的域名>/admin`：

1. **渠道**：新增一个或多个上游渠道（`base_url` + `api_keys`）。
   - 同一渠道可以配置多个 key：按轮询策略选择 key。
2. **模型映射**：新增 `user_model_id`（前端调用 ID）与 `display_name`，为其添加 `targets`：
   - 选择渠道
   - 配置上游真实 `model id`
   - 设置权重（Weight）
3. **Access Keys**：创建租户 key，勾选允许访问的模型，设置额度（`usage_limit`）等。

然后打开 `https://<你的域名>/`：

- 设置你刚创建的 **Access Key**
- 选择模型开始聊天

---

## API（可选）

### `GET /api/verify`

用于前端获取该 Access Key 可见的模型列表与额度信息。

### `POST /api/chat`

- Header：`x-access-key: <access_key>`（也兼容 `Authorization: Bearer <access_key>`）
- Body：OpenAI Chat Completions 结构（`model` 使用你配置的 `user_model_id`）
- 返回：SSE（OpenAI chunk 风格）

---

## 安全建议

- **不要**把上游 `api_keys` / `ADMIN_PASSWORD` 写进代码或提交到 Git。
- 强烈建议绑定自定义域名，并配合 Cloudflare WAF / Rate Limiting（按需）。
- Access Key 一旦泄漏，别人就可以消耗你的额度；请定期轮换。

