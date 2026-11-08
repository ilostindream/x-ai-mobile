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
  '\n globalThis.__ct = { norm, styleNotes, systemPrompt, userMessage, fitMaxChars, aiErrorHint, isKnownHost };', ctCtx);
const ct = ctCtx.__ct;

/* ---------------- 1. manifest 与文件清单 ---------------- */
console.log('\n[1] 扩展结构');

t('manifest 是 root 级 MV3，可直接被移动浏览器导入', () => {
  assert.strictEqual(manifest.manifest_version, 3);
  assert.strictEqual(manifest.version, '1.0.0');
  assert.ok(!manifest.options_page, '不应依赖设置页入口');
  assert.ok(!manifest.action, '不应依赖工具栏弹窗');
  assert.strictEqual(manifest.background.service_worker, 'src/background.js');
  assert.ok(Array.isArray(manifest.host_permissions) && manifest.host_permissions.indexOf('https://api.deepseek.com/*') >= 0);
  assert.deepStrictEqual(manifest.optional_host_permissions, ['https://*/*']);
  assert.deepStrictEqual(manifest.permissions, ['storage']);
});

t('两段 content_scripts：MAIN 清空桥 + ISOLATED 业务逻辑与样式', () => {
  const cs = manifest.content_scripts;
  assert.strictEqual(cs.length, 2);
  assert.strictEqual(cs[0].world, 'MAIN');
  assert.deepStrictEqual(cs[0].js, ['src/inject.js']);
  assert.strictEqual(cs[1].world, 'ISOLATED');
  assert.deepStrictEqual(cs[1].js, ['src/content.js']);
  assert.deepStrictEqual(cs[1].css, ['src/styles.css']);
  assert.strictEqual(cs[0].run_at, 'document_start');
  assert.ok(cs[0].matches.indexOf('https://x.com/*') >= 0);
});

t('manifest 引用的文件与图标全部存在', () => {
  const files = [manifest.background.service_worker, 'src/inject.js', 'src/content.js', 'src/styles.css',
    manifest.icons['16'], manifest.icons['48'], manifest.icons['128']];
  files.forEach((f) => assert.ok(fs.existsSync(path.join(root, f)), '缺文件：' + f));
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

t('只派发一次 paste，绝不直接改受控编辑器 DOM', () => {
  const hits = content.match(/dispatchEvent\(new ClipboardEvent\('paste'/g) || [];
  assert.strictEqual(hits.length, 1, 'paste 派发必须且只能有一次');
  assert.ok(!/execCommand\(['"(]?insertText|execCommand\(['"(]?delete/.test(content), '禁止直接改编辑器 DOM');
  assert.ok(content.indexOf('execCommand(\'copy\')') >= 0, '复制降级仍应保留');
  assert.ok(content.indexOf('data-xam-m-clear') >= 0, '换一条必须走清空桥');
  assert.ok(/navigator\.clipboard\.writeText/.test(content), '缺一键复制');
});

t('MAIN world 桥与 ISOLATED 使用同一组消息标识', () => {
  assert.ok(inject.indexOf('__XAM_M_ED_REQ__') >= 0 && inject.indexOf('__XAM_M_ED_RES__') >= 0);
  assert.ok(content.indexOf('__XAM_M_ED_REQ__') >= 0 && content.indexOf('__XAM_M_ED_RES__') >= 0);
  assert.ok(inject.indexOf('__lexicalEditor') >= 0, '清空必须走编辑器框架自身 API');
});

t('悬浮球不依赖桌面工具栏 DOM，样式为触控尺寸', () => {
  assert.ok(!content.includes('data-testid="toolBar"'), '不应绑定桌面工具栏锚点');
  assert.ok(content.indexOf('isContentEditable') >= 0, '编辑器判定只认 isContentEditable');
  assert.ok(styles.indexOf('.xam-m-fab') >= 0 && styles.indexOf('min-height: 44px') >= 0);
  assert.ok(styles.indexOf('prefers-color-scheme: dark') >= 0, '缺深色适配');
});

t('配置完全页面内完成，未依赖设置页或弹窗', () => {
  assert.ok(content.indexOf('showSettings') >= 0 && content.indexOf('xam_m_ai_test') >= 0);
  assert.ok(content.indexOf('chrome.storage.local.set') >= 0);
  assert.ok(!/openOptionsPage|chrome\.runtime\.getURL/.test(content));
  assert.ok(content.indexOf('自建代理') >= 0, '缺隐私提示');
});
