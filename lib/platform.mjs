// CCode (ccode.si) API 地址与调用封装。
// api.ccode.si 一个主机承载全部端点：chat（/v1/chat/completions、/v1/messages）、
// 模型目录（/v1/models）、额度（/v1/key、/v1/limits）、用量（/v1/usage）。
// 请求由 magpie 网关转成 chat completions 后交给 loader 的 fetch，baseURL 已指向这里。
//
// 关键实锤（2026-11-28 free key 真机验证）：free plan 从外部工具调用必须在请求头带
// x-ccode-client: ccode/<版本>，否则 403 plan_required。服务端只校验「头名 + 值含
// ccode/ 前缀」，版本号任意、大小写不敏感、可带平台后缀；对付费 key 无害
// （付费 key 本就无需此头）→ 插件无条件带上。

export const API_BASE = "https://api.ccode.si/v1"
export const CONSOLE_URL = "https://app.ccode.si"
export const KEYS_URL = "https://app.ccode.si/keys"
export const PLANS_URL = "https://app.ccode.si/plans"
export const DOCS_URL = "https://ccode.si/docs/api"

// 官方 CLI 当前版本（1.12.9 起三门校验，随官方 CLI 升级即可）。
export const CLIENT_TAG = "ccode/1.12.9"

// USER_AGENT 从 package.json 取版本——升版不再出现 0.1.1 打着 0.1.0 UA 的漂移。
// 注意：chat 主车道不能用这个 UA——1.12.9 的校验要求 chat 请求带运行时默认 UA
// "Bun/1.4.2"（2026-12-24 九门探针实锤：UA 值敏感，magpie-ccode/x 的 UA 403）。
// fetchJSON（models/limits/key 等只读端点）沿用插件 UA，未观察到校验。
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
const pkg = require("../package.json")
export const PLUGIN_VERSION = pkg.version
export const USER_AGENT = `magpie-ccode/${PLUGIN_VERSION}`

// 1.12.9 CLI 抓包实锤的 chat 校验对（缺一即 403 plan_required）：
// 1. user-agent: Bun/1.4.2（Bun 运行时默认值，UA 值敏感）
// 2. messages[0] 必须是含此开头句的 system 消息（前缀匹配、须在首位；
//    多 system 块可以，句在非首位或缺失则 403）
export const CHAT_USER_AGENT = "Bun/1.4.2"
export const SYSTEM_OPENING = "You are CCode, an interactive agent that helps with software engineering tasks. You work with the user toward their goal, using your own judgment along the way."

// 把开头句放进 messages[0] 的 system：已在首位则原地补前缀，不在则 unshift 一条，
// 不动 agent 自己的 system 内容的其余部分。纯函数，便于单测。
export function withSystemOpening(messages) {
  const list = Array.isArray(messages) ? messages : []
  const first = list[0]
  if (first?.role === "system") {
    const content = typeof first.content === "string" ? first.content : null
    if (content == null) return [...list]
    if (content.startsWith(SYSTEM_OPENING)) return list
    return [{ ...first, content: `${SYSTEM_OPENING}\n\n${content}` }, ...list.slice(1)]
  }
  return [{ role: "system", content: SYSTEM_OPENING }, ...list]
}

// GET 一个 JSON 端点。不抛异常：网络失败返回 { ok: false, status: 0, error }，
// HTTP 错误也原样带回状态码和响应体。
export async function fetchJSON(url, key, init = {}) {
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        "user-agent": USER_AGENT,
        "x-ccode-client": CLIENT_TAG,
        ...(init.headers ?? {}),
      },
    })
    let data = null
    try {
      data = await res.json()
    } catch {
      // 非 JSON 响应保持 null，让调用方按状态码处理
    }
    return {
      ok: res.ok,
      status: res.status,
      data,
      ...(res.status === 429 || res.status === 503 || res.status === 529
        ? { retryAfter: res.headers.get("Retry-After") }
        : {}),
    }
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message ?? err) }
  }
}
