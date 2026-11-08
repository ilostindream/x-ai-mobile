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

const ctCtx = ctxOf({ STYLE_MARK: '【说话风格·最高优先级】' });
vm.runInContext(pureOf(content, 'content') +
  '\n globalThis.__ct = { norm, styleNotes, systemPrompt, userMessage, fitMaxChars, aiErrorHint, isKnownHost, fabBottom, matchHost, diagText };', ctCtx);
const ct = ctCtx.__ct;

/* ---------------- 1. manifest 与文件清单 ---------------- */
console.log('\n[1] 扩展结构');

t('manifest 是 root 级 MV3，可直接被移动浏览器导入', () => {
  assert.strictEqual(manifest.manifest_version, 3);
  assert.strictEqual(manifest.version, '1.0.2');
  assert.ok(!manifest.options_page, '不应依赖设置页入口');
  assert.ok(!manifest.action, '不应依赖工具栏弹窗');
  assert.strictEqual(manifest.background.service_worker, 'src/background.js');
  assert.ok(manifest.host_permissions.indexOf('https://api.deepseek.com/*') >= 0);
  assert.deepStrictEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.deepStrictEqual(manifest.permissions, ['storage']);
});

t('v1.0.1 单条 ISOLATED content_script：不再声明 world:MAIN', () => {
  const cs = manifest.content_scripts;
  assert.strictEqual(cs.length, 1, '手机浏览器对 world:MAIN 支持不稳定，必须单条');
  assert.ok(!('world' in cs[0]), '不得再出现 world 字段');
  assert.deepStrictEqual(cs[0].js, ['src/content.js']);
  assert.deepStrictEqual(cs[0].css, ['src/styles.css']);
  assert.strictEqual(cs[0].run_at, 'document_idle');
  ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*']
    .forEach((p) => assert.ok(cs[0].matches.indexOf(p) >= 0, '缺匹配：' + p));
  ['https://x.com/*', 'https://*.x.com/*', 'https://twitter.com/*', 'https://*.twitter.com/*']
    .forEach((p) => assert.ok(manifest.host_permissions.indexOf(p) >= 0, '缺站点权限：' + p));
  const war = manifest.web_accessible_resources;
  assert.ok(Array.isArray(war) && war.length === 1);
  assert.deepStrictEqual(war[0].resources, ['src/inject.js']);
  assert.ok(war[0].matches.indexOf('https://x.com/*') >= 0);
});

t('manifest 引用的文件与图标全部存在', () => {
  const files = [manifest.background.service_worker, 'src/inject.js', 'src/content.js', 'src/styles.css',
    manifest.icons['16'], manifest.icons['48'], manifest.icons['128']];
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

t('悬浮球常驻可见、避开软键盘、不依赖桌面工具栏 DOM', () => {
  assert.ok(!content.includes('data-testid="toolBar"'), '不应绑定桌面工具栏锚点');
  assert.ok(content.indexOf('isContentEditable') >= 0, '编辑器判定只认 isContentEditable');
  assert.ok(content.indexOf("classList.toggle('xam-m-show'") < 0, '不得再用 display:none 靠检测才显示');
  assert.ok(content.indexOf('bootBridge') >= 0 && content.indexOf('chrome.runtime.getURL') >= 0, 'MAIN 桥改为动态注入');
  assert.ok(content.indexOf('visualViewport') >= 0 && content.indexOf('updateFabPos') >= 0, '缺软键盘避让');
  assert.ok(content.indexOf('setInterval(() => { syncFab(); }, 2000)') >= 0, '缺 SPA 守护');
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
  assert.ok(content.indexOf("const VERSION = '1.0.2'") >= 0);
  assert.ok(background.indexOf("return '1.0.2'") >= 0);
});
