/* background/service-worker.js —— MV3 后台：定时追更轮询、收藏夹长任务、消息中枢 */
'use strict';

/* MV3 service_worker 只允许单文件入口，在此按顺序引入共享脚本（路径相对本文件所在 background/ 目录） */
importScripts('../shared/wbi.js', '../shared/storage.js', '../shared/bili-api.js', '../shared/collect-core.js');

const ALARM_NAME = 'bs_collect_poll';

/* ---------- 运行时状态 ---------- */
const state = {
  collectRunning: false,
  currentTarget: '',
  lastResult: null,
  lastRunAt: null,
  blockedReason: '',
  pollingOn: false,
  tasks: {},
};

const sleep = globalThis.BiliWbi.sleep;

/* 从 UP 名称缓存里取名字（兼容旧版字符串 / 新版 {name, face} 对象），
   都没有就回退到 uid，避免日志里出现 undefined 或 [object Object] */
function upNameOf(cache, uid) {
  const v = cache && cache[String(uid)];
  if (!v) return String(uid);
  if (typeof v === 'object') return v.name || String(uid);
  return String(v) || String(uid);
}

/* ==================== 采集一轮 ==================== */

async function runCollectRound({ dryRun = false } = {}) {
  if (state.collectRunning) {
    return { success: false, error: '采集任务正在运行中，请稍候' };
  }
  state.collectRunning = true;
  state.blockedReason = '';
  const startedAt = Date.now();
  const stats = { newVideos: 0, filtered: 0, skipped: 0, failed: 0 };
  /* 因风控（412 / -412 / -509 / -352 / 403）导致添加失败的视频，本轮末尾统一重试 */
  const riskFailed = [];
  const isRiskError = (msg) => {
    const s = String(msg || '');
    return /风控|412|403|过于频繁|-509|-352/.test(s);
  };
  const addVideoToTargets = async ({ aid, watchLater, favs }) => {
    if (watchLater) await Bili.addToWatchLater(aid);
    for (const fid of favs) await Bili.addToFavorite(aid, fid);
  };
  /* 判断是否是充电专属视频：B 站字段随接口不同，多种可能都认 */
  const isChargeVideo = (v) => {
    if (!v) return false;
    return !!(v.is_upower_exclusive || v.is_upowerExclusive || v.upower_exclusive
      || v.is_charge || v.charge || v.charge_only || v.isChargeVideo);
  };

  try {
    await Bili.restoreSession();
    await Bili.getNav();
    if (!Bili.isLoggedIn()) throw new Error('未登录，无法执行采集');

    const cfg = CollectCore.normalizeConfig(await Store.getCollectConfig());
    const processed = await Store.getProcessed();
    const upNames = await Store.getUpNames();
    const schedule = await Store.getSchedule();
    const nowDate = new Date().toISOString().slice(0, 10);

    const mark = async (aid, bvid, title, uid, added = false) => {
      processed[String(aid)] = { bvid, title, uid, addedAt: Date.now(), added: !!added };
    };

    /* ---- 合集 ---- */
    for (const coll of cfg.collections) {
      /* favoriteFolder 可能是数组（多选）或空数组，空数组也是 truthy，必须看长度 */
      const collFavs = Array.isArray(coll.favoriteFolder) ? coll.favoriteFolder : (coll.favoriteFolder ? [coll.favoriteFolder] : []);
      if (!coll.watchLater && !collFavs.length) continue;
      const collLabel = coll.seasonName || coll.name || coll.seasonId;      state.currentTarget = `合集「${collLabel}」`;
      let videos;
      try {
        /* mid 可选：只填 season_id 也能取（接口本身不需要 mid） */
        videos = await Bili.getCollectionVideos(coll.mid || null, coll.seasonId, true, cfg.pageSize);
      } catch (e) {
        state.blockedReason = e.message;
        await Store.pushLog('warn', `合集「${collLabel}」获取失败：${e.message}`);
        stats.failed += 1;
        await sleep(2000);
        continue;
      }
      await sleep(300);

      let newCount = 0;
      for (const v of videos) {
        if (!v.aid || processed[String(v.aid)]) continue;
        if (cfg.sinceTs && v.created < cfg.sinceTs) {
          await mark(v.aid, v.bvid, v.title, coll.mid);
          continue;
        }
        /* uid 兜底：合集配置没填 mid 时，用视频自身携带的 UP 主 mid */
        v.uid = coll.mid || v.upperMid || null;
        v.seasonId = coll.seasonId;
        v.meta = { name: collLabel, season_id: coll.seasonId };
        /* 充电专属视频：未开启「添加充电视频」时跳过 */
        if (!cfg.includeCharge && isChargeVideo(v)) {
          await mark(v.aid, v.bvid, v.title, coll.mid);
          stats.filtered += 1;
          await Store.pushLog('info', `合集「${collLabel}」充电视频跳过：[${v.bvid}] ${v.title}`,
            { uid: coll.mid, bvid: v.bvid });
          continue;
        }
        const f = CollectCore.videoPassesFilter(v, cfg.videoFilters);
        if (!f.pass) {
          await mark(v.aid, v.bvid, v.title, coll.mid);
          stats.filtered += 1;
          await Store.pushLog('info', `合集「${collLabel}」过滤跳过：[${v.bvid}] ${v.title} — ${f.reason}`,
            { uid: coll.mid, bvid: v.bvid });
          continue;
        }
        newCount += 1;
        const blacklist = cfg.collectionBlacklist || [];
        if (blacklist.includes(Number(coll.seasonId))) {
          await mark(v.aid, v.bvid, v.title, coll.mid);
          await Store.pushLog('info', `合集「${collLabel}」在黑名单，仅标记：[${v.bvid}] ${v.title}`,
            { uid: coll.mid, bvid: v.bvid });
          continue;
        }
        await Store.pushLog('info', `合集「${collLabel}」发现新视频：[${v.bvid}] ${v.title} (aid=${v.aid})`,
          { uid: coll.mid, bvid: v.bvid, aid: v.aid });
        if (!dryRun) {
          let ok = true;
          try {
            const favs = Array.isArray(coll.favoriteFolder) ? coll.favoriteFolder : (coll.favoriteFolder ? [coll.favoriteFolder] : []);
            await addVideoToTargets({ aid: v.aid, watchLater: coll.watchLater, favs });
          } catch (e) {
            ok = false; stats.failed += 1;
            await Store.pushLog('warn', `  -> 操作失败：${e.message}`, { uid: coll.mid, bvid: v.bvid });
            /* 风控类失败：记下来，本轮末尾统一重试 */
            if (isRiskError(e.message)) {
              const favs = Array.isArray(coll.favoriteFolder) ? coll.favoriteFolder : (coll.favoriteFolder ? [coll.favoriteFolder] : []);
              riskFailed.push({ aid: v.aid, bvid: v.bvid, title: v.title, uid: coll.mid,
                watchLater: coll.watchLater, favs, label: `合集「${collLabel}」` });
            }
          }
          if (ok) { await mark(v.aid, v.bvid, v.title, coll.mid, true); stats.newVideos += 1; }
        } else {
          /* dryRun：模拟运行，不真正添加，不算已添加 */
          await mark(v.aid, v.bvid, v.title, coll.mid, false); stats.newVideos += 1;
        }
        await sleep(100);
      }
      if (newCount === 0) {
        await Store.pushLog('info', `合集「${collLabel}」无新视频`, { uid: coll.mid });
      }
    }

    /* ---- UP 主分组 ---- */
    for (const group of cfg.targets) {
      /* 默认组：每个 UP 单独配置收藏夹（uidFavMap）；普通组：用组级配置 */
      const isDefault = !!group.default;
      const uidFavMap = isDefault ? (group.uidFavMap || {}) : {};
      const hasUidFav = Object.values(uidFavMap).some((v) => Array.isArray(v) && v.length);
      /* favoriteFolder 可能是数组，空数组也是 truthy，必须看长度 */
      const groupFavs = Array.isArray(group.favoriteFolder) ? group.favoriteFolder : (group.favoriteFolder ? [group.favoriteFolder] : []);
      if (!isDefault && !group.watchLater && !groupFavs.length) continue;
      if (isDefault && !hasUidFav) continue;
      for (const uid of group.uids) {
        const uname = upNameOf(upNames, uid);
        state.currentTarget = `UP主「${uname}」`;
        const sk = schedule[String(uid)];
        if (sk && sk.skipUntil && sk.skipUntil > nowDate) {
          await Store.pushLog('info', `UP主「${uname}」长期未更新，跳过追更（下次 ${sk.skipUntil}）`, { uid });
          continue;
        }
        let videos;
        try {
          videos = await Bili.getUpVideos(uid, 1, cfg.pageSize);
        } catch (e) {
          state.blockedReason = e.message;
          await Store.pushLog('warn', `UP主 ${uid} 视频获取失败：${e.message}`);
          stats.failed += 1;
          await sleep(2000);
          continue;
        }
        await sleep(300);

        let newCount = 0;
        for (const v of videos) {
          if (!v.aid || processed[String(v.aid)]) continue;
          if (cfg.sinceTs && v.created < cfg.sinceTs) {
            await mark(v.aid, v.bvid, v.title, uid); stats.skipped += 1;
            continue;
          }
          v.uid = uid;
          /* 充电专属视频：未开启「添加充电视频」时跳过 */
          if (!cfg.includeCharge && isChargeVideo(v)) {
            await mark(v.aid, v.bvid, v.title, uid); stats.filtered += 1;
            await Store.pushLog('info', `充电视频跳过：[${v.bvid}] ${v.title}`,
              { uid, bvid: v.bvid });
            continue;
          }
          const f = CollectCore.videoPassesFilter(v, cfg.videoFilters);
          if (!f.pass) {
            await mark(v.aid, v.bvid, v.title, uid); stats.filtered += 1;
            await Store.pushLog('info', `过滤跳过：[${v.bvid}] ${v.title} — ${f.reason}`,
              { uid, bvid: v.bvid });
            continue;
          }
          newCount += 1;
          await Store.pushLog('info', `发现新视频：[${v.bvid}] ${v.title} (aid=${v.aid})`,
            { uid, bvid: v.bvid, aid: v.aid });
          if (!dryRun) {
            let ok = true;
            /* 目标收藏夹：优先用该 UP 单独的配置，没有则回退到组级配置 */
            const perUp = uidFavMap[String(uid)];
            const favSrc = (Array.isArray(perUp) && perUp.length) ? perUp : group.favoriteFolder;
            const favs = Array.isArray(favSrc) ? favSrc : (favSrc ? [favSrc] : []);
            try {
              await addVideoToTargets({ aid: v.aid, watchLater: group.watchLater, favs });
            } catch (e) {
              ok = false; stats.failed += 1;
              await Store.pushLog('warn', `  -> 操作失败：${e.message}`, { uid, bvid: v.bvid });
              /* 风控类失败：记下来，本轮末尾统一重试 */
              if (isRiskError(e.message)) {
                riskFailed.push({ aid: v.aid, bvid: v.bvid, title: v.title, uid,
                  watchLater: group.watchLater, favs, label: `UP主「${uname}」` });
              }
            }
            if (ok) { await mark(v.aid, v.bvid, v.title, uid, true); stats.newVideos += 1; }
          } else {
            /* dryRun：模拟运行，不算已添加 */
            await mark(v.aid, v.bvid, v.title, uid, false); stats.newVideos += 1;
          }
          await sleep(100);
        }
        if (newCount === 0) {
          await Store.pushLog('info', `UP主「${uname}」无新视频`, { uid });
        }

        const last = processed[String(videos[0] && videos[0].aid)];
        if (last) {
          schedule[String(uid)] = Object.assign({}, schedule[String(uid)], {
            skipUntil: CollectCore.computeSkipUntil(new Date(last.addedAt).toISOString()),
            lastVideoAt: last.addedAt,
          });
        }
      }
    }

    /* ---- 风控失败统一重试：本轮末尾把因风控没加上的视频再试一遍 ---- */
    if (riskFailed.length) {
      await Store.pushLog('info', `本轮有 ${riskFailed.length} 个视频因风控未能添加，开始统一重试…`);
      let retryOk = 0;
      for (const item of riskFailed) {
        try {
          await sleep(1500);
          await addVideoToTargets({ aid: item.aid, watchLater: item.watchLater, favs: item.favs });
          await mark(item.aid, item.bvid, item.title, item.uid, true);
          stats.newVideos += 1;
          retryOk += 1;
          await Store.pushLog('info', `  重试成功：${item.label}[${item.bvid}] ${item.title}`,
            { uid: item.uid, bvid: item.bvid, aid: item.aid });
        } catch (e) {
          await Store.pushLog('warn', `  重试仍失败：${item.label}[${item.bvid}] ${item.title} — ${e.message}`,
            { uid: item.uid, bvid: item.bvid, aid: item.aid });
        }
      }
      await Store.pushLog('info', `风控重试完成：成功 ${retryOk}/${riskFailed.length}`);
    }

    await Store.setProcessed(processed);
    await Store.setUpNames(upNames);
    await Store.setSchedule(schedule);

    const elapsed = Math.round((Date.now() - startedAt) / 100) / 10;
    state.lastResult = Object.assign({ success: true, dryRun, elapsed, totalProcessed: Object.keys(processed).length }, stats);
    state.lastRunAt = new Date().toISOString();
    await Store.pushLog('info', `本轮完成，共追踪 ${Object.keys(processed).length} 条记录`);
    return state.lastResult;
  } catch (e) {
    state.blockedReason = e.message;
    const result = { success: false, error: e.message, dryRun, elapsed: Math.round((Date.now() - startedAt) / 100) / 10 };
    state.lastResult = result;
    state.lastRunAt = new Date().toISOString();
    await Store.pushLog('error', `本轮采集异常：${e.message}`);
    return result;
  } finally {
    state.collectRunning = false;
    state.currentTarget = '';
  }
}

