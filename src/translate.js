'use strict';
/* X助手 · 手机 AI 评论 —— 推文内联翻译（v1.2.0，功能与桌面版 v1.9.56~.61 一致）
 *
 * 三处入口共用同一套引擎（本文件自包含，不依赖 content.js）：
 *   1) 时间线推文正文下方「🌐 译」按钮，点一下才翻译，译文双语对照插在正文下方；
 *   2) profile 页 bio 的「🌐 译」（缓存 key 为 bio:<handle>）；
 *   3) 对外导出 window.XAM_M_TR.translateText —— 输入框「中译英」按钮（content.js）调它。
 *
 * 引擎双通道（设置里可选）：
 *   1) Chrome 内置 Translator API —— 本地、免费（Chromium 138+；多数安卓浏览器没有该 API，
 *      auto 模式探测不到会立即走 AI，绝不死等几十 MB 语言包下载）；
 *   2) 回退到已配置的 AI（background 的 xam_m_ai 通道）。
 *
 * 缓存：翻译结果按「推文ID|目标语言」存 chrome.storage.local（LRU 600）。
 * 兼容：X 虚拟列表复用 article 节点，用 data-tr-id 校验；滚动期间让路。
 * 权限：零新增 —— 不向 X 发任何额外请求，AI 走已有的后台通道。
 */
