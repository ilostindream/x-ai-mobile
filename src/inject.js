'use strict';
/* X助手 · 手机 AI 评论 —— MAIN world 桥
 * 唯一职责：换一条时把 X 的 Lexical 受控编辑器清空。
 * 隔离世界读不到页面挂在 DOM 上的 __lexicalEditor，所以由页面上下文代劳。
 * 首次生成（回复框为空）完全不需要这个桥；桥缺失时自动降级为「复制草稿」。
 */
(function () {
  const REQ = '__XAM_M_ED_REQ__';
  const RES = '__XAM_M_ED_RES__';

  function lexicalEditorOf(el) {
    try {
      const cand = [];
      let n = el;
      for (let i = 0; i < 8 && n; i++) { cand.push(n); n = n.parentElement; }
      const roots = document.querySelectorAll('[contenteditable],textarea,[role="textbox"]');
      for (let i = 0; i < roots.length; i++) {
        if (roots[i] === el || roots[i].contains(el)) cand.push(roots[i]);
      }
      for (let i = 0; i < cand.length; i++) {
        const ed = cand[i] && cand[i].__lexicalEditor;
        if (ed && typeof ed.update === 'function' && typeof ed.getEditorState === 'function') return ed;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function clearWithLexical(el) {
    const editor = lexicalEditorOf(el);
    if (!editor) return false;
    const st = editor.getEditorState();
    const map = st && (st._nodeMap || (st._nodes && st._nodes._nodeMap));
    if (!map || typeof map.get !== 'function' || !map.get('root')) return false;
    editor.update(() => {
      const liveState = editor.getEditorState();
      const liveMap = liveState && (liveState._nodeMap || (liveState._nodes && liveState._nodes._nodeMap));
      const root = liveMap && liveMap.get('root');
      if (!root) return;
      let touched = false;
      if (typeof root.getChildren === 'function') {
        const kids = root.getChildren();
        for (let i = 0; i < kids.length; i++) {
          const k = kids[i];
          try {
            if (typeof k.clear === 'function') { k.clear(); touched = true; }
            else if (typeof k.setTextContent === 'function') { k.setTextContent(''); touched = true; }
          } catch (e) { /* ignore */ }
        }
      }
      if (!touched && typeof root.clear === 'function') root.clear();
    }, { discrete: true });
    return true;
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== REQ || d.type !== 'clear') return;
    const el = document.querySelector('[data-xam-m-clear="1"]');
    let ok = false;
    try { ok = !!el && clearWithLexical(el); } catch (e) { ok = false; }
    try { window.postMessage({ source: RES, reqId: d.reqId, ok: ok }, '*'); } catch (e) { /* ignore */ }
  });
})();
