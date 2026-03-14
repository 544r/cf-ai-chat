// Cloudflare Workers AI Gateway (Workers + KV)
// - User UI: GET /
// - Admin UI: GET /admin
// - User APIs: /api/verify, /api/chat (SSE)
// - Admin APIs: /api/admin/*

import indexHtml from "./index.html";
import adminHtml from "./admin.html";

const rrApiKeyIndexByChannel = new Map();

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return handleOptions(request);

    const scheme = getRequestScheme(request) || url.protocol.replace(":", "");
    if (scheme === "http") {
      const httpsUrl = new URL(request.url);
      httpsUrl.protocol = "https:";
      return Response.redirect(httpsUrl.toString(), 301);
    }

    const isPageMethod = request.method === "GET" || request.method === "HEAD";

    if (isPageMethod && url.pathname === "/") {
      return html(indexHtml);
    }
    if (isPageMethod && url.pathname === "/admin") {
      return html(adminHtml);
    }

    if (url.pathname === "/api/verify") {
      return handleVerify(request, env);
    }
    if (url.pathname === "/api/chat") {
      return handleChat(request, env, ctx);
    }
    if (url.pathname.startsWith("/api/admin/")) {
      return handleAdmin(request, env);
    }

    return new Response("Not Found", { status: 404 });
  },
};

function html(body, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(body, { ...init, headers });
}

function json(data, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(data, null, 2), { ...init, headers });
}

function withCors(headers) {
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS");
  headers.set(
    "access-control-allow-headers",
    "content-type,authorization,x-access-key,access-key,x-admin-password"
  );
  headers.set("access-control-max-age", "86400");
  return headers;
}

function handleOptions() {
  return new Response(null, { status: 204, headers: withCors(new Headers()) });
}

function getAccessKey(request) {
  const h = request.headers;
  // Header field-names must be token chars; "Access Key" (with space) is invalid in browsers.
  // We accept multiple variants for compatibility.
  return (
    h.get("x-access-key") ||
    h.get("access-key") ||
    (h.get("authorization") || "").replace(/^Bearer\s+/i, "").trim() ||
    ""
  );
}

function getRequestScheme(request) {
  const cfVisitor = request.headers.get("cf-visitor");
  if (cfVisitor) {
    try {
      const parsed = JSON.parse(cfVisitor);
      const scheme = parsed && typeof parsed.scheme === "string" ? parsed.scheme : "";
      if (scheme) return scheme.toLowerCase();
    } catch {
      // ignore
    }
  }
  const xfp = request.headers.get("x-forwarded-proto");
  if (xfp) return xfp.split(",")[0].trim().toLowerCase();
  return "";
}