/* ==================== 定时轮询 ==================== */

async function syncAlarm() {
  const cfg = await Store.getCollectConfig();
  if (cfg.autoPoll) {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: Math.max(1, Math.round(cfg.interval / 60)) });
    state.pollingOn = true;
  } else {
    await chrome.alarms.clear(ALARM_NAME);
    state.pollingOn = false;
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await runCollectRound({ dryRun: false });
  }
});

/* ==================== 收藏夹后台长任务 ==================== */

function makeTask(mediaId, kind) {
  state.tasks[`${kind}:${mediaId}`] = {
    kind, mediaId, status: 'running', done: 0, total: 0,
    videos: null, tags: null, early: false, interrupted: false, error: null, stop: false,
    updatedAt: Date.now(),
  };
  return state.tasks[`${kind}:${mediaId}`];
}

async function startVideosTask(mediaId, opts = {}) {
  const full = !!opts.full;
  const key = `videos:${mediaId}`;
  if (state.tasks[key] && state.tasks[key].status === 'running') return state.tasks[key];
  const task = makeTask(mediaId, 'videos');
  (async () => {
    try {
      await Bili.restoreSession(); await Bili.getNav();
      const cached = await Store.getFavCache(mediaId, 'videos');
      const known = cached ? cached.map((v) => v.bvid) : null;
      const knownCount = cached ? cached.length : null;
      const r = await Bili.getAllFavVideos(mediaId, (done, total) => {
        task.done = done; task.total = total; task.updatedAt = Date.now();
      }, task, known, { skipEarly: full });
      task.videos = r.videos; task.early = r.early; task.interrupted = r.interrupted;
      task.total = r.total || r.videos.length; task.done = r.videos.length;
      if (full) {
        // 完全更新：翻完整份收藏夹，结果整体覆盖缓存
        await Store.setFavCache(mediaId, 'videos', r.videos);
      } else {
        // 增量更新：提前停止时只拉到前段，按 bvid 与旧缓存合并，保留未翻到的历史视频
        const freshBvids = new Set(r.videos.map((v) => v.bvid));
        const merged = [...r.videos, ...(cached || []).filter((v) => !freshBvids.has(v.bvid))];
        await Store.setFavCache(mediaId, 'videos', merged);
      }
      task.status = task.interrupted ? 'interrupted' : 'done';
    } catch (e) {
      task.error = e.message; task.status = 'error';
    } finally { task.updatedAt = Date.now(); }
  })();
  return task;
}

