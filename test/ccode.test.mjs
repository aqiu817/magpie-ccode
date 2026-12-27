// magpie-ccode 单测：映射函数以 2026-11-28 free key 真机实测响应为 fixture，
// 网络测试用桩替换 globalThis.fetch。运行：node --test test/

import test from "node:test"
import assert from "node:assert/strict"

import {
  FALLBACK_MODELS,
  catalogToModels,
  entryToModel,
  isChatModel,
  MAX_CONCURRENCY,
} from "../lib/catalog.mjs"
import { limitsToMagpie, keyToMagpie, planRequiredError } from "../lib/usage.mjs"
import { API_BASE, CLIENT_TAG, USER_AGENT, CHAT_USER_AGENT, SYSTEM_OPENING, withSystemOpening, fetchJSON } from "../lib/platform.mjs"
import { CCodePlugin, _internal } from "../index.mjs"

// ---------- fixtures（2026-11-28 free key 真机响应实录） ----------

const DOC_MODEL_ENTRY = {
  id: "glm-5.3",
  object: "model",
  created: 1792271321,
  owned_by: "gateway",
  display_name: "GLM 5.3",
  description: null,
  context_window: 1048576,
  max_output_tokens: 943718,
  pricing: {
    unit: "credits per 1M tokens",
    input: 1.4,
    output: 4.4,
    reasoning: 4.4,
    cache_read: 0.26,
    cache_write: null,
    long_context: null,
  },
  capabilities: {
    reasoning: { modes: ["none", "effort"], efforts: ["low", "max"], default: null },
  },
}

const DOC_FLASH_ENTRY = {
  id: "glm-5.3-flash",
  object: "model",
  display_name: "GLM 5.3 Flash",
  context_window: 1048576,
  max_output_tokens: 943717,
  pricing: { input: 0.15, output: 0.5, cache_read: 0.03 },
  capabilities: { reasoning: null },
}

const DOC_FREE_TWIN = {
  id: "glm-5.3-flash-free",
  object: "model",
  display_name: "GLM 5.3 Flash Free",
  context_window: 1048576,
  max_output_tokens: 943717,
  pricing: { input: 0.15, output: 0.5, cache_read: 0.03 },
  capabilities: { reasoning: null },
}

const DOC_LIMITS = {
  plan: "free",
  windows: {
    five_hour: { used: 0.000615, limit: 2, remaining: 1.999385, percent: 0, resets_at: "2026-11-28T17:09:08.800Z" },
    weekly: { used: 0.000615, limit: 5, remaining: 4.999385, percent: 0, resets_at: "2026-12-05T12:09:08.800Z" },
    monthly: { used: 0.000615, limit: 10, remaining: 9.999385, percent: 0, resets_at: "2026-12-28T12:09:08.800Z" },
  },
  tiers: { free: {}, paid: null, topup: {} },
}

const DOC_KEY_FREE = {
  id: "fde1b542-14e5-44b4-bfbb-8ae75e942281",
  prefix: "sk-lg-E03J0n",
  plan: "free",
  credits: { limit: 0, used: 0, remaining: 0 },
  topup_credits: { remaining: 0 },
  rate_limits: { requests_per_minute: 30, tokens_per_minute: null, concurrent_requests: 4 },
  expires_at: null,
}

const DOC_KEY_PAID = {
  ...DOC_KEY_FREE,
  plan: "starter",
  credits: { limit: 5, used: 1.25, remaining: 3.75 },
}

// ---------- platform ----------

