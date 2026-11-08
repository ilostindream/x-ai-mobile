/* X助手 · 手机 AI 评论 —— 自建代理（Cloudflare Worker）
 *
 * 目的：让真 API Key 只存在云端 Secrets，手机浏览器里只存一段代理令牌。
 *
 * 部署：
 *  1. Cloudflare 控制台 → Workers 和 Pages → 创建 Worker → 粘贴本文件 → 部署。
 *  2. Worker「设置 → 变量和机密」添加两个 Secret：
 *       UPSTREAM_KEY = 你的真实 DeepSeek API Key
 *       PROXY_TOKEN  = 自己编的一段长随机令牌（手机端「API Key」栏填它）
 *  3. 手机扩展设置里「接口地址」填 https://<你的worker>.workers.dev ，
 *     「API Key / 代理令牌」只填 PROXY_TOKEN，点「测试连接」通过后保存。
 *
 * 安全说明：只放行 /models 与 /chat/completions 两个路径，校验令牌，
 * 限制请求体大小，并剥掉浏览器带来的 Cookie / Origin / Referer，
 * 避免这个 Worker 被别人当成免费通用代理。若要更严，可在 Cloudflare
 * 再加速率限制规则或 Access 策略。换用别的 AI 服务商时改 UPSTREAM 即可，
 * 路径规则保持一致（OpenAI 兼容接口）。
 */
const UPSTREAM = 'https://api.deepseek.com';
const ALLOWED = /^\/(chat\/completions|models)$/;
const MAX_BODY = 12000;

function cors(extra) {
  const h = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  };
  return new Headers(Object.assign(h, extra || {}));
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: cors({ 'Content-Type': 'application/json' })
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors() });

    const auth = request.headers.get('Authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '').trim();
    if (!env.PROXY_TOKEN || !token || token !== env.PROXY_TOKEN) {
      return json({ error: { message: '代理令牌无效' } }, 401);
    }
    if (!env.UPSTREAM_KEY) return json({ error: { message: '服务端未配置 UPSTREAM_KEY' } }, 500);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/models';
    if (!ALLOWED.test(path)) return json({ error: { message: '不支持的路径' } }, 404);
    if (path === '/models' && request.method !== 'GET') {
      return json({ error: { message: '/models 只支持 GET' } }, 405);
    }
    if (path === '/chat/completions' && request.method !== 'POST') {
      return json({ error: { message: '/chat/completions 只支持 POST' } }, 405);
    }

    let body;
    if (request.method === 'POST') {
      const raw = await request.text();
      if (raw.length > MAX_BODY) return json({ error: { message: '请求体过大' } }, 413);
      body = raw;
    }

    const headers = new Headers();
    headers.set('Content-Type', 'application/json');
    headers.set('Authorization', 'Bearer ' + env.UPSTREAM_KEY);

    try {
      const r = await fetch(UPSTREAM + path, { method: request.method, headers: headers, body: body });
      const text = await r.text();
      return new Response(text, {
        status: r.status,
        headers: cors({ 'Content-Type': r.headers.get('Content-Type') || 'application/json' })
      });
    } catch (e) {
      return json({ error: { message: '上游不可达：' + e.message } }, 502);
    }
  }
};
