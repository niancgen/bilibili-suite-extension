import { createWriteStream, mkdirSync, existsSync, copyFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export function ensureDir(p) { if (!existsSync(p)) mkdirSync(p, { recursive: true }); }

export function copyIfExists(src, dst) {
  if (!existsSync(src)) return false;
  ensureDir(dirname(dst));
  copyFileSync(src, dst);
  return true;
}

/** 极简 CDP 客户端：HTTP 建页 + WebSocket 收发 */
export class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const hs = this.handlers.get(msg.method) || [];
        for (const h of hs) { try { h(msg.params); } catch { /* ignore */ } }
      }
    });
  }
  static async attach(port, urlIncludes) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const t = list.find((x) => x.type === 'page' && (!urlIncludes || x.url.includes(urlIncludes)));
    if (!t) throw new Error('no target: ' + JSON.stringify(list.map((x) => x.url)));
    const cdp = new CDP(t.webSocketDebuggerUrl);
    await cdp.ready();
    cdp.target = t;
    return cdp;
  }
  ready() {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState === 1) return resolve();
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(new Error('ws error')), { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('timeout ' + method)); } }, 60000);
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  /** 在主世界求值（返回 JSON） */
  async evalMain(expr, timeout = 30000) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true, userGesture: true, timeout,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'eval error');
    }
    return r.result && r.result.value;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
