/* popup/popup.js —— B站一体化工作台 控制面板逻辑 */
'use strict';

const W = globalThis.BiliWbi;
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ==================== 通用消息通信 ==================== */
/* 将 chrome.runtime.lastError 的英文提示翻译为中文 */
function translateRuntimeError(raw) {
  if (!raw) return '后台通信异常，请刷新本页面后重试';
  const msg = String(raw);
  if (/receiving end does not exist|could not establish connection/i.test(msg)) {
    return '后台服务尚未就绪，请刷新本页面后重试';
  }
  if (/message port closed|port closed before a response/i.test(msg)) {
    return '后台连接已中断，请刷新本页面后重试';
  }
  if (/extension context invalidated|context was destroyed/i.test(msg)) {
    return '扩展已重新加载，请关闭本标签页后重新点击扩展图标打开';
  }
  // 其余含英文字母的未知运行时错误统一兜底为中文，原始信息写入控制台便于排查
  if (/[A-Za-z]/.test(msg)) {
    console.warn('[B站工作台] 后台原始错误：', msg);
    return '后台通信异常，请刷新本页面后重试';
  }
  return msg;
}

function sendMessage(type, extra = {}) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(Object.assign({ type }, extra), (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ success: false, error: translateRuntimeError(chrome.runtime.lastError.message) });
        return;
      }
      resolve(resp || { success: false, error: '后台无响应，请刷新本页面后重试' });
    });
  });
}

function toast(msg, type = '') {
  const box = $('#toastContainer');
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  const msgSpan = document.createElement('span');
  msgSpan.className = 'toast-msg';
  msgSpan.textContent = msg;
  const closeBtn = document.createElement('button');
  closeBtn.className = 'toast-close';
  closeBtn.textContent = '×';
  closeBtn.title = '关闭';
  const remove = () => el.remove();
  closeBtn.addEventListener('click', remove);
  el.appendChild(msgSpan);
  el.appendChild(closeBtn);
  box.appendChild(el);
  setTimeout(remove, 3200);
}

function showConfirm(message) {
  return new Promise((resolve) => {
    $('#confirmMessage').textContent = message;
    $('#confirmModal').style.display = 'flex';
    $('#btnConfirmOk').onclick = () => { $('#confirmModal').style.display = 'none'; resolve(true); };
    $('#btnConfirmCancel').onclick = () => { $('#confirmModal').style.display = 'none'; resolve(false); };
  });
}

/* 输入弹窗：返回用户输入的字符串，取消返回 null */
function showPrompt(title, placeholder, defaultValue = '') {
  return new Promise((resolve) => {
    const modal = $('#promptModal');
    const input = $('#promptInput');
    $('#promptTitle').textContent = title || '输入';
    $('#promptLabel').textContent = placeholder || '';
    input.value = defaultValue || '';
    modal.style.display = 'flex';
    input.focus();
    const ok = () => { modal.style.display = 'none'; resolve(input.value); };
    const cancel = () => { modal.style.display = 'none'; resolve(null); };
    $('#btnPromptOk').onclick = ok;
    $('#btnPromptCancel').onclick = cancel;
    input.onkeydown = (e) => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') cancel(); };
  });
}

/* 手柄拖拽排序：纯鼠标事件，卡片本身不可拖，保留文本选中复制 */
function attachHandleDrag(card, handle, dataKey, onReorder) {
  let startY = 0, startX = 0, active = false, moved = false, dropCard = null;
  const siblings = () => [...card.parentElement.querySelectorAll('.target-card')].filter((c) => c !== card);
  /* 多列网格布局下，判断「插到哪张卡片前面」要看网格顺序（先行后列）。
     规则：按 DOM 顺序遍历兄弟卡片：
       - 鼠标落在某张卡片上（该卡片范围内）→ 插到它前面
       - 鼠标在某张卡片上方（行内更靠上）→ 插到它前面
       - 都不满足 → 插到末尾（返回 null） */
  const findDropCard = (e) => {
    const sibs = siblings();
    const cx = e.clientX, cy = e.clientY;
    for (const c of sibs) {
      const r = c.getBoundingClientRect();
      const inCard = cx >= r.left && cx <= r.right && cy >= r.top - 2 && cy <= r.bottom + 2;
      if (inCard) return c;
      if (cy < r.top - 2) return c;
    }
    return null;   /* 末尾 */
  };
  const onMove = (e) => {
    if (!active) return;
    if (!moved && Math.abs(e.clientY - startY) < 5 && Math.abs(e.clientX - startX) < 5) return;
    moved = true;
    document.body.style.userSelect = 'none';
    card.classList.add('dragging');
    dropCard = findDropCard(e);
    siblings().forEach((c) => c.classList.remove('drag-over', 'drag-over-after'));
    clearInsertHint();
    if (dropCard) {
      dropCard.classList.add('drag-over');
      showInsertHint(dropCard, 'before');
    } else {
      /* 末尾：最后一个兄弟后面 */
      const sibs = siblings();
      if (sibs.length) {
        sibs[sibs.length - 1].classList.add('drag-over-after');
        showInsertHint(sibs[sibs.length - 1], 'after');
      }
    }
  };
  /* 插入位置提示：在目标卡片上显示「插入到 X 和 Y 之间」 */
  const clearInsertHint = () => {
    document.querySelectorAll('.drag-insert-hint').forEach((el) => el.remove());
  };
  const showInsertHint = (target, where) => {
    const sibs = [...card.parentElement.querySelectorAll('.target-card')].filter((c) => c !== card);
    const idx = sibs.indexOf(target);
    const prevName = where === 'before' ? (idx > 0 ? sibs[idx - 1] : null) : target;
    const nextName = where === 'before' ? target : (idx + 1 < sibs.length ? sibs[idx + 1] : null);
    const nameOf = (c) => {
      if (!c) return null;
      const t = c.querySelector('.t-name');
      return (t && t.value) || (c.querySelector('.coll-title')?.textContent || '').replace('📚', '').trim() || '';
    };
    const a = nameOf(prevName), b = nameOf(nextName);
    let text;
    if (a && b) text = `插入到「${a}」和「${b}」之间`;
    else if (b) text = `插入到「${b}」之前`;
    else if (a) text = `插入到「${a}」之后`;
    else text = '插入到末尾';
    const hint = document.createElement('div');
    hint.className = 'drag-insert-hint';
    hint.textContent = text;
    const host = target;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    host.appendChild(hint);
  };
  const onUp = () => {
    active = false;
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.userSelect = '';
    card.classList.remove('dragging');
    siblings().forEach((c) => c.classList.remove('drag-over', 'drag-over-after'));
    clearInsertHint();
    if (moved) {
      const from = Number(card.dataset[dataKey]);
      if (dropCard) {
        onReorder(Number(dropCard.dataset[dataKey]), from);
      } else {
        onReorder(null, from);
      }
    }
    dropCard = null;
  };
  handle.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    startY = e.clientY; startX = e.clientX; active = true; moved = false; dropCard = null;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

/* ==================== 主题 ==================== */
/* 主题颜色（accent）：默认用主题自带的 #00a1d6（B站蓝）；用户可选预设或手输颜色码。
   存在 bs_fav_prefs.accent（形如 #3b8eea；空 = 默认）里。 */
let _accent = '';

/* 颜色码归一化：#rgb / #rrggbb / 不带 # 都接受；非法返回 null，空返回 '' */
function normalizeAccent(input) {
  let s = String(input == null ? '' : input).trim().toLowerCase();
  if (!s) return '';
  if (s[0] !== '#') s = '#' + s;
  if (/^#[0-9a-f]{3}$/.test(s)) s = '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
  return /^#[0-9a-f]{6}$/.test(s) ? s : null;
}
function _hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/* 把 hex 向白色混 ratio（0~1），生成 hover / 浅底色 */
function _mixWithWhite(hex, ratio) {
  const [r, g, b] = _hexToRgb(hex);
  const mix = (c) => Math.round(c + (255 - c) * ratio).toString(16).padStart(2, '0');
  return '#' + mix(r) + mix(g) + mix(b);
}
function _setAccentUi(hex) {
  const dot = document.getElementById('accentBtnDot');
  if (dot) dot.style.background = hex || '';
  const inp = document.getElementById('accentInput');
  if (inp) inp.value = hex || '';
  $$('#accentPresets .accent-swatch').forEach((b) => b.classList.toggle('active', !!hex && b.dataset.color === hex));
}
/* hex 为空 → 恢复默认（清掉内联变量，用回 CSS 里的主题默认色） */
function applyAccent(hex) {
  const norm = hex ? normalizeAccent(hex) : '';
  _accent = norm || '';
  const body = document.body;
  const st = body.style;
  /* 改主题色时先临时关掉所有过渡：Chromium 里带了 transition 的元素（.nav-item 等）在
     CSS 变量变化时会卡在旧颜色上（transition 不推进），关一下过渡让新颜色立刻生效。 */
  body.classList.add('bfp-accent-anim');
  if (!norm) {
    st.removeProperty('--primary');
    st.removeProperty('--primary-hover');
    st.removeProperty('--primary-light');
    _setAccentUi('');
  } else {
    const dark = body.classList.contains('dark');
    st.setProperty('--primary', norm);
    st.setProperty('--primary-hover', _mixWithWhite(norm, dark ? 0.16 : 0.12));
    if (dark) {
      const [r, g, b] = _hexToRgb(norm);
      st.setProperty('--primary-light', `rgba(${r}, ${g}, ${b}, 0.16)`);
    } else {
      st.setProperty('--primary-light', _mixWithWhite(norm, 0.84));
    }
    _setAccentUi(norm);
  }
  void body.offsetHeight;   // 强制按「无过渡」重算一次
  body.classList.remove('bfp-accent-anim');
}

/* 设置页「外观 · 主题模式」的选中态：跟随系统 / 浅色 / 深色 */
function syncThemeUi(mode) {
  const m = (mode === 'light' || mode === 'dark') ? mode : 'auto';
  $$('#themeSeg .theme-opt').forEach((b) => b.classList.toggle('on', b.dataset.theme === m));
}
async function applyTheme(mode) {
  const body = document.body;
  body.classList.add('bfp-accent-anim');
  if (mode === 'dark') document.body.classList.add('dark');
  else if (mode === 'light') document.body.classList.remove('dark');
  else document.body.classList.toggle('dark', window.matchMedia('(prefers-color-scheme: dark)').matches);
  /* 先切换主题模式按钮的选中态（趁过渡还关着，否则会被 .btn 的 transition 卡住） */
  syncThemeUi(mode);
  /* 深浅切换后重新算一遍主题色的浅底色（浅色=浅粉底，深色=半透明） */
  applyAccent(_accent);
  body.classList.remove('bfp-accent-anim');
}
$('#themeSeg')?.addEventListener('click', async (e) => {
  const b = e.target.closest('.theme-opt');
  if (!b) return;
  const mode = b.dataset.theme;
  await applyTheme(mode);
  const prefs = await Store.getFavPrefs();
  prefs.theme = mode;
  await Store.setFavPrefs(prefs);
});

/* ----- 主题颜色：点色块 / 手动输颜色码（设置页「外观」里） ----- */
async function setAccent(hex, opts = {}) {
  const norm = hex ? normalizeAccent(hex) : '';
  const err = document.getElementById('accentErr');
  if (norm === null) {
    if (err) err.textContent = '颜色码格式不对，请写 6 位十六进制，如 #3b8eea';
    return false;
  }
  if (err) err.textContent = '';
  applyAccent(norm);
  const inp = document.getElementById('accentInput');
  if (inp) inp.value = norm || '';
  const prefs = await Store.getFavPrefs();
  if (norm) prefs.accent = norm; else delete prefs.accent;
  await Store.setFavPrefs(prefs);
  if (opts.toast) toast(norm ? '主题颜色已应用' : '已恢复默认主题颜色', 'success');
  return true;
}
$('#accentPresets')?.addEventListener('click', (e) => {
  const b = e.target.closest('.accent-swatch');
  if (b && b.dataset.color) setAccent(b.dataset.color);
});
$('#btnAccentApply')?.addEventListener('click', () => setAccent($('#accentInput') ? $('#accentInput').value : '', { toast: true }));
$('#accentInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('#btnAccentApply').click(); }
});
$('#btnAccentReset')?.addEventListener('click', () => setAccent('', { toast: true }));

/* ==================== 导航切换 ==================== */
$$('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.nav-item').forEach((b) => b.classList.remove('active'));
    $$('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $('#btnSettings')?.classList.remove('active');
    $('#' + btn.dataset.panel).classList.add('active');
  });
});
/* 右上角「⚙ 设置」：打开设置页（主题与颜色、登录状态、收藏夹偏好、追更采集、播放队列都在这里） */
$('#btnSettings')?.addEventListener('click', () => {
  $$('.nav-item').forEach((b) => b.classList.remove('active'));
  $$('.panel').forEach((p) => p.classList.remove('active'));
  $('#panel-settings')?.classList.add('active');
  $('#btnSettings')?.classList.add('active');
  $('#panel-settings')?.scrollTo?.(0, 0);
  updateSettingsTocActive();
});

/* 设置页左侧目录：点目录项平滑跳到对应卡片；滚动时高亮当前所在的那一项 */
function updateSettingsTocActive() {
  const panel = $('#panel-settings');
  const items = $$('#settingsToc .settings-toc-item');
  if (!panel || !items.length) return;
  const pTop = panel.getBoundingClientRect().top;
  let cur = items[0];
  if (panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 2) {
    /* 已滚到底：高亮最后一项（最后一张卡可能到不了面板顶部） */
    cur = items[items.length - 1];
  } else {
    for (const it of items) {
      const el = document.getElementById(it.dataset.target);
      if (el && el.getBoundingClientRect().top - pTop <= 90) cur = it;
    }
  }
  items.forEach((x) => x.classList.toggle('on', x === cur));
}
$$('#settingsToc .settings-toc-item').forEach((b) => {
  b.addEventListener('click', () => {
    const el = document.getElementById(b.dataset.target);
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    $$('#settingsToc .settings-toc-item').forEach((x) => x.classList.toggle('on', x === b));
  });
});
(() => {
  const panel = $('#panel-settings');
  if (!panel) return;
  let ticking = false;
  panel.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => { ticking = false; updateSettingsTocActive(); });
  });
})();

/* ==================== 登录状态 ==================== */
async function refreshSession() {
  const resp = await sendMessage('session:refresh');
  updateLoginBadge(resp.session, resp.success);
  return resp;
}
async function updateLoginBadge(session, ok) {
  const badge = $('#loginBadge');
  if (ok && session && session.isLogin) {
    badge.classList.add('on');
    badge.textContent = '已登录 · ' + (session.uname || session.mid);
    $('#loginAlert').style.display = 'none';
  } else {
    badge.classList.remove('on');
    badge.textContent = '未登录';
    $('#loginAlert').style.display = 'block';
  }
}
$('#btnRefreshSession').addEventListener('click', async () => {
  await refreshSession();
  FavModule.loadFolders();
  CollectModule.loadConfig();
  QueueModule.loadFolders();
});

