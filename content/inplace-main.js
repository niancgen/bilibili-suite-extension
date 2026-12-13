/* content/inplace-main.js —— 主世界注入脚本：让 B 站播放器组件自己完成「原地换稿」
 *
 * 为什么必须在主世界：
 *   content script 跑在隔离世界，读不到主世界挂在 DOM 上的 __vue__ expando，
 *   拿不到播放器组件实例，也就没法调用组件的换稿入口。
 *
 * 换稿调用序列（2026-12 版本实测，与「点击右侧推荐视频」走的是同一条链路）：
 *   1. 找到持有 switchVideo / handleVideoRoute 的 Vue 组件实例；
 *   2. 调用 vm.switchVideo({ p, aid, bvid, cid, spmIdFrom, trackid })
 *      —— 这一步内部会依次执行 setBvid / setAid / setCid / setP / setCidMap，
 *         置 forceReloadInPlace = true，然后调 player.reload({p,t,aid,bvid,cid,stats})
 *         让 MSE 管线换掉 manifest；
 *   3. 播放器随后自己触发 Player_LoadedMetadata → 组件 handler 比对 getManifest()
 *      与 videoData，不一致就再 switchVideo({...}, {noPlayerReload:true}) 并
 *      handleVideoRoute(...) 更新地址栏；
 *   4. 紧接着 Player_Canplay → 组件 handler 发现 forceReloadInPlace 为真就调
 *      heavyLoad() → loadVideoData() 拉新稿件的 view 数据，
 *      标题 / UP / 播放量 / 弹幕数 / 简介 / 标签 / 分P / 合集 / 推荐 全部随之刷新。
 *
 * 也就是说：只要正确地喂一次 switchVideo(对象参数)，剩下的联动是播放器自己做的。
 * 历史失败原因：switchVideo 只接受「单个对象」，传 switchVideo(aid, cid) 两个位置参数时
 * 函数体里 `if (o || a)` 直接为假，静默返回，什么都没发生。
 */