async function startTagsTask(mediaId) {
  const key = `tags:${mediaId}`;
  if (state.tasks[key] && state.tasks[key].status === 'running') return state.tasks[key];
  const task = makeTask(mediaId, 'tags');
  (async () => {
    try {
      await Bili.restoreSession(); await Bili.getNav();
      const videos = (await Store.getFavCache(mediaId, 'videos')) || [];
      const existing = (await Store.getFavCache(mediaId, 'tags')) || {};
      const r = await Bili.getVideosTagsBatch(videos, existing, (done, total) => {
        task.done = done; task.total = total; task.updatedAt = Date.now();
      }, task);
      task.tags = r.tags; task.interrupted = r.interrupted; task.error = r.errorMsg;
      await Store.setFavCache(mediaId, 'tags', r.tags);
      task.status = r.interrupted ? 'interrupted' : 'done';
    } catch (e) {
      task.error = e.message; task.status = 'error';
    } finally { task.updatedAt = Date.now(); }
  })();
  return task;
}

/* ==================== 消息路由 ==================== */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        /* ---- 登录态 ---- */
        case 'session:refresh': {
          const s = await Bili.getNav(true);
          sendResponse({ success: true, session: s });
          break;
        }
        case 'session:info': {
          /* 不能只读缓存：service worker 每次重启后内存 session 是空的，
             只 restoreSession() 会拿到 isLogin=false，表现为「刷新就未登录」。
             这里强制做一次真实校验（getNav(true)），失败才退回缓存。 */
          let session = null;
          let loggedIn = false;
          try {
            session = await Bili.getNav(true);
            loggedIn = Bili.isLoggedIn();
          } catch (e) {
            await Bili.restoreSession();
            session = Bili.session;
            loggedIn = Bili.isLoggedIn();
          }
          sendResponse({ success: true, session, loggedIn });
          break;
        }

        /* ---- 追更配置 ---- */
        case 'collect:config:get':
          sendResponse({ success: true, config: await Store.getCollectConfig() });
          break;
        case 'collect:config:set':
          await Store.setCollectConfig(msg.config);
          await syncAlarm();
          sendResponse({ success: true });
          break;
        case 'collect:run':
          sendResponse(await runCollectRound({ dryRun: !!msg.dryRun }));
          break;
        case 'collect:polling:start': {
          await Store.setCollectConfig(Object.assign(await Store.getCollectConfig(), { autoPoll: true, interval: msg.interval || 300 }));
          await syncAlarm();
          sendResponse({ success: true });
          break;
        }
        case 'collect:polling:stop': {
          await Store.setCollectConfig(Object.assign(await Store.getCollectConfig(), { autoPoll: false }));
          await syncAlarm();
          sendResponse({ success: true });
          break;
        }
        case 'collect:polling:status':
          sendResponse({ success: true, pollingOn: state.pollingOn, collectRunning: state.collectRunning,
            currentTarget: state.currentTarget,
            lastResult: state.lastResult, lastRunAt: state.lastRunAt, blockedReason: state.blockedReason });
          break;
        case 'collect:clearProcessed':
          await Store.clearProcessed();
          sendResponse({ success: true });
          break;
        case 'collect:clearProcessedSince': {
          /* 清除某个时间点之后的已处理标记（addedAt > sinceTs 的都删掉） */
          const sinceTs = Number(msg.sinceTs) || 0;
          const map = await Store.getProcessed();
          const before = Object.keys(map).length;
          let removed = 0;
          Object.keys(map).forEach((k) => {
            const r = map[k];
            if (!r || !r.addedAt) { removed += 1; delete map[k]; return; }
            if (r.addedAt > sinceTs) { removed += 1; delete map[k]; }
          });
          await Store.setProcessed(map);
          sendResponse({ success: true, removed, before, after: Object.keys(map).length });
          break;
        }
        case 'collect:logs:get':
          sendResponse({ success: true, logs: await Store.getLogs() });
          break;
        case 'collect:logs:clear':
          await Store.clearLogs();
          sendResponse({ success: true });
          break;
        case 'collect:stats': {
          const processed = await Store.getProcessed();
          const upNames = await Store.getUpNames();
          const cfg = await Store.getCollectConfig();
          const perUp = {};
          Object.values(processed).forEach((r) => {
            if (!perUp[r.uid]) perUp[r.uid] = { count: 0, lastAt: 0 };
            perUp[r.uid].count += 1;
            if (r.addedAt && r.addedAt > perUp[r.uid].lastAt) perUp[r.uid].lastAt = r.addedAt;
          });
          // 纳入配置中追踪、但尚无添加记录的 UP 主与合集
          const tracked = new Set();
          (cfg.targets || []).forEach((g) => (g.uids || []).forEach((u) => tracked.add(String(u))));
          (cfg.collections || []).forEach((c) => { if (c.mid) tracked.add(String(c.mid)); });
          tracked.forEach((uid) => { if (!perUp[uid]) perUp[uid] = { count: 0, lastAt: 0 }; });
          const entries = Object.keys(perUp).map((uid) => ({
            uid: Number(uid), count: perUp[uid].count, lastAt: perUp[uid].lastAt,
            name: upNameOf(upNames, uid) || 'UID:' + uid,
          })).sort((a, b) => (b.lastAt - a.lastAt) || (b.count - a.count));
          /* 已添加总视频数：processed 里 added=true 的条数（旧记录没有 added 字段，按已处理算） */
          const addedTotal = Object.values(processed).filter((r) => r && r.added !== false).length;
          sendResponse({ success: true, total: Object.keys(processed).length, addedTotal, perUp: entries });
          break;
        }
        case 'collect:followings': {
          await Bili.restoreSession(); await Bili.getNav();
          if (!Bili.isLoggedIn()) throw new Error('未登录');
          /* B 站关注列表接口单页上限 50，pageSize 超过 50 时要分页拉取。
             「全部加载」会传 pageSize=500（或更大），这里按 50 一页循环。 */
          const want = Math.max(1, Number(msg.pageSize) || 50);
          const perPage = Math.min(50, want);
          let all = [];
          let page = msg.page || 1;
          let total = 0;
          while (all.length < want) {
            const r = await Bili.getFollowings(Bili.session.mid, page, perPage);
            total = r.total || total;
            const batch = r.list || [];
            if (!batch.length) break;
            all = all.concat(batch);
            if (all.length >= total) break;
            page += 1;
            if (page > 200) break;       // 安全上限
            await new Promise((res) => setTimeout(res, 120));
          }
          if (all.length > want) all = all.slice(0, want);
          let list = all;
          if (msg.keyword) {
            const kw = msg.keyword.toLowerCase();
            list = list.filter((f) => f.uname.toLowerCase().includes(kw) || (f.sign || '').toLowerCase().includes(kw));
          }
          sendResponse({ success: true, list, total });
          break;
        }
        case 'collect:unfollow':
          await Bili.unfollow(Number(msg.mid));
          sendResponse({ success: true });
          break;
        case 'collect:upInfoBatch': {
          const uids = msg.uids || [];
          const cache = await Store.getUpNames();
          const result = {};
          const fresh = {};
          for (const uid of uids) {
            const cached = cache[String(uid)];
            if (cached) {
              /* 缓存可能是字符串（旧格式）或 {name, face} 对象。
                 只有「对象且有 face」才算完整，否则重新请求补全。 */
              const isObj = typeof cached === 'object' && cached !== null;
              const name = isObj ? (cached.name || '') : String(cached);
              const face = isObj ? (cached.face || '') : '';
              if (name && face) {
                result[String(uid)] = { uid, name, face };
              }
            }
          }
          // 多轮重试：失败的 uid 重新加入，最多 10 轮
          let todo = uids.filter((uid) => !result[String(uid)]);
          for (let round = 0; round < 10 && todo.length; round++) {
            const nextRound = [];
            for (const uid of todo) {
              try {
                const info = await Bili.getUpInfo(uid);
                // 名称非空且不是纯数字 UID 才算成功
                if (info.name && info.name !== String(uid)) {
                  result[String(uid)] = info;
                  /* 缓存存 {name, face} 对象，供采集统计显示头像 */
                  fresh[String(uid)] = { name: info.name, face: info.face || '' };
                } else {
                  nextRound.push(uid);
                }
              } catch (e) {
                nextRound.push(uid);
              }
            }
            todo = nextRound;
            if (todo.length) await new Promise((r) => setTimeout(r, 800));
          }
          // 最终仍失败的占位为空，便于下次重试
          for (const uid of todo) {
            result[String(uid)] = { uid, name: '', face: '' };
          }
          if (Object.keys(fresh).length) {
            await Store.setUpNames(Object.assign(await Store.getUpNames(), fresh));
          }
          sendResponse({ success: true, info: result });
          break;
        }
        case 'collect:seasonInfo': {
          const { mid, seasonId } = msg;
          /* mid 可选：接口只需要 season_id */
          if (!seasonId) { sendResponse({ success: false, error: '缺少 seasonId' }); return; }
          try {
            await Bili.restoreSession();
            const name = await Bili.getSeasonMeta(mid || null, seasonId);
            sendResponse({ success: true, name });
          } catch (e) {
            sendResponse({ success: false, error: e.message });
          }
          break;
        }
        case 'collect:upSeasons': {
          /* 取某个 UP 主的合集/系列列表，供「从 UP 主选择」用。
             注意：该接口 page_size 最大 20，传 30/50/100 会返回 -400「请求错误」。 */
          const mid = Number(msg.mid);
          if (!mid) { sendResponse({ success: false, error: '缺少 UP 主 mid' }); return; }
          try {
            await Bili.restoreSession();
            await Bili.getNav();
            const seasons = await Bili.getUpSeasons(mid, 1, 20);
            sendResponse({ success: true, seasons });
          } catch (e) {
            sendResponse({ success: false, error: e.message });
          }
          break;
        }
        case 'collect:collectedSeasons': {
          /* 取当前 B 站账号「我订阅的合集」列表（从已订阅选择用） */
          try {
            await Bili.restoreSession();
            await Bili.getNav();
            const seasons = await Bili.getCollectedSeasons(msg.page || 1, msg.pageSize || 20);
            sendResponse({ success: true, seasons });
          } catch (e) {
            sendResponse({ success: false, error: e.message });
          }
          break;
        }
        case 'collect:favorites':
          await Bili.restoreSession(); await Bili.getNav();
          sendResponse({ success: true, folders: await Bili.getFavFolders() });
          break;

        /* ---- 收藏夹管理 ---- */
        case 'fav:folders':
          await Bili.restoreSession(); await Bili.getNav();
          sendResponse({ success: true, folders: await Bili.getFavFolders() });
          break;
        case 'fav:create': {
          const title = String(msg.title || '').trim();
          if (!title) { sendResponse({ success: false, error: '缺少收藏夹名称' }); return; }
          try {
            await Bili.restoreSession(); await Bili.getNav();
            const folder = await Bili.createFavFolder(title, msg.privacy);
            sendResponse({ success: true, folder });
          } catch (e) {
            sendResponse({ success: false, error: e.message });
          }
          break;
        }
        case 'fav:videos:start':
          sendResponse({ success: true, task: await startVideosTask(msg.mediaId, { full: msg.full }) });
          break;
        case 'fav:videos:status':
          sendResponse({ success: true, task: state.tasks[`videos:${msg.mediaId}`] || null });
          break;
        case 'fav:videos:stop': {
          const t = state.tasks[`videos:${msg.mediaId}`]; if (t) t.stop = true;
          sendResponse({ success: true });
          break;
        }
        case 'fav:tags:start':
          sendResponse({ success: true, task: await startTagsTask(msg.mediaId) });
          break;
        case 'fav:tags:status':
          sendResponse({ success: true, task: state.tasks[`tags:${msg.mediaId}`] || null });
          break;
        case 'fav:tags:stop': {
          const t = state.tasks[`tags:${msg.mediaId}`]; if (t) t.stop = true;
          sendResponse({ success: true });
          break;
        }
        case 'fav:cache:clear':
          await Store.clearFavCache(msg.mediaId);
          sendResponse({ success: true });
          break;
        case 'fav:cache:clearAll':
          await Store.clearAllFavCache();
          sendResponse({ success: true });
          break;
        case 'fav:move':
          await Bili.restoreSession(); await Bili.getNav();
          sendResponse({ success: true, moved: await Bili.moveVideos(msg.srcMediaId, msg.tarMediaId, msg.resources) });
          break;
        case 'fav:copy':
          await Bili.restoreSession(); await Bili.getNav();
          sendResponse({ success: true, copied: await Bili.copyVideos(msg.srcMediaId, msg.tarMediaId, msg.resources) });
          break;
        case 'fav:cancel':
          await Bili.restoreSession(); await Bili.getNav();
          sendResponse({ success: true, removed: await Bili.cancelFav(msg.mediaId, msg.resources) });
          break;
        case 'fav:tovview': {
          await Bili.restoreSession(); await Bili.getNav();
          const r = await Bili.addToToview(msg.aids || []);
          const failedSet = new Set(r.failedAids || []);
          const successAids = (msg.aids || []).filter((a) => !failedSet.has(a));
          let removedCount = 0; const removeErrors = [];
          // 移动（非复制）到稍后再看时，把成功加入的视频从原收藏夹删除
          if (msg.removeSource && msg.srcMediaId && successAids.length) {
            const okSet = new Set(successAids.map(String));
            const okRes = (msg.resources || []).filter((x) => okSet.has(String(x.id)));
            try {
              removedCount = await Bili.cancelFav(msg.srcMediaId, okRes);
            } catch (e) { removeErrors.push(e.message); }
          }
          const errMsg = r.failed.length ? r.failed.join('；') : (removeErrors.join('；') || null);
          sendResponse({ success: r.failed.length === 0, successCount: r.success, failed: r.failed,
            removedCount, removeErrors, error: errMsg });
          break;
        }

        case 'video:meta': {
          await Bili.restoreSession();
          const meta = await Bili.getVideoMeta(msg.bvid);
          sendResponse({ success: true, meta });
          break;
        }

        case 'video:pages': {
          await Bili.restoreSession();
          const pages = await Bili.getVideoPages(msg.bvid);
          sendResponse({ success: true, pages });
          break;
        }

        case 'video:direct': {
          await Bili.restoreSession();
          await Bili.getNav();
          let cid = msg.cid || null;
          let pageCount = 1;
          if (!cid) {
            const pages = await Bili.getVideoPages(msg.bvid);
            if (!pages.length) throw new Error('该稿件没有可用分P');
            pageCount = pages.length;
            cid = pages[0].cid;
          }
          const r = await Bili.getDirectPlay(msg.bvid, cid);
          sendResponse({ success: true, segments: r.segments, quality: r.quality, segCount: r.segCount,
            cid, pageCount, loggedIn: Bili.isLoggedIn() });
          break;
        }

        default:
          sendResponse({ success: false, error: '未知消息类型: ' + msg.type });
      }
    } catch (e) {
      sendResponse({ success: false, error: e.message || String(e) });
    }
  })();
  return true; // 异步响应
});