/* ==================== 收藏夹管理模块 ==================== */
const FavModule = {
  folders: [],
  currentFid: null,
  targetFid: null,
  wlCount: null,             // 稍后再看数量（null = 还没拿到）
  wlVideos: [],              // 稍后再看视频（loadFolders 时顺带拉一次，供数量显示与快速打开）
  videos: [],
  tags: {},
  selected: new Set(),
  activeTags: new Set(),
  tagMode: 'or',
  durationRange: 'all',          // 'all' | 'custom' | 数字(分类索引)
  customMin: null,
  customMax: null,
  durationRanges: [
    { name: '<5分钟', min: 0, max: 5 },
    { name: '5-15分钟', min: 5, max: 15 },
    { name: '15-30分钟', min: 15, max: 30 },
    { name: '>30分钟', min: 30, max: null },
  ],
  confirmEnabled: true,
  fetchLimit: 50,                // 定量获取：一次只更新最新这么多个视频（1–1000）
  _foldersSeq: 0,                // 收藏夹列表/数量请求的序号：只采用最新一次请求的结果，防止旧响应覆盖新数量
  searchQuery: '',
  searchMode: 'all',
  page: 1,
  pageSize: 50,

  async init() {
    const prefs = await Store.getFavPrefs();
    this.confirmEnabled = prefs.confirmDialog !== false;
    this.fetchLimit = Math.max(1, Math.min(1000, Math.round(Number(prefs.fetchLimit)) || 50));
    if (Array.isArray(prefs.durationRanges) && prefs.durationRanges.length) {
      this.durationRanges = prefs.durationRanges;
    }
    const btn = $('#btnFavConfirmToggle');
    if (btn) btn.textContent = '二次确认：' + (this.confirmEnabled ? '开' : '关');
    const limitInput = $('#favFetchLimit');
    if (limitInput) limitInput.value = String(this.fetchLimit);
    const fetchBtn = $('#btnFetchLimited');
    if (fetchBtn) fetchBtn.title = `定量获取：只拉取并更新最新 ${this.fetchLimit} 个视频（数量在「⚙ 设置 → 收藏夹」里改）`;
    this.renderDurationOptions();
  },

  async loadFolders() {
    /* 同时拉收藏夹列表和稍后再看（左栏 / 右栏都要显示稍后再看数量）；稍后再看拿不到不影响收藏夹 */
    const seq = ++this._foldersSeq;
    const [resp] = await Promise.all([
      sendMessage('fav:folders'),
      this.refreshWatchlater(seq),
    ]);
    /* 只采用最新一次请求的结果：期间若有新的加载 / 写操作后的乐观更新 / 对账，这个旧响应直接丢弃 */
    if (seq !== this._foldersSeq) return;
    if (!resp.success) { toast(resp.error || '获取收藏夹失败', 'error'); return; }
    const list = Array.isArray(resp.folders) ? resp.folders : [];
    // 接口偶发返回空列表时保留已加载的收藏夹，避免左右两侧被清空
    if (list.length) {
      this.folders = list;
    } else if (this.folders.length) {
      toast('收藏夹列表暂时为空，已保留当前显示', 'warn');
    } else {
      this.folders = list;
    }
    this.renderFolders();
    this.renderTargetFolders();
  },

  /* 只刷新稍后再看数量（顺带存一份列表），不动右栏选中的目标 */
  async refreshWatchlater(seq) {
    const wl = await sendMessage('fav:toview:list');
    if (seq != null && seq !== this._foldersSeq) return wl;
    if (wl && wl.success) {
      const list = Array.isArray(wl.videos) ? wl.videos : [];
      this.wlVideos = list;
      this.wlCount = Number(wl.count != null ? wl.count : list.length) || 0;
    }
    return wl;
  },

  renderFolders() {
    const el = $('#favFolderList');
    /* 左栏最上面固定是「稍后再看」，下面才是收藏夹 */
    const wlItem = `<div class="folder-item ${this.currentFid === 'watchlater' ? 'active' : ''}" data-fid="watchlater"><span>稍后再看</span><span class="cnt">${this.wlCount == null ? '—' : this.wlCount}</span></div>`;
    const items = this.folders.map((f) =>
      `<div class="folder-item ${f.fid === this.currentFid ? 'active' : ''}" data-fid="${f.fid}">
        <span>${W.escapeHtml(f.title)}</span><span class="cnt">${f.media_count}</span></div>`).join('');
    el.innerHTML = wlItem + (items || '<p class="empty-tip">暂无收藏夹</p>');
    el.querySelectorAll('.folder-item').forEach((n) =>
      n.addEventListener('click', () => this.selectFolder(n.dataset.fid === 'watchlater' ? 'watchlater' : Number(n.dataset.fid))));
  },

  renderTargetFolders() {
    const el = $('#favTargetList');
    if (!el) return;
    // 右侧目标列表：过滤掉已满（≥1000）的收藏夹，避免移动/复制失败
    const MAX = 1000;
    const targets = this.folders.filter((f) => (f.media_count || 0) < MAX);
    const srcIsWatchlater = this.currentFid === 'watchlater';
    /* 所有收藏夹上方固定放一个「新建收藏夹」入口 */
    const newFolderItem = `<div class="folder-item folder-add" role="button" title="新建收藏夹，并把它选为移动/复制的目标"><span>＋ 新建收藏夹</span><span class="cnt">新建</span></div>`;
    /* 稍后再看：显示当前数量（上限 100）；左侧正在看稍后再看时不需要把它当目标 */
    const wlCountText = this.wlCount == null ? '—' : `${this.wlCount}/100`;
    const watchlaterItem = srcIsWatchlater ? '' : `<div class="folder-item ${this.targetFid === 'watchlater' ? 'active' : ''}" data-fid="watchlater"><span>稍后再看</span><span class="cnt">${wlCountText}</span></div>`;
    const targetsHtml = targets.map((f) =>
      `<div class="folder-item ${this.targetFid === f.fid ? 'active' : ''}" data-fid="${f.fid}"><span>${W.escapeHtml(f.title)}</span><span class="cnt">${f.media_count}/${MAX}</span></div>`).join('');
    el.innerHTML = newFolderItem + watchlaterItem
      + (targetsHtml || '<p class="empty-tip">所有收藏夹均已满</p>');
    el.querySelectorAll('.folder-item').forEach((n) =>
      n.addEventListener('click', () => {
        if (n.classList.contains('folder-add')) { this.createTargetFolder(); return; }
        const v = n.dataset.fid;
        this.targetFid = v === 'watchlater' ? 'watchlater' : Number(v);
        $$('#favTargetList .folder-item').forEach((x) => x.classList.remove('active'));
        n.classList.add('active');
      }));
  },

  /* 右侧「＋ 新建收藏夹」：输入名称 → B 站接口新建 → 刷新列表并自动选中新收藏夹 */
  async createTargetFolder() {
    const name = await showPrompt('新建收藏夹', '请输入新收藏夹的名称：', '');
    if (name === null || !String(name).trim()) return;
    const title = String(name).trim();
    const resp = await sendMessage('fav:create', { title });
    if (!resp || !resp.success) { toast((resp && resp.error) || '新建收藏夹失败', 'error'); return; }
    const newId = Number(resp.folder && (resp.folder.id || resp.folder.fid));
    await this.loadFolders();
    /* 列表接口偶发延迟：新收藏夹还没出现就手动补一条，保证可以立刻选中 */
    if (newId && !this.folders.some((f) => Number(f.fid) === newId)) {
      this.folders.push({ fid: newId, media_id: newId, title: (resp.folder && resp.folder.title) || title, media_count: 0, cover: '' });
      this.renderFolders();
    }
    if (newId) {
      this.targetFid = newId;
      this.renderTargetFolders();
      const active = $('#favTargetList .folder-item.active');
      if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
    }
    toast(`已新建收藏夹「${title}」${newId ? '，已选为目标' : ''}`, 'success');
  },

  async selectFolder(fid) {
    const isWl = fid === 'watchlater';
    this.currentFid = fid;
    this.selected.clear(); this.activeTags.clear(); this.page = 1;
    if (isWl && this.targetFid === 'watchlater') this.targetFid = null;
    $('#favInterruptAlert').style.display = 'none';
    const folder = isWl ? { title: '稍后再看' } : this.folders.find((f) => f.fid === fid);
    $('#favCurrentName').textContent = folder ? folder.title : '';
    $('#favCurrentCount').textContent = '';
    $('#favCacheBadge').style.display = 'none';
    $('#btnLoadVideos').disabled = false;
    $('#btnFullRefresh').disabled = isWl;
    $('#btnFetchLimited').disabled = isWl;
    $('#btnLoadVideos').textContent = '加载视频';
    this.renderFolders();
    this.renderTargetFolders();
    // 普通收藏夹：切换时只读本地缓存展示，不自动发起网络请求；点「加载/更新视频」按钮才真正拉取
    // 稍后再看：没有本地缓存，选中时直接向 B 站拉一次最新列表
    if (isWl) await this.loadWatchlater();
    else await this.loadFromCache();
  },

  /* 稍后再看作为「左栏当前列表」：拉最新列表 → 中栏用同样的视频卡片展示（可多选 / 搜索 / 标签 / 移动 / 复制 / 移除） */
  async loadWatchlater() {
    $('#btnLoadVideos').disabled = true;
    $('#btnFullRefresh').disabled = true;
    $('#btnFetchLimited').disabled = true;
    $('#btnLoadVideos').textContent = '刷新稍后再看';
    const resp = await sendMessage('fav:toview:list');
    if (!resp || !resp.success) {
      toast((resp && resp.error) || '读取稍后再看失败', 'error');
      this.videos = [];
      $('#favCurrentCount').textContent = '读取失败，点「刷新稍后再看」重试';
      this.renderVideos();
      $('#btnLoadVideos').disabled = false;
      return;
    }
    this.videos = Array.isArray(resp.videos) ? resp.videos : [];
    this.wlCount = Number(resp.count != null ? resp.count : this.videos.length) || 0;
    this.wlVideos = this.videos.slice();
    this.tags = (await Store.getFavCache('watchlater', 'tags')) || {};
    /* 写入同名本地缓存：标签加载（fav:tags:start）会从缓存里读视频列表 */
    await Store.setFavCache('watchlater', 'videos', this.videos);
    $('#favCurrentCount').textContent = `共 ${this.videos.length} 个视频（稍后再看）`;
    const badge = $('#favCacheBadge');
    badge.style.display = 'inline-block';
    badge.textContent = `稍后再看：${this.videos.length} 个视频`;
    $('#btnLoadTags').disabled = !this.videos.length;
    $('#btnLoadVideos').disabled = false;
    $('#btnFullRefresh').disabled = true;
    this.renderFolders();
    this.renderTargetFolders();
    this.renderTagCloud();
    this.renderVideos();
    this.updateTargetButtons();
  },

  async loadFromCache() {
    this.videos = (await Store.getFavCache(this.currentFid, 'videos')) || [];
    this.tags = (await Store.getFavCache(this.currentFid, 'tags')) || {};
    const tagCount = Object.keys(this.tags).length;
    if (this.videos.length) {
      $('#favCurrentCount').textContent = `缓存 ${this.videos.length} 个视频（点「更新视频」刷新）`;
      const badge = $('#favCacheBadge');
      badge.style.display = 'inline-block';
      badge.textContent = `缓存：视频${this.videos.length} / 标签${tagCount}`;
      $('#btnLoadVideos').textContent = '更新视频';
      $('#btnLoadTags').disabled = false;
    } else {
      $('#favCurrentCount').textContent = '暂无缓存，点「加载视频」';
      $('#btnLoadTags').disabled = true;
    }
    this.renderTagCloud();
    this.renderVideos();
  },

  async loadVideos(mode) {
    if (!this.currentFid) return;
    if (this.currentFid === 'watchlater') { await this.loadWatchlater(); return; }
    const full = mode === 'full';
    $('#btnLoadVideos').disabled = true;
    $('#btnFullRefresh').disabled = true;
    $('#btnFetchLimited').disabled = true;
    const resp = await sendMessage('fav:videos:start', { mediaId: this.currentFid, full });
    if (!resp.success) { toast(resp.error, 'error'); this._restoreVideoButtons(); return; }
    this.showProgress(true);
    await this.pollTask('videos', this.currentFid, (t) => this.afterVideosLoaded(t));
  },

  /* 定量获取：只拉取并更新最新 N 个视频（数量在「⚙ 设置 → 收藏夹」里改）；结果与旧缓存合并，保留更早的缓存视频 */
  async fetchLimited(limit) {
    if (!this.currentFid) return;
    if (this.currentFid === 'watchlater') { toast('稍后再看是直接从 B 站读取的，不需要定量获取', 'error'); return; }
    const n = Math.max(1, Math.min(1000, Math.round(Number(limit != null ? limit : this.fetchLimit)) || 50));
    $('#btnLoadVideos').disabled = true;
    $('#btnFullRefresh').disabled = true;
    $('#btnFetchLimited').disabled = true;
    const resp = await sendMessage('fav:videos:start', { mediaId: this.currentFid, limit: n });
    if (!resp || !resp.success) { toast((resp && resp.error) || '定量获取失败', 'error'); this._restoreVideoButtons(); return; }
    this.showProgress(true);
    await this.pollTask('videos', this.currentFid, (t) => this.afterVideosLoaded(t));
  },

  _restoreVideoButtons() {
    $('#btnLoadVideos').disabled = false;
    $('#btnFullRefresh').disabled = false;
    $('#btnFetchLimited').disabled = false;
  },

  async afterVideosLoaded(task) {
    if (task && task.early) toast('已遇到历史视频，提前停止更新', 'success');
    if (task && task.limited) toast(`已定量获取最新 ${task.done || 0} 个视频`, 'success');
    if (task && Array.isArray(task.skippedPages) && task.skippedPages.length) toast(`已跳过 ${task.skippedPages.length} 页（与缓存一致，未重复获取）`, 'success');
    this.videos = (await Store.getFavCache(this.currentFid, 'videos')) || [];
    this.tags = (await Store.getFavCache(this.currentFid, 'tags')) || {};
    $('#favCurrentCount').textContent = `共 ${this.videos.length} 个视频`;
    const tagCount = Object.keys(this.tags).length;
    $('#favCacheInfo').textContent = `本地缓存：${this.videos.length} 个视频、${tagCount} 条标签记录`;
    if (this.videos.length) {
      const badge = $('#favCacheBadge');
      badge.style.display = 'inline-block';
      badge.textContent = `缓存：视频${this.videos.length} / 标签${tagCount}`;
      $('#btnLoadVideos').textContent = '更新视频';
    }
    $('#btnLoadTags').disabled = !this.videos.length;
    this._restoreVideoButtons();
    this.renderTagCloud();
    this.renderVideos();
    this.showProgress(false);
  },

  async loadTags() {
    if (!this.currentFid || !this.videos.length) return;
    $('#btnLoadTags').disabled = true;
    const resp = await sendMessage('fav:tags:start', { mediaId: this.currentFid });
    if (!resp.success) { toast(resp.error, 'error'); $('#btnLoadTags').disabled = false; return; }
    this.showProgress(true);
    await this.pollTask('tags', this.currentFid, async () => {
      this.tags = (await Store.getFavCache(this.currentFid, 'tags')) || {};
      await this.cleanInvalidTags(true);
      this.renderTagCloud(); this.renderVideos(); this.showProgress(false);
      $('#btnLoadTags').disabled = false;
    });
  },

  pollTask(kind, mediaId, done) {
    return new Promise((resolve) => {
      const tick = async () => {
        const resp = await sendMessage(kind === 'videos' ? 'fav:videos:status' : 'fav:tags:status', { mediaId });
        const t = resp.task;
        if (!t) { await done(); resolve(); return; }
        this.updateProgress(t.done, t.total, t.status === 'running' ? '正在加载…' : '');
        if (t.status === 'interrupted') {
          $('#favInterruptMsg').textContent = `已获取 ${t.done} / ${t.total}。`;
          $('#favInterruptAlert').style.display = 'flex';
        }
        if (t.status === 'done' || t.status === 'error' || t.status === 'interrupted') {
          if (t.error) toast(t.error, 'error');
          await done(t); resolve(); return;
        }
        setTimeout(tick, 600);
      };
      tick();
    });
  },

  showProgress(show) {
    $('#favProgress').style.display = show ? 'block' : 'none';
    $('#btnStopFavTask').style.display = show ? 'inline-block' : 'none';
    if (show) { this._maxDone = 0; this._maxTotal = 0; }
  },
  updateProgress(done, total, msg) {
    // 防波动：done/total 只增不减，避免轮询时数字回退导致进度条闪烁
    this._maxDone = Math.max(this._maxDone || 0, done || 0);
    this._maxTotal = Math.max(this._maxTotal || 0, total || 0);
    const d = this._maxDone, t = this._maxTotal;
    const pct = t ? Math.round(d / t * 100) : 0;
    $('#favProgressFill').style.width = pct + '%';
    $('#favProgressText').textContent = pct + '%';
    $('#favProgressMsg').textContent = msg || (d + ' / ' + t);
  },

  /* ---------- 时长分类 ---------- */
  renderDurationOptions() {
    const box = $('#favDurationOptions');
    if (!box) return;
    const items = [{ key: 'all', name: '全部' }]
      .concat(this.durationRanges.map((r, i) => ({ key: String(i), name: r.name })))
      .concat([{ key: 'custom', name: '自定义…' }]);
    box.innerHTML = items.map((it) =>
      `<button class="duration-btn ${this.durationRange === it.key ? 'active' : ''}" data-key="${it.key}">${W.escapeHtml(it.name)}</button>`
    ).join('');
    box.querySelectorAll('.duration-btn').forEach((b) => b.addEventListener('click', () => {
      const key = b.dataset.key;
      this.durationRange = key;
      $('#favDurationCustom').style.display = key === 'custom' ? 'flex' : 'none';
      this.page = 1;
      this.renderDurationOptions();
      this.renderVideos();
    }));
  },

  applyCustomDuration() {
    const mn = parseFloat($('#favDurationMin').value);
    const mx = parseFloat($('#favDurationMax').value);
    this.customMin = isNaN(mn) ? null : mn;
    this.customMax = isNaN(mx) ? null : mx;
    this.page = 1;
    this.renderVideos();
    toast(`已按 ${this.customMin ?? 0} ~ ${this.customMax ?? '不限'} 分钟筛选`, 'success');
  },

  openDurationSettings() {
    $('#durationSettingsText').value = this.durationRanges
      .map((r) => `${r.name},${r.min ?? ''},${r.max ?? ''}`).join('\n');
    $('#durationSettingsModal').style.display = 'flex';
  },
  async saveDurationSettings() {
    const lines = $('#durationSettingsText').value.split('\n').map((s) => s.trim()).filter(Boolean);
    const ranges = [];
    for (const line of lines) {
      const [name, mn, mx] = line.split(',').map((s) => (s || '').trim());
      if (!name) continue;
      ranges.push({ name, min: mn === '' ? 0 : Number(mn), max: mx === '' ? null : Number(mx) });
    }
    if (!ranges.length) { toast('至少保留一个分类', 'error'); return; }
    this.durationRanges = ranges;
    this.durationRange = 'all';
    $('#favDurationCustom').style.display = 'none';
    $('#durationSettingsModal').style.display = 'none';
    const prefs = await Store.getFavPrefs();
    prefs.durationRanges = ranges;
    await Store.setFavPrefs(prefs);
    this.renderDurationOptions();
    this.renderVideos();
    toast('时长分类已保存', 'success');
  },

  /* ---------- 标签 ---------- */
  renderTagCloud() {
    const counts = {};
    Object.values(this.tags).forEach((arr) => (arr || []).forEach((t) => { counts[t] = (counts[t] || 0) + 1; }));
    const names = Object.keys(counts).sort((a, b) => counts[b] - counts[a]);
    $('#favTagFilter').style.display = names.length ? 'block' : 'none';
    $('#favTagStats').textContent = `共 ${names.length} 个标签`;
    $('#favTagCloud').innerHTML = names.map((n) =>
      `<span class="tag-chip ${this.activeTags.has(n) ? 'on' : ''}" data-tag="${W.escapeHtml(n)}">${W.escapeHtml(n)} <span style="opacity:.7">(${counts[n]})</span></span>`).join('');
    $$('#favTagCloud .tag-chip').forEach((c) => c.addEventListener('click', () => {
      const t = c.dataset.tag;
      this.activeTags.has(t) ? this.activeTags.delete(t) : this.activeTags.add(t);
      this.page = 1; this.renderTagCloud(); this.renderVideos();
    }));
  },

  /* ---------- 筛选 + 渲染 ---------- */
  matchDuration(v) {
    if (this.durationRange === 'all') return true;
    const m = v.duration / 60;
    if (this.durationRange === 'custom') {
      if (this.customMin !== null && m < this.customMin) return false;
      if (this.customMax !== null && m > this.customMax) return false;
      return true;
    }
    const r = this.durationRanges[Number(this.durationRange)];
    if (!r) return true;
    if (r.min !== null && m < r.min) return false;
    if (r.max !== null && m > r.max) return false;
    return true;
  },

  filteredVideos() {
    let list = this.videos.slice();
    if (this.activeTags.size) {
      list = list.filter((v) => {
        const vt = this.tags[v.bvid] || [];
        return this.tagMode === 'and'
          ? [...this.activeTags].every((t) => vt.includes(t))
          : [...this.activeTags].some((t) => vt.includes(t));
      });
    }
    list = list.filter((v) => this.matchDuration(v));
    const q = this.searchQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((v) => {
        if (this.searchMode === 'title') return v.title.toLowerCase().includes(q);
        if (this.searchMode === 'upper') return (v.upper_name || '').toLowerCase().includes(q);
        if (this.searchMode === 'tag') return (this.tags[v.bvid] || []).some((t) => t.toLowerCase().includes(q));
        return v.title.toLowerCase().includes(q) || (v.upper_name || '').toLowerCase().includes(q) ||
          (this.tags[v.bvid] || []).some((t) => t.toLowerCase().includes(q));
      });
    }
    return list;
  },

  renderVideos() {
    const list = this.filteredVideos();
    $('#favVideoSection').style.display = 'flex';
    $('#favEmptyState').style.display = 'none';
    $('#favDurationFilter').style.display = 'flex';

    const size = this.pageSize === 0 ? list.length : this.pageSize;
    const pages = Math.max(1, Math.ceil(list.length / size));
    if (this.page > pages) this.page = pages;
    const start = (this.page - 1) * size;
    const pageList = size === 0 ? list : list.slice(start, start + size);

    const FALLBACK_COVER = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='68'><rect width='120' height='68' fill='%23e3e5e7'/></svg>";
    $('#favVideoList').innerHTML = pageList.map((v) => {
      const vt = this.tags[v.bvid] || [];
      const tagsHtml = vt.slice(0, 4).map((t) =>
        `<span class="video-tag ${this.activeTags.has(t) ? 'match' : ''}">${W.escapeHtml(t)}</span>`).join('');
      return `
      <div class="video-item ${this.selected.has(v.id) ? 'selected' : ''}" data-aid="${v.id}">
        <label class="chk"><input type="checkbox" ${this.selected.has(v.id) ? 'checked' : ''}></label>
        ${v.cover
          ? `<img class="video-cover" src="${v.cover}" referrerpolicy="no-referrer" loading="lazy" onerror="this.onerror=null;this.src='${FALLBACK_COVER}'">`
          : `<div class="video-cover"></div>`}
        <div class="video-meta">
          <div class="video-title" title="${W.escapeHtml(v.title)}">${W.escapeHtml(v.title)}</div>
          <div class="video-sub"><span>${W.escapeHtml(v.upper_name || '')}</span><span>🕐 ${W.fmtDuration(v.duration)}</span></div>
          <div class="video-tags">${tagsHtml}</div>
        </div>
      </div>`;
    }).join('') || '<p class="empty-tip">无匹配视频</p>';

    $$('#favVideoList .video-item').forEach((n) => {
      const aid = Number(n.dataset.aid);
      const toggle = () => {
        this.selected.has(aid) ? this.selected.delete(aid) : this.selected.add(aid);
        n.classList.toggle('selected');
        const cb = n.querySelector('.chk input');
        if (cb) cb.checked = this.selected.has(aid);
        this.updateTargetButtons();
      };
      n.addEventListener('click', (e) => {
        if (e.target.tagName === 'INPUT') return;
        toggle();
      });
      n.querySelector('.chk input').addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    });

    $('#favPageInfo').textContent = `${this.page} / ${pages}`;
    $('#favPagination').style.display = 'flex';
    $('#btnFavPrev').disabled = this.page <= 1;
    $('#btnFavNext').disabled = this.page >= pages;
  },

  updateTargetButtons() {
    const n = this.selected.size;
    $('#btnFavMove').disabled = !n; $('#btnFavCopy').disabled = !n;
    $('#btnFavCancel').disabled = !n;
    $('#favSelectedCount').textContent = `已选 ${n} 个`;
  },

  selectedResources() {
    return this.videos.filter((v) => this.selected.has(v.id)).map((v) => ({ id: v.id, type: v.type || 2, bvid: v.bvid }));
  },

  /* 调整某个收藏夹在本地列表里的数量（操作成功后立刻反映到左右两栏，不用等刷新） */
  _changeFolderCount(fid, delta) {
    if (!delta) return;
    const f = this.folders.find((x) => Number(x.fid) === Number(fid));
    if (f) f.media_count = Math.max(0, (Number(f.media_count) || 0) + delta);
  },

  /* 写操作（移动 / 复制 / 删除 / 稍后再看操作）后的数量对账：
     写接口成功后收藏夹列表接口可能晚一拍；而且操作前发出的旧 loadFolders 也可能带着旧数字回来把乐观值打回去。
     做法：本地先乐观更新（立即显示）；这里用递增序号作废旧的列表请求，再小步重试 fav:folders，
     直到服务端数量追平预期 → 采用服务端列表；若一直对不上就保留本地乐观值（不让旧数字覆盖回来）。 */
  async syncCountsAfterOperate(expectedCounts, expectedWl) {
    const seq = ++this._foldersSeq;
    const fids = Object.keys(expectedCounts || {});
    if (!fids.length && expectedWl == null) return;
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 250 + i * 250));   // 250 → 1500ms，共约 5.2s
      if (seq !== this._foldersSeq) return;                    // 有更新的加载 / 操作接管了对账
      let list = null;
      if (fids.length) {
        const resp = await sendMessage('fav:folders');
        if (seq !== this._foldersSeq) return;
        if (!resp || !resp.success) continue;
        list = Array.isArray(resp.folders) ? resp.folders : [];
        if (!list.length) continue;
      }
      const matchFolders = fids.every((fid) => {
        const f = list.find((x) => Number(x.fid) === Number(fid));
        return f && Number(f.media_count) === Number(expectedCounts[fid]);
      });
      let matchWl = true;
      let wlNow = null;
      if (expectedWl != null) {
        const wl = await sendMessage('fav:toview:list');
        if (seq !== this._foldersSeq) return;
        if (!wl || !wl.success) continue;
        const wlList = Array.isArray(wl.videos) ? wl.videos : [];
        wlNow = Number(wl.count != null ? wl.count : wlList.length) || 0;
        matchWl = wlNow === Number(expectedWl);
        if (matchFolders && matchWl) { this.wlVideos = wlList; this.wlCount = wlNow; }
      }
      if (matchFolders && matchWl) {
        if (list) this.folders = list;
        this.renderFolders();
        this.renderTargetFolders();
        return;
      }
    }
    /* 多次仍未追平（B 站统计延迟很长 / 部分写入被忽略）：保留本地乐观值，等下次手动刷新或重新选择收藏夹时再对齐 */
  },

  async operate(kind) {
    const resources = this.selectedResources();
    if (!resources.length) {
      toast('选中的视频不在当前缓存中，请先点「更新视频」加载完整列表后再操作', 'error');
      return;
    }
    if (this.currentFid === 'watchlater') { await this.operateWatchlater(kind, resources); return; }
    const targetIsWatchlater = this.targetFid === 'watchlater';
    if (!this.targetFid && kind !== 'cancel') { toast('请先在右侧选择目标收藏夹或稍后再看', 'error'); return; }
    const confirmMap = { move: '移动', copy: '复制', cancel: '从收藏夹删除' };
    if (this.confirmEnabled) {
      let msg;
      if (kind === 'cancel') msg = `确定从当前收藏夹删除选中的 ${resources.length} 个视频？`;
      else if (targetIsWatchlater) msg = `确定${kind === 'move' ? '移动（从原夹删除）' : '复制'} ${resources.length} 个视频到「稍后再看」？`;
      else msg = `确定${confirmMap[kind]}选中的 ${resources.length} 个视频？`;
      const ok = await showConfirm(msg);
      if (!ok) return;
    }
    const aids = resources.map((r) => r.id);
    let resp;
    if (targetIsWatchlater) {
      resp = await sendMessage('fav:tovview', {
        aids,
        srcMediaId: this.currentFid,
        resources,
        removeSource: kind === 'move',
      });
    } else if (kind === 'move') resp = await sendMessage('fav:move', { srcMediaId: this.currentFid, tarMediaId: this.targetFid, resources });
    else if (kind === 'copy') resp = await sendMessage('fav:copy', { srcMediaId: this.currentFid, tarMediaId: this.targetFid, resources });
    else if (kind === 'cancel') resp = await sendMessage('fav:cancel', { mediaId: this.currentFid, resources });

    if (resp.success) {
      let okMsg = `${confirmMap[kind] || '操作'}成功`;
      if (targetIsWatchlater && kind === 'move' && resp.removedCount) {
        okMsg += `，并从原收藏夹移除 ${resp.removedCount} 个`;
      }
      toast(okMsg, 'success');
      /* ---- 左右两栏的收藏夹数量立即跟着变（以前没同步，要等刷新才变） ---- */
      const expectCounts = {};
      const snapCounts = (...changedFids) => {
        changedFids.forEach((fid) => {
          const f = this.folders.find((x) => Number(x.fid) === Number(fid));
          if (f) expectCounts[fid] = Number(f.media_count) || 0;
        });
      };
      let expectWl = null;
      if (targetIsWatchlater) {
        const addedWl = Number(resp.successCount) || 0;
        if (addedWl) this.wlCount = (Number(this.wlCount) || 0) + addedWl;
        if (kind === 'move') {
          const removedN = Number(resp.removedCount) || 0;
          if (removedN) { this._changeFolderCount(this.currentFid, -removedN); snapCounts(this.currentFid); }
        }
        if (addedWl) expectWl = Number(this.wlCount) || 0;
      } else if (kind === 'move') {
        const n = Number(resp.moved) || resources.length;
        this._changeFolderCount(this.currentFid, -n);
        this._changeFolderCount(this.targetFid, n);
        snapCounts(this.currentFid, this.targetFid);
      } else if (kind === 'copy') {
        const n = Number(resp.copied) || resources.length;
        this._changeFolderCount(this.targetFid, n);
        snapCounts(this.targetFid);
      } else if (kind === 'cancel') {
        const n = Number(resp.removed) || resources.length;
        this._changeFolderCount(this.currentFid, -n);
        snapCounts(this.currentFid);
      }
      this.renderFolders();
      this.renderTargetFolders();
      const movedFull = this.videos.filter((v) => this.selected.has(v.id));
      // move（无论目标是收藏夹还是稍后再看）和 cancel：都从当前夹移除
      const removeFromCurrent = (kind === 'cancel') || (kind === 'move');
      if (removeFromCurrent) {
        const removedIds = new Set(resources.map((r) => String(r.id)));
        const removedBvids = new Set();
        this.videos.forEach((v) => { if (removedIds.has(String(v.id))) removedBvids.add(v.bvid); });
        this.videos = this.videos.filter((v) => !removedIds.has(String(v.id)));
        this.selected.clear();
        // 仅移除被移走视频对应的标签，保留其余视频的标签缓存
        const keptTags = {};
        for (const bvid of Object.keys(this.tags || {})) {
          if (!removedBvids.has(bvid)) keptTags[bvid] = this.tags[bvid];
        }
        this.tags = keptTags;
        await Store.setFavCache(this.currentFid, 'tags', this.tags);
        await Store.setFavCache(this.currentFid, 'videos', this.videos);
        $('#favCurrentCount').textContent = `共 ${this.videos.length} 个视频`;
        const tagCount = Object.keys(this.tags).length;
        $('#favCacheInfo').textContent = `本地缓存：${this.videos.length} 个视频、${tagCount} 条标签记录`;
        this.renderTagCloud();
        this.renderVideos();
        this.updateTargetButtons();
      }
      // move / copy 到普通收藏夹：同步追加到目标夹缓存（稍后再看不持久化缓存）
      if ((kind === 'move' || kind === 'copy') && !targetIsWatchlater && this.targetFid) {
        try {
          const targetVideos = (await Store.getFavCache(this.targetFid, 'videos')) || [];
          const existIds = new Set(targetVideos.map((v) => String(v.id)));
          const toAdd = movedFull.filter((v) => !existIds.has(String(v.id)));
          if (toAdd.length) await Store.setFavCache(this.targetFid, 'videos', targetVideos.concat(toAdd));
        } catch (_) {}
      }
      /* 后台对账：重试拉收藏夹列表直到服务端数量追平预期（旧的列表响应会被序号作废，不会把乐观值打回去） */
      this.syncCountsAfterOperate(expectCounts, expectWl).catch(() => {});
    } else { toast(resp.error || '操作失败', 'error'); }
  },

  /* 当前列表是「稍后再看」时的操作：移动到收藏夹 / 复制到收藏夹 / 从稍后再看移除 */
  async operateWatchlater(kind, resources) {
    const isCancel = kind === 'cancel';
    const isMove = kind === 'move';
    const tar = this.targetFid;
    if (!isCancel && (!tar || tar === 'watchlater')) { toast('请先在右侧选择目标收藏夹', 'error'); return; }
    const tarFolder = !isCancel ? this.folders.find((f) => Number(f.fid) === Number(tar)) : null;
    const tarName = tarFolder ? tarFolder.title : '';
    if (this.confirmEnabled) {
      let msg;
      if (isCancel) msg = `确定从「稍后再看」移除选中的 ${resources.length} 个视频？`;
      else if (isMove) msg = `确定把选中的 ${resources.length} 个视频移动到收藏夹「${tarName}」？（并从稍后再看移除）`;
      else msg = `确定把选中的 ${resources.length} 个视频复制到收藏夹「${tarName}」？（稍后再看里保留）`;
      const ok = await showConfirm(msg);
      if (!ok) return;
    }
    const aids = resources.map((r) => r.id);
    let resp;
    if (isCancel) resp = await sendMessage('fav:toview:remove', { aids });
    else resp = await sendMessage('fav:toview:tofolder', { aids, resources, tarMediaId: Number(tar), removeSource: isMove });

    if (resp && resp.success) {
      toast(isCancel ? `已从稍后再看移除 ${resources.length} 个视频`
        : isMove ? `已把 ${resources.length} 个视频移动到收藏夹「${tarName}」`
        : `已把 ${resources.length} 个视频复制到收藏夹「${tarName}」`, 'success');
    } else { toast((resp && resp.error) || '操作失败', 'error'); }

    const movedVideos = this.videos.filter((v) => this.selected.has(v.id));
    this.selected.clear();
    /* 成功加入收藏夹后，顺手把视频补进目标夹的本地缓存（下次点开不用重新加载） */
    if (!isCancel && tarFolder && resp && resp.success) {
      try {
        const targetVideos = (await Store.getFavCache(tarFolder.fid, 'videos')) || [];
        const existIds = new Set(targetVideos.map((v) => String(v.id)));
        const toAdd = movedVideos.filter((v) => !existIds.has(String(v.id)));
        if (toAdd.length) await Store.setFavCache(tarFolder.fid, 'videos', targetVideos.concat(toAdd));
      } catch (_) {}
    }
    /* 操作成功：先本地乐观更新左右两栏的数量（稍后再看数量 / 目标收藏夹数量），立即显示 */
    const expectCounts = {};
    let expectWl = null;
    if (resp && resp.success) {
      if (isCancel) {
        const n = Number(resp.removed != null ? resp.removed : resources.length) || 0;
        if (n) this.wlCount = Math.max(0, (Number(this.wlCount) || 0) - n);
        if (n) expectWl = Number(this.wlCount) || 0;
      } else if (tarFolder) {
        const n = Number(resp.added != null ? resp.added : resources.length) || 0;
        if (n) {
          this._changeFolderCount(tarFolder.fid, n);
          const f = this.folders.find((x) => Number(x.fid) === Number(tarFolder.fid));
          if (f) expectCounts[tarFolder.fid] = Number(f.media_count) || 0;
        }
        if (isMove) {
          const rm = Number(resp.removed) || 0;
          if (rm) this.wlCount = Math.max(0, (Number(this.wlCount) || 0) - rm);
          if (rm) expectWl = Number(this.wlCount) || 0;
        }
      }
      this.renderFolders();
      this.renderTargetFolders();
    }
    /* 中栏刷新：稍后再看列表重新拉一次（以服务端最新列表为准） */
    if (this.currentFid === 'watchlater') await this.loadWatchlater();
    if (expectWl != null || Object.keys(expectCounts).length) {
      /* 后台对账：重试拉列表直到服务端数量追平预期（旧的列表响应会被序号作废，不会把乐观值打回去） */
      await this.syncCountsAfterOperate(expectCounts, expectWl);
    } else {
      /* 失败 / 部分失败：没有可乐观更新的值，以服务端最新列表为准刷新左右两栏 */
      await this.loadFolders();
    }
  },

  async cleanInvalidTags(silent = false) {
    if (!this.currentFid || !this.videos.length) return;
    // 兼容 bvid 与历史 aid 数字键，统一按字符串匹配
    const validKeys = new Set();
    this.videos.forEach((v) => {
      if (v.bvid) validKeys.add(String(v.bvid));
      if (v.aid != null) validKeys.add(String(v.aid));
      if (v.id != null) validKeys.add(String(v.id));
    });
    const before = Object.keys(this.tags).length;
    const newTags = {};
    Object.entries(this.tags).forEach(([bvid, arr]) => {
      if (validKeys.has(String(bvid))) newTags[bvid] = arr;
    });
    const after = Object.keys(newTags).length;
    this.tags = newTags;
    await Store.setFavCache(this.currentFid, 'tags', newTags);
    this.renderTagCloud(); this.renderVideos();
    const tagCount = Object.keys(this.tags).length;
    const badge = $('#favCacheBadge');
    if (badge && this.videos.length) {
      badge.style.display = 'inline-block';
      badge.textContent = `缓存：视频${this.videos.length} / 标签${tagCount}`;
    }
    const info = $('#favCacheInfo');
    if (info) info.textContent = `本地缓存：${this.videos.length} 个视频、${tagCount} 条标签记录`;
    if (!silent) toast(`已清理无效标签记录：${before} → ${after}`, 'success');
  },

  /* 一键清理所有收藏夹里的失效视频：调用 B 站官方「清理失效视频」接口（后台并行处理全部收藏夹，删除后不可恢复） */
  async cleanAllInvalid() {
    if (!this.folders.length) { toast('收藏夹列表还没加载好，先点左侧 ⟳ 刷新', 'error'); return; }
    const total = this.folders.length;
    const names = this.folders.map((f) => f.title).join('、');
    const tip = names.length > 70 ? names.slice(0, 70) + '…' : names;
    const ok = await showConfirm(`确定清理全部 ${total} 个收藏夹的失效视频吗？会调用 B 站官方「清理失效视频」接口并行处理：${tip}。失效视频会被永久删除、无法恢复。`);
    if (!ok) return;
    const btn = $('#btnCleanInvalid');
    const oldText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '清理中…'; }
    try {
      const resp = await sendMessage('fav:cleanInvalid');
      const cleaned = (resp && resp.cleaned) || 0;
      const all = (resp && resp.total) || total;
      if (resp && resp.success) {
        toast(all ? `已清理 ${cleaned}/${all} 个收藏夹的失效视频` : '没有可清理的收藏夹', 'success');
      } else {
        toast(`清理完成 ${cleaned}/${all} 个，部分失败：${(resp && resp.error) || '未知错误'}`, 'error');
      }
      /* 清理后做一次收藏夹视频数量同步：重新拉收藏夹列表，左栏 / 右栏数量一起更新 */
      await this.loadFolders();
      for (const f of this.folders) {
        try { await Store.clearFavCache(f.fid, 'videos'); } catch (e) { /* ignore */ }
      }
      /* 正打开着一个收藏夹（不是稍后再看）就重新拉一遍：列表里不再有失效视频 */
      if (typeof this.currentFid === 'number') {
        try { await this.loadVideos('full'); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      toast('清理失败：' + ((e && e.message) || e), 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = oldText; }
    }
  },

  async toggleConfirm() {
    this.confirmEnabled = !this.confirmEnabled;
    const prefs = await Store.getFavPrefs();
    prefs.confirmDialog = this.confirmEnabled;
    await Store.setFavPrefs(prefs);
    $('#btnFavConfirmToggle').textContent = '二次确认：' + (this.confirmEnabled ? '开' : '关');
  },
};

