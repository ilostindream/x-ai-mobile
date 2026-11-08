/* X助手 · 手机 AI 评论 —— 运行时冒烟测试
 * 用最小 DOM/Chrome mock 真正执行 content.js，并模拟点击各面板按钮，
 * 捕获静态断言查不出的 ReferenceError / TypeError。
 * 跑法：node mobile-ai/tests/smoke_runtime.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');
const content = fs.readFileSync(path.join(root, 'src/content.js'), 'utf8');

const created = [];
function mkEl(tag) {
  const e = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '', id: '', textContent: '', value: '', checked: false,
    style: {}, children: [], listeners: {}, isConnected: true,
    isContentEditable: false, rows: 0, type: '', placeholder: '',
    classList: { toggle() {}, add() {}, remove() {} },
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); },
    remove() { this.removed = true; (this.children || []).forEach((c) => c.remove && c.remove()); },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    removeEventListener() {},
    setAttribute(k, v) { this[k] = v; },
    getAttribute() { return null; },
    removeAttribute() {},
    setPointerCapture() {},
    focus() {},
    select() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { width: 20, height: 20, left: 10, top: 10 }; },
    dispatchEvent() { return true; },
    contains() { return false; }
  };
  created.push(e);
  return e;
}

const documentEl = mkEl('html');
const bodyEl = mkEl('body');
const document = {
  readyState: 'complete',
  documentElement: documentEl,
  body: bodyEl,
  createElement: mkEl,
  addEventListener() {},
  querySelector() { return null; },
  querySelectorAll() { return []; },
  getElementById(id) { return created.find((e) => e.id === id && !e.removed) || null; },
  contains() { return false; },
  execCommand() { return true; }
};

const chrome = {
  runtime: {
    lastError: null,
    getURL: (p) => 'chrome-extension://fake/' + p,
    getManifest: () => ({ version: '1.1.2' }),
    sendMessage: (msg, cb) => {
      if (cb) cb({ ok: true, version: '1.1.2', text: '这是一条测试草稿', models: ['deepseek-flash'] });
    }
  },
  storage: {
    local: {
      get: (keys, cb) => { if (cb) cb({}); },
      set: (obj, cb) => { if (cb) cb(); }
    },
    onChanged: { addListener() {} }
  }
};

const ctx = {
  console: console, URL: URL, JSON: JSON, Promise: Promise, Set: Set,
  document: document, chrome: chrome,
  location: { href: 'https://x.com/i/status/1', hostname: 'x.com' },
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  MutationObserver: class { observe() {} },
  DataTransfer: class { setData() {} },
  ClipboardEvent: class {},
  PointerEvent: class {},
  MouseEvent: class {},
  Event: class {},
  fetch: () => Promise.resolve({ text: () => Promise.resolve('/* worker code */') }),
  setTimeout: (fn) => { try { fn(); } catch (e) { throw e; } return 1; },
  clearTimeout: () => {},
  setInterval: () => 1,
  innerWidth: 390,
  innerHeight: 844,
  visualViewport: null,
  addEventListener() {}
};
ctx.window = ctx;
ctx.globalThis = ctx;
vm.createContext(ctx);

let failed = 0;
function step(name, fn) {
  try { fn(); console.log('  ✓ ' + name); }
  catch (e) { failed++; console.log('  ✗ ' + name + '\n    ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n    ') : e)); }
}

