# 示例覆盖清单

由 `node scripts/reference-examples.mjs` 生成，不手改。示例全部来自后端测试（模拟环境）的实际运行。

## 数字

| 项目 | 数量 |
| --- | --- |
| 接口定义里的接口 | 124 |
| 有成功示例 | 123 |
| 没有成功示例（没有测试跑到成功的情况） | 1 |
| 成功示例是跳转（没有 2xx，用 3xx） | 3 |
| 成功示例的回答是空的（空列表等） | 5 |
| 有示例的错误码（种） | 66 |
| 采集到的记录 | 17538 |
| 采集出错 | 0 |
| 搜索秘密原值命中（搜了 11488 个） | 0 |

## 没有成功示例的接口

- `POST /api/v1/jobs/{job_id}/audio-chunks`

## 成功示例是跳转的接口

- `GET /api/v1/auth/google/callback`
- `GET /api/v1/auth/google/start`
- `GET /api/v1/extension/download`

## 成功示例的回答是空的接口

- `DELETE /api/v1/model-profiles/{profile_id}`
- `GET /api/v1/auth/google/callback`
- `GET /api/v1/auth/google/start`
- `GET /api/v1/extension/download`
- `POST /api/v1/watch-progress`

## 实际路由和接口定义对照

代码里登记了、接口定义里没有：

（无）

接口定义里有、代码里没登记：

（无）

代码里登记了、但设置为不写进接口定义：

- `GET /api/v1/openapi.json`

## 对不上任何接口的请求

共 15 种（多数是测试故意访问不存在的地址或不支持的方法）：

- `DELETE /api/v1/admin/audit（状态码 405） × 1`
- `DELETE /api/v1/health（状态码 405） × 1`
- `GET /api/v1/extension/files/../x.zip（状态码 404） × 1`
- `GET /api/v1/extension/files/pending/rel_示例1.zip（状态码 404） × 1`
- `GET /api/v1/no-such-path-1（状态码 404） × 1`
- `GET /api/v1/no-such-path-2（状态码 404） × 1`
- `OPTIONS /api/v1/me（状态码 200） × 1`
- `OPTIONS /api/v1/me（状态码 400） × 1`
- `POST /api/v1/__test/write-then-fail（状态码 422） × 1`
- `POST /api/v1/auth/email/code（状态码 404） × 1`
- `POST /api/v1/auth/email/verify（状态码 404） × 1`
- `PUT /api/v1/admin/audit（状态码 405） × 1`
- `QQ0 /api/v1/health（状态码 405） × 1`
- `ZZ0 /api/v1/health（状态码 405） × 1`
- `ZZ1 /api/v1/health（状态码 405） × 1`