async function kvGetJson(env, key, fallback) {
  try {
    const v = await env.KV.get(key, { type: "json" });
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

async function kvPutJson(env, key, value) {
  await env.KV.put(key, JSON.stringify(value));
}

function normalizeBaseUrl(baseUrl) {
  const u = new URL(baseUrl);
  // Ensure path ends with /v1
  const path = u.pathname.replace(/\/+$/, "");
  u.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
  return u.toString().replace(/\/+$/, "");
}

function normalizeApiKeys(keys) {
  const arr = Array.isArray(keys) ? keys : [];
  const out = [];
  const seen = new Set();
  for (const k of arr) {
    const v = String(k || "").trim();
    if (!v) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return out;
}

function getChannelApiKeys(channel) {
  if (!channel || typeof channel !== "object") return [];
  const keys = [];
  if (Array.isArray(channel.api_keys)) keys.push(...channel.api_keys);
  if (typeof channel.api_key === "string") keys.push(channel.api_key);
  return normalizeApiKeys(keys);
}

function pickApiKeyRoundRobin(channelId, apiKeys) {
  const id = String(channelId || "");
  const keys = Array.isArray(apiKeys) ? apiKeys : [];
  if (!keys.length) return "";
  let idx = rrApiKeyIndexByChannel.get(id);
  if (!Number.isFinite(idx) || idx < 0) idx = 0;
  const picked = keys[idx % keys.length];
  rrApiKeyIndexByChannel.set(id, (idx + 1) % keys.length);
  return picked;
}

function buildUpstreamUrl(baseUrl, v1Path) {
  const normalized = normalizeBaseUrl(baseUrl);
  return new URL(`.${v1Path}`, normalized.endsWith("/") ? normalized : `${normalized}/`).toString();
}

function weightedPick(items, weightFn) {
  let total = 0;
  const weights = items.map((it) => {
    const w = Number(weightFn(it));
    const ww = Number.isFinite(w) && w > 0 ? w : 0;
    total += ww;
    return ww;
  });
  if (total <= 0) return null;
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= weights[i];
    if (r < 0) return items[i];
  }
  return items[items.length - 1] ?? null;
}

async function fetchWithTimeout(input, init, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("timeout"), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function sseResponseFromText(message, extra = {}) {
  const created = Math.floor(Date.now() / 1000);
  const model = typeof extra.model === "string" ? extra.model : "";
  const stream = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      const chunk = {
        id: `gw_${crypto.randomUUID()}`,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: message },
            finish_reason: null,
          },
        ],
      };
      controller.enqueue(enc.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  const headers = withCors(new Headers());
  headers.set("content-type", "text/event-stream; charset=utf-8");
  headers.set("cache-control", "no-cache, no-transform");
  return new Response(stream, { status: 200, headers });
}

async function handleVerify(request, env) {
  const accessKey = getAccessKey(request);
  if (!accessKey) {
    return json(
      { ok: false, error: "missing_access_key" },
      { status: 200, headers: withCors(new Headers()) }
    );
  }

  const tenant = await env.KV.get(`key:${accessKey}`, { type: "json" });
  if (!tenant || typeof tenant !== "object") {
    return json(
      { ok: false, error: "invalid_access_key" },
      { status: 200, headers: withCors(new Headers()) }
    );
  }
  if (tenant.status && tenant.status !== "active") {
    return json(
      { ok: false, error: "access_key_disabled" },
      { status: 200, headers: withCors(new Headers()) }
    );
  }

  const allowed = Array.isArray(tenant.allowed_models) ? tenant.allowed_models : [];
  const allowedSet = new Set(allowed.filter((x) => typeof x === "string"));
  const models = await kvGetJson(env, "models", []);
  const options = Array.isArray(models)
    ? models
        .filter((m) => m && allowedSet.has(m.user_model_id))
        .map((m) => ({
          user_model_id: m.user_model_id,
          display_name:
            typeof m.display_name === "string" && m.display_name ? m.display_name : m.user_model_id,
        }))
    : [];

  return json(
    {
      ok: true,
      models: options,
      quota: {
        usage_limit: Number(tenant.usage_limit) || 0,
        used_count: Number(tenant.used_count) || 0,
      },
      status: tenant.status || "active",
    },
    { status: 200, headers: withCors(new Headers()) }
  );
}

async function handleChat(request, env, ctx) {
  if (request.method !== "POST") {
    return sseResponseFromText("[系统提示]: 方法不允许。");
  }

  const accessKey = getAccessKey(request);
  if (!accessKey) {
    return sseResponseFromText("[系统提示]: 缺少 Access Key。");
  }

  const tenantKey = `key:${accessKey}`;
  const tenant = await env.KV.get(tenantKey, { type: "json" });
  if (!tenant || typeof tenant !== "object") {
    return sseResponseFromText("[系统提示]: Access Key 无效或不存在。");
  }
  if (tenant.status && tenant.status !== "active") {
    return sseResponseFromText("[系统提示]: Access Key 已被禁用。");
  }
  const usageLimit = Number(tenant.usage_limit) || 0;
  const usedCount = Number(tenant.used_count) || 0;
  if (usageLimit > 0 && usedCount >= usageLimit) {
    return sseResponseFromText("[系统提示]: 已达到当前 Access Key 的额度上限。");
  }

  let userBody;
  try {
    userBody = await request.json();
  } catch {
    return sseResponseFromText("[系统提示]: 请求体不是合法 JSON。");
  }
  if (!userBody || typeof userBody !== "object") {
    return sseResponseFromText("[系统提示]: 请求体为空。");
  }

  const userModelId = userBody.model;
  if (typeof userModelId !== "string" || !userModelId) {
    return sseResponseFromText("[系统提示]: 缺少 model 字段。");
  }

  const allowed = Array.isArray(tenant.allowed_models) ? tenant.allowed_models : [];
  if (!allowed.includes(userModelId)) {
    return sseResponseFromText("[系统提示]: 当前 Access Key 无权访问该模型。", { model: userModelId });
  }

  const models = await kvGetJson(env, "models", []);
  const modelEntry = Array.isArray(models)
    ? models.find((m) => m && m.user_model_id === userModelId)
    : null;
  if (!modelEntry || !Array.isArray(modelEntry.targets) || modelEntry.targets.length === 0) {
    return sseResponseFromText("[系统提示]: 该模型未配置可用路由目标，请联系管理员。", { model: userModelId });
  }

  const channels = await kvGetJson(env, "channels", []);
  const channelById = new Map(
    (Array.isArray(channels) ? channels : []).filter(Boolean).map((c) => [c.id, c])
  );

  const targets = modelEntry.targets
    .map((t) => ({
      channel_id: t?.channel_id,
      upstream_model_id: t?.upstream_model_id,
      weight: t?.weight,
      channel: channelById.get(t?.channel_id),
      api_keys: getChannelApiKeys(channelById.get(t?.channel_id)),
    }))
    .filter(
      (t) =>
        t.channel &&
        typeof t.channel.base_url === "string" &&
        Array.isArray(t.api_keys) &&
        t.api_keys.length > 0 &&
        typeof t.upstream_model_id === "string" &&
        t.upstream_model_id &&
        Number(t.weight) > 0
    );

  if (targets.length === 0) {
    return sseResponseFromText("[系统提示]: 该模型的路由目标无效或不可用，请联系管理员。", {
      model: userModelId,
    });
  }

  const remaining = targets.slice();
  const timeoutMs = 45_000;

  while (remaining.length > 0) {
    const picked = weightedPick(remaining, (t) => t.weight);
    if (!picked) break;
    const idx = remaining.indexOf(picked);
    if (idx >= 0) remaining.splice(idx, 1);

    let upstreamUrl = "";
    try {
      upstreamUrl = buildUpstreamUrl(picked.channel.base_url, "/chat/completions");
    } catch (err) {
      console.error("invalid_channel_base_url", {
        channel_id: picked.channel_id,
        err: String(err),
      });
      continue;
    }
    const upstreamBody = JSON.parse(JSON.stringify(userBody));
    upstreamBody.model = picked.upstream_model_id;
    upstreamBody.stream = true;

    let upstreamResp = null;
    const triedKeys = new Set();
    while (triedKeys.size < picked.api_keys.length) {
      const apiKey = pickApiKeyRoundRobin(picked.channel_id, picked.api_keys);
      if (!apiKey || triedKeys.has(apiKey)) continue;
      triedKeys.add(apiKey);

      const upstreamHeaders = new Headers();
      upstreamHeaders.set("authorization", `Bearer ${apiKey}`);
      upstreamHeaders.set("content-type", "application/json");
      upstreamHeaders.set("accept", "text/event-stream");

      try {
        upstreamResp = await fetchWithTimeout(
          upstreamUrl,
          {
            method: "POST",
            headers: upstreamHeaders,
            body: JSON.stringify(upstreamBody),
          },
          timeoutMs
        );
      } catch (err) {
        console.error("upstream_fetch_error", {
          channel_id: picked.channel_id,
          err: String(err),
        });
        upstreamResp = null;
        break; // network/timeout: key rotation won't help much
      }

      if (upstreamResp.ok && upstreamResp.body) break;

      const text = await safeReadText(upstreamResp);
      console.error("upstream_bad_status", {
        channel_id: picked.channel_id,
        status: upstreamResp.status,
        body: text?.slice?.(0, 600),
      });

      // Only rotate API keys for auth/rate-limit related errors.
      if (![401, 403, 429].includes(Number(upstreamResp.status))) break;
      upstreamResp = null;
    }

    if (!upstreamResp || !upstreamResp.ok || !upstreamResp.body) continue;

    // JSON → SSE fallback: some upstreams ignore `stream:true` and return a single JSON payload.
    const ct = String(upstreamResp.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/event-stream")) {
      let data = null;
      try {
        data = await upstreamResp.json();
      } catch {
        try {
          const text = await safeReadText(upstreamResp);
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
      }

      const text =
        (typeof data?.choices?.[0]?.message?.content === "string" && data.choices[0].message.content) ||
        (typeof data?.choices?.[0]?.text === "string" && data.choices[0].text) ||
        (typeof data?.text === "string" && data.text) ||
        "";

      if (text) {
        ctx.waitUntil(incrementUsage(env, tenantKey));
        return sseResponseFromText(text, { model: userModelId });
      }

      console.error("upstream_non_sse_no_text", {
        channel_id: picked.channel_id,
        content_type: ct,
        sample: JSON.stringify(data || {}).slice(0, 600),
      });
      continue;
    }

    const headers = new Headers(upstreamResp.headers);
    withCors(headers);
    headers.set("content-type", "text/event-stream; charset=utf-8");
    headers.set("cache-control", "no-cache, no-transform");
    headers.set("x-gateway-selected-channel", String(picked.channel_id || ""));

    ctx.waitUntil(incrementUsage(env, tenantKey));
    return new Response(upstreamResp.body, { status: 200, headers });
  }

  return sseResponseFromText("[系统提示]: 所有可用通道均已离线或超时，请联系管理员。", {
    model: userModelId,
  });
}

async function safeReadText(resp) {
  try {
    if (!resp) return "";
    return await resp.text();
  } catch {
    return "";
  }
}

async function incrementUsage(env, tenantKey) {
  try {
    const t = await env.KV.get(tenantKey, { type: "json" });
    if (!t || typeof t !== "object") return;
    const used = Number(t.used_count) || 0;
    t.used_count = used + 1;
    await env.KV.put(tenantKey, JSON.stringify(t));
  } catch (e) {
    console.error("increment_usage_failed", String(e));
  }
}

function isAdminAuthed(request, env) {
  const pw = request.headers.get("x-admin-password") || "";
  return Boolean(env.ADMIN_PASSWORD) && pw === env.ADMIN_PASSWORD;
}

async function handleAdmin(request, env) {
  if (!isAdminAuthed(request, env)) {
    return json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: withCors(new Headers()) }
    );
  }

  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/admin\/+/, "").split("/").filter(Boolean);
  const resource = parts[0] || "";

  if (resource === "channels") return handleAdminChannels(request, env, parts.slice(1));
  if (resource === "models") return handleAdminModels(request, env, parts.slice(1));
  if (resource === "keys") return handleAdminKeys(request, env, parts.slice(1), url);

  return json(
    { ok: false, error: "not_found" },
    { status: 404, headers: withCors(new Headers()) }
  );
}