/* 收藏夹事件绑定 */
$('#btnRefreshFolders').addEventListener('click', () => FavModule.loadFolders());
$('#btnLoadVideos').addEventListener('click', () => FavModule.loadVideos());
$('#btnFullRefresh').addEventListener('click', () => FavModule.loadVideos('full'));
$('#btnFetchLimited').addEventListener('click', () => FavModule.fetchLimited());
$('#favFetchLimit').addEventListener('change', async () => {
  const raw = Number($('#favFetchLimit').value);
  const n = Math.max(1, Math.min(1000, Math.round(raw) || 50));
  $('#favFetchLimit').value = n;
  FavModule.fetchLimit = n;
  const prefs = await Store.getFavPrefs();
  prefs.fetchLimit = n;
  await Store.setFavPrefs(prefs);
  const btn = $('#btnFetchLimited');
  if (btn) btn.title = `定量获取：只拉取并更新最新 ${n} 个视频（数量在「⚙ 设置 → 收藏夹」里改）`;
  toast(`定量获取数量已设为 ${n} 个`, 'success');
});
$('#btnLoadTags').addEventListener('click', () => FavModule.loadTags());
$('#btnCleanInvalid')?.addEventListener('click', () => FavModule.cleanAllInvalid());
$('#btnClearTags').addEventListener('click', () => { FavModule.activeTags.clear(); FavModule.renderTagCloud(); FavModule.renderVideos(); });
$('#favTagSearch').addEventListener('input', (e) => {
  const q = e.target.value.trim().toLowerCase();
  $$('#favTagCloud .tag-chip').forEach((c) => c.style.display = c.dataset.tag.toLowerCase().includes(q) ? '' : 'none');
});
$('#btnClearFavTagSearch').addEventListener('click', () => {
  $('#favTagSearch').value = '';
  $$('#favTagCloud .tag-chip').forEach((c) => c.style.display = '');
});
$('#favTagMode').addEventListener('change', (e) => { FavModule.tagMode = e.target.value; FavModule.renderVideos(); });
$('#btnDurationSettings').addEventListener('click', () => FavModule.openDurationSettings());
$('#btnCloseDurationSettings').addEventListener('click', () => { $('#durationSettingsModal').style.display = 'none'; });
$('#btnSaveDurationSettings').addEventListener('click', () => FavModule.saveDurationSettings());
$('#btnApplyDuration').addEventListener('click', () => FavModule.applyCustomDuration());
$('#favVideoSearch').addEventListener('input', (e) => { FavModule.searchQuery = e.target.value; FavModule.page = 1; FavModule.renderVideos(); });
$('#btnClearFavVideoSearch').addEventListener('click', () => {
  $('#favVideoSearch').value = ''; FavModule.searchQuery = ''; FavModule.page = 1; FavModule.renderVideos();
});
$('#favVideoSearchMode').addEventListener('change', (e) => { FavModule.searchMode = e.target.value; FavModule.renderVideos(); });
$('#favPageSize').addEventListener('change', (e) => { FavModule.pageSize = Number(e.target.value); FavModule.page = 1; FavModule.renderVideos(); });
$('#btnFavPrev').addEventListener('click', () => { FavModule.page -= 1; FavModule.renderVideos(); });
$('#btnFavNext').addEventListener('click', () => { FavModule.page += 1; FavModule.renderVideos(); });
$('#btnFavSelectPage').addEventListener('click', () => {
  const list = FavModule.filteredVideos(); const size = FavModule.pageSize === 0 ? list.length : FavModule.pageSize;
  const pageList = list.slice((FavModule.page - 1) * size, FavModule.page * size);
  pageList.forEach((v) => FavModule.selected.add(v.id)); FavModule.renderVideos(); FavModule.updateTargetButtons();
});
$('#btnFavSelectAll').addEventListener('click', () => { FavModule.filteredVideos().forEach((v) => FavModule.selected.add(v.id)); FavModule.renderVideos(); FavModule.updateTargetButtons(); });
$('#btnFavClearSelect').addEventListener('click', () => { FavModule.selected.clear(); FavModule.renderVideos(); FavModule.updateTargetButtons(); });
$('#btnFavMove').addEventListener('click', () => FavModule.operate('move'));
$('#btnFavCopy').addEventListener('click', () => FavModule.operate('copy'));
$('#btnFavCancel').addEventListener('click', () => FavModule.operate('cancel'));
$('#btnCacheMenu').addEventListener('click', () => {
  const p = $('#favCachePanel'); p.style.display = p.style.display === 'none' ? 'block' : 'none';
});
$('#btnClearFavCache').addEventListener('click', async () => {
  await sendMessage('fav:cache:clear', { mediaId: FavModule.currentFid });
  FavModule.videos = []; FavModule.tags = {}; FavModule.renderVideos(); toast('缓存已清除', 'success');
});
$('#btnCleanFavTags').addEventListener('click', () => FavModule.cleanInvalidTags());
$('#btnReloadVideos').addEventListener('click', () => FavModule.loadVideos('full'));
$('#btnFavConfirmToggle').addEventListener('click', () => FavModule.toggleConfirm());
$('#btnStopFavTask').addEventListener('click', async () => {
  if (!FavModule.currentFid) return;
  await sendMessage('fav:videos:stop', { mediaId: FavModule.currentFid });
  await sendMessage('fav:tags:stop', { mediaId: FavModule.currentFid });
  toast('已请求停止当前任务');
});

