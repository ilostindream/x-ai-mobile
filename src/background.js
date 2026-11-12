'use strict';
/* X助手 · 手机 AI 评论 —— 后台 service worker
 * 只负责三件事：调用 OpenAI 兼容接口、测试连接、按需申请自定义接口域名权限。
 * 所有配置都存在 chrome.storage.local，不经过任何第三方服务器。
 */

const CFG_KEY = 'xam_mobile_ai_cfg_v1';
const DEFAULT_BASE = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-flash';
const RETRY_STATUS = [500, 502, 503, 504, 529];
const RETRY_MAX = 2;
const TIMEOUT_MS = 30000;
const STYLE_MARK = '【说话风格·最高优先级】';

class AiError extends Error {
  constructor(message, status, retried) {
    super(message);
    this.status = Number(status) || 0;
    this.retried = Number(retried) || 0;
  }
}

/* PURE-START */
function normBase(b) {
  return String(b || DEFAULT_BASE).trim().replace(/\/+$/, '');
}
function isRetryableStatus(s) {
  return RETRY_STATUS.indexOf(Number(s)) >= 0;
}
function isDeepSeek(base) {
  return /deepseek\.com/i.test(normBase(base));
}
function buildBody(model, system, user, isDS, maxTokens, temperature) {
  const b = {
    model: model || DEFAULT_MODEL,
    messages: [
      { role: 'system', content: system || '' },
      { role: 'user', content: user || '' }
    ],
    // v1.2.0：翻译走小预算（按原文长度估算），评论仍默认 400；
    // 固定大预算会让部分服务商延长生成、甚至触发思考。
    max_tokens: Number(maxTokens) || 400
  };
  // DeepSeek-V4 默认开启思考，会吃光短回复的 token 预算，显式关闭
  if (isDS) b.thinking = { type: 'disabled' };
  // 评论要口语化（0.9）；翻译要忠实原文，调用方传低温
  b.temperature = typeof temperature === 'number' ? temperature : 0.9;
  return b;
}
function withStyleNotes(system, notes, useStyle) {
  let s = system || '';
  if (!useStyle || !notes || s.indexOf(STYLE_MARK) !== -1) return s;
  return s + '\n\n' + STYLE_MARK + '\n用户的说话风格设定：' + notes + '\n' +
    '这是最高优先级约束，输出必须明显体现：语气、句长、用词习惯都要跟着它走。' +
    '若与「只输出内容本身」等格式要求冲突，格式要求仍优先。';
}
function errMessage(status, raw, retried) {
  const s = Number(status) || 0;
  const again = retried ? '（已自动重试 ' + retried + ' 次）' : '';
  if (isRetryableStatus(s)) return 'AI 服务商临时故障 ' + s + again + '，与 Key / 余额 / 模型名无关，稍后再试';
  if (s === 401 || s === 403) return 'Key 无效或无权限（' + s + '），请在设置里重新填写并测试连接';
  if (s === 402) return '账户余额不足（402）';
  if (s === 429) return '请求频率超限（429），稍等片刻再点';
  if (s === 400 || s === 404 || s === 422) return '参数或模型名不被接受（' + s + '），DeepSeek 当前可用 deepseek-flash';
  if (!s) return '网络或代理不通' + again + '，请检查网络与接口域名权限';
  return String(raw || ('HTTP ' + s)).slice(0, 300) + again;
}
/* PURE-END */

// 第三方安卓浏览器可能没有 chrome.permissions；缺失时乐观放行，
// 若 host_permissions 未覆盖，fetch 自身会失败并在前端给出可读提示。
async function ensureHost(base) {
  try {
    if (!chrome.permissions || !chrome.permissions.contains) return true;
    const origin = new URL(base).origin;
    if (await chrome.permissions.contains({ origins: [origin + '/*'] })) return true;
    if (chrome.permissions.request) return await chrome.permissions.request({ origins: [origin + '/*'] });
    return true;
  } catch (e) {
    return true;
  }
}

async function requestOnce(url, key, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key
      },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, error: '网络不可达或请求超时' };
  }
  clearTimeout(timer);
  let data = null;
  let raw = '';
  try { raw = await r.text(); data = JSON.parse(raw); } catch (e) { data = null; }
  if (!r.ok) {
    const m = (data && data.error && (data.error.message || data.error)) || raw.slice(0, 200) || ('HTTP ' + r.status);
    return { ok: false, status: r.status, error: String(m).slice(0, 300) };
  }
  const choice = data && data.choices && data.choices[0];
  const text = choice && choice.message && choice.message.content;
  if (!text || !String(text).trim()) return { ok: false, status: r.status, error: 'AI 返回了空内容' };
  return { ok: true, status: r.status, text: String(text).trim() };
}

