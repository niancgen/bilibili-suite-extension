/* shared/bili-api.js —— 统一 B 站接口封装（background / popup / content 共用同一单例） */
(function (global) {
  'use strict';

  const W = global.BiliWbi;
  const API_BASE = 'https://api.bilibili.com';

  const HEADERS = {
    'Accept': 'application/json, text/plain, */*',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Referer': 'https://www.bilibili.com/',
  };

  /* 浏览器 fetch 报错多为英文，统一翻译为中文提示 */
  function networkErrorText(err) {
    const raw = String((err && err.message) || err || '');
    if (/failed to fetch|networkerror|network request|load failed|disconnected|unreachable/i.test(raw)) {
      return '网络连接失败，请检查网络后重试';
    }
    if (/timeout|timed out/i.test(raw)) return '请求超时，请稍后重试';
    if (/certificate|ssl|security/i.test(raw)) return '网络安全校验失败（证书问题），请检查网络环境';
    if (/[A-Za-z]/.test(raw)) { console.warn('[B站工作台] 原始网络错误：', raw); return '网络连接失败，请检查网络后重试'; }
    return raw;
  }

  class BiliAPI {
    constructor() {
      this.session = { isLogin: false, mid: null, uname: '', csrf: '', mixinKey: '' };
      this.mixinKeyTs = 0;
      this._navPromise = null;
    }

    /* ---------- 底层请求 ---------- */
    async request(method, path, opts = {}) {
      const { params = {}, form = null, wbi = false, referer = null } = opts;
      let url = API_BASE + path;
      if (wbi && this.session.mixinKey) {
        Object.assign(params, W.signWbi(params, this.session.mixinKey));
      }
      if (Object.keys(params).length) {
        url += '?' + new URLSearchParams(params).toString();
      }
      const headers = Object.assign({}, HEADERS);
      if (referer) headers.Referer = referer;

      const fetchOpts = { method, credentials: 'include', headers };
      if (form) {
        if (!this.session.csrf) {
          try { await this.getNav(true); } catch (e) { /* 忽略，由 ensureCsrf 抛错 */ }
        }
        this.ensureCsrf();
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        fetchOpts.body = new URLSearchParams(form).toString();
      }

      let resp;
      try {
        resp = await fetch(url, fetchOpts);
      } catch (e) {
        throw new Error(networkErrorText(e));
      }
      if (resp.status === 412) throw new Error('请求被风控拦截(412)，多为请求频繁所致，请稍等片刻后重试');
      if (resp.status === 403) throw new Error('访问被拒绝(403)，可能需登录或触发风控');
      let json;
      try { json = await resp.json(); }
      catch (e) { throw new Error('接口返回非 JSON（HTTP ' + resp.status + '）'); }

      if (json.code === -101) throw new Error('未登录，请先在 B 站网页版登录后使用');
      if (json.code === -412 || json.code === -509 || json.code === -352) {
        throw new Error('请求过于频繁被风控拦截(' + json.code + ')，请稍后再试');
      }
      if (json.code !== 0) {
        const msg = json.message || '';
        if (msg && !/[A-Za-z]/.test(msg)) throw new Error(msg);
        if (msg) console.warn('[B站工作台] 接口原始提示：', msg);
        throw new Error('B站接口错误（code=' + json.code + '），请稍后重试');
      }
      return json.data;
    }

    /* ---------- 登录态 / 导航 ---------- */
    async getNav(force = false) {
      if (this._navPromise && !force) return this._navPromise;
      this._navPromise = (async () => {
        const data = await this.request('GET', '/x/web-interface/nav');
        this.session.isLogin = !!data.isLogin;
        this.session.mid = data.mid || null;
        this.session.uname = data.uname || '';
        // bili_jct 在不同版本 nav 中可能位于顶层或 cookie_info 内，逐一兜底；SW 无 document.cookie
        const csrfFromNav = data.bili_jct
          || (data.cookie_info && data.cookie_info.bili_jct)
          || (data.wbi_img && data.wbi_img.bili_jct)
          || '';
        // bili_jct 是 HttpOnly Cookie，nav 接口本身不返回；SW 无 document.cookie，用 chrome.cookies API 读取
        let csrf = csrfFromNav || '';
        if (!csrf && typeof chrome !== 'undefined' && chrome.cookies && chrome.cookies.get) {
          try {
            const ck = await new Promise((resolve) => {
              try { chrome.cookies.get({ url: 'https://www.bilibili.com', name: 'bili_jct' }, (c) => resolve(c)); }
              catch (e) { resolve(null); }
            });
            if (ck && ck.value) csrf = ck.value;
          } catch (e) { /* ignore */ }
        }
        this.session.csrf = csrf || W.cookieGet('bili_jct') || this.session.csrf;
        this.session.mixinKey = W.extractMixinKey(data.wbi_img) || this.session.mixinKey;
        this.mixinKeyTs = Date.now();
        try { await global.Store.setSession(this.session); } catch (e) { /* content 中 Store 可用 */ }
        this._navPromise = null;
        return this.session;
      })();
      return this._navPromise;
    }

    async restoreSession() {
      try {
        const s = await global.Store.getSession();
        if (s) this.session = Object.assign(this.session, s);
      } catch (e) { /* ignore */ }
      return this.session;
    }

    /* 已登录判定只看 nav 返回的登录态与 mid；CSRF 仅写操作需要，缺失时由写接口单独报错 */
    isLoggedIn() { return !!(this.session.isLogin && this.session.mid); }

    /* 写操作前单独校验 CSRF */
    ensureCsrf() {
      if (!this.session.csrf) {
        throw new Error('登录凭证(CSRF)缺失，请在 bilibili.com 刷新页面后，点击本扩展右上角「刷新登录」');
      }
    }

    async ensureLogin() {
      await this.getNav();
      if (!this.isLoggedIn()) throw new Error('未登录，请先在 B 站网页版登录后使用');
    }

    /* ---------- 收藏夹 ---------- */
    async getFavFolders() {
      await this.ensureLogin();
      const data = await this.request('GET', '/x/v3/fav/folder/created/list-all',
        { params: { up_mid: this.session.mid }, wbi: true });
      const list = Array.isArray(data.list) ? data.list : [];
      return list.map((f) => ({
        fid: f.id, media_id: f.id, title: f.title,
        media_count: f.media_count || 0, cover: f.cover || '',
      }));
    }

    /* 新建收藏夹。接口：/x/v3/fav/folder/add
       参数：title（名称）、privacy（0=公开 1=私密）、csrf（来自 cookie bili_jct） */
    async createFavFolder(title, privacy = 1) {
      await this.ensureLogin();
      if (!this.session.csrf) await this.getNav(true);
      const data = await this.request('POST', '/x/v3/fav/folder/add', {
        form: this._form({ title, privacy: privacy ? 1 : 0 }),
      });
      return { id: (data && (data.id || data.fid)) || null, title: (data && data.title) || title };
    }

    /* 我订阅的合集（B 站「收藏的视频合集」，即用户在 B 站点过订阅的合集）。
       接口：/x/v3/fav/folder/collected/list，必须带 platform=web 才会返回视频合集。
       返回里 type=21 是合集（season），type=11 是普通收藏夹。这里只取合集。 */
    async getCollectedSeasons(page = 1, pageSize = 20) {
      await this.ensureLogin();
      const data = await this.request('GET', '/x/v3/fav/folder/collected/list', {
        params: { up_mid: this.session.mid, pn: page, ps: pageSize, platform: 'web' },
      });
      const list = Array.isArray(data.list) ? data.list : [];
      return list.map((f) => ({
        id: f.id || (f.season && f.season.season_id) || null,
        title: f.title || (f.season && f.season.title) || '',
        media_count: f.media_count || (f.season && f.season.total) || 0,
        cover: f.cover || (f.season && f.season.cover) || '',
        type: f.type,
        ownerMid: (f.upper && f.upper.mid) || null,
        ownerName: (f.upper && f.upper.name) || '',
        isSeason: f.type === 21 || !!(f.season && f.season.season_id),
      }));
    }

    async getFavVideosPage(mediaId, page = 1, pageSize = 20, keyword = '') {
      await this.ensureLogin();
      const referer = `https://space.bilibili.com/${this.session.mid}/favlist?fid=${mediaId}`;
      const data = await this.request('GET', '/x/v3/fav/resource/list', {
        params: { media_id: mediaId, pn: page, ps: pageSize, keyword, order: 'mtime', type: 0, tid: 0 },
        wbi: true, referer,
      });
      const medias = data.medias || [];
      const videos = medias.map((m) => ({
        id: m.id, aid: m.id, bvid: m.bvid, title: m.title || '', cover: m.cover || '',
        upper_name: (m.upper && m.upper.name) || '未知UP', upper_mid: (m.upper && m.upper.mid) || null,
        duration: m.duration || 0, intro: m.intro || '',
        link: `https://www.bilibili.com/video/${m.bvid || ''}`,
        fav_time: m.fav_time || 0, type: m.type || 2,
      }));
      const info = data.info || {};
      const total = info.media_count || data.total_count || videos.length;
      return { videos, hasMore: !!data.has_more, total };
    }

    async getAllFavVideos(mediaId, onProgress, stopFlag, knownBvids, opts = {}) {
      const skipEarly = !!opts.skipEarly;
      const limit = Math.max(0, Math.floor(Number(opts.limit) || 0));   // 定量获取：最多只取最新 limit 个（0 = 不限）
      const pageDelayMs = Math.max(0, Math.floor(Number(opts.pageDelayMs) || 0));   // 后台自动更新：每取一页前等这么久（默认 0 = 不等待）
      /* knownBvids 可以传 bvid 字符串数组，也可以直接传缓存里的视频对象数组（跳页时需要拿缓存里的视频内容补齐跳过的页） */
      const rawKnown = Array.isArray(knownBvids) ? knownBvids : [];
      const knownList = rawKnown.map((x) => (x && typeof x === 'object') ? x.bvid : x).filter(Boolean);
      const cachedObjs = rawKnown.length && rawKnown[0] && typeof rawKnown[0] === 'object' ? rawKnown : null;
      /* 增量更新（没开「完全更新」、也不是定量获取）：走自适应跳页；完全更新 / 定量获取逻辑保持原样 */
      if (!skipEarly && !limit) return await this._getFavVideosIncremental(mediaId, onProgress, stopFlag, knownList, cachedObjs, pageDelayMs);
      const all = [];
      const known = new Set(knownList);
      let page = 1; const pageSize = 20;   // B 站实测 ps 上限=20，传 50/100 返回 -400
      let interrupted = false, early = false, lastTotal = null;
      while (true) {
        if (stopFlag && stopFlag.stop) { interrupted = true; break; }
        const r = await this.getFavVideosPage(mediaId, page, pageSize);
        if (!r.videos.length) break;
        // 收藏夹按收藏时间倒序：若整页都是已加载（缓存）视频，后面也只会是历史视频，提前停止；完全更新时跳过此判断
        const allKnown = !skipEarly && !limit && known.size > 0 && r.videos.every((v) => known.has(v.bvid));
        all.push(...r.videos);
        r.videos.forEach((v) => known.add(v.bvid));
        lastTotal = r.total;
        const targetTotal = limit ? (lastTotal != null ? Math.min(lastTotal, limit) : limit) : lastTotal;
        if (limit && all.length >= limit) {
          all.length = limit;             // 整页拉多了就截到 limit 个
          if (onProgress) onProgress(all.length, targetTotal);
          break;
        }
        if (onProgress) onProgress(all.length, targetTotal);
        if (allKnown) { early = true; break; }
        if (!r.hasMore) break;
        page += 1;
        await W.sleep(500);
      }
      return { videos: all, early, interrupted, total: limit ? (lastTotal != null ? Math.min(lastTotal, limit) : all.length) : lastTotal, limited: !!limit };
    }

    /* 增量更新的自适应跳页：
       1) 第一页全是已获取视频、且服务端视频总数量 === 缓存数量 → 不再获取（early=true，只取第一页）
       2) 否则「隔 skip 页取一整页」：取到的这一页若与缓存对得上（整页视频都在缓存里，且被跳过的 gap 页在缓存中
          正好有 gap*20 个视频可补）→ 被跳过的页直接由缓存补齐（不请求），以后跳过的页数 skip += 1；
          对不上 → 把这次跳过的所有页补请求回来，以后跳过的页数 skip -= 1（最小 0，退化成逐页扫描）
       3) 没有缓存（首次加载）→ skip 从 0 开始，逐页取完全部（与旧行为一致）
       返回里带 fetchedPages / skippedPages 方便调试与测试。 */
    async _getFavVideosIncremental(mediaId, onProgress, stopFlag, knownBvids, cachedVideos, pageDelayMs = 0) {
      const cached = Array.isArray(knownBvids) ? knownBvids.filter(Boolean) : [];
      const cachedObjs = Array.isArray(cachedVideos) ? cachedVideos : null;
      /* 用缓存里的视频对象来补被跳过的页；只有 bvid 时退化成只有 bvid 的最小对象（SW 传的是完整缓存对象） */
      const cachedFull = cached.map((b, i) => {
        const o = cachedObjs && cachedObjs[i];
        return (o && o.bvid === b) ? o : { id: b, aid: b, bvid: b, title: '', cover: '', upper_name: '', duration: 0 };
      });
      const known = new Set(cached);
      const cacheIndex = new Map();
      cached.forEach((bvid, i) => { if (!cacheIndex.has(bvid)) cacheIndex.set(bvid, i); });
      const pageSize = 20;
      const collected = new Map();            // 页号 → 该页视频（最后按页号排序拼回，保证顺序）
      const fetchedPages = [];
      const skippedPages = [];
      let lastTotal = null;
      let interrupted = false;
      const doneCount = () => { let n = 0; collected.forEach((v) => { n += v.length; }); return n; };
      const progress = () => { if (onProgress) onProgress(doneCount(), lastTotal != null ? lastTotal : doneCount()); };
      let pageFetchedOnce = false;
      const fetchAndCollect = async (pageNo) => {
        /* 后台自动更新按「每 10 秒取一页」节流：第 2 页起，每次请求前一页先等 pageDelayMs（交互式更新默认 0 不等待） */
        if (pageFetchedOnce && pageDelayMs > 0) await W.sleep(pageDelayMs);
        pageFetchedOnce = true;
        const r = await this.getFavVideosPage(mediaId, pageNo, pageSize);
        lastTotal = r.total != null ? r.total : lastTotal;
        collected.set(pageNo, r.videos || []);
        fetchedPages.push(pageNo);
        return r;
      };
      /* ---- 第一页 ---- */
      if (stopFlag && stopFlag.stop) return { videos: [], early: false, interrupted: true, total: null, limited: false, fetchedPages: [], skippedPages: [] };
      const first = await fetchAndCollect(1);
      progress();
      const firstVideos = first.videos || [];
      const firstAllKnown = firstVideos.length > 0 && firstVideos.every((v) => known.has(v.bvid));
      const totalEqCache = first.total != null && Number(first.total) === cached.length;
      if (firstAllKnown && totalEqCache) {
        /* 第一页全是已获取视频 + 总数与缓存相等 → 不获取后面的页 */
        return { videos: firstVideos.slice(), early: true, interrupted: false, total: first.total, limited: false, fetchedPages, skippedPages };
      }
      if (!first.hasMore || !firstVideos.length) {
        return { videos: firstVideos.slice(), early: false, interrupted: false, total: first.total, limited: false, fetchedPages, skippedPages };
      }
      /* ---- 后面的页：隔 skip 页取一整页 ---- */
      let lastFetched = 1;
      let skip = cached.length ? 1 : 0;        // 第一页不满足「不获取」→ 先隔 1 页
      let lastHasMore = !!first.hasMore;
      let align = null;                       // 最近一次与缓存对上时的对齐：cache 下标 = align + serverIndex
      while (lastHasMore) {
        if (stopFlag && stopFlag.stop) { interrupted = true; break; }
        const gapPages = skip;
        const nextPage = lastFetched + 1 + gapPages;
        const totalPages = lastTotal != null ? Math.ceil(Number(lastTotal) / pageSize) : Infinity;
        if (nextPage > totalPages) break;      // 已跳过最后一页
        const r = await fetchAndCollect(nextPage);
        progress();
        const pv = r.videos || [];
        let match = pv.length > 0;
        if (match) { for (const v of pv) { if (!known.has(v.bvid)) { match = false; break; } } }
        let firstIdx = -1;
        if (match) {
          firstIdx = cacheIndex.has(pv[0].bvid) ? cacheIndex.get(pv[0].bvid) : -1;
          const gapCount = gapPages * pageSize;
          if (firstIdx < gapCount) match = false;
          else if (gapCount > 0) {
            /* 两页之间要跳过的 gap 页，在缓存里必须正好有 gapCount 个视频可补 */
            const gapSlice = cached.slice(firstIdx - gapCount, firstIdx);
            if (gapSlice.length !== gapCount) match = false;
          }
        }
        if (match) {
          const gapStart = firstIdx - gapPages * pageSize;
          for (let g = 1; g <= gapPages; g++) {
            const p = lastFetched + g;
            collected.set(p, cachedFull.slice(gapStart + (g - 1) * pageSize, gapStart + g * pageSize));
            skippedPages.push(p);
          }
          align = firstIdx - (nextPage - 1) * pageSize;
          progress();
          skip = gapPages + 1;                  // 以后跳过的页数 +1
        } else {
          /* 与缓存对不上：把这次跳过的所有页都补请求回来，以后跳过的页数 -1 */
          for (let g = 1; g <= gapPages; g++) {
            if (stopFlag && stopFlag.stop) { interrupted = true; break; }
            await fetchAndCollect(lastFetched + g);
            progress();
          }
          if (interrupted) break;
          skip = Math.max(0, gapPages - 1);
        }
        lastFetched = nextPage;
        lastHasMore = !!r.hasMore;
      }
      /* 跳过头了 / 还没到最后一页：已对齐过 → 剩余页直接用缓存补齐（不请求）；没对齐过 → 剩余页补请求回来 */
      if (!interrupted && lastTotal != null) {
        const totalPages = Math.ceil(Number(lastTotal) / pageSize);
        if (lastFetched < totalPages) {
          if (align != null) {
            for (let p = lastFetched + 1; p <= totalPages; p++) {
              const start = align + (p - 1) * pageSize;
              if (start < 0) break;
              const sl = cachedFull.slice(start, start + pageSize);
              if (!sl.length) break;
              collected.set(p, sl);
              skippedPages.push(p);
            }
          } else {
            for (let p = lastFetched + 1; p <= totalPages; p++) {
              if (stopFlag && stopFlag.stop) { interrupted = true; break; }
              const r2 = await fetchAndCollect(p);
              progress();
              if (!r2.hasMore) break;
            }
          }
          progress();
        }
      }
      const videos = [];
      [...collected.keys()].sort((a, b) => a - b).forEach((p) => { videos.push(...collected.get(p)); });
      return { videos, early: false, interrupted, total: lastTotal, limited: false, fetchedPages, skippedPages };
    }

    /* ---------- 标签 ---------- */
    async getVideoTags(bvid) {
      const data = await this.request('GET', '/x/tag/archive/tags', { params: { bvid } });
      return (data || []).map((t) => t.tag_name || '').filter(Boolean);
    }

    async getVideosTagsBatch(videos, existing, onProgress, stopFlag, concurrency = 3) {
      const result = Object.assign({}, existing || {});
      const pending = videos.filter((v) => v.bvid && !(v.bvid in result)).map((v) => v.bvid);
      const total = pending.length;
      let done = 0, consecutive = 0, interrupted = false, errorMsg = null;
      let idx = 0;
      const worker = async () => {
        while (true) {
          if (interrupted || (stopFlag && stopFlag.stop)) { interrupted = true; return; }
          const bvid = pending[idx++];
          if (!bvid) return;
          try {
            result[bvid] = await this.getVideoTags(bvid);
            consecutive = 0;
          } catch (e) {
            consecutive += 1;
            result[bvid] = [];
            if (consecutive >= 3) {
              interrupted = true; errorMsg = '连续请求失败，可能触发风控：' + e.message;
              done += 1;
              if (onProgress) onProgress(done, total);
              return;
            }
            await W.sleep(600);
            try { result[bvid] = await this.getVideoTags(bvid); consecutive = 0; }
            catch (e2) { result[bvid] = []; }
          }
          done += 1;
          if (onProgress) onProgress(done, total);
        }
      };
      const workers = Array.from({ length: Math.max(1, Math.min(concurrency, pending.length)) }, () => worker());
      await Promise.all(workers);
      return { tags: result, interrupted, errorMsg };
    }

    /* ---------- 收藏夹写操作 ---------- */
    _form(extra) {
      return Object.assign({ csrf: this.session.csrf, platform: 'web' }, extra);
    }

    async moveVideos(srcMediaId, tarMediaId, resources) {
      await this.ensureLogin();
      const resStr = resources.map((r) => `${r.id}:${r.type || 2}`).join(',');
      await this.request('POST', '/x/v3/fav/resource/move', {
        form: this._form({ src_media_id: srcMediaId, tar_media_id: tarMediaId, mid: this.session.mid, resources: resStr }),
        referer: `https://space.bilibili.com/${this.session.mid}/favlist?fid=${srcMediaId}`,
      });
      return resources.length;
    }

    async copyVideos(srcMediaId, tarMediaId, resources) {
      await this.ensureLogin();
      const resStr = resources.map((r) => `${r.id}:${r.type || 2}`).join(',');
      await this.request('POST', '/x/v3/fav/resource/copy', {
        form: this._form({ src_media_id: srcMediaId, tar_media_id: tarMediaId, mid: this.session.mid, resources: resStr }),
        referer: `https://space.bilibili.com/${this.session.mid}/favlist?fid=${srcMediaId}`,
      });
      return resources.length;
    }

    async cancelFav(mediaId, resources) {
      await this.ensureLogin();
      const resStr = resources.map((r) => `${r.id}:${r.type || 2}`).join(',');
      await this.request('POST', '/x/v3/fav/resource/batch-del', {
        form: this._form({ resources: resStr, media_id: mediaId }),
        referer: `https://space.bilibili.com/${this.session.mid}/favlist?fid=${mediaId}`,
      });
      return resources.length;
    }

    /* 清空某个收藏夹里的全部失效内容（B 站官方「清理失效视频」接口，删除后不可恢复） */
    async cleanFavFolder(mediaId) {
      await this.ensureLogin();
      await this.request('POST', '/x/v3/fav/resource/clean', {
        form: this._form({ media_id: mediaId }),
        referer: `https://space.bilibili.com/${this.session.mid}/favlist?fid=${mediaId}`,
      });
      return true;
    }

    async addToToview(aids) {
      await this.ensureLogin();
      let success = 0; const failed = []; const failedAids = [];
      for (const aid of aids) {
        try {
          await this.request('POST', '/x/v2/history/toview/add', {
            form: this._form({ aid }),
            referer: 'https://www.bilibili.com/',
          });
          success += 1;
        } catch (e) { failed.push(`aid=${aid}: ${e.message}`); failedAids.push(aid); }
        await W.sleep(300);
      }
      return { success, failed, failedAids };
    }

    /* 稍后再看列表（接口一次返回全部，按添加顺序；上限 100 条） */
    async getToviewList() {
      await this.ensureLogin();
      const data = await this.request('GET', '/x/v2/history/toview', { referer: 'https://www.bilibili.com/' });
      const raw = (data && Array.isArray(data.list)) ? data.list : [];
      const list = raw.map((v) => ({
        id: v.aid, aid: v.aid, bvid: v.bvid || '', title: v.title || '',
        cover: v.pic || '', duration: v.duration || 0,
        upper_name: (v.owner && v.owner.name) || '',
      }));
      return { count: Number(data && data.count) || list.length, list };
    }

    /* 从稍后再看删除（接口一次只收一个 aid，这里顺序删并留间隔） */
    async removeFromToview(aids) {
      await this.ensureLogin();
      let success = 0; const failed = [];
      for (const aid of aids) {
        try {
          await this.request('POST', '/x/v2/history/toview/del', {
            form: this._form({ aid }), referer: 'https://www.bilibili.com/',
          });
          success += 1;
        } catch (e) { failed.push(`aid=${aid}: ${e.message}`); }
        await W.sleep(200);
      }
      return { success, failed };
    }

    /* ---------- 关注 / 取关 ---------- */
    async getFollowings(vmid, page = 1, pageSize = 50) {
      await this.ensureLogin();
      const data = await this.request('GET', '/x/relation/followings', {
        params: { vmid, pn: page, ps: pageSize, order: 'desc', order_type: 'attention' },
      });
      return {
        list: (data.list || []).map((item) => ({
          mid: item.mid, uname: item.uname, face: item.face, sign: item.sign || '',
        })),
        total: data.total || 0,
      };
    }

    async unfollow(mid) {
      await this.ensureLogin();
      await this.request('POST', '/x/relation/modify', {
        form: this._form({ fid: mid, act: 2 }),
      });
      return true;
    }

    /* 取 UP 主基础信息（名字 + 头像）。
       注意：/x/space/acc/info 在新版 B 站需要 wbi 签名，否则常返回 -400/-412。
       改用 /x/web-interface/card（只要 mid，无需签名，返回 card.name / card.face）。 */
    async getUpInfo(uid) {
      try {
        const data = await this.request('GET', '/x/web-interface/card', { params: { mid: uid } });
        const card = data.card || data || {};
        return { uid, name: card.name || '', face: card.face || '' };
      } catch (e) {
        /* 兜底：老接口 */
        try {
          const data = await this.request('GET', '/x/space/acc/info', { params: { mid: uid } });
          return { uid, name: data.name || '', face: data.face || '' };
        } catch (e2) {
          return { uid, name: '', face: '' };
        }
      }
    }

    /* ---------- UP 主视频流 / 合集 ---------- */
    async getUpVideos(uid, page = 1, pageSize = 50) {
      await this.ensureLogin();
      const data = await this.request('GET', '/x/space/wbi/arc/search', {
        params: { mid: uid, ps: pageSize, pn: page, order: 'pubdate', platform: 'web', web_location: '1550101', tid: 0 },
        wbi: true,
      });
      return (data.list && data.list.vlist) || [];
    }

    /* 查单个视频的充电 / 抢先看状态（「待免费队列」复查用）。
       详情接口的 is_upower_exclusive = 是否仍为充电专属稿；
       抢先看视频在免费期结束后会变成普通视频（该字段变 false）。
       is_upower_play 只表示当前账号有没有播放权，不能当「已免费」用。 */
    async getVideoChargeState(bvid) {
      const data = await this.request('GET', '/x/web-interface/view', { params: { bvid } });
      return {
        bvid: data.bvid || bvid,
        aid: data.aid || null,
        title: data.title || '',
        isUpowerExclusive: !!(data.is_upower_exclusive || data.is_upower_exclusive_with_qa),
        isUpowerPlay: !!data.is_upower_play,
        isUpowerPreview: !!data.is_upower_preview,
        pubdate: data.pubdate || 0,
      };
    }

    /* 取合集视频。
       注意：B 站的 seasons_archives_list 接口其实**只需要 season_id**，
       mid 传不传、传 0 都能正常返回（已实测）。所以 mid 做成可选，
       用户可以只填 season_id 订阅合集，不用先查 UP 主 UID。 */
    async getCollectionVideos(mid, seasonId, latest = true, pageSize = 30) {
      const url = '/x/polymer/web-space/seasons_archives_list';
      const fetchPage = (pn) => {
        const params = { season_id: seasonId, page_num: pn, page_size: pageSize };
        if (mid) params.mid = mid;
        return this.request('GET', url, { params });
      };
      const first = await fetchPage(1);
      const total = (first.page && first.page.total) || 0;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      let archives;
      if (latest) {
        const last = await fetchPage(totalPages);
        archives = last.archives || [];
        if (archives.length < pageSize && totalPages > 1) {
          const prev = await fetchPage(totalPages - 1);
          archives = (prev.archives || []).concat(archives);
        }
      } else {
        archives = first.archives || [];
      }
      return archives.map((a) => ({
        aid: a.aid, bvid: a.bvid || '', title: a.title || '', created: a.pubdate || 0,
        duration: a.duration || 0, upper: a.author || '',
        /* 该接口不返回 UP 主信息；有 mid 就带上，没有就留空由上层兜底 */
        upperMid: a.mid || mid || null,
        /* 归档接口目前不带充电字段，但有的版本 / 系列可能带，顺手保留下来 */
        ...(a.elec_arc_type != null ? { elec_arc_type: a.elec_arc_type } : {}),
        ...(a.elec_arc_badge ? { elec_arc_badge: a.elec_arc_badge } : {}),
        ...(a.is_charging_arc ? { is_charging_arc: true } : {}),
        ...(a.is_upower_exclusive ? { is_upower_exclusive: true } : {}),
      }));
    }

    /* 取合集元信息（名称等）。同样只需要 season_id。 */
    async getSeasonMeta(mid, seasonId) {
      const url = '/x/polymer/web-space/seasons_archives_list';
      const params = { season_id: seasonId, page_num: 1, page_size: 1 };
      if (mid) params.mid = mid;
      const r = await this.request('GET', url, { params });
      return (r.meta && (r.meta.name || r.meta.title))
        || r.name || r.title
        || (r.list && (r.list.name || r.list.title))
        || (r.archives && r.archives[0] && r.archives[0].season_title)
        || '';
    }

    /* 取某个 UP 主的合集 / 系列列表（用于「选择 UP 主查看他的合集」）。
       返回统一结构，season_id 与 series_id 区分开。
       注意：这个接口必须带 referer（指向 UP 主空间），否则会被拒。 */
    async getUpSeasons(mid, page = 1, pageSize = 20) {
      await this.ensureLogin();
      /* 该接口 page_size 上限 20：传 30/50/100 会返回 -400「请求错误」 */
      const size = Math.min(20, Math.max(1, Number(pageSize) || 20));
      const r = await this.request('GET', '/x/polymer/web-space/seasons_series_list', {
        params: { mid, page_num: page, page_size: size },
        referer: `https://space.bilibili.com/${mid}/channel/collection`,
      });
      const lists = (r.items_lists) || {};
      const seasons = (lists.seasons_list || []).map((s) => ({
        type: 'season',
        id: (s.meta && s.meta.season_id) || s.id,
        title: (s.meta && (s.meta.name || s.meta.title)) || '',
        total: (s.meta && s.meta.total) || 0,
        cover: (s.meta && s.meta.cover) || '',
        mid,
      }));
      const series = (lists.series_list || []).map((s) => ({
        type: 'series',
        id: (s.meta && s.meta.series_id) || s.id,
        title: (s.meta && (s.meta.name || s.meta.title)) || '',
        total: (s.meta && s.meta.total) || 0,
        cover: (s.meta && s.meta.cover) || '',
        mid,
      }));
      return seasons.concat(series);
    }

    /* ---------- 播放直链（原地换片用） ---------- */
    /* 取稿件分P列表，用于拿 cid */
    async getVideoPages(bvid) {
      const data = await this.request('GET', '/x/player/pagelist', { params: { bvid } });
      const list = Array.isArray(data) ? data : [];
      return list.map((p) => ({ cid: p.cid, page: p.page, part: p.part || '', duration: p.duration || 0 }));
    }

    /* 取整段 mp4 直链（fnval=1 → durl），可直接交给 <video> 播放；仅 DASH 的稿件会失败
       注意：B 站会把长视频切成多个 mp4 段，必须全部返回，否则后半段无法播放/拖动 */
    async getDirectPlay(bvid, cid) {
      await this.getNav();
      const referer = 'https://www.bilibili.com/video/' + bvid;
      let lastErr = null;
      const qualities = [80, 64, 32, 16];
      for (const qn of qualities) {
        try {
          const data = await this.request('GET', '/x/player/wbi/playurl', {
            params: { bvid, cid, qn, fnval: 1, fnver: 0, fourk: 1 },
            wbi: true, referer,
          });
          const durl = data && data.durl;
          if (Array.isArray(durl) && durl.length) {
            const segments = durl.map((d) => ({
              url: d.url || '',
              dur: (d.length || d.timelength || 0) / 1000,
              size: d.size || 0,
            }));
            if (segments.some((s) => !s.url)) throw new Error('直链不完整，暂不支持原地换片');
            return { segments, quality: data.quality || qn, segCount: segments.length };
          }
          lastErr = new Error('该稿件未提供可直链播放的整段 mp4');
        } catch (e) { lastErr = e; }
        await W.sleep(150);
      }
      throw lastErr || new Error('获取播放直链失败');
    }

    /* 稿件基础信息（原地换片后用于替换页面标题 / UP 名） */
    async getVideoMeta(bvid) {
      const d = await this.request('GET', '/x/web-interface/view', { params: { bvid } });
      return {
        bvid,
        aid: d.aid || null,
        cid: d.cid || null,
        title: d.title || '',
        upper: (d.owner && d.owner.name) || '',
        upperMid: (d.owner && d.owner.mid) || null,
        pic: d.pic || '',
        duration: d.duration || 0,
        desc: d.desc || '',
        view: (d.stat && d.stat.view) || 0,
        danmaku: (d.stat && d.stat.danmaku) || 0,
        pubdate: d.pubdate || 0,
        pageCount: (d.pages || []).length,
      };
    }

    async addToFavorite(aid, folderId) {
      await this.ensureLogin();
      await this.request('POST', '/x/v3/fav/resource/deal', {
        form: this._form({ rid: aid, type: 2, add_media_ids: folderId, resources: `${aid}:2` }),
      });
      return true;
    }

    async addToWatchLater(aid) {
      await this.ensureLogin();
      await this.request('POST', '/x/v2/history/toview/add', {
        form: this._form({ aid }), referer: 'https://www.bilibili.com/',
      });
      return true;
    }
  }

  global.Bili = new BiliAPI();
})(typeof globalThis !== 'undefined' ? globalThis : this);