/* 从 UP 名称缓存里取名字（兼容两种格式：旧版字符串 / 新版 {name, face} 对象） */
function upCacheName(cache, uid) {
  const v = cache && cache[String(uid)];
  if (!v) return '';
  return typeof v === 'object' ? (v.name || '') : String(v);
}
/* 从 UP 名称缓存里取头像 URL */
function upCacheFace(cache, uid) {
  const v = cache && cache[String(uid)];
  if (!v || typeof v !== 'object') return '';
  return v.face || '';
}

/* ==================== 追更采集模块 ==================== */
const CollectModule = {
  config: null,
  favFolders: [],
  followings: [],
  _autoUnfollow: false,
  _autoSave: true,
  statusTimer: null,

  async init() {
    this.bindTabs();
    await this.loadFavFolders();
    await this.loadConfig();
    await this.refreshStatus();
    await this.refreshStats();
    this.startStatusPoll();
    /* 恢复「加入分组后自动取关」和「自动隐藏」开关状态（互斥） */
    try {
      const st = await chrome.storage.local.get(['bs_collect_autounfollow', 'bs_collect_autohide']);
      let un = !!st.bs_collect_autounfollow;
      let hide = !!st.bs_collect_autohide;
      if (un && hide) hide = false;   /* 两者互斥，取关优先 */
      this._autoUnfollow = un;
      this._autoHide = hide;
      const cb = $('#followingAutoUnfollow');
      if (cb) cb.checked = un;
      const ch = $('#followingAutoHide');
      if (ch) ch.checked = hide;
    } catch (e) { /* ignore */ }
    /* 初始化「从 UP 主选择」的分组下拉 */
    this.renderUpGroupOptions();
    /* 恢复自动保存开关状态：默认开启，用户手动关过就记住 */
    try {
      const st2 = await chrome.storage.local.get('bs_collect_autosave');
      const autoOn = st2.bs_collect_autosave === undefined ? true : !!st2.bs_collect_autosave;
      this._autoSave = autoOn;
      const cbSave = $('#collectAutoSave');
      if (cbSave) cbSave.checked = autoOn;
    } catch (e) { this._autoSave = true; }
    // 初始化后静默补全缺失的 UP 名称，再补合集名称（不弹提示、无缺失则不请求）
    setTimeout(() => this.fetchUpNames(true), 500);
    setTimeout(() => this.fetchCollectionNames(), 1200);
    /* 自动加载关注列表（默认前 100 个） */
    this.loadFollowings();
  },

  bindTabs() {
    $$('.collect-nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        $$('.collect-nav-item').forEach((x) => x.classList.remove('active'));
        $$('.tab-pane').forEach((x) => x.classList.remove('active'));
        btn.classList.add('active');
        const pane = $('#' + btn.dataset.tab);
        if (pane) pane.classList.add('active');
        // 右侧"我的关注"侧栏只在 UP 主分组 tab 显示
        const side = $('.collect-side');
        if (side) side.style.display = btn.dataset.tab === 'tab-targets' ? '' : 'none';
        /* 切到合集 tab 时刷新分组下拉（配置可能刚改过） */
        if (btn.dataset.tab === 'tab-collections') CollectModule.renderUpGroupOptions();
        /* 切到追更管理 tab：先把待写的自动保存落盘，再按最新配置渲染三栏 */
        if (btn.dataset.tab === 'tab-manage') {
          if (CollectModule._autoSaveTimer) {
            clearTimeout(CollectModule._autoSaveTimer);
            CollectModule._autoSaveTimer = null;
            CollectModule.saveConfig({ silent: true }).then(() => CollectModule.renderManage());
          } else {
            CollectModule.renderManage();
          }
        }
      });
    });
  },

  async loadFavFolders() {
    const resp = await sendMessage('collect:favorites');
    this.favFolders = resp.success ? (resp.folders || []) : [];
  },

  favPicker(selectedIds, watchLater) {
    const arr = Array.isArray(selectedIds) ? selectedIds : (selectedIds ? [selectedIds] : []);
    const selectedNames = [];
    if (watchLater) selectedNames.push('📺稍后再看');
    arr.forEach((fid) => {
      const f = this.favFolders.find((x) => String(x.fid) === String(fid));
      if (f) selectedNames.push(W.escapeHtml(f.title));
    });
    const label = selectedNames.length ? selectedNames.join('，') : '选择收藏夹…';
    const opts = this.favFolders.map((f) => {
      const checked = arr.some((x) => String(x) === String(f.fid)) ? 'checked' : '';
      return `<label class="fav-opt"><input type="checkbox" value="${f.fid}" ${checked}> ${W.escapeHtml(f.title)}</label>`;
    }).join('');
    return `<div class="fav-picker">
      <button type="button" class="btn btn-sm btn-ghost fav-toggle" title="点击展开/收起">${W.escapeHtml(label)}</button>
      <button type="button" class="btn btn-sm btn-ghost fav-add" title="新建收藏夹并加入此选择">＋</button>
      <div class="fav-pop" hidden>
        <label class="fav-opt"><input type="checkbox" value="watchlater" ${watchLater ? 'checked' : ''}> 📺稍后再看</label>
        ${opts}
      </div>
    </div>`;
  },

  /* 收藏夹选择项右侧的「＋」：弹窗输入名称 → 调 B 站接口新建收藏夹 → 刷新列表并勾选 */
  async addFavFolderFromPicker(picker) {
    const name = await showPrompt('新建收藏夹', '请输入收藏夹名称：', '');
    if (name === null || !String(name).trim()) return;
    const resp = await sendMessage('fav:create', { title: String(name).trim() });
    if (!resp.success) { toast(resp.error || '新建收藏夹失败', 'error'); return; }
    toast('已新建收藏夹', 'success');
    await this.loadFavFolders();
    /* 刷新所有收藏夹选择器的下拉内容 */
    $$('.fav-picker').forEach((p) => {
      const pop = p.querySelector('.fav-pop');
      if (!pop) return;
      const checkedValues = Array.from(p.querySelectorAll('input:checked')).map((o) => o.value);
      const watchLater = checkedValues.includes('watchlater');
      const folderIds = checkedValues.filter((v) => v !== 'watchlater');
      const html = this.favPicker(folderIds, watchLater);
      const tmp = document.createElement('div');
      tmp.innerHTML = html;
      const fresh = tmp.firstElementChild;
      if (fresh) p.replaceWith(fresh);
    });
  },

  async loadConfig() {
    const resp = await sendMessage('collect:config:get');
    this.config = resp.success ? resp.config : null;
    // 若本地缓存为空（首次安装或旧配置被清空），直接套用默认配置
    if (!this.config || (!this.config.targets?.length && !this.config.collections?.length)) {
      this.config = Object.assign({}, Store.DEFAULT_COLLECT_CONFIG);
    }
    /* 兜底：已有旧配置但没有「默认组」时补一个（v1.1.0 之前保存的配置没有 default 字段） */
    if (!Array.isArray(this.config.targets)) this.config.targets = [];
    if (!this.config.targets.some((g) => g && g.default)) {
      this.config.targets.unshift({
        name: '默认组', uids: [], default: true, watchLater: true, favoriteFolder: null, uidFavMap: {},
      });
    }
    $('#collectInterval').value = this.config.interval || 300;
    $('#collectAutoPoll').checked = !!this.config.autoPoll;
    $('#collectSince').value = this.config.since || '';
    $('#collectPageSize').value = this.config.pageSize || 50;
    const chargeCb = $('#collectChargeVideo');
    if (chargeCb) chargeCb.checked = !!this.config.includeCharge;
    const waitCb = $('#collectWaitFree');
    if (waitCb) waitCb.checked = this.config.waitChargeFree !== false;
    /* 刚载入的是 storage 里的最新配置，DOM 上还是旧卡片：这次重渲染不能再把旧 DOM 同步回来，
       否则旧输入值会覆盖新配置（例如刷新登录态 / 从统计页删 UP 之后）。 */
    this._skipSync = true;
    this._skipSyncColl = true;
    const pTargets = this.renderTargets();
    const pColls = this.renderCollections();
    this._skipSync = false;
    this._skipSyncColl = false;
    await Promise.all([pTargets, pColls]);
    await this.renderManage();
  },

  syncTargetsFromDom() {
    if (!this.config || !this.config.targets) return;
    $$('#targetGroups .target-card').forEach((card, i) => {
      if (!this.config.targets[i]) return;
      const nameEl = card.querySelector('.t-name');
      if (nameEl && !this.config.targets[i].default) this.config.targets[i].name = nameEl.value.trim();
      const fEl = card.querySelector(':scope > .target-card-head .fav-picker');
      if (fEl) {
        const opts = Array.from(fEl.querySelectorAll('input:checked')).map((o) => o.value);
        this.config.targets[i].watchLater = opts.includes('watchlater');
        this.config.targets[i].favoriteFolder = opts.filter((v) => v !== 'watchlater').map(Number);
      }
      /* 每个 UP 的单独收藏夹配置 */
      const g = this.config.targets[i];
      g.uidFavMap = g.uidFavMap || {};
      card.querySelectorAll('.up-row').forEach((row) => {
        const uid = row.querySelector('.up-uid-text')?.textContent.trim();
        const slot = row.querySelector('.up-fav-slot');
        if (uid && slot) {
          const opts = Array.from(slot.querySelectorAll('input:checked')).map((o) => o.value);
          g.uidFavMap[uid] = opts.filter((v) => v !== 'watchlater').map(Number);
        }
      });
    });
  },

  async renderTargets() {
    // 重渲染前先把当前 DOM 输入同步回 config，避免折叠/展开丢未保存修改
    if (!this._skipSync) this.syncTargetsFromDom();
    const box = $('#targetGroups');
    const cache = await Store.getUpNames();
    const list = this.config.targets || [];
    const hideUid = this._hideUid !== false; // 默认隐藏 UID
    box.className = 'group-editor group-grid' + (hideUid ? ' hide-uid' : '');
    box.innerHTML = list.length ? list.map((g, gi) => {
      const ups = g.uids || [];
      const collapsed = this._collapsedGroups?.has(gi);
      const isDefault = !!g.default;
      return `
      <div class="target-card ${collapsed ? 'collapsed' : ''}${isDefault ? ' is-default-group' : ''}${isDefault ? '' : ' has-group-del'}" data-gi="${gi}">
        <div class="target-card-head">
          <span class="drag-handle" title="拖动排序">⠿</span>
          <button class="up-toggle" title="${collapsed ? '展开' : '收起'}">${collapsed ? '▶' : '▼'}</button>
          <input class="input input-sm t-name" placeholder="分组名" value="${W.escapeHtml(g.name || '')}"${isDefault ? ' readonly' : ''}>
          <span class="up-count">${ups.length}个UP${isDefault ? ' · 默认组' : ''}</span>
          ${isDefault ? '' : this.favPicker(g.favoriteFolder, g.watchLater !== false)}
          ${isDefault ? '' : '<button class="row-del group-del" title="删除分组">×</button>'}
        </div>
        <div class="up-list">
          ${ups.map((u, ui) => {
            /* 只有默认组需要每个 UP 单独配置收藏夹 */
            const fav = (g.uidFavMap || {})[String(u)] || [];
            const showFav = isDefault;
            return `
            <div class="up-row" data-ui="${ui}">
              <span class="up-uid-text">${u}</span>
              <span class="up-name">${W.escapeHtml(upCacheName(cache, u) || '未获取名称')}</span>
              ${showFav ? `<span class="up-fav-slot" data-uid="${u}">${this.favPicker(fav, false)}</span>` : ''}
              <button class="up-del" title="移除该UP">×</button>
            </div>`;
          }).join('') || '<p class="empty-tip">暂无UP主</p>'}
        </div>
      </div>`;
    }).join('') : '<p class="empty-tip" style="grid-column:1/-1">暂无 UP 主分组，点击「添加分组」</p>';

    box.querySelectorAll('.target-card').forEach((card) => {
      const gi = Number(card.dataset.gi);
      const delBtn = card.querySelector('.group-del');
      if (delBtn) {
        delBtn.addEventListener('click', async () => {
          if (this.config.targets[gi]?.default) { toast('默认组不能删除', 'error'); return; }
          const grp = this.config.targets[gi] || {};
          const n = (grp.uids || []).length;
          const extra = n ? `（该分组内 ${n} 个 UP 主也会一并删除）` : '';
          if (!(await showConfirm(`确定要删除分组「${grp.name || ''}」吗？${extra}`))) return;
          this.config.targets.splice(gi, 1);
          this.renderTargets();
          this.autoSaveSoon();
        });
      }
      card.querySelector('.up-toggle').addEventListener('click', () => {
        this._collapsedGroups = this._collapsedGroups || new Set();
        if (this._collapsedGroups.has(gi)) this._collapsedGroups.delete(gi); else this._collapsedGroups.add(gi);
        this.renderTargets();
      });
      card.querySelectorAll('.up-row').forEach((row) => {
        const ui = Number(row.dataset.ui);
        row.querySelector('.up-del').addEventListener('click', () => {
          this.config.targets[gi].uids.splice(ui, 1);
          this.renderTargets();
          this.autoSaveSoon();
        });
        const nameEl = row.querySelector('.up-name');
        if (nameEl) {
          const uid = this.config.targets[gi].uids[ui];
          nameEl.title = uid ? '访问 UP 主主页' : '';
          nameEl.addEventListener('click', () => {
            if (uid) window.open('https://space.bilibili.com/' + uid, '_blank');
          });
        }
        /* 每个 UP 单独配置目标收藏夹（存到该组的 uidFavMap[uid]） */
        const favSlot = row.querySelector('.up-fav-slot');
        if (favSlot) {
          const uid = this.config.targets[gi].uids[ui];
          favSlot.querySelectorAll('input[type=checkbox]').forEach((cb) => {
            cb.addEventListener('change', async () => {
              const g = this.config.targets[gi];
              g.uidFavMap = g.uidFavMap || {};
              const opts = Array.from(favSlot.querySelectorAll('input:checked')).map((o) => o.value);
              g.uidFavMap[String(uid)] = opts.filter((v) => v !== 'watchlater').map(Number);
              await sendMessage('collect:config:set', { config: this.config });
            });
          });
        }
      });
      // 拖拽排序：仅左上角六点手柄可拖动
      attachHandleDrag(card, card.querySelector('.drag-handle'), 'gi', (toRaw, from) => {
        const arr = this.config.targets;
        // 先把当前 DOM 同步到 config（按当前 DOM 顺序）
        this.syncTargetsFromDom();
        if (from == null || from < 0 || from >= arr.length) return;
        /* toRaw 是「要插到它前面的那张卡片」的原始索引；null = 插到末尾 */
        let to = toRaw == null ? arr.length : toRaw;
        if (to === from) return;
        const [movedItem] = arr.splice(from, 1);
        /* 删除自己后，后面的元素前移一位 → 向下拖时目标索引要减 1 */
        if (to > from) to -= 1;
        arr.splice(to, 0, movedItem);
        if (this._collapsedGroups) this._collapsedGroups.clear();
        this._skipSync = true; // 重新渲染时跳过 sync，避免旧 DOM 顺序覆盖新 config
        this.renderTargets();
        this._skipSync = false;
        this.autoSaveSoon();
      });
    });
    this.refreshAddBar();
  },

  refreshAddBar() {
    const sel = $('#addTargetGroup');
    if (!sel) return;
    const list = this.config.targets || [];
    const prev = sel.value;
    /* 默认选中默认分组（default:true），没有默认组就选第一个 */
    const defaultIdx = list.findIndex((g) => g.default);
    const defaultVal = defaultIdx >= 0 ? String(defaultIdx) : (list.length ? '0' : '-1');
    sel.innerHTML = '<option value="-1">＋ 新建分组…</option>' + list.map((g, i) =>
      `<option value="${i}">${W.escapeHtml(g.name || `未命名${i + 1}`)}（${g.uids?.length || 0}个）</option>`).join('');
    /* 用户手动选过就保留，否则用默认组 */
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    else sel.value = defaultVal;
    // 新建分组时显示收藏夹选择
    const favBox = $('#addNewGroupFav');
    if (favBox) {
      favBox.innerHTML = this.favPicker([], false);
    }
  },

  async renderCollections() {
    // 重渲染前同步 DOM 输入（拖拽后跳过，避免旧 DOM 顺序覆盖新 config）
    // 注意：页面按「分组 + 黑名单区」重新排过版，DOM 顺序 != config 顺序，
    // 必须用卡片上的 data-ci（config 里的原始下标）回写，不能拿 DOM 下标当配置下标。
    if (!this._skipSyncColl) $$('#collectionGroups .target-card').forEach((card) => {
      const ci = Number(card.dataset.ci);
      const cur = this.config.collections && this.config.collections[ci];
      if (!Number.isInteger(ci) || ci < 0 || !cur) return;
      const fEl = card.querySelector('.fav-picker');
      if (fEl) {
        const opts = Array.from(fEl.querySelectorAll('input:checked')).map((o) => o.value);
        cur.watchLater = opts.includes('watchlater');
        cur.favoriteFolder = opts.filter((v) => v !== 'watchlater').map(Number);
      }
      const midEl = card.querySelector('.up-row .up-uid');
      if (midEl) cur.mid = Number(midEl.value) || null;
      const seasonEl = card.querySelector('.up-row .up-season');
      if (seasonEl) cur.seasonId = Number(seasonEl.value) || null;
    });
    const box = $('#collectionGroups');
    const cache = await Store.getUpNames();
    const list = this.config.collections || [];
    const upNameOf = (mid) => {
      if (!mid) return '';
      const raw = cache[String(mid)];
      if (raw == null || raw === '') return '';
      return typeof raw === 'object' ? (raw.name || '') : String(raw);
    };
    box.className = 'group-editor group-grid';
    const blackSet = new Set((this.config.collectionBlacklist || []).map(Number));
    const groupNames = this.config.collectionGroups || [];
    /* 按 group 字段归组；未分组的归「未分组」 */
    const groups = {};
    list.forEach((c, i) => {
      const g = c.group || '';
      if (!groups[g]) groups[g] = [];
      groups[g].push({ c, i });
    });

    const cardHtml = ({ c, i }) => {
      const midName = upNameOf(c.mid) || (c.mid ? '未获取名称' : '');
      const collTitle = c.seasonName || c.name || '（待获取合集名）';
      const isBlack = blackSet.has(Number(c.seasonId));
      return `
      <div class="target-card${isBlack ? ' is-black' : ''}" data-ci="${i}" data-season="${c.seasonId || ''}">
        <button class="row-del coll-del" title="删除">×</button>
        <div class="coll-title" title="${W.escapeHtml(collTitle)}">📚 ${W.escapeHtml(collTitle)}</div>
        <div class="coll-up-line">${c.mid ? '👤 UP主「' + W.escapeHtml(midName) + '」<span class="coll-mid">mid:' + c.mid + '</span>' : '<span class="coll-mid">仅 season_id（未绑定 UP 主）</span>'}</div>
        <div class="target-card-head">
          <span class="drag-handle" title="拖动排序">⠿</span>
          <label class="bl-toggle" title="勾选后该合集进入黑名单：只标记为已处理，不加入稍后再看/收藏夹，并移到列表末尾的「黑名单合集」区">
            <input type="checkbox" class="bl-check"${isBlack ? ' checked' : ''}> 黑名单
          </label>
          <select class="select select-sm coll-group-sel" title="合集分组">
            <option value="">未分组</option>
            ${groupNames.map((gn) => `<option value="${W.escapeHtml(gn)}"${c.group === gn ? ' selected' : ''}>${W.escapeHtml(gn)}</option>`).join('')}
          </select>
          ${this.favPicker(c.favoriteFolder, c.watchLater !== false)}
        </div>
        <div class="up-list">
          <div class="up-row coll-row">
            <input class="input input-sm up-season" value="${c.seasonId || ''}" placeholder="season_id（必填）">
            <input class="input input-sm up-uid" value="${c.mid || ''}" placeholder="UP mid（可选）">
          </div>
        </div>
      </div>`;
    };

    const order = ['', ...groupNames.filter((g) => groups[g])];
    const htmlParts = [];
    /* 黑名单合集的位置：
       - 已分组的合集：勾黑名单后仍留在原来的分组里，组内用「黑名单合集（N）」小节分隔；
       - 未分组的黑名单合集：统一收进列表最末尾的「黑名单合集（N）」区（按 config 顺序）。
       分组标题里的数量按该组的全部合集算（含黑名单）。 */
    order.forEach((g) => {
      const items = groups[g];
      if (!items || !items.length) return;
      const normal = items.filter(({ c }) => !blackSet.has(Number(c.seasonId)));
      const black = items.filter(({ c }) => blackSet.has(Number(c.seasonId)));
      if (g) {
        htmlParts.push(`<div class="coll-group-sep" style="grid-column:1/-1">📂 ${W.escapeHtml(g)}（${items.length}）</div>`);
        normal.forEach((it) => htmlParts.push(cardHtml(it)));
        if (black.length) {
          htmlParts.push(`<div class="coll-blacklist-sep" style="grid-column:1/-1">黑名单合集（${black.length}）</div>`);
          black.forEach((it) => htmlParts.push(cardHtml(it)));
        }
      } else {
        normal.forEach((it) => htmlParts.push(cardHtml(it)));
      }
    });
    const ungroupedBlack = [];
    list.forEach((c, i) => {
      if ((c.group || '') === '' && blackSet.has(Number(c.seasonId))) ungroupedBlack.push({ c, i });
    });
    if (ungroupedBlack.length) {
      htmlParts.push(`<div class="coll-blacklist-sep" style="grid-column:1/-1">黑名单合集（${ungroupedBlack.length}）</div>`);
      ungroupedBlack.forEach((it) => htmlParts.push(cardHtml(it)));
    }

    box.innerHTML = list.length
      ? htmlParts.join('')
      : '<p class="empty-tip" style="grid-column:1/-1">暂无合集，用上方「添加合集」或「从 UP 主选择」添加</p>';


    box.querySelectorAll('.target-card').forEach((card) => {
      const ci = Number(card.dataset.ci);
      card.querySelector('.coll-del').addEventListener('click', async () => {
        const cur = this.config.collections[ci] || {};
      const label = cur.seasonName || cur.name || `season:${cur.seasonId}`;
        if (!(await showConfirm(`确定要删除合集「${label}」吗？`))) return;
        this.config.collections.splice(ci, 1);
        this.renderCollections();
        this.autoSaveSoon();
      });
      /* 合集分组切换 */
      const gsel = card.querySelector('.coll-group-sel');
      if (gsel) {
        gsel.addEventListener('change', async () => {
          const idx = Number(card.dataset.ci);
          if (!this.config.collections[idx]) return;
          this.config.collections[idx].group = gsel.value || '';
          await sendMessage('collect:config:set', { config: this.config });
          this.renderCollections();
        });
      }
      /* 黑名单开关：勾选后该合集进入黑名单（只标记已处理，不加入稍后再看/收藏夹） */
      const blCheck = card.querySelector('.bl-check');
      if (blCheck) {
        blCheck.addEventListener('change', async () => {
          /* 用输入框里当前的 season_id（用户可能刚改过，dataset 还是渲染时的旧值） */
          const sid = Number(card.querySelector('.up-row .up-season')?.value) || 0;
          if (!sid) return;
          this.config.collectionBlacklist = this.config.collectionBlacklist || [];
          const idx = this.config.collectionBlacklist.indexOf(sid);
          if (blCheck.checked) {
            if (idx < 0) this.config.collectionBlacklist.push(sid);
            card.classList.add('is-black');
          } else {
            if (idx >= 0) this.config.collectionBlacklist.splice(idx, 1);
            card.classList.remove('is-black');
          }
          await sendMessage('collect:config:set', { config: this.config });
          this.renderCollections();
          this.renderBlacklist();
        });
      }
      // 拖拽排序：仅左上角六点手柄可拖动
      attachHandleDrag(card, card.querySelector('.drag-handle'), 'ci', (toRaw, from) => {
        const arr = this.config.collections;
        // 先同步当前 DOM 到 config（DOM 顺序可能因分组/黑名单重排，按 data-ci 回写）
        $$('#collectionGroups .target-card').forEach((cEl) => {
          const ci = Number(cEl.dataset.ci);
          const item = Number.isInteger(ci) && ci >= 0 ? arr[ci] : null;
          if (!item) return;
          const fEl = cEl.querySelector('.fav-picker');
          if (fEl) {
            const opts = Array.from(fEl.querySelectorAll('input:checked')).map((o) => o.value);
            item.watchLater = opts.includes('watchlater');
            item.favoriteFolder = opts.filter((v) => v !== 'watchlater').map(Number);
          }
          const midEl = cEl.querySelector('.up-row .up-uid');
          if (midEl) item.mid = Number(midEl.value) || null;
          const seasonEl = cEl.querySelector('.up-row .up-season');
          if (seasonEl) item.seasonId = Number(seasonEl.value) || null;
        });
        if (from == null || from < 0 || from >= arr.length) return;
        let to = toRaw == null ? arr.length : toRaw;
        if (to === from) return;
        const [movedItem] = arr.splice(from, 1);
        if (to > from) to -= 1;
        arr.splice(to, 0, movedItem);
        this._skipSyncColl = true;
        this.renderCollections();
        this._skipSyncColl = false;
        this.autoSaveSoon();
      });
    });
  },

  async fetchUpNames(silent = false) {
    if (!silent) toast('开始获取 UP 名称…');
    const allUids = new Set();
    (this.config.targets || []).forEach((t) => (t.uids || []).forEach((u) => allUids.add(u)));
    (this.config.collections || []).forEach((c) => { if (c.mid) allUids.add(c.mid); });
    /* 统计页里的 UP 也要覆盖（可能有历史记录里已不在 targets 的） */
    try {
      const st = await sendMessage('collect:stats');
      if (st && st.success && Array.isArray(st.perUp)) {
        st.perUp.forEach((u) => { if (u && u.uid) allUids.add(u.uid); });
      }
    } catch (e) { /* ignore */ }
    const cache = await Store.getUpNames();
    // 清理历史 bug 留下的无效占位（name 等于 UID 数字本身），这些需要重新请求
    let cleaned = 0;
    Object.keys(cache).forEach((k) => {
      if (cache[k] === String(Number(k))) { delete cache[k]; cleaned++; }
    });
    if (cleaned) await Store.setUpNames(cache);
    /* 需要重新获取的条件：
       - 缓存里没有这个 uid
       - 缓存是旧版字符串格式（没有 face）
       - 缓存是对象但 face 为空（之前没拿到头像） */
    const todo = [...allUids].filter((u) => {
      const v = cache[u];
      if (!v) return true;
      if (typeof v !== 'object') return true;       // 旧字符串格式
      if (!v.face) return true;                     // 对象但缺 face
      return false;
    });
    // 没有缺名称的 UP 时不发起请求；静默模式下也不弹提示
    if (!todo.length) {
      if (!silent) { toast('名称已是最新', 'success'); this.renderTargets(); this.renderCollections(); this.renderManage(); }
      return;
    }
    // 通过 SW 批量获取（SW 里有 WBI 签名和登录态）
    try {
      const resp = await sendMessage('collect:upInfoBatch', { uids: todo });
      if (resp.success) {
        const info = resp.info || {};
        Object.entries(info).forEach(([uid, item]) => {
          if (item && item.name) {
            /* 存 { name, face } 对象，供采集统计显示头像 */
            cache[uid] = { name: item.name, face: item.face || '' };
          }
        });
        await Store.setUpNames(cache);
        const got = Object.values(info).filter((i) => i.name).length;
        if (!silent) toast(`已获取 ${got}/${todo.length} 个 UP 名称`, 'success');
      } else if (!silent) {
        toast(resp.error || '获取失败', 'error');
      }
    } catch (e) {
      if (!silent) toast('获取失败：' + (e.message || e), 'error');
    }
    this.renderTargets();
    this.renderCollections();
    this.renderManage();
  },

  async fetchCollectionNames(force = false) {
    const list = this.config.collections || [];
    let got = 0;
    for (const c of list) {
      /* mid 可选：只填 season_id 也能取合集名（接口不需要 mid） */
      if (!c.seasonId) continue;
      /* force=true 时强制重新获取（以 B 站合集自带的真实名称为准） */
      if (!force) {
        if (!c.seasonName && c.name) c.seasonName = c.name;
        if (c.seasonName) continue;
      }
      try {
        const resp = await sendMessage('collect:seasonInfo', { mid: c.mid || null, seasonId: c.seasonId });
        if (resp.success && resp.name) {
          /* 合集自带名称：去掉 B 站给合集加的前缀「合集·」/「合集：」 */
          const clean = String(resp.name).replace(/^合集\s*[·：:]\s*/, '').trim();
          if (clean && clean !== c.seasonName) { c.seasonName = clean; got++; }
        }
      } catch (_) {}
    }
    if (got) {
      await sendMessage('collect:config:set', { config: this.config });
      this.renderCollections();
      toast(`已获取 ${got} 个合集名称`, 'success');
    }
  },

  /* ==================== 合集添加：三种方式 ==================== */

  /* 统一的添加入口：避免重复添加同一个 season_id */
  async addCollectionBySeason(seasonId, opts = {}) {
    const sid = Number(seasonId);
    if (!sid || !Number.isFinite(sid)) { toast('season_id 无效', 'error'); return false; }
    const exists = (this.config.collections || []).some((c) => Number(c.seasonId) === sid);
    if (exists) { toast(`合集 ${sid} 已在订阅列表里`, 'error'); return false; }

    this.config.collections = this.config.collections || [];
    this.config.collections.push({
      name: opts.name || '',
      seasonName: opts.seasonName || '',
      mid: opts.mid ? Number(opts.mid) : null,   // mid 可选
      seasonId: sid,
      watchLater: opts.watchLater !== false,
      favoriteFolder: opts.favoriteFolder || null,
    });

    await sendMessage('collect:config:set', { config: this.config });
    this.renderCollections();
    /* 补全合集名（后台接口只需要 season_id） */
    this.fetchCollectionNames();
    toast(`已添加合集 ${sid}`, 'success');
    return true;
  },

  /* 方式②：按 UID / 昵称 或 分组 找 UP 主，拉他的合集列表 */
  async loadUpSeasons(input) {
    const box = $('#upSeasonsBox');
    if (!box) return;
    const raw = String(input || '').trim();
    if (!raw) { toast('请输入 UP 主 UID 或昵称', 'error'); return; }

    let mid = null;
    if (/^\d+$/.test(raw)) {
      mid = Number(raw);
    } else {
      /* 昵称：先在「UP主分组」里匹配（本地数据，快），再查关注列表 */
      const groups = (this.config.targets || []);
      const upNames = await Store.getUpNames().catch(() => ({}));
      const nameOf = (m) => {
        const v = upNames[String(m)];
        return typeof v === 'object' ? (v && v.name) || '' : String(v || '');
      };
      for (const g of groups) {
        for (const u of (g.uids || [])) {
          if (nameOf(u).includes(raw)) { mid = Number(u); break; }
        }
        if (mid) break;
      }
      if (!mid) {
        box.innerHTML = '<p class="empty-tip">正在按昵称查找…</p>';
        try {
          const r = await sendMessage('collect:followings', { page: 1, pageSize: 50 });
          const list = (r && r.list) || [];
          const hit = list.find((f) => (f.uname || '').includes(raw));
          if (hit) mid = hit.mid;
        } catch (e) { /* ignore */ }
      }
      if (!mid) {
        box.innerHTML = '<p class="empty-tip">没找到这个昵称，请直接填 UID</p>';
        return;
      }
    }

    box.innerHTML = '<p class="empty-tip">正在获取合集列表…</p>';
    try {
      const r = await sendMessage('collect:upSeasons', { mid });
      if (!r || !r.success) {
        box.innerHTML = `<p class="empty-tip">获取失败：${W.escapeHtml((r && r.error) || '未知错误')}</p>`;
        return;
      }
      const seasons = r.seasons || [];
      if (!seasons.length) {
        box.innerHTML = `<p class="empty-tip">UP 主 ${mid} 没有公开的合集/系列</p>`;
        return;
      }
      this._renderSeasonPicks(box, seasons, mid);
    } catch (e) {
      box.innerHTML = `<p class="empty-tip">获取失败：${W.escapeHtml(e.message)}</p>`;
    }
  },

  /* 方式②的「分组下拉」：选了分组就列出该组所有 UP 主，点名字看他的合集 */
  renderUpGroupOptions() {
    const sel = $('#addCollGroupSelect');
    if (!sel) return;
    const groups = this.config.targets || [];
    sel.innerHTML = '<option value="">选择分组…</option>' + groups.map((g, i) =>
      `<option value="${i}">${W.escapeHtml(g.name || ('分组 ' + (i + 1)))}（${(g.uids || []).length}）</option>`
    ).join('');
  },

  async showGroupUps(groupIndex) {
    const box = $('#upSeasonsBox');
    if (!box) return;
    const g = (this.config.targets || [])[Number(groupIndex)];
    if (!g) { box.innerHTML = '<p class="empty-tip">请选择分组</p>'; return; }
    const uids = g.uids || [];
    if (!uids.length) { box.innerHTML = '<p class="empty-tip">该分组还没有 UP 主</p>'; return; }

    const upNames = await Store.getUpNames().catch(() => ({}));
    const nameOf = (m) => {
      const v = upNames[String(m)];
      return typeof v === 'object' ? (v && v.name) || '' : String(v || '');
    };

    box.innerHTML = `<div class="season-pick-list">${uids.map((u) => {
        const name = nameOf(u) || ('UID ' + u);
        return `<div class="season-pick up-pick" data-mid="${u}">
          <div class="sp-main">
            <div class="sp-title">${W.escapeHtml(name)}</div>
            <div class="sp-meta">mid: ${u}</div>
          </div>
          <span class="sp-add">看合集</span>
        </div>`;
      }).join('')}</div>`;

    box.querySelectorAll('.up-pick').forEach((el) => {
      el.addEventListener('click', () => {
        this.loadUpSeasons(el.dataset.mid);
      });
    });
  },

  /* 方式③：从「我订阅的合集」里选（B 站账号里点过订阅的合集） */
  async loadCollectedSeasons(force = false) {
    const box = $('#subSeasonsBox');
    if (!box) return;
    if (!force && this._collectedCache) { this.renderCollectedSeasons($('#subSeasonSearch')?.value || ''); return; }

    box.innerHTML = '<p class="empty-tip">正在获取我订阅的合集…</p>';
    try {
      const r = await sendMessage('collect:collectedSeasons', { page: 1, pageSize: 50 });
      if (!r || !r.success) {
        box.innerHTML = `<p class="empty-tip">获取失败：${W.escapeHtml((r && r.error) || '未知错误')}</p>`;
        return;
      }
      /* 只保留合集（type=21 / 有 season 信息） */
      const seasons = (r.seasons || []).filter((s) => s.isSeason || s.type === 21);
      this._collectedCache = seasons;
      if (!seasons.length) {
        box.innerHTML = '<p class="empty-tip">你在 B 站还没有订阅任何合集</p>';
        return;
      }
      this.renderCollectedSeasons($('#subSeasonSearch')?.value || '');
    } catch (e) {
      box.innerHTML = `<p class="empty-tip">获取失败：${W.escapeHtml(e.message)}</p>`;
    }
  },

  /* 渲染 B 站已订阅合集（可点击添加） */
  renderCollectedSeasons(keyword = '') {
    const box = $('#subSeasonsBox');
    if (!box) return;
    const all = this._collectedCache || [];
    const kw = String(keyword || '').trim().toLowerCase();
    const list = kw
      ? all.filter((s) => String(s.id).includes(kw)
        || (s.title || '').toLowerCase().includes(kw)
        || (s.ownerName || '').toLowerCase().includes(kw))
      : all;

    if (!list.length) {
      box.innerHTML = '<p class="empty-tip">没有匹配的合集</p>';
      return;
    }

    box.innerHTML = `<div class="season-pick-list">${list.map((s) => {
      const added = (this.config.collections || []).some((c) => Number(c.seasonId) === Number(s.id));
      return `
        <div class="season-pick${added ? ' added' : ''}" data-sid="${s.id}" data-mid="${s.ownerMid || ''}" data-title="${W.escapeHtml(s.title || '')}">
          ${s.cover ? `<img class="sp-cover" src="${W.escapeHtml(s.cover)}" alt="" loading="lazy">` : '<div class="sp-cover"></div>'}
          <div class="sp-main">
            <div class="sp-title" title="${W.escapeHtml(s.title || '')}">${W.escapeHtml(s.title || '(无标题)')}</div>
            <div class="sp-meta">${s.media_count || 0} 个${s.ownerName ? ' · ' + W.escapeHtml(s.ownerName) : ''} · id:${s.id}</div>
          </div>
          <span class="sp-add">${added ? '已添加' : '＋ 添加'}</span>
        </div>`;
    }).join('')}</div>`;

    box.querySelectorAll('.season-pick:not(.added)').forEach((el) => {
      el.addEventListener('click', async () => {
        const ok = await this.addCollectionBySeason(el.dataset.sid, {
          seasonName: el.dataset.title, mid: el.dataset.mid,
        });
        if (ok) {
          el.classList.add('added');
          const badge = el.querySelector('.sp-add');
          if (badge) badge.textContent = '已添加';
        }
      });
    });
  },

  /* 渲染合集候选卡片（可点击添加） */
  _renderSeasonPicks(box, seasons, mid) {
    const exists = new Set((this.config.collections || []).map((c) => Number(c.seasonId)));
    box.innerHTML = `<div class="season-pick-list">${seasons.map((s) => {
      const added = exists.has(Number(s.id));
      const typeLabel = s.type === 'series' ? '列表' : '合集';
      return `
        <div class="season-pick${added ? ' added' : ''}" data-sid="${s.id}" data-mid="${s.mid || mid || ''}" data-title="${W.escapeHtml(s.title || '')}">
          ${s.cover ? `<img class="sp-cover" src="${W.escapeHtml(s.cover)}" alt="" loading="lazy">` : '<div class="sp-cover"></div>'}
          <div class="sp-main">
            <div class="sp-title" title="${W.escapeHtml(s.title || '')}">${W.escapeHtml(s.title || '(无标题)')}</div>
            <div class="sp-meta">${typeLabel} · ${s.total || 0} 个 · id:${s.id}</div>
          </div>
          <span class="sp-add">${added ? '已添加' : '＋ 添加'}</span>
        </div>`;
    }).join('')}</div>`;

    box.querySelectorAll('.season-pick:not(.added)').forEach((el) => {
      el.addEventListener('click', async () => {
        const sid = el.dataset.sid;
        const title = el.dataset.title;
        const m = el.dataset.mid;
        const ok = await this.addCollectionBySeason(sid, { seasonName: title, mid: m });
        if (ok) {
          el.classList.add('added');
          const badge = el.querySelector('.sp-add');
          if (badge) badge.textContent = '已添加';
        }
      });
    });
  },

  /* 黑名单已改成「订阅合集卡片上的开关」，不再有独立列表。
     这里保留函数名做兼容：把黑名单状态同步到卡片上（勾选框 + is-black 样式）。 */
  renderBlacklist() {
    const list = (this.config.collectionBlacklist || []).map(Number);
    $$('#collectionGroups .target-card').forEach((card) => {
      const sid = Number(card.querySelector('.up-row .up-season')?.value) || Number(card.dataset.season);
      const on = list.includes(sid);
      card.classList.toggle('is-black', on);
      const cb = card.querySelector('.bl-check');
      if (cb && cb.checked !== on) cb.checked = on;
    });
  },

  collectForm() {
    const readFav = (card) => {
      const opts = Array.from(card.querySelectorAll('.fav-picker input:checked')).map((o) => o.value);
      return {
        watchLater: opts.includes('watchlater'),
        favoriteFolder: opts.filter((v) => v !== 'watchlater').map(Number),
      };
    };
    const targets = $$('#targetGroups .target-card').map((card, gi) => {
      const f = readFav(card);
      const orig = (this.config.targets || [])[gi] || {};
      const uidFavMap = {};
      card.querySelectorAll('.up-row').forEach((row) => {
        const uid = row.querySelector('.up-uid-text')?.textContent.trim();
        const slot = row.querySelector('.up-fav-slot');
        if (uid && slot) {
          const opts = Array.from(slot.querySelectorAll('input:checked')).map((o) => o.value);
          uidFavMap[uid] = opts.filter((v) => v !== 'watchlater').map(Number);
        }
      });
      return {
        name: card.querySelector('.t-name').value.trim() || '未命名分组',
        uids: Array.from(card.querySelectorAll('.up-row .up-uid-text')).map((el) => Number(el.textContent.trim())).filter((n) => n > 0),
        watchLater: f.watchLater,
        favoriteFolder: f.favoriteFolder,
        default: !!orig.default,
        uidFavMap,
      };
    });
    /* 合集卡片在页面上按「分组 + 黑名单区」重排过，DOM 顺序 != config 顺序：
       必须用卡片上的 data-ci（config 原始下标）回填，才能保住每个合集的名字/分组/顺序。
       以前按 DOM 下标取 orig，一分组或一进黑名单，保存后 seasonId 就会跟标题错配。 */
    const collections = [];
    $$('#collectionGroups .target-card').forEach((card) => {
      const ci = Number(card.dataset.ci);
      if (!Number.isInteger(ci) || ci < 0) return;
      const f = readFav(card);
      const orig = (this.config.collections || [])[ci] || {};
      const seasonId = Number(card.querySelector('.up-row .up-season')?.value) || null;
      if (!seasonId) return;   // 只要 season_id 就够了，mid 可选
      collections[ci] = {
        name: orig.name || '',
        seasonName: orig.seasonName || '',
        group: orig.group || '',
        mid: Number(card.querySelector('.up-row .up-uid')?.value) || null,
        seasonId,
        watchLater: f.watchLater,
        favoriteFolder: f.favoriteFolder,
      };
    });
    return {
      targets, collections: collections.filter(Boolean),
      collectionGroups: (this.config && this.config.collectionGroups) || [],
      /* 黑名单以前没写进 collectForm，任何一次自动保存都会把它清空 —— 必须原样带上 */
      collectionBlacklist: Array.isArray(this.config && this.config.collectionBlacklist)
        ? this.config.collectionBlacklist.map(Number).filter(Boolean) : [],
      /* 视频过滤规则页面已移除，保留配置字段但不再从 DOM 读取 */
      videoFilters: (this.config && this.config.videoFilters) || { enabled: false, mode: 'blacklist', titleKeywords: [], collectionNames: [], upUids: [], collectionIds: [] },
      since: $('#collectSince').value.trim(),
      pageSize: Number($('#collectPageSize').value) || 50,
      interval: Number($('#collectInterval').value) || 300,
      autoPoll: $('#collectAutoPoll').checked,
      includeCharge: !!$('#collectChargeVideo')?.checked,
      waitChargeFree: $('#collectWaitFree') ? $('#collectWaitFree').checked : true,
    };
  },

  /* 自动保存触发：改完 config 后调用；自动保存关闭时不动 */
  autoSaveSoon(delay = 300) {
    if (!this._autoSave) return;
    clearTimeout(this._autoSaveTimer);
    this._autoSaveTimer = setTimeout(() => this.saveConfig({ silent: true }), delay);
  },

  /* 保存追更配置。
     opts.silent = true：自动保存用——不弹「保存成功」toast、不动保存按钮、不重渲染（避免打断输入），
     只在底部 hint 上悄悄更新「已自动保存 HH:MM:SS」。
     手动点「保存追更配置」时不传 silent，仍会有保存成功提示和按钮反馈。 */
  async saveConfig(opts = {}) {
    const silent = !!opts.silent;
    const btn = $('#btnSaveCollectConfig');
    const oldText = btn.textContent;
    if (!silent) {
      btn.disabled = true;
      btn.textContent = '保存中…';
    }
    try {
      const cfg = this.collectForm();
      const resp = await sendMessage('collect:config:set', { config: cfg });
      if (!resp.success) throw new Error(resp.error || '未知错误');
      // 保存后立即从 SW 读回验证
      const verify = await sendMessage('collect:config:get');
      if (verify.success) {
        this.config = verify.config;
      } else {
        this.config = cfg;
      }
      const tCount = (this.config.targets || []).length;
      const cCount = (this.config.collections || []).length;
      const hint = $('#collectSaveHint');
      if (hint) hint.textContent = `${silent ? '已自动保存' : '已保存'} ${new Date().toLocaleTimeString()}（${tCount}分组/${cCount}合集）`;
      if (silent) return true;
      btn.textContent = '已保存 ✓';
      btn.classList.add('btn-success');
      toast(`保存成功：${tCount} 个分组、${cCount} 个合集`, 'success');
      // 重新渲染以应用回读的 config
      this.renderTargets();
      this.renderCollections();
      this.renderManage();
      setTimeout(() => { btn.textContent = oldText; btn.classList.remove('btn-success'); btn.disabled = false; }, 1800);
      return true;
    } catch (e) {
      if (silent) {
        /* 自动保存失败要让人知道，但同一条错误 30 秒内只弹一次，避免刷屏 */
        const msg = e.message || String(e);
        const hint = $('#collectSaveHint');
        if (hint) hint.textContent = '自动保存失败：' + msg;
        const now = Date.now();
        if (this._lastAutoSaveErr !== msg || now - (this._lastAutoSaveErrAt || 0) > 30000) {
          this._lastAutoSaveErr = msg;
          this._lastAutoSaveErrAt = now;
          toast('自动保存失败：' + msg, 'error');
        }
        return false;
      }
      btn.textContent = '保存失败';
      btn.classList.add('btn-danger');
      toast('保存失败：' + (e.message || e), 'error');
      $('#collectSaveHint').textContent = '保存失败：' + (e.message || e);
      setTimeout(() => { btn.textContent = oldText; btn.classList.remove('btn-danger'); btn.disabled = false; }, 2000);
      return false;
    }
  },

  async run(dryRun) {
    const resp = await sendMessage('collect:run', { dryRun });
    if (resp.success) {
      const pendingPart = resp.pending ? `，待免费 ${resp.pending}` : '';
      toast(`本轮完成：新增 ${resp.newVideos}${pendingPart}，过滤 ${resp.filtered}，耗时 ${resp.elapsed}s`, 'success');
    } else { toast(resp.error || '采集失败', 'error'); }
    await this.refreshStatus(); await this.loadLogs(); await this.refreshStats();
  },

  startStatusPoll() {
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = setInterval(() => { this.refreshStatus(); this.loadLogs(); }, 1200);
  },

  async refreshStatus() {
    const resp = await sendMessage('collect:polling:status');
    if (!resp.success) return;
    const el = $('#collectStatus');
    if (resp.collectRunning) el.textContent = '正在采集：' + (resp.currentTarget || '…');
    else if (resp.pollingOn) el.textContent = `定时追更中 · 上次 ${resp.lastRunAt || '—'}`;
    else el.textContent = '定时追更已关闭';
    if (resp.blockedReason) el.textContent = '受阻：' + resp.blockedReason;
  },

  _logShowCount: 30,
  async loadLogs() {
    const resp = await sendMessage('collect:logs:get');
    const all = (resp.logs || []).slice().reverse();
    const show = all.slice(0, this._logShowCount);
    $('#collectLogs').innerHTML = show.map((l) =>
      `<div class="log-line ${l.level}">${new Date(l.ts).toLocaleTimeString()} [${l.level}] ${W.escapeHtml(l.message)}</div>`).join('')
      || '<p class="empty-tip">暂无日志</p>';
    const more = $('#btnLoadMoreLogs');
    if (more) more.style.display = all.length > this._logShowCount ? 'block' : 'none';
  },

  _statSort: 'default',
  _statDir: 'desc',
  _showDeleted: false,
  /* 追更管理页状态 */
  _manageGroup: 0,
  _manageTarget: null,
  _manageSelected: new Set(),
  _manageSearch: '',
  _manageNames: null,
  _manageStatMap: {},
  async refreshStats() {
    const resp = await sendMessage('collect:stats');
    if (!resp.success) return;
    /* 没有有效 uid 的脏记录（例如只填 season_id 的合集历史标记）不算 UP，直接忽略 */
    const per = (resp.perUp || []).filter((u) => u && Number.isFinite(Number(u.uid)) && Number(u.uid) > 0);
    const upNames = await Store.getUpNames();
    const fmtTime = (ts) => {
      if (!ts) return '无记录';
      const d = new Date(ts);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    /* 「已删除UP」= 以前采集过、有历史记录，但现在已经不在 UP主分组 / 合集追更配置里的 UP。
       「显示已删除UP」关闭时只显示当前配置里还在追更的 UP；打开后才把历史记录里的也列出来。 */
    const tracked = new Set();
    ((this.config && this.config.targets) || []).forEach((g) => {
      ((g && g.uids) || []).forEach((u) => { const n = Number(u); if (n > 0) tracked.add(n); });
    });
    ((this.config && this.config.collections) || []).forEach((c) => {
      const n = Number(c && c.mid); if (n > 0) tracked.add(n);
    });
    const list = this._showDeleted ? per : per.filter((u) => tracked.has(Number(u.uid)));
    const dir = this._statDir === 'asc' ? 1 : -1;
    let sorted;
    if (this._statSort === 'default') {
      /* 默认顺序：按 UP主分组配置里的顺序（targets → uids 依次），未在配置里的排最后 */
      const order = new Map();
      let idx = 0;
      (this.config?.targets || []).forEach((g) => (g.uids || []).forEach((u) => {
        if (!order.has(Number(u))) order.set(Number(u), idx++);
      }));
      sorted = list.slice().sort((a, b) => {
        const ai = order.has(Number(a.uid)) ? order.get(Number(a.uid)) : 99999;
        const bi = order.has(Number(b.uid)) ? order.get(Number(b.uid)) : 99999;
        return ai - bi;
      });
    } else {
      sorted = list.slice().sort((a, b) => this._statSort === 'count'
        ? dir * ((b.count - a.count) || (b.lastAt - a.lastAt))
        : dir * ((b.lastAt - a.lastAt) || (b.count - a.count)));
    }

    $('#collectStats').innerHTML =
      sorted.map((u) => {
        const name = upCacheName(upNames, u.uid) || u.name || `UID ${u.uid}`;
        const face = upCacheFace(upNames, u.uid);
        const noRecord = !u.count && !u.lastAt;
        const isDeleted = !tracked.has(Number(u.uid));
        return `<div class="stat-block stat-block-up${isDeleted ? ' is-deleted' : ''}" data-uid="${u.uid}" title="${isDeleted ? '已删除UP：已不在分组 / 合集追更配置里' : '点击头像或名字打开UP主页'}">
          <button class="stat-del" data-uid="${u.uid}" title="从分组删除">×</button>
          ${face ? `<img class="stat-up-face" src="${W.escapeHtml(face)}" alt="" loading="lazy" title="打开UP主页" onerror="this.style.display='none'">` : '<div class="stat-up-face" title="打开UP主页"></div>'}
          <div class="stat-up-name" title="UID ${u.uid} · 点击打开UP主页">${W.escapeHtml(name)}</div>
          <b>${u.count}</b>
          <div class="stat-up-time">${noRecord ? '无记录' : '上次：' + fmtTime(u.lastAt)}</div>
        </div>`;
      }).join('') +
      /* 汇总块放到右侧 */
      `<div class="stat-summary-right">
        ${resp.pending ? `<div class="stat-block stat-pending" title="抢先看视频，等免费后自动加入"><b>${resp.pending}</b>待免费视频</div>` : ''}
        <div class="stat-block stat-total"><b>${resp.total}</b>已处理视频</div>
      </div>`;
    /* 追更管理页显示着的话，统计（已添加数量 / 上次添加时间）也跟着刷新 */
    if ($('#tab-manage') && $('#tab-manage').classList.contains('active')) this.renderManage();
  },

  async removeUpFromStat(uid) {
    if (!this.config) return;
    if (!(await showConfirm(`从分组中删除该 UP（UID ${uid}）？`))) return;
    this.config.targets.forEach((g) => {
      if (Array.isArray(g.uids)) g.uids = g.uids.filter((x) => Number(x) !== Number(uid));
    });
    this.config.collections = (this.config.collections || []).filter((c) => Number(c.mid) !== Number(uid));
    const resp = await sendMessage('collect:config:set', { config: this.config });
    if (!resp.success) { toast(resp.error || '保存失败', 'error'); return; }
    await this.loadConfig();
    await this.refreshStats();
    toast('已从分组删除', 'success');
  },

  async loadFollowings(loadAll = false) {
    const kw = $('#followingSearch').value.trim();
    const pageSize = loadAll ? 500 : 100;
    const resp = await sendMessage('collect:followings', { page: 1, pageSize, keyword: kw });
    if (!resp.success) { $('#followingList').innerHTML = `<p class="empty-tip">${W.escapeHtml(resp.error)}</p>`; return; }
    let list = resp.list || [];
    /* 过滤掉本次会话里已取关但服务器还没同步掉的 UP（B 站关注列表有延迟） */
    if (this._unfollowedMids && this._unfollowedMids.size) {
      list = list.filter((f) => !this._unfollowedMids.has(Number(f.mid)));
    }
    this.followings = list;
    this._followingsAll = loadAll;
    this.renderFollowings();
  },

  async renderFollowings() {
    const el = $('#followingList');
    const hidden = await Store.getHiddenFollowings();
    const showHidden = this._showHidden || false;
    let list = this.followings;
    if (!showHidden) list = list.filter((f) => !hidden.includes(f.mid));
    if (!list.length) { el.innerHTML = `<p class="empty-tip">${showHidden ? '没有已隐藏的UP主' : '无关注 UP主'}</p>`; return; }
    el.innerHTML = list.map((f) => {
      const isHidden = hidden.includes(f.mid);
      return `
      <div class="following-item" data-mid="${f.mid}">
        <label class="follow-check"><input type="checkbox" class="act-check" value="${f.mid}"></label>
        ${f.face ? `<img class="following-face" src="${f.face}" loading="lazy">` : '<div class="following-face"></div>'}
        <div class="following-info"><div class="following-name">${W.escapeHtml(f.uname)}</div>
        <div class="following-sign">${W.escapeHtml(f.sign || '')}</div></div>
        <div class="following-actions">
          <button class="btn btn-sm btn-ghost act-add" title="加入新分组">＋分组</button>
          <button class="btn btn-sm ${isHidden ? 'btn-primary' : 'btn-ghost'} act-toggle-hidden" title="${isHidden ? '恢复显示' : '不再显示'}">${isHidden ? '恢复' : '隐藏'}</button>
          <button class="btn btn-sm btn-danger act-unfollow" title="取消关注">取关</button>
        </div>
      </div>`;
    }).join('');
    el.querySelectorAll('.act-add').forEach((b) => b.addEventListener('click', (e) => this.addToGroup(Number(b.closest('.following-item').dataset.mid), e.currentTarget)));
    el.querySelectorAll('.act-toggle-hidden').forEach((b) => b.addEventListener('click', async () => {
      const mid = Number(b.closest('.following-item').dataset.mid);
      const h = await Store.getHiddenFollowings();
      const idx = h.indexOf(mid);
      if (idx >= 0) h.splice(idx, 1); else h.push(mid);
      await Store.setHiddenFollowings(h);
      this.renderFollowings();
    }));
    el.querySelectorAll('.act-unfollow').forEach((b) => b.addEventListener('click', async () => {
      const mid = Number(b.closest('.following-item').dataset.mid);
      const ok = await showConfirm('确定取消关注该 UP 主吗？');
      if (!ok) return;
      const r = await sendMessage('collect:unfollow', { mid });
      r.success ? (toast('已取关', 'success'), this.loadFollowings()) : toast(r.error, 'error');
    }));
    this.syncFollowingSelectAll();
  },

  syncFollowingSelectAll() {
    const all = $$('#followingList .act-check');
    const checked = $$('#followingList .act-check:checked');
    const box = $('#followingSelectAll');
    if (!box) return;
    box.checked = all.length > 0 && all.length === checked.length;
    box.indeterminate = checked.length > 0 && checked.length < all.length;
  },

  chooseGroup(anchorEl) {
    return new Promise((resolve) => {
      const existing = this.config.targets || [];
      const items = existing.map((g, i) => `<button class="add-group-item" data-gi="${i}">${W.escapeHtml(g.name || `未命名${i+1}`)}（${g.uids?.length||0}个UP）</button>`).join('');
      const pop = document.createElement('div');
      pop.className = 'add-group-pop';
      pop.innerHTML = `<div class="add-group-title">选择要加入的分组</div>${items || '<div class="empty-tip">暂无分组</div>'}<button class="add-group-item add-group-new" data-gi="-1">＋ 新建分组</button>`;
      document.body.appendChild(pop);
      const r = anchorEl.getBoundingClientRect();
      pop.style.top = (r.bottom + window.scrollY + 4) + 'px';
      pop.style.left = (r.right + window.scrollX - pop.offsetWidth) + 'px';
      let settled = false;
      const onDoc = (e) => { if (!pop.contains(e.target)) { if (!settled) { settled = true; resolve(null); } pop.remove(); document.removeEventListener('click', onDoc); } };
      pop.addEventListener('click', (e) => {
        const item = e.target.closest('.add-group-item');
        if (!item) return;
        const gi = Number(item.dataset.gi);
        if (gi === -1) {
          const name = prompt('新分组名：', '新分组');
          if (!name) { settled = true; resolve(null); pop.remove(); document.removeEventListener('click', onDoc); return; }
          this.config.targets.push({ name, uids: [], watchLater: true, favoriteFolder: [] });
          const newGi = this.config.targets.length - 1;
          settled = true; resolve(newGi);
        } else {
          settled = true; resolve(gi);
        }
        pop.remove(); document.removeEventListener('click', onDoc);
      });
      setTimeout(() => document.addEventListener('click', onDoc), 0);
    });
  },

  async addMidsToGroup(mids, gi) {
    const g = this.config.targets[gi];
    if (!g) return;
    g.uids = g.uids || [];
    const added = [], existed = [];
    mids.forEach((m) => { if (g.uids.includes(m)) existed.push(m); else { g.uids.push(m); added.push(m); } });
    if (this._collapsedGroups) this._collapsedGroups.delete(gi);
    await this.renderTargets();
    await this.saveConfig({ silent: true });
    if (added.length) {
      toast(`已加入「${g.name || ''}」${added.length} 个UP${existed.length ? `，${existed.length} 个已在组内` : ''}`, 'success');
    } else {
      toast(`所选 ${existed.length} 个UP已在该分组`, 'error');
    }
    // 自动取关：仅对本次新加入的 UP 取关，随后刷新关注列表
    if (this._autoUnfollow && added.length) {
      let ok = 0;
      const okMids = [];
      for (const m of added) {
        const r = await sendMessage('collect:unfollow', { mid: m });
        if (r.success) { ok++; okMids.push(m); }
      }
      toast(`已自动取关 ${ok}/${added.length} 个UP`, ok === added.length ? 'success' : 'error');
      /* 立即从本地关注列表移除已取关的 UP：B 站关注列表接口可能有延迟，
         不本地移除的话会「取关了但侧栏仍显示」 */
      if (okMids.length) {
        this._unfollowedMids = this._unfollowedMids || new Set();
        okMids.forEach((m) => this._unfollowedMids.add(Number(m)));
        const set = new Set(okMids.map(Number));
        this.followings = (this.followings || []).filter((f) => !set.has(Number(f.mid)));
        this.renderFollowings();
      }
      this.loadFollowings();
    }
    // 自动隐藏：仅对本次新加入的 UP 加入隐藏列表，随后刷新关注列表
    if (this._autoHide && added.length) {
      const h = await Store.getHiddenFollowings();
      let ok = 0;
      for (const m of added) {
        if (!h.includes(m)) { h.push(m); ok++; }
      }
      await Store.setHiddenFollowings(h);
      toast(`已自动隐藏 ${ok}/${added.length} 个UP`, ok === added.length ? 'success' : 'error');
      this.loadFollowings();
    }
  },

  async addToGroup(mid, anchorEl) {
    const gi = await this.chooseGroup(anchorEl);
    if (gi == null) return;
    await this.addMidsToGroup([mid], gi);
  },

  /* ==================== 追更管理（仿收藏夹管理三栏） ====================
     左：UP 分组；中：该分组的 UP（头像 / 已添加视频量 / 上次添加时间）；右：目标分组（移动 / 复制 / 移除） */

  async renderManage() {
    const listEl = $('#manageUpList');
    if (!listEl) return;
    const groups = (this.config && this.config.targets) || [];
    if (!groups.length) {
      $('#manageGroupList').innerHTML = '<p class="empty-tip">还没有 UP 分组</p>';
      $('#manageTargetList').innerHTML = '<p class="empty-tip">还没有目标分组</p>';
      $('#manageCurrentName').textContent = '请选择分组';
      $('#manageCurrentCount').textContent = '';
      listEl.innerHTML = '<p class="empty-tip">还没有 UP 分组，先去「UP主追更」添加</p>';
      this.updateManageButtons();
      return;
    }
    if (!Number.isInteger(this._manageGroup) || this._manageGroup < 0 || this._manageGroup >= groups.length) this._manageGroup = 0;
    if (this._manageTarget != null && (this._manageTarget === this._manageGroup || this._manageTarget < 0 || this._manageTarget >= groups.length)) this._manageTarget = null;
    let names = {};
    let map = {};
    try {
      const [ns, st] = await Promise.all([Store.getUpNames(), sendMessage('collect:stats')]);
      names = ns || {};
      ((st && st.success && st.perUp) || []).forEach((u) => { if (u && u.uid != null) map[Number(u.uid)] = u; });
    } catch (e) { /* 统计拿不到就先按 0 显示 */ }
    this._manageNames = names;
    this._manageStatMap = map;
    this.renderManageGroups();
    this.renderManageTargets();
    this.renderManageUps();
  },

  renderManageGroups() {
    const el = $('#manageGroupList');
    if (!el) return;
    const groups = (this.config && this.config.targets) || [];
    el.innerHTML = groups.map((g, i) =>
      `<div class="folder-item ${i === this._manageGroup ? 'active' : ''}" data-gi="${i}"><span>${W.escapeHtml(g.name || '未命名分组')}</span><span class="cnt">${(g.uids || []).length} 个</span></div>`
    ).join('') || '<p class="empty-tip">还没有 UP 分组</p>';
  },

  renderManageTargets() {
    const el = $('#manageTargetList');
    if (!el) return;
    const groups = (this.config && this.config.targets) || [];
    const gi = this._manageGroup;
    const others = groups.map((g, i) => ({ g, i })).filter((x) => x.i !== gi);
    if (!others.length) { el.innerHTML = '<p class="empty-tip">还没有其他分组可作为目标</p>'; return; }
    el.innerHTML = others.map(({ g, i }) =>
      `<div class="folder-item ${this._manageTarget === i ? 'active' : ''}" data-gi="${i}"><span>${W.escapeHtml(g.name || '未命名分组')}</span><span class="cnt">${(g.uids || []).length} 个</span></div>`
    ).join('');
  },

  renderManageUps() {
    const groups = (this.config && this.config.targets) || [];
    const cur = groups[this._manageGroup];
    const listEl = $('#manageUpList');
    if (!listEl || !cur) return;
    const allUids = (cur.uids || []).map(Number).filter((n) => n > 0);
    const valid = new Set(allUids);
    this._manageSelected = new Set([...this._manageSelected].map(Number).filter((u) => valid.has(u)));
    const kw = String(this._manageSearch || '').trim().toLowerCase();
    const names = this._manageNames || {};
    const statMap = this._manageStatMap || {};
    const pad = (n) => String(n).padStart(2, '0');
    const fmtTs = (ts) => { if (!ts) return '—'; const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
    const rows = allUids.map((uid) => {
      const name = upCacheName(names, uid) || ('UID ' + uid);
      const st = statMap[uid] || {};
      return { uid, name, face: upCacheFace(names, uid), added: Number(st.addedCount) || 0, last: Number(st.lastAddedAt) || 0 };
    }).filter((r) => !kw || String(r.uid).includes(kw) || r.name.toLowerCase().includes(kw));

    $('#manageCurrentName').textContent = cur.name || '未命名分组';
    $('#manageCurrentCount').textContent = `共 ${allUids.length} 个 UP` + (kw ? `（匹配 ${rows.length} 个）` : '');

    if (!rows.length) {
      listEl.innerHTML = allUids.length
        ? '<p class="empty-tip">没有匹配的 UP</p>'
        : '<p class="empty-tip">这个分组还没有 UP，去「UP主追更」或右侧关注列表添加</p>';
      this.updateManageButtons();
      return;
    }

    listEl.innerHTML = rows.map((r) => {
      const sel = this._manageSelected.has(r.uid);
      const initial = (r.name || 'U').trim().slice(0, 1) || 'U';
      return `<div class="manage-up-item${sel ? ' selected' : ''}" data-uid="${r.uid}" title="UID ${r.uid}">
        <label class="chk"><input type="checkbox" ${sel ? 'checked' : ''}></label>
        ${r.face
          ? `<img class="manage-up-face" src="${W.escapeHtml(r.face)}" alt="" referrerpolicy="no-referrer" loading="lazy">`
          : `<div class="manage-up-face manage-up-face--ph">${W.escapeHtml(initial)}</div>`}
        <div class="manage-up-meta">
          <div class="manage-up-name" title="${W.escapeHtml(r.name)}（UID ${r.uid}）">${W.escapeHtml(r.name)}</div>
          <div class="manage-up-uid">UID ${r.uid}</div>
          <div class="manage-up-stat"><span class="manage-up-added">已添加 <b>${r.added}</b> 个视频</span><span class="manage-up-time">上次添加：${fmtTs(r.last)}</span></div>
        </div>
      </div>`;
    }).join('');

    $$('#manageUpList .manage-up-item').forEach((n) => {
      const uid = Number(n.dataset.uid);
      const toggle = () => {
        if (this._manageSelected.has(uid)) this._manageSelected.delete(uid); else this._manageSelected.add(uid);
        n.classList.toggle('selected');
        const cb = n.querySelector('.chk input');
        if (cb) cb.checked = this._manageSelected.has(uid);
        this.updateManageButtons();
      };
      n.addEventListener('click', (e) => { if (e.target.tagName === 'INPUT') return; toggle(); });
      n.querySelector('.chk input').addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    });
    /* 头像加载失败（缓存里的 face 过期 / 404）→ 换成名字首字占位圆，别露出破图图标。
       不用内联 onerror：扩展页面 CSP 可能拦截内联事件。 */
    $$('#manageUpList img.manage-up-face').forEach((img) => {
      img.addEventListener('error', () => {
        const item = img.closest('.manage-up-item');
        const nameEl = item && item.querySelector('.manage-up-name');
        const ph = document.createElement('div');
        ph.className = 'manage-up-face manage-up-face--ph';
        ph.textContent = ((nameEl && nameEl.textContent.trim()) || 'U').slice(0, 1) || 'U';
        if (img.parentNode) img.parentNode.replaceChild(ph, img);
      });
    });
    this.updateManageButtons();
  },

  updateManageButtons() {
    const n = this._manageSelected ? this._manageSelected.size : 0;
    const sc = $('#manageSelectedCount');
    if (sc) sc.textContent = `已选 ${n} 个`;
    const hasTarget = this._manageTarget != null;
    const mv = $('#btnManageMove'); const cp = $('#btnManageCopy'); const rm = $('#btnManageRemove');
    if (mv) mv.disabled = !n || !hasTarget;
    if (cp) cp.disabled = !n || !hasTarget;
    if (rm) rm.disabled = !n;
  },

  selectManageGroup(gi) {
    const groups = (this.config && this.config.targets) || [];
    if (!groups[gi] || gi === this._manageGroup) return;
    this._manageGroup = gi;
    this._manageSelected.clear();
    this._manageSearch = '';
    const s = $('#manageSearch'); if (s) s.value = '';
    if (this._manageTarget === gi) this._manageTarget = null;
    this.renderManageGroups();
    this.renderManageTargets();
    this.renderManageUps();
  },

  selectManageTarget(gi) {
    const groups = (this.config && this.config.targets) || [];
    if (!groups[gi] || gi === this._manageGroup) return;
    /* 像收藏夹管理右侧那样是单选：点目标分组就选中它 */
    this._manageTarget = gi;
    this.renderManageTargets();
    this.updateManageButtons();
  },

  manageSelectAll(on) {
    const items = $$('#manageUpList .manage-up-item').map((n) => Number(n.dataset.uid));
    items.forEach((u) => { if (on) this._manageSelected.add(u); else this._manageSelected.delete(u); });
    this.renderManageUps();
  },

  async manageOperate(kind) {
    if (!this.config || !Array.isArray(this.config.targets)) return;
    const groups = this.config.targets;
    const gi = this._manageGroup;
    const cur = groups[gi];
    if (!cur) { toast('请先在左侧选择分组', 'error'); return; }
    const curName = cur.name || '未命名分组';
    const curUids = (cur.uids || []).map(Number);
    const sel = curUids.filter((u) => this._manageSelected.has(u));
    if (!sel.length) { toast('请先在中间选择要操作的 UP', 'error'); return; }

    let ti = -1;
    let tName = '';
    if (kind === 'move' || kind === 'copy') {
      ti = this._manageTarget;
      if (ti == null || ti === gi || !groups[ti]) { toast('请先在右侧选择目标分组', 'error'); return; }
      tName = groups[ti].name || '未命名分组';
      const already = new Set((groups[ti].uids || []).map(Number));
      if (kind === 'copy' && sel.every((u) => already.has(u))) { toast(`选中的 UP 都已在「${tName}」里了`, 'error'); return; }
    }

    /* 二次确认，文案说明会发生什么 */
    let msg;
    if (kind === 'move') msg = `把选中的 ${sel.length} 个 UP 从「${curName}」移动到「${tName}」？（会从当前分组移出）`;
    else if (kind === 'copy') msg = `把选中的 ${sel.length} 个 UP 也加入「${tName}」？（当前分组保留）`;
    else msg = `把选中的 ${sel.length} 个 UP 从「${curName}」移除？（其他分组不受影响）`;
    const ok = await showConfirm(msg);
    if (!ok) return;

    /* 在副本上改，存成功后再回读，失败不会把界面配置改花 */
    const cfg = JSON.parse(JSON.stringify(this.config));
    const g = cfg.targets[gi];
    const selSet = new Set(sel);
    if (kind === 'move' || kind === 'remove') {
      g.uids = (g.uids || []).map(Number).filter((u) => !selSet.has(u));
    }
    if (kind === 'move' || kind === 'copy') {
      const tg = cfg.targets[ti];
      tg.uids = Array.from(new Set([...(tg.uids || []).map(Number), ...sel]));
    }
    const resp = await sendMessage('collect:config:set', { config: cfg });
    if (!resp.success) { toast(resp.error || '保存失败', 'error'); return; }

    this._manageSelected.clear();
    await this.loadConfig();
    if (kind === 'move') toast(`已把 ${sel.length} 个 UP 移动到「${tName}」`, 'success');
    else if (kind === 'copy') toast(`已把 ${sel.length} 个 UP 也加入「${tName}」`, 'success');
    else toast(`已从「${curName}」移除 ${sel.length} 个 UP`, 'success');
  },
};

/* 追更事件绑定 */
$('#btnCollapseAll').addEventListener('click', () => {
  CollectModule._collapsedGroups = new Set(CollectModule.config.targets.map((_, i) => i));
  CollectModule.renderTargets();
});
$('#btnExpandAll').addEventListener('click', () => {
  CollectModule._collapsedGroups = new Set();
  CollectModule.renderTargets();
});
$('#btnAddUp').addEventListener('click', async () => {
  const uid = Number($('#addUpUid').value.trim());
  if (!uid) { toast('请输入 UP 主 UID', 'error'); return; }
  const selVal = $('#addTargetGroup').value;
  let gi;
  if (selVal === '-1') {
    /* 新建分组：弹窗输入名称 */
    const name = await showPrompt('新建分组', '请输入分组名称：', '');
    if (name === null || !String(name).trim()) { toast('已取消', 'error'); return; }
    const favBox = $('#addNewGroupFav');
    const opts = favBox ? Array.from(favBox.querySelectorAll('input:checked')).map((o) => o.value) : [];
    const watchLater = opts.includes('watchlater');
    const favFolder = opts.filter((v) => v !== 'watchlater').map(Number);
    CollectModule.config.targets.push({ name: String(name).trim(), uids: [uid], watchLater, favoriteFolder: favFolder, uidFavMap: {} });
    gi = CollectModule.config.targets.length - 1;
    if (favBox) favBox.innerHTML = CollectModule.favPicker([], false);
  } else {
    gi = Number(selVal);
    CollectModule.config.targets[gi].uids = CollectModule.config.targets[gi].uids || [];
    if (!CollectModule.config.targets[gi].uids.includes(uid)) {
      CollectModule.config.targets[gi].uids.push(uid);
    }
  }
  if (CollectModule._collapsedGroups) CollectModule._collapsedGroups.delete(gi);
  $('#addUpUid').value = '';
  toast('已添加', 'success');
  await CollectModule.renderTargets();
  await CollectModule.saveConfig({ silent: true });
});
// 收藏夹下拉：点一下选中/取消勾选，勾选后更新按钮文本并触发自动保存
document.addEventListener('click', (e) => {
  const toggle = e.target.closest('.fav-toggle');
  if (toggle) {
    const pop = toggle.parentElement.querySelector('.fav-pop');
    if (pop) pop.hidden = !pop.hidden;
    return;
  }
  const addBtn = e.target.closest('.fav-add');
  if (addBtn) {
    const picker = addBtn.closest('.fav-picker');
    if (picker) CollectModule.addFavFolderFromPicker(picker);
    return;
  }
  const opt = e.target.closest('.fav-pop input[type=checkbox]');
  if (opt) {
    const picker = opt.closest('.fav-picker');
    const toggleBtn = picker.querySelector('.fav-toggle');
    const checked = Array.from(picker.querySelectorAll('input:checked'));
    const names = checked.map((cb) => {
      if (cb.value === 'watchlater') return '📺稍后再看';
      const f = CollectModule.favFolders.find((x) => String(x.fid) === cb.value);
      return f ? f.title : cb.value;
    });
    toggleBtn.textContent = names.length ? names.join('，') : '选择收藏夹…';
    // 勾选后触发自动保存
    if (CollectModule._autoSave) {
      clearTimeout(CollectModule._autoSaveTimer);
      CollectModule._autoSaveTimer = setTimeout(() => CollectModule.saveConfig({ silent: true }), 400);
    }
  }
});
// 点击外部关闭下拉
document.addEventListener('click', (e) => {
  if (!e.target.closest('.fav-picker')) {
    document.querySelectorAll('.fav-pop').forEach((p) => { p.hidden = true; });
  }
});
$('#btnToggleUid').addEventListener('click', (e) => {
  CollectModule._hideUid = !CollectModule._hideUid;
  e.target.textContent = CollectModule._hideUid ? '显示UID' : '隐藏UID';
  CollectModule.renderTargets();
});
/* 注意：#btnAddCollection 已在 1.0.2 改造 HTML 时移除（换成三种添加方式），
   这里不再绑定，否则 null.addEventListener 会在顶层抛错、中断后续所有初始化。 */

/* ===== 合集添加：三种方式的事件绑定 ===== */
(function bindCollAddModes() {
  /* 切换三种方式 */
  $$('.coll-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $$('.coll-mode-btn').forEach((b) => b.classList.toggle('on', b === btn));
      const mode = btn.dataset.collMode;
      const panes = { id: $('#collModeId'), up: $('#collModeUp'), sub: $('#collModeSub') };
      Object.entries(panes).forEach(([k, el]) => { if (el) el.hidden = k !== mode; });
      /* 切到方式②：刷新分组下拉（配置可能刚改过） */
      if (mode === 'up') CollectModule.renderUpGroupOptions();
      /* 切到方式③：加载 B 站账号「我订阅的合集」 */
      if (mode === 'sub') CollectModule.loadCollectedSeasons();
    });
  });

  /* 方式①：直接填 season_id */
  const btnById = $('#btnAddCollById');
  if (btnById) {
    btnById.addEventListener('click', async () => {
      const sid = $('#addCollSeasonId')?.value.trim();
      if (!sid) { toast('请输入 season_id', 'error'); return; }
      const ok = await CollectModule.addCollectionBySeason(sid, {});
      if (ok && $('#addCollSeasonId')) $('#addCollSeasonId').value = '';
    });
  }

  /* 方式②：按分组或名称/UID 找 UP 主 */
  const groupSel = $('#addCollGroupSelect');
  if (groupSel) {
    groupSel.addEventListener('change', () => {
      const gi = groupSel.value;
      if (gi === '') return;
      CollectModule.showGroupUps(gi);
    });
  }
  const btnLoad = $('#btnLoadUpSeasons');
  if (btnLoad) {
    btnLoad.addEventListener('click', () => {
      CollectModule.loadUpSeasons($('#addCollUpInput')?.value);
    });
  }
  const upInput = $('#addCollUpInput');
  if (upInput) {
    upInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') CollectModule.loadUpSeasons(upInput.value);
    });
  }

  /* 方式③：搜索 / 刷新 B 站已订阅合集 */
  const subSearch = $('#subSeasonSearch');
  if (subSearch) {
    subSearch.addEventListener('input', () => CollectModule.renderCollectedSeasons(subSearch.value));
  }
  const btnCollected = $('#btnLoadCollected');
  if (btnCollected) {
    btnCollected.addEventListener('click', () => CollectModule.loadCollectedSeasons(true));
  }

  /* 添加合集分组 */
  const btnAddCollGroup = $('#btnAddCollGroup');
  if (btnAddCollGroup) {
    btnAddCollGroup.addEventListener('click', async () => {
      const input = $('#newCollGroupName');
      const name = (input?.value || '').trim();
      if (!name) { toast('请输入分组名', 'error'); return; }
      CollectModule.config.collectionGroups = CollectModule.config.collectionGroups || [];
      if (CollectModule.config.collectionGroups.includes(name)) { toast('分组已存在', 'error'); return; }
      CollectModule.config.collectionGroups.push(name);
      if (input) input.value = '';
      await sendMessage('collect:config:set', { config: CollectModule.config });
      CollectModule.renderCollections();
      toast('已添加合集分组', 'success');
    });
  }
})();

