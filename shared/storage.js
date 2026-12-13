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
  };

  const DEFAULT_COLLECT_CONFIG = {
    targets: [
      { name: '见证 新闻', uids: [3546606469123022,570064,401087679,1556651916,3546607494630310,316568752,278761367,3537104715909319,1257954297,93796936,37663924,651039864,470995011,31341757,72969462,1343324216,348580640], watchLater: true, favoriteFolder: null },
      { name: 'cos mmd', uids: [9141311,3494355190942280,374405277,496091344,39667013,1776776456,1576086264,454052700,37743601,2559935,3493265460431074,3546688499223350,272883386,21760151,456248979,3706978668907100], watchLater: false, favoriteFolder: 3876416880 },
      { name: '短视频', uids: [18232315,384416796,268941858,283386297,50447939,1163652951,1431512,3546944882346544,497964490,413325350,3546565008427419,373388923,1830484091,27023793,3493265470917588,1046210349,30516014,3546982484281378,1613630352,499001532,3546638287113097,11073,503789274,476626522,846453,1372768128,359844033,3707029212367477,3546735662074376,3546914666580171,633523853,392981791,14471979,3494369030048374,289334440,3745045494631677,352397998,11714850], watchLater: false, favoriteFolder: 4032765380 },
      { name: '短', uids: [3546876437597130,3546385563519110,35180818,168687092,15232589,1374736847,66483,3546621757360827,626086485,1587321016,13167438,287840154,128912828,354046110,3546729368520811,266908282,25050685,3537113752537503,107716290,3706967302343545,3546959390443528], watchLater: false, favoriteFolder: 3876416880 },
      { name: '悬疑', uids: [3546824214317878,3546965166000407,3546731908171869,7290090,425309134,3546910134634791,3493289000962756,1467462986,74161368,3546950590794201,640387634,3546978216577032,7075407], watchLater: true, favoriteFolder: null },
      { name: '长视频', uids: [23947287,35868098,383062201,17407338,29120845,266765166,14048220,400365390,19428259,109049273,281341996,3546581508819099], watchLater: false, favoriteFolder: 3523277080 },
      { name: '番剧', uids: [96575424,3546890431892314,1300259363,63231,730732,1816219,904827,528881,1351379,213741,3546911170627643], watchLater: true, favoriteFolder: null },
      { name: '游戏', uids: [80304,4186021,152353856,5930630,38833141,65427780,8878219,7942241,37093763,252544809,3537113752537503,3546968397711755,17358642,279656008], watchLater: true, favoriteFolder: null },
      { name: '本子', uids: [455009957,3546679236102156,3546898984077476,3493294245939212,3546592112019480,3546760869841843,3546565763402122], watchLater: false, favoriteFolder: 3894402680 },
      { name: '科技 软件', uids: [245645656,67079745,489763089,254463269,31880257,3546816964463462,327660573,1752456213,19319172,3546877542795556,335619014,379889714,1034643771,12590,476467975,504835337,387477035,12767066,92678046,19156061,1749198802,38061207,281120100,267939460,383814461,445519880,82363089,29959830,402802797,1619549806,331507846,40427625,313573880,65564239,130752146,1995424953], watchLater: true, favoriteFolder: null },
      { name: '二游官方', uids: [3546636978489848,1955897084,353840826,1636034895,382651856,3546733590087876,1263987303,1265652806,1631015691,3546599741458758,1409863611,3493265644980448,1340190821,27534330,233114659,401742377,3493090606188642,3546687932991974,3546720675826241,37507923,3494379073309365,3546879304403742], watchLater: false, favoriteFolder: 4023818480 },
      { name: '游戏短视频', uids: [3493265470917588,501565853,8469526,32187114,3546696415972018,87746237,88022283,438528817,20682845,14361477,1629467333,9645651,179877838,2101837178], watchLater: false, favoriteFolder: 4032765380 },
      { name: '长', uids: [755824,7045822], watchLater: false, favoriteFolder: 3921079780 },
      { name: '游戏攻略', uids: [346120056,25289147,75,267766441,4305299,41377819,688411531,272882289,50673587,431073645,31009079,27500557], watchLater: false, favoriteFolder: 4044032180 },
    ],
    collections: [
      { name: '', mid: 384416796, seasonId: 3363779, watchLater: true, favoriteFolder: null },
      { name: '', mid: 476626522, seasonId: 7007508, watchLater: true, favoriteFolder: null },
      { name: '', mid: 480680646, seasonId: 9323718, watchLater: false, favoriteFolder: 4032765380 },
      { name: '', mid: 403881577, seasonId: 2789907, watchLater: false, favoriteFolder: 4032765380 },
    ],
    videoFilters: {
      enabled: false, mode: 'blacklist',
      titleKeywords: [], collectionNames: [], upUids: [], collectionIds: [],
    },
    since: '',
    pageSize: 5,
    interval: 3600,
    autoPoll: false,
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