async function handleAdminChannels(request, env, rest) {
  const headers = withCors(new Headers());
  const channelsKey = "channels";

  if (request.method === "GET" && rest.length === 0) {
    const channels = await kvGetJson(env, channelsKey, []);
    return json(
      { ok: true, channels: Array.isArray(channels) ? channels : [] },
      { status: 200, headers }
    );
  }

  if (request.method === "GET" && rest.length === 2 && rest[1] === "upstream-models") {
    const channelId = decodeURIComponent(rest[0]);
    const channels = await kvGetJson(env, channelsKey, []);
    const ch = (Array.isArray(channels) ? channels : []).find((c) => c && c.id === channelId);
    if (!ch) return json({ ok: false, error: "channel_not_found" }, { status: 404, headers });
    let endpoint = "";
    try {
      endpoint = buildUpstreamUrl(ch.base_url, "/models");
    } catch (e) {
      return json({ ok: false, error: "invalid_base_url" }, { status: 400, headers });
    }
    try {
      const keys = getChannelApiKeys(ch);
      if (!keys.length) return json({ ok: false, error: "missing_api_key" }, { status: 200, headers });

      let last = null;
      for (const apiKey of keys) {
        const resp = await fetchWithTimeout(
          endpoint,
          { headers: { authorization: `Bearer ${apiKey}` } },
          20_000
        );
        const data = await resp.json().catch(() => null);
        last = { resp, data };
        if (resp.ok) return json({ ok: true, data }, { status: 200, headers });
        if (![401, 403, 429].includes(Number(resp.status))) break;
      }

      return json(
        { ok: false, error: "upstream_error", status: last?.resp?.status || 0, data: last?.data ?? null },
        { status: 200, headers }
      );
    } catch (e) {
      return json(
        { ok: false, error: "upstream_fetch_failed", detail: String(e) },
        { status: 200, headers }
      );
    }
  }

  if (request.method === "POST" && rest.length === 0) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object")
      return json({ ok: false, error: "bad_json" }, { status: 400, headers });
    const channels = await kvGetJson(env, channelsKey, []);
    const list = Array.isArray(channels) ? channels : [];
    const id = typeof body.id === "string" && body.id ? body.id : `ch_${crypto.randomUUID()}`;
    const apiKeys = normalizeApiKeys(
      Array.isArray(body.api_keys) ? body.api_keys : typeof body.api_key === "string" ? [body.api_key] : []
    );
    const channel = {
      id,
      name: String(body.name || id),
      base_url: String(body.base_url || ""),
      api_key: apiKeys[0] || "",
      api_keys: apiKeys,
    };
    if (!channel.base_url || apiKeys.length === 0)
      return json({ ok: false, error: "missing_fields" }, { status: 400, headers });
    if (list.some((c) => c && c.id === id))
      return json({ ok: false, error: "id_exists" }, { status: 409, headers });
    list.push(channel);
    await kvPutJson(env, channelsKey, list);
    return json({ ok: true, channel }, { status: 200, headers });
  }

  if ((request.method === "PUT" || request.method === "DELETE") && rest.length >= 1) {
    const channelId = decodeURIComponent(rest[0]);
    const channels = await kvGetJson(env, channelsKey, []);
    const list = Array.isArray(channels) ? channels : [];
    const idx = list.findIndex((c) => c && c.id === channelId);
    if (idx < 0) return json({ ok: false, error: "channel_not_found" }, { status: 404, headers });

    if (request.method === "DELETE") {
      const removed = list.splice(idx, 1)[0];
      await kvPutJson(env, channelsKey, list);
      return json({ ok: true, removed }, { status: 200, headers });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object")
      return json({ ok: false, error: "bad_json" }, { status: 400, headers });
    const prev = list[idx];

    const prevKeys = getChannelApiKeys(prev);
    const nextKeys =
      Array.isArray(body.api_keys)
        ? normalizeApiKeys(body.api_keys)
        : typeof body.api_key === "string"
          ? normalizeApiKeys([body.api_key])
          : prevKeys;
    if (!nextKeys.length) return json({ ok: false, error: "missing_api_key" }, { status: 400, headers });

    const next = {
      ...prev,
      name: typeof body.name === "string" ? body.name : prev.name,
      base_url: typeof body.base_url === "string" ? body.base_url : prev.base_url,
      api_key: nextKeys[0],
      api_keys: nextKeys,
    };
    list[idx] = next;
    await kvPutJson(env, channelsKey, list);
    return json({ ok: true, channel: next }, { status: 200, headers });
  }

  return json({ ok: false, error: "not_found" }, { status: 404, headers });
}

