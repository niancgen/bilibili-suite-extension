# 测试与调试指南

> 本文件随仓库一起维护，`main` / `dev` 同一份。
> 最新稳定版 **v1.4.0** 已发布到 `main`（GitHub Release v1.4.0，含 zip 安装包）。`dev` 是日常开发 / 尝鲜分支：改动先推 `dev`，验证通过、攒够一批后再合并到 `main` 发版（当前 `dev` 为 v1.4.4：收藏夹后台自动更新、已订阅合集改版、更新视频自适应跳页、定量获取、清理并行 + 数量同步）。

---

## 分支说明

| 分支 | 用途 | 状态 |
|---|---|---|
| `main` | 稳定发布版，对应 GitHub Release v1.4.0 | 对外 |
| `dev` | 日常更新 / 尝鲜，可能有未验证的改动（当前 v1.4.1；main 仍为 v1.4.0） | 自用 |

新功能先提交到 `dev` 并推 `origin/dev`；一批改动验证稳定后，合并到 `main`、升版本号、打 tag `v<版本>` 并发布对应 GitHub Release（附 `dist/bilibili-suite-extension-v<版本>.zip`）。

---

## 快速测试流程

### 1. 加载扩展

```
chrome://extensions/  →  开发者模式  →  加载已解压的扩展程序  →  选择仓库目录
```

修改代码后：
1. 回扩展管理页点扩展卡片上的 **刷新（↻）**
2. 刷新 B 站页面（**必须**，content script 不会热更新）

### 2. 验证原地换片

打开任意 B 站视频页，右侧面板选一个收藏夹，点任意一项：

**看这些是否同步切换**
- [ ] 地址栏 bvid
- [ ] 页面标题（`h1.video-title`）
- [ ] UP 名（`a.up-name`）与头像
- [ ] 播放量 / 弹幕数 / 发布时间
- [ ] 右侧推荐列表
- [ ] 评论区
- [ ] 弹幕（B 站原生，不是自建层）
- [ ] 进度条时长

**确认无整页刷新**
```js
// 控制台执行，换片前后应保持不变
performance.getEntriesByType('navigation').length   // 恒为 1
```

**确认耗时**
面板状态栏会显示 `已原地换片 · 123ms`。

### 3. 验证连播边界

| 场景 | 期望 |
|---|---|
| 队列内视频播完 | 自动切到下一个（idx + 1） |
| 队列外视频播完 | **不切**，停在原视频 |
| 播到最后一个 | 显示「视频列表已播放完毕」或循环到第一个 |
| 快速连点多个 | 只生效第一次，不跳格 |

---

## 调试方法

### 日志前缀

| 前缀 | 所在上下文 | 内容 |
|---|---|---|
| `[BFP-inplace]` | 主世界 | 组件定位、switchVideo 调用、成功判定、接管 B 站连播 |
| `[BFP-bridge]` | 隔离世界 | 主世界脚本注入、postMessage 桥接 |
| `[BFP-jump]` | 隔离世界 | 队列切换、索引解析、换片结果 |

`[BFP-jump]` 会输出 JSON，含 `want / resolvedIdx / resolvedBvid / playing / stateIndex`，
排查「点 A 播 B」时靠它还原现场。

### 关键事实：两个执行上下文

```
主世界（MAIN）        document.querySelector('#app').__vue__  →  Vue 根实例 ✅
隔离世界（ISOLATED）  document.querySelector('#app').__vue__  →  undefined ❌
```

**任何需要 `__vue__` 的逻辑必须放 `content/inplace-main.js`**，
放 `content.js`（隔离世界）里会静默失败、不报错。

### CDP 远程调试

```bash
msedge --user-data-dir=<临时目录> --remote-debugging-port=9222 \
       --load-extension=<扩展目录> --disable-extensions-except=<扩展目录> \
       --autoplay-policy=no-user-gesture-required
```

列出目标：
```
http://127.0.0.1:9222/json/list
```

分别求值：
```js
// 主世界
Runtime.evaluate({ expression: '...', contextId: <mainId> })
// 隔离世界
Runtime.evaluate({ expression: '...', contextId: <isolatedId> })
```

`Runtime.executionContextCreated` 事件里，`auxData.type === 'isolated'` 的就是扩展隔离世界。

---

## 已知坑（改代码前必读）

