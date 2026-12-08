# Changelog

## 0.1.1 — 2026-12-09

- 图标换成 CCode 官方 favicon（紫色像素爱心眼睛，来自 ccode.si/favicon.svg），内联为 data URI——市场爬虫只读 package.json，相对路径会显示灰块。

## 0.1.0 — 2026-11-28

首次发布。

- 供应商 `ccode`：API key 登录（app.ccode.si/keys），free / Starter / Pro 全 plan 通用。
- 每只请求补 `x-ccode-client: ccode/1.12.2` 客户端标识头（free plan 外部调用的服务端门槛，付费 key 带上无害）。
- 模型目录运行时拉取（60s 缓存 + Retry-After 退避），过滤 `-free` 孪生条目；失败回落静态表（6 个免费 plan 模型）。
- 用量窗口：`GET /v1/limits` 的 5 小时/周/月三档美元池 + `GET /v1/key` 的付费 credits 余额；`403 plan_required` 翻译成友好提示。
- 22 个单测全绿（fixture 为 2026-11-28 free key 真机实录）。