async function handleAdminModels(request, env, rest) {
  const headers = withCors(new Headers());
  const modelsKey = "models";

  if (request.method === "GET" && rest.length === 0) {
    const models = await kvGetJson(env, modelsKey, []);
    return json({ ok: true, models: Array.isArray(models) ? models : [] }, { status: 200, headers });
  }

  if (request.method === "POST" && rest.length === 0) {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object")
      return json({ ok: false, error: "bad_json" }, { status: 400, headers });
    const user_model_id = String(body.user_model_id || "");
    if (!user_model_id) return json({ ok: false, error: "missing_user_model_id" }, { status: 400, headers });
    const models = await kvGetJson(env, modelsKey, []);
    const list = Array.isArray(models) ? models : [];
    if (list.some((m) => m && m.user_model_id === user_model_id)) {
      return json({ ok: false, error: "user_model_id_exists" }, { status: 409, headers });
    }
    const entry = {
      user_model_id,
      display_name: String(body.display_name || user_model_id),
      targets: Array.isArray(body.targets) ? body.targets : [],
    };
    list.push(entry);
    await kvPutJson(env, modelsKey, list);
    return json({ ok: true, model: entry }, { status: 200, headers });
  }

  if ((request.method === "PUT" || request.method === "DELETE") && rest.length >= 1) {
    const userModelId = decodeURIComponent(rest[0]);
    const models = await kvGetJson(env, modelsKey, []);
    const list = Array.isArray(models) ? models : [];
    const idx = list.findIndex((m) => m && m.user_model_id === userModelId);
    if (idx < 0) return json({ ok: false, error: "model_not_found" }, { status: 404, headers });

    if (request.method === "DELETE") {
      const removed = list.splice(idx, 1)[0];
      await kvPutJson(env, modelsKey, list);
      return json({ ok: true, removed }, { status: 200, headers });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object")
      return json({ ok: false, error: "bad_json" }, { status: 400, headers });
    const prev = list[idx];
    const next = {
      ...prev,
      display_name: typeof body.display_name === "string" ? body.display_name : prev.display_name,
      targets: Array.isArray(body.targets) ? body.targets : prev.targets,
    };
    list[idx] = next;
    await kvPutJson(env, modelsKey, list);
    return json({ ok: true, model: next }, { status: 200, headers });
  }

  return json({ ok: false, error: "not_found" }, { status: 404, headers });
}

async function handleAdminKeys(request, env, rest, url) {
  const headers = withCors(new Headers());

  if (request.method === "GET" && rest.length === 0) {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 200);
    const cursor = url.searchParams.get("cursor") || undefined;
    const listed = await env.KV.list({ prefix: "key:", limit, cursor });
    const items = await Promise.all(
      listed.keys.map(async (k) => {
        const access_key = k.name.slice("key:".length);
        const v = await env.KV.get(k.name, { type: "json" });
        return { access_key, ...(v && typeof v === "object" ? v : {}) };
      })
    );
    return json(
      {
        ok: true,
        keys: items,
        cursor: listed.list_complete ? null : listed.cursor,
        list_complete: listed.list_complete,
      },
      { status: 200, headers }
    );
  }

  if (request.method === "POST" && rest.length === 0) {
    const body = await request.json().catch(() => ({}));
    const access_key =
      typeof body.access_key === "string" && body.access_key ? body.access_key : `ak_${crypto.randomUUID()}`;
    const tenantKey = `key:${access_key}`;
    const exists = await env.KV.get(tenantKey);
    if (exists !== null) return json({ ok: false, error: "access_key_exists" }, { status: 409, headers });

    const tenant = {
      allowed_models: Array.isArray(body.allowed_models) ? body.allowed_models : [],
      usage_limit: Number(body.usage_limit) || 0,
      used_count: Number(body.used_count) || 0,
      status: typeof body.status === "string" ? body.status : "active",
    };
    await env.KV.put(tenantKey, JSON.stringify(tenant));
    return json({ ok: true, access_key, tenant }, { status: 200, headers });
  }

  if (
    (request.method === "PUT" || request.method === "DELETE" || request.method === "GET") &&
    rest.length >= 1
  ) {
    const accessKey = decodeURIComponent(rest[0]);
    const tenantKey = `key:${accessKey}`;

    if (request.method === "GET") {
      const t = await env.KV.get(tenantKey, { type: "json" });
      if (!t) return json({ ok: false, error: "not_found" }, { status: 404, headers });
      return json({ ok: true, access_key: accessKey, tenant: t }, { status: 200, headers });
    }

    if (request.method === "DELETE") {
      await env.KV.delete(tenantKey);
      return json({ ok: true }, { status: 200, headers });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object")
      return json({ ok: false, error: "bad_json" }, { status: 400, headers });
    const prev = (await env.KV.get(tenantKey, { type: "json" })) || {};
    const next = {
      ...prev,
      allowed_models: Array.isArray(body.allowed_models) ? body.allowed_models : prev.allowed_models,
      usage_limit: body.usage_limit !== undefined ? Number(body.usage_limit) || 0 : prev.usage_limit,
      used_count: body.used_count !== undefined ? Number(body.used_count) || 0 : prev.used_count,
      status: typeof body.status === "string" ? body.status : prev.status,
    };
    await env.KV.put(tenantKey, JSON.stringify(next));
    return json({ ok: true, access_key: accessKey, tenant: next }, { status: 200, headers });
  }

  return json({ ok: false, error: "not_found" }, { status: 404, headers });
}
