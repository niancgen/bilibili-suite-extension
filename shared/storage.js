/* shared/storage.js —— chrome.storage.local 统一封装（background / popup / content 通用，Promise 化） */
(function (global) {
  'use strict';

  const KEYS = {
    SESSION: 'bs_session',
    COLLECT_CONFIG: 'bs_collect_config',
    FAV_PREFS: 'bs_fav_prefs',
    PROCESSED: 'bs_processed',
    UP_NAMES: 'bs_up_names',
    SCHEDULE: 'bs_schedule',
    LOGS: 'bs_logs',
    FAV_CACHE_PREFIX: 'bs_favcache_',   // + mediaId + '_videos' / '_tags'
    PLAYER_STATE: 'bs_player_state',
    HIDDEN_FOLLOWINGS: 'bs_hidden_followings',
    PENDING_CHARGE: 'bs_pending_charge',   // 待免费队列：抢先看 / 充电视频，免费后再加入
  };

  /* 默认采集配置：留空，用户自己添加分组/合集。
     注意：不要在这里写任何真实的 UP 主 UID / 收藏夹 ID / 合集 ID ——
     这个文件会随仓库公开，硬编码等于泄露使用者隐私。 */
  const DEFAULT_COLLECT_CONFIG = {
    targets: [
      /* 默认组：所有未分组的 UP 主默认进这里，可在组内给每个 UP 单独配置目标收藏夹 */
      { name: '默认组', uids: [], default: true, watchLater: true, favoriteFolder: null, uidFavMap: {} },
    ],
    collections: [],
    collectionGroups: [],       // 合集分组名列表
    videoFilters: {
      enabled: false, mode: 'blacklist',
      titleKeywords: [], collectionNames: [], upUids: [], collectionIds: [],
    },
    since: '',
    pageSize: 5,
    interval: 3600,
    autoPoll: false,
    includeCharge: false,       // 是否添加充电专属视频
    waitChargeFree: true,       // 抢先看视频先记入待免费队列，变为免费后再加入
    collectionBlacklist: [],
  };

  const DEFAULT_FAV_PREFS = {
    confirmDialog: true,
    theme: 'auto',          // auto / light / dark
  };

  function rawGet(keys) {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.storage) { resolve({}); return; }
      chrome.storage.local.get(keys, (obj) => resolve(obj || {}));
    });
  }

  function rawSet(obj) {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.storage) { resolve(); return; }
      chrome.storage.local.set(obj, () => resolve());
    });
  }

  function rawRemove(keys) {
    return new Promise((resolve) => {
      if (typeof chrome === 'undefined' || !chrome.storage) { resolve(); return; }
      chrome.storage.local.remove(keys, () => resolve());
    });
  }

  async function getJson(key, fallback) {
    const obj = await rawGet(key);
    const v = obj[key];
    if (v === undefined || v === null) return fallback;
    return v;
  }

  const Store = {
    KEYS,

    /* ---------- 登录态 ---------- */
    async getSession() { return (await getJson(KEYS.SESSION, null)); },
    async setSession(s) { await rawSet({ [KEYS.SESSION]: s }); },
    async clearSession() { await rawRemove(KEYS.SESSION); },

    /* ---------- 追更配置 ---------- */
    async getCollectConfig() {
      const cfg = await getJson(KEYS.COLLECT_CONFIG, null);
      return Object.assign({}, DEFAULT_COLLECT_CONFIG, cfg || {});
    },
    async setCollectConfig(cfg) { await rawSet({ [KEYS.COLLECT_CONFIG]: cfg }); },

    /* ---------- 收藏夹偏好 ---------- */
    async getFavPrefs() { return Object.assign({}, DEFAULT_FAV_PREFS, await getJson(KEYS.FAV_PREFS, {})); },
    async setFavPrefs(p) { await rawSet({ [KEYS.FAV_PREFS]: p }); },

    /* ---------- 采集已处理记录 ---------- */
    async getProcessed() { return (await getJson(KEYS.PROCESSED, {})); },
    async setProcessed(map) { await rawSet({ [KEYS.PROCESSED]: map }); },
    async markProcessed(aid, bvid, title, uid) {
      const map = await Store.getProcessed();
      map[String(aid)] = { bvid, title, uid, addedAt: Date.now() };
      await Store.setProcessed(map);
    },
    async isProcessed(aid) {
      const map = await Store.getProcessed();
      return Object.prototype.hasOwnProperty.call(map, String(aid));
    },
    async clearProcessed() { await Store.setProcessed({}); },

    /* ---------- UP 主名称缓存 ---------- */
    async getUpNames() { return (await getJson(KEYS.UP_NAMES, {})); },
    async setUpNames(map) { await rawSet({ [KEYS.UP_NAMES]: map }); },

    /* ---------- 轮询调度 ---------- */
    async getSchedule() { return (await getJson(KEYS.SCHEDULE, {})); },
    async setSchedule(map) { await rawSet({ [KEYS.SCHEDULE]: map }); },

    /* ---------- 待免费队列（抢先看视频，免费后再加入） ---------- */
    async getPendingCharge() { return (await getJson(KEYS.PENDING_CHARGE, {})); },
    async setPendingCharge(map) { await rawSet({ [KEYS.PENDING_CHARGE]: map || {} }); },

    /* ---------- 采集日志（环形，最多 400 条） ---------- */
    async getLogs() { return (await getJson(KEYS.LOGS, [])); },
    async pushLog(level, message, meta) {
      let logs = await Store.getLogs();
      logs.push({ ts: Date.now(), level, message, meta: meta || null });
      if (logs.length > 400) logs = logs.slice(logs.length - 400);
      await rawSet({ [KEYS.LOGS]: logs });
    },
    async clearLogs() { await Store.setLogs([]); },
    async setLogs(logs) { await rawSet({ [KEYS.LOGS]: logs.slice(-400) }); },

    /* ---------- 收藏夹视频 / 标签缓存 ---------- */
    async getFavCache(mediaId, kind) {
      return getJson(KEYS.FAV_CACHE_PREFIX + mediaId + '_' + kind, null);
    },
    async setFavCache(mediaId, kind, value) {
      await rawSet({ [KEYS.FAV_CACHE_PREFIX + mediaId + '_' + kind]: value });
    },
    async clearFavCache(mediaId) {
      const all = await rawGet(null);
      const drop = Object.keys(all).filter((k) => k.startsWith(KEYS.FAV_CACHE_PREFIX + mediaId + '_'));
      if (drop.length) await rawRemove(drop);
    },
    async clearAllFavCache() {
      const all = await rawGet(null);
      const drop = Object.keys(all).filter((k) => k.startsWith(KEYS.FAV_CACHE_PREFIX));
      if (drop.length) await rawRemove(drop);
    },

    /* ---------- 侧栏播放队列状态 ---------- */
    async getPlayerState() { return (await getJson(KEYS.PLAYER_STATE, null)); },
    async setPlayerState(s) { await rawSet({ [KEYS.PLAYER_STATE]: s }); },

    /* ---------- 关注列表隐藏 ---------- */
    async getHiddenFollowings() { return (await getJson(KEYS.HIDDEN_FOLLOWINGS, [])); },
    async setHiddenFollowings(arr) { await rawSet({ [KEYS.HIDDEN_FOLLOWINGS]: arr }); },
  };

  global.Store = Store;
  Store.DEFAULT_COLLECT_CONFIG = DEFAULT_COLLECT_CONFIG;
})(typeof globalThis !== 'undefined' ? globalThis : this);
