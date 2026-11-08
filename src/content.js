'use strict';
/* X助手 · 手机 AI 评论 —— 内容脚本（隔离世界）
 * 设计原则：
 *  1. 不依赖 X 的工具栏 DOM，只在检测到可见的 contenteditable 时显示右下角悬浮球，
 *     这样桌面版、移动版、强制桌面站点三种布局都能用；
 *  2. 生成后只派发一次 paste 交给 X 的受控编辑器自己接管，绝不直接改 DOM；
 *  3. 自动填入失败一律降级为「草稿卡片 + 一键复制」，绝不在旧内容上叠加；
 *  4. 配置完全页面内完成，不依赖 options_page / 扩展弹窗（手机浏览器常无入口）。
 */
(function () {
  const CFG_KEY = 'xam_mobile_ai_cfg_v1';
  const VERSION = '1.0.2';
  const BRIDGE_FILE = 'src/inject.js';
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
    return rows.map((r) => (r[1] ? '✅ ' : '⚠️ ') + r[0] + '：' + r[2]).join('\n');
  }
  /* PURE-END */

  let cfg = { base: DEFAULT_BASE, model: DEFAULT_MODEL, key: '', notes: '' };
  let lastStyle = STYLES[0];
  let recent = [];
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

  function send(type, data, cb) {
    const msg = Object.assign({ type: type }, data || {});
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        const err = chrome.runtime.lastError;
        cb && cb(err ? { ok: false, error: err.message } : (res || { ok: false, error: '后台无响应' }));
      });
    } catch (e) {
      cb && cb({ ok: false, error: e.message });
    }
  }

  function loadCfg() {
    try {
      chrome.storage.local.get([CFG_KEY], (res) => {
        const err = chrome.runtime && chrome.runtime.lastError;
        if (err) { storageOk = false; storageText = '读取失败：' + err.message; return; }
        storageOk = true;
        storageText = '读写正常';
        const d = res && res[CFG_KEY];
        if (d && typeof d === 'object') cfg = Object.assign({}, cfg, d);
      });
      chrome.storage.onChanged.addListener((ch, area) => {
        if (area === 'local' && ch[CFG_KEY]) cfg = Object.assign({}, cfg, ch[CFG_KEY].newValue || {});
      });
    } catch (e) { storageOk = false; storageText = '不支持：' + e.message; }
  }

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
    try { list = Array.prototype.slice.call(document.querySelectorAll(EDITOR_SEL)); } catch (e) { /* ignore */ }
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

  function tweetContext() {
    const sels = ['#layers [data-testid="tweetText"]', 'article [data-testid="tweetText"]', '[data-testid="tweetText"]'];
    let node = null;
    let text = '';
    for (let i = 0; i < sels.length && !text; i++) {
      const list = document.querySelectorAll(sels[i]);
      for (let j = 0; j < list.length; j++) {
        const t = norm(list[j].innerText || list[j].textContent);
        if (t && visible(list[j])) { node = list[j]; text = t; break; }
      }
    }
    let handle = '';
    if (node) {
      const art = node.closest('article') || node.closest('[data-testid="tweet"]');
      const a = art && art.querySelector('[data-testid="User-Name"] a[href^="/"]');
      if (a) handle = '@' + String(a.getAttribute('href') || '').replace(/^\//, '').split('/')[0];
    }
    return { text: text || '（未能读取到推文正文）', handle: handle };
  }

  function ensureFab() {
    const old = document.getElementById('xam-m-fab');
    if (old) return old;
    const b = el('button', 'xam-m-fab', 'AI');
    b.id = 'xam-m-fab';
    b.type = 'button';
    b.title = 'AI 评论（点开可选风格 / 自检）';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (busy) { toast('正在生成，请稍候'); return; }
      if (panelEl) { closePanel(); return; }
      showMainPanel();
    });
    (document.body || document.documentElement).appendChild(b);
    return b;
  }

  function updateFabPos() {
    const fab = document.getElementById('xam-m-fab');
    if (!fab) return;
    try {
      const vv = window.visualViewport;
      fab.style.bottom = fabBottom(window.innerHeight, vv && vv.height, vv && vv.offsetTop) + 'px';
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

  function showMainPanel() {
    const p = openPanel('AI 评论草稿');
    p.appendChild(el('div', 'xam-m-sub', '选风格生成草稿 · 自动填入回复框 · 失败自动给可复制卡片'));
    if (!cfg.key) {
      const b = mkBtn('⚙ 先设置 AI 接口', 'xam-m-primary', showSettings);
      b.style.width = '100%';
      p.appendChild(b);
      p.appendChild(el('div', 'xam-m-note', '还没填 API Key。点上面按钮填接口地址 / Key / 模型；Key 只存在这台设备的浏览器里，不上传。'));
      const drow = el('div', 'xam-m-row');
      drow.appendChild(mkBtn('🔍 自检 / 排错', 'xam-m-ghost', showDiag));
      drow.appendChild(mkBtn('❓ 帮助', 'xam-m-ghost', showHelp));
      p.appendChild(drow);
      return;
    }
    p.appendChild(el('div', 'xam-m-sec', '回复风格'));
    const grid = el('div', 'xam-m-grid');
    STYLES.forEach((st) => grid.appendChild(mkBtn(st.label, '', () => generate(st, []))));
    p.appendChild(grid);
    if (recent.length) {
      p.appendChild(el('div', 'xam-m-sec', '最近生成'));
      const row = el('div', 'xam-m-row');
      row.appendChild(mkBtn('🔄 换一条', 'xam-m-ghost', () => generate(lastStyle, recent.slice(-3))));
      row.appendChild(mkBtn('📋 复制上一条', 'xam-m-ghost', () => copyText(recent[recent.length - 1])));
      p.appendChild(row);
    }
    const tools = el('div', 'xam-m-row');
    tools.appendChild(mkBtn('⚙ 设置', 'xam-m-ghost', showSettings));
    tools.appendChild(mkBtn('❓ 帮助', 'xam-m-ghost', showHelp));
    p.appendChild(tools);
    const tools2 = el('div', 'xam-m-row');
    tools2.appendChild(mkBtn('🔍 自检 / 排错', 'xam-m-ghost', showDiag));
    p.appendChild(tools2);
  }

  function showDiag() {
    const p = openPanel('🔍 自检 / 排错');
    p.appendChild(el('div', 'xam-m-sub', '版本 ' + VERSION + ' · 逐项确认扩展到底有没有跑起来'));
    const box = el('div', 'xam-m-card xam-m-diag');
    p.appendChild(box);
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
      pingText: '正在检测…'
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
      '灰色球＝当前没检测到回复框，仍可点开填 Key 和自检。';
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
    n.textContent = '1. 右下角 AI 球常驻：蓝色＝已检测到回复框，灰色＝暂未检测到（仍可点开设置）。\n' +
      '2. 先点开推文的「回复」，并点一下「发布你的回复」让光标出现，再点球 → ⚙ 设置填 Key。\n' +
      '3. 选风格生成 → 自动填入会依次尝试粘贴 / 插入文本 / 原生赋值，成功后请确认文字仍在再点发送。\n' +
      '4. 全部方式都失败时，草稿会显示在卡片里，点「复制草稿」后长按回复框粘贴。\n' +
      '5. 建议开「桌面站点」，DOM 更接近电脑版，自动填入成功率更高。\n' +
      '6. 接口地址可填自建代理，Key 就不必留在手机上；本扩展不上传任何数据。\n' +
      '7. 球没出现 / 填不进去：点「🔍 自检」，把七项结果和「候选 DOM」一起截图发我。';
    p.appendChild(n);
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('🔍 自检', 'xam-m-ghost', showDiag));
    row.appendChild(mkBtn('返回', 'xam-m-primary', showMainPanel));
    p.appendChild(row);
  }

  function showSettings() {
    const p = openPanel('AI 接口设置');
    p.appendChild(el('div', 'xam-m-sub', 'OpenAI 兼容接口 · 可填自建代理地址'));
    const mkField = (label, key, type, placeholder) => {
      const f = el('div', 'xam-m-field');
      f.appendChild(el('label', 'xam-m-label', label));
      const inp = el('input', 'xam-m-input');
      inp.type = type;
      inp.value = cfg[key] || '';
      inp.placeholder = placeholder || '';
      inp.setAttribute('autocomplete', 'off');
      inp.setAttribute('spellcheck', 'false');
      f.appendChild(inp);
      p.appendChild(f);
      return inp;
    };
    const baseI = mkField('接口地址', 'base', 'text', 'https://api.deepseek.com');
    const keyI = mkField('API Key / 代理令牌', 'key', 'password', 'sk-...');
    const modelI = mkField('模型名', 'model', 'text', 'deepseek-flash');
    const notesI = mkField('说话风格备注（可留空）', 'notes', 'text', '口语化、少用 emoji');
    const status = el('div', 'xam-m-status', '');
    p.appendChild(status);
    const readForm = () => ({
      base: norm(baseI.value) || DEFAULT_BASE,
      key: String(keyI.value || '').trim(),
      model: String(modelI.value || '').trim() || DEFAULT_MODEL,
      notes: String(notesI.value || '').trim()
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
          status.textContent = f.key ? '已保存 ✓' : '已保存，但没有填 Key';
          setTimeout(showMainPanel, 500);
        });
      } catch (e) { status.textContent = '保存失败：' + e.message; }
    }));
    p.appendChild(row);
    const note = el('div', 'xam-m-note');
    note.textContent = 'Key 只保存在本机浏览器（chrome.storage.local），不经过任何第三方。若使用第三方浏览器，建议把接口地址指向自己的云端代理，手机只存代理令牌。自定义域名首次使用会申请一次权限。';
    p.appendChild(note);
  }

  function showGenerating(label) {
    const p = openPanel('正在生成');
    p.appendChild(el('div', 'xam-m-sub', '风格：' + label));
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
    const p = openPanel(filled ? '草稿已填入' : '草稿（可复制）');
    p.appendChild(el('div', 'xam-m-sub', hint));
    p.appendChild(el('div', 'xam-m-card', text));
    const row = el('div', 'xam-m-row');
    row.appendChild(mkBtn('📋 复制草稿', 'xam-m-primary', () => copyText(text)));
    row.appendChild(mkBtn('🔄 换一条', 'xam-m-ghost', () => generate(lastStyle, recent.slice(-3))));
    p.appendChild(row);
    const row2 = el('div', 'xam-m-row');
    row2.appendChild(mkBtn('↻ 重试填入', 'xam-m-ghost', () => insertDraft(text, (ok, why) => {
      toast(ok ? '已填入回复框' : ('仍无法自动填入：' + (why || '') + '，请复制粘贴'));
    })));
    row2.appendChild(mkBtn('关闭', 'xam-m-ghost', closePanel));
    p.appendChild(row2);
  }

  function copyText(text) {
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
        toast(ok ? '已复制，长按回复框粘贴' : '复制失败，请长按草稿手动复制');
      } catch (e) { toast('复制失败，请长按草稿手动复制'); }
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('已复制，长按回复框粘贴')).catch(fallback);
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
    if (!cfg.key) { showSettings(); toast('请先填 API Key'); return; }
    busy = true;
    lastStyle = st;
    syncFab();
    showGenerating(st.label);
    const ctx = tweetContext();
    send('xam_m_ai', {
      payload: {
        system: systemPrompt(st, cfg.notes),
        user: userMessage(ctx, avoid),
        useStyle: true
      }
    }, (res) => {
      busy = false;
      syncFab();
      if (!res || !res.ok) { showError(res || { error: '后台无响应' }); return; }
      let text = norm(res.text);
      if (st.maxChars) text = fitMaxChars(text, st.maxChars);
      if (!text) { showError({ error: 'AI 返回了空内容' }); return; }
      recent.push(text);
      if (recent.length > 8) recent.shift();
      insertDraft(text, (ok, why) => {
        if (ok) {
          showDraft(text, '已填入回复框，请确认文字仍在（受控编辑器偶尔会回滚）后自己点发送', true);
          toast('草稿已填入回复框');
        } else {
          showDraft(text, '自动填入未完成：' + (why || '浏览器未接受') + '。点「复制草稿」后长按回复框粘贴。', false);
          toast('已生成草稿，请复制粘贴');
        }
      });
    });
  }

  let booted = false;
  function init() {
    if (booted) return;
    booted = true;
    loadCfg();
    syncFab();
    bootBridge();
    updateFabPos();
    try {
      const mo = new MutationObserver(scheduleSync);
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
    setInterval(() => { syncFab(); }, 2000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
    setTimeout(init, 800);
  } else init();
  setTimeout(init, 2500);
})();