function clickButton(text) {
  // 倒序找，永远拿最新打开的面板里的按钮
  const b = created.slice().reverse().find((e) => e.tagName === 'BUTTON' && !e.removed &&
    String(e.textContent || '').indexOf(text) >= 0 && e.listeners.click);
  assert.ok(b, '找不到按钮：' + text);
  (b.listeners.click || []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
}

step('content.js 顶层与 init() 可完整执行（悬浮球常驻、桥注入、SPA 守护）', () => {
  vm.runInContext(content, ctx);
  const fab = document.getElementById('xam-m-fab');
  assert.ok(fab, '悬浮球未创建');
  assert.ok(fab.listeners.pointerdown && fab.listeners.pointermove && fab.listeners.pointerup, '拖动事件未绑定');
});

step('点击悬浮球打开主面板，显示推文上下文与无 Key 引导', () => {
  clickButton('AI');
  const texts = created.filter((e) => !e.removed).map((e) => String(e.textContent || ''));
  assert.ok(texts.some((t) => t.indexOf('正在回复') >= 0), '缺上下文确认卡片');
  assert.ok(texts.some((t) => t.indexOf('⚙ 先设置 AI 接口') >= 0), '缺设置入口');
  assert.ok(texts.some((t) => t.indexOf('🧰 工具') >= 0), '无 Key 时也必须能导入配置');
});

step('手动指定推文面板可打开并保存', () => {
  clickButton('手动指定推文');
  clickButton('保存');
});

step('自检面板、帮助页可打开', () => {
  clickButton('重新读取');
  clickButton('自检 / 排错');
  clickButton('↻ 重新检测');
  clickButton('返回');
  clickButton('❓ 帮助');
  clickButton('🔍 自检');
  clickButton('返回');
});

step('设置页：代理模式提示、代理代码、工具入口全可打开', () => {
  clickButton('⚙ 先设置');
  clickButton('自建代理代码');
  const texts = created.filter((e) => !e.removed).map((e) => String(e.textContent || ''));
  assert.ok(texts.some((t) => t.indexOf('部署 4 步') >= 0), '缺代理部署说明');
  clickButton('返回设置');
  clickButton('🧰 工具');
});

step('工具页：风格、悬浮球、导出、导入、清空历史全链路', () => {
  clickButton('风格与字数');
  clickButton('保存');
  clickButton('⚙ 先设置');            // 保存后回主面板，再经设置页回工具页
  clickButton('🧰 工具');
  clickButton('悬浮球');
  clickButton('↺ 复位位置');
  clickButton('返回');
  clickButton('导出配置');
  const exported = created.filter((e) => e.tagName === 'TEXTAREA' && e.value && e.value.indexOf('_xam') >= 0);
  assert.ok(exported.length, '导出框没有生成配置文本');
  clickButton('返回');
  clickButton('导入配置');
  clickButton('导入并保存');          // 空文本应被 parseConfig 挡住且不抛错
  clickButton('返回');
  clickButton('🗑 清空历史');
});

step('未配置 Key 时主面板仍给出代理引导与导入配置入口', () => {
  const texts = created.filter((e) => !e.removed).map((e) => String(e.textContent || ''));
  assert.ok(texts.some((t) => t.indexOf('还没填 API Key') >= 0), '缺首次使用引导');
  assert.ok(texts.some((t) => t.indexOf('🧰 工具') >= 0), '缺导入配置入口');
});

// 另起一个 ctx，用带 Key 的 storage 跑完整生成 → 插入 → 草稿链路
step('带 Key 的完整生成链路（含自动填入失败降级）', () => {
  created.length = 0;
  const ctx2 = Object.assign({}, ctx);
  ctx2.chrome = Object.assign({}, chrome, {
    storage: Object.assign({}, chrome.storage, {
      local: {
        get: (keys, cb) => cb({ xam_mobile_ai_cfg_v1: { base: 'https://api.deepseek.com', key: 'sk-test', model: 'deepseek-flash', notes: '' } }),
        set: (obj, cb) => { if (cb) cb(); }
      }
    })
  });
  ctx2.document = Object.assign({}, document, {
    createElement: mkEl,
    getElementById(id) { return created.find((e) => e.id === id && !e.removed) || null; }
  });
  ctx2.window = ctx2;
  ctx2.globalThis = ctx2;
  vm.createContext(ctx2);
  vm.runInContext(content, ctx2);
  const fab = ctx2.document.getElementById('xam-m-fab');
  assert.ok(fab);
  (fab.listeners.click || []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const styleBtn = created.find((e) => e.tagName === 'BUTTON' && !e.removed &&
    String(e.textContent || '') === '补充观点' && e.listeners.click);
  assert.ok(styleBtn, '带 Key 时应出现风格按钮');
  styleBtn.listeners.click.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  const texts = created.filter((e) => !e.removed).map((e) => String(e.textContent || ''));
  assert.ok(texts.some((t) => t.indexOf('自动填入未完成') >= 0 || t.indexOf('草稿') >= 0), '缺草稿卡片');
});

console.log('\n冒烟结果：' + (failed ? failed + ' 项失败' : '全部通过'));
if (failed) process.exitCode = 1;