$('#btnSaveCollectConfig').addEventListener('click', () => CollectModule.saveConfig());
// 自动保存：开关打开时，input/change 触发后 debounce 自动保存
$('#collectAutoSave').addEventListener('change', async (e) => {
  CollectModule._autoSave = e.target.checked;
  /* 持久化开关状态 */
  try { await chrome.storage.local.set({ bs_collect_autosave: !!e.target.checked }); } catch (err) { /* ignore */ }
  toast(CollectModule._autoSave ? '已开启自动保存' : '已关闭自动保存', 'success');
  if (CollectModule._autoSave) CollectModule.autoSaveSoon(300);
});
/* 这三个控件有专门的 change 处理，不重复走下面的通用自动保存 */
const AUTO_SAVE_OWN_SELECTOR = '#collectAutoSave, #collectAutoPoll, #collectInterval';
document.addEventListener('input', (e) => {
  if (!CollectModule._autoSave) return;
  if (!e.target.closest('.tab-pane, .collect-side, .add-bar')) return;
  if (e.target.closest('#tab-manage')) return;   // 追更管理页只有搜索框，不需要触发保存
  if (e.target.closest(AUTO_SAVE_OWN_SELECTOR)) return;
  clearTimeout(CollectModule._autoSaveTimer);
  CollectModule._autoSaveTimer = setTimeout(() => CollectModule.saveConfig({ silent: true }), 800);
});
document.addEventListener('change', (e) => {
  if (!CollectModule._autoSave) return;
  if (!e.target.closest('.tab-pane, .collect-side, .add-bar')) return;
  if (e.target.closest('#tab-manage')) return;   // 追更管理页只有搜索框，不需要触发保存
  if (e.target.closest(AUTO_SAVE_OWN_SELECTOR)) return;
  clearTimeout(CollectModule._autoSaveTimer);
  CollectModule._autoSaveTimer = setTimeout(() => CollectModule.saveConfig({ silent: true }), 400);
});
$('#btnCollectRun').addEventListener('click', () => CollectModule.run(false));
$('#btnCollectDryRun').addEventListener('click', () => CollectModule.run(true));
$('#btnCollectClear').addEventListener('click', async () => {
  if (!(await showConfirm('清空全部已处理记录？下次将重新识别所有历史视频。'))) return;
  await sendMessage('collect:clearProcessed'); toast('已清空', 'success'); CollectModule.refreshStats();
});
$('#btnCollectUpNames').addEventListener('click', () => CollectModule.fetchUpNames());
$('#btnRefreshStats').addEventListener('click', () => CollectModule.refreshStats());
$$('.stat-sort-btn').forEach((btn) => btn.addEventListener('click', () => {
  CollectModule._statSort = btn.dataset.sort;
  $$('.stat-sort-btn').forEach((b) => b.classList.toggle('on', b === btn));
  CollectModule.refreshStats();
}));
$('#btnStatDir').addEventListener('click', () => {
  CollectModule._statDir = CollectModule._statDir === 'desc' ? 'asc' : 'desc';
  $('#btnStatDir').textContent = CollectModule._statDir === 'desc' ? '↓ 倒序' : '↑ 正序';
  CollectModule.refreshStats();
});
$('#chkShowDeleted').addEventListener('change', (e) => {
  CollectModule._showDeleted = e.target.checked;
  CollectModule.refreshStats();
});
$('#collectStats').addEventListener('click', (e) => {
  const btn = e.target.closest('.stat-del');
  if (btn) { CollectModule.removeUpFromStat(btn.dataset.uid); return; }
  /* 点 UP 头像或名字 → 新标签页打开 TA 的主页 */
  const go = e.target.closest('.stat-up-face, .stat-up-name');
  if (go) {
    const block = go.closest('.stat-block-up');
    const uid = block && block.dataset.uid;
    if (uid) window.open('https://space.bilibili.com/' + uid, '_blank');
  }
});

