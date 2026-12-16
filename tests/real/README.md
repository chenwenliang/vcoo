# 真实网站测试脚本

- 现在使用的脚本都经共用的 `helpers.mjs` 登录（如 `m4_3_preflight.mjs`、`m3_9_smoke.mjs`、`dryrun_setup.mjs` 与 M4.3 各格子）。
- **登录方式（2026-10-19 F04.9 起）**：邮箱 + 密码 + 校验码。测试账户密码只从环境变量 `VCO_REAL_TEST_PASSWORD` 读，不写进仓库（f07-real@example.com 的密码在本机 `~/.config/vco-m0/test-account.env`，只有本人可读；运行前 `set -a; . ~/.config/vco-m0/test-account.env; set +a`）；校验码答案从开发环境的 `/dev/captcha-answer` 读（正式环境没有）。账户不存在时 `helpers.mjs` 会先注册。
- 开发库里早期用验证码注册的账户没有密码，用开发命令设置（只在开发 / 测试环境可用）：
  `cd services/backend && .venv/bin/python -m vco.devtools.set_password 邮箱`（不给密码时随机生成并只打印一次）。
- **已不能直接运行的早期脚本**（PLAN-009-v1-F04.9 Q3，各自写了已去掉的验证码登录，没有改）：`f07_1.mjs`、`f10_7_smoke.mjs`、`f11_2_smoke.mjs`、`f11_2_x_fresh.mjs`、`f11_3_smoke.mjs`、`iss053_x_prefetch.mjs`、`iss082_verify.mjs`、`s2c_settings.mjs`。需要时把其中的登录改为 `helpers.mjs` 的 `loginAs`。
- 访问上限、平台限制等规则见 `docs/standards/engineering.md` 第 5 节与 `guard.mjs`。
