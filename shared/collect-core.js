/* shared/collect-core.js —— 追更采集的纯逻辑：配置归一、视频过滤、轮询调度（无网络依赖） */
(function (global) {
  'use strict';

  function parseSince(str) {
    str = (str || '').trim();
    if (!str) return 0;
    // 支持 YYYY-MM-DD / YYYY-MM-DD HH:mm / YYYY-MM-DD HH:mm:ss
    const m = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
    if (!m) return 0;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
      m[4] ? Number(m[4]) : 0, m[5] ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0);
    return Math.floor(d.getTime() / 1000);
  }

  /* 收藏夹 id 归一化：支持数字、数组、空值，统一返回数字数组 */
  function normalizeFavIds(v) {
    if (v == null) return [];
    if (Array.isArray(v)) return v.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? [n] : [];
  }

  /* 每个 UP 的收藏夹配置归一化：{ [uid]: 收藏夹id数组 } */
  function normalizeUidFavMap(map) {
    const out = {};
    if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
    Object.keys(map).forEach((k) => {
      const ids = normalizeFavIds(map[k]);
      if (ids.length) out[k] = ids;
    });
    return out;
  }

  function normalizeConfig(cfg) {
    cfg = cfg || {};
    const filters = cfg.videoFilters || {};
    return {
      targets: Array.isArray(cfg.targets) ? cfg.targets.map((t) => ({
        name: t.name || '',
        uids: Array.isArray(t.uids) ? t.uids.map(Number).filter(Boolean) : [],
        watchLater: t.watchLater !== false,
        /* 收藏夹可能多选（数组），也可能单选（数字），统一成数组，避免 Number([a,b]) = NaN */
        favoriteFolder: normalizeFavIds(t.favoriteFolder),
        /* 默认组标记 + 每个 UP 单独的收藏夹配置，缺了会导致默认组/单独配置全部失效 */
        default: !!t.default,
        uidFavMap: normalizeUidFavMap(t.uidFavMap),
      })) : [],
      collections: Array.isArray(cfg.collections) ? cfg.collections.map((c) => ({
        name: c.name || '',
        seasonName: c.seasonName || '',
        group: c.group || '',
        mid: Number(c.mid) || null, seasonId: Number(c.seasonId),
        watchLater: c.watchLater !== false,
        favoriteFolder: normalizeFavIds(c.favoriteFolder),
      })) : [],
      collectionGroups: Array.isArray(cfg.collectionGroups) ? cfg.collectionGroups.map(String) : [],
      collectionBlacklist: Array.isArray(cfg.collectionBlacklist) ? cfg.collectionBlacklist.map(Number).filter(Boolean) : [],
      videoFilters: {
        enabled: !!filters.enabled,
        mode: filters.mode === 'whitelist' ? 'whitelist' : 'blacklist',
        titleKeywords: (filters.titleKeywords || []).map(String),
        collectionNames: (filters.collectionNames || []).map(String),
        upUids: (filters.upUids || []).map(Number).filter(Boolean),
        collectionIds: (filters.collectionIds || []).map(Number).filter(Boolean),
      },
      since: cfg.since || '',
      sinceTs: parseSince(cfg.since),
      pageSize: Number(cfg.pageSize) || 50,
      interval: Number(cfg.interval) || 300,
      autoPoll: !!cfg.autoPoll,
      includeCharge: !!cfg.includeCharge,
      /* 缺省视为开启：抢先看视频免费后再加入（老配置也生效） */
      waitChargeFree: cfg.waitChargeFree !== false,
    };
  }

  /* 返回 { pass: bool, reason: string } */
  function videoPassesFilter(video, filters) {
    if (!filters || !filters.enabled) return { pass: true, reason: '' };
    const title = (video.title || '').toLowerCase();
    const meta = video.meta || {};
    const collName = (meta.name || '').toLowerCase();
    const uid = Number(video.uid || video.mid || meta.uid || 0);
    const cid = Number(video.seasonId || meta.season_id || 0);

    const titleHit = filters.titleKeywords.some((k) => k && title.includes(k.toLowerCase()));
    const collHit = filters.collectionNames.some((k) => k && collName.includes(k.toLowerCase()));
    const uidHit = uid > 0 && filters.upUids.includes(uid);
    const cidHit = cid > 0 && filters.collectionIds.includes(cid);
    const matched = titleHit || collHit || uidHit || cidHit;

    if (filters.mode === 'whitelist') {
      return matched ? { pass: true, reason: '' } : { pass: false, reason: '未命中白名单' };
    }
    if (matched) {
      const parts = [];
      if (titleHit) parts.push('标题');
      if (collHit) parts.push('合集名');
      if (uidHit) parts.push('UP主');
      if (cidHit) parts.push('合集ID');
      return { pass: false, reason: '命中黑名单(' + parts.join('/') + ')' };
    }
    return { pass: true, reason: '' };
  }

  /* 根据最近一条视频时间，返回下次跳过到的日期字符串（yyyy-mm-dd）或空串 */
  function computeSkipUntil(lastAddedIso) {
    if (!lastAddedIso) return '';
    const last = new Date(lastAddedIso);
    if (isNaN(last.getTime())) return '';
    const days = (Date.now() - last.getTime()) / 86400000;
    if (days >= 60) {
      const d = new Date(Date.now() + 7 * 86400000);
      return d.toISOString().slice(0, 10);
    }
    if (days >= 30) {
      const d = new Date(Date.now() + 1 * 86400000);
      return d.toISOString().slice(0, 10);
    }
    return '';
  }

  global.CollectCore = { parseSince, normalizeConfig, videoPassesFilter, computeSkipUntil };
})(typeof globalThis !== 'undefined' ? globalThis : this);
