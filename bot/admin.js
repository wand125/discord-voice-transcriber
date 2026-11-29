// 管理画面（認証なし。既定は 127.0.0.1 で待ち受け、手元の端末か VPN 内からだけ見る想定の軽量HTTPサーバー）
// 依存を増やさないため Node 標準の http のみで実装する。
// bot と同一プロセスで動かす＝録音中セッションの生存状態をそのまま見せられる。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REC_DIR = path.resolve(__dirname, process.env.RECORDINGS_DIR || 'recordings');
// 管理画面の /log で末尾を表示するファイル（常駐設定で標準出力を書き出す先と揃える）
const LOG_FILE = path.resolve(__dirname, process.env.BOT_LOG_FILE || 'bot.log');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const fmtBytes = (n) => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
};

const fmtDur = (sec) => {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};

// recordings/ を読んでセッション一覧を作る（新しい順）
function listSessions() {
  let dirs = [];
  try { dirs = fs.readdirSync(REC_DIR).filter((d) => fs.statSync(path.join(REC_DIR, d)).isDirectory()); }
  catch { return []; }
  return dirs.map((d) => {
    const dir = path.join(REC_DIR, d);
    let info = {};
    try { info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8')); } catch {}
    const files = (() => { try { return fs.readdirSync(dir); } catch { return []; } })();
    const flacs = files.filter((f) => f.endsWith('.flac'));
    const size = flacs.reduce((a, f) => { try { return a + fs.statSync(path.join(dir, f)).size; } catch { return a; } }, 0);
    return {
      id: d,
      guild: info.guild, channel: info.channel,
      startedAt: info.startedAt, durationMin: info.durationMin,
      participants: info.participants || [],
      pending: !!info.pending,
      hasTranscript: files.includes('transcript.md'),
      flacs, size,
      mtime: (() => { try { return fs.statSync(dir).mtimeMs; } catch { return 0; } })(),
    };
  }).sort((a, b) => b.mtime - a.mtime);
}

const PAGE_CSS = `
:root{--bg:#0f1115;--card:#171a21;--fg:#e6e8ec;--mut:#8b93a3;--line:#242938;--ok:#3fb950;--warn:#d29922;--err:#f85149;--acc:#4c8dff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
.wrap{max-width:1100px;margin:0 auto;padding:24px 20px 60px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 10px;color:var(--mut);font-weight:600}
.sub{color:var(--mut);font-size:13px;margin-bottom:20px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.card .k{color:var(--mut);font-size:12px}
.card .v{font-size:17px;font-weight:600;margin-top:3px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:1px}
.ok{background:var(--ok)}.warn{background:var(--warn)}.err{background:var(--err)}
table{width:100%;border-collapse:collapse;margin-top:8px}
th,td{text-align:left;padding:9px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mut);font-size:12px;font-weight:600}
tr:hover td{background:#1b1f28}
.tag{display:inline-block;padding:1px 8px;border-radius:99px;font-size:11px;border:1px solid var(--line)}
.tag.p{color:var(--warn);border-color:#5a4a1e;background:#241d0c}
.tag.d{color:var(--ok);border-color:#1e4a2a;background:#0d2415}
.tag.r{color:var(--err);border-color:#5a2020;background:#240d0d}
pre{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;overflow:auto;font-size:12.5px;line-height:1.65;max-height:560px}
.btn{display:inline-block;background:var(--card);border:1px solid var(--line);border-radius:7px;padding:5px 11px;color:var(--fg);font-size:12.5px;cursor:pointer}
.btn:hover{border-color:var(--acc);text-decoration:none}
audio{width:100%;margin:4px 0 10px;height:34px}
.mut{color:var(--mut)}
.empty{color:var(--mut);padding:24px;text-align:center;border:1px dashed var(--line);border-radius:10px}
`;

function page(title, bodyHtml) {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body><div class="wrap">${bodyHtml}</div></body></html>`;
}

// ---- リアルタイム文字起こしの差分 API ----
// ?sid=<通話ID>&since=<rev> を付けると、その rev より後に追加・補正された発言だけ返す。
// 名前とアイコンは users にまとめる。raw（Whisper の元の結果）は画面で使わないので送らない（live.json には残る）。
// internal=true のときだけ lastError と共有リンクを含める（管理画面用）。
function liveDelta(l, url, internal) {
  const since = Number(url.searchParams.get('since'));
  const full = url.searchParams.get('sid') !== l.live.sid || !Number.isFinite(since);
  const src = full ? l.live.lines : l.live.lines.filter((x) => x.rev > since);
  const users = {};
  for (const x of src) users[x.userId] ??= { name: x.name, avatar: x.avatar };
  return {
    channelName: l.channelName, elapsedSec: l.elapsedSec,
    sid: l.live.sid, rev: l.live.rev, full,
    queued: l.live.queued, dropped: l.live.dropped, errors: l.live.errors,
    ...(internal ? { lastError: l.live.lastError, viewUrl: l.viewUrl } : {}),
    users,
    lines: src.map(({ id, t, doneAt, userId, text, fixed }) => ({ id, t, done: doneAt, u: userId, text, fixed })),
  };
}

// ---- 画面 ----

function renderIndex(ctx, showEmpty = false) {
  const all = listSessions();
  const live = ctx.getLiveSessions();
  const pending = all.filter((s) => s.pending);
  const totalSize = all.reduce((a, s) => a + s.size, 0);
  // 「結果なし」（文字起こしも未処理フラグも無い＝ほぼ空振り）は既定で隠す
  const isEmpty = (s) => !s.pending && !s.hasTranscript;
  const hiddenCount = all.filter(isEmpty).length;
  const sessions = showEmpty ? all : all.filter((s) => !isEmpty(s));

  const liveHtml = live.length ? live.map((l) => `
    <div class="card">
      <div class="k"><span class="dot ok"></span>録音中</div>
      <div class="v">${esc(l.channelName)}</div>
      <div class="mut" style="margin-top:6px">
        経過 ${fmtDur(l.elapsedSec)}・${l.speakers.length}人<br>
        ${l.speakers.map((s) => `${esc(s.name)}: ${fmtDur(s.voiceSec)}`).join('<br>') || '<span class="mut">まだ音声を受信していません</span>'}
      </div>
      ${l.live?.on ? `<div style="margin-top:6px"><a href="/live">リアルタイム文字起こし（${l.live.lines.length}件）</a></div>` : ''}
    </div>`).join('') : '';

  return page('Discord 文字起こし 管理画面', `
    <h1>Discord 文字起こし 管理画面</h1>
    <div class="sub">録音bot: ${esc(ctx.hostname)}／更新 ${esc(new Date().toLocaleString('ja-JP'))}</div>

    <div class="cards">
      ${liveHtml}
      <div class="card">
        <div class="k">bot</div>
        <div class="v"><span class="dot ${ctx.botReady ? 'ok' : 'err'}"></span>${ctx.botReady ? 'オンライン' : '未接続'}</div>
        <div class="mut" style="margin-top:4px">${esc(ctx.botTag || '-')}</div>
      </div>
      <div class="card">
        <div class="k">Whisperサーバー</div>
        <div class="v"><span class="dot ${ctx.whisperOk ? 'ok' : 'err'}"></span>${ctx.whisperOk ? '応答あり' : '応答なし'}</div>
        <div class="mut" style="margin-top:4px">${esc(ctx.whisperUrl)}</div>
      </div>
      <div class="card">
        <div class="k">未処理(pending)</div>
        <div class="v">${pending.length} 件</div>
        <div class="mut" style="margin-top:4px">${pending.length ? '<a href="/retry-all">まとめて文字起こし</a>' : 'なし'}</div>
      </div>
      <div class="card">
        <div class="k">録音セッション</div>
        <div class="v">${sessions.length} 件</div>
        <div class="mut" style="margin-top:4px">合計 ${fmtBytes(totalSize)}</div>
      </div>
      <div class="card">
        <div class="k">稼働時間</div>
        <div class="v">${fmtDur(process.uptime())}</div>
        <div class="mut" style="margin-top:4px"><a href="/log">ログを見る</a></div>
      </div>
    </div>

    <h2>録音一覧
      <label style="float:right;font-weight:400;cursor:pointer;user-select:none">
        <input type="checkbox" ${showEmpty ? 'checked' : ''}
          onchange="location.href=this.checked?'/?empty=1':'/'">
        結果なしも表示${hiddenCount && !showEmpty ? `（${hiddenCount}件）` : ''}
      </label>
    </h2>
    ${sessions.length ? `<table>
      <tr><th>日時</th><th>サーバー</th><th>チャンネル</th><th>参加者</th><th>長さ</th><th>容量</th><th>状態</th></tr>
      ${sessions.map((s) => `<tr>
        <td><a href="/s/${esc(s.id)}">${esc(s.startedAt ? new Date(s.startedAt).toLocaleString('ja-JP') : s.id)}</a></td>
        <td>${esc(s.guild || '-')}</td>
        <td>${esc(s.channel || '-')}</td>
        <td>${esc(s.participants.join(', ') || '-')}</td>
        <td>${s.durationMin != null ? `${s.durationMin}分` : '-'}</td>
        <td class="mut">${fmtBytes(s.size)}</td>
        <td>${s.pending ? '<span class="tag p">未処理</span>'
            : s.hasTranscript ? '<span class="tag d">完了</span>'
            : '<span class="tag r">結果なし</span>'}</td>
      </tr>`).join('')}
    </table>` : '<div class="empty">録音がまだありません</div>'}
  `);
}

function renderSession(id, ctx) {
  const dir = path.join(REC_DIR, id);
  if (!fs.existsSync(dir)) return null;
  let info = {};
  try { info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8')); } catch {}
  const files = fs.readdirSync(dir);
  const flacs = files.filter((f) => f.endsWith('.flac'));
  let transcript = '';
  try { transcript = fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8'); } catch {}

  return page(`録音 ${id}`, `
    <div class="sub"><a href="/">← 一覧に戻る</a></div>
    <h1>${esc(info.channel || id)}</h1>
    <div class="sub">
      ${esc(info.guild || '')}／${esc(info.startedAt ? new Date(info.startedAt).toLocaleString('ja-JP') : '')}
      ${info.durationMin != null ? `（${info.durationMin}分）` : ''}
      ${info.pending ? ' <span class="tag p">未処理</span>' : ''}
    </div>

    <h2>音声（話者別）</h2>
    ${flacs.length ? flacs.map((f) => `
      <div class="mut">${esc(f.replace(/_\d+\.flac$/, ''))}<span class="mut"> — ${fmtBytes(fs.statSync(path.join(dir, f)).size)}</span></div>
      <audio controls preload="none" src="/audio/${esc(id)}/${encodeURIComponent(f)}"></audio>
    `).join('') : '<div class="empty">音声ファイルがありません</div>'}

    <h2>文字起こし ${info.pending ? `<a class="btn" href="/retry/${esc(id)}">いま文字起こしする</a>` : ''}</h2>
    ${transcript ? `<pre>${esc(transcript)}</pre>`
      : `<div class="empty">${info.pending ? '未処理です。上のボタンで実行できます。' : '文字起こし結果がありません'}</div>`}
  `);
}

function renderLog() {
  let text = '';
  try {
    const fd = fs.openSync(LOG_FILE, 'r');
    const { size } = fs.fstatSync(fd);
    const len = Math.min(size, 200_000); // 末尾200KBだけ
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch (e) { text = `ログを読めません: ${e.message}`; }
  return page('ログ', `
    <div class="sub"><a href="/">← 一覧に戻る</a></div>
    <h1>bot ログ（末尾）</h1>
    <pre id="lg">${esc(text)}</pre>
    <script>const p=document.getElementById('lg');p.scrollTop=p.scrollHeight;</script>
  `);
}

// opts.api: 取りに行く JSON の URL。opts.viewer: 外部公開用（管理画面へのリンク・内部エラーを出さない）
function renderLive(opts = {}) {
  const api = opts.api || '/api/live';
  const viewer = !!opts.viewer;
  return page('リアルタイム文字起こし', `
    <style>
      .chat{display:flex;flex-direction:column;gap:12px;max-height:72vh;overflow-y:auto;padding:4px 2px}
      .msg{display:flex;gap:10px;align-items:flex-start}
      .av{width:36px;height:36px;border-radius:50%;flex:none;object-fit:cover;background:var(--line);
        display:flex;align-items:center;justify-content:center;font-weight:700;color:#fff}
      .meta{font-size:12px;color:var(--mut);margin:0 0 3px 2px}
      .meta b{color:var(--fg);font-weight:600;margin-right:6px}
      .bubble{background:var(--card);border:1px solid var(--line);border-radius:4px 14px 14px 14px;
        padding:8px 12px;max-width:min(680px,80vw);white-space:pre-wrap;word-break:break-word}
      .bubble.pending{opacity:.75}
      .bar{display:flex;gap:16px;align-items:center;flex-wrap:wrap;margin:8px 0 12px}
    </style>
    <h1>リアルタイム文字起こし</h1>
    <div class="sub">${viewer ? 'この通話のあいだだけ見られるページです。通話が終わるとリンクは無効になります。<br>⚠️ 試験運用中の補助ツールです。AI による聞き取りと補正のため、言い回しが変わったり、聞き間違いで否定と肯定が逆になったりすることがあります。大事な点は通話で確認してください。<br>' : '<a href="/">← 管理画面</a>／'}発言が終わって数秒で出る速報。句読点などを軽く補正して表示します（Whisper の元の結果は live.json に保存）</div>
    <div class="bar">
      <span id="st" class="mut"></span>
    </div>
    ${viewer ? '' : '<div id="share" class="bar" style="display:none">共有リンク（通話中だけ有効）: <a id="shareUrl" target="_blank" rel="noopener"></a> <button class="btn" id="copy">コピー</button></div>'}
    <div id="chat" class="chat"></div>
    <script>
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const fmt = (t) => String(Math.floor(t/60)).padStart(2,'0') + ':' + String(Math.floor(t%60)).padStart(2,'0');
    // アイコンが無い・読めない人は名前の頭文字と色で出す
    const hue = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
    const initial = (x) => '<div class="av" style="background:hsl(' + hue(x.userId || x.name) + ',45%,42%)">' + esc(String(x.name).slice(0,1)) + '</div>';
    const avatar = (x) => x.avatar
      ? '<img class="av" src="' + esc(x.avatar) + '" alt="" onerror="this.outerHTML=this.dataset.fb" data-fb="' + esc(initial(x)) + '">'
      : initial(x);
    // 最初（とページを開き直したとき・通話が変わったとき）は全文、以後は前回の rev 以降の差分だけ取る
    let last = '', timer, sid = '', rev = 0;
    const lines = new Map(), users = {};
    async function tick() {
      try {
        const q = sid ? '?sid=' + encodeURIComponent(sid) + '&since=' + rev : '';
        const r = await fetch(${JSON.stringify(api)} + q, { cache: 'no-store' });
        if (r.status === 404 || r.status === 410) {
          clearInterval(timer);
          document.getElementById('st').textContent = 'この通話は終了しました（リンクは無効です）';
          return;
        }
        const live = await r.json();
        const box = document.getElementById('chat');
        if (!live.length) { const sh0 = document.getElementById('share'); if (sh0) sh0.style.display = 'none'; document.getElementById('st').textContent = '録音中のセッションはありません'; box.innerHTML = ''; last = ''; sid = ''; rev = 0; lines.clear(); return; }
        const l = live[0];
        if (l.full) lines.clear();
        Object.assign(users, l.users);
        for (const x of l.lines) { const u = users[x.u] || {}; lines.set(x.id, { ...x, userId: x.u, name: u.name || x.u, avatar: u.avatar || '' }); }
        sid = l.sid; rev = l.rev;
        const sh = document.getElementById('share');
        if (sh) { sh.style.display = l.viewUrl ? '' : 'none'; const su = document.getElementById('shareUrl'); if (su.textContent !== l.viewUrl) { su.textContent = l.viewUrl; su.href = l.viewUrl; } }
        document.getElementById('st').textContent = l.channelName + '・経過 ' + fmt(l.elapsedSec)
          + (l.queued ? '・処理待ち ' + l.queued : '') + (l.dropped ? '・取りこぼし ' + l.dropped : '')
          + (l.errors ? '・エラー' + (l.lastError ? ': ' + l.lastError : ' ' + l.errors) : '');
        const html = [...lines.values()].sort((a, b) => a.t - b.t || a.id - b.id).map((x) => '<div class="msg">' + avatar(x) + '<div>'
          + '<div class="meta"><b>' + esc(x.name) + '</b>' + fmt(x.t) + (x.fixed ? '' : '・補正中') + '</div>'
          + '<div class="bubble' + (x.fixed ? '' : ' pending') + '">' + esc(x.text)
          + '</div></div></div>').join('') || '<div class="mut">まだ発言がありません</div>';
        if (html !== last) {
          const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
          box.innerHTML = html; last = html;
          if (atBottom) box.scrollTop = box.scrollHeight;
        }
      } catch {}
    }
    const cp = document.getElementById('copy');
    if (cp) cp.onclick = () => navigator.clipboard?.writeText(document.getElementById('shareUrl').textContent).then(() => { cp.textContent = 'コピーしました'; setTimeout(() => cp.textContent = 'コピー', 1500); }).catch(() => {});
        tick(); timer = setInterval(tick, 2000);
    </script>
  `);
}

// ---- サーバー ----

// ctx = { getLiveSessions, whisperAlive, retrySession, retryAll, client, whisperUrl, hostname }
export function startAdminServer(ctx, port = 8080, host = '127.0.0.1') {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(url.pathname);
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    const redirect = (to) => { res.writeHead(302, { location: to }); res.end(); };

    try {
      if (p === '/') {
        const whisperOk = await ctx.whisperAlive();
        return send(200, 'text/html; charset=utf-8', renderIndex({
          ...ctx, whisperOk,
          botReady: !!ctx.client?.isReady?.(),
          botTag: ctx.client?.user?.tag,
        }, url.searchParams.get('empty') === '1'));
      }

      if (p === '/log') return send(200, 'text/html; charset=utf-8', renderLog());

      // リアルタイム文字起こし（画面は 2 秒ごとに /api/live を取りに来る）
      if (p === '/live') return send(200, 'text/html; charset=utf-8', renderLive());
      if (p === '/api/live') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(ctx.getLiveSessions().map((l) => liveDelta(l, url, true))));
      }

      if (p.startsWith('/s/')) {
        const html = renderSession(path.basename(p.slice(3)), ctx);
        return html ? send(200, 'text/html; charset=utf-8', html) : send(404, 'text/plain', 'not found');
      }

      // 音声配信（Rangeリクエスト対応＝シークできる）
      if (p.startsWith('/audio/')) {
        const [, , id, file] = p.split('/');
        const fp = path.join(REC_DIR, path.basename(id), path.basename(file));
        if (!fp.startsWith(REC_DIR) || !fs.existsSync(fp)) return send(404, 'text/plain', 'not found');
        const { size } = fs.statSync(fp);
        const range = req.headers.range;
        if (range) {
          const m = /bytes=(\d*)-(\d*)/.exec(range);
          const start = m[1] ? parseInt(m[1], 10) : 0;
          const end = m[2] ? parseInt(m[2], 10) : size - 1;
          res.writeHead(206, {
            'content-type': 'audio/flac', 'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1,
          });
          return fs.createReadStream(fp, { start, end }).pipe(res);
        }
        res.writeHead(200, { 'content-type': 'audio/flac', 'accept-ranges': 'bytes', 'content-length': size });
        return fs.createReadStream(fp).pipe(res);
      }

      if (p.startsWith('/retry/')) {
        const id = path.basename(p.slice(7));
        ctx.retrySession(id).catch(() => {}); // 完了を待つと画面が固まるので投げっぱなし
        return redirect(`/s/${encodeURIComponent(id)}?queued=1`);
      }

      if (p === '/retry-all') { ctx.retryAll().catch(() => {}); return redirect('/'); }

      send(404, 'text/plain', 'not found');
    } catch (e) {
      send(500, 'text/plain', `error: ${e.message}`);
    }
  });

  // 認証が無いので、既定は 127.0.0.1。ほかの端末から見るときは ADMIN_HOST で VPN などのアドレスを指定する
  server.listen(port, host, () => {
    console.log(new Date().toISOString(), `admin server on ${host}:${port}`);
  });
  server.on('error', (e) => console.log(new Date().toISOString(), 'admin server error:', e.message));
  return server;
}

// ---- 外部公開用の閲覧サーバー ----
// インターネットに出してよいのはこのポートだけ（管理画面は認証が無いので出さない）。
// 出すのは /v/<トークン> と /v/<トークン>/api だけ。トークンは !join ごとに発行し、!leave で消える。
// ctx.liveByToken(token) → そのトークンの通話（無ければ null）
export function startViewerServer(ctx, port = 8081, host = '127.0.0.1') {
  const server = http.createServer((req, res) => {
    const base = {
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer', // アイコン画像の取得先にトークン入り URL を渡さない
      'x-robots-tag': 'noindex, nofollow',
      'x-content-type-options': 'nosniff',
    };
    const send = (code, type, body) => { res.writeHead(code, { ...base, 'content-type': type }); res.end(body); };
    try {
      if (req.method !== 'GET') return send(405, 'text/plain', 'method not allowed');
      const reqUrl = new URL(req.url, 'http://x');
      const m = /^\/v\/([A-Za-z0-9_-]{16,64})(\/api)?$/.exec(reqUrl.pathname);
      if (!m) return send(404, 'text/plain', 'not found');
      const l = ctx.liveByToken(m[1]);
      if (m[2]) {
        if (!l) return send(410, 'application/json', '{"ended":true}');
        // 内部の URL などが混ざりうる lastError と共有リンクは出さない
        return send(200, 'application/json; charset=utf-8', JSON.stringify([liveDelta(l, reqUrl, false)]));
      }
      if (!l) return send(410, 'text/html; charset=utf-8', page('通話は終了しました',
        '<h1>通話は終了しました</h1><div class="sub">このリンクは通話中だけ有効です。</div>'));
      return send(200, 'text/html; charset=utf-8', renderLive({ api: `/v/${m[1]}/api`, viewer: true }));
    } catch (e) {
      send(500, 'text/plain', 'error');
    }
  });
  server.listen(port, host, () => console.log(new Date().toISOString(), `viewer server on ${host}:${port}`));
  server.on('error', (e) => console.log(new Date().toISOString(), 'viewer server error:', e.message));
  return server;
}