(function () {
  'use strict';

  if (window.__BFP_MAIN__) return;
  window.__BFP_MAIN__ = true;

  var TAG = '[BFP-inplace]';
  var MSG = 'bfp-inplace';
  var VERSION = '2';

  function log() {
    try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (e) { /* ignore */ }
  }

  /* ==================== 组件定位 ==================== */

  /* 组件实例缓存：SPA 软导航不会重建根实例，缓存一次即可长期复用；
     只在「缓存实例已脱离 DOM」或「方法消失」时失效重找，避免每次点击都 BFS。 */
  var vmCache = null;

  function vmAlive(vm) {
    try {
      return !!(vm && vm._isVue !== false && typeof vm.switchVideo === 'function'
        && typeof vm.handleVideoRoute === 'function'
        && vm.$el && document.contains(vm.$el));
    } catch (e) { return false; }
  }

  function appRoots() {
    var out = [];
    var ids = ['#app', '#video-page-app', '#mirror-vdcon'];
    for (var i = 0; i < ids.length; i++) {
      var el = document.querySelector(ids[i]);
      if (el && el.__vue__) out.push(el.__vue__);
    }
    // 兜底：任何挂载了 __vue__ 的元素
    if (!out.length) {
      var all = document.querySelectorAll('*');
      for (var j = 0; j < all.length && j < 4000; j++) {
        if (all[j].__vue__) { out.push(all[j].__vue__); break; }
      }
    }
    return out;
  }

  /* 广度优先找持有换稿入口的组件 */
  function findVideoVM() {
    if (vmCache && vmAlive(vmCache)) return vmCache;
    vmCache = null;
    var roots = appRoots();
    if (!roots.length) return null;
    var queue = roots.slice();
    var seen = new Set();
    var guard = 0;
    while (queue.length && guard < 6000) {
      guard += 1;
      var vm = queue.shift();
      if (!vm || seen.has(vm)) continue;
      seen.add(vm);
      if (typeof vm.switchVideo === 'function' && typeof vm.handleVideoRoute === 'function') {
        vmCache = vm;
        return vm;
      }
      var kids = vm.$children;
      if (kids) for (var i = 0; i < kids.length; i++) queue.push(kids[i]);
    }
    return null;
  }

  function playerOf(vm) {
    try {
      if (vm && vm.player && typeof vm.player.getManifest === 'function') return vm.player;
    } catch (e) { /* ignore */ }
    try {
      if (window.player && typeof window.player.getManifest === 'function') return window.player;
    } catch (e) { /* ignore */ }
    return null;
  }

  function manifestOf(vm) {
    var p = playerOf(vm);
    if (!p) return null;
    try {
      var m = p.getManifest();
      return m ? { bvid: m.bvid || '', aid: m.aid || '', cid: m.cid || '', p: m.p || 1 } : null;
    } catch (e) { return null; }
  }

  /* ==================== 状态快照（用于判定成功/失败） ==================== */

  function snapshot(vm) {
    var vd = (vm && vm.videoData) || {};
    var mf = manifestOf(vm);
    return {
      hasVM: !!vm,
      routeBvid: currentRouteBvid(vm),
      dataBvid: vd.bvid || '',
      dataAid: vd.aid || '',
      dataCid: vd.cid || '',
      dataTitle: vd.title || '',
      manifestBvid: mf ? mf.bvid : '',
      manifestCid: mf ? mf.cid : '',
      locationBvid: locationBvid(),
      version: VERSION,
    };
  }

  function currentRouteBvid(vm) {
    try {
      var r = vm.$route;
      if (!r) return '';
      if (r.params && r.params.bid) return 'BV1' + String(r.params.bid).replace(/^BV1/i, '');
      if (r.params && r.params.id) return '';
      return '';
    } catch (e) { return ''; }
  }

  function locationBvid() {
    var m = location.pathname.match(/\/video\/(BV[\w]+)/i);
    return m ? m[1] : '';
  }

  /* ==================== 换稿主流程 ==================== */

  var switching = false;

  function switchTo(req) {
    return new Promise(function (resolve) {
      var vm = findVideoVM();
      if (!vm) {
        resolve({ ok: false, code: 'NO_VM', detail: '未找到视频页 Vue 组件实例' });
        return;
      }
      if (typeof vm.switchVideo !== 'function') {
        resolve({ ok: false, code: 'NO_ENTRY', detail: '组件上没有 switchVideo 入口' });
        return;
      }
      var player = playerOf(vm);
      if (!player) {
        resolve({ ok: false, code: 'NO_PLAYER', detail: '播放器实例未就绪' });
        return;
      }

      var target = {
        bvid: req.bvid,
        aid: req.aid,
        cid: req.cid,
        p: req.p || 1,
      };
      if (!target.bvid || !target.aid || !target.cid) {
        resolve({ ok: false, code: 'BAD_ARGS', detail: '缺少 bvid/aid/cid' });
        return;
      }

      var before = snapshot(vm);
      /* 幂等判定只看 manifest：它是媒体层的权威状态。
         不能同时要求 dataBvid 也一致——OK_FAST 会先于数据层返回，
         此时 dataBvid 还是旧的，再点同一稿会白白重跑一次 switchVideo。 */
      if (before.manifestBvid === target.bvid) {
        resolve({ ok: true, code: 'ALREADY', before: before, after: before, elapsed: 0 });
        return;
      }
      if (switching) {
        resolve({ ok: false, code: 'BUSY', detail: '上一次换稿还没结束' });
        return;
      }
      switching = true;

      var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
      var settled = false;
      var routeTried = false;   // 地址栏兜底只做一次（router.push 是异步的，重复调会堵死路由队列）
      var softBail = false;     // duration 软超时只触发一次

      function elapsed() {
        var now = (window.performance && performance.now) ? performance.now() : Date.now();
        return Math.round(now - t0);
      }

      function finish(ok, code, extra) {
        if (settled) return;
        settled = true;
        switching = false;
        clearInterval(poll);
        clearTimeout(bail);
        var after = snapshot(vm);
        var res = {
          ok: ok, code: code, elapsed: elapsed(),
          before: before, after: after,
          detail: (extra && extra.detail) || '',
        };
        // 地址栏没跟上就补一次 handleVideoRoute（不改播放器，只改 URL）。
        // poll 里可能已经补过（routeTried），这里只在完全没补过时才动手，避免重复 push 打爆路由队列。
        if (ok && after.locationBvid !== target.bvid && !routeTried) {
          routeTried = true;
          try {
            vm.handleVideoRoute({
              bvid: target.bvid, aid: target.aid, cid: target.cid, p: target.p,
              spmIdFrom: '333.788.player.switch', trackid: '',
            });
            res.routePatched = true;
          } catch (e) { res.routePatchError = String(e && e.message); }
        }
        log('switch done', res);
        /* 数据层守候：OK_FAST 先返回是为了让画面尽快可用，但标题/UP/统计必须跟上。
           连续快速切换时，前一次的 heavyLoad 可能盖掉后一次，这里在后台盯住，
           2.5s 内没跟上就主动补一次 heavyLoad。 */
        if (ok && after.dataBvid !== target.bvid) watchData(vm, target);
        resolve(res);
      }

      /* 判定分三档，从快到慢依次命中，谁先满足就返回：
         - OK_FAST：播放器 manifest 已换 + 新源时长已就绪（MSE 已接受新源）。
           实测热态 manifest 40~70ms、duration 130~160ms；冷态（刚开页第一次换）
           要 1.2~2.2s，因为播放器 MSE 管线还没建立，这跟代码无关，是播放器自身预热。
         - OK：videoData 也到位（标题/UP/统计/评论/推荐全部刷新完）。
         - 软超时：manifest 到位但 duration 没起来，600ms 后也认成功（数据层会自己补）。
         要保证的是「点完立刻能看」，不是「所有 DOM 都刷完」——数据层由 B 站自己补。 */
      var poll = setInterval(function () {
        var s = snapshot(vm);
        if (s.manifestBvid !== target.bvid) return;
        /* 地址栏兜底：只补一次。router.push 是异步的，每轮都调会把路由队列打爆，
           实测会让 location 更新从 150ms 退化到 1.4s。 */
        if (!routeTried && s.locationBvid !== target.bvid) {
          routeTried = true;
          try {
            vm.handleVideoRoute({
              bvid: target.bvid, aid: target.aid, cid: target.cid, p: target.p,
              spmIdFrom: '333.788.player.switch', trackid: '',
            });
          } catch (e) { /* 交给 finish 里的兜底 */ }
        }
        var v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
        /* 就绪信号要可靠：换片瞬间 duration 会被清 0，等它回来可能很久（长视频 MSE 预解析慢）。
           更稳的信号是播放器自己的 manifest 换了 + 媒体元数据开始有了（duration>0 或 readyState>=1）。
           两者都不满足时，靠下面的软超时兜底。 */
        if (v && (v.duration > 0 || v.readyState >= 1)) {
          finish(true, 'OK_FAST', { detail: '新源已就绪 rs=' + v.readyState });
          return;
        }
        if (s.dataBvid === target.bvid) finish(true, 'OK');
        /* 软超时：manifest 已经换过去就说明换稿成功，别让用户干等 8s 硬超时。 */
        if (!softBail && elapsed() > 900) {
          softBail = true;
          finish(true, 'OK_FAST', { detail: 'manifest 已切换（媒体元数据预解析中）' });
        }
      }, 20);

      var bail = setTimeout(function () {
        var s = snapshot(vm);
        /* manifest 已经换过去 = 换稿本身成功，只是 duration/数据层慢；
           这种情况不该判失败去触发整页跳转（那才是真正的卡顿），
           标记为 OK_SLOW 让上层继续，数据层会自己补。 */
        if (s.manifestBvid === target.bvid) {
          finish(true, 'OK_SLOW', { detail: 'manifest 已切换，数据层仍在补' });
          return;
        }
        finish(false, 'TIMEOUT', { detail: '超时未切换：data=' + s.dataBvid + ' manifest=' + s.manifestBvid });
      }, (req.timeout || 8000));

      /* 正式调用：对象参数，与「点击推荐视频」的 RELOAD_VIDEO 处理器完全一致 */
      try {
        vm.switchVideo({
          p: target.p,
          aid: target.aid,
          bvid: target.bvid,
          cid: target.cid,
          spmIdFrom: '333.788.player.switch',
          trackid: '',
        });
      } catch (e) {
        finish(false, 'THROW', { detail: String(e && e.message) });
      }
    });
  }

  /* 数据层守候：保证标题/UP/统计最终一定切到目标稿件 */
  var watchTimer = null;
  function watchData(vm, target) {
    if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
    var tries = 0;
    (function tick() {
      if (!vmAlive(vm)) return;
      var s = snapshot(vm);
      if (s.dataBvid === target.bvid) { log('data caught up'); return; }
      /* 目标已经不是当前稿件了（用户又切了别的），放弃守候 */
      if (s.manifestBvid !== target.bvid) return;
      tries += 1;
      if (tries > 12) return;                       // 最多守候 ~3s
      if (tries === 6 && typeof vm.heavyLoad === 'function') {
        try { vm.heavyLoad(); } catch (e) { /* ignore */ }
      }
      watchTimer = setTimeout(tick, 250);
    })();
  }

  /* ==================== B 站自带自动连播的按需接管 ==================== */

  /* B 站播放器自带「自动连播」：视频播完会按它自己的列表跳下一个。
     这套机制同时服务于：
       - B 站自己的「稍后再看」列表连播（必须保留，否则用户用不了）
       - B 站的推荐视频连播
     扩展的队列连播是另一套逻辑，只在「用扩展队列播放时」才需要独占播放器。
     所以不能全局关掉，必须按需开关：
       - 扩展开始队列连播前 → 关掉 B 站的
       - 扩展队列停止 / 用户自己打开别的视频 → 恢复 B 站原来的设置
     注意：这段必须在主世界执行——隔离世界读不到 __vue__。 */
  var contOff = false;
  var contTries = 0;
  var userAutoPlayPref = null;   // 用户原本的 B 站连播偏好，用于恢复
  var prefCaptured = false;

  function getVM() { return findVideoVM(); }

  /* 记录用户原本的偏好。
     注意：不能在页面刚加载时读 localStorage —— 之前版本会把 'close' 写进去，
     残留值会让用户以为「B 站连播被关了」。这里优先用 vm 的真实状态。 */
  function rememberUserPref() {
    if (prefCaptured) return;
    var vm = null;
    try {
      var app = document.querySelector('#app');
      vm = app && app.__vue__;
    } catch (e) { /* ignore */ }
    if (!vm) return;
    prefCaptured = true;
    try {
      if (typeof vm.continuousPlay === 'boolean') {
        userAutoPlayPref = vm.continuousPlay;
        return;
      }
      var ls = localStorage.getItem('recommend_auto_play');
      userAutoPlayPref = ls === 'close' ? false : true;
    } catch (e) {
      userAutoPlayPref = true;   // B 站默认开启
    }
  }

  /* 清理历史版本残留：旧版本会把 recommend_auto_play 写成 'close'，
     这个值会持久化到下一次打开页面，让用户误以为「B 站连播被永久关了」。
     只要扩展当前没有接管（contOff === false），就把它纠正成 'open'。 */
  function cleanStalePref() {
    if (contOff) return;
    /* 直接用 #app.__vue__，不走 BFS —— 清理只需要根实例上的 continuousPlay */
    var vm = null;
    try {
      var app = document.querySelector('#app');
      vm = app && app.__vue__;
    } catch (e) { /* ignore */ }
    if (!vm) return false;
    try {
      var ls = localStorage.getItem('recommend_auto_play');
      if (ls === 'close') {
        localStorage.setItem('recommend_auto_play', 'open');
        if (vm.continuousPlay === false && typeof vm.setContinuousPlay === 'function') {
          vm.setContinuousPlay(true);
        }
        log('已清理历史版本残留：recommend_auto_play close → open');
      }
    } catch (e) { /* ignore */ }
    return true;
  }

  /* 关闭 B 站自动连播（扩展队列连播时用） */
  function killBiliContinuous() {
    var vm = getVM();
    if (!vm) {
      if (contTries < 120) {
        contTries += 1;
        setTimeout(killBiliContinuous, 500);
      }
      return;
    }
    rememberUserPref();
    if (vm.continuousPlay === true) {
      try {
        if (typeof vm.setContinuousPlay === 'function') vm.setContinuousPlay(false);
        try { localStorage.setItem('recommend_auto_play', 'close'); } catch (e) { /* ignore */ }
        contOff = true;
        log('扩展队列连播：已临时关闭 B 站自动连播');
      } catch (e) { /* ignore */ }
    } else if (vm.continuousPlay === false) {
      contOff = true;
    }
    if (!contOff && contTries < 120) {
      contTries += 1;
      setTimeout(killBiliContinuous, 500);
    }
  }

  /* 恢复 B 站自动连播（扩展队列不再接管时用，保住稍后再看的连播） */
  function restoreBiliContinuous() {
    if (!contOff) return;
    var vm = getVM();
    if (!vm) return;
    /* 恢复成用户原本的偏好；如果读不到偏好，默认恢复成开启
       （B 站默认就是开的，稍后再看依赖它） */
    var want = userAutoPlayPref === false ? false : true;
    try {
      if (typeof vm.setContinuousPlay === 'function') vm.setContinuousPlay(want);
      try { localStorage.setItem('recommend_auto_play', want ? 'open' : 'close'); } catch (e) { /* ignore */ }
      contOff = false;
      contTries = 0;
      log('已恢复 B 站自动连播（' + (want ? '开' : '关') + '），稍后再看可正常连播');
    } catch (e) { /* ignore */ }
  }

  /* 周期性维持「当前应有的状态」 */
  function keepContinuousState(shouldOff) {
    if (shouldOff) {
      if (!contOff) killBiliContinuous();
      else {
        var vm = getVM();
        if (vm && vm.continuousPlay === true) {
          try {
            if (typeof vm.setContinuousPlay === 'function') vm.setContinuousPlay(false);
          } catch (e) { /* ignore */ }
        }
      }
    } else {
      restoreBiliContinuous();
    }
  }

  /* ==================== 播放器预热 ==================== */

  /* 冷态问题：刚开页时播放器 MSE 管线还没建立，第一次 switchVideo 要 1.2~2.2s；
     热态只要 100~200ms。差别在播放器内部，不在我们的调用上。
     注意：不要用 player.reload(当前稿) 来「烧热」——实测会把正在播放的 MSE 管线打断，
     导致换片后 duration 长期不就绪（比不预热更糟）。这里只做「确保播放器已初始化」的轻量探测，
     真正的冷态代价交给首帧判定逻辑吸收。 */
  var warmed = false;

  function warmUp() {
    var vm = findVideoVM();
    var player = playerOf(vm);
    var v = document.querySelector('.bpx-player-video-wrap video') || document.querySelector('video');
    if (!vm || !player || !v) return;
    /* 只有播放器已经稳定出画（rs>=3 且有 duration）才算「已预热」，
       否则什么都不做，避免打断加载中的管线。 */
    if (v.readyState >= 3 && v.duration > 0) {
      warmed = true;
      log('warmup: player already hot, rs=' + v.readyState + ' dur=' + Math.round(v.duration));
    }
  }

  /* ==================== 能力探测 ==================== */

  function probe() {
    var vm = findVideoVM();
    var p = playerOf(vm);
    var s = snapshot(vm);
    s.playerApi = !!p;
    s.playerMethods = p ? ['reload', 'getManifest', 'on', 'emit'].filter(function (k) { return typeof p[k] === 'function'; }) : [];
    s.canSwitch = !!(vm && typeof vm.switchVideo === 'function');
    s.canRoute = !!(vm && typeof vm.handleVideoRoute === 'function');
    s.ready = !!(s.canSwitch && s.canRoute && s.playerApi);
    return s;
  }

  /* ==================== 与隔离世界通信 ==================== */

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__bfp !== MSG || d.dir !== 'to-main') return;

    function reply(payload) {
      window.postMessage(Object.assign({ __bfp: MSG, dir: 'from-main', reqId: d.reqId }, payload), '*');
    }

    if (d.cmd === 'probe') {
      var pr;
      try { pr = probe(); } catch (e) { pr = { ok: false, error: String(e && e.message) }; }
      reply({ evt: 'probe', probe: pr });
      return;
    }

    if (d.cmd === 'warm') {
      var wr;
      try { warmUp(); wr = { warmed: warmed }; } catch (e) { wr = { warmed: false, error: String(e && e.message) }; }
      reply({ evt: 'warm', warm: wr });
      return;
    }

    if (d.cmd === 'killContinuous') {
      var kr;
      try { keepContinuousState(true); kr = { off: contOff }; } catch (e) { kr = { off: false, error: String(e && e.message) }; }
      reply({ evt: 'killContinuous', cont: kr });
      return;
    }

    if (d.cmd === 'restoreContinuous') {
      var rr;
      try { restoreBiliContinuous(); rr = { off: contOff }; } catch (e) { rr = { off: contOff, error: String(e && e.message) }; }
      reply({ evt: 'restoreContinuous', cont: rr });
      return;
    }

    if (d.cmd === 'switch') {
      switchTo(d.req || {}).then(function (r) { reply({ evt: 'switch', result: r }); })
        .catch(function (e) { reply({ evt: 'switch', result: { ok: false, code: 'FATAL', detail: String(e && e.message) } }); });
      return;
    }
  }, false);

  log('main world ready v' + VERSION);

  /* 页面加载时清理历史版本残留，并记录用户真实偏好。
     不主动关闭 B 站连播 —— 它服务于「稍后再看」，全局关掉会让用户用不了。 */
  (function initContinuous() {
    var tries = 0;
    (function tick() {
      var ok = cleanStalePref();
      rememberUserPref();
      if (ok) return;
      if (tries < 240) { tries += 1; setTimeout(tick, 500); }   // 最多盯 2 分钟
    })();
  })();

  /* 每 2s 校正一次：只在「扩展已接管」期间维持关闭状态，其余时间保持 B 站原样 */
  setInterval(function () {
    if (contOff) {
      var vm = getVM();
      if (vm && vm.continuousPlay === true) {
        try { if (typeof vm.setContinuousPlay === 'function') vm.setContinuousPlay(false); } catch (e) { /* ignore */ }
      }
    }
  }, 2000);
})();
