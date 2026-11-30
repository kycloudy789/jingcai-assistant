/**
 * 初始化失败兜底。
 * 独立成文件（而不是内联 <script>）是为了让 CSP 能设成 script-src 'self'，
 * 不允许任何内联脚本执行——这是在纯前端环境里保护 API Key 最基本的措施。
 */
(function () {
  window.addEventListener('error', function (e) {
    var el = document.getElementById('app');
    if (el && !el.dataset.ready) {
      var msg = String((e && (e.message || e.error)) || '未知错误');
      el.innerHTML =
        '<div class="card"><strong>页面初始化失败</strong><p class="muted small">' +
        msg.replace(/[<>&]/g, function (c) {
          return { '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c];
        }) +
        '</p><p class="muted small">若是首次打开，请确认浏览器允许本地存储（无痕模式可能禁用 IndexedDB）。</p></div>';
    }
  });
})();