| # | 坑 | 现象 | 正确做法 |
|---|---|---|---|
| 1 | `switchVideo(aid, cid)` 双位置参数 | 静默返回，什么都不发生 | 必须传单个对象 `{p, aid, bvid, cid, ...}` |
| 2 | `handleVideoRoute(route对象)` | 只 push 路由，不换稿 | 传换稿意图 `{bvid, aid, cid, p, spmIdFrom, trackid}` |
| 3 | 在隔离世界访问 `__vue__` | 永远 undefined，不报错 | 放主世界脚本 |
| 4 | 用 `player.reload(当前稿)` 预热 | MSE 管线被打断，换片从 185ms 退化到 1647ms | 不要这么做 |
| 5 | 持续轮询纠正播放进度 | 正常播放几秒就被拉回开头，表现为「播放一秒后重播」 | 只在换片后判断一次 |
| 6 | 不接管 B 站自动连播 | 两套连播抢播放器，表现为「点 A 播 B」 | 主世界关掉 `continuousPlay` |
| 7 | `readyState>=2` 当就绪门槛 | B 站换稿后 `autoplay:false`，永远不满足，等到 8s 超时 | 用 `duration>0 \|\| readyState>=1` |
| 8 | 每轮 poll 都调 `handleVideoRoute` | router.push 异步堆积，地址栏从 150ms 退化到 1.4s | 加标志只补一次 |

---

## 测试检查清单

发布前逐项确认：

### 基础
- [ ] 扩展能正常加载，无报错
- [ ] 面板正常显示，队列能加载
- [ ] 收藏夹切换正常
- [ ] 主题切换正常（自动/夜间/白天）

### 播放队列
- [ ] 点击队列项能切换
- [ ] 连播开关生效
- [ ] 循环开关生效
- [ ] 看完删生效（谨慎测试，会真删收藏）
- [ ] 队列外视频播完不被接管
- [ ] 快速连点不跳格

### 原地换片
- [ ] 无整页刷新（navigation 计数不变）
- [ ] 地址栏更新
- [ ] 标题/UP/统计/推荐/评论全部切换
- [ ] 弹幕是 B 站原生（不是自建层）
- [ ] 耗时 < 1s
- [ ] 长→短视频切换不误判播完
- [ ] 失败时能降级，不白屏

### 收藏夹管理
- [ ] 加载视频 / 完全更新
- [ ] 更新视频（增量）：第一页全已知且总数==缓存 → 只取第 1 页；顶部新增少量视频时按跳页采样只请求部分页，跳过的页用缓存补齐且顺序正确；对不上时补取跳过的页并减小 skip
- [ ] 加载标签
- [ ] 标签筛选（OR/AND）
- [ ] 批量移动/复制/删除（操作后左右两栏数量立即变化；旧的列表响应不会把数量打回旧值）
- [ ] 稍后再看
- [ ] 定量获取：设置页→收藏夹把数量设为 N，点「定量获取」只拉最新 N 个（与旧缓存合并）
- [ ] 清理失效视频：并行请求；完成后数量同步一次（左右两栏数量更新）+ 旧视频缓存清掉
- [ ] 后台自动更新：后台每 10 分钟查一次所有收藏夹视频数量；数量与缓存不相等才按「更新视频」自适应跳页逻辑更新（每 10 秒最多一页，跨收藏夹也等 10 秒）；没缓存的收藏夹不自动拉取；进度/结果可看 `fav:auto:status`

### UP/合集追更
- [ ] 添加分组
- [ ] 立即检查
- [ ] 模拟运行
- [ ] 定时追更
- [ ] 已订阅合集卡片：UP 主名在合集名后面、没有 UID 输入栏、拖动手柄在左上角
- [ ] 顶部「统一管理 · 添加到」：改一次套用到全部合集；合集卡片选择器里「不添加」与其它选项互斥（勾了等同黑名单 → 底部「不添加合集（N）」区）

---

## 分支操作备忘

```bash
# 日常开发：都在 dev 上提交 / 推送
git checkout dev
git add -A && git commit -m "说明"
git push origin dev

# 发版：把验证过的 dev 合并到 main（保持线性历史，快进），打 tag 再推 main / tag
git checkout main
git merge --ff-only dev
git tag v1.4.0
git push origin main v1.4.0
```

---

## 打包发布

- 发版前确认：`manifest.json` / `popup/popup.html` 的版本号一致（当前 **1.4.0**）、`node --check` 全过、README 的版本徽标同步、测试与检查清单通过。
- 打包：`node tools/pack.mjs` → 生成 `dist/bilibili-suite-extension-v<版本>.zip`（`dist/` 不进仓库）；zip 内不含 docs / tools / README / LICENSE / TESTING / .gitignore。
- 发布：在 GitHub 对应 tag（`v1.4.0`）下创建 Release，说明面向用户（功能亮点 / 体验优化 / 问题修复），并上传该 zip 作为资产；下载后解压即可在扩展管理页「加载已解压的扩展程序」。
- 历史 Release：v1.4.0 为当前最新；v1.3.0 及以前的历史 Release 保留。
- 本地试装：直接扩展管理页加载仓库目录，或用打包出的 zip 解压加载。
