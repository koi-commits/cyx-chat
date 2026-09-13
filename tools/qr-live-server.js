// 临时代客：把 LLBot 的 login-qrcode.png 以「永远最新」的方式显示在浏览器里。
//
// 背景：LLBot 每次刷新二维码，旧码立即失效，单张有效期约 2 分钟。人工流程是
//   「拷到 Downloads → 双击打开 → 拿手机扫」，光这一步就能吃掉大半个窗口，
//   两次都扫到过期码。这里起一个本地小页面，每 3 秒重取一次磁盘上的最新码，
//   页面开着不动，一出新码就是最新的，随手就扫。
//
// 只读文件：09-11 的坑是「用看图程序打开原图 → 排他锁 → LLBot 再也写不出码」，
//   本服务只 readFile（共享读，不加排他锁），不会卡住 LLBot。
//
// 用法：node tools/qr-live-server.js   →  浏览器开 http://127.0.0.1:8899
//   用完直接杀进程即可，不改 LLBot 任何状态。

const http = require('http');
const fs = require('fs');

const QR = process.env.QR_PATH || 'D:/LLBot/bin/llbot/data/temp/login-qrcode.png';
const PORT = Number(process.env.QR_PORT) || 8899;

const PAGE = `<!doctype html><html lang="zh"><meta charset="utf-8">
<title>cyx 扫码 · 实时</title>
<body style="margin:0;background:#111;color:#eaeaea;font:16px system-ui;
             display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh">
  <div id="meta" style="margin-bottom:14px;color:#9a9a9a">载入中…</div>
  <div id="verdict" style="font-size:34px;font-weight:700;margin-bottom:12px;color:#7a7a7a">
    等着…
  </div>
  <img id="q" alt="二维码" style="width:min(56vh,64vw);image-rendering:pixelated;
       background:#fff;padding:14px;border-radius:10px">
  <div id="bar" style="margin-top:12px;width:min(56vh,64vw);height:8px;background:#333;border-radius:4px;overflow:hidden">
    <div id="fill" style="height:100%;width:0;background:#7ee787;transition:width .3s linear"></div>
  </div>
  <div style="margin-top:16px;color:#7a7a7a;font-size:14px;text-align:center;max-width:70ch">
    每 3 秒自动取最新码 · 绿色「现在扫」= 这码刚出，扫它最稳<br>
    手机须已登录 cyx(3981196346) 再来扫 · 码的寿命约 2 分钟（条走完就等下一个）
  </div>
<script>
  var q = document.getElementById('q'), m = document.getElementById('meta'),
      v = document.getElementById('verdict'), f = document.getElementById('fill');
  function tick() {
    q.src = '/qr.png?t=' + Date.now();
    fetch('/meta').then(function (r) { return r.json(); }).then(function (d) {
      if (d.ageS < 0) {
        m.textContent = ''; v.textContent = '还没有码'; v.style.color = '#f0883e';
        f.style.width = '0'; return;
      }
      m.textContent = '码生成于 ' + d.mtime + '（' + d.ageS + ' 秒前）';
      if (d.ageS <= 20) {
        v.textContent = '✅ 现在扫'; v.style.color = '#7ee787';
      } else if (d.ageS <= 75) {
        v.textContent = '可以扫（' + d.ageS + ' 秒）'; v.style.color = '#e3b341';
      } else {
        v.textContent = '这码偏旧了，等下一个再扫'; v.style.color = '#f0883e';
      }
      var pct = Math.max(0, Math.min(100, 100 - d.ageS / 120 * 100));
      f.style.width = pct + '%';
      f.style.background = d.ageS <= 20 ? '#7ee787' : (d.ageS <= 75 ? '#e3b341' : '#f0883e');
    }).catch(function () { m.textContent = '取码状态失败'; });
  }
  tick();
  setInterval(tick, 3000);
</script></body></html>`;

http.createServer((req, res) => {
  if (req.url.startsWith('/qr.png')) {
    fs.readFile(QR, (e, buf) => {
      if (e) { res.writeHead(404); return res.end('no qr'); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
    return;
  }
  if (req.url.startsWith('/meta')) {
    fs.stat(QR, (e, s) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      if (e) return res.end(JSON.stringify({ ageS: -1, mtime: '' }));
      res.end(JSON.stringify({
        ageS: Math.round((Date.now() - s.mtimeMs) / 1000),
        mtime: s.mtime.toLocaleTimeString('zh-CN', { hour12: false }),
      }));
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(PAGE);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[qr-live] http://127.0.0.1:${PORT}  (源: ${QR})`);
});
