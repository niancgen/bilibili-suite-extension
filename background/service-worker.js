/* background/service-worker.js —— MV3 后台：定时追更轮询、收藏夹长任务、消息中枢 */
'use strict';

/* MV3 service_worker 只允许单文件入口，在此按顺序引入共享脚本（路径相对本文件所在 background/ 目录） */
importScripts('../shared/wbi.js', '../shared/storage.js', '../shared/bili-api.js', '../shared/collect-core.js');

const ALARM_NAME = 'bs_collect_poll';
const FAV_AUTO_ALARM = 'bs_fav_auto_sync';
const FAV_AUTO_PERIOD_MIN = 10;             // 后台每 10 分钟检查一次所有收藏夹的视频数量
const FAV_AUTO_PAGE_DELAY_MS = 10 * 1000;   // 数量与缓存不一致时：按「更新视频」逻辑逐步更新，每 10 秒最多取一页

/* ---------- 运行时状态 ---------- */
const state = {
  collectRunning: false,
  currentTarget: '',
  lastResult: null,
  lastRunAt: null,
  blockedReason: '',
  pollingOn: false,
  tasks: {},
  favAuto: { checking: false, running: false, lastCheckAt: null, lastResult: null, current: null, queue: [], stop: false },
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
  const stats = { newVideos: 0, filtered: 0, skipped: 0, failed: 0, pending: 0, pendingAdded: 0 };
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
  /* 判断是否是充电专属视频：B 站字段随接口不同，多种可能都认
     - 投稿列表 vlist：is_charging_arc / elec_arc_type（1=充电专属，2=抢先看）/ elec_arc_badge
     - 视频详情 view：is_upower_exclusive
     - 旧字段兜底：is_charge / charge / charge_only ... */
  const isChargeVideo = (v) => {
    if (!v) return false;
    if (Number(v.elec_arc_type) > 0 || v.elec_arc_badge || v.is_charging_arc) return true;
    return !!(v.is_upower_exclusive || v.is_upowerExclusive || v.upower_exclusive
      || v.is_charge || v.charge || v.charge_only || v.isChargeVideo);
  };
  /* 充电「抢先看」：抢先看期结束后会对所有人免费；elec_arc_type=2，或角标文字含「抢先看」 */
  const isSneakVideo = (v) => {
    if (!v) return false;
    if (Number(v.elec_arc_type) === 2) return true;
    return /抢先看/.test(String(v.elec_arc_badge || v.elecArcBadge || ''));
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

    /* ---- 待免费队列：复查之前记下的抢先看 / 充电视频，已经能免费观看就补加入 ---- */
    const pendingMap = await Store.getPendingCharge();
    /* 已经处理过的条目不用再等 */
    Object.keys(pendingMap).forEach((k) => { if (processed[k]) delete pendingMap[k]; });
    /* 关闭了「等免费后再加入」且没开「添加充电视频」：队列里的视频按跳过处理（回到旧行为） */
    if (!cfg.waitChargeFree && !cfg.includeCharge) {
      const dropped = Object.keys(pendingMap);
      if (dropped.length) {
        for (const k of dropped) {
          const it = pendingMap[k];
          await mark(it.aid, it.bvid, it.title, it.uid, false);
          delete pendingMap[k];
        }
        await Store.pushLog('info', `已关闭「抢先看等免费后再加入」，待免费队列中 ${dropped.length} 个视频按跳过处理`);
      }
    }
    let pendingWaiting = 0;
    if (!dryRun && (cfg.waitChargeFree || cfg.includeCharge) && Object.keys(pendingMap).length) {
      const PENDING_CHECK_LIMIT = 20;
      const keys = Object.keys(pendingMap)
        .sort((a, b) => (pendingMap[a].lastCheckAt || 0) - (pendingMap[b].lastCheckAt || 0));
      for (const k of keys.slice(0, PENDING_CHECK_LIMIT)) {
        const item = pendingMap[k];
        /* 按当前配置重新算加入目标；配置里已经没有这个追更目标就丢弃 */
        let watchLater = false;
        let favs = [];
        let label = item.label || '';
        if (item.source === 'collection') {
          const c = (cfg.collections || []).find((x) => Number(x.seasonId) === Number(item.seasonId));
          if (!c) { delete pendingMap[k]; continue; }
          watchLater = c.watchLater !== false;
          favs = Array.isArray(c.favoriteFolder) ? c.favoriteFolder : (c.favoriteFolder ? [c.favoriteFolder] : []);
          label = `合集「${c.seasonName || c.name || c.seasonId}」`;
        } else {
          const g = (cfg.targets || []).find((x) => (x.uids || []).map(Number).includes(Number(item.uid)));
          if (!g) { delete pendingMap[k]; continue; }
          const perUp = g.default && g.uidFavMap ? g.uidFavMap[String(item.uid)] : null;
          const favSrc = (Array.isArray(perUp) && perUp.length) ? perUp : g.favoriteFolder;
          favs = Array.isArray(favSrc) ? favSrc : (favSrc ? [favSrc] : []);
          watchLater = g.watchLater !== false;
          label = `UP主「${upNameOf(upNames, item.uid)}」`;
        }
        if (!watchLater && !favs.length) { delete pendingMap[k]; continue; }
        state.currentTarget = `待免费复查 ${label}`;
        try {
          if (!cfg.includeCharge) {
            const st = await Bili.getVideoChargeState(item.bvid);
            item.lastCheckAt = Date.now();
            item.tries = (item.tries || 0) + 1;
            await sleep(250);
            if (st.isUpowerExclusive) { pendingWaiting += 1; continue; }   // 还没免费，留在队列里下轮再查
          }
          await addVideoToTargets({ aid: item.aid, watchLater, favs });
          await mark(item.aid, item.bvid, item.title, item.uid, true);
          delete pendingMap[k];
          stats.newVideos += 1;
          stats.pendingAdded += 1;
          await Store.pushLog('info', `抢先看视频已可免费观看，加入成功：${label}[${item.bvid}] ${item.title}`,
            { uid: item.uid, bvid: item.bvid, aid: item.aid });
        } catch (e) {
          if (isRiskError(e.message)) state.blockedReason = e.message;
          await Store.pushLog('warn', `待免费视频复查失败：[${item.bvid || k}] ${item.title || ''} — ${e.message}`,
            { uid: item.uid, bvid: item.bvid, aid: item.aid });
        }
      }
    }
    /* 合集归档接口不带充电字段，新视频需要查一次详情来判断；每轮给个上限避免请求过密 */
    let detailChecks = 0;
    const DETAIL_CHECK_LIMIT = 30;
    /* 把一个尚未免费的视频记入待免费队列（已存在返回 false） */
    const queuePendingCharge = (entry) => {
      const key = String(entry.aid);
      if (pendingMap[key]) return false;
      pendingMap[key] = Object.assign({ firstAt: Date.now(), lastCheckAt: 0, tries: 0 }, entry);
      return true;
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
      let queuedCount = 0;
      /* 归档接口返回的是从旧到新；倒过来按「最新优先」处理，
         这样每轮详情校验次数用尽时，先检查到的是最新的视频 */
      for (const v of videos.slice().reverse()) {
        if (!v.aid || processed[String(v.aid)]) continue;
        if (pendingMap[String(v.aid)]) { queuedCount += 1; continue; }   // 已在待免费队列，等复查
        if (cfg.sinceTs && v.created < cfg.sinceTs) {
          await mark(v.aid, v.bvid, v.title, coll.mid);
          continue;
        }
        /* uid 兜底：合集配置没填 mid 时，用视频自身携带的 UP 主 mid */
        v.uid = coll.mid || v.upperMid || null;
        v.seasonId = coll.seasonId;
        v.meta = { name: collLabel, season_id: coll.seasonId };
        /* 充电 / 抢先看视频：未开启「添加充电视频」时，默认跳过；
           开启「抢先看等免费后再加入」时，尚未免费的先记入待免费队列，等免费后再加入。
           合集归档接口不带充电字段，需要查一次视频详情确认（每轮有次数上限）。 */
        if (!cfg.includeCharge) {
          let charge = isChargeVideo(v);
          if (!charge) {
            if (detailChecks >= DETAIL_CHECK_LIMIT) {
              await Store.pushLog('info', `本轮充电状态查询已达上限（${DETAIL_CHECK_LIMIT} 次），合集「${collLabel}」剩余视频下轮再检查`);
              break;
            }
            detailChecks += 1;
            try {
              const st = await Bili.getVideoChargeState(v.bvid);
              charge = st.isUpowerExclusive;
            } catch (e) {
              stats.failed += 1;
              await Store.pushLog('warn', `合集「${collLabel}」充电状态查询失败：[${v.bvid}] ${v.title} — ${e.message}`,
                { uid: coll.mid, bvid: v.bvid });
              await sleep(400);
              continue;   // 不标记已处理，下轮再试
            }
            await sleep(120);
          }
          if (charge) {
            if (cfg.waitChargeFree) {
              if (!dryRun && queuePendingCharge({
                aid: v.aid, bvid: v.bvid, title: v.title, uid: coll.mid || null,
                source: 'collection', seasonId: coll.seasonId, label: `合集「${collLabel}」`,
              })) queuedCount += 1;
              await Store.pushLog('info', `合集「${collLabel}」充电视频尚未免费，已记入待免费队列：[${v.bvid}] ${v.title}`,
                { uid: coll.mid, bvid: v.bvid });
              if (dryRun) stats.filtered += 1;
            } else {
              await mark(v.aid, v.bvid, v.title, coll.mid);
              stats.filtered += 1;
              await Store.pushLog('info', `合集「${collLabel}」充电视频跳过：[${v.bvid}] ${v.title}`,
                { uid: coll.mid, bvid: v.bvid });
            }
            continue;
          }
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
      if (newCount === 0 && queuedCount === 0) {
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
        let queuedCount = 0;
        for (const v of videos) {
          if (!v.aid || processed[String(v.aid)]) continue;
          if (pendingMap[String(v.aid)]) { queuedCount += 1; continue; }   // 已在待免费队列，等复查
          if (cfg.sinceTs && v.created < cfg.sinceTs) {
            await mark(v.aid, v.bvid, v.title, uid); stats.skipped += 1;
            continue;
          }
          v.uid = uid;
          /* 充电 / 抢先看视频：未开启「添加充电视频」时，纯充电专属跳过；
             抢先看视频在「等免费后再加入」开启时先记入待免费队列，免费后再加入 */
          if (!cfg.includeCharge && isChargeVideo(v)) {
            if (cfg.waitChargeFree && isSneakVideo(v)) {
              if (!dryRun && queuePendingCharge({
                aid: v.aid, bvid: v.bvid, title: v.title, uid,
                source: 'up', label: `UP主「${uname}」`,
              })) queuedCount += 1;
              await Store.pushLog('info', `UP主「${uname}」抢先看视频尚未免费，已记入待免费队列：[${v.bvid}] ${v.title}`,
                { uid, bvid: v.bvid });
              if (dryRun) stats.filtered += 1;
            } else {
              await mark(v.aid, v.bvid, v.title, uid); stats.filtered += 1;
              await Store.pushLog('info', `充电视频跳过：[${v.bvid}] ${v.title}`,
                { uid, bvid: v.bvid });
            }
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
        if (newCount === 0 && queuedCount === 0) {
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

    if (!dryRun) {
      stats.pending = Object.keys(pendingMap).length;
      await Store.setProcessed(processed);
      await Store.setUpNames(upNames);
      await Store.setSchedule(schedule);
      await Store.setPendingCharge(pendingMap);
    } else {
      /* dryRun 不改动任何持久化状态（已处理记录、待免费队列都不写入） */
      stats.pending = Object.keys(await Store.getPendingCharge()).length;
    }
    if (pendingWaiting > 0) {
      await Store.pushLog('info', `待免费队列：${pendingWaiting} 个视频本轮复查仍未免费，下轮继续`);
    }

    const elapsed = Math.round((Date.now() - startedAt) / 100) / 10;
    state.lastResult = Object.assign({ success: true, dryRun, elapsed, totalProcessed: Object.keys(processed).length }, stats);
    state.lastRunAt = new Date().toISOString();
    await Store.pushLog('info', `本轮完成，共追踪 ${Object.keys(processed).length} 条记录${stats.pending ? `，待免费队列 ${stats.pending} 个` : ''}`);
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
  } else if (alarm.name === FAV_AUTO_ALARM) {
    await runFavAutoCheck();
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
  const limit = Math.max(0, Math.min(1000, Math.floor(Number(opts.limit) || 0)));   // 定量获取：0 = 不限
  const key = `videos:${mediaId}`;
  if (state.tasks[key] && state.tasks[key].status === 'running') return state.tasks[key];
  const task = makeTask(mediaId, 'videos');
  task.limited = !!limit;
  task.limit = limit;
  (async () => {
    try {
      await Bili.restoreSession(); await Bili.getNav();
      const cached = (await Store.getFavCache(mediaId, 'videos')) || null;
      /* 直接把缓存视频对象传进去：增量跳页时要用缓存内容补齐被跳过的页（不再只传 bvid 字符串） */
      const r = await Bili.getAllFavVideos(mediaId, (done, total) => {
        task.done = done; task.total = total; task.updatedAt = Date.now();
      }, task, cached || [], { skipEarly: full || !!limit, limit });
      task.videos = r.videos; task.early = r.early; task.interrupted = r.interrupted; task.limited = !!r.limited;
      task.fetchedPages = r.fetchedPages || null; task.skippedPages = r.skippedPages || null;
      task.total = r.total || r.videos.length; task.done = r.videos.length;
      if (full && !limit) {
        // 完全更新：翻完整份收藏夹，结果整体覆盖缓存
        await Store.setFavCache(mediaId, 'videos', r.videos);
      } else {
        // 增量更新 / 定量获取：只拉到前段（或最新 limit 个），按 bvid 与旧缓存合并，保留未翻到的历史视频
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

/* ==================== 收藏夹后台自动更新 ==================== */

async function ensureFavAutoAlarm() {
  try {
    /* 兼容老版本 Chrome：chrome.alarms.get / create 在旧版只有回调形式，新版同时返回 Promise */
    const existing = await new Promise((resolve) => {
      try {
        const p = chrome.alarms.get(FAV_AUTO_ALARM, (a) => resolve(a || null));
        if (p && typeof p.then === 'function') p.then((a) => resolve(a || null)).catch(() => resolve(null));
      } catch (e) { resolve(null); }
    });
    if (existing && existing.periodInMinutes === FAV_AUTO_PERIOD_MIN) return;
    await new Promise((resolve) => {
      try {
        const p = chrome.alarms.create(FAV_AUTO_ALARM, { periodInMinutes: FAV_AUTO_PERIOD_MIN, delayInMinutes: FAV_AUTO_PERIOD_MIN }, () => resolve());
        if (p && typeof p.then === 'function') p.then(() => resolve()).catch(() => resolve());
      } catch (e) { resolve(); }
    });
  } catch (e) { console.warn('[B站工作台] 收藏夹自动更新闹钟创建失败：', e); }
}

/* 后台每 10 分钟：请求所有收藏夹的视频数量，与本地「缓存视频数」对比；不相等的收藏夹进入自动更新队列。
   从没加载过缓存（缓存不是数组）的收藏夹不自动拉取；用户正在手动更新（videos 任务 running）的收藏夹本轮跳过。
   返回 { total, mismatched, items, updated, failed }（updated/failed 在队列跑完后才有）。 */
async function runFavAutoCheck() {
  const fa = state.favAuto;
  if (fa.checking || fa.running) return { skipped: true, reason: 'busy' };
  fa.checking = true;
  try {
    await Bili.restoreSession(); await Bili.getNav();
    const folders = await Bili.getFavFolders();
    const all = Array.isArray(folders) ? folders : [];
    const todo = [];
    for (const f of all) {
      const key = `videos:${f.fid}`;
      if (state.tasks[key] && state.tasks[key].status === 'running') continue;
      const cached = await Store.getFavCache(f.fid, 'videos');
      if (!Array.isArray(cached)) continue;   // 从没加载过缓存的收藏夹不自动拉取
      const liveCount = Number(f.media_count);
      if (Number.isFinite(liveCount) && liveCount !== cached.length) {
        todo.push({ fid: f.fid, title: f.title || '', liveCount, cachedCount: cached.length });
      }
    }
    fa.lastCheckAt = Date.now();
    fa.lastResult = { total: all.length, mismatched: todo.map((x) => x.fid), items: todo, updated: [], failed: [], checkedAt: fa.lastCheckAt };
    if (todo.length) await runFavAutoQueue(todo);
    return Object.assign({}, fa.lastResult);
  } catch (e) {
    fa.lastCheckAt = Date.now();
    fa.lastResult = { error: e.message, checkedAt: fa.lastCheckAt };
    return Object.assign({}, fa.lastResult);
  } finally {
    fa.checking = false;
    fa.current = null;
  }
}

/* 自动更新队列：逐个收藏夹按「更新视频」的自适应跳页逻辑拉取（Bili.getAllFavVideos 增量分支）；
   pageDelayMs=10000 → 同一夹内每页请求之间等 10 秒；跨收藏夹也在上一个夹结束后等 10 秒再取下一页。 */
async function runFavAutoQueue(todo) {
  const fa = state.favAuto;
  fa.running = true;
  fa.queue = todo.map((x) => x.fid);
  let firstFolder = true;
  for (const item of todo) {
    if (!firstFolder) await sleep(FAV_AUTO_PAGE_DELAY_MS);
    firstFolder = false;
    fa.current = { fid: item.fid, title: item.title || '' };
    try {
      const cached = (await Store.getFavCache(item.fid, 'videos')) || [];
      const r = await Bili.getAllFavVideos(item.fid, null, fa, cached, { pageDelayMs: FAV_AUTO_PAGE_DELAY_MS });
      const freshBvids = new Set(r.videos.map((v) => v.bvid));
      const merged = [...r.videos, ...cached.filter((v) => !freshBvids.has(v.bvid))];
      await Store.setFavCache(item.fid, 'videos', merged);
      if (Array.isArray(fa.lastResult.updated)) {
        fa.lastResult.updated.push({ fid: item.fid, title: item.title || '', fetched: r.videos.length, total: merged.length,
          early: !!r.early, fetchedPages: r.fetchedPages || null, skippedPages: r.skippedPages || null });
      }
    } catch (e) {
      if (Array.isArray(fa.lastResult.failed)) fa.lastResult.failed.push({ fid: item.fid, error: e.message });
    }
    fa.current = null;
  }
  fa.queue = [];
  fa.running = false;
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
            if (!perUp[r.uid]) perUp[r.uid] = { count: 0, lastAt: 0, addedCount: 0, lastAddedAt: 0 };
            perUp[r.uid].count += 1;
            if (r.addedAt && r.addedAt > perUp[r.uid].lastAt) perUp[r.uid].lastAt = r.addedAt;
            /* 真正被加入（稍后再看 / 收藏夹）的才算「已添加」；added === false 的是跳过 / 模拟运行 */
            if (r.added !== false) {
              perUp[r.uid].addedCount += 1;
              if (r.addedAt && r.addedAt > perUp[r.uid].lastAddedAt) perUp[r.uid].lastAddedAt = r.addedAt;
            }
          });
          // 纳入配置中追踪、但尚无添加记录的 UP 主与合集
          const tracked = new Set();
          (cfg.targets || []).forEach((g) => (g.uids || []).forEach((u) => tracked.add(String(u))));
          (cfg.collections || []).forEach((c) => { if (c.mid) tracked.add(String(c.mid)); });
          tracked.forEach((uid) => { if (!perUp[uid]) perUp[uid] = { count: 0, lastAt: 0, addedCount: 0, lastAddedAt: 0 }; });
          const entries = Object.keys(perUp).map((uid) => ({
            uid: Number(uid), count: perUp[uid].count, lastAt: perUp[uid].lastAt,
            addedCount: perUp[uid].addedCount || 0, lastAddedAt: perUp[uid].lastAddedAt || 0,
            name: upNameOf(upNames, uid) || 'UID:' + uid,
          })).sort((a, b) => (b.lastAt - a.lastAt) || (b.count - a.count));
          /* 已添加总视频数：processed 里 added=true 的条数（旧记录没有 added 字段，按已处理算） */
          const addedTotal = Object.values(processed).filter((r) => r && r.added !== false).length;
          /* 待免费队列：抢先看视频还在等免费的个数 */
          const pendingCharge = Object.keys(await Store.getPendingCharge()).length;
          sendResponse({ success: true, total: Object.keys(processed).length, addedTotal, pending: pendingCharge, perUp: entries });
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
          sendResponse({ success: true, task: await startVideosTask(msg.mediaId, { full: msg.full, limit: msg.limit }) });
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
        case 'fav:cleanInvalid': {
          /* 一键清理所有收藏夹的失效视频：并行对所有收藏夹调用 B 站官方的 clean 接口（不再串行等待） */
          await Bili.restoreSession(); await Bili.getNav();
          const folders = await Bili.getFavFolders();
          const results = await Promise.allSettled(folders.map((f) => Bili.cleanFavFolder(f.fid)));
          let cleaned = 0; const failed = [];
          results.forEach((r, i) => {
            if (r.status === 'fulfilled') cleaned += 1;
            else failed.push(`「${folders[i].title}」: ${(r.reason && r.reason.message) || r.reason}`);
          });
          sendResponse({ success: failed.length === 0, total: folders.length, cleaned, failed,
            error: failed.length ? failed.join('；') : null, parallel: true });
          break;
        }
        /* ---- 收藏夹后台自动更新：每 10 分钟查数量；不相等则按「更新视频」逻辑每 10 秒取一页 ---- */
        case 'fav:auto:status': {
          const fa = state.favAuto;
          sendResponse({ success: true, status: {
            checking: !!fa.checking, running: !!fa.running,
            current: fa.current || null, queue: Array.isArray(fa.queue) ? fa.queue.slice() : [],
            lastCheckAt: fa.lastCheckAt || null, lastResult: fa.lastResult || null,
            periodMinutes: FAV_AUTO_PERIOD_MIN, pageDelayMs: FAV_AUTO_PAGE_DELAY_MS,
          } });
          break;
        }
        case 'fav:auto:check':
          sendResponse({ success: true, result: await runFavAutoCheck() });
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

        /* ---- 稍后再看（收藏夹管理页左侧也能选它来管理） ---- */
        case 'fav:toview:list': {
          await Bili.restoreSession(); await Bili.getNav();
          const wl = await Bili.getToviewList();
          sendResponse({ success: true, count: wl.count, videos: wl.list });
          break;
        }
        case 'fav:toview:remove': {
          await Bili.restoreSession(); await Bili.getNav();
          const r = await Bili.removeFromToview(msg.aids || []);
          sendResponse({ success: r.failed.length === 0, removed: r.success, failed: r.failed,
            error: r.failed.length ? r.failed.join('；') : null });
          break;
        }
        case 'fav:toview:tofolder': {
          /* 稍后再看 → 收藏夹：逐条加入收藏夹；removeSource=true（移动）时再把加入成功的从稍后再看移除 */
          await Bili.restoreSession(); await Bili.getNav();
          const aids = (msg.aids || []).map(Number).filter(Boolean);
          const tarMediaId = Number(msg.tarMediaId) || 0;
          if (!aids.length || !tarMediaId) { sendResponse({ success: false, error: '参数不完整' }); break; }
          const added = []; const failed = [];
          for (const aid of aids) {
            try { await Bili.addToFavorite(aid, tarMediaId); added.push(aid); }
            catch (e) { failed.push(`aid=${aid}: ${e.message}`); }
            await sleep(250);
          }
          let removed = 0;
          if (msg.removeSource && added.length) {
            const rr = await Bili.removeFromToview(added);
            removed = rr.success;
            failed.push(...rr.failed);
          }
          sendResponse({ success: failed.length === 0, added: added.length, removed, failed,
            error: failed.length ? failed.join('；') : null });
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

chrome.runtime.onInstalled.addListener(async () => { await installRefererRule(); await Bili.restoreSession(); await syncAlarm(); await ensureFavAutoAlarm(); });
chrome.runtime.onStartup.addListener(async () => { await installRefererRule(); await Bili.restoreSession(); await syncAlarm(); await ensureFavAutoAlarm(); });
/* Service Worker 每次启动都确保「收藏夹后台自动更新」的 10 分钟闹钟存在（Chrome 重启 / 扩展重载后） */
ensureFavAutoAlarm().catch(() => {});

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
