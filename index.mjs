// magpie-ccode：把 CCode (ccode.si) 聚合网关变成 magpie 供应商。
//
// 入口只导出一个插件函数——magpie 会把入口文件的每个导出函数都当成插件调用，
// 辅助函数全部放在 lib/ 里（见插件开发文档「模块导出什么」）：
//   CCodePlugin() → 供应商 `ccode`
//
// 接入方式：agent 请求由 magpie 网关统一转成 chat completions（@ai-sdk/openai-compatible），
// 插件的 loader 提供 baseURL 与自定义 fetch——在标准鉴权头之外补
// `x-ccode-client: ccode/1.12.2`（free plan 外部调用的服务端门槛，付费 key 带上无害，
// 2026-11-28 free key 真机实锤）。
//
// Plan 覆盖：free（$10/月，6 个开放模型）/ Starter（$1 买 $5）/ Pro（$10 买 $70）。
// free key 从外部调用依赖 x-ccode-client 弱门，官方随时可能收紧——403 plan_required
// 会被翻译成友好提示（见 lib/usage.mjs planRequiredError）。

import { API_BASE, KEYS_URL, CLIENT_TAG, USER_AGENT, fetchJSON } from "./lib/platform.mjs"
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
            // 401 触发 magpie 的账号标记。plan_required（403）由 chat fetch 翻译。
          },
        ],
        async loader(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}
          return {
            baseURL: API_BASE,
            async fetch(input, init) {
              const headers = new Headers(init?.headers)
              headers.set("user-agent", USER_AGENT)
              // free plan 外部调用的服务端门槛；付费 key 带上无害。
              headers.set("x-ccode-client", CLIENT_TAG)
              const res = await fetch(input, { ...init, headers })
              return res
            },
          }
        },
        async usage(getAuth) {
          const auth = await getAuth()
          if (auth?.type !== "api") {
            return { plan: "CCode", error: "尚未登录 CCode", windows: [] }
          }
          const key = auth.key

          const [limits, keyInfo] = await Promise.all([
            fetchJSON(`${API_BASE}/limits`, key),
            fetchJSON(`${API_BASE}/key`, key).catch(() => ({ ok: false, status: 0, data: null })),
          ])

          if (!limits.ok) {
            if (limits.status === 401) {
              return { plan: "CCode", error: "CCode 密钥无效，请重新登录", windows: [] }
            }
            return {
              plan: "CCode",
              error:
                limits.status === 0
                  ? `CCode 不可达：${limits.error}`
                  : `CCode 额度查询失败（HTTP ${limits.status}）`,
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
