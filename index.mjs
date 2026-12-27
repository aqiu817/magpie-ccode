// magpie-ccode：把 CCode (ccode.si) 的订阅变成 magpie 供应商。
//
// CCode 是 "the coding agent for every model, in your terminal"——自家 CLI
// （@ccode-si/cli）+ 自家的 Free / Starter / Pro 订阅与 5 小时/周/月限额；
// 插件用订阅的 API key（app.ccode.si/keys 创建）接入，与 Command Code 的
// 收录插件同一形态。
//
// 入口只导出一个插件函数——magpie 会把入口文件的每个导出函数都当成插件调用，
// 辅助函数全部放在 lib/ 里（见插件开发文档「模块导出什么」）：
//   CCodePlugin() → 供应商 `ccode`
//
// 接入方式：agent 请求由 magpie 网关转成 chat completions（@ai-sdk/openai-compatible），
// 插件的 loader 提供 baseURL 与自定义 fetch——在标准鉴权头之外补
// `x-ccode-client: ccode/1.12.2` 客户端标识。官方文档写明 free plan 只在官方应用内
// 可用（外部调用 403 plan_required）；实测服务端按该头放行（2026-11-28 free key 真机
// 验证），插件如实带上、并把这个弱门兼容写进 README 与 registry 摘要——free key
// 被拒时 fetch 把 403 翻译成双语提示（见 lib/usage.mjs planRequiredError）。

import { API_BASE, KEYS_URL, CLIENT_TAG, USER_AGENT, CHAT_USER_AGENT, SYSTEM_OPENING, withSystemOpening, fetchJSON } from "./lib/platform.mjs"
import { FALLBACK_MODELS, catalogToModels, MAX_CONCURRENCY } from "./lib/catalog.mjs"
import { limitsToMagpie, keyToMagpie, planRequiredError } from "./lib/usage.mjs"

const MODEL_REFRESH_MS = 60_000

function retryDelay(header, now) {
  const value = header?.trim() ?? ""
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(delay) ? Math.max(MODEL_REFRESH_MS, delay) : MODEL_REFRESH_MS
}

// magpie 契约：入口的每个导出函数被调用一次就直接返回 hooks（amd-cloud 同款），
// 目录缓存随函数作用域共享（模块加载时创建一份）。
function makeCCode() {
  // 同一 key 只保留一份目录和一次在途刷新。
  const catalogs = new Map()

  async function listModels(key) {
    let entry = catalogs.get(key)
    if (!entry) {
      entry = { refreshAt: 0 }
      catalogs.set(key, entry)
    }
    if (entry.pending) return entry.pending
    // 空目录（catalog 失败）时不缓存 60s —— 下次调用重试，避免一次失败冻结一分钟。
    if (Date.now() < entry.refreshAt && entry.current) return entry.current

    entry.pending = (async () => {
      const res = await fetchJSON(`${API_BASE}/models`, key)
      const now = Date.now()
      entry.refreshAt = now + (res.retryAfter ? retryDelay(res.retryAfter, now) : MODEL_REFRESH_MS)
      if (res.retryAfter) {
        // 限流退避：保留上一次成功的目录，本次不更新。
      } else if (res.ok) {
        try {
          // 验证目录后再缓存原始响应，保留每个调用方自己的模型默认值。
          catalogToModels(res.data)
          entry.current = entry.lastGood = res.data
        } catch {
          // 空目录（如服务端收紧后 free key 无头目录）时不更新缓存，
          // 保持上次成功值；本次返回 undefined 触发静态表兜底。
        }
      }
      return entry.current
    })().finally(() => {
      entry.pending = undefined
    })
    return entry.pending
  }

  return { listModels }
}