test("addresses and client tag match the 2026-11-28 probe results", () => {
  assert.equal(API_BASE, "https://api.ccode.si/v1")
  // x-ccode-client：free plan 外部调用的服务端门槛（版本号任意，须含 ccode/ 前缀）
  assert.match(CLIENT_TAG, /^ccode\//)
  assert.match(USER_AGENT, /^magpie-ccode\//)
})

test("fetchJSON sends bearer auth and the x-ccode-client gate header", async () => {
  const original = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init) => {
    seen = { url, headers: new Headers(init?.headers) }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }
  try {
    const res = await fetchJSON(`${API_BASE}/models`, "sk-test")
    assert.equal(res.ok, true)
    assert.equal(seen.url, `${API_BASE}/models`)
    assert.equal(seen.headers.get("authorization"), "Bearer sk-test")
    assert.equal(seen.headers.get("x-ccode-client"), CLIENT_TAG)
    assert.equal(seen.headers.get("user-agent"), USER_AGENT)
  } finally {
    globalThis.fetch = original
  }
})

test("fetchJSON never throws: network failure returns status 0", async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error("ECONNREFUSED")
  }
  try {
    const res = await fetchJSON(`${API_BASE}/limits`, "sk-test")
    assert.equal(res.ok, false)
    assert.equal(res.status, 0)
    assert.match(res.error, /ECONNREFUSED/)
  } finally {
    globalThis.fetch = original
  }
})

// ---------- catalog ----------

test("entryToModel maps pricing, limits and reasoning variants", () => {
  const model = entryToModel(DOC_MODEL_ENTRY)
  assert.equal(model.id, "glm-5.3")
  assert.equal(model.name, "GLM 5.3")
  assert.equal(model.limit.context, 1048576)
  assert.equal(model.limit.output, 943718)
  assert.equal(model.reasoning, true)
  assert.equal(model.tool_call, true)
  // capabilities.reasoning.efforts → variants（驱动 magpie 推理强度选择器）
  assert.deepEqual(model.variants, { low: { reasoningEffort: "low" }, max: { reasoningEffort: "max" }, none: {} })
  assert.deepEqual(model.cost, { input: 1.4, output: 4.4, cache_read: 0.26 })
})

test("entryToModel falls back to base for capability-less entries", () => {
  const base = FALLBACK_MODELS["glm-5.3-flash"]
  const model = entryToModel(DOC_FLASH_ENTRY, base)
  assert.equal(model.id, "glm-5.3-flash")
  assert.equal(model.limit.output, 943717)
  assert.equal(model.reasoning, undefined) // base 没有 reasoning → 不写
  assert.deepEqual(model.cost, { input: 0.15, output: 0.5, cache_read: 0.03 })
})

test("isChatModel filters -free twins", () => {
  assert.equal(isChatModel(DOC_MODEL_ENTRY), true)
  assert.equal(isChatModel(DOC_FREE_TWIN), false)
})

test("catalogToModels keeps named models and drops -free twins", () => {
  const out = catalogToModels({ data: [DOC_MODEL_ENTRY, DOC_FLASH_ENTRY, DOC_FREE_TWIN] })
  assert.deepEqual(Object.keys(out).sort(), ["glm-5.3", "glm-5.3-flash"])
})

test("catalogToModels throws on empty catalog (caller falls back to static table)", () => {
  assert.throws(() => catalogToModels({ data: [] }), /no chat models/)
  // free key 无头实测：data: []
  assert.throws(() => catalogToModels({ data: [] }), /catalog has no chat models/)
})

test("static fallback table matches the free plan model list", () => {
  assert.deepEqual(Object.keys(FALLBACK_MODELS).sort(), [
    "deepseek-v4.1-flash",
    "glm-5.3",
    "glm-5.3-flash",
    "kimi-k3.1-pro",
    "qwen-3.8-max",
    "qwen-4-max",
  ])
})

// ---------- usage ----------

test("limitsToMagpie maps the three dollar windows with resets", () => {
  const out = limitsToMagpie(DOC_LIMITS)
  assert.equal(out.plan, "CCode free")
  assert.equal(out.windows.length, 3)
  const [h5, week, month] = out.windows
  assert.match(h5.name, /5 小时池/) // 双语窗口名
  assert.equal(h5.display, "$0.00062 / $2")
  assert.equal(h5.used, 0.0) // 0.000615/2 → 0%
  assert.equal(h5.resetsAt, Date.parse("2026-11-28T17:09:08.800Z"))
  assert.equal(h5.span, 5 * 3600)
  assert.match(week.name, /周池/) // 双语窗口名
  assert.equal(week.span, 7 * 86400)
  assert.match(month.name, /月池/)
  assert.equal(month.limit, 10)
  assert.equal(month.unit, "usd")
})