/* ===== 追更管理页事件（左：分组 / 中：UP / 右：目标分组） ===== */
$('#manageGroupList')?.addEventListener('click', (e) => {
  const item = e.target.closest('.folder-item');
  if (!item || item.dataset.gi === undefined) return;
  CollectModule.selectManageGroup(Number(item.dataset.gi));
});
$('#manageTargetList')?.addEventListener('click', (e) => {
  const item = e.target.closest('.folder-item');
  if (!item || item.dataset.gi === undefined) return;
  CollectModule.selectManageTarget(Number(item.dataset.gi));
});
$('#manageSearch')?.addEventListener('input', (e) => {
  CollectModule._manageSearch = e.target.value || '';
  CollectModule.renderManageUps();
});
$('#btnManageSelectAll')?.addEventListener('click', () => CollectModule.manageSelectAll(true));
$('#btnManageClearSelect')?.addEventListener('click', () => CollectModule.manageSelectAll(false));
$('#btnManageMove')?.addEventListener('click', () => CollectModule.manageOperate('move'));
$('#btnManageCopy')?.addEventListener('click', () => CollectModule.manageOperate('copy'));
$('#btnManageRemove')?.addEventListener('click', () => CollectModule.manageOperate('remove'));
$('#btnManageRefresh')?.addEventListener('click', async () => {
  await CollectModule.loadConfig();
  toast('已刷新分组与统计', 'success');
});
$('#btnClearLogs').addEventListener('click', async () => { await sendMessage('collect:logs:clear'); CollectModule._logShowCount = 30; CollectModule.loadLogs(); });
$('#btnLoadMoreLogs').addEventListener('click', () => { CollectModule._logShowCount += 50; CollectModule.loadLogs(); });
$('#btnRefreshFollowings').addEventListener('click', () => CollectModule.loadFollowings());
$('#btnLoadAllFollowings')?.addEventListener('click', () => CollectModule.loadFollowings(true));
$('#btnToggleHidden').addEventListener('click', (e) => {
  CollectModule._showHidden = !CollectModule._showHidden;
  const on = CollectModule._showHidden;
  e.target.textContent = on ? '隐藏已隐藏' : '显示已隐藏';
  /* 开关颜色变化：开启时高亮 */
  e.target.classList.toggle('btn-primary', on);
  e.target.classList.toggle('btn-ghost', !on);
  CollectModule.renderFollowings();
});
$('#followingSearch').addEventListener('input', () => CollectModule.loadFollowings());
$('#followingSelectAll').addEventListener('change', (e) => {
  $$('#followingList .act-check').forEach((c) => { c.checked = e.target.checked; });
});
$('#followingList').addEventListener('change', (e) => {
  if (e.target.classList?.contains('act-check')) CollectModule.syncFollowingSelectAll();
});
$('#btnBatchAddGroup').addEventListener('click', async (e) => {
  const mids = $$('#followingList .act-check:checked').map((c) => Number(c.value)).filter(Boolean);
  if (!mids.length) { toast('请先勾选要加入的 UP 主', 'error'); return; }
  const gi = await CollectModule.chooseGroup(e.currentTarget);
  if (gi == null) return;
  await CollectModule.addMidsToGroup(mids, gi);
});
$('#followingAutoUnfollow').addEventListener('change', async (e) => {
  const on = e.target.checked;
  CollectModule._autoUnfollow = on;
  /* 互斥：开启自动取关时关掉自动隐藏 */
  if (on) {
    CollectModule._autoHide = false;
    const hide = $('#followingAutoHide');
    if (hide) hide.checked = false;
    try { await chrome.storage.local.set({ bs_collect_autohide: false }); } catch (err) { /* ignore */ }
  }
  /* 记忆开关状态（持久化到 chrome.storage） */
  try { await chrome.storage.local.set({ bs_collect_autounfollow: !!on }); } catch (err) { /* ignore */ }
});
$('#followingAutoHide')?.addEventListener('change', async (e) => {
  const on = e.target.checked;
  CollectModule._autoHide = on;
  /* 互斥：开启自动隐藏时关掉自动取关 */
  if (on) {
    CollectModule._autoUnfollow = false;
    const un = $('#followingAutoUnfollow');
    if (un) un.checked = false;
    try { await chrome.storage.local.set({ bs_collect_autounfollow: false }); } catch (err) { /* ignore */ }
  }
  try { await chrome.storage.local.set({ bs_collect_autohide: !!on }); } catch (err) { /* ignore */ }
});
$('#collectAutoPoll').addEventListener('change', async (e) => {
  if (e.target.checked) await sendMessage('collect:polling:start', { interval: Number($('#collectInterval').value) || 300 });
  else await sendMessage('collect:polling:stop');
  await CollectModule.saveConfig({ silent: true });
  CollectModule.refreshStatus();
});
$('#collectInterval').addEventListener('change', () => CollectModule.saveConfig({ silent: true }));

