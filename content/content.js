/* content/content.js —— B 站页面右侧「播放队列」面板：收藏夹队列、自动连播、循环、看完删除、可拖拽、夜间模式 */
(function () {
  'use strict';

  /* 由 manifest 按顺序注入：shared/wbi.js → shared/storage.js → shared/bili-api.js */
  const W = globalThis.BiliWbi;
  const escapeHtml = W.escapeHtml;
  const fmtDuration = W.fmtDuration;

  const MAX_QUEUE = 500;

  /* ==================== 状态 ==================== */
  const state = {
    panelOpen: true,
    autoPlay: true,
    loop: false,
    theme: 'auto',
    autoDelete: false,
    softSwitch: true,    // 原地换片：优先让播放器自己换稿，失败再整页跳转
    panelPos: null,
    tabTop: null,
    pendingDelete: null,
    favId: null,
    favTitle: '',
    favFolders: [],
    queue: [],
    index: -1,
    mid: null,
    userName: '',
    loadCount: 100,      // 每批加载数量（可在设置页调整）
    nextPage: 1,         // 下一批起始页码
    hasMore: false,      // 收藏夹是否还有未加载视频
    total: 0,            // 收藏夹视频总数
  };

  let isNavigating = false;
  let processingEnd = false;
  let softSwitching = false;
  let softUrl = null, softGuardCount = 0, srcGuard = null, softGuardTimer = null, softFailStreak = 0;
  let softPlayingBvid = null;   // 原地换片后真正在播的稿件（地址栏仍是旧稿）
  let lastEndedKey = '';        // 防 timeupdate/ended 双触发重复跳转
  let switchingTo = null;       // 正在切换到哪个 bvid（换片在途时 <video> 里仍是旧稿件）
  let switchStartedAt = 0;      // 本次切换开始时间（用于切换锁超时兜底）
  let lastSourceChangeAt = 0;   // 最近一次换源时间（换源后 1.5s 内不判定播完）
  let rootEl = null;
  let panelEl = null, listEl = null, selEl = null, statusEl = null;
  let autoplayEl = null, loopEl = null, tabEl = null, footerEl = null, themeBtn = null, autoDelEl = null, dragBarEl = null;
  let watchTimer = null, hookedVideo = null;
  let themeObserver = null;

  const THEME_LABEL = { auto: '◐ 自动', dark: '🌙 夜间', light: '☀️ 白天' };

  function currentBvid() {
    const m = location.pathname.match(/^\/video\/(BV[\w]+)/);
    return m ? m[1] : null;
  }

  /* 地址栏 bvid 在原地换片后仍是旧稿，真正在播的以 softPlayingBvid 为准 */
  function activeBvid() { return softPlayingBvid || currentBvid(); }

  function setStatus(msg) { if (statusEl) statusEl.textContent = msg || ''; }

  /* ==================== 持久化 ==================== */
  async function saveState() {
    try {
      await Store.setPlayerState({
        panelOpen: state.panelOpen, autoPlay: state.autoPlay, loop: state.loop,
        theme: state.theme, autoDelete: state.autoDelete, softSwitch: state.softSwitch,
        panelPos: state.panelPos,
        tabTop: state.tabTop, pendingDelete: state.pendingDelete, favId: state.favId,
        favTitle: state.favTitle, loadCount: state.loadCount,
        queue: state.queue.slice(0, MAX_QUEUE), index: state.index,
      });
    } catch (e) { /* 配额等错误忽略 */ }
  }

  /* 插件网页（popup）里改了设置后，已打开的 B 站页面实时跟随，无需刷新 */
  function watchPlayerState() {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes || !changes.bs_player_state) return;
      const nv = changes.bs_player_state.newValue || {};
      if (typeof nv.softSwitch === 'boolean' && nv.softSwitch !== state.softSwitch) {
        state.softSwitch = nv.softSwitch;
        softFailStreak = 0;
        setStatus(state.softSwitch ? '原地换片已开启' : '原地换片已关闭，切换时整页跳转');
        setTimeout(() => setStatus(''), 1800);
      }
      if (typeof nv.loadCount === 'number' && nv.loadCount !== state.loadCount) {
        state.loadCount = Math.min(500, Math.max(10, nv.loadCount));
      }
    });
  }

  async function loadState() {
    const s = await Store.getPlayerState();
    if (s) {
      if (typeof s.panelOpen === 'boolean') state.panelOpen = s.panelOpen;
      if (typeof s.autoPlay === 'boolean') state.autoPlay = s.autoPlay;
      state.loop = !!s.loop;
      if (['dark', 'light', 'auto'].includes(s.theme)) state.theme = s.theme;
      if (typeof s.autoDelete === 'boolean') state.autoDelete = s.autoDelete;
      if (typeof s.softSwitch === 'boolean') state.softSwitch = s.softSwitch;
      if (typeof s.loadCount === 'number' && s.loadCount >= 10) state.loadCount = Math.min(500, s.loadCount);
      if (s.panelPos && typeof s.panelPos.top === 'number' && typeof s.panelPos.left === 'number') {
        state.panelPos = { top: s.panelPos.top, left: s.panelPos.left,
          height: typeof s.panelPos.height === 'number' ? s.panelPos.height : null };
      }
      if (typeof s.tabTop === 'number') state.tabTop = s.tabTop;
      if (s.pendingDelete && s.pendingDelete.aid) state.pendingDelete = s.pendingDelete;
      state.favId = s.favId || null;
      state.favTitle = s.favTitle || '';
      state.queue = Array.isArray(s.queue) ? s.queue : [];
      state.index = typeof s.index === 'number' ? s.index : -1;
    }
  }

  /* ==================== UI 构建 ==================== */
  function buildPanel() {
    if (document.getElementById('bfp-root')) return;
    const root = document.createElement('div');
    root.id = 'bfp-root';
    rootEl = root;
    root.innerHTML =
      '<div id="bfp-panel">' +
        '<div class="bfp-dragbar" id="bfp-dragbar" title="按住拖动，移动面板位置">≡≡</div>' +
        '<div class="bfp-header">' +
          '<span class="bfp-title">播放队列</span>' +
          '<button class="bfp-icon-btn" id="bfp-theme" title="主题：自动跟随B站 / 夜间 / 白天，点击切换">◐ 自动</button>' +
          '<button class="bfp-icon-btn" id="bfp-collapse" title="收起面板">›</button>' +
        '</div>' +
        '<div class="bfp-opts">' +
          '<label class="bfp-switch" title="视频播完后自动播放下一个"><input type="checkbox" id="bfp-autoplay">连播</label>' +
          '<label class="bfp-switch" title="播完最后一个后回到第一个"><input type="checkbox" id="bfp-loop">循环</label>' +
          '<label class="bfp-switch" title="看完后自动从当前收藏夹删除该视频"><input type="checkbox" id="bfp-autodel">看完删</label>' +
        '</div>' +
        '<div class="bfp-toolbar">' +
          '<select id="bfp-fav-select" title="选择收藏夹"></select>' +
          '<button class="bfp-btn" id="bfp-refresh" title="刷新收藏夹与列表">⟳</button>' +
          '<button class="bfp-btn bfp-btn-primary" id="bfp-play">▶ 连播</button>' +
        '</div>' +
        '<div id="bfp-status"></div>' +
        '<ul id="bfp-list"></ul>' +
        '<div class="bfp-footer" id="bfp-footer"></div>' +
      '</div>' +
      '<div id="bfp-tab" title="展开播放队列">播放队列</div>';

    (document.body || document.documentElement).appendChild(root);

    panelEl = root.querySelector('#bfp-panel');
    listEl = root.querySelector('#bfp-list');
    selEl = root.querySelector('#bfp-fav-select');
    statusEl = root.querySelector('#bfp-status');
    autoplayEl = root.querySelector('#bfp-autoplay');
    loopEl = root.querySelector('#bfp-loop');
    tabEl = root.querySelector('#bfp-tab');
    footerEl = root.querySelector('#bfp-footer');
    themeBtn = root.querySelector('#bfp-theme');
    autoDelEl = root.querySelector('#bfp-autodel');
    dragBarEl = root.querySelector('#bfp-dragbar');

    autoplayEl.checked = state.autoPlay;
    loopEl.checked = state.loop;
    autoDelEl.checked = state.autoDelete;
    setPanelOpen(state.panelOpen);

    autoplayEl.addEventListener('change', () => {
      state.autoPlay = autoplayEl.checked; saveState();
    });
    loopEl.addEventListener('change', () => { state.loop = loopEl.checked; saveState(); });
    autoDelEl.addEventListener('change', () => {
      state.autoDelete = autoDelEl.checked; saveState();
      setStatus(autoDelEl.checked ? '已开启：看完自动删除' : '');
    });
    root.querySelector('#bfp-collapse').addEventListener('click', () => setPanelOpen(false));
    tabEl.addEventListener('click', () => setPanelOpen(true));
    themeBtn.addEventListener('click', () => {
      const order = ['auto', 'dark', 'light'];
      state.theme = order[(order.indexOf(state.theme) + 1) % order.length];
      applyTheme(); saveState();
    });

    applyTheme();
    observePageTheme();
    ensurePanelPos();
    applyPanelPos();
    if (state.tabTop != null && tabEl) tabEl.style.top = state.tabTop + 'px';
    bindDrag(); bindTabDrag();
    selEl.addEventListener('change', onFavChange);
    root.querySelector('#bfp-refresh').addEventListener('click', onRefresh);
    root.querySelector('#bfp-play').addEventListener('click', onPlay);
  }

  /* ===== 主题 ===== */
  function isPageDark() {
    if (document.documentElement.classList.contains('dark')) return true;
    if (document.body && document.body.classList.contains('dark')) return true;
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return true;
    return false;
  }
  function applyTheme() {
    const dark = state.theme === 'dark' ? true : (state.theme === 'light' ? false : isPageDark());
    if (themeBtn) themeBtn.textContent = THEME_LABEL[state.theme] || '◐ 自动';
    if (rootEl) rootEl.classList.toggle('bfp-dark', dark);
  }
  function observePageTheme() {
    if (themeObserver) return;
    themeObserver = new MutationObserver(() => { if (state.theme === 'auto') applyTheme(); });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    if (document.body) themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  /* ===== 定位与拖动 ===== */
  function ensurePanelPos() {
    if (!state.panelPos) {
      state.panelPos = { top: 72, left: window.innerWidth - 340 - 12, height: window.innerHeight - 84 };
    }
    if (!state.panelPos.height) state.panelPos.height = window.innerHeight - state.panelPos.top - 12;
  }
  function applyPanelPos() {
    if (!panelEl || !state.panelPos) return;
    const p = state.panelPos;
    panelEl.style.top = p.top + 'px'; panelEl.style.left = p.left + 'px';
    panelEl.style.right = 'auto'; panelEl.style.bottom = 'auto';
    if (p.height) panelEl.style.height = p.height + 'px';
  }
  function bindDrag() {
    if (!dragBarEl || !panelEl) return;
    dragBarEl.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY;
      const rect = panelEl.getBoundingClientRect();
      const origLeft = rect.left, origTop = rect.top, height = rect.height;
      const onMove = (ev) => {
        const maxLeft = window.innerWidth - rect.width;
        const maxTop = window.innerHeight - 32;
        const left = Math.min(Math.max(origLeft + (ev.clientX - startX), 0), maxLeft);
        const top = Math.min(Math.max(origTop + (ev.clientY - startY), 0), maxTop);
        panelEl.style.left = left + 'px'; panelEl.style.top = top + 'px';
        state.panelPos = { top, left, height };
      };
      const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); saveState(); };
      document.addEventListener('mousemove', onMove); document.addEventListener('mouseup', onUp);
    });
  }
  function bindTabDrag() {
    if (!tabEl) return;
    tabEl.addEventListener('mousedown', (e) => {
      if (state.panelOpen) return;
      e.preventDefault();
      const startY = e.clientY, origTop = tabEl.getBoundingClientRect().top;
      const onMove = (ev) => {
        const maxTop = window.innerHeight - tabEl.offsetHeight;
        const top = Math.min(Math.max(origTop + (ev.clientY - startY), 0), maxTop);
        tabEl.style.top = top + 'px'; state.tabTop = top;
      };
      const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); saveState(); };
      document.addEventListener('mousemove', onMove); document.addEventListener('mouseup', onUp);
    });
  }
  function setPanelOpen(open) {
    state.panelOpen = open;
    if (panelEl) { panelEl.style.display = open ? 'flex' : 'none'; if (open) applyPanelPos(); }
    if (tabEl) { tabEl.style.display = open ? 'none' : 'block'; if (!open && state.tabTop != null) tabEl.style.top = state.tabTop + 'px'; }
    saveState();
  }

  function renderFavSelector() {
    let html = '<option value="">选择收藏夹…</option>';
    html += state.favFolders.map((f) =>
      `<option value="${f.fid}"${f.fid === state.favId ? ' selected' : ''}>${escapeHtml(f.title)}（${f.media_count}）</option>`
    ).join('');
    selEl.innerHTML = html;
  }

  function updateFooter() {
    if (!footerEl) return;
    footerEl.textContent = '';
    if (state.queue.length) {
      const countText = state.total > state.queue.length
        ? `已加载 ${state.queue.length} / ${state.total} 个视频`
        : `共 ${state.queue.length} 个视频`;
      const label = document.createElement('span');
      label.textContent = state.favTitle ? state.favTitle + ' · ' + countText : countText;
      footerEl.appendChild(label);
    }
    // 「加载更多」常驻显示：是否还有下一页交给加载逻辑判断并给出提示
    const moreBtn = document.createElement('button');
    moreBtn.className = 'bfp-btn bfp-btn-primary';
    moreBtn.textContent = '加载更多';
    moreBtn.title = '从收藏夹继续加载下一批视频';
    moreBtn.addEventListener('click', loadMore);
    footerEl.appendChild(moreBtn);
  }

  function removeListItem(item) {
    if (!listEl || !item) return;
    let li = item.bvid && listEl.querySelector(`.bfp-item[data-bvid="${item.bvid}"]`);
    if (!li && item.aid) li = listEl.querySelector(`.bfp-item[data-aid="${item.aid}"]`);
    if (li) li.remove();
  }

  function renderQueue() {
    if (!listEl) return;
    if (footerEl) footerEl.textContent = '';
    if (!state.queue.length) {
      listEl.innerHTML = '';
      updateFooter();
      setStatus(state.favId ? '该收藏夹暂无视频' : '请先选择收藏夹');
      return;
    }
    setStatus('');
    updateFooter();

    const existing = Array.from(listEl.children);
    const sameOrder = existing.length === state.queue.length && existing.every((li, i) => {
      const it = state.queue[i];
      return li.dataset.bvid === (it.bvid || '') && li.dataset.aid === (it.aid ?? '');
    });
    if (sameOrder) {
      existing.forEach((li, i) => li.classList.toggle('bfp-current', i === state.index));
    } else {
    listEl.innerHTML = '';
    const frag = document.createDocumentFragment();
    state.queue.forEach((item, i) => {
      const li = document.createElement('li');
      li.className = 'bfp-item' + (i === state.index ? ' bfp-current' : '');
      li.setAttribute('data-index', i);
      if (item.bvid) li.setAttribute('data-bvid', item.bvid);
      if (item.aid) li.setAttribute('data-aid', item.aid);

      const coverBox = document.createElement('div');
      coverBox.className = 'bfp-cover';
      if (item.cover) {
        const img = document.createElement('img');
        img.loading = 'lazy'; img.src = item.cover; img.alt = '';
        img.addEventListener('error', () => { img.style.visibility = 'hidden'; });
        coverBox.appendChild(img);
      } else {
        const empty = document.createElement('div');
        empty.className = 'bfp-cover-empty'; empty.textContent = '无图';
        coverBox.appendChild(empty);
      }
      if (item.duration) {
        const dur = document.createElement('span');
        dur.className = 'bfp-dur'; dur.textContent = fmtDuration(item.duration);
        coverBox.appendChild(dur);
      }
      const info = document.createElement('div');
      info.className = 'bfp-info';
      const name = document.createElement('div'); name.className = 'bfp-name'; name.textContent = item.title;
      const upper = document.createElement('div'); upper.className = 'bfp-upper'; upper.textContent = item.upper;
      info.appendChild(name); info.appendChild(upper);

      const del = document.createElement('button');
      del.className = 'bfp-del'; del.title = '从当前收藏夹删除'; del.textContent = '×';
      del.addEventListener('click', (ev) => { ev.stopPropagation(); removeItem(item); });

      li.appendChild(coverBox); li.appendChild(info); li.appendChild(del);
      /* 用 data-index 而不是闭包 i：列表一旦被就地复用/重排，闭包索引会指向错的视频，
         表现就是「点 A 结果播了 B / 点一个跳到下一个」。 */
      li.addEventListener('click', () => {
        /* 优先按 bvid 定位（索引可能因删除/重排而漂移） */
        if (li.dataset.bvid) { jumpTo({ bvid: li.dataset.bvid }); return; }
        const idx = Number(li.getAttribute('data-index'));
        jumpTo(Number.isFinite(idx) ? idx : i);
      });
      frag.appendChild(li);
    });
    listEl.appendChild(frag);
    }
    const cur = listEl.querySelector('.bfp-current');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }

  /* ==================== 行为 ==================== */
  async function fetchBatch(fid, startPage, limit) {
    const out = [];
    let page = startPage, hasMore = true, total = 0;
    while (out.length < limit && hasMore) {
      const r = await Bili.getFavVideosPage(fid, page, 20);
      total = r.total || total;
      out.push(...r.videos);
      hasMore = !!r.hasMore && r.videos.length > 0;
      page += 1;
      if (hasMore && out.length < limit) await W.sleep(300);
    }
    return {
      videos: out.map((v) => ({ aid: v.id, bvid: v.bvid, title: v.title, cover: v.cover, duration: v.duration, upper: v.upper_name })),
      nextPage: page, hasMore, total,
    };
  }

  async function loadFavMedia(fid, append = false) {
    const limit = Math.max(10, Math.min(500, state.loadCount || 100));
    const startPage = append ? state.nextPage : 1;
    const r = await fetchBatch(fid, startPage, limit);
    state.nextPage = r.nextPage;
    state.hasMore = r.hasMore;
    state.total = r.total;
    return r.videos;
  }

  async function loadMore() {
    if (!state.favId) { setStatus('请先选择收藏夹'); return; }
    if (!state.hasMore) { setStatus('已加载该收藏夹的全部视频'); return; }
    setStatus('正在加载更多…');
    try {
      const more = await loadFavMedia(state.favId, true);
      const exist = new Set(state.queue.map((q) => q.bvid));
      let added = 0;
      more.forEach((v) => { if (v.bvid && !exist.has(v.bvid)) { state.queue.push(v); added += 1; } });
      await saveState();
      renderQueue();
      setStatus(added ? '已加载 ' + added + ' 个视频' : '没有更多视频了');
      setTimeout(() => setStatus(''), 1800);
    } catch (e) { setStatus(e.message); }
  }

  async function onFavChange() {
    const fid = Number(selEl.value);
    if (!fid) return;
    state.favId = fid;
    state.favTitle = (selEl.selectedOptions[0] ? selEl.selectedOptions[0].textContent : '').replace(/（\d+）$/, '');
    setStatus('正在加载收藏夹…');
    try {
      state.queue = await loadFavMedia(fid);
      state.index = state.queue.findIndex((q) => q.bvid === activeBvid());
      await saveState(); renderQueue(); setStatus('');
    } catch (e) { setStatus(e.message); }
  }

  async function onRefresh() {
    setStatus('正在刷新…');
    try {
      await Bili.getNav();
      state.mid = Bili.session.mid; state.userName = Bili.session.uname;
      state.favFolders = await Bili.getFavFolders();
      renderFavSelector();
      if (!state.favId) { setStatus('请选择收藏夹'); return; }
      state.queue = await loadFavMedia(state.favId);
      state.index = state.queue.findIndex((q) => q.bvid === activeBvid());
      await saveState(); renderQueue(); setStatus('');
    } catch (e) { setStatus(e.message); }
  }

  function onPlay() {
    if (!state.queue.length) { setStatus('请先选择收藏夹'); return; }
    let i = state.index;
    if (i < 0 || i >= state.queue.length) i = 0;
    state.autoPlay = true; if (autoplayEl) autoplayEl.checked = true;
    saveState(); jumpTo(i);
  }

  /* ==================== 原地换片 ==================== */

  function videoEl() {
    return document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
  }

  function callBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) { resolve({ success: false, error: chrome.runtime.lastError.message }); return; }
          resolve(r || { success: false, error: '后台无响应' });
        });
      } catch (e) { resolve({ success: false, error: e.message }); }
    });
  }

  function qnLabel(q) {
    if (q >= 116) return '1080P60';
    if (q >= 80) return '1080P';
    if (q >= 64) return '720P';
    if (q >= 32) return '480P';
    return '360P';
  }

  /* B 站播放器可能把 src 重置回 blob(MSE)，这里守 20 秒，最多纠正 3 次；之后交还播放器，避免长期劫持 */
  function startSrcGuard(v) {
    if (srcGuard) srcGuard.disconnect();
    if (softGuardTimer) { clearTimeout(softGuardTimer); softGuardTimer = null; }
    srcGuard = new MutationObserver(() => {
      if (!softUrl) return;
      const cur = v.getAttribute('src') || '';
      if (cur === softUrl) return;
      if (softGuardCount >= 3) return;
      softGuardCount += 1;
      try { v.src = softUrl; v.load(); } catch (e) { return; }
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    });
    srcGuard.observe(v, { attributes: true, attributeFilter: ['src'] });
    softGuardTimer = setTimeout(stopSrcGuard, 20000);
  }

  function stopSrcGuard() {
    if (srcGuard) { srcGuard.disconnect(); srcGuard = null; }
    if (softGuardTimer) { clearTimeout(softGuardTimer); softGuardTimer = null; }
    softUrl = null;
  }

  /* ===== 原地换片后覆盖页面标题 / UP 名 ===== */
  function applyMetaPatch(meta) {
    if (!meta || !meta.title) return;
    const sync = () => {
      const h1 = document.querySelector('h1.video-title');
      if (h1) {
        if (h1.textContent.trim() !== meta.title) h1.textContent = meta.title;
        if (h1.dataset.bfpPatched !== '1') {
          h1.dataset.bfpPatched = '1';
          h1.title = '原地连播中，点击打开该视频的完整页面';
          h1.style.cursor = 'pointer';
          h1.addEventListener('click', (ev) => {
            ev.preventDefault();
            location.href = 'https://www.bilibili.com/video/' + meta.bvid;
          });
        }
      }
      const up = document.querySelector('a.up-name');
      if (up && meta.upper && up.textContent.trim() !== meta.upper) up.textContent = meta.upper;
      if (document.title.indexOf(meta.title) !== 0) document.title = meta.title + '_哔哩哔哩_bilibili';
      renderMetaHint(meta);
    };
    sync();
    // Vue 有概率把标题写回旧稿，短暂跟随几次
    let round = 0;
    const timer = setInterval(() => {
      round += 1;
      sync();
      if (round >= 6) clearInterval(timer);
    }, 700);
  }

  function removeMetaHint() {
    const hint = document.getElementById('bfp-meta-hint');
    if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
  }

  function renderMetaHint(meta) {
    const host = document.querySelector('.video-info-title-inner') || (document.querySelector('h1.video-title') || {}).parentElement;
    if (!host || !host.parentElement) return;
    let hint = document.getElementById('bfp-meta-hint');
    if (!hint) {
      hint = document.createElement('div');
      hint.id = 'bfp-meta-hint';
      hint.className = 'bfp-meta-hint';
      host.parentElement.insertBefore(hint, host.nextSibling);
    }
    const text = '原地连播中 · 标题与 UP 名已切换，播放量/弹幕/评论/点赞收藏仍属于原视频';
    if (hint.dataset.txt !== text + meta.bvid) {
      hint.dataset.txt = text + meta.bvid;
      hint.textContent = text;
      const go = document.createElement('a');
      go.href = 'https://www.bilibili.com/video/' + meta.bvid;
      go.textContent = '打开完整页面';
      hint.appendChild(document.createTextNode(' · '));
      hint.appendChild(go);
      if (rootEl) hint.classList.toggle('bfp-hint-dark', rootEl.classList.contains('bfp-dark'));
    }
  }

  /* ==================== 多段直链 + 自建进度条 ==================== */
  const SEG = { list: [], starts: [], idx: 0, total: 0, realTotal: 0, switching: false };
  let seekEl = null, pgFill = null, pgAvail = null, pgDot = null, pgTip = null, seekBound = false, seeking = false, pendingSeekT = null;

  function segStarts() {
    SEG.starts = [];
    let acc = 0;
    SEG.list.forEach((s) => {
      SEG.starts.push(acc);
      acc += s.dur > 0 ? s.dur : 0;
    });
    SEG.total = acc;
  }

  function segIndexOf(T) {
    let idx = 0;
    for (let i = 0; i < SEG.starts.length; i++) {
      if (T >= SEG.starts[i] - 0.05) idx = i; else break;
    }
    return idx;
  }

  function initSeekBar() {
    if (seekEl && document.body.contains(seekEl)) return;
    const el = document.createElement('div');
    el.id = 'bfp-progress';
    el.innerHTML = '<div class="bfp-pg-track"><div class="bfp-pg-avail"></div><div class="bfp-pg-fill"></div></div>' +
      '<div class="bfp-pg-dot"></div><div class="bfp-pg-tip"></div>';
    document.body.appendChild(el);
    seekEl = el;
    pgAvail = el.querySelector('.bfp-pg-avail');
    pgFill = el.querySelector('.bfp-pg-fill');
    pgDot = el.querySelector('.bfp-pg-dot');
    pgTip = el.querySelector('.bfp-pg-tip');
    if (seekBound) return;
    seekBound = true;
    const timeAt = (clientX) => {
      const r = el.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - r.left) / (r.width || 1)));
      return ratio * SEG.total;
    };
    el.addEventListener('mousedown', (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      seeking = true;
      segSeek(timeAt(ev.clientX));
    });
    el.addEventListener('mousemove', (ev) => {
      if (seeking || !SEG.total) return;
      const r = el.getBoundingClientRect();
      pgTip.style.display = 'block';
      pgTip.textContent = fmtDuration(timeAt(ev.clientX)) + ' / ' + fmtDuration(SEG.total);
      pgTip.style.left = Math.max(0, Math.min(r.width - 80, ev.clientX - r.left - 30)) + 'px';
    });
    el.addEventListener('mouseleave', () => { if (!seeking) pgTip.style.display = 'none'; });
    document.addEventListener('mousemove', (ev) => { if (seeking) segSeek(timeAt(ev.clientX)); });
    document.addEventListener('mouseup', () => {
      if (!seeking) return;
      seeking = false;
      pgTip.style.display = 'none';
    });
  }

  function updateSeekBar() {
    if (!seekEl) return;
    const r = dmRect();
    if (!softPlayingBvid || !SEG.total || !r) { seekEl.style.display = 'none'; return; }
    const fs = document.fullscreenElement;
    if (fs && seekEl.parentNode !== fs) fs.appendChild(seekEl);
    else if (!fs && seekEl.parentNode !== document.body) document.body.appendChild(seekEl);
    seekEl.style.display = 'block';
    seekEl.style.left = (r.left + 8) + 'px';
    seekEl.style.width = Math.max(80, r.width - 16) + 'px';
    seekEl.style.top = (r.bottom - 16) + 'px';
    const v = videoEl();
    const g = (SEG.starts[SEG.idx] || 0) + (v ? (v.currentTime || 0) : 0);
    const denom = Math.max(SEG.total, SEG.realTotal || 0) || 1;
    const ratio = Math.min(1, Math.max(0, g / denom));
    if (pgAvail) pgAvail.style.width = (Math.min(1, SEG.total / denom) * 100).toFixed(2) + '%';
    if (pgFill) pgFill.style.width = (ratio * 100).toFixed(2) + '%';
    if (pgDot) pgDot.style.left = (ratio * 100).toFixed(2) + '%';
  }

  async function segSeek(T) {
    if (!SEG.list.length) return;
    // 直链只覆盖前一段：拖出可播范围时用整页跳转接续到该时间点
    if (SEG.realTotal > SEG.total + 2 && T > SEG.total - 0.6) {
      const tgt = Math.max(0, Math.floor(T));
      setStatus('该视频直链只覆盖前 ' + fmtDuration(SEG.total) + '，已整页跳转到 ' + fmtDuration(tgt));
      location.href = 'https://www.bilibili.com/video/' + (softPlayingBvid || '') + '/?t=' + tgt;
      return;
    }
    T = Math.max(0, Math.min(T, Math.max(0, SEG.total - 0.4)));
    // 段切换中连续拖动：只记最后一次目标，切换完成后补跳
    if (SEG.switching) { pendingSeekT = T; return; }
    const idx = segIndexOf(T);
    const offset = Math.max(0, T - SEG.starts[idx]);
    const v = videoEl();
    if (!v) return;
    if (idx !== SEG.idx) {
      await segLoad(idx, offset);
      if (pendingSeekT != null) {
        const t2 = pendingSeekT;
        pendingSeekT = null;
        segSeek(t2);
      }
    } else {
      try { v.currentTime = offset; } catch (e) { /* ignore */ }
      const p = v.play(); if (p && p.catch) p.catch(() => {});
    }
    updateSeekBar();
  }

  /* 加载第 idx 段并跳到段内 offset 秒 */
  function segLoad(idx, offset) {
    const v = videoEl();
    const seg = SEG.list[idx];
    if (!v || !seg) return Promise.resolve(false);
    SEG.idx = idx;
    lastSourceChangeAt = Date.now();   // 换源时刻，1.5s 内不判定播完
    SEG.switching = true;
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        v.removeEventListener('loadedmetadata', onMeta);
        v.removeEventListener('error', onErr);
        SEG.switching = false;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 12000);
      const onMeta = () => {
        // 段时长以真实 duration 为准（接口 length 有时为 0）
        if (v.duration > 0 && Math.abs((SEG.list[idx].dur || 0) - v.duration) > 0.5) {
          SEG.list[idx].dur = v.duration;
          segStarts();
        }
        if (offset > 0.2) {
          try { v.currentTime = Math.min(offset, Math.max(0, v.duration - 0.3)); } catch (e) { /* ignore */ }
        }
        const p = v.play(); if (p && p.catch) p.catch(() => {});
        finish(true);
      };
      const onErr = () => finish(false);

      v.addEventListener('loadedmetadata', onMeta);
      v.addEventListener('error', onErr);
      softUrl = seg.url;
      softGuardCount = 0;
      try { v.pause(); } catch (e) { /* ignore */ }
      try { v.removeAttribute('crossorigin'); } catch (e) { /* ignore */ }
      try { v.removeAttribute('src'); v.load(); } catch (e) { /* ignore */ }
      v.src = seg.url;
      try { v.load(); } catch (e) { /* ignore */ }
      startSrcGuard(v);
    });
  }

  function applySource(v, segments) {
    SEG.list = Array.isArray(segments) ? segments.slice() : [];
    SEG.idx = 0;
    segStarts();
    return segLoad(0, 0);
  }

  function softSwitch(item) {
    if (!state.softSwitch) return Promise.resolve(false);
    if (softFailStreak >= 3) return Promise.resolve(false);   // 连续失败就别再拖慢切换
    const v = videoEl();
    if (!v || !item || !item.bvid) return Promise.resolve(false);
    softSwitching = true;
    return (async () => {
      try {
        setStatus('正在原地换片…');
        const [r, mres] = await Promise.all([
          callBg({ type: 'video:direct', bvid: item.bvid, aid: item.aid }),
          callBg({ type: 'video:meta', bvid: item.bvid }),
        ]);
        if (!r || !r.success || !r.segments || !r.segments.length) {
          softFailStreak += 1;
          if (r && r.error) console.warn('[播放队列] 原地换片取流失败：', r.error);
          setStatus('');
          return false;
        }
        const meta = (mres && mres.success && mres.meta) ? mres.meta : null;
        SEG.realTotal = meta && meta.duration ? meta.duration : 0;
        const ok = await applySource(v, r.segments);
        if (ok) {
          softFailStreak = 0;
          softPlayingBvid = item.bvid;
          document.body.classList.add('bfp-seek-on');
          initSeekBar();
          updateSeekBar();
          const coverShort = SEG.realTotal > SEG.total + 2;
          setStatus('已原地换片 · ' + qnLabel(r.quality) + (r.segCount > 1 ? ' · ' + r.segCount + ' 段' : '') +
            (coverShort ? '（直链仅覆盖前 ' + fmtDuration(SEG.total) + '）' : '') +
            (r.loggedIn === false ? '（未登录，清晰度受限）' : ''));
          if (meta) applyMetaPatch(meta);
          // 看完删：原地换片不刷新页面，待删项必须在这里就地处理
          if (state.pendingDelete) processPendingDelete();
          return true;
        }
        stopSrcGuard();
        softFailStreak += 1;
        setStatus('');
        return false;
      } catch (e) {
        stopSrcGuard();
        softFailStreak += 1;
        setStatus('');
        return false;
      } finally { softSwitching = false; }
    })();
  }

  /* ==================== B 站自带自动连播的按需接管 ==================== */

  /* 注意：B 站的 continuousPlay 挂在主世界的 __vue__ 上，
     隔离世界读不到（实测 el.__vue__ === undefined），
     所以真正的开关逻辑在 content/inplace-main.js 里，这里只负责触发。

     重要：不能全局关掉 B 站的自动连播！
     它同时服务于 B 站自己的「稍后再看」列表连播，全局关掉会让用户用不了。
     只在「扩展队列正在连播」时临时关闭，停止后恢复。 */
  let biliContTaken = false;

  function takeOverBiliContinuousPlay() {
    if (biliContTaken) return;
    biliContTaken = true;
    try {
      if (window.BFPInplace && window.BFPInplace.killContinuous) {
        window.BFPInplace.killContinuous().catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  function releaseBiliContinuousPlay() {
    if (!biliContTaken) return;
    biliContTaken = false;
    try {
      if (window.BFPInplace && window.BFPInplace.restoreContinuous) {
        window.BFPInplace.restoreContinuous().catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  /* 兜底：只在「扩展队列确实在播」时维持接管状态 */
  function ensureContinuousPlayOff() {
    if (biliContTaken) takeOverBiliContinuousPlay();
  }

  /* 换片后 B 站偶尔会把旧稿件的播放进度带过来（新稿件一上来 currentTime 就是几千秒）。
     修法必须「只在换片那一刻判断一次」，不能持续轮询——
     持续轮询会把「用户正常看了几秒」误判成「继承了旧进度」，导致进度被反复拉回 0，
     表现就是「播放一秒后重新播放」。
     换片返回时媒体可能还没就绪，所以允许一次极短延迟复查（总共最多看 2 次）。 */
  function fixInheritedProgress(bvid, prevTime) {
    let checked = 0;
    const check = () => {
      checked += 1;
      const v = videoEl();
      if (!v) { if (checked < 2) setTimeout(check, 250); return; }
      if (activeBvid() !== bvid) return;
      const ct = v.currentTime || 0;
      const dur = v.duration || 0;
      if (dur <= 0) { if (checked < 2) setTimeout(check, 250); return; }
      /* 只处理「明显是从旧稿件继承来的」：进度远大于 0，且与旧稿进度接近 */
      if (ct > 5 && Math.abs(ct - (prevTime || 0)) < 2) {
        try { v.currentTime = 0; } catch (e) { /* ignore */ }
        console.log('[BFP] 已清除继承的旧进度:', Math.round(ct), 's');
      }
    };
    check();
  }

  /* ==================== 一级：让播放器组件自己换稿（真正的 SPA 软导航） ==================== */

  /* 换稿失败计数：连续 3 次判定为「B 站前端不兼容」，本次会话不再尝试 */
  let nativeFailStreak = 0;
  let nativeBroken = false;
  let nativeProbeCache = null;

  async function nativeProbe() {
    if (!window.BFPInplace) return { ready: false, error: '桥接脚本未加载' };
    if (nativeProbeCache) return nativeProbeCache;
    try { nativeProbeCache = await window.BFPInplace.probe(); }
    catch (e) { nativeProbeCache = { ready: false, error: e.message }; }
    return nativeProbeCache;
  }

  /* 取目标稿件的 aid / cid（switchVideo 必须同时拿到这三个 id）
     —— 这是换片前唯一一个同步等待的网络请求，所以做两级优化：
        ① 队列项自带 aid/cid 时直接返回（收藏夹接口本身带 aid，分P接口带 cid）；
        ② 命中预热缓存直接返回；
        ③ 都没有才发请求，并顺手写入缓存供下次用。 */
  const idCache = new Map();   // bvid -> { aid, cid }
  const idInflight = new Map();

  async function fetchIds(bvid) {
    if (idInflight.has(bvid)) return idInflight.get(bvid);
    const p = (async () => {
      const mres = await callBg({ type: 'video:meta', bvid });
      if (!mres || !mres.success || !mres.meta) throw new Error((mres && mres.error) || '取稿件信息失败');
      const meta = mres.meta;
      let cid = meta.cid;
      if (!cid) {
        const pres = await callBg({ type: 'video:pages', bvid });
        if (pres && pres.success && pres.pages && pres.pages.length) cid = pres.pages[0].cid;
      }
      if (!meta.aid || !cid) throw new Error('目标稿件缺少 aid/cid');
      const v = { aid: meta.aid, cid };
      idCache.set(bvid, v);
      return v;
    })().finally(() => idInflight.delete(bvid));
    idInflight.set(bvid, p);
    return p;
  }

  async function resolveTargetIds(item) {
    if (item.aid && item.cid) return { aid: item.aid, cid: item.cid };
    if (idCache.has(item.bvid)) {
      const c = idCache.get(item.bvid);
      item.aid = c.aid; item.cid = c.cid;
      return c;
    }
    const v = await fetchIds(item.bvid);
    item.aid = v.aid; item.cid = v.cid;
    return v;
  }

  /* 预热：把队列里接下来几条的 aid/cid 提前拉好，点的时候就不用等网络了 */
  let idWarmToken = 0;
  function warmUpIds(fromIndex, count) {
    const token = ++idWarmToken;
    const end = Math.min(state.queue.length, fromIndex + (count || 4));
    (async () => {
      for (let k = fromIndex; k < end; k++) {
        if (token !== idWarmToken) return;         // 队列变了就放弃
        const it = state.queue[k];
        if (!it || !it.bvid || it.cid || idCache.has(it.bvid)) continue;
        try { await fetchIds(it.bvid); } catch (e) { /* 忽略，点击时会重试 */ }
      }
    })();
  }

  async function nativeSwitch(item) {
    if (nativeBroken) return { ok: false, code: 'SKIPPED' };
    /* 探测结果已预热时直接用，省掉一次跨世界往返 */
    const probe = nativeProbeCache || await nativeProbe();
    if (!probe || !probe.ready) {
      nativeBroken = true;
      console.warn('[播放队列] 当前页面不支持原地换片：', probe && probe.error);
      return { ok: false, code: 'NO_SUPPORT' };
    }
    let ids;
    try { ids = await resolveTargetIds(item); }
    catch (e) { return { ok: false, code: 'NO_IDS', detail: e.message }; }

    setStatus('正在原地换片…');
    /* 换片前记下旧稿件的播放位置，用于换片后判断是否被继承 */
    const prevTime = (() => { const v = videoEl(); return v ? (v.currentTime || 0) : 0; })();
    const r = await window.BFPInplace.switchTo({
      bvid: item.bvid, aid: ids.aid, cid: ids.cid, p: 1, timeout: 8000,
    });

    if (r && r.ok) {
      nativeFailStreak = 0;
      softPlayingBvid = null;              // 播放器已接管，地址栏就是真稿件，不再需要覆盖
      stopSrcGuard();
      /* 把二级方案留下的痕迹全部撤掉：自建进度条、DOM 覆盖的标题 */
      SEG.list = []; SEG.starts = []; SEG.total = 0; SEG.realTotal = 0; SEG.idx = 0;
      removeMetaHint();
      setStatus('已原地换片 · ' + (r.elapsed != null ? r.elapsed + 'ms' : 'ok'));
      /* 换片后只校正一次：清掉明显继承自旧稿件的进度（不做持续轮询，避免打断正常播放） */
      fixInheritedProgress(item.bvid, prevTime);
      if (state.pendingDelete) processPendingDelete();
      /* 提前把后续几条的 id 备好 */
      warmUpIds(state.index + 1, 4);
      return r;
    }

    nativeFailStreak += 1;
    if (nativeFailStreak >= 3) nativeBroken = true;
    console.warn('[播放队列] 原地换片失败：', r && r.code, r && r.detail);
    return r || { ok: false, code: 'UNKNOWN' };
  }

  /* ==================== 切换入口：一级 → 二级 → 三级 ==================== */

  /* 支持两种调用：jumpTo(index) 或 jumpTo({ bvid })。
     队列项点击传 bvid，避免索引漂移导致「点 A 播 B」。 */
  function jumpTo(target) {
    let item = null;
    let i = -1;
    /* 队列连播要独占播放器：先关掉 B 站自带的那套连播，否则两套逻辑会抢着跳 */
    takeOverBiliContinuousPlay();
    if (target && typeof target === 'object') {
      i = state.queue.findIndex((q) => q.bvid && q.bvid === target.bvid);
      item = i >= 0 ? state.queue[i] : null;
    } else {
      i = Number(target);
      item = state.queue[i];
    }
    /* 诊断日志：偶发「点 A 播 B」时靠这个还原现场 */
    try {
      console.log('[BFP-jump]', JSON.stringify({
        t: new Date().toISOString().slice(11, 23),
        want: target && typeof target === 'object' ? target.bvid : target,
        resolvedIdx: i,
        resolvedBvid: item && item.bvid,
        playing: activeBvid(),
        stateIndex: state.index,
        queueLen: state.queue.length,
        switchingTo, softSwitching,
        queueHead: state.queue.slice(0, 4).map((q) => q.bvid),
      }));
    } catch (e) { /* ignore */ }
    if (!item) return;
    const bvid = item.bvid;
    const curBvid = activeBvid();
    /* 先判断再改索引：点击的正好是当前在播的稿件时不该动 state.index */
    if (curBvid === bvid) { state.index = i; saveState(); renderQueue(); isNavigating = false; return; }
    /* 已有一次切换在途，直接忽略，避免两次切换互相踩状态 */
    if (switchingTo) {
      /* 兜底：万一某条异常路径没清锁，超过 15s 一律视为失效，防止队列永久卡死 */
      if (Date.now() - switchStartedAt > 15000) {
        console.warn('[播放队列] 切换锁超时，强制释放');
        switchingTo = null;
      } else {
        isNavigating = false;
        return;
      }
    }
    if (softSwitching) { isNavigating = false; return; }

    const prevIndex = state.index;
    state.index = i; saveState(); renderQueue();
    isNavigating = true;
    /* 换片在途标志：这期间 <video> 里还是旧稿件，
       旧稿件的 ended/timeupdate 绝不能被当成「新稿件播完了」，
       否则 onEnded 会拿新索引再跳一格，表现就是「点一个跳两个」。 */
    switchingTo = bvid;
    switchStartedAt = Date.now();
    lastSourceChangeAt = Date.now();

    const settle = (ok, why) => {
      isNavigating = false;
      if (!ok) {
        switchingTo = null;
        /* 换片失败：把索引退回原处，避免队列高亮错位 */
        state.index = prevIndex;
        saveState(); renderQueue();
        return false;
      }
      /* 成功也要等新稿件真的落地再解锁：
         换片是异步的，此刻 <video> 里可能还在放旧稿件，
         旧稿件的 ended 立刻到达就会误推进队列（点一个跳两个的另一种成因）。 */
      confirmSwitchLanded(bvid);
      return true;
    };

    const hardFallback = (why) => {
      console.warn('[播放队列] 回退整页跳转：', why);
      switchingTo = null;
      isNavigating = false;
      location.href = 'https://www.bilibili.com/video/' + bvid;
    };

    /* 关闭了原地换片 → 直接整页跳转 */
    if (!state.softSwitch) { hardFallback('用户关闭了原地换片'); return; }

    nativeSwitch(item).then((r) => {
      try {
        console.log('[BFP-jump] switch result', JSON.stringify({
          t: new Date().toISOString().slice(11, 23),
          target: bvid, ok: r && r.ok, code: r && r.code, elapsed: r && r.elapsed,
          landedUrl: currentBvid(), stateIndex: state.index,
        }));
      } catch (e) { /* ignore */ }
      if (r && r.ok) { settle(true); return; }
      /* 二级：整段 mp4 直链换源（旧方案，仅覆盖直链时长） */
      if (nativeBroken || (r && (r.code === 'NO_SUPPORT' || r.code === 'NO_VM'))) {
        softSwitch(item).then((ok) => {
          if (ok) { settle(true); return; }
          settle(false);
          hardFallback('直链换源也失败');
        });
        return;
      }
      /* 三级：整页跳转 */
      settle(false);
      hardFallback(r && (r.code || r.detail));
    });
  }

  /* 换片成功后，等新稿件真的成为「在播稿件」再解除切换锁。
     判据用地址栏 bvid（原生换片后地址栏就是真稿件）或直链方案的 softPlayingBvid。 */
  function confirmSwitchLanded(bvid) {
    let tries = 0;
    (function tick() {
      if (switchingTo !== bvid) return;            // 期间又切了别的，本次守候作废
      const playing = activeBvid();
      if (playing === bvid) {
        switchingTo = null;
        /* 解锁后再给旧稿件的残留事件一点缓冲，避免刚解锁就被旧 ended 打中 */
        setTimeout(() => { if (switchingTo === null) lastEndedKey = ''; }, 900);
        return;
      }
      tries += 1;
      if (tries > 40) { switchingTo = null; setTimeout(() => { lastEndedKey = ''; }, 900); return; }  // 最多等 2s
      setTimeout(tick, 50);
    })();
  }

  async function removeFromFav(item) {
    if (!state.favId) return false;
    if (!item || !item.aid) { setStatus('删除失败：缺少视频ID，请先点击刷新'); return false; }
    try {
      await Bili.cancelFav(state.favId, [{ id: item.aid, type: 2 }]);
      return true;
    } catch (e) { setStatus('删除失败：' + e.message); return false; }
  }

  function removeItem(item) {
    if (!item) return;
    setStatus('正在删除…');
    removeFromFav(item).then((ok) => {
      if (!ok) return;
      // 按唯一标识定位，避免异步删除期间索引漂移删到相邻视频
      const idx = state.queue.findIndex((q) =>
        (item.bvid && q.bvid === item.bvid) || (item.aid && q.aid === item.aid));
      if (idx < 0) return;
      if (idx === state.index) state.index = -1;
      else if (idx < state.index) state.index -= 1;
      state.queue.splice(idx, 1);
      removeListItem(item);
      updateFooter();
      saveState(); setStatus('');
    });
  }

  async function onEnded() {
    if (isNavigating || processingEnd) return;
    /* 换片在途：<video> 里还是旧稿件，它播完/续播的事件都不代表「新稿件播完」。
       这是「点一个跳两个」的根因——以前这里会拿已推进的 state.index 再跳一格。 */
    if (switchingTo) return;
    // 多段直链：当前段播完只切下一段，不算整片结束
    if (SEG.list.length > 1 && SEG.idx < SEG.list.length - 1 && !SEG.switching) {
      if (!state.autoPlay) return;
      const cur = activeBvid();
      if (!cur || !state.queue.some((q) => q.bvid === cur)) return;   // 不在队列里就不接管
      segLoad(SEG.idx + 1, 0);
      return;
    }
    if (!state.autoPlay) {
      /* 用户关掉了队列连播：把 B 站连播还回去，让 B 站自己管 */
      releaseBiliContinuousPlay();
      return;
    }
    if (!state.queue.length) return;
    /* 严格判定：只有「当前正在播的视频确实属于这个队列」才允许连播。
       任何不确定的情况（拿不到 bvid、不在队列里）一律不连播，
       避免用户自己点开别的视频、播完却被队列接管。 */
    const playing = activeBvid();
    if (!playing) return;                              // 拿不到当前视频，不连播
    const playingIdx = state.queue.findIndex((q) => q.bvid && q.bvid === playing);
    if (playingIdx < 0) {
      /* 当前视频不在扩展队列里（例如 B 站自己的「稍后再看」列表、推荐视频）：
         把 B 站的自动连播还回去，让它自己接着播下一个。
         这正是「稍后再看无法连播」的修复点。 */
      releaseBiliContinuousPlay();
      return;
    }
    /* 队列索引与实际在播不一致时，以实际在播的为准纠正 */
    if (playingIdx !== state.index) {
      state.index = playingIdx;
      saveState(); renderQueue();
    }
    const curItem = state.queue[playingIdx];
    const curKey = curItem ? (curItem.bvid || String(curItem.aid)) : '';
    // timeupdate 兜底与 ended 事件会先后各触发一次，同一条视频只处理一次
    if (curKey && curKey === lastEndedKey) return;
    lastEndedKey = curKey;
    processingEnd = true;
    try {
      const isLast = state.index >= state.queue.length - 1;
      if (isLast) {
        if (state.autoDelete) {
          const item = state.queue[state.index];
          const ok = await removeFromFav(item);
          if (ok) {
            const idx = state.queue.findIndex((q) => (item.bvid && q.bvid === item.bvid) || (item.aid && q.aid === item.aid));
            if (idx >= 0) state.queue.splice(idx, 1);
            removeListItem(item);
            updateFooter();
            await saveState();
          }
          if (!state.queue.length) { setStatus('视频列表已全部看完并删除'); return; }
        }
        if (state.loop) jumpTo(0);
        else {
          setStatus('🎉 视频列表已播放完毕');
          /* 队列播完了，扩展不再需要独占播放器：把 B 站连播还回去，
             用户接着点稍后再看/推荐视频时仍能正常连播 */
          releaseBiliContinuousPlay();
        }
        return;
      }
      if (state.autoDelete) {
        const item = state.queue[state.index];
        state.pendingDelete = { aid: item.aid, bvid: item.bvid, title: item.title };
        saveState();
      }
      jumpTo(state.index + 1);
    } finally { processingEnd = false; }
  }

  function processPendingDelete() {
    if (!state.pendingDelete) return;
    const p = state.pendingDelete;
    state.pendingDelete = null;
    removeFromFav(p).then((ok) => {
      if (!ok) setStatus('上个视频删除失败，可稍后重试');
      const idx = state.queue.findIndex((q) => q.bvid === p.bvid);
      if (idx >= 0) {
        state.queue.splice(idx, 1);
        removeListItem(p);
        if (idx <= state.index) state.index = Math.max(state.index - 1, -1);
        if (state.index >= state.queue.length) state.index = state.queue.length - 1;
      }
      updateFooter();
      saveState();
    });
  }

  /* 让队列高亮跟随「实际在播的视频」：
     用户在页面里点了推荐视频（队列外的），高亮应该取消，而不是留在旧项上，
     否则播完会从旧索引继续连播，看起来就是「乱跳」。 */
  function syncIndexWithPlaying() {
    if (switchingTo || isNavigating) return;
    const playing = activeBvid();
    if (!playing) return;
    const idx = state.queue.findIndex((q) => q.bvid === playing);
    if (idx === state.index) return;
    state.index = idx;                 // -1 表示当前视频不在队列里
    /* 播的是队列外的视频（比如 B 站自己的稍后再看、推荐视频）：
       把 B 站的自动连播还回去，否则它的「稍后再看连播」会被我们关掉。 */
    if (idx < 0) releaseBiliContinuousPlay();
    saveState(); renderQueue();
  }

  function watchPlayer() {
    clearTimeout(watchTimer);
    /* 高亮同步不依赖视频是否已就绪：用户一打开别的视频，队列高亮就该立刻跟上，
       否则播完会从旧索引继续连播，看起来就是「乱跳」。 */
    syncIndexWithPlaying();
    /* B 站换片/重载后可能把自己的自动连播重新打开，这里持续按住 */
    ensureContinuousPlayOff();
    const video = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
    if (!video || !video.duration) { watchTimer = setTimeout(watchPlayer, 800); return; }
    if (video !== hookedVideo) {
      if (hookedVideo) { hookedVideo.removeEventListener('ended', onEnded); hookedVideo.removeEventListener('timeupdate', onTimeUpdate); }
      hookedVideo = video;
      video.addEventListener('ended', onEnded);
      video.addEventListener('timeupdate', onTimeUpdate);
    }
    watchTimer = setTimeout(watchPlayer, 2000);
  }
  function onTimeUpdate() {
    const v = hookedVideo;
    if (!v) return;
    /* 换片在途：视频里还是旧稿件，它的进度事件与队列无关 */
    if (switchingTo) return;
    // 多段直链：当前段快播完就切下一段（不当作整片结束）
    if (SEG.list.length > 1 && !SEG.switching) {
      const curDur = v.duration || 0;
      if (curDur > 0 && v.currentTime >= curDur - 0.3 && SEG.idx < SEG.list.length - 1) {
        if (!state.autoPlay) return;
        /* 只有当前在播的稿件属于队列时才推进段，避免接管用户自己打开的视频 */
        const cur = activeBvid();
        if (!cur || !state.queue.some((q) => q.bvid === cur)) return;
        segLoad(SEG.idx + 1, 0);
        return;
      }
    }
    if (isNavigating || !state.autoPlay) return;
    /* 关键：不能只看「currentTime 接近 duration」。
       换片瞬间 B 站会先把 duration 换成新视频的时长，而 currentTime 还停在旧位置；
       如果新视频比旧视频短，currentTime 立刻 >= 新 duration - 1，
       就会被误判成「播完了」，于是自动跳到下一个视频 —— 这就是「点一个跳两个」。
       所以必须同时要求：真的在播放、且进度是在这一次播放里走过来的。 */
    if (!(v.duration > 0)) return;
    if (v.paused) return;                                  // 暂停状态不可能播完
    if (v.currentTime < v.duration - 1.0) return;
    /* 刚换过源（<1.5s）时不做播完判定，等播放器把 currentTime 归零/校正 */
    if (Date.now() - lastSourceChangeAt < 1500) return;
    onEnded();
  }

  /* ==================== 初始化 ==================== */
  async function bootstrapFav() {
    try {
      await Bili.getNav();
      state.mid = Bili.session.mid; state.userName = Bili.session.uname;
      state.favFolders = await Bili.getFavFolders();
      renderFavSelector();

      const stillExists = state.favFolders.some((f) => f.fid === state.favId);
      if (!state.favId || !stillExists) {
        const first = state.favFolders.find((f) => f.media_count > 0) || state.favFolders[0];
        state.favId = first ? first.fid : null;
        state.favTitle = first ? first.title : '';
      }
      if (!state.favId) { setStatus('暂无收藏夹，请先在B站收藏视频'); renderQueue(); return; }

      if (!stillExists || state.queue.length === 0) {
        setStatus('正在加载收藏夹…');
        state.queue = await loadFavMedia(state.favId);
        state.index = state.queue.findIndex((q) => q.bvid === activeBvid());
        await saveState(); renderQueue(); setStatus('');
        return;
      }
      const limit = Math.max(10, Math.min(500, state.loadCount || 100));
      if (state.queue.length > limit) state.queue = state.queue.slice(0, limit);
      const i = state.queue.findIndex((q) => q.bvid === activeBvid());
      if (i >= 0) { state.index = i; await saveState(); renderQueue(); }
    } catch (e) { setStatus(e.message); }
  }

  /* ==================== UP 分组徽标 ==================== */
  /* 在 UP 空间主页 / 视频页右上角 UP 信息 / 关注（粉丝）列表 / 动态首页 的 UP 名字旁，
     显示「已加入分组：xxx」或「未加入分组」。只读 bs_collect_config 的 targets[].uids，不改任何配置。 */
  const UP_BADGE_TARGETS = [
    /* 视频页右上角 UP 信息（头像 + 名字 + 关注按钮那一块） */
    { sel: '.up-info-container .up-detail-top .up-name', kind: 'video' },
    /* UP 空间头部昵称（空间主页及动态/投稿/关注等子页共用这个头部） */
    { sel: '.header-upinfo .upinfo-detail__top .nickname', kind: 'space' },
    /* 关注列表 / 粉丝列表卡片 */
    { sel: '.follow-main .items .item .relation-card-info__uname, .fans-main .items .item .relation-card-info__uname', kind: 'relation' },
    /* 动态首页（t.bilibili.com）的 UP 名字 */
    { sel: '.bili-dyn-item .bili-dyn-title .bili-dyn-title__text', kind: 'dyn' },
  ];
  const UP_BADGE_SEL_BY_KIND = {};
  UP_BADGE_TARGETS.forEach((t) => { UP_BADGE_SEL_BY_KIND[t.kind] = t.sel; });
  let upGroupsByMid = new Map();   // mid(string) -> [分组名...]
  let upNamesCache = {};           // bs_up_names：{ mid: {name, face} }，用于动态卡片按名字/头像兜底认人
  let upSelfMid = '';              // 当前登录用户自己的 mid（看自己空间主页时不显示徽标）
  let upBadgeTimer = null;
  let upBadgeObserver = null;

  function upMidFromHref(href) {
    const m = String(href || '').match(/space\.bilibili\.com\/(\d+)/);
    return m ? m[1] : '';
  }

  function upMidOfElement(el, kind) {
    if (kind === 'dyn') {
      const item = el.closest('.bili-dyn-item');
      /* 首选：动态卡片自带的「关注」标记里的 data-mid */
      const holder = item && item.querySelector('.bili-dyn-item__following[data-mid]');
      const dm = holder && holder.getAttribute('data-mid');
      if (dm && /^\d+$/.test(dm)) return dm;
      /* 兜底：未登录/热门动态卡片没有 data-mid，用 UP 名字 / 头像去 bs_up_names 里认 */
      const byName = upMidFromName(el.textContent);
      if (byName) return byName;
      const im = item && item.querySelector('.bili-dyn-item__avatar img, .bili-avatar img, img');
      return upMidFromFaceUrl(im && (im.getAttribute('src') || im.src));
    }
    if (kind === 'relation') {
      const card = el.closest('.item') || el.closest('.relation-card');
      const av = card && card.querySelector('.relation-card-avatar[data-user-profile-id]');
      const id = av && av.getAttribute('data-user-profile-id');
      if (id && /^\d+$/.test(id)) return id;
      const anyA = card && card.querySelector('a[href*="space.bilibili.com/"]');
      return upMidFromHref(el.getAttribute('href')) || upMidFromHref(anyA && anyA.getAttribute('href'));
    }
    if (kind === 'space') {
      if (location.hostname === 'space.bilibili.com') {
        const m = location.pathname.match(/^\/(\d+)/);
        if (m) return m[1];
      }
      const a = document.querySelector('.header-upinfo a[href*="space.bilibili.com/"], .upinfo-avatar a[href*="space.bilibili.com/"]');
      return upMidFromHref(a && a.getAttribute('href'));
    }
    /* 视频页：先用名字链接本身，找不到再用 UP 信息里的头像链接 */
    const own = upMidFromHref(el.getAttribute('href'));
    if (own) return own;
    const box = el.closest('.up-info-container') || el.closest('.up-panel-container') || el.parentElement;
    const a = box && box.querySelector('a[href*="space.bilibili.com/"]');
    return upMidFromHref(a && a.getAttribute('href'));
  }

  /* 动态卡片兜底：按名字 / 头像文件名，在 bs_up_names 缓存里找 mid（只认唯一命中或组内命中） */
  function upMidFromName(name) {
    const key = String(name || '').replace(/\s+/g, ' ').trim();
    if (!key) return '';
    const hits = [];
    Object.keys(upNamesCache || {}).forEach((mid) => {
      const v = upNamesCache[mid];
      const n = v && typeof v === 'object' ? (v.name || '') : String(v || '');
      if (String(n).replace(/\s+/g, ' ').trim() === key) hits.push(String(mid));
    });
    if (!hits.length) return '';
    if (hits.length === 1) return hits[0];
    const inGroup = hits.filter((m) => upGroupsByMid.has(m));
    return inGroup.length ? inGroup[0] : '';
  }

  function upFaceKey(url) {
    const m = String(url || '').match(/\/bfs\/face\/([^/@?#]+)/i);
    return m ? m[1].toLowerCase().replace(/\.(jpg|jpeg|png|webp)$/i, '') : '';
  }

  function upMidFromFaceUrl(src) {
    const key = upFaceKey(src);
    if (!key || key.startsWith('noface')) return '';
    const hits = [];
    Object.keys(upNamesCache || {}).forEach((mid) => {
      const v = upNamesCache[mid];
      if (v && typeof v === 'object' && upFaceKey(v.face) === key) hits.push(String(mid));
    });
    if (!hits.length) return '';
    if (hits.length === 1) return hits[0];
    const inGroup = hits.filter((m) => upGroupsByMid.has(m));
    return inGroup.length ? inGroup[0] : '';
  }

  /* 配置里的 targets[].uids -> Map<mid, [分组名...]>（只按 UP 主追更分组算） */
  function upGroupsFromConfig(cfg) {
    const map = new Map();
    const groups = cfg && Array.isArray(cfg.targets) ? cfg.targets : [];
    groups.forEach((g, gi) => {
      if (!g) return;
      const gname = String(g.name || ('未命名分组' + (gi + 1))).trim() || ('未命名分组' + (gi + 1));
      (Array.isArray(g.uids) ? g.uids : []).forEach((u) => {
        const n = Number(u);
        if (!Number.isFinite(n) || n <= 0) return;
        const key = String(n);
        if (!map.has(key)) map.set(key, []);
        const arr = map.get(key);
        if (!arr.includes(gname)) arr.push(gname);
      });
    });
    return map;
  }

  function upBadgeInfo(mid) {
    const names = upGroupsByMid.get(String(mid)) || [];
    if (names.length) {
      const joined = names.join('、');
      return {
        cls: 'bfp-up-badge bfp-up-badge--in bfp-up-badge--act',
        text: '已加入分组：' + joined,
        action: '更改',
        title: '已加入 UP 主追更分组：' + joined + '；点击可更改分组',
      };
    }
    return upBadgeOutInfo();
  }

  function upBadgeOutInfo() {
    return {
      cls: 'bfp-up-badge bfp-up-badge--out bfp-up-badge--act',
      text: '未加入分组',
      action: '＋',
      title: '点击 + 把这个 UP 主加入 UP 主追更分组',
    };
  }

  /* 动态卡片上认不出 UID 的「未加入分组」：只展示、不能点（没有 UID 没法加入分组） */
  function upBadgeUnknownInfo() {
    return {
      cls: 'bfp-up-badge bfp-up-badge--out',
      text: '未加入分组',
      action: '',
      title: '认不出这个 UP 的 UID（这张动态卡片没带）；点进 UP 主页后可以添加到分组',
    };
  }

  /* bs_up_names 是否已经把全部分组里的 UP 名字都缓存到了：
     只有缓存完整时，动态卡片上「认不出的名字」才能放心判成「未加入分组」 */
  function upNamesCacheComplete() {
    if (!upGroupsByMid || upGroupsByMid.size === 0) return true;
    for (const mid of upGroupsByMid.keys()) {
      const v = upNamesCache[mid];
      const n = v && typeof v === 'object' ? (v.name || '') : String(v || '');
      if (!String(n).trim()) return false;
    }
    return true;
  }

  function upBadgeApply() {
    /* 1) 清理孤儿徽标：原来的名字元素被 B 站页面重绘 / 换稿 / 路由切走后，徽标也跟着移除 */
    const oldBadges = document.querySelectorAll('.bfp-up-badge[data-bfp-up-badge]');
    for (let bi = 0; bi < oldBadges.length; bi++) {
      const b = oldBadges[bi];
      const a = b.__bfpUpAnchor;
      const k = b.getAttribute('data-kind') || '';
      const sel = UP_BADGE_SEL_BY_KIND[k] || '';
      let ok = false;
      if (a && a.isConnected) {
        try { ok = !!(sel && a.matches(sel)); } catch (e) { ok = false; }
      }
      if (!ok) {
        if (a && a.__bfpUpBadge === b) a.__bfpUpBadge = null;
        if (b.parentNode) b.parentNode.removeChild(b);
      }
    }
    /* 2) 给每个 UP 名字补 / 更新徽标。
       重要：徽标只能追加在父容器的最后面，不能插进 Vue 管理的兄弟节点中间 ——
       插在中间会打乱 B 站页面自身的 DOM 更新（up 信息消失、按钮全部失灵）。 */
    for (let ti = 0; ti < UP_BADGE_TARGETS.length; ti++) {
      const t = UP_BADGE_TARGETS[ti];
      let nodes;
      try { nodes = document.querySelectorAll(t.sel); } catch (e) { continue; }
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!el || !el.parentElement) continue;
        /* 视频页的徽标要单独占一行：追加到 .up-detail 末尾（描述下面），其他页面仍是父容器末尾 */
        let owner = el.parentElement;
        if (t.kind === 'video') {
          const d = el.closest('.up-detail');
          if (d) owner = d;
        }
        let badge = el.__bfpUpBadge && el.__bfpUpBadge.isConnected && el.__bfpUpBadge.parentElement === owner ? el.__bfpUpBadge : null;
        if (!badge) {
          const cands = owner.querySelectorAll(':scope > .bfp-up-badge[data-bfp-up-badge]');
          for (let ci = 0; ci < cands.length; ci++) {
            if (cands[ci].__bfpUpAnchor === el) { badge = cands[ci]; break; }
          }
          if (badge) el.__bfpUpBadge = badge;
        }
        const mid = upMidOfElement(el, t.kind);
        if (!mid && t.kind !== 'dyn') continue;
        /* 看自己的空间主页时不用显示徽标（自然也就没有 + 添加分组） */
        if (t.kind === 'space' && upSelfMid && String(mid) === String(upSelfMid)) {
          if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
          el.__bfpUpBadge = null;
          continue;
        }
        if (!mid && !upNamesCacheComplete()) {
          /* 动态卡片既没有 data-mid、名字也不在缓存里，而缓存又不完整 → 不猜，先不加徽标 */
          if (badge && badge.parentNode) badge.parentNode.removeChild(badge);
          el.__bfpUpBadge = null;
          continue;
        }
        const info = mid ? upBadgeInfo(mid) : upBadgeUnknownInfo();
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'bfp-up-badge';
          badge.setAttribute('data-bfp-up-badge', '1');
          badge.setAttribute('role', 'button');
          badge.__bfpUpAnchor = el;
          owner.appendChild(badge);
          el.__bfpUpBadge = badge;
        }
        const midStr = String(mid || '');
        const hasAct = info.cls.indexOf('bfp-up-badge--act') >= 0;
        if (badge.getAttribute('data-mid') !== midStr) badge.setAttribute('data-mid', midStr);
        if (badge.getAttribute('data-kind') !== t.kind) badge.setAttribute('data-kind', t.kind);
        if (badge.className !== info.cls) badge.className = info.cls;
        if (badge.title !== info.title) badge.title = info.title;
        if (hasAct) badge.setAttribute('tabindex', '0');
        else badge.removeAttribute('tabindex');
        let label = badge.querySelector('.bfp-up-badge__label');
        let act = badge.querySelector('.bfp-up-badge__act');
        if (!label || !act) {
          badge.innerHTML = '';
          label = document.createElement('span');
          label.className = 'bfp-up-badge__label';
          act = document.createElement('span');
          act.className = 'bfp-up-badge__act';
          badge.appendChild(label);
          badge.appendChild(act);
        }
        if (label.textContent !== info.text) label.textContent = info.text;
        if (act.textContent !== info.action) act.textContent = info.action;
        act.style.display = info.action ? '' : 'none';
      }
    }
  }

  /* ---------- UP 分组徽标：点击「添加至分组 / 更改」的弹层 ---------- */
  let upPickerEl = null;
  let upBadgeToastTimer = null;

  /* 从徽标旁边的名字/头像元素取 UP 的名字和头像（保存到 bs_up_names 缓存用） */
  function upIdentityOf(anchorEl, kind) {
    let name = '';
    let face = '';
    if (anchorEl) name = String(anchorEl.textContent || '').replace(/\s+/g, ' ').trim();
    let box = null;
    try {
      if (kind === 'video') box = anchorEl && (anchorEl.closest('.up-info-container') || anchorEl.closest('.up-panel-container'));
      else if (kind === 'space') box = document.querySelector('.header-upinfo');
      else if (kind === 'relation') box = anchorEl && (anchorEl.closest('.item') || anchorEl.closest('.relation-card'));
      else if (kind === 'dyn') box = anchorEl && anchorEl.closest('.bili-dyn-item');
    } catch (e) { /* ignore */ }
    const im = box && box.querySelector('img');
    if (im) face = im.getAttribute('src') || im.src || '';
    return { name, face };
  }

  function upPickerOutside(e) {
    if (!upPickerEl) return;
    if (upPickerEl.contains(e.target)) return;
    if (e.target && e.target.closest && e.target.closest('.bfp-up-badge')) return;
    upPickerClose();
  }

  function upPickerKey(e) {
    if (e.key === 'Escape') upPickerClose();
  }

  function upPickerClose() {
    if (upPickerEl && upPickerEl.parentNode) upPickerEl.parentNode.removeChild(upPickerEl);
    upPickerEl = null;
    document.removeEventListener('mousedown', upPickerOutside, true);
    document.removeEventListener('keydown', upPickerKey, true);
  }

  function upBadgeToast(text) {
    let el = document.getElementById('bfp-up-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'bfp-up-toast';
      el.className = 'bfp-up-toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add('show');
    if (upBadgeToastTimer) clearTimeout(upBadgeToastTimer);
    upBadgeToastTimer = setTimeout(() => {
      try { el.classList.remove('show'); } catch (e) { /* ignore */ }
    }, 1800);
  }

  async function upBadgeOpenPicker(badge) {
    const mid = badge.getAttribute('data-mid') || '';
    if (!mid) return;
    const kind = badge.getAttribute('data-kind') || '';
    const uid = Number(mid);
    if (!uid) return;
    const anchorEl = badge.__bfpUpAnchor || badge.previousElementSibling;
    const identity = upIdentityOf(anchorEl, kind);
    let cfg;
    try { cfg = await Store.getCollectConfig(); } catch (e) { return; }
    const targets = (cfg && Array.isArray(cfg.targets)) ? cfg.targets : [];
    /* 同一个徽标再点一次 = 收起 */
    if (upPickerEl && upPickerEl.getAttribute('data-for') === String(uid) && upPickerEl.getAttribute('data-kind') === kind) {
      upPickerClose();
      return;
    }
    upPickerClose();
    const picker = document.createElement('div');
    picker.id = 'bfp-up-picker';
    picker.className = 'bfp-up-picker' + (typeof isPageDark === 'function' && isPageDark() ? ' bfp-up-picker--dark' : '');
    picker.setAttribute('data-for', String(uid));
    picker.setAttribute('data-kind', kind);
    const current = targets.map((g) => (g && Array.isArray(g.uids) ? g.uids.map(Number) : []).includes(uid));
    const anyJoined = current.some(Boolean);
    const listHtml = targets.length ? targets.map((g, gi) =>
      '<label class="bfp-up-picker__item"><input type="checkbox" value="' + gi + '"' + (current[gi] ? ' checked' : '') + '>' +
      '<span class="bfp-up-picker__name">' + escapeHtml((g && g.name) || ('未命名分组 ' + (gi + 1))) + '</span>' +
      (g && g.default ? '<span class="bfp-up-picker__tag">默认组</span>' : '') +
      '</label>').join('') : '<div class="bfp-up-picker__empty">还没有分组，请先在扩展弹窗里创建 UP 主分组</div>';
    picker.innerHTML =
      '<div class="bfp-up-picker__head"><span class="bfp-up-picker__title">' + (anyJoined ? '更改分组' : '添加至分组') + '</span>' +
      '<button type="button" class="bfp-up-picker__x" title="关闭">×</button></div>' +
      '<div class="bfp-up-picker__sub">' + escapeHtml(identity.name || ('UID ' + mid)) + '<span class="bfp-up-picker__uid">UID ' + escapeHtml(mid) + '</span></div>' +
      '<div class="bfp-up-picker__list">' + listHtml + '</div>' +
      '<div class="bfp-up-picker__hint">可多选；全部取消勾选 = 从所有分组移除</div>' +
      '<div class="bfp-up-picker__foot"><button type="button" class="bfp-up-picker__btn" data-act="cancel">取消</button>' +
      '<button type="button" class="bfp-up-picker__btn bfp-up-picker__btn--primary" data-act="save">保存</button></div>';
    document.body.appendChild(picker);
    upPickerEl = picker;
    const r = badge.getBoundingClientRect();
    const pw = picker.offsetWidth || 248;
    const ph = picker.offsetHeight || 200;
    let left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - pw - 8));
    let top = r.bottom + 6;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
    picker.style.left = Math.round(left) + 'px';
    picker.style.top = Math.round(top) + 'px';
    const xBtn = picker.querySelector('.bfp-up-picker__x');
    if (xBtn) xBtn.addEventListener('click', upPickerClose);
    const cancelBtn = picker.querySelector('[data-act="cancel"]');
    if (cancelBtn) cancelBtn.addEventListener('click', upPickerClose);
    const saveBtn = picker.querySelector('[data-act="save"]');
    if (saveBtn) saveBtn.addEventListener('click', () => { upPickerSave(picker, uid, identity); });
    setTimeout(() => {
      document.addEventListener('mousedown', upPickerOutside, true);
      document.addEventListener('keydown', upPickerKey, true);
    }, 0);
  }

  async function upPickerSave(picker, uid, identity) {
    const checks = Array.from(picker.querySelectorAll('.bfp-up-picker__item input[type="checkbox"]'));
    const want = new Map(checks.map((cb) => [Number(cb.value), !!cb.checked]));
    try {
      const cfg = await Store.getCollectConfig();
      const targets = Array.isArray(cfg && cfg.targets) ? cfg.targets : [];
      let changed = 0;
      targets.forEach((g, gi) => {
        if (!g) return;
        const arr = Array.isArray(g.uids) ? g.uids.map(Number) : [];
        const had = arr.includes(uid);
        const wanted = want.get(gi) === true;
        if (wanted && !had) { g.uids = arr.concat([uid]); changed++; }
        else if (!wanted && had) { g.uids = arr.filter((x) => x !== uid); changed++; }
      });
      if (changed) await Store.setCollectConfig(cfg);
      /* 顺手补一下 UP 名称/头像缓存（弹窗里显示名字、动态卡片兜底认人都用得上） */
      if (identity && identity.name) {
        try {
          const names = (await Store.getUpNames()) || {};
          const prev = names[String(uid)] && typeof names[String(uid)] === 'object' ? names[String(uid)] : {};
          const face = identity.face || prev.face || '';
          if (prev.name !== identity.name || prev.face !== face) {
            names[String(uid)] = { name: identity.name, face };
            await Store.setUpNames(names);
          }
        } catch (e) { /* ignore */ }
      }
      upPickerClose();
      if (changed) {
        const joinedNow = targets.some((g, gi) => want.get(gi) === true);
        upBadgeToast(joinedNow ? '已保存分组' : '已从所有分组移除');
        upBadgeRefresh();
      } else {
        upBadgeToast('分组没有变化');
      }
    } catch (e) {
      upBadgeToast('保存失败：' + (e.message || e));
    }
  }

  function upBadgeScheduleScan() {
    if (upBadgeTimer) return;
    upBadgeTimer = setTimeout(() => {
      upBadgeTimer = null;
      try { upBadgeApply(); } catch (e) { /* ignore */ }
    }, 250);
  }

  async function upBadgeRefresh() {
    try {
      const [cfg, names, sess] = await Promise.all([Store.getCollectConfig(), Store.getUpNames(), Store.getSession()]);
      upGroupsByMid = upGroupsFromConfig(cfg);
      upNamesCache = names || {};
      let selfMid = sess && sess.mid ? String(sess.mid) : '';
      if (!selfMid) {
        try { selfMid = String(W.cookieGet('DedeUserID') || ''); } catch (e) { /* ignore */ }
      }
      upSelfMid = selfMid;
    } catch (e) { /* ignore */ }
    try { upBadgeApply(); } catch (e2) { /* ignore */ }
  }

  function initUpGroupBadge() {
    upBadgeRefresh();
    if (!upBadgeObserver && document.body) {
      upBadgeObserver = new MutationObserver((records) => {
        /* 只看新加进来的节点：自己插的 badge 不算，避免自触发循环 */
        for (let i = 0; i < records.length; i++) {
          const added = records[i].addedNodes;
          if (records[i].type !== 'childList' || !added) continue;
          for (let j = 0; j < added.length; j++) {
            const n = added[j];
            if (n.nodeType === 1 && !(n.classList && n.classList.contains('bfp-up-badge'))) {
              upBadgeScheduleScan();
              return;
            }
          }
        }
      });
      upBadgeObserver.observe(document.body, { childList: true, subtree: true });
    }
    /* SPA 页面路由变化（空间切 tab / 视频换稿不刷新）时兜底重扫 */
    let lastHref = location.href;
    setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        upBadgeScheduleScan();
      }
    }, 1000);
    /* popup 里改分组后，已打开的页面实时更新 */
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes && (changes.bs_collect_config || changes.bs_up_names || changes.bs_session)) upBadgeRefresh();
      });
    } catch (e) { /* ignore */ }
    /* 点击徽标 → 打开「添加至分组 / 更改分组」弹层 */
    document.addEventListener('click', (e) => {
      const target = e.target;
      const badge = target && target.closest ? target.closest('.bfp-up-badge') : null;
      if (!badge || !badge.classList.contains('bfp-up-badge--act')) return;
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      upBadgeOpenPicker(badge);
    }, true);
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
      const badge = e.target && e.target.classList && e.target.classList.contains('bfp-up-badge') ? e.target : null;
      if (!badge || !badge.classList.contains('bfp-up-badge--act')) return;
      e.preventDefault();
      e.stopPropagation();
      upBadgeOpenPicker(badge);
    }, true);
  }

  async function init() {
    await loadState();
    watchPlayerState();
    buildPanel();
    initUpGroupBadge();
    renderQueue();
    processPendingDelete();
    watchPlayer();
    /* 预热：提前把主世界换稿脚本注入并缓存组件实例，
       否则第一次点击要多花 ~1.2s 等注入 + BFS 找组件。 */
    warmUpInplace();
    await bootstrapFav();
  }

  /* 预注入 + 预探测 + 播放器预热（不阻塞 UI，失败静默）
     冷态首次换片要 1.2~2.2s（播放器 MSE 管线未建立），预热后降到 100~200ms。
     注意：这里**不要**接管 B 站自动连播 —— 它服务于「稍后再看」，
     只有扩展队列真正开始连播时（jumpTo）才临时关闭。 */
  function warmUpInplace() {
    if (!state.softSwitch || !window.BFPInplace) return;
    let warmedOnce = false;
    const kick = (allowWarm) => {
      try {
        window.BFPInplace.probe().then((p) => {
          if (!p || !p.ready) return;
          nativeProbeCache = p;
          /* 等播放器真的可播了再预热，太早会把正在加载的稿打断 */
          if (allowWarm && !warmedOnce) {
            const v = document.querySelector('.bpx-player-video-wrap video');
            if (v && v.readyState >= 2 && v.duration > 0) {
              warmedOnce = true;
              window.BFPInplace.warm().catch(() => {});
            }
          }
        }).catch(() => { /* 忽略，点击时会再试 */ });
      } catch (e) { /* ignore */ }
    };
    // 等播放器挂上来再探测，太早会拿不到 window.player
    if (document.querySelector('.bpx-player-video-wrap video')) kick(false);
    else setTimeout(() => kick(false), 1500);
    // 首屏播放器初始化完成后预热（此时用户还没点队列，预热不可见）
    setTimeout(() => kick(true), 5000);
    setTimeout(() => kick(true), 9000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
