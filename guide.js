/* ============================================================
   共享「读数解读」渲染器（guide.js）
   ------------------------------------------------------------
   供 stock / picker / paper / dragon / fundamental 等模块复用，
   与 app.js 的 readGuide 输出同一套 DOM 结构与 .read-guide 样式：
     数值 → 它是什么（口径 / 含义）→ 判定标签 + 一句话结论
   调用：EB_GUIDE.setGuide('容器id', [{ k, m, c, v }], 可选副标题)
         v = EB_GUIDE.pill('yes'|'wait'|'no'|'mid', '标签文字')
   ============================================================ */
(function () {
  'use strict';

  function readGuide(items, subtitle) {
    var h = '<div class="read-guide"><div class="rg-title">读数解读' +
      '<span>' + (subtitle || '图上每个数字是什么意思 · 直接告诉你适不适合买') + '</span></div><div class="rg-grid">';
    (items || []).forEach(function (it) {
      h += '<div class="rg-item"><div class="rg-k">' + it.k + '</div>' +
        '<div class="rg-m">' + it.m + '</div>' +
        (it.c ? '<div class="rg-c"><em class="rg-tag">结论</em>' +
          (it.v ? '<em class="rg-v ' + it.v.k + '">' + it.v.v + '</em>' : '') + it.c + '</div>' : '') + '</div>';
    });
    return h + '</div></div>';
  }

  function setGuide(id, items, subtitle) {
    var el = document.getElementById(id);
    if (el) el.innerHTML = readGuide(items, subtitle);
  }

  function pill(k, v) { return { k: k, v: v }; }

  window.EB_GUIDE = { readGuide: readGuide, setGuide: setGuide, pill: pill };
})();
