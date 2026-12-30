// 文章代码块自动加「复制」按钮（零外部依赖）
(function () {
  document.querySelectorAll('.content pre').forEach(function (pre) {
    if (pre.parentElement && pre.parentElement.classList.contains('pre-copy-wrap')) return;
    var wrap = document.createElement('div');
    wrap.className = 'pre-copy-wrap';
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    var bar = document.createElement('div');
    bar.className = 'pre-bar';
    bar.textContent = '终端 / 代码';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copyBtn';
    btn.textContent = '复制';
    bar.appendChild(btn);
    wrap.insertBefore(bar, pre);
    btn.onclick = function () {
      var code = pre.querySelector('code') ? pre.querySelector('code').innerText : pre.innerText;
      var done = function () { btn.textContent = '已复制'; setTimeout(function () { btn.textContent = '复制'; }, 1600); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(done, function () { fallback(code, done); });
      } else fallback(code, done);
    };
    pre.appendChild(btn);
  });
  function fallback(text, done) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) {}
    document.body.removeChild(ta);
  }
})();