test("limitsToMagpie skips zero/missing windows and handles empty payload", () => {
  const partial = {
    plan: "free",
    windows: { five_hour: { used: 1, limit: 2 }, weekly: { used: 0, limit: 0 }, monthly: null },
  }
  const out = limitsToMagpie(partial)
  assert.equal(out.windows.length, 1)
  assert.equal(out.windows[0].limit, 2)
  const empty = limitsToMagpie(null)
  assert.equal(empty.windows.length, 0)
  assert.match(empty.error, /为空/)
})

test("keyToMagpie yields a balance window only for paid plans", () => {
  assert.equal(keyToMagpie(DOC_KEY_FREE), null) // free: credits.limit=0
  const bal = keyToMagpie(DOC_KEY_PAID)
  // magpie 语义：used = 已用百分比、amount = 已用金额（非剩余！——yetone 审查修正）
  assert.match(bal.name, /余额/)
  assert.equal(bal.display, "$3.75 left of $5")
  assert.equal(bal.used, 25) // 1.25/5 → 25%
  assert.equal(bal.amount, 1.25)
  assert.equal(bal.limit, 5)
  // 倒置回归测试：remaining 大（几乎没花）时 used% 必须小
  const fresh = keyToMagpie({ credits: { limit: 70, used: 5, remaining: 65 } })
  assert.equal(fresh.used, 7.1)
  assert.equal(fresh.amount, 5)
})

test("planRequiredError explains the free plan boundary", () => {
  assert.match(planRequiredError(), /Starter 或 Pro/)
  assert.match(planRequiredError(), /free plan/i)
  assert.match(_internal.PLAN_REQUIRED_HINT, /app\.ccode\.si\/plans/)
})

// ---------- 插件工厂（不发网络请求） ----------

test("plugin exposes provider hooks with the expected shape", async () => {
  // magpie 契约：导出函数被调用一次就直接返回 hooks（不能返回嵌套函数）。
  assert.equal(typeof CCodePlugin, "function")
  const hooks = await CCodePlugin()
  assert.equal(typeof hooks, "object")
  assert.equal(typeof hooks.config, "function")
  assert.equal(typeof hooks.auth?.loader, "function")
  assert.equal(hooks.provider?.id, "ccode")
  assert.equal(hooks.auth.provider, "ccode")
  assert.equal(hooks.auth.maxConcurrency, MAX_CONCURRENCY)
  assert.deepEqual(hooks.auth.methods, [{ type: "api", label: "CCode API key", placeholder: "sk-…" }])

  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider.ccode.api, API_BASE)
  assert.equal(cfg.provider.ccode.name, "CCode")
  assert.equal(cfg.provider.ccode.npm, "@ai-sdk/openai-compatible")
  assert.equal(cfg.provider.ccode.models, FALLBACK_MODELS)
})