/* ==================== 播放队列模块 ==================== */
const QueueModule = {
  async init() {
    const st = await Store.getPlayerState();
    if (st) {
      $('#queueAutoPlay').checked = !!st.autoPlay;
      $('#queueLoop').checked = !!st.loop;
      $('#queueAutoDelete').checked = !!st.autoDelete;
      $('#queueSoftSwitch').checked = (typeof st.softSwitch === 'boolean') ? st.softSwitch : true;
      if (st.loadCount) $('#queueLoadCount').value = st.loadCount;
    }
    await this.loadFolders();
  },
  async loadFolders() {
    const resp = await sendMessage('fav:folders');
    if (!resp.success) return;
    $('#queueFolderSelect').innerHTML = '<option value="">选择收藏夹…</option>' +
      (resp.folders || []).map((f) => `<option value="${f.fid}">${W.escapeHtml(f.title)}</option>`).join('');
  },
  async preview() {
    const fid = Number($('#queueFolderSelect').value);
    if (!fid) return;
    let videos = await Store.getFavCache(fid, 'videos');
    if (!videos) {
      await sendMessage('fav:videos:start', { mediaId: fid });
      await new Promise((r) => {
        const tick = async () => {
          const t = (await sendMessage('fav:videos:status', { mediaId: fid })).task;
          if (!t || t.status === 'done' || t.status === 'error' || t.status === 'interrupted') return r();
          setTimeout(tick, 600);
        };
        tick();
      });
      videos = await Store.getFavCache(fid, 'videos');
    }
    const limit = Math.max(10, Math.min(500, Number($('#queueLoadCount').value) || 100));
    $('#queuePreviewList').innerHTML = (videos || []).slice(0, limit).map((v) => `
      <div class="video-item">${v.cover ? `<img class="video-cover" src="${v.cover}" loading="lazy">` : '<div class="video-cover"></div>'}
        <div class="video-meta"><div class="video-title">${W.escapeHtml(v.title)}</div>
        <div class="video-sub"><span>${W.escapeHtml(v.upper_name || '')}</span><span>${W.fmtDuration(v.duration)}</span></div></div></div>`).join('')
      || '<p class="empty-tip">暂无视频</p>';
  },
  async savePrefs() {
    const st = await Store.getPlayerState() || {};
    st.autoPlay = $('#queueAutoPlay').checked;
    st.loop = $('#queueLoop').checked;
    st.autoDelete = $('#queueAutoDelete').checked;
    st.softSwitch = $('#queueSoftSwitch').checked;
    st.loadCount = Number($('#queueLoadCount').value) || 100;
    await Store.setPlayerState(st);
  },
};
$('#queueFolderSelect').addEventListener('change', () => QueueModule.preview());
$('#btnQueueRefresh').addEventListener('click', () => QueueModule.preview());
$('#queueLoadCount').addEventListener('change', async () => { await QueueModule.savePrefs(); QueueModule.preview(); });
['queueAutoPlay', 'queueLoop', 'queueAutoDelete', 'queueSoftSwitch'].forEach((id) => $('#' + id).addEventListener('change', () => QueueModule.savePrefs()));

/* ==================== 初始化 ==================== */

/* 版本号从 manifest 读取，避免多处手改漏掉 */
function applyVersionBadge() {
  const el = document.getElementById('brandVersion');
  if (!el) return;
  try {
    const v = chrome.runtime.getManifest().version;
    if (v) el.textContent = 'v' + v;
  } catch (e) { /* 保留 HTML 里的兜底值 */ }
}

(async function init() {
  applyVersionBadge();
  const prefs = await Store.getFavPrefs();
  await applyTheme(prefs.theme);
  applyAccent(prefs.accent || '');
  const s = await sendMessage('session:info');
  updateLoginBadge(s.session, s.loggedIn);
  await FavModule.init();
  await FavModule.loadFolders();
  await CollectModule.init();
  await QueueModule.init();
})();
