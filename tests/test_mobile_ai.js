/* X助手 · 手机 AI 评论 回归测试（纯函数 vm 切片 + 结构校验）
 * 跑法：node mobile-ai/tests/test_mobile_ai.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const background = read('src/background.js');
const content = read('src/content.js');
const inject = read('src/inject.js');
const styles = read('src/styles.css');
const translateJs = read('src/translate.js');
const translateCss = read('src/translate.css');

let pass = 0, fail = 0;
const queue = [];
let running = false;
function t(name, fn) {
  queue.push([name, fn]);
  if (!running) { running = true; runQueue(); }
}
function runQueue() {
  if (!queue.length) {
    console.log('\n合计：' + pass + ' 通过，' + fail + ' 失败');
    if (fail) process.exitCode = 1;
    return;
  }
  const [name, fn] = queue.shift();
  Promise.resolve().then(() => fn()).then(() => {
    pass++; console.log('  ✓ ' + name); runQueue();
  }).catch((e) => {
    fail++; console.log('  ✗ ' + name + '\n    ' + (e && e.message)); runQueue();
  });
}

function pureOf(src, label) {
  const a = src.indexOf('/* PURE-START */');
  const b = src.indexOf('/* PURE-END */');
  assert.ok(a >= 0 && b > a, label + ' 缺 PURE 标记');
  return src.slice(a, b);
}
function ctxOf(consts) {
  const c = Object.assign({ console: console, URL: URL }, consts || {});
  vm.createContext(c);
  return c;
}

const bgCtx = ctxOf({
  DEFAULT_BASE: 'https://api.deepseek.com',
  DEFAULT_MODEL: 'deepseek-flash',
  RETRY_STATUS: [500, 502, 503, 504, 529],
  STYLE_MARK: '【说话风格·最高优先级】'
});
vm.runInContext(pureOf(background, 'background') +
  '\n globalThis.__bg = { normBase, isRetryableStatus, isDeepSeek, buildBody, withStyleNotes, errMessage };', bgCtx);
const bg = bgCtx.__bg;

const ctCtx = ctxOf({
  STYLE_MARK: '【说话风格·最高优先级】',
  DEFAULT_BASE: 'https://api.deepseek.com',
  DEFAULT_MODEL: 'deepseek-flash'
});
vm.runInContext(pureOf(content, 'content') +
  '\n globalThis.__ct = { norm, styleNotes, systemPrompt, userMessage, fitMaxChars, aiErrorHint, isKnownHost, proxyModeLabel, fabBottom, clamp, matchHost, diagText, shorten, contextSummary, normalizeLimit, mergeStyles, maskKey, exportConfig, parseConfig, desktopFields, desktopSnippet };', ctCtx);
const ct = ctCtx.__ct;

/* ---------------- 1. manifest 与文件清单 ---------------- */
console.log('\n[1] 扩展结构');

t('manifest 是 root 级 MV3，可直接被移动浏览器导入', () => {
  assert.strictEqual(manifest.manifest_version, 3);
  assert.ok(/^\d+\.\d+\.\d+$/.test(manifest.version), '版本必须是语义化三段，且下面按 manifest 动态校验');
  assert.ok(!manifest.options_page, '不应依赖设置页入口');
  assert.ok(!manifest.action, '不应依赖工具栏弹窗');
  assert.strictEqual(manifest.background.service_worker, 'src/background.js');
  assert.ok(manifest.host_permissions.indexOf('https://api.deepseek.com/*') >= 0);
  assert.deepStrictEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.deepStrictEqual(manifest.permissions, ['storage', 'webRequest']);
});

t('v1.2.0 单条 ISOLATED content_script：translate.js 先于 content.js 注入', () => {
  const cs = manifest.content_scripts;
  assert.strictEqual(cs.length, 1, '手机浏览器对 world:MAIN 支持不稳定，必须单条');
  assert.ok(!('world' in cs[0]), '不得再出现 world 字段');
  // v1.2.0：translate.js 排在最前，保证 content.js 执行时 window.XAM_M_TR 已就绪
  assert.deepStrictEqual(cs[0].js, ['src/translate.js', 'src/content.js']);
  assert.deepStrictEqual(cs[0].css, ['src/styles.css', 'src/translate.css']);
  assert.strictEqual(cs[0].run_at, 'document_idle');
  ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*']
    .forEach((p) => assert.ok(cs[0].matches.indexOf(p) >= 0, '缺匹配：' + p));
  ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*']
    .forEach((p) => assert.ok(manifest.host_permissions.indexOf(p) >= 0, '缺站点权限：' + p));
  const war = manifest.web_accessible_resources;
  assert.ok(Array.isArray(war) && war.length === 1);
  assert.deepStrictEqual(war[0].resources, ['src/inject.js', 'proxy/worker.js']);
  assert.ok(war[0].matches.indexOf('https://x.com/*') >= 0);
});

t('manifest 引用的文件与图标全部存在', () => {
  const files = [manifest.background.service_worker, 'src/inject.js', 'src/content.js', 'src/styles.css',
    'proxy/worker.js', manifest.icons['16'], manifest.icons['48'], manifest.icons['128']];
  files.forEach((f) => assert.ok(fs.existsSync(path.join(root, f)), '缺文件：' + f));
});

