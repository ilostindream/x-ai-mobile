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
  const DEFAULT_BASE = 'https://api.deepseek.com';
  const DEFAULT_MODEL = 'deepseek-flash';
  const STYLE_MARK = '【说话风格·最高优先级】';
  const ED_REQ = '__XAM_M_ED_REQ__';
  const ED_RES = '__XAM_M_ED_RES__';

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
        const d = res && res[CFG_KEY];
        if (d && typeof d === 'object') cfg = Object.assign({}, cfg, d);
      });
      chrome.storage.onChanged.addListener((ch, area) => {
        if (area === 'local' && ch[CFG_KEY]) cfg = Object.assign({}, cfg, ch[CFG_KEY].newValue || {});
      });
    } catch (e) { /* ignore */ }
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

  // 编辑器唯一可靠判定是 isContentEditable；优先带「回复」字样的框，避免误填到常驻发帖框
  function findEditor() {
    const list = document.querySelectorAll('[contenteditable="true"]');
    let best = null;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (!n.isContentEditable || n.closest('.xam-m-panel') || !visible(n)) continue;
      const label = (n.getAttribute('aria-label') || '') + ' ' + (n.getAttribute('data-placeholder') || '');
      if (/reply|回复/i.test(label)) return n;
      best = n;
    }
    return best;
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
    if (document.getElementById('xam-m-fab')) return;
    const b = el('button', 'xam-m-fab', 'AI');
    b.id = 'xam-m-fab';
    b.type = 'button';
    b.title = 'AI 评论';
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (busy) { toast('正在生成，请稍候'); return; }
      if (panelEl) { closePanel(); return; }
      showMainPanel();
    });
    (document.body || document.documentElement).appendChild(b);
  }

  function syncFab() {
    ensureFab();
    const fab = document.getElementById('xam-m-fab');
    if (!fab) return;
    fab.classList.toggle('xam-m-show', !!findEditor());
    fab.classList.toggle('xam-m-busy', busy);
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
  }

  function showHelp() {
    const p = openPanel('使用说明');
    const n = el('div', 'xam-m-note');
    n.textContent = '1. 先点开一条推文的「回复」，看到输入光标后右下角会出现 AI 悬浮球。\n' +
      '2. 点悬浮球选风格 → 草稿自动填入回复框，审核后自己点发送。\n' +
      '3. 浏览器不接受自动填入时，草稿会显示在卡片里，点「复制草稿」后长按回复框粘贴。\n' +
      '4. 建议在浏览器菜单开「桌面站点」，DOM 更接近电脑版，自动填入成功率更高。\n' +
      '5. 接口地址可填自建代理，Key 就不必留在手机上；本扩展不上传任何数据。';
    p.appendChild(n);
    const row = el('div', 'xam-m-row');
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

  // 唯一的写入通道：派发一次 paste，交给 X 的编辑器自己接管。
  // 绝不 execCommand 改 DOM（受控编辑器会 state 与 DOM 脱节），也绝不重试插入第二次。
  function pasteOnce(ed, text, cb) {
    try {
      ed.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      ed.dispatchEvent(new ClipboardEvent('paste', {
        clipboardData: dt, bubbles: true, cancelable: true
      }));
    } catch (e) {
      cb(false, '浏览器不支持自动填入');
      return;
    }
    const expected = norm(text);
    const head = expected.slice(0, 12);
    const t0 = Date.now();
    const poll = () => {
      const live = document.contains(ed) ? ed : findEditor();
      if (!live) { cb(false, '回复框已关闭'); return; }
      const cur = norm(live.textContent);
      if (cur === expected || (head.length >= 6 && cur.indexOf(head) === 0 && cur.length <= expected.length + 8)) {
        cb(true);
        return;
      }
      if (Date.now() - t0 >= 900) { cb(false, '编辑器未接受粘贴'); return; }
      setTimeout(poll, 120);
    };
    setTimeout(poll, 100);
  }

  // 换一条：先由 MAIN world 调 Lexical 自己的 API 清空，只有 DOM 真的空了才允许粘贴
  function clearViaPage(ed, cb) {
    let settled = false;
    let timer = null;
    const reqId = 'c' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const liveEd = () => (document.contains(ed) ? ed : findEditor());
    const emptyNow = () => { const n = liveEd(); return !!n && !norm(n.textContent); };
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

  function insertDraft(text, cb) {
    const ed = findEditor();
    if (!ed) { cb(false, '找不到回复框'); return; }
    if (!norm(ed.textContent)) { pasteOnce(ed, text, cb); return; }
    clearViaPage(ed, (ok) => {
      if (!ok) { cb(false, '回复框已有内容，未覆盖'); return; }
      const live = document.contains(ed) ? ed : findEditor();
      if (!live) { cb(false, '回复框已关闭'); return; }
      pasteOnce(live, text, cb);
    });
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
          showDraft(text, '已填入回复框，请审核后自己点发送', true);
          toast('草稿已填入回复框');
        } else {
          showDraft(text, '自动填入未完成：' + (why || '浏览器未接受') + '。点「复制草稿」后长按回复框粘贴。', false);
          toast('已生成草稿，请复制粘贴');
        }
      });
    });
  }

  function init() {
    loadCfg();
    ensureFab();
    syncFab();
    try {
      const mo = new MutationObserver(scheduleSync);
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
    window.addEventListener('scroll', scheduleSync, { passive: true });
    window.addEventListener('resize', scheduleSync);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