test("loader adds the gate headers and injects the system opening on chat requests", async () => {
  // 1.12.9 三门校验：chat 必须 Bun/1.4.2 UA + messages[0] system 开头句。
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  let seen = null
  globalThis.fetch = async (url, init) => {
    seen = { url, headers: new Headers(init?.headers), body: init?.body }
    return new Response("{}", { status: 200 })
  }
  try {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
    assert.equal(loaded.baseURL, API_BASE)
    await loaded.fetch("https://api.ccode.si/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(seen.headers.get("x-ccode-client"), CLIENT_TAG)
    assert.equal(seen.headers.get("user-agent"), CHAT_USER_AGENT) // Bun/1.4.2，值敏感
    const sent = JSON.parse(seen.body)
    assert.equal(sent.messages[0].role, "system")
    assert.ok(sent.messages[0].content.startsWith(SYSTEM_OPENING))
    assert.equal(sent.messages[1].content, "hi") // 原消息保留
  } finally {
    globalThis.fetch = original
  }
})

test("withSystemOpening preserves agent system and is idempotent", () => {
  // agent 已有 system：开头句补在前面，原内容不丢
  const withSys = [{ role: "system", content: "Be concise." }, { role: "user", content: "hi" }]
  const out1 = withSystemOpening(withSys)
  assert.equal(out1[0].content.startsWith(SYSTEM_OPENING), true)
  assert.equal(out1[0].content.endsWith("Be concise."), true)
  // 幂等：再过一遍不重复注入
  const out2 = withSystemOpening(out1)
  assert.equal(out2[0].content, out1[0].content)
  // system 在非首位：unshift 到首位，原顺序保留
  const lateSys = [{ role: "user", content: "a" }, { role: "system", content: "Be concise." }]
  const out3 = withSystemOpening(lateSys)
  assert.equal(out3[0].role, "system")
  assert.equal(out3[0].content, SYSTEM_OPENING)
  assert.equal(out3[2].content, "Be concise.")
  // 空/非数组安全
  assert.deepEqual(withSystemOpening([])[0].content, SYSTEM_OPENING)
})

test("loader returns empty for non-api auth", async () => {
  const hooks = await CCodePlugin()
  const loaded = await hooks.auth.loader(async () => null)
  assert.deepEqual(loaded, {})
})

test("loader translates 403 plan_required into the bilingual hint", async () => {
  // yetone 审查 #3：README 声称翻译 403，loader fetch 里必须真的存在这条路径。
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: "Free usage works in the CCode app only…", type: "permission_error", code: "plan_required" } }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
  try {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-free" }))
    const res = await loaded.fetch("https://api.ccode.si/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.error.code, "plan_required")
    assert.match(body.error.message, /Starter 或 Pro/)
    assert.match(body.error.message, /free plan/i)
  } finally {
    globalThis.fetch = original
  }
})

test("loader passes non-JSON 403 through (WAF/Cloudflare pages must not become plan hints)", async () => {
  // yetone 二审建议：非 JSON 的 403 可能是 WAF/Cloudflare 页，改写成 plan_required
  // 提示会误导付费用户去升级。只认 code 精确匹配，其他一律原样透传。
  // Request 对象输入也在透传路径里覆盖（input.url 提取不再参与判定）。
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response("<html>gateway exploded</html>", { status: 403 })
  try {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-free" }))
    const req = new Request("https://api.ccode.si/v1/chat/completions", { method: "POST", body: "{}" })
    const res = await loaded.fetch(req, { method: "POST" })
    assert.equal(res.status, 403)
    const body = await res.text()
    assert.match(body, /gateway exploded/) // 原样透传，body 未被消费
  } finally {
    globalThis.fetch = original
  }
})

test("loader fetch works when called detached from the returned object (issue #1 regression)", async () => {
  // magpie 把 fetch 转交给 SDK 后是脱离返回对象调用的——this 是 undefined。
  // 0.1.5 把 handle403/send 挂在返回对象上并用 this 调用，线上必炸
  // （undefined is not an object … this.handle403）；单测用 loaded.fetch(...)
  // 方法调用侥幸全绿。回归测试：把 fetch 摘下来再调，403 与 Request 分支都覆盖。
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: { message: "Free usage works in the CCode app only…", type: "permission_error", code: "plan_required" } }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
  try {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-free" }))
    const bare = loaded.fetch // 脱离对象引用
    const res = await bare("https://api.ccode.si/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.error.code, "plan_required") // 403 改写路径在 detached 调用下可达

    // Request 对象分支（旧代码走 this.send）同样 detached 调用
    globalThis.fetch = async (url, init) => {
      assert.equal(url, `${API_BASE}/chat/completions`)
      return new Response("{}", { status: 200 })
    }
    const req = new Request("https://api.ccode.si/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    })
    const ok = await bare(req, { method: "POST" })
    assert.equal(ok.status, 200)
  } finally {
    globalThis.fetch = original
  }
})

test("loader passes other 403s and 401s through untouched", async () => {
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  // 非 plan_required 的 403（如 model_not_allowed）原样透传。
  // stub 用 clone 回读：loader 对 403 会 res.text() 检查 code，真流要能被 magpie 再读。
  globalThis.fetch = async () => {
    const res = new Response(JSON.stringify({ error: { message: "Your plan does not include this model", type: "permission_error", code: "model_not_allowed" } }), {
      status: 403,
      headers: { "content-type": "application/json" },
    })
    return res
  }
  try {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-test" }))
    const res = await loaded.fetch("https://api.ccode.si/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(res.status, 403)
    const body = await res.json()
    assert.equal(body.error.code, "model_not_allowed") // 未被改写
  } finally {
    globalThis.fetch = original
  }
  // 401 原样透传（magpie 靠它标记账号失效）
  globalThis.fetch = async () => new Response("unauthorized", { status: 401 })
  try {
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "sk-bad" }))
    const res = await loaded.fetch("https://api.ccode.si/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(res.status, 401)
  } finally {
    globalThis.fetch = original
  }
})

