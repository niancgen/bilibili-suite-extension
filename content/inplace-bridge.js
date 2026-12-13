/* content/inplace-bridge.js —— 隔离世界侧：注入主世界脚本 + postMessage 桥接
 *
 * MV3 里 content script 的 world 是 ISOLATED，读不到主世界的 __vue__，
 * 所以这里只做两件事：
 *   1. 用 <script src=chrome.runtime.getURL(...)> 把 inplace-main.js 注入主世界；
 *   2. 用 window.postMessage 做请求/应答桥。
 * 注入失败（CSP / 扩展上下文失效）时全部降级为「不支持原地换片」，由调用方整页跳转。
 */
(function () {
  'use strict';

  if (window.__BFP_BRIDGE__) return;
  window.__BFP_BRIDGE__ = true;

  var MSG = 'bfp-inplace';
  var seq = 0;
  var waiting = new Map();
  var injected = false;
  var injectPromise = null;

  function log() {
    try { console.log.apply(console, ['[BFP-bridge]'].concat([].slice.call(arguments))); } catch (e) { /* ignore */ }
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__bfp !== MSG || d.dir !== 'from-main') return;
    var w = waiting.get(d.reqId);
    if (!w) return;
    waiting.delete(d.reqId);
    clearTimeout(w.timer);
    w.resolve(d);
  }, false);

  function call(cmd, req, timeoutMs) {
    return new Promise(function (resolve) {
      var reqId = 'r' + (++seq) + '-' + Date.now();
      var timer = setTimeout(function () {
        waiting.delete(reqId);
        resolve(null);
      }, timeoutMs || 10000);
      waiting.set(reqId, { resolve: resolve, timer: timer });
      window.postMessage({ __bfp: MSG, dir: 'to-main', reqId: reqId, cmd: cmd, req: req }, '*');
    });
  }

  /* 注入主世界脚本（幂等） */
  function inject() {
    if (injectPromise) return injectPromise;
    injectPromise = new Promise(function (resolve) {
      var done = false;
      function ok() { if (!done) { done = true; injected = true; resolve(true); } }
      function fail(e) {
        if (done) return;
        done = true;
        log('inject failed', e && e.message);
        resolve(false);
      }

      // 先探一次：主世界脚本可能已经被上一次注入装上了
      call('probe', {}, 1200).then(function (r) {
        if (r) { ok(); return; }
        var s = document.createElement('script');
        try { s.src = chrome.runtime.getURL('content/inplace-main.js'); }
        catch (e) { fail(e); return; }
        s.onload = function () {
          s.remove();
          call('probe', {}, 2000).then(function (r2) { r2 ? ok() : fail(new Error('main world 无应答')); });
        };
        s.onerror = function () { s.remove(); fail(new Error('script 注入被拦截')); };
        (document.head || document.documentElement).appendChild(s);
      });
    });
    return injectPromise;
  }

  /* 对外 API */
  window.BFPInplace = {
    /** 探测当前页是否具备原地换稿能力 */
    probe: async function () {
      if (!(await inject())) return { ready: false, error: '主世界注入失败' };
      var r = await call('probe', {}, 3000);
      if (!r || !r.probe) return { ready: false, error: '主世界无应答' };
      return r.probe;
    },
    /** 让播放器自己换到目标稿件；失败返回 { ok:false, code } */
    switchTo: async function (req) {
      if (!(await inject())) return { ok: false, code: 'NO_INJECT', detail: '主世界注入失败' };
      var r = await call('switch', req, (req && req.timeout ? req.timeout : 8000) + 3000);
      if (!r || !r.result) return { ok: false, code: 'NO_REPLY', detail: '主世界无应答' };
      return r.result;
    },
    /** 预热播放器 MSE 管线（冷态首次换片会慢 1~2s，预热后降到 100~200ms） */
    warm: async function () {
      if (!(await inject())) return { warmed: false, error: '主世界注入失败' };
      var r = await call('warm', {}, 8000);
      return (r && r.warm) || { warmed: false };
    },
    /** 关闭 B 站自带自动连播（continuousPlay 在主世界，必须走这里）
        只在扩展队列开始连播时调用 */
    killContinuous: async function () {
      if (!(await inject())) return { off: false, error: '主世界注入失败' };
      var r = await call('killContinuous', {}, 5000);
      return (r && r.cont) || { off: false };
    },
    /** 恢复 B 站自带自动连播（保住「稍后再看」的连播能力）
        扩展队列停止接管时调用 */
    restoreContinuous: async function () {
      if (!(await inject())) return { off: false, error: '主世界注入失败' };
      var r = await call('restoreContinuous', {}, 5000);
      return (r && r.cont) || { off: false };
    },
    isInjected: function () { return injected; },
  };

  log('bridge ready');
})();