async function callLLM(p) {
  const cfg = (await chrome.storage.local.get([CFG_KEY]))[CFG_KEY] || {};
  if (!cfg.key) throw new AiError('未设置 API Key，请点悬浮球 → ⚙ 设置', 0, 0);
  const base = normBase(cfg.base);
  await ensureHost(base);
  const system = withStyleNotes(p.system, cfg.notes, p.useStyle !== false);
  // 走自建代理时 base 不再是 deepseek.com，靠模型名补上「关闭思考」，
  // 否则 V4 默认思考会吃光短回复的 token 预算。
  const body = buildBody(cfg.model, system, p.user, isDeepSeek(base) || !!p.disableThinking, p.maxTokens, p.temperature);
  let last = null;
  let retried = 0;
  for (let i = 0; i <= RETRY_MAX; i++) {
    const r = await requestOnce(base + '/chat/completions', cfg.key, body);
    if (r.ok) return { ok: true, text: r.text, retried: retried };
    last = r;
    if (!isRetryableStatus(r.status)) {
      throw new AiError(errMessage(r.status, r.error, retried), r.status, retried);
    }
    if (i < RETRY_MAX) {
      retried++;
      await new Promise((res) => setTimeout(res, 1200 * Math.pow(2, i)));
    }
  }
  throw new AiError(errMessage(last.status, last.error, retried), last.status, retried);
}

async function testConnection(baseIn, key) {
  if (!key) return { ok: false, error: '请先填写 API Key' };
  const base = normBase(baseIn);
  await ensureHost(base);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(base + '/models', {
      headers: { 'Authorization': 'Bearer ' + key },
      signal: ctrl.signal
    });
    clearTimeout(timer);
    let data = null;
    try { data = await r.json(); } catch (e) { data = null; }
    if (!r.ok) {
      const m = data && data.error && (data.error.message || data.error);
      return { ok: false, status: r.status, error: errMessage(r.status, m || '', 0) };
    }
    const models = data && Array.isArray(data.data) ? data.data.map((x) => x && x.id).filter(Boolean) : [];
    return { ok: true, models: models.slice(0, 20) };
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, error: '网络不可达或请求超时' };
  }
}

function extensionVersion() {
  try { return chrome.runtime.getManifest().version; } catch (e) { return '1.2.2'; }
}

/* ---------- 被动抓包：观察 X 已发出的 video.twimg.com 请求，供内容脚本取真实视频地址 ----------
 * 只观察、不发包；X 视频是 HLS（m3u8），DOM 里只有 blob，真实地址只能从这里拿。
 * 按 tabId 缓存最近若干条，内容脚本点下载时按需取回（移动端单栏，通常就是当前在看的视频）。 */
const vidUrlCache = {};   // tabId -> [{url, ts}]
try {
  if (chrome.webRequest && chrome.webRequest.onResponseStarted) {
    chrome.webRequest.onResponseStarted.addListener((details) => {
      if (details.tabId == null || details.tabId < 0) return;
      if (!/^https:\/\/[^/]*video\.twimg\.com/i.test(details.url || '')) return;
      const arr = vidUrlCache[details.tabId] || (vidUrlCache[details.tabId] = []);
      arr.push({ url: details.url, ts: Date.now() });
      if (arr.length > 20) arr.shift();
    }, { urls: ['https://*.twimg.com/*'] }, []);
    chrome.tabs && chrome.tabs.onRemoved && chrome.tabs.onRemoved.addListener((tid) => { delete vidUrlCache[tid]; });
  }
} catch (e) { /* webRequest 不可用则降级为纯 DOM 方案 */ }

function tabVideoUrls(tabId) {
  const arr = vidUrlCache[tabId] || [];
  return arr.slice(-12).map((x) => x.url);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const m = msg || {};
  if (m.type === 'xam_m_video_list') {
    // 用 sender.tab.id 自动定位来源页签，内容脚本无需自己传 tabId
    const tid = (sender && sender.tab && sender.tab.id) || m.tabId;
    try { sendResponse({ ok: true, urls: tabVideoUrls(tid) }); }
    catch (e) { sendResponse({ ok: false, urls: [] }); }
    return true;
  }
  const job = (async () => {
    if (m.type === 'xam_m_ping') return { ok: true, version: extensionVersion() };
    if (m.type === 'xam_m_ai') return await callLLM(m.payload || {});
    if (m.type === 'xam_m_ai_test') return await testConnection(m.base, m.key);
    if (m.type === 'xam_m_ai_host') return { ok: await ensureHost(normBase(m.base)) };
    return { ok: false, error: '未知消息类型' };
  })();
  job.then(sendResponse).catch((e) => sendResponse({
    ok: false,
    error: e && e.message ? e.message : String(e),
    status: (e && e.status) || 0,
    retried: (e && e.retried) || 0
  }));
  return true;
});
