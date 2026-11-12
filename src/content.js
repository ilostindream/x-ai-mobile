'use strict';
/* X助手 · 手机 AI 评论 —— 内容脚本（隔离世界）
 * 设计原则：
 *  1. 不依赖 X 的工具栏 DOM，悬浮球常驻，桌面版 / 移动版 / 强制桌面站点都能用；
 *  2. 生成后只派发一次 paste 交给 X 的受控编辑器，明确失败后才降级，绝不叠加旧内容；
 *  3. 自动填入失败一律降级为「可编辑草稿 + 一键复制」，换一条清空桥失败还会自动复制；
 *  4. 配置、风格、历史、悬浮球位置全部页面内完成并存 chrome.storage.local，不依赖设置页；
 *  5. 推荐把接口指向自建代理，让真 Key 只留在云端，手机只存令牌。
 */
(function () {
  const CFG_KEY = 'xam_mobile_ai_cfg_v1';
  const HIST_KEY = 'xam_mobile_ai_hist_v1';
  const STYLES_KEY = 'xam_mobile_ai_styles_v1';
  const POS_KEY = 'xam_mobile_ai_pos_v1';
  const CTX_KEY = 'xam_mobile_ai_ctx_v1';
  const DL_KEY = 'xam_mobile_ai_dl_v1';
  const TR_KEY = 'xam_mobile_ai_tr_v1';   // v1.2.0：翻译设置（与 translate.js 共享同一个 key）
  const VERSION = '1.2.2';
  const BRIDGE_FILE = 'src/inject.js';
  const PROXY_FILE = 'proxy/worker.js';
  const DEFAULT_BASE = 'https://api.deepseek.com';
  const DEFAULT_MODEL = 'deepseek-flash';
  const STYLE_MARK = '【说话风格·最高优先级】';
  const ED_REQ = '__XAM_M_ED_REQ__';
  const ED_RES = '__XAM_M_ED_RES__';
  const MATCH_PATTERNS = [
    'https://x.com/*', 'https://*.x.com/*',
    'https://twitter.com/*', 'https://*.twitter.com/*'
  ];

  const STYLES = [
    { label: '智能匹配', prompt: '根据推文内容自动选择最合适的口吻：内容专业就专业接话，轻松就轻松接话' },
    { label: '极简回复', prompt: '极短的一句，点到即止，不展开、不解释、不铺陈', maxChars: 14 },
    { label: '补充观点', prompt: '在对方观点基础上补充一个新的角度或信息，语气谦和' },
    { label: '友好提问', prompt: '表达兴趣并提出一个具体、开放式的追问，展示真的想交流' },
    { label: '专业分析', prompt: '给出理性、有信息量的分析视角，语气克制、就事论事' },
    { label: '幽默轻松', prompt: '幽默、俏皮但不刻薄，可以玩梗，避免冒犯' },
    { label: '礼貌反驳', prompt: '先肯定合理之处，再温和地提出不同看法，不抬杠' },
    { label: '赞同共鸣', prompt: '表达真诚的赞同与共鸣，可以补充一句自己的感受或经历' }
  ];

  /* PURE-START */
  const KNOWN_HOSTS = [
    'api.deepseek.com', 'api.openai.com', 'api.moonshot.cn', 'api.moonshot.ai',
    'open.bigmodel.cn', 'api.siliconflow.cn', 'dashscope.aliyuncs.com', 'api.lkeap.cloud.tencent.com'
  ];

  function norm(s) {
    return String(s || '').replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function styleNotes(notes) {
    if (!notes) return '';
    return '\n\n' + STYLE_MARK + '\n用户的说话风格设定：' + notes + '\n' +
      '这是最高优先级约束，输出必须明显体现：语气、句长、用词习惯都要跟着它走，不要输出中性、书面化或客服腔的默认文案。' +
      '若与「只输出内容本身」等格式要求冲突，格式要求仍优先。';
  }

  function systemPrompt(st, notes) {
    const tight = !!(st && st.maxChars);
    let s = '你在帮用户起草一条发在 X（推特）上的中文回复。硬性要求：\n' +
      '- 像真人随手打的口语，自然、有个性，不要客套话\n' +
      '- ' + (tight ? '本条字数极紧，以文末的字数上限为准' : '长度 1~3 句') +
      '，最多 1 个 emoji，不要 hashtag，不要 @ 对方\n' +
      '- 直接输出回复内容本身：不要引号、不要解释、不要任何前后缀\n' +
      '- 必须与推文内容具体相关，不要泛泛而谈\n' +
      '- 本条回复的风格：' + (st && st.prompt ? st.prompt : '自然接话') + '\n';
    s += styleNotes(notes);
    if (tight) {
      s += '\n\n【字数硬约束·最终校验，高于以上全部风格设定】\n' +
        '整条回复不超过 ' + st.maxChars + ' 个字（按字符计，含标点）：宁可更短、点到即止，也不要刚好写满。' +
        '即使用户的说话风格偏长句、偏铺叙，也必须压缩到 ' + st.maxChars + ' 字以内。' +
        '只输出这一句内容本身，不要引号、编号、解释、前后缀或换行。';
    }
    return s;
  }

  function userMessage(ctx, avoid) {
    let s = '推文作者：' + (ctx && ctx.handle ? ctx.handle : '（未知）') +
      '\n推文内容：\n' + (ctx && ctx.text ? ctx.text : '（未读取到正文）');
    if (avoid && avoid.length) {
      s += '\n\n你已经为这条推文生成过以下回复，用户不满意。新回复必须在观点、切入角度或句式上明显不同，禁止只做同义改写：\n- ' +
        avoid.join('\n- ');
    }
    return s;
  }

  function fitMaxChars(text, max) {
    let t = (text || '').trim()
      .replace(/^["'「」『』《》\s]+|["'「」『』《》\s]+$/g, '')
      .replace(/[\r\n]+/g, ' ').trim();
    const arr = Array.from(t);
    if (arr.length > max) {
      t = arr.slice(0, max).join('').replace(/[，,、；;：:。.!！?？\s]+$/, '');
    }
    return t;
  }

  function aiErrorHint(res) {
    const s = Number(res && res.status) || 0;
    const msg = String((res && res.error) || '');
    const retried = Number(res && res.retried) || 0;
    const again = retried ? ' 已自动重试 ' + retried + ' 次。' : '';
    if ([500, 502, 503, 504, 529].indexOf(s) >= 0) {
      return '服务商临时故障，与 Key / 余额 / 模型名无关。' + again + '稍后再试。';
    }
    if (s === 401 || s === 403) return 'Key 无效或无权限，请在设置里重新填写并测试连接。';
    if (s === 402) return '账户余额不足。';
    if (s === 429) return '请求频率超限，稍等片刻。';
    if (s === 400 || s === 404 || s === 422) return '模型名或参数不被接受，DeepSeek 当前可用 deepseek-flash。';
    if (!s || /超时|网络|代理|fetch/i.test(msg)) return '网络或代理不通，检查网络与接口域名权限。' + again;
    return msg || '调用失败，请点「测试连接」核对接口。';
  }

  function isKnownHost(base) {
    try { return KNOWN_HOSTS.indexOf(new URL(base).hostname) >= 0; } catch (e) { return false; }
  }

  function proxyModeLabel(base) {
    if (!base) return '未配置接口地址';
    return isKnownHost(base)
      ? '直连 AI 服务商：真 Key 存在这台手机，建议改自建代理'
      : '自建代理 / 自定义端点：手机可以只存代理令牌';
  }

  /* 键盘弹出时把悬浮球抬到可视区底部：fixed 相对 layout viewport，
   * 安卓软键盘会盖住 bottom:16px 的元素，这里按 visualViewport 补上被遮住的高度。 */
  function fabBottom(innerHeight, vvHeight, vvOffsetTop) {
    const ih = Number(innerHeight) || 0;
    const vh = Number(vvHeight) || 0;
    const vt = Number(vvOffsetTop) || 0;
    if (vh <= 0 || ih <= 0) return 16;
    const hidden = Math.max(0, ih - vh - vt);
    return 16 + Math.min(hidden, Math.max(0, ih * 0.6));
  }

  function clamp(v, lo, hi) {
    const n = Number(v);
    if (!isFinite(n)) return lo;
    return Math.min(Math.max(n, lo), Math.max(lo, hi));
  }

  function matchHost(hostname, patterns) {
    const h = String(hostname || '').toLowerCase();
    return (patterns || []).some((p) => {
      const host = String(p).replace(/^https?:\/\//, '').split('/')[0];
      if (host === h) return true;
      return host.indexOf('*.') === 0 && h.endsWith(host.slice(1));
    });
  }

  function diagText(d) {
    const rows = [
      ['内容脚本已注入', d.injected, '能看到这个面板就说明脚本跑起来了'],
      ['当前地址', true, d.href || '（读取失败）'],
      ['域名匹配', d.hostMatch, d.hostMatch ? '在扩展匹配范围内' : '不在匹配范围，检查是否开了代理域名'],
      ['回复框', d.editor, d.editorCount ? ('检测到 ' + d.editorCount + ' 个编辑器候选') : '未检测到编辑器候选（点开回复框后再重测）'],
      ['MAIN 清空桥', d.bridgeOk, d.bridgeText || '未知'],
      ['本地存储', d.storageOk, d.storageText || 'chrome.storage.local'],
      ['后台通信', d.pingOk, d.pingText || '未检测']
    ];
    (d.extra || []).forEach((r) => rows.push(r));
    return rows.map((r) => (r[1] ? '✅ ' : '⚠️ ') + r[0] + '：' + r[2]).join('\n');
  }

  /* ---- v1.1.0 新增纯逻辑：上下文、风格、配置迁移 ---- */
  function shorten(s, n) {
    const a = Array.from(String(s || ''));
    const lim = Number(n) || 40;
    return a.length > lim ? a.slice(0, lim).join('') + '…' : a.join('');
  }

  function contextSummary(ctx) {
    const c = ctx || {};
    return '正在回复 ' + (c.handle || '（未知作者）') + '：' + shorten(norm(c.text), 40) +
      (c.source ? '\n来源：' + c.source : '');
  }

  function normalizeLimit(v) {
    const n = parseInt(v, 10);
    if (!isFinite(n) || n < 1) return 0;
    return Math.min(200, n);
  }

  function mergeStyles(base, custom) {
    const c = (custom && typeof custom === 'object') ? custom : {};
    return (base || []).map((st) => {
      const o = (c[st.label] && typeof c[st.label] === 'object') ? c[st.label] : {};
      const prompt = (typeof o.prompt === 'string' && o.prompt.trim()) ? o.prompt.trim() : st.prompt;
      const maxChars = ('maxChars' in o) ? normalizeLimit(o.maxChars) : (st.maxChars || 0);
      const out = { label: st.label, prompt: prompt };
      if (maxChars) out.maxChars = maxChars;
      return out;
    });
  }

  function maskKey(k) {
    const s = String(k || '');
    if (!s) return '（未设置）';
    if (s.length <= 8) return s.slice(0, 2) + '****';
    return s.slice(0, 3) + '****' + s.slice(-4);
  }

  function exportConfig(cfg, styles, includeKey) {
    const c = cfg || {};
    const out = {
      _xam: 1,
      from: 'mobile-ai',
      base: String(c.base || DEFAULT_BASE),
      model: String(c.model || DEFAULT_MODEL),
      notes: String(c.notes || '')
    };
    if (includeKey) out.key = String(c.key || '');
    out.styles = {};
    Object.keys(styles || {}).slice(0, 30).forEach((k) => {
      const v = styles[k] || {};
      out.styles[String(k).slice(0, 20)] = {
        prompt: String(v.prompt || '').slice(0, 500),
        maxChars: normalizeLimit(v.maxChars)
      };
    });
    return JSON.stringify(out, null, 2);
  }

  function parseConfig(text) {
    let raw;
    try { raw = JSON.parse(String(text || '')); } catch (e) { throw new Error('不是有效的 JSON 文本'); }
    if (!raw || raw._xam !== 1) throw new Error('不是 X助手配置文本（缺 _xam:1）');
    const base = String(raw.base || '').trim();
    if (!/^https?:\/\//i.test(base)) throw new Error('接口地址必须以 http(s) 开头');
    try { new URL(base); } catch (e) { throw new Error('接口地址格式不对'); }
    const styles = {};
    if (raw.styles && typeof raw.styles === 'object') {
      Object.keys(raw.styles).slice(0, 30).forEach((k) => {
        const v = raw.styles[k] || {};
        styles[String(k).slice(0, 20)] = {
          prompt: String(v.prompt || '').slice(0, 500),
          maxChars: normalizeLimit(v.maxChars)
        };
      });
    }
    return {
      base: base.replace(/\/+$/, ''),
      key: String(raw.key || '').slice(0, 300),
      hasKey: !!(raw.key && String(raw.key).length),
      model: String(raw.model || DEFAULT_MODEL).slice(0, 80),
      notes: String(raw.notes || '').slice(0, 500),
      styles: styles
    };
  }

  function desktopFields(cfg, includeKey) {
    const c = cfg || {};
    return '桌面版 AI 设置（xam_ai_cfg_v1）逐项复制：\n' +
      '接口地址：' + String(c.base || DEFAULT_BASE) + '\n' +
      'API Key：' + (includeKey ? String(c.key || '') : '（未导出，请手动填）') + '\n' +
      '模型名：' + String(c.model || DEFAULT_MODEL) + '\n' +
      '风格备注：' + (String(c.notes || '') || '（空）');
  }
  function desktopSnippet(cfg, includeKey) {
    const c = cfg || {};
    const patch = {
      base: String(c.base || DEFAULT_BASE),
      model: String(c.model || DEFAULT_MODEL),
      notes: String(c.notes || '')
    };
    if (includeKey) patch.key = String(c.key || '');
    return 'chrome.storage.local.get("xam_ai_cfg_v1", function (r) {\n' +
      '  chrome.storage.local.set({ xam_ai_cfg_v1: Object.assign({}, r.xam_ai_cfg_v1 || {}, ' +
      JSON.stringify(patch) + ') }, function () {\n' +
      '    console.log("X助手 AI 配置已写入，请刷新设置页");\n' +
      '  });\n' +
      '});';
  }
  /* PURE-END */

  let cfg = { base: DEFAULT_BASE, model: DEFAULT_MODEL, key: '', notes: '' };
  let stylesCustom = {};
  let recent = [];
  let fabPos = null;
  let fabMini = false;
  let manualCtx = null;
  let lastStyle = STYLES[0];
  let busy = false;
  let maskEl = null;
  let panelEl = null;
  let toastEl = null;
  let toastTimer = null;
  let syncTimer = null;
  let storageOk = false;
  let storageText = 'chrome.storage.local';
  let bridgeText = '未注入';
  let bridgeOk = false;
  let dragging = false;
  let suppressClick = false;
  let dlEnabled = true;
  let trCfg = null;                        // v1.2.0：翻译设置镜像（trReplyBtn 等开关）
  let a2eRunning = false;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function toast(msg) {
    try {
      if (!toastEl) {
        toastEl = el('div', 'xam-m-toast');
        document.documentElement.appendChild(toastEl);
      }
      toastEl.textContent = msg;
      toastEl.style.display = 'block';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { if (toastEl) toastEl.style.display = 'none'; }, 2600);
    } catch (e) { /* ignore */ }
  }

  /* 安卓 service worker 常被系统回收，首次点击可能报「后台无响应」。
   * 只对连接级错误静默重试一次，业务错误（Key 无效、余额不足等）原样返回。 */
  function send(type, data, cb, attempt) {
    const n = attempt || 0;
    const msg = Object.assign({ type: type }, data || {});
    const retry = () => {
      if (n >= 1 || type === 'xam_m_ping') {
        cb && cb({ ok: false, error: '后台无响应，请重新打开页面再试' });
        return;
      }
      setTimeout(() => send(type, data, cb, n + 1), 450);
    };
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        const err = chrome.runtime && chrome.runtime.lastError;
        const txt = String((res && res.error) || (err && err.message) || '');
        const transient = !!err || !res ||
          (res.ok === false && /后台无响应|接收端不存在|context invalidated|Could not establish|Extension context|无响应/i.test(txt));
        if (transient) { retry(); return; }
        cb && cb(res || { ok: false, error: '后台无响应' });
      });
    } catch (e) {
      if (n < 1 && type !== 'xam_m_ping') setTimeout(() => send(type, data, cb, n + 1), 450);
      else cb && cb({ ok: false, error: e.message });
    }
  }

  function put(key, val, cb) {
    try {
      chrome.storage.local.set({ [key]: val }, () => {
        const err = chrome.runtime && chrome.runtime.lastError;
        cb && cb(!err);
      });
    } catch (e) { cb && cb(false); }
  }

  function loadState() {
    try {
      chrome.storage.local.get([CFG_KEY, HIST_KEY, STYLES_KEY, POS_KEY, CTX_KEY, DL_KEY, TR_KEY], (res) => {
        const err = chrome.runtime && chrome.runtime.lastError;
        if (err) { storageOk = false; storageText = '读取失败：' + err.message; return; }
        storageOk = true;
        storageText = '读写正常';
        const d = res || {};
        if (d[CFG_KEY] && typeof d[CFG_KEY] === 'object') cfg = Object.assign({}, cfg, d[CFG_KEY]);
        if (Array.isArray(d[HIST_KEY])) recent = d[HIST_KEY].filter((x) => typeof x === 'string').slice(-20);
        if (d[STYLES_KEY] && typeof d[STYLES_KEY] === 'object') stylesCustom = d[STYLES_KEY];
        if (d[POS_KEY] && typeof d[POS_KEY] === 'object') {
          fabPos = d[POS_KEY];
          fabMini = !!d[POS_KEY].mini;
        }
        if (d[CTX_KEY] && typeof d[CTX_KEY] === 'object') manualCtx = d[CTX_KEY];
        if (typeof d[DL_KEY] === 'boolean') dlEnabled = d[DL_KEY];
        if (d[TR_KEY] && typeof d[TR_KEY] === 'object') trCfg = d[TR_KEY];
        syncFab();
      });
      chrome.storage.onChanged.addListener((ch, area) => {
        if (area !== 'local') return;
        if (ch[CFG_KEY]) cfg = Object.assign({}, cfg, ch[CFG_KEY].newValue || {});
        if (ch[HIST_KEY] && Array.isArray(ch[HIST_KEY].newValue)) recent = ch[HIST_KEY].newValue.slice(-20);
        if (ch[STYLES_KEY]) stylesCustom = ch[STYLES_KEY].newValue || {};
        if (ch[POS_KEY]) {
          fabPos = ch[POS_KEY].newValue || null;
          fabMini = !!(fabPos && fabPos.mini);
          applyMini();
          updateFabPos();
        }
        if (ch[CTX_KEY]) manualCtx = ch[CTX_KEY].newValue || null;
        if (ch[DL_KEY]) {
          dlEnabled = !!ch[DL_KEY].newValue;
          scheduleTweetScan();
        }
        if (ch[TR_KEY]) {
          trCfg = ch[TR_KEY].newValue || null;
          if (typeof decorateComposers === 'function') decorateComposers();
        }
      });
    } catch (e) { storageOk = false; storageText = '不支持：' + e.message; }
  }

  function saveHistory() { put(HIST_KEY, recent.slice(-20)); }
  function styleList() { return mergeStyles(STYLES, stylesCustom); }

  /* v1.0.1：不再在 manifest 里声明 world:MAIN（部分手机浏览器会整包跳过），
   * 改为按需把桥脚本作为扩展资源注入页面；被 CSP 拦下也不影响生成与复制。 */
  function bootBridge() {
    if (document.querySelector('script[data-xam-m-bridge]')) return;
    try {
      const s = document.createElement('script');
      s.src = chrome.runtime.getURL(BRIDGE_FILE);
      s.setAttribute('data-xam-m-bridge', '1');
      s.onload = () => { bridgeOk = true; bridgeText = '已注入（换一条可清空重写）'; s.setAttribute('data-state', 'ok'); };
      s.onerror = () => { bridgeOk = false; bridgeText = '被页面 CSP 拦截，换一条只给可复制草稿'; s.setAttribute('data-state', 'blocked'); };
      (document.head || document.documentElement).appendChild(s);
      bridgeText = '正在注入…';
    } catch (e) {
      bridgeOk = false;
      bridgeText = '浏览器不支持：' + e.message;
    }
  }

  function visible(node) {
    try {
      if (!node || !node.isConnected) return false;
      const r = node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const st = getComputedStyle(node);
      const op = parseFloat(st.opacity);
      return st.visibility !== 'hidden' && st.display !== 'none' && !(op < 0.05);
    } catch (e) { return false; }
  }

  const EDITOR_SEL = [
    '[contenteditable]', 'textarea', 'input[type="text"]', '[role="textbox"]',
    '[data-testid*="tweetTextarea"]', '[data-testid*="composer"]'
  ].join(',');

  // textarea 的值在 .value，contenteditable 在 .textContent，统一取，避免误判「空框」
  function editorText(n) {
    if (!n) return '';
    try {
      const tag = (n.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') return String(n.value || '');
      return String(n.textContent || '');
    } catch (e) { return ''; }
  }

  function isEditorLike(n) {
    try {
      if (!n || !n.isConnected) return false;
      if (n.closest('.xam-m-panel') || n.closest('.xam-m-mask') || n.id === 'xam-m-fab') return false;
      const tag = (n.tagName || '').toUpperCase();
      if (tag === 'TEXTAREA' || tag === 'INPUT') return true;
      // v1.0.2：移动版 X 可能用 contenteditable="plaintext-only" 或空值，
      // 原来只认属性值恰为 true 的元素，会全部漏掉 → 表现为「找不到回复框」
      if (n.isContentEditable) return true;
      if (n.getAttribute('role') === 'textbox') return true;
      const tid = n.getAttribute('data-testid') || '';
      return /tweetTextarea|composer/i.test(tid);
    } catch (e) { return false; }
  }

  function editorCandidates() {
    let list = [];
    try { list = Array.prototype.slice.call(document.querySelectorAll(EDITOR_SEL)); } catch (e) { return []; }
    const vis = list.filter((n) => isEditorLike(n) && visible(n));
    // 移动版有时把编辑区做成 0 尺寸容器，放宽一次，别把「有框」报成「没框」
    return vis.length ? vis : list.filter(isEditorLike);
  }

  function findEditor() {
    const list = editorCandidates();
    let best = null;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const label = [n.getAttribute('aria-label'), n.getAttribute('data-placeholder'),
        n.getAttribute('placeholder'), n.getAttribute('data-testid')].join(' ');
      if (/reply|回复/i.test(label)) return n;
      if (!best) best = n;
    }
    return best;
  }

  function editorDump() {
    let list = [];
    try {
      list = Array.prototype.slice.call(document.querySelectorAll(EDITOR_SEL))
        .filter((n) => !n.closest('.xam-m-panel'));
    } catch (e) { /* ignore */ }
    if (!list.length) return '页面里没有任何 contenteditable / textarea / textbox 候选（编辑器可能在 iframe）';
    return list.slice(0, 10).map((n, i) => {
      let r = null;
      try { r = n.getBoundingClientRect(); } catch (e) { /* ignore */ }
      return (i + 1) + '. <' + (n.tagName || '?').toLowerCase() + '> ce=' +
        (n.getAttribute('contenteditable') || '-') + ' role=' + (n.getAttribute('role') || '-') +
        ' tid=' + (n.getAttribute('data-testid') || '-') + ' ph=' +
        String(n.getAttribute('data-placeholder') || n.getAttribute('placeholder') || '-').slice(0, 16) +
        ' isCE=' + (n.isContentEditable ? 'Y' : 'N') + ' vis=' + (visible(n) ? 'Y' : 'N') +
        ' size=' + (r ? Math.round(r.width) + 'x' + Math.round(r.height) : '?');
    }).join('\n');
  }

  // 移动版 X 的「发布你的回复」常是占位节点，点一下才创建真正的编辑器
  function activateComposer() {
    const sels = [
      '[data-testid*="tweetTextarea"]',
      '[data-placeholder*="回复"]', '[data-placeholder*="Reply"]',
      '[aria-label*="回复"]', '[aria-label*="Reply"]'
    ];
    const seen = new Set();
    for (let i = 0; i < sels.length; i++) {
      let list = [];
      try { list = Array.prototype.slice.call(document.querySelectorAll(sels[i])); } catch (e) { continue; }
      for (let j = 0; j < list.length; j++) {
        const n = list[j];
        if (!n || seen.has(n) || n.closest('.xam-m-panel') || !visible(n)) continue;
        if ((n.tagName || '').toUpperCase() === 'BUTTON' || n.getAttribute('role') === 'button') continue;
        const ph = String(n.getAttribute('data-placeholder') || n.getAttribute('aria-label') || '');
        if (!isEditorLike(n) && !/回复|Reply/i.test(ph)) continue;
        seen.add(n);
        try {
          ['pointerdown', 'mousedown', 'mouseup', 'click'].forEach((t) => {
            try {
              const E = t === 'pointerdown' ? PointerEvent : MouseEvent;
              n.dispatchEvent(new E(t, { bubbles: true, cancelable: true, view: window }));
            } catch (e) { n.dispatchEvent(new Event(t, { bubbles: true })); }
          });
          if (typeof n.focus === 'function') n.focus();
          return true;
        } catch (e) { /* 换下一个候选 */ }
      }
    }
    return false;
  }

  /* v1.1.0：只取「被回复的那条推文」。
   * 回复弹层里往往同时有别人的评论、时间线上还有别的推文，
   * 以前取页面第一个 tweetText 会答非所问；现在按作用域Priority锁定原推。 */
  function pickContext() {
    if (manualCtx && norm(manualCtx.text)) {
      return { text: norm(manualCtx.text), handle: norm(manualCtx.handle), source: '手动指定' };
    }
    const ed = findEditor();
    const scopes = [];
    if (ed) {
      const dlg = ed.closest('[role="dialog"]') || ed.closest('#layers');
      if (dlg) scopes.push([dlg, '回复弹层']);
      const card = ed.closest('article') || ed.closest('[data-testid="tweet"]');
      if (card) scopes.push([card, '回复框所在卡片']);
    }
    const layer = document.querySelector('#layers');
    if (layer && !scopes.some((s) => s[0] === layer)) scopes.push([layer, '回复弹层']);
    scopes.push([document, '页面兜底']);

    let node = null;
    let text = '';
    let source = '';
    for (let i = 0; i < scopes.length && !text; i++) {
      const root = scopes[i][0];
      let list = [];
      try { list = root.querySelectorAll('[data-testid="tweetText"]'); } catch (e) { continue; }
      for (let j = 0; j < list.length; j++) {
        const t = norm(list[j].innerText || list[j].textContent);
        if (t && visible(list[j])) { node = list[j]; text = t; source = scopes[i][1]; break; }
      }
    }
    const handleOf = (n) => {
      const art = n && (n.closest('article') || n.closest('[data-testid="tweet"]'));
      const a = art && art.querySelector('[data-testid="User-Name"] a[href^="/"]');
      return a ? '@' + String(a.getAttribute('href') || '').replace(/^\//, '').split('/')[0] : '';
    };
    let handle = handleOf(node);
    if (!handle) {
      const a = document.querySelector('#layers [data-testid="User-Name"] a[href^="/"]');
      if (a) handle = '@' + String(a.getAttribute('href') || '').replace(/^\//, '').split('/')[0];
    }
    return { text: text || '（未能读取到推文正文）', handle: handle, source: source || '未找到' };
  }

  function ensureFab() {
    const old = document.getElementById('xam-m-fab');
    if (old) return old;
    const b = el('button', 'xam-m-fab', 'AI');
    b.id = 'xam-m-fab';
    b.type = 'button';
    b.title = 'AI 评论（可拖动 · 点开选风格 / 自检）';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (suppressClick) return;
      if (fabMini) { setMini(false); toast('悬浮球已恢复'); return; }
      if (busy) { toast('正在生成，请稍候'); return; }
      if (panelEl) { closePanel(); return; }
      showMainPanel();
    });
    /* v1.1.0：可拖动 + 位置记忆。移动超过 8px 才算拖动，避免误触发打开面板。 */
    let drag = null;
    b.addEventListener('pointerdown', (e) => {
      try {
        const r = b.getBoundingClientRect();
        drag = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
        b.setPointerCapture(e.pointerId);
      } catch (err) { drag = null; }
    });
    b.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 8) { drag.moved = true; dragging = true; b.classList.add('xam-m-dragging'); }
      if (!drag.moved) return;
      b.style.left = clamp(drag.left + dx, 4, Math.max(4, (window.innerWidth || 360) - 56)) + 'px';
      b.style.top = clamp(drag.top + dy, 4, Math.max(4, (window.innerHeight || 640) - 56)) + 'px';
      b.style.right = 'auto';
      b.style.bottom = 'auto';
    });
    const endDrag = () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      b.classList.remove('xam-m-dragging');
      if (!moved) return;
      dragging = false;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 350);
      fabPos = { left: parseFloat(b.style.left) || 0, top: parseFloat(b.style.top) || 0, mini: fabMini };
      savePos();
    };
    b.addEventListener('pointerup', endDrag);
    b.addEventListener('pointercancel', endDrag);
    (document.body || document.documentElement).appendChild(b);
    return b;
  }

  function savePos() {
    put(POS_KEY, Object.assign({}, fabPos || {}, { mini: fabMini }));
  }

  function setMini(v) {
    fabMini = !!v;
    applyMini();
    savePos();
  }

  function applyMini() {
    const fab = document.getElementById('xam-m-fab');
    if (fab) fab.classList.toggle('xam-m-mini', fabMini);
  }

  function updateFabPos() {
    const fab = document.getElementById('xam-m-fab');
    if (!fab || dragging) return;
    try {
      const vv = window.visualViewport;
      if (fabPos && isFinite(fabPos.left) && isFinite(fabPos.top)) {
        const maxTop = Math.max(8, (vv ? vv.height + (vv.offsetTop || 0) : (window.innerHeight || 640)) - 60);
        fab.style.left = clamp(fabPos.left, 4, Math.max(4, (window.innerWidth || 360) - 56)) + 'px';
        fab.style.top = clamp(fabPos.top, 4, maxTop) + 'px';
        fab.style.right = 'auto';
        fab.style.bottom = 'auto';
      } else {
        fab.style.left = 'auto';
        fab.style.top = 'auto';
        fab.style.right = '16px';
        fab.style.bottom = fabBottom(window.innerHeight, vv && vv.height, vv && vv.offsetTop) + 'px';
      }
    } catch (e) { /* ignore */ }
  }

  function syncFab() {
    const fab = ensureFab();
    if (!fab) return;
    const hasEditor = !!findEditor();
    // v1.0.1：球常驻可见，只用颜色区分状态，避免「没检测到编辑器=完全看不到」的假故障
    fab.classList.toggle('xam-m-ready', hasEditor);
    fab.classList.toggle('xam-m-idle', !hasEditor);
    fab.classList.toggle('xam-m-busy', busy);
    applyMini();
    updateFabPos();
  }

  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => { syncTimer = null; syncFab(); }, 220);
  }

  function closePanel() {
    if (maskEl) { maskEl.remove(); maskEl = null; }
    if (panelEl) { panelEl.remove(); panelEl = null; }
  }

  function openPanel(title) {
    closePanel();
    maskEl = el('div', 'xam-m-mask');
    maskEl.addEventListener('click', closePanel);
    document.documentElement.appendChild(maskEl);
    const p = el('div', 'xam-m-panel');
    panelEl = p;
    const hd = el('div', 'xam-m-hd');
    hd.appendChild(el('div', 'xam-m-title', title));
    const x = el('button', 'xam-m-x', '✕');
    x.type = 'button';
    x.addEventListener('click', closePanel);
    hd.appendChild(x);
    p.appendChild(hd);
    document.documentElement.appendChild(p);
    return p;
  }

  function mkBtn(label, cls, fn) {
    const b = el('button', 'xam-m-btn' + (cls ? ' ' + cls : ''), label);
    b.type = 'button';
    b.addEventListener('click', (e) => { e.preventDefault(); try { fn(); } catch (err) { toast('操作失败：' + err.message); } });
    return b;
  }

  function field(label, type, value, placeholder) {
    const f = el('div', 'xam-m-field');
    f.appendChild(el('label', 'xam-m-label', label));
    const inp = el('input', 'xam-m-input');
    inp.type = type;
    inp.value = value == null ? '' : value;
    inp.placeholder = placeholder || '';
    inp.setAttribute('autocomplete', 'off');
    inp.setAttribute('spellcheck', 'false');
    f.appendChild(inp);
    return { wrap: f, input: inp };
  }

  function codeBox(rows, text) {
    const ta = el('textarea', 'xam-m-card xam-m-code');
    ta.rows = rows;
    ta.value = text;
    ta.readOnly = true;
    ta.setAttribute('spellcheck', 'false');
    return ta;
  }

  function showMainPanel() {
    const p = openPanel('AI 评论草稿');
    p.appendChild(el('div', 'xam-m-sub', '选风格生成草稿 · 自动填入回复框 · 失败自动给可编辑卡片'));
    const ctx = pickContext();
    p.appendChild(el('div', 'xam-m-card xam-m-ctx', contextSummary(ctx)));
    const ctxRow = el('div', 'xam-m-row');
    ctxRow.appendChild(mkBtn('↻ 重新读取', 'xam-m-ghost', showMainPanel));
    ctxRow.appendChild(mkBtn(manualCtx ? '✎ 改推文（手动中）' : '✎ 手动指定推文', 'xam-m-ghost', showContextEditor));
    p.appendChild(ctxRow);

    if (!cfg.key) {
      const b = mkBtn('⚙ 先设置 AI 接口', 'xam-m-primary', showSettings);
      b.style.width = '100%';
      p.appendChild(b);
      p.appendChild(el('div', 'xam-m-note', '还没填 API Key / 代理令牌。推荐先部署自建代理：真 Key 放云端，手机只存令牌。点「🛡 自建代理」可一键复制部署代码。'));
      const quick = el('div', 'xam-m-row');
      quick.appendChild(mkBtn('🛡 自建代理', 'xam-m-ghost', showProxyHelp));
      quick.appendChild(mkBtn('🔍 自检 / 排错', 'xam-m-ghost', showDiag));
      p.appendChild(quick);
      // 新手机往往还没 Key，此时最需要的就是「导入配置」，不能藏起来
      const more = el('div', 'xam-m-row');
      more.appendChild(mkBtn('🧰 工具（导入配置）', 'xam-m-ghost', showTools));
      more.appendChild(mkBtn('❓ 帮助', 'xam-m-ghost', showHelp));
      p.appendChild(more);
      return;
    }
    p.appendChild(el('div', 'xam-m-sec', '回复风格'));
    const grid = el('div', 'xam-m-grid');
    styleList().forEach((st) => grid.appendChild(mkBtn(st.label, '', () => generate(st, []))));
    p.appendChild(grid);
    if (recent.length) {
      p.appendChild(el('div', 'xam-m-sec', '最近生成（点条目即复制）'));
      const list = el('div', 'xam-m-list');
      recent.slice(-3).reverse().forEach((s) => list.appendChild(mkBtn('📋 ' + shorten(s, 28), '', () => copyText(s))));
      p.appendChild(list);
      const row = el('div', 'xam-m-row');
      row.appendChild(mkBtn('🔄 换一条', 'xam-m-ghost', () => generate(lastStyle, recent.slice(-3))));
      row.appendChild(mkBtn('📋 复制上一条', 'xam-m-ghost', () => copyText(recent[recent.length - 1])));
      p.appendChild(row);
    }
    const tools = el('div', 'xam-m-row');
    tools.appendChild(mkBtn('⚙ 设置', 'xam-m-ghost', showSettings));
    tools.appendChild(mkBtn('🧰 工具', 'xam-m-ghost', showTools));
    p.appendChild(tools);
    const tools2 = el('div', 'xam-m-row');
    tools2.appendChild(mkBtn('❓ 帮助', 'xam-m-ghost', showHelp));
    tools2.appendChild(mkBtn('🔍 自检 / 排错', 'xam-m-ghost', showDiag));
    p.appendChild(tools2);
  }

  function showContextEditor() {
    const p = openPanel('手动指定推文');
    p.appendChild(el('div', 'xam-m-sub', '自动抓取抓错时用；保存后一直生效，直到点「清除」'));
    const f = el('div', 'xam-m-field');
    f.appendChild(el('label', 'xam-m-label', '推文正文'));
    const ta = el('textarea', 'xam-m-card xam-m-edit');
    ta.rows = 4;
    ta.value = (manualCtx && manualCtx.text) || '';
    ta.placeholder = '粘贴被回复那条推文的正文';
    f.appendChild(ta);
    p.appendChild(f);
    const h = field('作者（可留空）', 'text', (manualCtx && manualCtx.handle) || '', '@alice');
    p.appendChild(h.wrap);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('保存', 'xam-m-primary', () => {
      manualCtx = { text: String(ta.value || '').trim(), handle: String(h.input.value || '').trim() };
      put(CTX_KEY, manualCtx);
      toast('已保存手动推文');
      showMainPanel();
    }));
    row.appendChild(mkBtn('清除手动指定', 'xam-m-ghost', () => {
      manualCtx = null;
      put(CTX_KEY, null);
      toast('已恢复自动读取');
      showMainPanel();
    }));
    p.appendChild(row);
  }

  function showDiag() {
    const p = openPanel('🔍 自检 / 排错');
    p.appendChild(el('div', 'xam-m-sub', '版本 ' + VERSION + ' · 逐项确认扩展到底有没有跑起来'));
    const box = el('div', 'xam-m-card xam-m-diag');
    p.appendChild(box);
    const picked = pickContext();
    const d = {
      injected: true,
      href: location.href,
      hostMatch: matchHost(location.hostname, MATCH_PATTERNS),
      editor: !!findEditor(),
      editorCount: editorCandidates().length,
      bridgeOk: bridgeOk,
      bridgeText: bridgeText,
      storageOk: storageOk,
      storageText: storageText,
      pingOk: false,
      pingText: '正在检测…',
      extra: [
        ['接口模式', !isKnownHost(cfg.base), proxyModeLabel(cfg.base) + '（' + maskKey(cfg.key) + '）'],
        ['推文上下文', !!(picked.text && picked.text.indexOf('未能读取') < 0), shorten(picked.text, 40) + ' · ' + picked.source],
        ['历史 / 悬浮球', true, '历史 ' + recent.length + ' 条 · 球' + (fabMini ? '已缩小' : '正常')]
      ]
    };
    const render = () => { box.textContent = diagText(d); };
    render();
    p.appendChild(el('div', 'xam-m-sec', '候选 DOM（截图发我可精确定位）'));
    const dump = el('div', 'xam-m-card xam-m-diag');
    dump.textContent = editorDump();
    p.appendChild(dump);
    const note = el('div', 'xam-m-note');
    note.textContent = '看不到右下角 AI 球时依次检查：\n' +
      '① 本页是不是无痕标签（无痕通常默认禁用扩展）；\n' +
      '② 管理扩展 → 本扩展右侧 ⋮ → 网站访问 / 站点权限，允许 x.com 或设为「所有网站」；\n' +
      '③ 完全关掉这个标签页，重新打开 x.com（装完扩展必须刷新页面）；\n' +
      '④ 仍不行就装「注入探针」包，在任何网页顶部看到绿色横幅即代表浏览器允许注入。\n' +
      '灰色球＝当前没检测到回复框，仍可点开填 Key 和自检。球可拖动，缩小后点一下恢复。';
    p.appendChild(note);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('↻ 重新检测', 'xam-m-ghost', showDiag));
    row.appendChild(mkBtn('返回', 'xam-m-primary', showMainPanel));
    p.appendChild(row);
    send('xam_m_ping', {}, (res) => {
      d.pingOk = !!(res && res.ok);
      d.pingText = d.pingOk
        ? ('后台正常（' + ((res && res.version) || '?') + '）')
        : ('后台无响应：' + ((res && res.error) || '扩展可能被系统回收，重启浏览器'));
      if (panelEl === p) render();
    });
  }

  function showHelp() {
    const p = openPanel('使用说明');
    const n = el('div', 'xam-m-note');
    n.textContent = '1. 右下角 AI 球常驻、可拖动：蓝色＝已检测到回复框，灰色＝暂未检测到（仍可点开设置）。\n' +
      '2. 先点开推文的「回复」，并点一下「发布你的回复」让光标出现，再点球 → ⚙ 设置填 Key 或代理令牌。\n' +
      '3. 主面板顶部会显示「正在回复 @谁 · 正文前 40 字」；抓错就点「✎ 手动指定推文」自己粘正文。\n' +
      '4. 选风格生成 → 自动填入会依次尝试粘贴 / 插入文本 / 原生赋值，成功后请确认文字仍在再点发送。\n' +
      '5. 全部方式都失败时，草稿卡片可直接改字，点「复制草稿」后长按回复框粘贴；换一条若无法清空会自动复制新草稿。\n' +
      '6. 🛡 自建代理：真 Key 放云端，手机只存令牌；配置可从「🧰 工具」导出 / 导入，默认不含 Key。\n' +
      '7. 建议开「桌面站点」，DOM 更接近电脑版，自动填入成功率更高。本扩展不上传任何数据。\n' +
      '8. 球没出现 / 填不进去：点「🔍 自检」，把各项结果和「候选 DOM」一起截图发我。';
    p.appendChild(n);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('🔍 自检', 'xam-m-ghost', showDiag));
    row.appendChild(mkBtn('返回', 'xam-m-primary', showMainPanel));
    p.appendChild(row);
  }

  function showSettings() {
    const p = openPanel('AI 接口设置');
    p.appendChild(el('div', 'xam-m-sub', 'OpenAI 兼容接口 · 推荐自建代理，真 Key 不落手机'));
    const baseF = field('接口地址', 'text', cfg.base, 'https://api.deepseek.com 或自建代理地址');
    const keyF = field('API Key / 代理令牌', 'password', cfg.key, 'sk-... 或 PROXY_TOKEN');
    const modelF = field('模型名', 'text', cfg.model, 'deepseek-flash');
    const notesF = field('说话风格备注（可留空）', 'text', cfg.notes, '口语化、少用 emoji');
    [baseF, keyF, modelF, notesF].forEach((f) => p.appendChild(f.wrap));
    const mode = el('div', 'xam-m-status', '');
    p.appendChild(mode);
    const updateMode = () => { mode.textContent = '当前：' + proxyModeLabel(norm(baseF.input.value) || DEFAULT_BASE); };
    baseF.input.addEventListener('input', updateMode);
    updateMode();
    const status = el('div', 'xam-m-status', '');
    p.appendChild(status);
    const readForm = () => ({
      base: norm(baseF.input.value) || DEFAULT_BASE,
      key: String(keyF.input.value || '').trim(),
      model: String(modelF.input.value || '').trim() || DEFAULT_MODEL,
      notes: String(notesF.input.value || '').trim()
    });
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('测试连接', 'xam-m-ghost', () => {
      const f = readForm();
      status.textContent = '正在测试…';
      send('xam_m_ai_test', { base: f.base, key: f.key }, (res) => {
        status.textContent = res && res.ok
          ? ('连接正常' + (res.models && res.models.length ? '，可用模型：' + res.models.slice(0, 3).join('、') : ''))
          : ('测试失败：' + ((res && res.error) || '无响应'));
      });
    }));
    row.appendChild(mkBtn('保存', 'xam-m-primary', () => {
      const f = readForm();
      cfg = f;
      try {
        chrome.storage.local.set({ [CFG_KEY]: f }, () => {
          if (!isKnownHost(f.base)) send('xam_m_ai_host', { base: f.base }, () => {});
          status.textContent = f.key ? '已保存 ✓' : '已保存，但没有填 Key / 令牌';
          setTimeout(showMainPanel, 500);
        });
      } catch (e) { status.textContent = '保存失败：' + e.message; }
    }));
    p.appendChild(row);
    const row2 = el('div', 'xam-m-row');
    row2.appendChild(mkBtn('🛡 自建代理代码', 'xam-m-ghost', showProxyHelp));
    row2.appendChild(mkBtn('🧰 工具', 'xam-m-ghost', showTools));
    p.appendChild(row2);
    const row3 = el('div', 'xam-m-row');
    row3.appendChild(mkBtn('返回', 'xam-m-ghost', showMainPanel));
    p.appendChild(row3);
    const note = el('div', 'xam-m-note');
    note.textContent = '直连模式：真 Key 明文存在这台设备的浏览器里（chrome.storage.local），第三方闭源浏览器能同时接触你的 X 登录态和它。' +
      '推荐点「🛡 自建代理代码」部署一个 Cloudflare Worker：真 Key 放云端 Secrets，手机只存令牌。自定义域名首次使用会申请一次权限。';
    p.appendChild(note);
  }

  function showProxyHelp() {
    const p = openPanel('🛡 自建代理（推荐）');
    p.appendChild(el('div', 'xam-m-sub', '真 Key 放云端 Secrets，手机只存令牌'));
    const n = el('div', 'xam-m-note');
    n.textContent = '部署 4 步：\n' +
      '1. Cloudflare 控制台 → Workers 和 Pages → 创建 Worker，把下面代码整段粘进去并部署。\n' +
      '2. Worker「设置 → 变量和机密」加两个 Secret：UPSTREAM_KEY＝真实 DeepSeek Key；PROXY_TOKEN＝自己编的长随机令牌。\n' +
      '3. 本扩展设置里「接口地址」填 https://<你的worker>.workers.dev，「API Key / 代理令牌」只填 PROXY_TOKEN。\n' +
      '4. 点「测试连接」通过后保存。真 Key 从此不落手机。\n\n' +
      '代码做了令牌校验、路径白名单、请求体大小限制，并剥掉浏览器带来的 Cookie / Origin，避免被当成免费通用代理。';
    p.appendChild(n);
    const ta = codeBox(9, '正在读取代理代码…');
    ta.readOnly = true;
    p.appendChild(ta);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('📋 复制代理代码', 'xam-m-primary', () => {
      if (ta.value && ta.value.indexOf('正在读取') < 0) copyText(ta.value);
      else toast('代码尚未读取成功');
    }));
    row.appendChild(mkBtn('返回设置', 'xam-m-ghost', showSettings));
    p.appendChild(row);
    try {
      fetch(chrome.runtime.getURL(PROXY_FILE))
        .then((r) => r.text())
        .then((t) => { ta.value = t; })
        .catch(() => { ta.value = '读取失败：请在电脑上打开仓库 mobile-ai/proxy/worker.js 复制全文。'; });
    } catch (e) {
      ta.value = '读取失败：' + e.message + '；请在电脑上打开 mobile-ai/proxy/worker.js。';
    }
  }

  function showTools() {
    const p = openPanel('🧰 工具');
    p.appendChild(el('div', 'xam-m-sub', '配置迁移 / 风格 / 界面 / 本机数据'));
    const r1 = el('div', 'xam-m-row');
    r1.appendChild(mkBtn('🎨 风格与字数', 'xam-m-ghost', showStyleSettings));
    r1.appendChild(mkBtn('🎯 悬浮球', 'xam-m-ghost', showFabSettings));
    r1.appendChild(mkBtn('🌐 翻译', 'xam-m-ghost', showTrSettings));
    p.appendChild(r1);
    const r2 = el('div', 'xam-m-row');
    r2.appendChild(mkBtn('📤 导出配置', 'xam-m-ghost', showExport));
    r2.appendChild(mkBtn('📥 导入配置', 'xam-m-ghost', showImport));
    p.appendChild(r2);
    const r3 = el('div', 'xam-m-row');
    r3.appendChild(mkBtn('🗑 清空历史', 'xam-m-ghost', () => {
      recent = [];
      saveHistory();
      toast('已清空本机生成历史');
      showMainPanel();
    }));
    r3.appendChild(mkBtn('返回', 'xam-m-ghost', showMainPanel));
    p.appendChild(r3);
    const r4 = el('div', 'xam-m-row');
    r4.appendChild(mkBtn('⬇ 推文下载按钮：' + (dlEnabled ? '开' : '关'), 'xam-m-ghost', () => {
      dlEnabled = !dlEnabled;
      put(DL_KEY, dlEnabled);
      toast(dlEnabled ? '已开启推文下载按钮' : '已关闭推文下载按钮');
      showTools();
    }));
    r4.appendChild(mkBtn('返回', 'xam-m-ghost', showMainPanel));
    p.appendChild(r4);
    p.appendChild(el('div', 'xam-m-note', '所有数据只存在这台设备的浏览器里。导出的配置文本默认不含 Key，可安全地在设备间传递；需要连 Key 一起迁移时再勾选「包含 Key」。'));
  }

  /* v1.2.0：翻译设置。真源是 translate.js（TR_KEY），这里改完写 storage，
   * translate.js 的 onChanged 会立刻应用；本页展示值优先读它的实时设置。 */
  function showTrSettings() {
    const p = openPanel('🌐 翻译设置');
    p.appendChild(el('div', 'xam-m-sub', '推文 / bio「译」按钮 + 输入框「中译英」，三处共用同一套引擎'));
    const TR = window.XAM_M_TR;
    const st = (TR && typeof TR.trSettings === 'function' && TR.trSettings()) || trCfg ||
      { trEnabled: true, trEngine: 'auto', trTarget: 'zh-Hans', trReplyBtn: true };
    const save = (patch) => {
      trCfg = Object.assign({}, st, patch);
      put(TR_KEY, trCfg);
      setTimeout(showTrSettings, 60);   // 回读重绘，按钮文案跟最新值
    };
    const r1 = el('div', 'xam-m-row');
    r1.appendChild(mkBtn('🌐 推文/bio「译」：' + (st.trEnabled ? '开' : '关'), 'xam-m-ghost', () => save({ trEnabled: !st.trEnabled })));
    r1.appendChild(mkBtn('⇄ 输入框「中译英」：' + (st.trReplyBtn ? '开' : '关'), 'xam-m-ghost', () => save({ trReplyBtn: !st.trReplyBtn })));
    p.appendChild(r1);
    const engineName = { auto: '双通道（本地优先→AI）·推荐', builtin: '仅 Chrome 本地', ai: '仅 AI（耗 token）' };
    const engineOrder = ['auto', 'builtin', 'ai'];
    const r2 = el('div', 'xam-m-row');
    r2.appendChild(mkBtn('引擎：' + (engineName[st.trEngine] || engineName.auto), 'xam-m-ghost', () => {
      save({ trEngine: engineOrder[(engineOrder.indexOf(st.trEngine) + 1) % engineOrder.length] });
    }));
    p.appendChild(r2);
    const langOrder = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'ko'];
    const r3 = el('div', 'xam-m-row');
    r3.appendChild(mkBtn('译文目标语言：' + (TR_LANG_NAME[st.trTarget] || TR_LANG_NAME['zh-Hans']), 'xam-m-ghost', () => {
      save({ trTarget: langOrder[(langOrder.indexOf(st.trTarget) + 1) % langOrder.length] });
    }));
    p.appendChild(r3);
    p.appendChild(el('div', 'xam-m-note',
      '「中译英」在回复框和发帖框都显示：点一下把框里的中文整段换成英文再发布，原文会先复制到剪贴板。' +
      '多数安卓浏览器没有 Chrome 内置翻译，「双通道」探测不到会立刻改用上面的 AI；两者都不可用会明确提示。' +
      '目标语言只影响推文 / bio 的「译」按钮；「中译英」固定译成英文。'));
    const r4 = el('div', 'xam-m-row');
    r4.appendChild(mkBtn('返回', 'xam-m-ghost', showTools));
    p.appendChild(r4);
  }

  function showStyleSettings() {
    const p = openPanel('🎨 风格与字数');
    p.appendChild(el('div', 'xam-m-sub', '改提示词与字数上限；0 或留空＝不限制'));
    const items = [];
    styleList().forEach((st) => {
      const f = el('div', 'xam-m-field');
      f.appendChild(el('label', 'xam-m-label', st.label));
      const pr = el('textarea', 'xam-m-card xam-m-edit');
      pr.rows = 2;
      pr.value = st.prompt;
      f.appendChild(pr);
      const lim = field('字数上限（0＝不限）', 'number', st.maxChars || 0, '0');
      lim.input.min = '0';
      lim.input.max = '200';
      f.appendChild(lim.wrap);
      p.appendChild(f);
      items.push({ label: st.label, pr: pr, lim: lim.input });
    });
    const status = el('div', 'xam-m-status', '');
    p.appendChild(status);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('保存', 'xam-m-primary', () => {
      const custom = {};
      items.forEach((it) => {
        custom[it.label] = {
          prompt: String(it.pr.value || '').trim(),
          maxChars: normalizeLimit(it.lim.value)
        };
      });
      stylesCustom = custom;
      put(STYLES_KEY, custom);
      status.textContent = '已保存 ✓';
      setTimeout(showMainPanel, 400);
    }));
    row.appendChild(mkBtn('恢复默认', 'xam-m-ghost', () => {
      stylesCustom = {};
      put(STYLES_KEY, {});
      toast('已恢复默认风格');
      showStyleSettings();
    }));
    p.appendChild(row);
    const row2 = el('div', 'xam-m-row');
    row2.appendChild(mkBtn('返回', 'xam-m-ghost', showTools));
    p.appendChild(row2);
  }

  function showFabSettings() {
    const p = openPanel('🎯 悬浮球');
    p.appendChild(el('div', 'xam-m-sub', '拖动定位 · 缩小避让 · 位置自动记住'));
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn(fabMini ? '恢复完整悬浮球' : '缩成小圆点', 'xam-m-primary', () => {
      setMini(!fabMini);
      showFabSettings();
    }));
    row.appendChild(mkBtn('↺ 复位位置', 'xam-m-ghost', () => {
      fabPos = null;
      savePos();
      updateFabPos();
      toast('已复位到右下角');
      showFabSettings();
    }));
    p.appendChild(row);
    const st = el('div', 'xam-m-status', fabPos && isFinite(fabPos.top)
      ? ('当前自定义位置：left ' + Math.round(fabPos.left) + ' / top ' + Math.round(fabPos.top))
      : '当前：跟随右下角，软键盘弹出时自动抬高');
    p.appendChild(st);
    p.appendChild(el('div', 'xam-m-note', '按住球拖动即可换位置；缩小后只剩一个半透明小点，点一下恢复完整大小，不会把入口弄丢。'));
    const row2 = el('div', 'xam-m-row');
    row2.appendChild(mkBtn('返回', 'xam-m-ghost', showTools));
    p.appendChild(row2);
  }

  function showExport() {
    const p = openPanel('📤 导出配置');
    p.appendChild(el('div', 'xam-m-sub', '默认不含 Key，可安全复制给另一台设备'));
    const wrap = el('label', 'xam-m-toggle');
    const chk = el('input');
    chk.type = 'checkbox';
    wrap.appendChild(chk);
    wrap.appendChild(el('span', '', '包含 API Key / 代理令牌（明文，谨慎）'));
    p.appendChild(wrap);
    const ta = codeBox(8, '');
    p.appendChild(ta);
    const desk = codeBox(4, '');
    p.appendChild(desk);
    const draw = () => {
      const inc = !!chk.checked;
      ta.value = exportConfig(cfg, stylesCustom, inc);
      desk.value = desktopFields(cfg, inc);
    };
    chk.addEventListener('change', draw);
    draw();
    p.appendChild(el('div', 'xam-m-note', '当前 Key：' + maskKey(cfg.key) + '。桌面版 AI 配置字段名与手机端一致：可复制第二框逐项粘贴；也可复制「桌面端一键脚本」，在电脑端扩展设置页按 F12 打开控制台粘贴回车后刷新（可选，不想开控制台就用字段文本）。不含 Key 时桌面端原有 Key 不会被清空。'));
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('📋 复制配置文本', 'xam-m-primary', () => copyText(ta.value)));
    row.appendChild(mkBtn('📋 复制桌面版字段', 'xam-m-ghost', () => copyText(desk.value)));
    p.appendChild(row);
    const row2 = el('div', 'xam-m-row');
    row2.appendChild(mkBtn('📋 桌面端一键脚本', 'xam-m-ghost', () => copyText(desktopSnippet(cfg, !!chk.checked))));
    row2.appendChild(mkBtn('返回', 'xam-m-ghost', showTools));
    p.appendChild(row2);
  }

  function showImport() {
    const p = openPanel('📥 导入配置');
    p.appendChild(el('div', 'xam-m-sub', '粘贴「📤 导出配置」生成的文本'));
    const ta = codeBox(8, '');
    ta.readOnly = false;
    ta.placeholder = '{ "_xam": 1, ... }';
    p.appendChild(ta);
    const status = el('div', 'xam-m-status', '');
    p.appendChild(status);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('导入并保存', 'xam-m-primary', () => {
      let out;
      try { out = parseConfig(ta.value); }
      catch (e) { status.textContent = '导入失败：' + e.message; return; }
      const next = {
        base: out.base,
        key: out.hasKey ? out.key : cfg.key,
        model: out.model,
        notes: out.notes
      };
      cfg = next;
      stylesCustom = out.styles || {};
      try {
        chrome.storage.local.set({ [CFG_KEY]: next, [STYLES_KEY]: stylesCustom }, () => {
          if (!isKnownHost(next.base)) send('xam_m_ai_host', { base: next.base }, () => {});
          status.textContent = out.hasKey ? '已导入 ✓（含 Key / 令牌）' : '已导入 ✓（保留本机原有 Key）';
          setTimeout(showMainPanel, 500);
        });
      } catch (e) { status.textContent = '保存失败：' + e.message; }
    }));
    row.appendChild(mkBtn('返回', 'xam-m-ghost', showTools));
    p.appendChild(row);
    p.appendChild(el('div', 'xam-m-note', '导入会覆盖接口地址、模型、风格备注与自定义风格。配置文本里没有 Key 时，本机现有 Key 会保留不变。'));
  }

  function showGenerating(label, ctx) {
    const p = openPanel('正在生成');
    p.appendChild(el('div', 'xam-m-sub', '风格：' + label));
    p.appendChild(el('div', 'xam-m-card xam-m-ctx', contextSummary(ctx)));
    p.appendChild(el('div', 'xam-m-status', '请求 AI 中…（网络慢时最多约 30 秒）'));
  }

  function showError(res) {
    const p = openPanel('生成失败');
    p.appendChild(el('div', 'xam-m-card xam-m-err',
      String((res && res.error) || '未知错误') + '\n\n' + aiErrorHint(res)));
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('⚙ 检查设置', 'xam-m-primary', showSettings));
    row.appendChild(mkBtn('返回', 'xam-m-ghost', showMainPanel));
    p.appendChild(row);
  }

  function showDraft(text, hint, filled) {
    const p = openPanel(filled ? '草稿已填入' : '草稿（可编辑 / 可复制）');
    p.appendChild(el('div', 'xam-m-sub', hint));
    const ta = el('textarea', 'xam-m-card xam-m-edit');
    ta.rows = 3;
    ta.value = text;
    ta.setAttribute('aria-label', '草稿内容，可直接修改');
    p.appendChild(ta);
    ta.addEventListener('change', () => {
      const v = norm(ta.value);
      if (v && recent.length) { recent[recent.length - 1] = v; saveHistory(); }
    });
    const cur = () => String(ta.value || '').trim() || text;
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('📋 复制草稿', 'xam-m-primary', () => copyText(cur())));
    row.appendChild(mkBtn('🔄 换一条', 'xam-m-ghost', () => generate(lastStyle, recent.slice(-3))));
    p.appendChild(row);
    const row2 = el('div', 'xam-m-row');
    row2.appendChild(mkBtn('↻ 重试填入', 'xam-m-ghost', () => insertDraft(cur(), (ok, why) => {
      toast(ok ? '已填入回复框' : ('仍无法自动填入：' + (why || '') + '，请复制粘贴'));
    })));
    row2.appendChild(mkBtn('关闭', 'xam-m-ghost', closePanel));
    p.appendChild(row2);
  }

  function copyText(text, silent) {
    const done = () => { if (!silent) toast('已复制，长按回复框粘贴'); };
    const fallback = () => {
      try {
        const ta = el('textarea', 'xam-m-input');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.documentElement.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (ok) done(); else toast('复制失败，请长按草稿手动复制');
      } catch (e) { toast('复制失败，请长按草稿手动复制'); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else {
      fallback();
    }
  }

  // v1.0.2 写入通道：合成 paste 仍是首选且只派发一次（交给 X 的受控编辑器自己接管）。
  // 只有明确校验没写进去时，才依次降级 insertText / 原生 value 赋值；
  // 每一步都校验 DOM，成功后延迟复检，发现只写进一半就停手，绝不在旧内容上叠加。
  function pasteOnce(ed, text, cb) {
    const expected = norm(text);
    const head = expected.slice(0, 12);
    const strategies = [
      function pasteStrategy(live) {
        live.focus();
        const dt = new DataTransfer();
        dt.setData('text/plain', text);
        live.dispatchEvent(new ClipboardEvent('paste', {
          clipboardData: dt, bubbles: true, cancelable: true
        }));
      },
      function insertTextStrategy(live) {
        live.focus();
        if (!document.execCommand('insertText', false, text)) throw new Error('insertText 未生效');
      },
      function valueStrategy(live) {
        const tag = (live.tagName || '').toUpperCase();
        if (tag !== 'TEXTAREA' && tag !== 'INPUT') throw new Error('非原生输入框');
        const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(live), 'value');
        if (desc && desc.set) desc.set.call(live, text); else live.value = text;
        live.dispatchEvent(new Event('input', { bubbles: true }));
      }
    ];
    let idx = 0;
    const liveOf = () => (document.contains(ed) ? ed : findEditor());
    const matched = (n) => {
      const cur = norm(editorText(n));
      return cur === expected ||
        (head.length >= 6 && cur.indexOf(head) === 0 && cur.length <= expected.length + 8);
    };
    const tryNext = () => {
      const live = liveOf();
      if (!live) { cb(false, '回复框已关闭'); return; }
      if (idx >= strategies.length) { cb(false, '编辑器未接受自动填入'); return; }
      const fn = strategies[idx++];
      try { fn(live); } catch (e) { tryNext(); return; }
      const t0 = Date.now();
      const poll = () => {
        const now = liveOf();
        if (!now) { cb(false, '回复框已关闭'); return; }
        if (matched(now)) {
          // Lexical 受控编辑器可能在下一次 reconcile 把 DOM 改回去，延迟再确认一次
          setTimeout(() => {
            const n2 = liveOf();
            if (n2 && matched(n2)) cb(true); else tryNext();
          }, 350);
          return;
        }
        if (Date.now() - t0 >= 420) {
          const cur = norm(editorText(now));
          if (cur && cur !== expected) { cb(false, '编辑器只接受了一部分，已停手避免叠加'); return; }
          tryNext();
          return;
        }
        setTimeout(poll, 100);
      };
      setTimeout(poll, 80);
    };
    tryNext();
  }

  // 换一条：先由 MAIN world 调 Lexical 自己的 API 清空，只有 DOM 真的空了才允许粘贴
  function clearViaPage(ed, cb) {
    let settled = false;
    let timer = null;
    const reqId = 'c' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const liveEd = () => (document.contains(ed) ? ed : findEditor());
    const emptyNow = () => { const n = liveEd(); return !!n && !norm(editorText(n)); };
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMsg);
      if (timer) clearTimeout(timer);
      try { ed.removeAttribute('data-xam-m-clear'); } catch (e) { /* ignore */ }
      cb(!!ok && emptyNow());
    };
    const onMsg = (ev) => {
      if (ev.source !== window || settled) return;
      const d = ev.data;
      if (!d || d.source !== ED_RES || d.reqId !== reqId) return;
      if (d.ok !== true) { finish(false); return; }
      const t0 = Date.now();
      const poll = () => {
        if (settled) return;
        if (emptyNow()) { finish(true); return; }
        if (Date.now() - t0 >= 600) { finish(false); return; }
        setTimeout(poll, 80);
      };
      poll();
    };
    window.addEventListener('message', onMsg);
    try { ed.setAttribute('data-xam-m-clear', '1'); } catch (e) { finish(false); return; }
    try { window.postMessage({ source: ED_REQ, type: 'clear', reqId: reqId }, '*'); } catch (e) { finish(false); return; }
    timer = setTimeout(() => finish(emptyNow()), 800);
  }

  function doInsert(ed, text, cb) {
    if (!norm(editorText(ed))) { pasteOnce(ed, text, cb); return; }
    clearViaPage(ed, (ok) => {
      if (!ok) { cb(false, '回复框已有内容，未覆盖（可先手动清空再重试）'); return; }
      const live = document.contains(ed) ? ed : findEditor();
      if (!live) { cb(false, '回复框已关闭'); return; }
      pasteOnce(live, text, cb);
    });
  }

  function insertDraft(text, cb) {
    let ed = findEditor();
    if (!ed) {
      // 点一下「发布你的回复」占位，等 X 把编辑器创建出来再试
      if (activateComposer()) ed = findEditor();
      if (!ed) {
        setTimeout(() => {
          const late = findEditor();
          if (!late) {
            cb(false, '找不到回复框：请先点一下「发布你的回复」让光标出现，再点「重试填入」');
            return;
          }
          doInsert(late, text, cb);
        }, 420);
        return;
      }
    }
    doInsert(ed, text, cb);
  }

  function generate(st, avoid) {
    if (busy) return;
    if (!cfg.key) { showSettings(); toast('请先填 API Key / 代理令牌'); return; }
    busy = true;
    lastStyle = st;
    syncFab();
    const ctx = pickContext();
    showGenerating(st.label, ctx);
    send('xam_m_ai', {
      payload: {
        system: systemPrompt(st, cfg.notes),
        user: userMessage(ctx, avoid),
        useStyle: true,
        disableThinking: /deepseek/i.test(String(cfg.model || ''))
      }
    }, (res) => {
      busy = false;
      syncFab();
      if (!res || !res.ok) { showError(res || { error: '后台无响应' }); return; }
      let text = norm(res.text);
      if (st.maxChars) text = fitMaxChars(text, st.maxChars);
      if (!text) { showError({ error: 'AI 返回了空内容' }); return; }
      recent.push(text);
      if (recent.length > 20) recent.shift();
      saveHistory();
      insertDraft(text, (ok, why) => {
        if (ok) {
          showDraft(text, '已填入回复框，请确认文字仍在（受控编辑器偶尔会回滚）后自己点发送', true);
          toast('草稿已填入回复框');
        } else {
          const blocked = /已有内容|未覆盖/.test(String(why || ''));
          // 换一条时清空桥被拦 → 新草稿直接进剪贴板，用户长按粘贴即可替换
          if (blocked) copyText(text, true);
          showDraft(text, '自动填入未完成：' + (why || '浏览器未接受') + '。' +
            (blocked ? '新草稿已自动复制，长按回复框粘贴替换。' : '可直接改字后点「复制草稿」。'), false);
          toast(blocked ? '新草稿已复制，请粘贴替换' : '已生成草稿，请复制粘贴');
        }
      });
    });
  }

  /* ============ 推文下载按钮（v1.1.1） ============
   * 在每条带媒体的推文右下角动作栏追加 ⬇，点一下把该推文的图片（原图）/ 视频存到本机。
   * 媒体检测纯 DOM，不依赖 GraphQL 截获（移动版不做接口截获，见 inject.js 只做清空桥）。
   * 下载走「内容脚本 fetch 原图 → Blob → 临时 <a download> 触发」，对安卓 WebView 系浏览器最稳，
   * 不依赖 chrome.downloads（部分安卓 Chromium 不一定暴露该 API）；twimg 已加入 host_permissions。 */

  function dlSanitize(s) {
    return String(s || '').replace(/[<>:"\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 100);
  }

  function dlExtOf(u) {
    const fm = /[?&]format=([a-z0-9]+)/i.exec(u);
    if (fm) return fm[1].toLowerCase();
    const pe = /\.([a-z0-9]{3,4})(?:[?#]|$)/i.exec(String(u || '').split('?')[0]);
    if (pe) return pe[1].toLowerCase();
    return 'jpg';
  }

  // 拒掉 HLS 切片长相的地址：X 新版 HLS 的 fMP4 切片就是 1.mp4 / init.mp4 这种，
  // 不筛会把几百字节的切片当视频存下来（真机踩过：903B 的「视频」）
  function dlLooksLikeFileUrl(u) {
    if (!u) return false;
    const path = String(u).split('?')[0].split('#')[0];
    if (/\.(ts|m4s|aac)$/i.test(path)) return false;
    const base = path.split('/').pop() || '';
    if (/^init\.mp4$/i.test(base)) return false;
    if (/^\d+\.mp4$/i.test(base)) return false;   // fMP4 切片：1.mp4 / 2.mp4
    if (/seg/i.test(base)) return false;          // _seg-1.ts / seg_0 等
    return true;
  }

  function dlTweetId(art) {
    const links = art.querySelectorAll('a[href*="/status/"]');
    for (let i = 0; i < links.length; i++) {
      const m = /\/status\/(\d+)/.exec(links[i].getAttribute('href') || '');
      if (m) return m[1];
    }
    return null;
  }

  function dlHandle(art) {
    const a = art.querySelector('[data-testid="User-Name"] a[href^="/"]');
    const h = a ? String(a.getAttribute('href') || '').replace(/^\//, '').split('/')[0] : '';
    return h || 'unknown';
  }

  // DOM 媒体：图片转原图（name=orig）；视频尽量从 DOM 取出直链，找不到直链的流媒体（m3u8）标记 isStream
  function dlCollect(art) {
    const images = [];
    art.querySelectorAll('img[src*="pbs.twimg.com/media"]').forEach((img) => {
      const raw = img.getAttribute('src') || '';
      const u = /[?&]name=/.test(raw)
        ? raw.replace(/name=\w+/, 'name=orig')
        : raw + (raw.indexOf('?') >= 0 ? '&' : '?') + 'name=orig';
      images.push(u);
    });
    let videoUrl = null, isStream = false, hasVideo = false, streamUrl = null;
    const v = art.querySelector('video');
    if (v) {
      hasVideo = true;
      const cands = [];
      if (v.currentSrc) cands.push(v.currentSrc);
      if (v.getAttribute('src')) cands.push(v.getAttribute('src'));
      v.querySelectorAll('source').forEach((s) => { const s2 = s.getAttribute('src'); if (s2) cands.push(s2); });
      // 兜底：扫描整段 article 的属性 / 内联 JSON，找 video.twimg.com 的直链（X 时间线视频多为 MSE/blob，直链常在内联数据里）
      const html = art.innerHTML || '';
      const re = /https:\/\/[^\s"'`<>()]*video\.twimg\.com[^\s"'`<>()]*/g;
      let mm;
      while ((mm = re.exec(html))) cands.push(mm[0]);
      for (let i = 0; i < cands.length; i++) {
        const c = cands[i];
        if (!c || /blob:/i.test(c)) continue;
        if (/\.m3u8($|\?|#)/i.test(c)) { isStream = true; if (!streamUrl) streamUrl = c; continue; }
        if (/\.mp4($|\?)/i.test(c) && dlLooksLikeFileUrl(c)) { videoUrl = c; break; }
      }
    }
    return { images: images, videoUrl: videoUrl, isStream: isStream, hasVideo: hasVideo, streamUrl: streamUrl };
  }

  function dlHasMedia(art) {
    return !!art.querySelector('img[src*="pbs.twimg.com/media"]') ||
      !!art.querySelector('video, [data-testid="videoPlayer"]');
  }

  function dlFetchBlob(url) {
    return fetch(url).then((r) => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.blob();
    });
  }

  function dlSave(url, filename, minSize) {
    return dlFetchBlob(url).then((blob) => {
      // 体积校验：fMP4 切片 / m3u8 播放列表 / CDN 错误页都只有几百字节，不能当媒体落盘
      if (minSize && blob.size < minSize) throw new Error('内容过小（' + blob.size + ' 字节），疑似切片或播放列表');
      const u = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = u;
      a.download = filename;
      a.style.display = 'none';
      document.documentElement.appendChild(a);
      a.click();
      setTimeout(() => { try { URL.revokeObjectURL(u); a.remove(); } catch (e) {} }, 5000);
    });
  }

  // 向后台要被动抓到的 video.twimg.com 地址（X 视频是 HLS，真实地址只在网络请求里）
  function askVideoUrls() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'xam_m_video_list' }, (r) => {
          void chrome.runtime.lastError;
          resolve((r && Array.isArray(r.urls)) ? r.urls : []);
        });
      } catch (e) { resolve([]); }
    });
  }

  async function dlDownload(art, id) {
    const h = dlHandle(art);
    const m = dlCollect(art);
    const items = [];
    m.images.forEach((u, i) => items.push({ u: u, name: dlSanitize(h + '_' + id + '_' + (i + 1) + '.' + dlExtOf(u)) }));
    let videoUrl = m.videoUrl, streamUrl = m.streamUrl || null;
    if (m.hasVideo && !videoUrl) {
      // DOM 没直链 → 问后台被动抓包（GIF 是直链 mp4 可直下；普通视频多为 m3u8 流 + fMP4 切片）
      const captured = await askVideoUrls();
      for (let i = 0; i < captured.length; i++) {
        const u = captured[i];
        if (/\.mp4($|\?)/i.test(u) && dlLooksLikeFileUrl(u)) { videoUrl = u; break; }
        if (/\.m3u8($|\?|#)/i.test(u)) { if (!streamUrl) streamUrl = u; }
      }
    }
    if (!items.length && !videoUrl) {
      if (m.hasVideo && streamUrl) {
        try {
          await navigator.clipboard.writeText(streamUrl);
          toast('已复制视频流地址（m3u8）到剪贴板，可粘到下载工具合并');
        } catch (e) {
          toast('已找到视频流（m3u8），但当前版本无法合并为单文件');
        }
      } else if (m.hasVideo) {
        toast('该推文含视频，但当前没能取到可下载地址（可重载页面后让视频播放一次再试）');
      } else {
        toast('这条推文没有可下载的图片或视频');
      }
      return;
    }
    toast('开始下载 ' + (items.length + (videoUrl ? 1 : 0)) + ' 个文件…');
    let okN = 0, failN = 0, videoOk = false;
    for (let i = 0; i < items.length; i++) {
      try { await dlSave(items[i].u, items[i].name); okN++; }
      catch (e) { failN++; }
    }
    if (videoUrl) {
      // 视频单独下并验体积（≥50KB）：取到切片/失效地址时不落盘，退回复制 m3u8
      try {
        await dlSave(videoUrl, dlSanitize(h + '_' + id + '_video.mp4'), 50 * 1024);
        videoOk = true;
      } catch (e) {
        failN++;
        if (!streamUrl) {
          const c2 = await askVideoUrls();
          for (let i = 0; i < c2.length; i++) { if (/\.m3u8($|\?|#)/i.test(c2[i])) { streamUrl = c2[i]; break; } }
        }
      }
    }
    if (videoOk) okN++;
    let msg = '下载完成：成功 ' + okN;
    if (failN) msg += ' · 失败 ' + failN;
    if (videoUrl && !videoOk) {
      if (streamUrl) {
        try {
          await navigator.clipboard.writeText(streamUrl);
          msg += '（视频是流媒体，已复制 m3u8 地址到剪贴板）';
        } catch (e) { msg += '（视频为流媒体暂不支持）'; }
      } else {
        msg += '（视频为流媒体暂不支持）';
      }
    }
    toast(msg);
  }

  function dlDecorate(art) {
    const stale = art.querySelector('.xam-m-dl');
    if (!dlEnabled) { if (stale) stale.remove(); return; }
    const id = dlTweetId(art);
    if (!id) { if (stale) stale.remove(); return; }
    // 虚拟列表复用节点：无媒体的推文要清掉残留按钮
    if (!dlHasMedia(art)) { if (stale) stale.remove(); return; }
    const reply = art.querySelector('[data-testid="reply"]');
    const group = (reply && reply.closest('div[role="group"]')) || art.querySelector('div[role="group"]');
    if (!group) return;
    if (group.querySelector('.xam-m-dl')) return;   // 已存在（节点复用），点按时会重新读取当前 id
    const btn = el('button', 'xam-m-dl', '⬇');
    btn.type = 'button';
    btn.title = '下载这条推文的图片 / 视频';
    btn.setAttribute('aria-label', '下载这条推文的媒体');
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = dlTweetId(art);
      if (cur) dlDownload(art, cur);
    });
    group.appendChild(btn);
  }

  let dlScanScheduled = false;
  function scheduleTweetScan() {
    if (dlScanScheduled) return;
    dlScanScheduled = true;
    setTimeout(() => {
      dlScanScheduled = false;
      try {
        const arts = document.querySelectorAll('article[data-testid="tweet"], article[role="article"]');
        for (let i = 0; i < arts.length; i++) dlDecorate(arts[i]);
      } catch (e) { /* ignore */ }
      try { decorateComposers(); } catch (e) { /* ignore */ }
    }, 350);
  }

  /* ============ 输入框「中译英」（v1.2.0，与桌面版 v1.9.59~.61 一致） ============
   * 回复框 / 发帖框的工具栏里、「发送」按钮左侧挂一枚实心胶囊「中译英」，
   * 点一下把框里的中文整段译成英文并原地替换（用户同时运营中文/英文两个账号）。
   * 引擎复用 translate.js 的 window.XAM_M_TR.translateText（双通道），不另建一套；
   * 写回复用 doInsert 的「清空 → 单通道 paste」，清空失败绝不叠加旧内容；
   * 替换前原文先复制到剪贴板，想反悔粘回来即可。
   */
  const TR_LANG_NAME = { 'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', en: 'English', ja: '日本語', ko: '한국어' };
  const A2E_BTN_CSS = 'display:inline-flex;align-items:center;justify-content:center;' +
    'margin-left:8px;padding:0 14px;height:32px;border-radius:9999px;border:0;' +
    'font-size:13px;font-weight:700;letter-spacing:.2px;cursor:pointer;line-height:1;' +
    'user-select:none;flex:0 0 auto;font-family:inherit;' +
    'transition:background .15s ease,opacity .15s ease;';

  function a2eBtnColors() {
    let dark = false;
    try { dark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); } catch (e) {}
    return dark
      ? 'background:rgba(255,255,255,.14)!important;color:#e7e9ea!important;'
      : 'background:#eff3f4!important;color:#0f1419!important;';
  }

  function a2ePaint(btn, busy) {
    if (!btn) return;
    btn.disabled = !!busy;
    btn.style.opacity = busy ? '0.6' : '1';
    btn.textContent = busy ? '译中…' : '中译英';
  }

  // 开关真源在 translate.js（它负责把设置应用到自身），这里只读
  function trReplyWanted() {
    const TR = window.XAM_M_TR;
    const st = TR && typeof TR.trSettings === 'function' ? TR.trSettings() : null;
    const cfg = st || trCfg || {};
    return cfg.trReplyBtn !== false;
  }

  function decorateA2eBar(bar) {
    const has = bar.querySelector('.xam-m-a2e-btn');
    if (!trReplyWanted()) { if (has) has.remove(); return; }
    if (has) return;
    const send = bar.querySelector('[data-testid="tweetButton"], [data-testid="tweetButtonInline"]');
    if (!send) return;   // 发送按钮没渲染好，等下次扫描再挂
    const btn = el('button', 'xam-m-a2e-btn', '中译英');
    btn.type = 'button';
    btn.setAttribute('style', A2E_BTN_CSS + a2eBtnColors());
    btn.title = '把输入框里的中文一键译成英文（原文会复制到剪贴板）';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      a2eRun(bar, btn);
    });
    const h = Math.round(send.getBoundingClientRect().height) || 36;
    btn.style.height = h + 'px';
    bar.insertBefore(btn, send);
  }

  function decorateComposers() {
    let bars;
    try { bars = document.querySelectorAll('div[data-testid="toolBar"]'); } catch (e) { return; }
    for (let i = 0; i < bars.length; i++) {
      try { decorateA2eBar(bars[i]); } catch (e) { /* ignore */ }
    }
  }

  async function a2eRun(bar, btn) {
    if (a2eRunning) return;
    const api = window.XAM_M_TR && window.XAM_M_TR.translateText;
    if (typeof api !== 'function') { toast('翻译模块未就绪（translate.js 未加载），刷新页面后再试'); return; }
    let ed = findEditor();
    if (!ed) { if (activateComposer()) ed = findEditor(); }
    if (!ed) { toast('找不到输入框：先点一下输入框让光标出现再试'); return; }
    const src = norm(editorText(ed));
    if (!src) { toast('输入框还是空的，先写点中文'); return; }
    if (!/[\u3400-\u9fff]/.test(src)) { toast('内容里没有中文，无需中译英'); return; }
    a2eRunning = true;
    a2ePaint(btn, true);
    try {
      const r = await api(src, 'en');
      const out = String((r && r.text) || '').trim();
      if (!out) throw new Error('译文为空');
      // 翻译要 1~3 秒，用户可能继续写：内容变了就不覆盖，只把译文交到剪贴板
      const ed2 = findEditor();
      const nowSrc = norm(editorText(ed2 || ed));
      if (nowSrc && nowSrc !== src) {
        copyText(out, true);
        toast('输入框内容在翻译期间有改动，未自动替换；英文译文已复制到剪贴板');
        return;
      }
      try { navigator.clipboard.writeText(src); } catch (e) {}
      const live = document.contains(ed) ? ed : findEditor();
      if (!live) { copyText(out, true); toast('输入框已关闭，英文译文已复制到剪贴板'); return; }
      doInsert(live, out, (ok, why) => {
        if (ok) {
          toast('已替换为英文（' + ((r && r.by) || '翻译') + '）· 原文已复制到剪贴板');
        } else {
          copyText(out, true);
          toast('自动替换未完成：' + (why || '浏览器未接受') + '。英文译文已复制，长按输入框粘贴');
        }
      });
    } catch (e) {
      toast('中译英失败：' + ((e && e.message) || e));
    } finally {
      a2eRunning = false;
      a2ePaint(btn, false);
    }
  }

  let booted = false;
  function init() {
    if (booted) return;
    booted = true;
    loadState();
    syncFab();
    bootBridge();
    updateFabPos();
    try {
      const mo = new MutationObserver(() => { scheduleSync(); scheduleTweetScan(); });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
    window.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', () => { scheduleSync(); updateFabPos(); });
    try {
      if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', updateFabPos);
        window.visualViewport.addEventListener('scroll', updateFabPos);
      }
    } catch (e) { /* ignore */ }
    // X 是 SPA，整棵 DOM 可能被换掉；定时把球找回来，状态色也跟得上
    scheduleTweetScan();
    setInterval(() => { syncFab(); scheduleTweetScan(); }, 2000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
    setTimeout(init, 800);
  } else init();
  setTimeout(init, 2500);
})();