/* ---------- 初始化 ---------- */
/* MV3 后台 fetch 的 Referer/Origin 是 chrome-extension://，B 站写接口 WAF 会 412；用 DNR 把发往 bilibili.com 的请求头伪装成网页来源 */
async function installRefererRule() {
  if (!chrome.declarativeNetRequest) return;
  try {
    const old = await chrome.declarativeNetRequest.getDynamicRules();
    const removeIds = old.map((r) => r.id);
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: removeIds,
      addRules: [{
        id: 1,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'Referer', operation: 'set', value: 'https://www.bilibili.com/' },
            { header: 'Origin', operation: 'set', value: 'https://www.bilibili.com' },
          ],
        },
        condition: {
          urlFilter: '||bilibili.com',
          resourceTypes: ['xmlhttprequest'],
          // 只改写后台 service worker (tabId=-1) 发起的请求，不影响页面自己的请求
          tabIds: [-1],
        },
      }],
    });
  } catch (e) { console.warn('[B站工作台] DNR 规则注册失败：', e); }
}

/* 一次性清理：v1.2.0 之前，12-15 18:00 之后的已处理标记是误标的（那之后就没正常添加），
   升级到 1.2.0 首次启动时自动清掉，只做一次 */
const CLEAN1318_TS = new Date('2026-12-15T18:00:00+08:00').getTime();
async function cleanOnceAfterUpgrade() {
  try {
    const flag = (await chrome.storage.local.get('bs_clean_1215_18')).bs_clean_1215_18;
    if (flag) return;
    const map = await Store.getProcessed();
    let removed = 0;
    Object.keys(map).forEach((k) => {
      const r = map[k];
      if (!r || !r.addedAt || r.addedAt > CLEAN1318_TS) { removed += 1; delete map[k]; }
    });
    if (removed) {
      await Store.setProcessed(map);
      await Store.pushLog('info', `升级清理：已移除 ${removed} 条 12-15 18:00 之后的误标记`);
    }
    await chrome.storage.local.set({ bs_clean_1215_18: true });
  } catch (e) { /* 忽略 */ }
}

chrome.runtime.onInstalled.addListener(async () => { await installRefererRule(); await Bili.restoreSession(); await syncAlarm(); await cleanOnceAfterUpgrade(); });
chrome.runtime.onStartup.addListener(async () => { await installRefererRule(); await Bili.restoreSession(); await syncAlarm(); await cleanOnceAfterUpgrade(); });

/* 点击工具栏图标：在新标签页打开完整配置界面（而非小弹窗），已打开则聚焦复用 */
chrome.action.onClicked.addListener(async () => {
  const pageUrl = chrome.runtime.getURL('popup/popup.html');
  const tabs = await chrome.tabs.query({ url: pageUrl });
  if (tabs && tabs.length) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    return;
  }
  await chrome.tabs.create({ url: pageUrl });
});