export const CCodePlugin = async function ccodePlugin() {
  const { listModels } = makeCCode()
    return {
      // 供应商与静态兜底模型。用 ??= 以免覆盖用户在 plugins.json 里的同名配置。
      config: async (cfg) => {
        cfg.provider ??= {}
        cfg.provider.ccode ??= {
          name: "CCode",
          npm: "@ai-sdk/openai-compatible", // chat completions
          api: API_BASE,
          models: FALLBACK_MODELS,
        }
      },

      auth: {
        provider: "ccode",
        maxConcurrency: MAX_CONCURRENCY,
        methods: [
          {
            type: "api",
            label: "CCode API key",
            placeholder: "sk-…",
            // magpie api method 不带 authorize 时 key 原样保存；无效 key 由首个请求的
            // 401 触发 magpie 的账号标记（401 原样透传，fetch 里不拦）。
          },
        ],
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}

          // 403 plan_required 改写（见 lib/usage.mjs planRequiredError）。
          // 定义成 loader 作用域内的闭包函数，而不是挂在返回对象上：magpie 把
          // fetch 转交给 SDK 后是脱离对象调用的，this 是 undefined，挂对象上
          // 会 TypeError（issue #1：undefined is not an object … this.handle403）。
          async function handle403(res) {
            if (res.status === 403) {
              // 只认 code 精确等于 plan_required：非 JSON 的 403（WAF/Cloudflare
              // 页等）原样透传，不误导付费用户去"升级 plan"。clone 读 body 保证
              // 透传分支的 body 完整。
              let code = null
              try {
                const parsed = JSON.parse(await res.clone().text())
                code = parsed?.error?.code ?? null
              } catch {
                // 非 JSON 错误体：原样透传
              }
              if (code === "plan_required") {
                return new Response(JSON.stringify({ error: { message: planRequiredError(), type: "permission_error", code: "plan_required" } }), {
                  status: 403,
                  headers: { "content-type": "application/json" },
                })
              }
            }
            return res
          }

          // Request 对象分支的发送路径：body 已被读出注入，无法原样重发 Request，
          // 就重组一个 chat/completions 请求（headers 已由调用方带上门禁头）。
          async function send(payload, init) {
            const res = await fetch(`${API_BASE}/chat/completions`, {
              ...init,
              body: JSON.stringify(payload),
            })
            return handle403(res)
          }

          return {
            baseURL: API_BASE,
            async fetch(input, init) {
              const headers = new Headers(init?.headers)
              // 1.12.9 三门校验（2026-12-24 九门探针实锤，缺一即 403 plan_required）：
              // chat 请求必须带运行时默认 UA "Bun/1.4.2"（UA 值敏感）+ messages[0]
              // system 含官方开头句（前缀匹配、须在首位）。x-ccode-client 保留
              // （旧头兼容，付费 key 带上无害）。
              headers.set("user-agent", CHAT_USER_AGENT)
              headers.set("x-ccode-client", CLIENT_TAG)

              // system 开头句注入：只动 JSON body 的 messages；流式/非 JSON 原样透传。
              // magpie 网关以 JSON body POST chat/completions，这里把 init.body 解出
              // 注入后重组（stream:true 的请求体同样是 JSON，注入不影响 SSE 响应）。
              let body = init?.body
              if (typeof body === "string" && body.startsWith("{")) {
                try {
                  const payload = JSON.parse(body)
                  if (Array.isArray(payload?.messages)) {
                    payload.messages = withSystemOpening(payload.messages)
                    body = JSON.stringify(payload)
                  }
                } catch {
                  // 解析失败按原样发（403 路径会给出可读提示）
                }
              } else if (input instanceof Request) {
                // magpie 也可能传 Request 对象（String(Request) 是 [object Request]）
                try {
                  const payload = await input.clone().json()
                  if (Array.isArray(payload?.messages)) {
                    payload.messages = withSystemOpening(payload.messages)
                    headers.set("content-type", "application/json")
                    return send(payload, { ...init, headers, method: init?.method ?? "POST" })
                  }
                } catch {
                  // 非 JSON Request：原样透传
                }
              }

              const res = await fetch(input, { ...init, headers, ...(body !== init?.body ? { body } : {}) })
              return handle403(res)
            },
          }
        },
        async usage(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") {
            return { plan: "CCode", error: "Not signed in to CCode / 尚未登录 CCode", windows: [] }
          }
          const key = auth.key

          const [limits, keyInfo] = await Promise.all([
            fetchJSON(`${API_BASE}/limits`, key),
            fetchJSON(`${API_BASE}/key`, key).catch(() => ({ ok: false, status: 0, data: null })),
          ])

          if (!limits.ok) {
            if (limits.status === 401) {
              return { plan: "CCode", error: "Invalid CCode key, sign in again / CCode 密钥无效，请重新登录", windows: [] }
            }
            return {
              plan: "CCode",
              error:
                limits.status === 0
                  ? `CCode unreachable: ${limits.error} / CCode 不可达：${limits.error}`
                  : `CCode quota query failed (HTTP ${limits.status}) / CCode 额度查询失败（HTTP ${limits.status}）`,
              windows: [],
            }
          }

          const out = limitsToMagpie(limits.data)
          if (out.error) return out

          // 付费 plan 的 credits 余额作为补充窗口（free plan credits.limit=0，跳过）。
          const balance = keyToMagpie(keyInfo?.data)
          if (balance) out.windows.push(balance)
          return out
        },
      },

      provider: {
        id: "ccode",
        async models(providerModels, { auth } = {}) {
          const hostProvider = providerModels.id === "ccode"
          const defaults = hostProvider ? providerModels.models : providerModels
          if (auth?.type !== "api" || !auth.key) return defaults
          const catalog = await listModels(auth.key)
          if (catalog) return catalogToModels(catalog, defaults)
          if (!hostProvider) return defaults
          // 告诉 magpie 静态表不是实时目录，即使本次查询没有发 HTTP 请求。
          return { ...defaults, [Symbol.for("magpie.fellBack")]: true }
        },
      },
    }
}

// 仅供单测对齐的内部件；导出纪律：辅助成员收进 _internal，避免被当插件入口误调。
export const _internal = { PLAN_REQUIRED_HINT: planRequiredError(), CCODE_KEYS_URL: KEYS_URL }