(() => {
  'use strict';
  if (window.__xamMTranslate) return;
  window.__xamMTranslate = true;

  const TR_KEY = 'xam_mobile_ai_tr_v1';
  const CACHE_KEY = 'xam_m_tr_cache_v1';
  const CACHE_MAX = 600;
  const TR_DEFAULTS = { trEnabled: true, trEngine: 'auto', trTarget: 'zh-Hans', trReplyBtn: true };
  const LANG_NAME = { 'zh-Hans': '简体中文', 'zh-Hant': '繁體中文', en: 'English', ja: '日本語', ko: '한국어' };

  let s = null;
  const memCache = new Map();
  let cacheLoaded = false, cacheDirty = false, flushTimer = null;

  /* ---------- 设置 ---------- */

  function normSettings(v) {
    const d = Object.assign({}, TR_DEFAULTS);
    if (!v || typeof v !== 'object') return d;
    if (typeof v.trEnabled === 'boolean') d.trEnabled = v.trEnabled;
    if (typeof v.trReplyBtn === 'boolean') d.trReplyBtn = v.trReplyBtn;
    if (v.trEngine === 'auto' || v.trEngine === 'builtin' || v.trEngine === 'ai') d.trEngine = v.trEngine;
    if (LANG_NAME[v.trTarget]) d.trTarget = v.trTarget;
    return d;
  }

  function readSettings(cb) {
    try {
      chrome.storage.local.get([TR_KEY], (res) => {
        void chrome.runtime.lastError;
        cb(normSettings(res && res[TR_KEY]));
      });
    } catch (e) { cb(normSettings(null)); }
  }

  function saveSettings(next, cb) {
    s = normSettings(next);
    try { chrome.storage.local.set({ [TR_KEY]: s }, () => { void chrome.runtime.lastError; }); } catch (e) {}
    applySettings();
    cb && cb();
  }

  try {
    chrome.storage.onChanged.addListener((ch, area) => {
      if (area !== 'local' || !ch[TR_KEY]) return;
      const prev = s;
      s = normSettings(ch[TR_KEY].newValue);
      applySettings(prev);
    });
  } catch (e) { /* ignore */ }

  /* ---------- 翻译缓存（LRU + 防抖写盘） ---------- */

  function loadCache(cb) {
    if (cacheLoaded) { cb(); return; }
    try {
      chrome.storage.local.get([CACHE_KEY], (res) => {
        const obj = (res && res[CACHE_KEY]) || {};
        Object.keys(obj).forEach((k) => memCache.set(k, obj[k]));
        cacheLoaded = true;
        cb();
      });
    } catch (e) { cacheLoaded = true; cb(); }
  }

  function flushCache() {
    if (!cacheDirty) return;
    cacheDirty = false;
    const obj = {};
    Array.from(memCache.keys()).slice(-CACHE_MAX).forEach((k) => { obj[k] = memCache.get(k); });
    try { chrome.storage.local.set({ [CACHE_KEY]: obj }, () => { void chrome.runtime.lastError; }); } catch (e) {}
  }

  function cachePut(key, val) {
    memCache.delete(key);
    memCache.set(key, val);
    while (memCache.size > CACHE_MAX) memCache.delete(memCache.keys().next().value);
    cacheDirty = true;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flushCache, 1200);
  }

  /* ---------- 缓存有效性：原文变了就作废（v1.2.1） ----------
   * 缓存 key 只含「推文ID / bio:handle + 目标语言」，bio 改内容、推文被编辑后 key 不变：
   * 旧译文会被扫描自动回显、点「译」也只回显，且缓存已写盘 → 强制刷新无效。
   * rec.src 本来就存了原文（截断 400 字），命中时比对一次即可，不必改缓存结构。
   * 规范化：去 NBSP 与全部空白，抹平 innerText / textContent 的换行差异。
   * 边界：只比对前 400 字，超长推文第 400 字之后的编辑检测不到（bio 上限 160 字，不受影响）。
   */
  function normSrc(t) {
    return String(t == null ? '' : t).slice(0, 400)
      .replace(/\u00a0/g, ' ').replace(/\s+/g, '');
  }

  function cacheInvalidate(key) {
    if (!memCache.delete(key)) return;
    cacheDirty = true;                 // 覆盖写盘，避免刷新后旧译文从盘里复活
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flushCache, 1200);
  }

  // strict=true（点击）：用精确 innerText 比对，失效即删缓存并重译
  // strict=false（扫描）：用廉价 textContent 比对，失效只「不回显」，不删缓存
  //   —— 两种文本取法可能有细微差异，误删会让有效缓存白重翻一次；点击时会再精确判一次
  function cacheHit(key, text, strict) {
    const rec = memCache.get(key);
    if (!rec || !rec.dst) return null;
    if (typeof rec.src === 'string' && normSrc(rec.src) !== normSrc(text)) {
      if (strict) cacheInvalidate(key);
      return null;
    }
    return rec;
  }

  // 已挂载的译文块：同一 id 下原文被改动（bio 编辑 / 推文编辑）就收起旧译文
  function reconcileWrap(wrap, cheapText) {
    const key = wrap.getAttribute('data-tr-id') + '|' + ((s && s.trTarget) || 'zh-Hans');
    const rec = memCache.get(key);
    const body = wrap.querySelector('.xam-tr-body');
    if (!rec || typeof rec.src !== 'string' || !body || body.style.display === 'none') return;
    if (normSrc(rec.src) === normSrc(cheapText)) return;
    hideBody(wrap);
  }

  /* ---------- DOM 读取 ---------- */

  function tweetIdOf(art) {
    const a = art.querySelector('a[href*="/status/"]');
    if (!a) return null;
    const m = /\/status\/(\d+)/.exec(a.getAttribute('href') || '');
    return m ? m[1] : null;
  }

  function tweetTextEl(art) {
    return art.querySelector('[data-testid="tweetText"]') || null;
  }

  // 扫描用 textContent（不触发强制布局）；点击时才读一次 innerText
  function hasText(art) {
    const el = tweetTextEl(art);
    return !!(el && (el.textContent || '').trim().length);
  }

  function textOf(el) {
    if (!el) return '';
    const t = (el.innerText != null ? el.innerText : el.textContent) || '';
    return t.replace(/\u00a0/g, ' ').trim();
  }

  /* ---------- 语言判断（轻量启发式） ---------- */

  // v1.9.68 修订 3：日文汉字与中文汉字同属 CJK 统一表意文字（\u3400-\u9fff），
  // 旧 looksTarget() 只查「有没有汉字」，整条日文推文会被当成「已是简体中文」而不翻译。
  // 语言特征收成一份真源，detectLang / looksTarget 共用，避免两套启发式各判各的。
  const RE_KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f\u3005]/;   // 假名 / 半角片假名 / 々
  const RE_HANGUL = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/;
  const RE_HAN = /[\u3400-\u9fff]/;

  function detectLang(t) {
    if (RE_KANA.test(t)) return 'ja';
    if (RE_HANGUL.test(t)) return 'ko';
    if (RE_HAN.test(t)) return 'zh';
    if (/[\u0400-\u04ff]/.test(t)) return 'ru';
    if (/[\u0600-\u06ff]/.test(t)) return 'ar';
    return 'en';
  }

  function hasOnlyLatn(t) {
    const letters = (t.match(/[A-Za-z]/g) || []).length;
    const han = (t.match(/[\u3400-\u9fff]/g) || []).length;
    return han === 0 || letters > han * 3;
  }

  function looksTarget(t, lang) {
    if (!t) return false;
    if (lang.indexOf('zh') === 0) {
      // 只有「判定为中文」才能早退；含假名 / 谚文的日文、韩文一律不算中文。
      return detectLang(t) === 'zh' && !hasOnlyLatn(t);
    }
    if (lang === 'ja') return detectLang(t) === 'ja';
    if (lang === 'ko') return detectLang(t) === 'ko';
    // en 不复用 detectLang：法/德/西等拉丁字母语言会被它归为 en，反而误判「已是英文」。
    return /^[\x00-\x7F\s]*$/.test(t) && /[A-Za-z]/.test(t);
  }

  /* ---------- 引擎 1：Chrome 内置 Translator API（安卓浏览器多半没有） ---------- */

  function builtinTranslator() {
    try {
      if (typeof Translator !== 'undefined' && Translator) return Translator;
    } catch (e) {}
    try {
      if (self.ai && self.ai.translator) return self.ai.translator;
    } catch (e) {}
    return null;
  }

  function bcp47(lang) {
    if (lang === 'zh-Hans') return 'zh';
    return lang;
  }

  const TR_POOL_MAX = 4;
  const trPool = new Map();               // "src|tgt" -> Promise<Translator>

  // availability() 五态：只有 available 才能毫秒级 create；downloadable/downloading/
  // after-download 会阻塞几十 MB 语言包下载，绝不能在点击路径上死等。
  async function builtinReady(src, tgt) {
    const T = builtinTranslator();
    if (!T || typeof T.create !== 'function') return { ok: false, state: 'unsupported' };
    try {
      if (typeof T.availability === 'function') {
        const av = await T.availability({ sourceLanguage: src, targetLanguage: tgt });
        return { ok: av === 'available', state: String(av || '') };
      }
      if (typeof T.capabilities === 'function') {
        const cap = await T.capabilities({ sourceLanguage: src, targetLanguage: tgt });
        const a = String((cap && cap.available) || '');
        return { ok: a === 'readily', state: a };
      }
    } catch (e) { return { ok: false, state: 'probe-failed' }; }
    return { ok: true, state: 'unknown' };
  }

  function getTranslator(src, tgt) {
    const k = src + '|' + tgt;
    const hit = trPool.get(k);
    if (hit) return hit;
    const T = builtinTranslator();
    const p = T.create({ sourceLanguage: src, targetLanguage: tgt });
    trPool.set(k, p);
    Promise.resolve(p).catch(() => { if (trPool.get(k) === p) trPool.delete(k); });
    while (trPool.size > TR_POOL_MAX) {
      const first = trPool.keys().next().value;
      const old = trPool.get(first);
      trPool.delete(first);
      if (old !== p) {
        Promise.resolve(old).then((t) => { try { t && t.destroy && t.destroy(); } catch (e) {} }).catch(() => {});
      }
    }
    return p;
  }

  async function translateBuiltin(text, target, onNote) {
    const T = builtinTranslator();
    if (!T || typeof T.create !== 'function') throw new Error('当前浏览器不支持内置翻译');
    const sourceLanguage = detectLang(text);
    const targetLanguage = bcp47(target);
    if (sourceLanguage === targetLanguage) throw new Error('源语言与目标语言相同');
    const st = await builtinReady(sourceLanguage, targetLanguage);
    const needDownload = st.state === 'downloadable' || st.state === 'downloading' || st.state === 'after-download';
    if (needDownload) {
      if (onNote) onNote('本地语言包尚未下载（首次约几十 MB），正在下载…');
    } else if (!st.ok && st.state !== 'unknown') {
      throw new Error('该语言对的本地翻译不可用（' + st.state + '）');
    }
    let timer = null;
    const limit = needDownload ? 120000 : 12000;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new Error(needDownload ? '本地语言包下载超时' : '本地翻译超时')), limit);
    });
    try {
      // 超时也不销毁实例：留在池里，下次点击直接复用
      const job = (async () => {
        const tr = await getTranslator(sourceLanguage, targetLanguage);
        const out = await tr.translate(text);
        return { text: String(out || '').trim(), by: 'Chrome 本地' };
      })();
      return await Promise.race([job, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /* ---------- 引擎 2：已配置的 AI（复用 xam_m_ai 通道） ---------- */

  function translateAI(text, target) {
    const langName = LANG_NAME[target] || '简体中文';
    const system =
      '你是专业翻译。把用户给出的推文原文翻译成' + langName + '。' +
      '只输出译文本身：不要解释、不要加引号、不要保留原文、不要输出“译文：”之类的标签。' +
      '完整保留原文中的 @用户名、#话题、链接、emoji 和换行结构。' +
      '不要输出任何思考过程或分析。';
    // 输出预算按原文长度估算：上限 1200 / 下限 192
    const budget = Math.min(1200, Math.max(192, Math.ceil(String(text || '').length * 1.4) + 96));
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'xam_m_ai', payload: { system: system, user: text, maxTokens: budget, useStyle: false, disableThinking: true, temperature: 0.2 } },
          (r) => {
            void chrome.runtime.lastError;
            if (!r) { reject(new Error('后台无响应（请重载扩展后重试）')); return; }
            if (!r.ok) { reject(new Error(String(r.error || 'AI 翻译失败'))); return; }
            const out = String(r.text || '').trim();
            if (!out) { reject(new Error('AI 返回空内容')); }
            else resolve({ text: out, by: 'AI' });
          }
        );
      } catch (e) { reject(e); }
    });
  }

  async function runEngine(text, target, onNote) {
    const engine = (s && s.trEngine) || 'auto';
    if (engine === 'builtin') return await translateBuiltin(text, target, onNote);
    if (engine === 'ai') return await translateAI(text, target);

    // auto：只有语言包已就绪才用本地（create 毫秒级）；未就绪立即走 AI
    const src = detectLang(text);
    const tgt = bcp47(target);
    let st = null;
    if (src !== tgt) {
      st = await builtinReady(src, tgt);
      if (st.ok) {
        try { return await translateBuiltin(text, target, onNote); } catch (e) {}
      }
    }
    try {
      return await translateAI(text, target);
    } catch (e) {
      if (st && (st.state === 'downloadable' || st.state === 'downloading' || st.state === 'after-download')) {
        throw new Error('本地语言包尚未下载，又没配置可用的 AI。先在悬浮球 ⚙ 设置里配好 AI 接口，或到「工具 → 🌐 翻译设置」选「仅本地」触发下载');
      }
      throw e;
    }
  }

  /* ---------- 错误文案 ---------- */

  // 扩展在页面开着时被重载/更新后，旧页面 content script 里的 chrome.* 调用
  // 一律抛 "Extension context invalidated"。刷新页面才能恢复，提示要讲清楚。
  function friendlyErr(e) {
    const msg = String((e && e.message) || e || '');
    if (/Extension context invalidated|Extension context/i.test(msg)) {
      return new Error('扩展刚重载或更新过，本页已失效 —— 请刷新页面（F5）后重试');
    }
    return e;
  }

  /* ---------- 译文块渲染 ---------- */

  function setBtnBusy(btn, busy) {
    if (!btn) return;
    btn.disabled = !!busy;
    btn.textContent = busy ? '翻译中…' : '🌐 译';
    const lang = LANG_NAME[(s && s.trTarget) || 'zh-Hans'] || '简体中文';
    btn.title = '翻译成' + lang + '（点一下才翻译，结果会缓存）';
  }

  function renderWrap(wrap, rec) {
    let body = wrap.querySelector('.xam-tr-body');
    if (!body) {
      body = document.createElement('div');
      body.className = 'xam-tr-body';
      body.innerHTML =
        '<div class="xam-tr-text"></div>' +
        '<div class="xam-tr-meta">' +
        '<span class="xam-tr-by"></span>' +
        '<button class="xam-tr-op xam-tr-copy" type="button">复制</button>' +
        '<button class="xam-tr-op xam-tr-retry" type="button">重译</button>' +
        '<button class="xam-tr-op xam-tr-hide" type="button">收起</button>' +
        '</div>';
      wrap.appendChild(body);
    }
    const txt = body.querySelector('.xam-tr-text');
    const by = body.querySelector('.xam-tr-by');
    if (txt) txt.textContent = rec.dst || '';
    if (by) {
      const parts = [];
      if (rec.by) parts.push('译文来源：' + rec.by);
      if (rec.ms) parts.push('用时 ' + (rec.ms / 1000).toFixed(1) + 's');
      by.textContent = parts.join(' · ');
    }
    body.style.display = '';
    const btn = wrap.querySelector('.xam-tr-btn');
    if (btn) btn.style.display = 'none';
  }

  function showNote(wrap, text, revertMs) {
    let note = wrap.querySelector('.xam-tr-note');
    if (!note) {
      note = document.createElement('div');
      note.className = 'xam-tr-note';
      wrap.appendChild(note);
    }
    note.textContent = text;
    note.style.display = '';
    clearTimeout(note.__tm);
    if (revertMs) note.__tm = setTimeout(() => { if (note.isConnected) note.style.display = 'none'; }, revertMs);
  }

  function hideBody(wrap) {
    const body = wrap.querySelector('.xam-tr-body');
    if (body) body.style.display = 'none';
    const btn = wrap.querySelector('.xam-tr-btn');
    if (btn) { btn.style.display = ''; setBtnBusy(btn, false); }
  }

  /* ---------- 翻译块：按钮 + 翻译（推文与 bio 共用） ---------- */

  // wrap.__xamGetText 由挂载方提供（推文 = 正文读取；bio = bio 读取）
  function buildWrap(id) {
    const wrap = document.createElement('div');
    wrap.className = 'xam-tr-wrap';
    wrap.setAttribute('data-tr-id', id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'xam-tr-btn';
    setBtnBusy(btn, false);
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      doTranslate(wrap);
    });
    wrap.appendChild(btn);
    return wrap;
  }

  async function doTranslate(wrap) {
    const id = wrap.getAttribute('data-tr-id');
    const getText = wrap.__xamGetText || (() => '');
    const text = String(getText() || '');
    const target = (s && s.trTarget) || 'zh-Hans';
    const isBio = id && id.indexOf('bio:') === 0;
    if (!text) {
      showNote(wrap, isBio ? '没取到 bio 内容' : '没取到正文，可能这条推文只有图片/视频', 2500);
      return;
    }
    const key = id + '|' + target;
    if (looksTarget(text, target)) {
      cacheInvalidate(key);          // 原文已是目标语言：旧译文彻底作废，别在盘里留着
      showNote(wrap, '原文看起来已是' + (LANG_NAME[target] || '目标语言') + '，无需翻译', 2500);
      return;
    }

    // 命中前先校验原文：bio 改过 / 推文编辑过 → 旧译文作废，重新翻译并覆盖缓存
    const cached = cacheHit(key, text, true);
    if (cached) { renderWrap(wrap, cached); return; }

    const btn = wrap.querySelector('.xam-tr-btn');
    setBtnBusy(btn, true);
    const note = wrap.querySelector('.xam-tr-note');
    if (note) note.style.display = 'none';
    const t0 = Date.now();
    try {
      const out = await runEngine(text, target, (msg) => showNote(wrap, msg, 0));
      if (!out || !out.text) throw new Error('翻译结果为空');
      const rec = { src: text.slice(0, 400), dst: out.text, by: out.by, ms: Date.now() - t0, ts: Date.now() };
      cachePut(key, rec);
      renderWrap(wrap, rec);
    } catch (e) {
      const fe = friendlyErr(e);
      showNote(wrap, '翻译失败：' + ((fe && fe.message) || fe), 6000);
    } finally {
      const b = wrap.querySelector('.xam-tr-btn');
      if (b && b.style.display !== 'none') setBtnBusy(b, false);
    }
  }

  function bindBodyOps(wrap) {
    wrap.addEventListener('click', (ev) => {
      const t = ev.target;
      if (!t || !t.classList) return;
      if (t.classList.contains('xam-tr-copy')) {
        ev.preventDefault(); ev.stopPropagation();
        const txtEl = wrap.querySelector('.xam-tr-text');
        const val = txtEl ? txtEl.textContent : '';
        try {
          navigator.clipboard.writeText(val).then(() => showNote(wrap, '已复制译文', 1500), () => showNote(wrap, '复制失败（浏览器限制剪贴板）', 2000));
        } catch (e) { showNote(wrap, '复制失败', 2000); }
      } else if (t.classList.contains('xam-tr-retry')) {
        ev.preventDefault(); ev.stopPropagation();
        const id = wrap.getAttribute('data-tr-id');
        const target = (s && s.trTarget) || 'zh-Hans';
        cacheInvalidate(id + '|' + target);   // 删除并写盘，避免刷新后旧译文复活
        hideBody(wrap);
        doTranslate(wrap);
      } else if (t.classList.contains('xam-tr-hide')) {
        ev.preventDefault(); ev.stopPropagation();
        hideBody(wrap);
      }
    });
  }

  function ensureWrap(art) {
    const id = tweetIdOf(art);
    if (!id) return;
    const textEl = tweetTextEl(art);
    if (!textEl) return;
    if (!hasText(art)) return;
    const cheapText = textEl.textContent || '';
    const existing = art.querySelector('.xam-tr-wrap');
    if (existing) {
      if (existing.getAttribute('data-tr-id') === id) {
        reconcileWrap(existing, cheapText); // 推文被编辑：收起旧译文
        return;
      }
      existing.remove();
    }
    const wrap = buildWrap(id);
    wrap.__xamGetText = () => textOf(textEl);
    bindBodyOps(wrap);
    try { textEl.insertAdjacentElement('afterend', wrap); } catch (e) { return; }
    // 命中缓存且原文未变才直接显示译文
    const target = (s && s.trTarget) || 'zh-Hans';
    const cached = cacheHit(id + '|' + target, cheapText, false);
    if (cached) renderWrap(wrap, cached);
  }

  /* ---------- profile 页 bio 翻译 ---------- */

  function bioHandle() {
    const m = /^\/([A-Za-z0-9_]{1,15})(?:\/|$)/.exec(location.pathname || '');
    if (!m) return null;
    if (/^(home|i|compose|explore|notifications|messages|settings|search|intent|status)$/i.test(m[1])) return null;
    return m[1];
  }

  function ensureBioWrap() {
    const el = document.querySelector('div[data-testid="UserDescription"]');
    if (!el) {
      const stale = document.querySelector('.xam-tr-wrap[data-tr-type="bio"]');
      if (stale) stale.remove();
      return;
    }
    const handle = bioHandle();
    if (!handle) return;
    const cheapText = el.textContent || '';
    if (!cheapText.trim()) return;
    const id = 'bio:' + handle;
    const existing = el.nextElementSibling;
    if (existing && existing.classList && existing.classList.contains('xam-tr-wrap')) {
      if (existing.getAttribute('data-tr-id') === id) {
        reconcileWrap(existing, cheapText); // v1.2.1：bio 改内容 → 收起旧译文
        return;
      }
      existing.remove();
    }
    const wrap = buildWrap(id);
    wrap.setAttribute('data-tr-type', 'bio');
    wrap.__xamGetText = () => textOf(el);
    bindBodyOps(wrap);
    try { el.insertAdjacentElement('afterend', wrap); } catch (e) { return; }
    const target = (s && s.trTarget) || 'zh-Hans';
    const cached = cacheHit(id + '|' + target, cheapText, false);
    if (cached) renderWrap(wrap, cached);
  }

  /* ---------- 扫描循环（滚动让路） ---------- */

  let scanScheduled = false;
  let lastScrollAt = 0;

  function scan() {
    scanScheduled = false;
    if (!s || s.trEnabled === false) return;
    if (Date.now() - lastScrollAt < 350) { scheduleScan(500); return; }
    let arts;
    try { arts = document.querySelectorAll('article[data-testid="tweet"]'); } catch (e) { return; }
    for (let i = 0; i < arts.length; i++) {
      try { ensureWrap(arts[i]); } catch (e) {}
    }
    try { ensureBioWrap(); } catch (e) {}
  }

  function scheduleScan(delay) {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(scan, delay || 400);
  }

  function removeAll() {
    try { document.querySelectorAll('.xam-tr-wrap').forEach((w) => w.remove()); } catch (e) {}
  }

  /* ---------- 对外 API：给 content.js 的输入框「中译英」复用同一套引擎 ----------
   * 刻意不缓存输入框译文：草稿内容每次都可能不同，命中旧译文比不缓存更危险。
   * 调用方拿到 { text, by }，失败抛错，由调用方决定怎么提示。
   */
  function translateText(text, target) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return Promise.reject(new Error('内容为空'));
    // 中译英按钮等外部调用方只认这里的抛错：失效上下文在这里就换成中文指引
    return runEngine(t, target || 'en', null).catch((e) => { throw friendlyErr(e); });
  }

  // 逐属性挂载，不整体覆盖 window：content.js 或后续模块可能持有别的全局引用
  window.XAM_M_TR = window.XAM_M_TR || {};
  window.XAM_M_TR.translateText = translateText;
  window.XAM_M_TR.trSettings = () => s;

  /* ---------- 初始化 ---------- */

  function applySettings(prev) {
    if (!s || s.trEnabled === false) { removeAll(); return; }
    if (prev && prev.trTarget !== s.trTarget) removeAll();   // 目标语言变了，旧译文作废
    scheduleScan(200);
  }

  readSettings((v) => { s = v; scheduleScan(500); });
  loadCache(() => { if (s && s.trEnabled !== false) scheduleScan(800); });

  window.addEventListener('scroll', () => { lastScrollAt = Date.now(); }, { capture: true, passive: true });

  try {
    const mo = new MutationObserver(() => { if (s && s.trEnabled !== false) scheduleScan(500); });
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}

  // X 是 SPA，整棵 DOM 可能被替换；定时补扫
  setInterval(() => { if (s && s.trEnabled !== false) scheduleScan(300); }, 4000);

  scheduleScan(600);
})();
