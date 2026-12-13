# 测试与调试指南（dev 分支）

> 本文件只存在于 `dev` 分支，`main` 分支不包含它。
> 分支定位：**个人测试与实验**，不对外宣传、不合并回 main，除非验证稳定。

---

## 分支说明

| 分支 | 用途 | 状态 |
|---|---|---|
| `main` | 稳定发布版，对应 GitHub Releases | 对外 |
| `dev` | 测试与实验，可能有未验证的改动 | 自用 |

`dev` 分支上的改动**不要直接合并到 main**，验证通过后单独 cherry-pick 或重做提交。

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
- [ ] 加载视频
- [ ] 加载标签
- [ ] 标签筛选（OR/AND）
- [ ] 批量移动/复制/删除
- [ ] 稍后再看

### UP/合集追更
- [ ] 添加分组
- [ ] 立即检查
- [ ] 模拟运行
- [ ] 定时追更

---

## 分支操作备忘

```bash
# 切到 dev 开发
git checkout dev

# 验证通过后，把改动带到 main
git checkout main
git cherry-pick <commit>

# 或整体合并（谨慎，dev 可能有未完成改动）
git merge dev

# 推送 dev
git push -u origin dev
```

---

## 打包发布

```bash
# 在 main 分支上打包（排除 docs/ 和开发文件）
node tools/pack.mjs   # 需要把该脚本放到仓库里，或手动 zip

# 手动打包（Windows PowerShell）
Compress-Archive -Path manifest.json,background,content,popup,shared,icons `
                 -DestinationPath bilibili-suite-extension-v1.0.0.zip
```

Release 由 GitHub 网页或 API 上传，见仓库 Releases 页面。
