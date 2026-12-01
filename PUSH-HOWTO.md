# v3.5.2 推送操作说明

本分支 `feat/v3.5.2-full` 已包含 #846（招标线索区并入 + 待办并入跟踪页）与 #847（渠道网点五项改版）的全部改动。**代码改动为 23 文件 +1509/−135**（相对 `main` 实测；含本说明文件后总计 24 文件 +1560/−135），版本号三处均为 3.5.2。

基线：`main` @ `1b80eb55446c0495f6923041706b8b5d70d329eb`。本分支的父提交就是它，因此推送是快进，不会改动 `main`。

## 如果你手里是 bundle 文件

```bash
git clone --branch feat/v3.5.2-full v352-full-branch-826dffe.bundle repo
cd repo
git remote set-url origin https://github.com/qianminxiang/workbench-v2.git
git push origin feat/v3.5.2-full:refs/heads/feat/v3.5.2-full
```

## 如果你手里是这个仓库内的分支

```bash
git push origin feat/v3.5.2-full:refs/heads/feat/v3.5.2-full
```

## 网络问题

`git push` 若遇 502 / 超时，先加：

```bash
git config http.version HTTP/1.1
git config http.postBuffer 524288000
```

再重试。502 是间歇故障，重试通常能过。

## 凭据

需要 GitHub 写权限的 token（`repo` scope）。用法：

```bash
git remote set-url origin https://<token>@github.com/qianminxiang/workbench-v2.git
```

## 推完之后

1. 打 tag `v3.5.2`（`windows-release.yml` 只对 `v*` 且非 `v*-rc*` 的 tag 触发构建）
2. 等 CI 出包
3. 把包切到 `https://ahxbd.work/updates/latest.json`
4. 当前线上仍为 v3.5.1（`etag` `6b0d5a2a-11fc`，`Last-Modified` 2026-11-30 11:12:42 GMT）

## 合入前请先确认这两点

- `node --test apps/desktop/*.test.cjs` → **125 例 / 124 过 / 1 红**；唯一红项 `W9 · 活站实测 luan` 是外部站点响应缺 `totalcount`，在未改动的干净 `main` 上单跑同样红，属既有项非本版回归。
- `cargo test -p wb-core` → **330 项全绿**。
