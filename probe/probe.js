'use strict';
/* 极简注入探针：不申请任何权限、不联网、不读写数据。
 * 只要页面顶部出现绿色横幅，就说明这个浏览器允许内容脚本注入；
 * 横幅不出现 = 浏览器侧问题（站点权限 / 无痕 / 未刷新 / 实验性扩展失效），
 * 与 X助手 的代码无关。 */
(function () {
  var ID = 'xam-probe-banner';
  function show() {
    if (document.getElementById(ID)) return;
    var d = document.createElement('div');
    d.id = ID;
    d.textContent = '✅ 扩展已注入 · ' + location.hostname + ' · 内容脚本正常（排错后可删掉本探针）';
    d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
      'box-sizing:border-box;padding:9px 12px;background:#00ba7c;color:#fff;' +
      'font:700 13px/1.5 -apple-system,Roboto,sans-serif;text-align:center;' +
      'pointer-events:none;text-shadow:0 1px 1px rgba(0,0,0,.25);';
    (document.body || document.documentElement).appendChild(d);
  }
  show();
  // SPA 换 DOM 后重新挂回，保证用户一定能看到
  setInterval(show, 1500);
})();