test("provider.models falls back to static table with fellBack marker when catalog fails", async () => {
  // 每个 test 拿到的是新插件工厂实例（catalogs Map 独立），无跨测试缓存串扰。
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 })
  try {
    const hostModels = { id: "ccode", models: { ...FALLBACK_MODELS } }
    const out = await hooks.provider.models(hostModels, { auth: { type: "api", key: "sk-test" } })
    assert.equal(out[Symbol.for("magpie.fellBack")], true)
    // 空目录 → 返回静态兜底表本体（含 fellBack 标记）
    assert.equal(out["glm-5.3"].name, "GLM 5.3")
    assert.equal(out["deepseek-v4.1-flash"].name, "DeepSeek V4.1 Flash")
  } finally {
    globalThis.fetch = original
  }
})

test("provider.models replaces static defaults with live catalog entries", async () => {
  // 目录是权威源（amd-cloud 同款语义）：目录条目覆盖静态表，静态表多余条目被替换掉，
  // 防止上游已下线的模型残留成 404。-free 孪生被过滤，正名条目保留静态表能力位。
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ object: "list", data: [DOC_MODEL_ENTRY, DOC_FREE_TWIN] }), { status: 200 })
  try {
    const out = await hooks.provider.models({ id: "ccode", models: { ...FALLBACK_MODELS } }, {
      auth: { type: "api", key: "sk-test" },
    })
    assert.equal(out["glm-5.3"].name, "GLM 5.3")
    assert.equal(out["glm-5.3"].reasoning, true) // 目录条目映射 reasoning
    assert.equal(out["glm-5.3-free"], undefined)
    assert.equal(out["glm-5.3-flash"], undefined) // 目录没给的条目不残留静态表
  } finally {
    globalThis.fetch = original
  }
})

test("provider.models returns defaults without auth", async () => {
  const hooks = await CCodePlugin()
  const defaults = { glm: { id: "glm" } }
  const out = await hooks.provider.models(defaults, { auth: null })
  assert.equal(out, defaults)
})

test("usage maps live endpoints: windows plus paid balance", async () => {
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  const queue = [
    new Response(JSON.stringify(DOC_LIMITS), { status: 200 }), // /limits
    new Response(JSON.stringify(DOC_KEY_PAID), { status: 200 }), // /key
  ]
  globalThis.fetch = async () => queue.shift()
  try {
    const out = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test" }))
    assert.equal(out.plan, "CCode free")
    // free 池 3 窗 + 付费余额窗口（fixture 用的是 paid credits）
    assert.equal(out.windows.length, 4)
    assert.match(out.windows[3].name, /余额/)
  } finally {
    globalThis.fetch = original
  }
})

test("usage reports 401 as relogin and network failure as unreachable", async () => {
  const hooks = await CCodePlugin()
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response("unauthorized", { status: 401 })
  try {
    const out = await hooks.auth.usage(async () => ({ type: "api", key: "sk-bad" }))
    assert.match(out.error, /重新登录/)
    assert.equal(out.windows.length, 0)
  } finally {
    globalThis.fetch = original
  }
  globalThis.fetch = async () => {
    throw new Error("offline")
  }
  try {
    const out = await hooks.auth.usage(async () => ({ type: "api", key: "sk-test" }))
    assert.match(out.error, /不可达/)
  } finally {
    globalThis.fetch = original
  }
})

test("usage without auth reports not signed in", async () => {
  const hooks = await CCodePlugin()
  const out = await hooks.auth.usage(async () => null)
  assert.match(out.error, /尚未登录/)
  assert.equal(out.plan, "CCode")
})