t('注入探针包：零权限、全站匹配、只显示横幅', () => {
  const pm = JSON.parse(read('probe/manifest.json'));
  const pj = read('probe/probe.js');
  assert.strictEqual(pm.manifest_version, 3);
  assert.deepStrictEqual(pm.content_scripts[0].matches, ['<all_urls>']);
  assert.strictEqual(pm.content_scripts[0].run_at, 'document_idle');
  assert.ok(!pm.permissions && !pm.host_permissions, '探针不该申请任何权限');
  assert.ok(!/fetch\(|XMLHttpRequest|chrome\./.test(pj), '探针不得联网或调用扩展 API');
  assert.ok(pj.indexOf('扩展已注入') >= 0 && pj.indexOf('setInterval') >= 0);
});

/* ---------------- 2. 后台纯函数 ---------------- */
console.log('\n[2] 后台接口逻辑');

t('接口地址规范化与厂商识别', () => {
  assert.strictEqual(bg.normBase('https://api.deepseek.com///'), 'https://api.deepseek.com');
  assert.strictEqual(bg.normBase('  https://proxy.example.com/v1/ '), 'https://proxy.example.com/v1');
  assert.strictEqual(bg.normBase(''), 'https://api.deepseek.com');
  assert.ok(bg.isDeepSeek('https://api.deepseek.com'));
  assert.ok(!bg.isDeepSeek('https://proxy.example.com/v1'));
});

t('请求体按厂商区分思考模式，短回复参数固定', () => {
  const ds = bg.buildBody('deepseek-flash', 'SYS', 'USER', true);
  assert.strictEqual(ds.thinking.type, 'disabled');
  assert.strictEqual(Object.keys(ds.thinking).length, 1);
  assert.strictEqual(ds.temperature, 0.9);
  assert.strictEqual(ds.max_tokens, 400);
  assert.strictEqual(ds.messages[0].content, 'SYS');
  assert.strictEqual(ds.messages[1].content, 'USER');
  const other = bg.buildBody('', 'S', 'U', false);
  assert.ok(!('thinking' in other), '非 DeepSeek 不应带 thinking');
  assert.strictEqual(other.model, 'deepseek-flash');
});

t('风格备注只在需要时注入且不重复', () => {
  const once = bg.withStyleNotes('基础提示', '爱用网络梗', true);
  assert.ok(once.indexOf('【说话风格·最高优先级】') >= 0);
  assert.ok(once.indexOf('爱用网络梗') >= 0);
  assert.strictEqual(bg.withStyleNotes(once, '爱用网络梗', true), once, '重复注入应被挡住');
  assert.strictEqual(bg.withStyleNotes('基础提示', '爱用网络梗', false), '基础提示');
});

t('错误分类把 5xx 与 Key / 余额问题区分开', () => {
  assert.ok(bg.errMessage(500, '', 2).indexOf('与 Key') >= 0);
  assert.ok(bg.errMessage(500, '', 2).indexOf('已自动重试 2 次') >= 0);
  assert.ok(bg.errMessage(401, '', 0).indexOf('Key 无效') >= 0);
  assert.ok(bg.errMessage(402, '', 0).indexOf('余额') >= 0);
  assert.ok(bg.errMessage(429, '', 0).indexOf('频率') >= 0);
  assert.ok(bg.errMessage(0, 'Failed to fetch', 0).indexOf('网络') >= 0);
  assert.deepStrictEqual([500, 502, 503, 504, 529].map(bg.isRetryableStatus), [true, true, true, true, true]);
  assert.ok(!bg.isRetryableStatus(401) && !bg.isRetryableStatus(400));
});

/* ---------------- 3. 内容脚本纯函数 ---------------- */
console.log('\n[3] 提示词与草稿处理');

t('文本规范化去零宽字符与多余空白', () => {
  assert.strictEqual(ct.norm('  a\u200b\u00a0  b\n c '), 'a b c');
  assert.strictEqual(ct.norm(null), '');
});

t('系统提示词含风格，极简回复的字数硬约束放在最后', () => {
  const normal = ct.systemPrompt({ label: '智能匹配', prompt: '自然接话' }, '');
  assert.ok(normal.indexOf('自然接话') >= 0);
  assert.ok(normal.indexOf('长度 1~3 句') >= 0);
  const tight = ct.systemPrompt({ label: '极简回复', prompt: '极短一句', maxChars: 14 }, '偏长句');
  assert.ok(tight.indexOf('【说话风格·最高优先级】') >= 0);
  const markAt = tight.indexOf('【字数硬约束');
  assert.ok(markAt > tight.indexOf('【说话风格·最高优先级】'), '最终校验块必须在风格块之后');
  assert.ok(tight.indexOf('14 个字') >= 0);
});

t('用户消息带推文上下文，换一条时附带避重列表', () => {
  const first = ct.userMessage({ handle: '@alice', text: '今天天气真好' }, []);
  assert.ok(first.indexOf('@alice') >= 0 && first.indexOf('今天天气真好') >= 0);
  const again = ct.userMessage({ handle: '@alice', text: '今天天气真好' }, ['确实不错', '同感']);
  assert.ok(again.indexOf('禁止只做同义改写') >= 0 && again.indexOf('- 确实不错') >= 0);
});

t('字数裁剪按码点切，不截断 emoji', () => {
  const s = ct.fitMaxChars('这是一个非常非常长的回复内容啦', 14);
  assert.ok(Array.from(s).length <= 14);
  assert.ok(ct.fitMaxChars('"确实！"', 14).indexOf('"') < 0, '应去掉包裹引号');
  const emoji = ct.fitMaxChars('😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀', 14);
  assert.strictEqual(Array.from(emoji).length, 14);
});

t('前端错误提示同样不把 500 误报成 Key 问题', () => {
  assert.ok(ct.aiErrorHint({ status: 503, error: 'upstream', retried: 1 }).indexOf('与 Key') >= 0);
  assert.ok(ct.aiErrorHint({ status: 401 }).indexOf('Key 无效') >= 0);
  assert.ok(ct.isKnownHost('https://api.deepseek.com/v1'));
  assert.ok(!ct.isKnownHost('https://my-proxy.example.com/v1'));
});

/* ---------------- 4. 写入铁律与降级 ---------------- */
console.log('\n[4] 写入与降级');

t('paste 仍是唯一首选通道，降级策略只在校验失败后启用', () => {
  const hits = content.match(/dispatchEvent\(new ClipboardEvent\('paste'/g) || [];
  assert.strictEqual(hits.length, 1, 'paste 派发必须且只能有一次');
  assert.ok(content.indexOf('function pasteStrategy') < content.indexOf('function insertTextStrategy'), 'paste 必须排第一');
  assert.ok(content.indexOf('function insertTextStrategy') < content.indexOf('function valueStrategy'), '降级顺序固定');
  assert.ok(!/execCommand\(['"(]?delete/.test(content), '禁止删除类命令');
  assert.ok(content.indexOf('延迟复检') >= 0, '缺 Lexical 回滚复检');
  assert.ok(content.indexOf('只接受了一部分，已停手避免叠加') >= 0, '缺防叠加保护');
  assert.ok(content.indexOf("execCommand('copy')") >= 0, '复制降级仍应保留');
  assert.ok(content.indexOf('data-xam-m-clear') >= 0, '换一条必须走清空桥');
  assert.ok(/navigator\.clipboard\.writeText/.test(content), '缺一键复制');
});

t('MAIN world 桥与 ISOLATED 使用同一组消息标识', () => {
  assert.ok(inject.indexOf('__XAM_M_ED_REQ__') >= 0 && inject.indexOf('__XAM_M_ED_RES__') >= 0);
  assert.ok(content.indexOf('__XAM_M_ED_REQ__') >= 0 && content.indexOf('__XAM_M_ED_RES__') >= 0);
  assert.ok(inject.indexOf('__lexicalEditor') >= 0, '清空必须走编辑器框架自身 API');
});

t('悬浮球常驻可见、避开软键盘、定位不依赖桌面工具栏 DOM', () => {
  // v1.2.0 起 content.js 会在 composer 工具栏挂「中译英」按钮（显式新行为，见下方独立断言），
  // 这里只约束悬浮球自身定位：updateFabPos 附近不得引用 toolBar
  const fabPos = content.indexOf('function updateFabPos');
  assert.ok(fabPos >= 0, '缺悬浮球定位函数');
  const fabSeg = content.slice(fabPos, fabPos + 900);
  assert.ok(fabSeg.indexOf('toolBar') < 0, '悬浮球定位不得依赖桌面工具栏 DOM');
  assert.ok(content.indexOf('isContentEditable') >= 0, '编辑器判定只认 isContentEditable');
  assert.ok(content.indexOf("classList.toggle('xam-m-show'") < 0, '不得再用 display:none 靠检测才显示');
  assert.ok(content.indexOf('bootBridge') >= 0 && content.indexOf('chrome.runtime.getURL') >= 0, 'MAIN 桥改为动态注入');
  assert.ok(content.indexOf('visualViewport') >= 0 && content.indexOf('updateFabPos') >= 0, '缺软键盘避让');
  assert.ok(content.indexOf('setInterval(() => { syncFab(); scheduleTweetScan(); }, 2000)') >= 0, '缺 SPA 守护（含推文扫描）');
  assert.ok(styles.indexOf('.xam-m-fab') >= 0 && styles.indexOf('min-height: 44px') >= 0);
  assert.ok(styles.indexOf('display: flex; /* v1.0.1') >= 0, '球必须默认可见');
  assert.ok(styles.indexOf('.xam-m-fab.xam-m-ready') >= 0 && styles.indexOf('.xam-m-fab.xam-m-idle') >= 0);
  assert.ok(styles.indexOf('prefers-color-scheme: dark') >= 0, '缺深色适配');
});

t('页面内自检覆盖注入/域名/编辑器/MAIN桥/存储/后台', () => {
  assert.ok(content.indexOf('showDiag') >= 0 && content.indexOf('diagText') >= 0);
  assert.ok(content.indexOf("send('xam_m_ping'") >= 0, '自检必须 ping 后台');
  assert.ok(background.indexOf('xam_m_ping') >= 0, '后台必须响应 ping');
  assert.ok(content.indexOf('站点权限') >= 0 && content.indexOf('无痕') >= 0, '帮助里要有排错清单');
  assert.ok(content.indexOf('注入探针') >= 0, '要引导用户用探针二分定位');
  assert.ok(styles.indexOf('.xam-m-diag') >= 0);
});

t('配置完全页面内完成，未依赖设置页或弹窗', () => {
  assert.ok(content.indexOf('showSettings') >= 0 && content.indexOf('xam_m_ai_test') >= 0);
  assert.ok(content.indexOf('chrome.storage.local.set') >= 0);
  assert.ok(!/openOptionsPage/.test(content));
  assert.ok(content.indexOf('自建代理') >= 0, '缺隐私提示');
});

/* ---------------- 5. v1.0.1 兼容逻辑 ---------------- */
console.log('\n[5] 兼容与自检纯函数');

t('软键盘避让：按 visualViewport 抬高悬浮球并设上限', () => {
  assert.strictEqual(ct.fabBottom(1200, 1200, 0), 16, '键盘未弹出时贴底 16px');
  assert.strictEqual(ct.fabBottom(1200, 800, 0), 416, '键盘 400px 时抬到键盘上方');
  assert.strictEqual(ct.fabBottom(1200, 400, 0), 736, '抬升量封顶 60% 屏高');
  assert.strictEqual(ct.fabBottom(1200, 800, 100), 316);
  assert.strictEqual(ct.fabBottom(0, 0, 0), 16, '无 visualViewport 时退回贴底');
});

t('域名匹配覆盖 x.com / twitter.com 及其子域', () => {
  const pats = ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*'];
  ['x.com', 'mobile.x.com', 'twitter.com', 'mobile.twitter.com'].forEach((h) => assert.ok(ct.matchHost(h, pats), h));
  ['example.com', 'notx.com', ''].forEach((h) => assert.ok(!ct.matchHost(h, pats), h));
});

t('自检文本逐项标出成功与异常，便于截图反馈', () => {
  const s = ct.diagText({
    injected: true, href: 'https://x.com/i/status/1', hostMatch: true,
    editor: false, editorCount: 0, bridgeOk: false, bridgeText: '被页面 CSP 拦截',
    storageOk: true, storageText: '读写正常', pingOk: false, pingText: '后台无响应'
  });
  assert.ok(s.indexOf('✅ 内容脚本已注入') >= 0);
  assert.ok(s.indexOf('https://x.com/i/status/1') >= 0);
  assert.ok(s.indexOf('✅ 域名匹配') >= 0);
  assert.ok(s.indexOf('⚠️ 回复框') >= 0);
  assert.ok(s.indexOf('⚠️ MAIN 清空桥') >= 0 && s.indexOf('被页面 CSP 拦截') >= 0);
  assert.ok(s.indexOf('✅ 本地存储') >= 0 && s.indexOf('⚠️ 后台通信') >= 0);
});

/* ---------------- 6. v1.0.2 移动版编辑器识别与填入 ---------------- */
console.log('\n[6] 移动版编辑器识别与填入');

t('编辑器识别放宽到 plaintext-only / textarea / textbox', () => {
  assert.ok(content.indexOf("'[contenteditable]'") >= 0, '不能只查 =true');
  assert.ok(content.indexOf('[contenteditable="true"]') < 0, '旧的窄选择器必须移除');
  assert.ok(content.indexOf('n.isContentEditable') >= 0, '仍以 isContentEditable 为判定');
  assert.ok(content.indexOf("'textarea'") >= 0 && content.indexOf('[role="textbox"]') >= 0);
  assert.ok(content.indexOf('tweetTextarea') >= 0, '要覆盖 X 的 testid');
});

t('textarea 与 contenteditable 统一用 editorText 读取', () => {
  assert.ok(content.indexOf('function editorText') >= 0);
  assert.ok(content.indexOf('n.value') >= 0 && content.indexOf('n.textContent') >= 0);
  assert.ok(!/norm\(ed\.textContent\)/.test(content), '不得再直接读 textContent 判空');
  assert.ok(!/norm\(live\.textContent\)/.test(content), '填入校验必须走 editorText');
});

t('找不到编辑器时先点占位激活，再延迟重试', () => {
  assert.ok(content.indexOf('activateComposer') >= 0);
  assert.ok(content.indexOf('[data-placeholder*="回复"]') >= 0);
  assert.ok(content.indexOf('找不到回复框：请先点一下') >= 0, '失败提示要给出可操作指引');
  assert.ok(content.indexOf('doInsert(late, text, cb)') >= 0);
});

t('自检面板输出候选 DOM 清单，便于截图定位', () => {
  assert.ok(content.indexOf('function editorDump') >= 0);
  assert.ok(content.indexOf('候选 DOM') >= 0 && content.indexOf('editorDump()') >= 0);
  assert.ok(content.indexOf('editorCandidates().length') >= 0);
});

t('三处版本号一致（manifest / 自检 / 后台兜底）', () => {
  assert.ok(content.indexOf("const VERSION = '" + manifest.version + "'") >= 0);
  assert.ok(background.indexOf("return '" + manifest.version + "'") >= 0);
});

/* ---------------- 7. v1.1.0 十项优化 ---------------- */
console.log('\n[7] 隐私 / 准度 / 体验 / 界面 / 分发');

const worker = read('proxy/worker.js');
const store = fs.existsSync(path.join(root, 'STORE.md')) ? read('STORE.md') : '';

t('自建代理 Worker：令牌校验、路径白名单、体积限制、不转发浏览器凭据', () => {
  assert.ok(worker.indexOf('PROXY_TOKEN') >= 0 && worker.indexOf('UPSTREAM_KEY') >= 0);
  assert.ok(worker.indexOf('ALLOWED.test(path)') >= 0, '缺路径白名单');
  assert.ok(worker.indexOf('chat\\/completions|models') >= 0, '只放行 /chat/completions 与 /models');
  assert.ok(worker.indexOf('MAX_BODY') >= 0 && worker.indexOf('请求体过大') >= 0);
  assert.ok(worker.indexOf('const headers = new Headers();') >= 0, '必须重建请求头，不能透传 Cookie / Origin');
  assert.ok(worker.indexOf("request.headers.get('Cookie')") < 0);
  assert.ok(worker.indexOf('export default') >= 0);
});

t('设置页以自建代理为推荐，可一键复制部署代码，自检显示接口模式', () => {
  assert.ok(content.indexOf('showProxyHelp') >= 0 && content.indexOf('getURL(PROXY_FILE)') >= 0);
  assert.ok(content.indexOf('推荐自建代理') >= 0 && content.indexOf('🛡 自建代理代码') >= 0);
  assert.ok(content.indexOf('proxyModeLabel(') >= 0 && content.indexOf("baseF.input.addEventListener('input'") >= 0);
  assert.ok(content.indexOf('真 Key 放云端') >= 0, '缺隐私动机说明');
  assert.ok(content.indexOf('extra: [') >= 0 && content.indexOf("['接口模式'") >= 0);
  assert.ok(ct.proxyModeLabel('https://api.deepseek.com').indexOf('直连') >= 0);
  assert.ok(ct.proxyModeLabel('https://my-proxy.example.com').indexOf('自建代理') >= 0);
  assert.ok(ct.maskKey('sk-abcdefgh') === 'sk-****efgh' && ct.maskKey('') === '（未设置）');
});

t('推文上下文优先锁定回复弹层里的原推，并支持手动覆盖', () => {
  assert.ok(content.indexOf('function pickContext') >= 0);
  assert.ok(content.indexOf('[role="dialog"]') >= 0 && content.indexOf("'#layers'") >= 0);
  assert.ok(content.indexOf("ed.closest('article')") >= 0, '要按回复框所在卡片收窄');
  assert.ok(content.indexOf('页面兜底') >= 0, '必须有全局兜底');
  assert.ok(content.indexOf('手动指定') >= 0 && content.indexOf('put(CTX_KEY, manualCtx)') >= 0);
  assert.ok(content.indexOf('contextSummary(ctx)') >= 0 && content.indexOf("['推文上下文'") >= 0);
  assert.strictEqual(ct.shorten('abcdefg', 3), 'abc…');
  assert.strictEqual(ct.shorten('abc', 40), 'abc');
  const s = ct.contextSummary({ handle: '@alice', text: '今天天气真好', source: '回复弹层' });
  assert.ok(s.indexOf('正在回复 @alice：今天天气真好') >= 0 && s.indexOf('回复弹层') >= 0);
});

t('自检文本支持附加行，旧七项不受影响', () => {
  const s = ct.diagText({
    injected: true, href: 'https://x.com/i/status/1', hostMatch: true,
    editor: true, editorCount: 1, bridgeOk: true, bridgeText: '已注入',
    storageOk: true, storageText: '读写正常', pingOk: true, pingText: '后台正常',
    extra: [['接口模式', true, '自建代理']]
  });
  assert.ok(s.indexOf('✅ 后台通信') >= 0 && s.indexOf('✅ 接口模式：自建代理') >= 0);
});

t('草稿可编辑，复制 / 重试 / 换一条都取改后文本', () => {
  assert.ok(content.indexOf('xam-m-card xam-m-edit') >= 0);
  assert.ok(content.indexOf("ta.addEventListener('change'") >= 0, '编辑后要同步历史');
  assert.ok(content.indexOf('copyText(cur())') >= 0 && content.indexOf('insertDraft(cur()') >= 0);
  assert.ok(content.indexOf("if (v && recent.length)") >= 0);
});

t('换一条清空桥失败自动复制新草稿，不叠加旧内容', () => {
  assert.ok(content.indexOf('const blocked = /已有内容|未覆盖/') >= 0);
  assert.ok(content.indexOf('copyText(text, true)') >= 0, '静默自动复制');
  assert.ok(content.indexOf('新草稿已自动复制') >= 0);
  assert.ok(content.indexOf('已停手避免叠加') >= 0, '防叠加铁律不能丢');
});

t('生成历史持久化到 storage，可一键清空', () => {
  assert.ok(content.indexOf("const HIST_KEY = 'xam_mobile_ai_hist_v1'") >= 0);
  assert.ok(content.indexOf('saveHistory()') >= 0 && content.indexOf('recent.slice(-20)') >= 0);
  assert.ok(content.indexOf('清空历史') >= 0);
  assert.ok(content.indexOf('recent.slice(-3).reverse()') >= 0, '最近 3 条要并列可点');
});

t('后台被回收时只对连接级错误静默重试一次', () => {
  assert.ok(content.indexOf('静默重试') >= 0);
  assert.ok(content.indexOf("n >= 1 || type === 'xam_m_ping'") >= 0, 'ping 不该被拖慢');
  assert.ok(content.indexOf('setTimeout(() => send(type, data, cb, n + 1), 450)') >= 0);
  assert.ok(content.indexOf('后台无响应|接收端不存在') >= 0, '只匹配连接级错误');
});

t('悬浮球可拖动、可缩成小点、位置与软键盘避让并存', () => {
  ['pointerdown', 'pointermove', 'pointerup'].forEach((ev) =>
    assert.ok(content.indexOf("addEventListener('" + ev + "'") >= 0, '缺 ' + ev));
  assert.ok(content.indexOf('setPointerCapture') >= 0 && content.indexOf('suppressClick') >= 0);
  assert.ok(content.indexOf("const POS_KEY") >= 0 && content.indexOf('savePos()') >= 0);
  assert.ok(content.indexOf('xam-m-mini') >= 0 && styles.indexOf('.xam-m-fab.xam-m-mini') >= 0);
  assert.ok(content.indexOf('maxTop') >= 0, '自定义位置仍要躲软键盘');
  assert.strictEqual(ct.clamp(50, 4, 20), 20);
  assert.strictEqual(ct.clamp(-5, 4, 20), 4);
  assert.strictEqual(ct.clamp('abc', 4, 20), 4);
});

t('自定义风格与字数上限可改、可恢复默认', () => {
  assert.ok(content.indexOf("const STYLES_KEY") >= 0 && content.indexOf('showStyleSettings') >= 0);
  assert.ok(content.indexOf('styleList()') >= 0 && content.indexOf('恢复默认') >= 0);
  assert.ok(content.indexOf('normalizeLimit(it.lim.value)') >= 0);
  assert.strictEqual(ct.normalizeLimit(0), 0);
  assert.strictEqual(ct.normalizeLimit('-3'), 0);
  assert.strictEqual(ct.normalizeLimit('25'), 25);
  assert.strictEqual(ct.normalizeLimit('999'), 200);
  const base = [{ label: 'A', prompt: '默认A', maxChars: 14 }, { label: 'B', prompt: '默认B' }];
  const m = ct.mergeStyles(base, { A: { prompt: '自定义A', maxChars: 0 }, B: { prompt: '', maxChars: 30 } });
  assert.strictEqual(m[0].prompt, '自定义A');
  assert.ok(!('maxChars' in m[0]), '0 表示不限制');
  assert.strictEqual(m[1].prompt, '默认B', '空提示词要回退默认');
  assert.strictEqual(m[1].maxChars, 30);
});

t('配置导出默认不含 Key，导入严格校验且错误信息不泄露凭据', () => {
  const cfg = { base: 'https://p.example', key: 'sk-secret', model: 'm', notes: 'n' };
  const s = ct.exportConfig(cfg, { A: { prompt: 'p', maxChars: 12 } }, false);
  assert.ok(s.indexOf('sk-secret') < 0, '默认导出绝不能带 Key');
  assert.ok(s.indexOf('"_xam": 1') >= 0);
  const out = ct.parseConfig(s);
  assert.strictEqual(out.hasKey, false);
  assert.strictEqual(out.base, 'https://p.example');
  assert.strictEqual(out.styles.A.maxChars, 12);
  assert.ok(ct.parseConfig(ct.exportConfig(cfg, {}, true)).hasKey, '勾选后应带 Key');
  assert.throws(() => ct.parseConfig('{}'), /_xam/);
  assert.throws(() => ct.parseConfig('{bad'), /JSON/);
  assert.throws(() => ct.parseConfig(JSON.stringify({ _xam: 1, base: 'ftp://x' })), /http/);
  assert.ok(ct.desktopFields(cfg, false).indexOf('xam_ai_cfg_v1') >= 0);
  assert.ok(ct.desktopFields(cfg, false).indexOf('sk-secret') < 0);
  assert.ok(content.indexOf('showExport') >= 0 && content.indexOf('showImport') >= 0);
  assert.ok(content.indexOf('包含 API Key / 代理令牌') >= 0);
});

t('Edge 上架材料齐备：文案、逐权限说明、隐私政策、远程代码声明', () => {
  assert.ok(store, '缺 STORE.md');
  ['商店文案', '权限逐条说明', '隐私政策正文', '远程代码声明', '提交步骤', '常见拒审点',
    'optional_host_permissions', 'web_accessible_resources', 'Edge Add-ons', 'x-ai-mobile-v1.2.2.zip']
    .forEach((k) => assert.ok(store.indexOf(k) >= 0, 'STORE.md 缺：' + k));
  assert.ok(store.indexOf('不收集、不上传、不共享') >= 0, '缺隐私政策正文');
});

t('已验证的注入与填入链路未被改动', () => {
  assert.strictEqual(manifest.content_scripts.length, 1);
  assert.ok(!('world' in manifest.content_scripts[0]));
  assert.deepStrictEqual(manifest.content_scripts[0].js, ['src/translate.js', 'src/content.js']);
  assert.strictEqual(manifest.content_scripts[0].run_at, 'document_idle');
  assert.ok(content.indexOf('function pasteStrategy') < content.indexOf('function insertTextStrategy'));
  assert.ok(content.indexOf("'[contenteditable]'") >= 0);
  assert.ok(inject.indexOf('__lexicalEditor') >= 0);
});

t('v1.1.1 推文下载按钮：twimg 权限 + DOM 检测 + 内容脚本下载', () => {
  // 站点权限追加 twimg，供 fetch 原图 / 视频
  assert.ok(manifest.host_permissions.indexOf('https://*.twimg.com/*') >= 0, 'manifest 缺 twimg 权限');
  // v1.1.2 被动抓包：webRequest 权限 + 后台监听 video.twimg.com + 内容脚本取回地址
  assert.ok(manifest.permissions.indexOf('webRequest') >= 0, 'manifest 缺 webRequest 权限（被动抓包用）');
  assert.ok(background.indexOf('onResponseStarted') >= 0 && background.indexOf('video\\.twimg\\.com') >= 0, '后台缺 video.twimg.com 被动监听');
  assert.ok(background.indexOf('xam_m_video_list') >= 0, '后台缺视频地址回传消息处理');
  assert.ok(content.indexOf('askVideoUrls') >= 0 && content.indexOf("type: 'xam_m_video_list'") >= 0, '内容脚本缺向后台取视频地址');
  // 核心函数齐全（dlMedia 更名为 dlCollect，增强视频直链提取 + 流媒体识别）
  ['scheduleTweetScan', 'dlDecorate', 'dlDownload', 'dlCollect', 'dlHasMedia', 'dlTweetId', 'dlSave', 'dlSanitize']
    .forEach((fn) => assert.ok(content.indexOf('function ' + fn) >= 0, '缺函数：' + fn));
  // 不依赖 chrome.downloads（安卓 WebView 系不一定暴露）；twimg 已入 host_permissions
  assert.ok(content.indexOf('不依赖 chrome.downloads') >= 0, '缺不使用 chrome.downloads 的说明');
  assert.ok(content.indexOf('a.download = filename') >= 0, '缺 Blob → a[download] 下载链路');
  // 按钮挂到动作栏、含开关
  assert.ok(content.indexOf("'xam-m-dl'") >= 0, '缺下载按钮 class');
  assert.ok(content.indexOf('DL_KEY') >= 0 && content.indexOf('⬇ 推文下载按钮') >= 0, '缺下载开关');
  // 仅在开启且推文含媒体时挂按钮（虚拟列表复用节点要先清残留）
  const dec = content.slice(content.indexOf('function dlDecorate'));
  assert.ok(dec.indexOf('if (!dlEnabled)') >= 0, '缺开关判断');
  assert.ok(dec.indexOf('if (!dlHasMedia(art))') >= 0, '缺媒体判断');
  // 图片转原图（name=orig）
  assert.ok(content.indexOf('name=orig') >= 0, '缺图片原图化');
  // 视频修复：扫描整段 article 找 video.twimg.com 直链 + 后台被动抓包，取不到时给诚实提示而非「没有可下载」
  const col = content.slice(content.indexOf('function dlCollect'));
  assert.ok(col.indexOf('video\\.twimg\\.com') >= 0, '缺 video.twimg.com 直链扫描');
  assert.ok(col.indexOf('isStream') >= 0 && col.indexOf('hasVideo') >= 0, '缺流媒体 / 视频存在标记');
  // v1.1.2 被动抓包：DOM 没直链时问后台；含视频但只有 m3u8 流 → 复制到剪贴板或诚实说明，不再误报「没有可下载」
  assert.ok(content.indexOf('askVideoUrls') >= 0 && content.indexOf('xam_m_video_list') >= 0, '缺向后台取视频地址');
  assert.ok(content.indexOf('已复制视频流地址（m3u8）到剪贴板') >= 0 || content.indexOf('已找到视频流（m3u8）') >= 0, '缺 m3u8 流地址的诚实处理');
  assert.ok(content.indexOf('该推文含视频，但当前没能取到可下载地址') >= 0, '缺「含视频但取不到地址」的诚实提示');
  assert.ok(content.indexOf('（视频为流媒体暂不支持）') >= 0, '缺完成时的流媒体说明');
  // v1.1.3 真机修复：fMP4 切片（1.mp4 / init.mp4 / _seg）不能当视频落盘——地址筛 + 体积校验双保险
  ['dlLooksLikeFileUrl'].forEach((fn) => assert.ok(content.indexOf('function ' + fn) >= 0, '缺函数：' + fn));
  const look = content.slice(content.indexOf('function dlLooksLikeFileUrl'));
  assert.ok(look.indexOf('init\\.mp4') >= 0 && look.indexOf('\\d+\\.mp4') >= 0 && look.indexOf('m4s') >= 0, '切片地址筛选不完整');
  assert.ok(content.indexOf('疑似切片或播放列表') >= 0, 'dlSave 缺体积校验提示');
  assert.ok(content.indexOf('50 * 1024') >= 0, '视频下载缺 ≥50KB 体积校验');
  assert.ok(content.indexOf('视频是流媒体，已复制 m3u8 地址到剪贴板') >= 0, '视频校验失败后缺 m3u8 剪贴板兜底');
});

/* ---------------- 8. 自查补丁 ---------------- */
console.log('\n[8] 自查补丁');

t('代理模式下仍能关闭 DeepSeek 思考（按模型名判定）', () => {
  assert.ok(background.indexOf('isDeepSeek(base) || !!p.disableThinking') >= 0);
  assert.ok(content.indexOf("disableThinking: /deepseek/i.test") >= 0);
  assert.strictEqual(bg.buildBody('deepseek-flash', 'S', 'U', true).thinking.type, 'disabled');
});

t('桌面端一键脚本语法正确，默认不带 Key 且保留桌面端原配置', () => {
  const cfg = { base: 'https://p.example', key: 'sk-secret', model: 'deepseek-flash', notes: 'n' };
  const s = ct.desktopSnippet(cfg, false);
  assert.doesNotThrow(() => new Function(s), '生成的代码必须能被解析');
  assert.ok(s.indexOf('xam_ai_cfg_v1') >= 0 && s.indexOf('Object.assign') >= 0);
  assert.ok(s.indexOf('sk-secret') < 0);
  assert.ok(ct.desktopSnippet(cfg, true).indexOf('sk-secret') >= 0);
  assert.ok(content.indexOf('桌面端一键脚本') >= 0);
});

t('storage 写入检查 lastError，自检候选 DOM 排除扩展自己的输入框', () => {
  assert.ok(content.indexOf('chrome.runtime.lastError') >= 0);
  assert.ok(content.indexOf("filter((n) => !n.closest('.xam-m-panel'))") >= 0,
    '草稿/设置面板里的 textarea 不能混进候选 DOM 清单');
});

t('无 Key 时仍能从主面板进入工具页导入配置（新手机场景）', () => {
  assert.ok(content.indexOf('🧰 工具（导入配置）') >= 0);
  assert.ok(content.indexOf('还没填 API Key / 代理令牌') >= 0);
});

/* ============ v1.2.0 翻译功能（与桌面版 v1.9.56~.61 同源同口径） ============ */

t('v1.2.0 translate.js：双通道引擎 + 自扫描 + 对外导出 XAM_M_TR', () => {
  // 引擎：Chrome 本地 Translator 优先（availability 五态），回退 AI（后台 xam_m_ai）
  assert.ok(translateJs.indexOf('availability()') >= 0, '缺本地翻译可用性探测');
  assert.ok(translateJs.indexOf("XAM_M_TR.translateText = translateText") >= 0, '缺对外引擎导出');
  assert.ok(translateJs.indexOf("XAM_M_TR.trSettings") >= 0, '缺设置只读导出');
  assert.ok(translateJs.indexOf("window.XAM_M_TR = window.XAM_M_TR || {}") >= 0, '必须逐属性挂载，不得整体覆盖 window');
  // 自扫描：MutationObserver + 轮询兜底，trEnabled 关闭时不出手
  assert.ok(translateJs.indexOf('new MutationObserver') >= 0 && translateJs.indexOf('setInterval') >= 0, '缺自扫描调度');
  assert.ok(translateJs.indexOf('trEnabled === false') >= 0, '关闭开关时必须停止扫描');
  // 推文 + bio 两处挂载，缓存 LRU
  assert.ok(translateJs.indexOf('ensureWrap') >= 0 && translateJs.indexOf('ensureBioWrap') >= 0);
  assert.ok(translateJs.indexOf("TR_KEY = 'xam_mobile_ai_tr_v1'") >= 0, '设置 storage key 与 content.js 必须一致');
  assert.ok(translateJs.indexOf('bio:') >= 0, 'bio 缓存 key 缺前缀');
  // AI 回退走后台消息（手机上 Chrome Translator API 不可用时唯一的通道）
  assert.ok(translateJs.indexOf('xam_m_ai') >= 0, '缺 AI 回退消息通道');
});

t('v1.2.0 输入框「中译英」：挂在发送按钮左侧，写回复用 doInsert 单通道', () => {
  assert.ok(content.indexOf('function decorateA2eBar') >= 0, '缺工具栏挂载函数');
  assert.ok(content.indexOf('div[data-testid="toolBar"]') >= 0, '缺 composer 工具栏选择器');
  assert.ok(content.indexOf('tweetButton') >= 0, '必须以发送按钮为锚点插入');
  assert.ok(content.indexOf('function a2eRun') >= 0, '缺执行函数');
  // 中文早退 + 原文剪贴板兜底 + 编辑中不覆盖
  assert.ok(content.indexOf('[\\u3400-\\u9fff]') >= 0, '缺「无中文不发请求」判定');
  assert.ok(content.indexOf('navigator.clipboard.writeText(src)') >= 0, '替换前必须把原文写入剪贴板');
  assert.ok(content.indexOf('未自动替换') >= 0 && content.indexOf('复制到剪贴板') >= 0, '缺内容变动让路逻辑');
  assert.ok(content.indexOf('doInsert(live, out') >= 0, '写回必须复用 doInsert 单通道');
  // 开关真源在 translate.js，content.js 只读
  assert.ok(content.indexOf('trReplyWanted') >= 0 && content.indexOf('trSettings()') >= 0);
  // busy 态防重入
  assert.ok(content.indexOf('a2eRunning') >= 0, '缺防重入锁');
});

t('v1.2.0 翻译设置面板：工具页入口 + 开关写回同一 storage key', () => {
  assert.ok(content.indexOf('🌐 推文/bio「译」') >= 0, '工具页缺翻译开关入口');
  assert.ok(content.indexOf('中译英') >= 0 && content.indexOf('trReplyBtn') >= 0, '缺「中译英」开关');
  assert.ok(content.indexOf("'xam_mobile_ai_tr_v1'") >= 0, 'content.js 必须引用同一个 TR_KEY');
  assert.ok(translateCss.indexOf('.xam-tr-wrap') >= 0, 'translate.css 缺双语块样式');
  assert.ok(manifest.content_scripts[0].css.indexOf('src/translate.css') >= 0, 'manifest 未引入 translate.css');
});

/* ============ v1.2.1 译文缓存原文一致性校验（与桌面版 v1.9.63 同源） ============ */

t('v1.2.2 版本与商店材料：manifest / 内容脚本 VERSION / 后台兜底 / 包名', () => {
  assert.strictEqual(manifest.version, '1.2.2');
  assert.ok(content.indexOf("const VERSION = '1.2.2'") >= 0, 'content.js VERSION 未同步');
  assert.ok(background.indexOf("return '1.2.2'") >= 0, 'background 兜底版本未同步');
  assert.ok(store.indexOf('x-ai-mobile-v1.2.2.zip') >= 0, 'STORE 包名未同步');
  assert.ok(store.indexOf('译文缓存原文校验（v1.2.1）') >= 0, 'STORE 缺修复说明');
});

t('v1.2.2 缓存命中校验原文：四个函数 + 三处命中 + 扫描零 reflow', () => {
  ['function normSrc(', 'function cacheInvalidate(', 'function cacheHit(', 'function reconcileWrap(']
    .forEach((sig) => assert.ok(translateJs.indexOf(sig) >= 0, '缺 ' + sig));
  assert.strictEqual((translateJs.match(/const cached = cacheHit\(/g) || []).length, 3,
    'doTranslate / ensureWrap / ensureBioWrap 三处都要校验');
  assert.ok(translateJs.indexOf('const cached = memCache.get(') < 0, '仍有不校验原文的裸命中');
  assert.ok(translateJs.indexOf('const cheapText = textEl.textContent') >= 0, '缺推文廉价原文');
  assert.ok(translateJs.indexOf('const cheapText = el.textContent') >= 0, '缺 bio 廉价原文');
  assert.ok(translateJs.indexOf('cacheHit(key, text, true)') >= 0, '点击必须用精确原文校验');
  assert.ok(translateJs.indexOf("cacheInvalidate(id + '|' + target)") >= 0, '重译必须删缓存并写盘');
  assert.ok(translateJs.indexOf('cacheDirty = true;') >= 0, '失效必须触发写盘');
});

t('v1.2.2 已挂译文块自愈：bio 改内容自动收起，缓存结构不变', () => {
  assert.strictEqual((translateJs.match(/reconcileWrap\(existing, cheapText\)/g) || []).length, 2);
  assert.ok(translateJs.indexOf('src: text.slice(0, 400)') >= 0, '缓存记录仍要存原文');
  assert.ok(translateJs.indexOf('window.XAM_M_TR = window.XAM_M_TR || {}') >= 0, '逐属性挂载不能破');
  assert.strictEqual(manifest.content_scripts.length, 1, '仍须单条 ISOLATED');
});
