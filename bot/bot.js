// Discord 音声録音bot（Node.js版）
// @discordjs/voice 0.19.2 (DAVE受信バグ修正済み) + @snazzah/davey
// 文字起こしは別プロセス（GPU 機など）の faster-whisper HTTP サーバー（whisper-server/）へ委譲
// !join  : VCに入り話者別に連続録音（長時間対応・追記式）
// !leave : 停止 → 話者別FLAC → Whisperサーバーで文字起こし → 投稿(長文は.md添付)
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client, GatewayIntentBits, AttachmentBuilder } from 'discord.js';
import {
  joinVoiceChannel, EndBehaviorType, entersState, VoiceConnectionStatus,
} from '@discordjs/voice';
import prism from 'prism-media';
import os from 'node:os';
import crypto from 'node:crypto';
import { startAdminServer, startViewerServer } from './admin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REC_DIR = path.resolve(__dirname, process.env.RECORDINGS_DIR || 'recordings');
fs.mkdirSync(REC_DIR, { recursive: true });

const WHISPER_URL = (process.env.WHISPER_URL || 'http://127.0.0.1:8770').replace(/\/+$/, '');
const DISCORD_MAX = 1900; // 2000字制限に余裕を持たせる

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates,
  ],
});

// guildId -> { connection, sessionDir, streams:Map<userId,WriteStream>, active:Set, channel, startedAt }
const sessions = new Map();
const log = (...a) => console.log(new Date().toISOString(), ...a);

// トークンが無いと Discord に接続できないので、管理画面などを立てる前に止める
if (!process.env.DISCORD_TOKEN) {
  log('DISCORD_TOKEN が設定されていません。.env.example を .env に写して設定してください。');
  process.exit(1);
}

const RECORDING_NICK = '🔴録音中';
// 録音表示を元に戻す。失敗を黙って握りつぶすと「録音が終わったのに録音中のまま」に
// なり原因も分からないので、ログに残して 1 回だけやり直す
// ---- 通話中だけ有効な閲覧リンク ----
// VIEWER_BASE_URL（トンネルやリバースプロキシで公開した URL）が設定されているときだけ !join でリンクを投稿する。
// トークンはメモリにだけ持つので、!leave・bot 再起動・最長時間の経過で無効になる。
const VIEWER_BASE_URL = (process.env.VIEWER_BASE_URL || '').replace(/\/+$/, '');
const VIEWER_PORT = Number(process.env.VIEWER_PORT) || 8081;
const VIEWER_MAX_MS = (Number(process.env.VIEWER_MAX_HOURS) || 6) * 3600_000;
function liveByToken(token) {
  const a = Buffer.from(String(token));
  for (const s of sessions.values()) {
    if (!s.viewToken || s.liveStopped) continue;
    const b = Buffer.from(s.viewToken);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      if (Date.now() - s.startedAt > VIEWER_MAX_MS) return null;
      return s;
    }
  }
  return null;
}
async function endViewerLink(s) {
  s.viewToken = null;
  try { await s.viewerMsg?.edit('📝 リアルタイム文字起こし：通話が終了したため、リンクは無効になりました。'); } catch {}
}

async function restoreNick(guild, prevNick) {
  for (let i = 0; i < 2; i++) {
    try { await guild.members.me.setNickname(prevNick ?? null); return; }
    catch (e) { log(`nickname restore failed (${i + 1}/2) guild=${guild.id}: ${e.message}`); await new Promise((r) => setTimeout(r, 2000)); }
  }
}

// 異常を通知するチャンネル（最後に !join / コマンドを受けたテキストチャンネル）を覚えておく。
// プロセスが落ちて黙って消えるのが一番困るので、必ずDiscordへ出す。
let lastChannel = null;
const STATE_FILE = path.join(__dirname, 'laststate.json');
const DAILY_RESTART_ON = process.env.DAILY_RESTART !== '0';
const [DAILY_RESTART_FROM, DAILY_RESTART_TO] = (process.env.DAILY_RESTART_HOURS || '4-6').split('-').map(Number);

async function notify(text) {
  log('NOTIFY:', text);
  try { if (lastChannel) await lastChannel.send(text); } catch (e) { log('notify failed:', e.message); }
}

client.once('clientReady', async () => {
  log(`logged in as ${client.user.tag}`);
  // 前回の異常終了や復帰失敗で「🔴録音中」が残っていたら消す。
  // ニックネームは Discord 側に残る状態なので、プロセス再起動では戻らない
  // (実際に録音終了後も残り続けたことがある)
  for (const g of client.guilds.cache.values()) {
    if (sessions.has(g.id)) continue;
    const me = g.members.me;
    if (me?.nickname === RECORDING_NICK) await restoreNick(g, null);
  }

  // 長時間起動すると音声接続（DAVE）が確立しなくなることがある（4.5 日稼働後に !join が失敗した実例あり）。
  // 録音していない時間帯（既定: ローカル時刻 4〜6 時）に、24 時間以上稼働していたら自ら終了する。
  // 自動で再起動させる仕組み（launchd の KeepAlive、systemd の Restart=always など）が前提。
  // DAILY_RESTART=0 で無効。時間帯は DAILY_RESTART_HOURS=開始-終了（例: 4-6）、時刻帯は TZ で決まる。
  if (DAILY_RESTART_ON) setInterval(() => {
    const hour = new Date().getHours();
    if (sessions.size === 0 && process.uptime() > 24 * 3600 && hour >= DAILY_RESTART_FROM && hour < DAILY_RESTART_TO) {
      log('定期再起動: 録音なし・稼働 ' + Math.round(process.uptime() / 3600) + 'h → 終了（常駐の仕組みで復帰する前提）');
      setTimeout(() => process.exit(0), 500);
    }
  }, 10 * 60 * 1000);
  // 前回が異常終了だったなら、復帰したことを知らせる
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (st.channelId) {
      const ch = await client.channels.fetch(st.channelId).catch(() => null);
      if (ch) {
        lastChannel = ch;
        if (st.crashed) {
          await ch.send(`⚠️ bot が異常終了したため再起動しました（${st.reason || '原因不明'}）。\n${st.recording ? '**録音中のセッションは中断されています。**録音データは `recordings/` に残っている可能性があります。`!retry` を試してください。' : '録音中ではありませんでした。'}`);
        }
      }
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...st, crashed: false }, null, 2));
  } catch { /* 初回起動など */ }
});

// 起動そのものに失敗した場合（トークン不正・ネットワーク等）はDiscordに出せないのでログに明示
client.on('error', (e) => notify(`⚠️ Discord接続エラー: ${e.message}`));
client.on('shardError', (e) => notify(`⚠️ Discord接続エラー(shard): ${e.message}`));

// 異常終了の記録（次回起動時に通知するため）
function markCrash(reason) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      crashed: true, reason: String(reason).slice(0, 300),
      channelId: lastChannel?.id || null,
      recording: sessions.size > 0,
      at: new Date().toISOString(),
    }, null, 2));
  } catch {}
}

// 録音中に1個の例外でプロセスごと落ちると録音が全部失われる（実際にOpus decodeで落ちた）。
// 最後の砦として握り潰し、録音を継続させる。落ちなかった場合もDiscordに出して気づけるようにする。
process.on('uncaughtException', (e) => {
  log('uncaughtException:', e?.stack || e);
  markCrash(e?.message || e);
  notify(`⚠️ 内部エラーが発生しました（録音は継続を試みます）: \`${String(e?.message || e).slice(0, 300)}\``);
});
process.on('unhandledRejection', (e) => {
  log('unhandledRejection:', e?.stack || e);
  notify(`⚠️ 内部エラー(rejection): \`${String(e?.message || e).slice(0, 300)}\``);
});

// 48kHz/16bit/stereo = 1秒あたり 192000 バイト
const BYTES_PER_SEC = 48000 * 2 * 2;
const SILENCE_CHUNK = Buffer.alloc(BYTES_PER_SEC); // 1秒分の無音（使い回し）

// 実時間の位置まで無音で埋める。
// Discordは「喋っている間しかデータを送らない」ため、そのまま追記すると
// 沈黙・ミュートの分だけ音声が縮み、話者ごとに時間軸がバラバラになる。
// 発話開始時に「セッション開始からの経過」と「書き込み済みバイト数」の差を無音で補い、
// 全話者のFLACを実時間と一致させる（=Whisperの返す時刻がそのまま絶対時刻になる）。
function padSilence(session, out) {
  const elapsedBytes = Math.floor(((Date.now() - session.startedAt) / 1000) * BYTES_PER_SEC);
  let gap = elapsedBytes - out._bytes;
  if (gap <= 0) return; // 既に追いついている（同時発話などで進んでいる場合）
  // フレーム境界(4バイト=1サンプル)に丸める
  gap -= gap % 4;
  out._bytes += gap;
  while (gap > 0) {
    const n = Math.min(gap, SILENCE_CHUNK.length);
    out.write(n === SILENCE_CHUNK.length ? SILENCE_CHUNK : SILENCE_CHUNK.subarray(0, n));
    gap -= n;
  }
}

// 話者別に「1本の追記ストリーム」へ書き続ける（無音で切れても同じファイルに継続＝長時間で細切れにならない）
function subscribe(session, receiver, userId) {
  if (session.active.has(userId)) return;
  session.active.add(userId);

  // 追記モード。無音後の再購読も同じ .pcm に続ける
  let out = session.streams.get(userId);
  if (!out) {
    const pcmPath = path.join(session.sessionDir, `${userId}.pcm`);
    out = fs.createWriteStream(pcmPath, { flags: 'a' });
    out._bytes = 0;
    out._voiceBytes = 0;
    session.streams.set(userId, out);
  }

  // この発話が実際に始まる位置まで無音を詰める（初回=録音開始からの空白も埋まる）
  padSilence(session, out);

  // 管理画面で話者名を出すため、初回購読時に名前を解決しておく
  if (!session.names.has(userId)) {
    session.names.set(userId, userId);
    session.channel.guild.members.fetch(userId)
      .then((m) => {
        session.names.set(userId, m.displayName);
        session.avatars ??= new Map();
        session.avatars.set(userId, m.displayAvatarURL({ size: 64, extension: 'png' }));
      })
      .catch(() => {});
  }

  const opusStream = receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
  });
  const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
  // pipe(out) は再購読のたびに out へリスナーを足しリークする。手動writeで回避
  // _bytes = ファイル上の総バイト（無音込み）、_voiceBytes = 実際の発話バイト
  // リアルタイム文字起こし用に、この発話の音声も別に溜める（録音ファイルとは独立）
  let utt = null;
  const flushUtt = () => { if (utt) { queueLive(session, userId, utt); utt = null; } };
  decoder.on('data', (c) => {
    out._bytes += c.length; out._voiceBytes += c.length; out.write(c);
    if (!LIVE_ON) return;
    if (!utt) utt = { chunks: [], bytes: 0, at: Date.now() - session.startedAt };
    utt.chunks.push(c); utt.bytes += c.length;
    // 黙らずに話し続けると表示が遅れるので、一定長で区切って先に出す
    if (utt.bytes >= LIVE_MAX_SEC * BYTES_PER_SEC) flushUtt();
  });
  // DAVE環境では復号の切り替わり等で壊れたOpusフレームが混じることがある。
  // decoderのerrorを拾わないと 'Unhandled error event' でプロセスごと落ちる（実際に落ちた）。
  // 1フレーム捨てて録音は継続させる。
  // decoderがerrorで壊れるとpipeが切れて以降の音声が流れないので、購読ごと張り直す
  decoder.on('error', (e) => {
    log(`decode error user=${userId}: ${e.message} → resubscribe`);
    try { opusStream.unpipe(decoder); } catch {}
    try { opusStream.destroy(); } catch {}
    flushUtt();
    session.active.delete(userId);
    // まだ録音中なら次の発話で再購読される（speaking.startが再度発火する）
  });
  opusStream.pipe(decoder); // decoderは毎回新規なのでpipeでOK（endで自動破棄）
  opusStream.on('end', () => {
    flushUtt(); // 発話の区切り → リアルタイム文字起こしへ
    session.active.delete(userId); // 無音で終了→次に喋ったら再購読(同じファイルに追記)
    log(`silence user=${userId} total=${out._bytes}`);
  });
  opusStream.on('error', (e) => { session.active.delete(userId); log(`err user=${userId}`, e.message); });
}

// ---- リアルタイム文字起こし（管理画面に表示） ----
// 発話（1秒の無音で区切られる単位）ごとに Whisper へ送り、結果を session.liveLines に溜める。
// 録音と !leave 時の全体文字起こしはこれまで通り（そちらが正式な記録）。
// LIVE_TRANSCRIBE=0 で無効化できる。
const LIVE_ON = process.env.LIVE_TRANSCRIBE !== '0';
const LIVE_MIN_SEC = 0.6;   // これより短い音は送らない（雑音から存在しない文を作りやすい）
const LIVE_MAX_SEC = 15;    // 話し続けてもこの長さで区切る
const LIVE_MAX_QUEUE = 20;  // Whisper が詰まったら古いものから捨てる（録音には影響しない）
// live.json に全部残すため実質無制限（1時間で約600件、1件は数百バイト）
const LIVE_MAX_LINES = 20000;
// 画面が差分だけ取れるよう、発言の追加・補正のたびに通し番号 rev を上げて line.rev に記録する
const bumpLive = (session, line) => { session.liveRev = (session.liveRev || 0) + 1; line.rev = session.liveRev; };

// 48kHz stereo s16le → 48kHz mono の WAV（サイズ半分。Whisper 側で 16kHz に変換される）
function pcmToWav(chunks) {
  const pcm = Buffer.concat(chunks);
  const frames = Math.floor(pcm.length / 4);
  const mono = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    mono.writeInt16LE((pcm.readInt16LE(i * 4) + pcm.readInt16LE(i * 4 + 2)) >> 1, i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + mono.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(48000, 24); h.writeUInt32LE(96000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(mono.length, 40);
  return Buffer.concat([h, mono]);
}

function queueLive(session, userId, utt) {
  if (utt.bytes < LIVE_MIN_SEC * BYTES_PER_SEC || session.liveStopped) return;
  session.liveJobs ??= [];
  session.liveJobs.push({ userId, utt });
  if (session.liveJobs.length > LIVE_MAX_QUEUE) { session.liveJobs.shift(); session.liveDropped = (session.liveDropped || 0) + 1; }
  if (!session.liveBusy) runLive(session);
}

// ---- 雑音から出る定型文（Whisper の幻覚）を落とす ----
// 2026-11-20 の実測（168発言・618区間）: 幻覚は「ご視聴／ご清聴ありがとうございました」で、16件全部が
// no_speech_prob >= 0.25、15件が区間長 29.98 秒（時刻が付かず 30 秒枠いっぱい）。信頼度だけで切ると
// 本物の「はい」「うん」も大量に落ちる（nsp>0.6 で107件）ので、定型文との一致を必須にする。
const HALLUC_RE = /ご視聴|ご清聴|チャンネル登録|最後までご覧|字幕(?:作成|提供|:)/;
const HALLUC_FILTER = process.env.LIVE_HALLUC_FILTER !== '0';
function hallucReason(seg, clipSec) {
  if (!HALLUC_FILTER || !HALLUC_RE.test(seg.text || '')) return '';
  if (typeof seg.no_speech_prob === 'number' && seg.no_speech_prob >= 0.25) return `nsp=${seg.no_speech_prob.toFixed(2)}`;
  if (seg.end - seg.start >= 29 || seg.end > clipSec + 1) return `span=${(seg.end - seg.start).toFixed(1)}s`;
  return '';
}

// 順番を保つため 1 本ずつ処理する
async function runLive(session) {
  session.liveBusy = true;
  try {
    while (session.liveJobs?.length) {
      const { userId, utt } = session.liveJobs.shift();
      try {
        const form = new FormData();
        form.append('file', new Blob([pcmToWav(utt.chunks)]), 'live.wav');
        form.append('name', userId);
        const res = await fetch(`${WHISPER_URL}/transcribe`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`whisper ${res.status}`);
        const r = await res.json();
        session.liveErrors = 0;
        const raw = (r.text || '').trim();
        // 定型文の幻覚に当たる区間を外す。外した区間は捨てずに session.liveRejected に残す（live.json に保存）
        const clipSec = utt.bytes / BYTES_PER_SEC;
        const segs = Array.isArray(r.segments) ? r.segments : [];
        const kept = [];
        for (const seg of segs) {
          const reason = hallucReason(seg, clipSec);
          if (!reason) { kept.push(seg); continue; }
          (session.liveRejected ??= []).push({ t: utt.at / 1000 + seg.start, doneAt: (Date.now() - session.startedAt) / 1000,
            userId, name: session.names.get(userId) || userId, text: (seg.text || '').trim(), reason,
            no_speech_prob: seg.no_speech_prob, avg_logprob: seg.avg_logprob });
          log(`live halluc dropped: "${(seg.text || '').trim()}" (${reason})`);
        }
        const text = segs.length ? kept.map((x) => x.text).join('').trim() : raw;
        if (!text) continue;
        session.liveLines ??= [];
        // raw = Whisper の結果そのもの（必ず残す）、text = 表示用（補正が済めば置き換わる）
        // 時刻は通話開始からの秒。t = 発言の開始（表示・並び順に使う）、doneAt = 文字起こし完了、fixedAt = 補正完了。
        // 画面の差分取得は時刻ではなく rev（更新の通し番号）で行うので、t が前後しても取りこぼさない
        const line = { id: (session.liveSeq = (session.liveSeq || 0) + 1), t: utt.at / 1000,
          doneAt: (Date.now() - session.startedAt) / 1000, fixedAt: null, userId, name: session.names.get(userId) || userId,
          avatar: session.avatars?.get(userId) || '', raw, src: text, text, fixed: false };
        // raw = Whisper の結果そのもの、src = 幻覚の区間を外したもの（補正の入力）、text = 表示用
        bumpLive(session, line);
        session.liveLines.push(line);
        if (session.liveLines.length > LIVE_MAX_LINES) session.liveLines.shift();
        queueFix(session, line);
      } catch (e) {
        session.liveErrors = (session.liveErrors || 0) + 1;
        session.liveLastError = e.message;
        log(`live transcribe failed (${session.liveErrors}): ${e.message}`);
      }
    }
  } finally { session.liveBusy = false; }
}

// ---- 軽い補正（句読点・つなぎ言葉・明らかな誤変換だけ。Ollama のローカル LLM） ----
// LLM は語を落とすことがある（実測で「寝ていました」「はいはいはい」を消した）ので、
// few-shot で「全部残す」を示したうえ、文字数が大きく変わった結果は捨てて元の文を使う。
// 既定は無効。Ollama を用意したうえで LIVE_FIX=1 で有効にする。
const LIVE_FIX_ON = process.env.LIVE_FIX === '1';
const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const LIVE_FIX_MODEL = process.env.LIVE_FIX_MODEL || 'gemma4:12b';
const FIX_PROMPT = 'あなたは音声認識の校正係。入力を一語も落とさずに書き写し、句読点だけを補う。例外として「えー」「えーと」「あのー」「うーん」は消してよく、同音の誤変換（例: 期待地→期待値）は直してよい。繰り返し（はいはいはい）や挨拶も全部残す。出力は本文のみ。';
const FILLERS = /えーと|えっと|えー|あのー|あの|うーん|まあ/g;
const core = (t) => t.replace(/[\s、。，．,.!?！？「」…・]/g, '').replace(FILLERS, '');

function fixLooksSafe(raw, fixed) {
  const a = core(raw).length, b = core(fixed).length;
  return fixed && a > 0 && b >= a * 0.85 && b <= a * 1.15;
}

function queueFix(session, line) {
  if (!LIVE_FIX_ON) return;
  session.fixJobs ??= [];
  session.fixJobs.push(line);
  if (!session.fixBusy) runFix(session);
}

async function runFix(session) {
  session.fixBusy = true;
  try {
    while (session.fixJobs?.length) {
      const line = session.fixJobs.shift();
      try {
        const res = await fetch(`${OLLAMA_URL}/api/chat`, {
          method: 'POST', signal: AbortSignal.timeout(60_000),
          body: JSON.stringify({
            model: LIVE_FIX_MODEL, stream: false, think: false, keep_alive: '5m',
            options: { temperature: 0 },
            messages: [
              { role: 'system', content: FIX_PROMPT },
              { role: 'user', content: 'えーとこんにちはこんにちは聞こえてますか' },
              { role: 'assistant', content: 'こんにちは、こんにちは。聞こえてますか。' },
              { role: 'user', content: line.src ?? line.raw },
            ],
          }),
        });
        if (!res.ok) throw new Error(`ollama ${res.status}`);
        const fixed = ((await res.json()).message?.content || '').trim();
        if (fixLooksSafe(line.src ?? line.raw, fixed)) line.text = fixed;
        else log(`live fix rejected: "${line.src ?? line.raw}" -> "${fixed}"`);
        line.fixed = true; line.fixedAt = (Date.now() - session.startedAt) / 1000;
        bumpLive(session, line);
      } catch (e) {
        log(`live fix failed: ${e.message}`);
        line.fixed = true; line.fixedAt = (Date.now() - session.startedAt) / 1000;
        bumpLive(session, line);
      }
    }
  } finally { session.fixBusy = false; }
}

// Whisperサーバーが応答するか（落ち/起動中の判定）
async function whisperAlive() {
  try {
    const res = await fetch(`${WHISPER_URL}/health`, { signal: AbortSignal.timeout(4000) });
    return res.ok;
  } catch { return false; }
}

// 1リクエストで送る音声の長さ。長時間録音を丸ごと送ると
// サーバー側が `await file.read()` で全部メモリに載せる実装のため送信中に切れる
// （176分=118MBで実際に `fetch failed` になった）。分割して送る。
const CHUNK_SEC = 900; // 15分

// 音声の長さ（秒）を FLAC ヘッダ(STREAMINFO)から直接読む。
// ffprobe は入っていない環境がある（ffmpeg だけ置いた環境など）ため外部コマンドに頼らない。
// STREAMINFO: "fLaC"(4) + メタデータブロックヘッダ(4) + 本体34バイト。
// 本体の 10バイト目から sampleRate:20bit, channels:3bit, bps:5bit, totalSamples:36bit が詰まっている。
function flacDuration(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(42);
    if (fs.readSync(fd, b, 0, 42, 0) < 42) return 0;
    if (b.toString('ascii', 0, 4) !== 'fLaC') return 0;
    // b[8..] が STREAMINFO 本体。オフセット10から8バイトを読み、ビット単位で切り出す
    const p = b.subarray(18, 26); // 8 + 10 = 18
    const sampleRate = (p[0] << 12) | (p[1] << 4) | (p[2] >> 4);
    // totalSamples は 36bit（p[3]の下位4bit + p[4..7]）
    const total = (p[3] & 0x0f) * 2 ** 32 + p.readUInt32BE(4);
    return sampleRate > 0 ? total / sampleRate : 0;
  } catch { return 0; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

// 1リクエスト分を送る
async function postChunk(file, name) {
  const form = new FormData();
  const buf = fs.readFileSync(file);
  form.append('file', new Blob([buf]), path.basename(file));
  form.append('name', name);
  const res = await fetch(`${WHISPER_URL}/transcribe`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(1800000),
  });
  if (!res.ok) throw new Error(`whisper ${res.status}`);
  return res.json(); // {name, segments:[{start,end,text}], text}
}

// 正式な記録用: Whisper の結果から定型文の幻覚を外す（判定はリアルタイムと同じ hallucReason）。
// 外した区間は rejected に入れて transcript_rejected.json に残す
function dropHalluc(r, clipSec, offset = 0, name = '') {
  const segments = [], rejected = [];
  for (const seg of (r.segments || [])) {
    const reason = hallucReason(seg, clipSec);
    const s2 = { ...seg, start: seg.start + offset, end: seg.end + offset };
    if (reason) { rejected.push({ ...s2, name, text: (seg.text || '').trim(), reason }); log(`halluc dropped (${name}): "${(seg.text || '').trim()}" (${reason})`); }
    else segments.push(s2);
  }
  return { segments, rejected, text: segments.map((x) => x.text).join('') };
}

async function transcribeFile(flacPath, name, onProgress) {
  const dur = flacDuration(flacPath);
  // 長さを読めなかった場合もサイズが大きければ分割する（安全側に倒す）
  const big = dur > CHUNK_SEC || (dur === 0 && fs.statSync(flacPath).size > 40_000_000);
  if (!big) { // 短ければそのまま
    const f = dropHalluc(await postChunk(flacPath, name), dur || CHUNK_SEC, 0, name);
    return { name, ...f, duration: dur };
  }

  // 長い音声は時間で切り出して順に送り、返ってきた時刻にオフセットを足して結合する。
  // 長さ不明(dur=0)のときは「切り出し結果が空になるまで」進める。
  const chunks = dur ? Math.ceil(dur / CHUNK_SEC) : Infinity;
  const segments = [], rejected = [];
  let text = '';
  for (let i = 0; i < chunks; i++) {
    const offset = i * CHUNK_SEC;
    const part = `${flacPath}.part${i}.flac`;
    await new Promise((res, rej) => {
      const p = spawn('ffmpeg', ['-y', '-v', 'error', '-ss', String(offset), '-t', String(CHUNK_SEC),
        '-i', flacPath, '-c:a', 'flac', part]);
      p.on('close', (c) => (c === 0 ? res() : rej(new Error(`ffmpeg split failed (${c})`))));
      p.on('error', (e) => rej(new Error(`ffmpeg not available: ${e.message}`)));
    });
    // 範囲外まで来たら終わり（長さ不明時の終了条件）
    if (!fs.existsSync(part) || fs.statSync(part).size < 1000) {
      try { fs.unlinkSync(part); } catch {}
      break;
    }
    try {
      onProgress?.(i + 1, dur ? chunks : 0);
      const f = dropHalluc(await postChunk(part, name), Math.min(CHUNK_SEC, dur ? dur - offset : CHUNK_SEC), offset, name);
      segments.push(...f.segments);
      rejected.push(...f.rejected);
      text += f.text;
    } finally {
      try { fs.unlinkSync(part); } catch {}
    }
  }
  return { name, segments, rejected, text, duration: dur };
}

// セッションフォルダ（FLAC群）を文字起こし → transcript.md 保存 → 投稿。!leaveと!retryで共用
async function processSession(sessionDir, channel, guild) {
  const info = JSON.parse(fs.readFileSync(path.join(sessionDir, 'info.json'), 'utf8'));
  const flacs = fs.readdirSync(sessionDir).filter((f) => f.endsWith('.flac'));
  const results = [], rejectedAll = [];
  let failed = 0;
  for (const f of flacs) {
    const name = f.replace(/_\d+\.flac$/, '');
    try {
      // 長時間は分割送信になるので進捗を出す（無言で数十分かかると落ちたのか判らない）
      const r = await transcribeFile(path.join(sessionDir, f), name, (i, n) => {
        if (n > 1) log(`transcribe ${name}: ${i}/${n}`);
        if (n > 1 && i === 1) channel.send(`（${name}: 長時間のため${n}分割で処理します）`);
      });
      if (r.rejected?.length) rejectedAll.push(...r.rejected);
      if (r.text) results.push(r);
    } catch (e) { failed++; channel.send(`（${name}の文字起こしに失敗: ${e.message}）`); }
  }
  // 1つでも失敗したら pending を維持する。落とすと !retry の対象から外れ、録音が宙に浮く（実際に118MBが浮いた）
  info.pending = failed > 0;
  fs.writeFileSync(path.join(sessionDir, 'info.json'), JSON.stringify(info, null, 2));
  if (rejectedAll.length) {
    rejectedAll.sort((a, b) => a.start - b.start);
    fs.writeFileSync(path.join(sessionDir, 'transcript_rejected.json'), JSON.stringify(rejectedAll, null, 2));
  }
  if (!results.length) {
    channel.send(failed
      ? `（文字起こしに失敗しました。**録音は保存済み**です。原因を解消後に \`!retry\` で再実行できます）`
      : '（文字起こし結果が空でした）');
    return;
  }
  const body = formatTranscript(results);
  const md = `# 文字起こし\n\n- サーバー: ${info.guild}\n- チャンネル: ${info.channel}\n- 日時: ${info.startedAt}（${info.durationMin}分）\n- 参加者: ${(info.participants||[]).join(', ')}\n\n---\n\n${body}\n`;
  fs.writeFileSync(path.join(sessionDir, 'transcript.md'), md);
  await sendTranscript(channel, body, info);
}

// 文字起こし結果を「時刻順・話者名付き」で整形。長時間対応でセグメント単位に時刻を付ける
function formatTranscript(results) {
  // results: [{name, segments:[{start,end,text}]}]
  const rows = [];
  for (const r of results) {
    for (const s of (r.segments || [])) {
      rows.push({ start: s.start, name: r.name, text: s.text.trim() });
    }
  }
  rows.sort((a, b) => a.start - b.start);
  const fmt = (t) => { const m = Math.floor(t / 60), sec = Math.floor(t % 60); return `${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`; };
  return rows.map((r) => `[${fmt(r.start)}] ${r.name}: ${r.text}`).join('\n');
}

// Discordへ送る: 常に .md ファイルで送る（チャンネルを長文で埋めない・保存/検索しやすい）
async function sendTranscript(channel, body, info) {
  const head = info
    ? `# 文字起こし\n\n- サーバー: ${info.guild}\n- チャンネル: ${info.channel}\n- 日時: ${info.startedAt}（${info.durationMin}分）\n- 参加者: ${(info.participants||[]).join(', ')}\n\n---\n\n`
    : '# 文字起こし結果\n\n';
  const full = head + body + '\n';
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
  const file = new AttachmentBuilder(Buffer.from(full, 'utf8'), { name: `transcript_${stamp}.md` });
  const lines = body.split('\n').length;
  await channel.send({
    content: `📝 文字起こし完了（${lines}行・${body.length}字）`,
    files: [file],
  });
}

client.on('messageCreate', async (msg) => {
  if (msg.author.bot || !msg.guild) return;
  // 通知先として最後に使われたチャンネルを覚える
  if (msg.content.startsWith('!')) {
    lastChannel = msg.channel;
    try { fs.writeFileSync(STATE_FILE, JSON.stringify({ crashed: false, channelId: msg.channel.id }, null, 2)); } catch {}
  }

  if (msg.content === '!join') {
    const vc = msg.member?.voice?.channel;
    if (!vc) { msg.reply('先にボイスチャンネルに入ってから !join してください。'); return; }
    const sessionDir = path.join(REC_DIR, `${msg.guild.id}_${Date.now()}`);
    fs.mkdirSync(sessionDir, { recursive: true });
    const connection = joinVoiceChannel({
      channelId: vc.id, guildId: msg.guild.id,
      adapterCreator: msg.guild.voiceAdapterCreator, selfDeaf: false, selfMute: true,
    });
    // 接続失敗の原因切り分け用（2026-09-30 追加。The operation was aborted が出たときに状態遷移を残す）
    connection.on('stateChange', (o, n) => log(`voice state ${o.status} -> ${n.status}`));
    connection.on('debug', (m) => { if (!/heartbeat/i.test(m)) log(`voice debug: ${m}`); });
    connection.on('error', (e) => log(`voice error: ${e.message}`));
    // 初回のvoice接続が遅い環境(計算ワーカー等)向けにタイムアウトを長めに
    try { await entersState(connection, VoiceConnectionStatus.Ready, 45_000); }
    catch (e) { msg.reply(`接続失敗: ${e.message}`); try { connection.destroy(); } catch {} return; }
    // 一時切断からの自動復帰（切れても録音セッションを壊さない）
    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch { try { connection.destroy(); } catch {} }
    });

    const session = { connection, sessionDir, streams: new Map(), active: new Set(), names: new Map(), channel: msg.channel, channelName: vc.name, startedAt: Date.now() };
    connection.receiver.speaking.on('start', (userId) => subscribe(session, connection.receiver, userId));
    sessions.set(msg.guild.id, session);

    // 録音中の常時表示：botのニックネームを「🔴録音中」に（権限が無ければ黙って諦める）
    try {
      const me = msg.guild.members.me;
      session.prevNick = me.nickname; // 元の名前を覚えておく
      await me.setNickname(RECORDING_NICK);
    } catch { /* ManageNicknames権限が無い等 */ }

    msg.reply(`🎙️ 録音開始: **${vc.name}**（DAVE対応・長時間可）。⚠️このVCは録音されています。!leave で停止・文字起こし。`);

    // 通話中だけ有効な閲覧リンク（管理画面に入れない参加者もブラウザで見られる）
    if (VIEWER_BASE_URL && LIVE_ON) {
      session.viewToken = crypto.randomBytes(24).toString('base64url');
      try {
        session.viewerMsg = await msg.channel.send(`📝 リアルタイム文字起こし（この通話中だけ有効・ログイン不要）\n${VIEWER_BASE_URL}/v/${session.viewToken}\n※試験運用中の補助ツールです。AI の聞き取り・補正のため、言い回しや否定・肯定が変わることがあります。\n※リンクを知っている人は誰でも見られます。通話の外に転送しないでください。`);
      } catch (e) { log('viewer link post failed:', e.message); }
    }

    // 「!joinは成功したのに音声が1バイトも届かない」を検知して知らせる。
    // DAVE復号の失敗やdecoderクラッシュだと、黙って何も録れないまま時間が過ぎるため。
    session.watchdog = setTimeout(() => {
      if (!sessions.has(msg.guild.id)) return; // 既に!leave済み
      const voiced = [...session.streams.values()].reduce((a, o) => a + (o._voiceBytes || 0), 0);
      if (voiced === 0) {
        session.channel.send('⚠️ 録音を開始しましたが、**60秒間 音声を1バイトも受信できていません**。\n・VCで誰か発話していますか？\n・bot がミュート/スピーカーミュートされていないか確認してください。\n改善しない場合は `!leave` → `!join` をお試しください。');
      }
    }, 60_000);
    // 接続が切れて復帰できなかった場合も知らせる
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (sessions.has(msg.guild.id)) {
        session.channel.send('⚠️ ボイス接続が切断されました。録音が停止している可能性があります。`!leave` で保存してください。');
      }
    });
  }

  if (msg.content === '!leave') {
    const s = sessions.get(msg.guild.id);
    if (!s) { msg.reply('録音していません。'); return; }
    sessions.delete(msg.guild.id);
    endViewerLink(s);
    if (s.watchdog) clearTimeout(s.watchdog);
    s.connection.destroy();
    // 録音中表示を元に戻す
    await restoreNick(msg.guild, s.prevNick);
    // 全ストリームをclose。閉じる前に録音終了時刻まで無音で埋める
    // （最後に喋った人以外はそこでファイルが終わってしまい、話者間で尺が揃わないため）
    for (const o of s.streams.values()) padSilence(s, o);
    await Promise.all([...s.streams.values()].map((o) => new Promise((r) => o.end(r))));
    // リアルタイム表示の内容も残す（正式な記録は後の transcript.md）
    s.liveStopped = true;
    // 最後の発言の文字起こし・補正が終わるのを少し待つ（最大 20 秒）
    for (let i = 0; i < 40 && (s.liveBusy || s.fixBusy); i++) await new Promise((r) => setTimeout(r, 500));
    if (s.liveLines?.length) {
      // live.json が正本（raw = Whisper の元の結果、text = 補正後）。live.md は読む用
      // 配列は「文字起こしが終わった順」なので、発言の開始時刻順に並べ直して保存する（長い発言ほど後ろにずれるため）
      const lines = s.liveLines.slice().sort((a, b) => a.t - b.t || a.id - b.id)
        .map(({ id, t, doneAt, fixedAt, userId, name, raw, text, fixed }) => ({ id, t, doneAt, fixedAt, userId, name, raw, text, fixed }));
      const fmt = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
      try {
        fs.writeFileSync(path.join(s.sessionDir, 'live.json'), JSON.stringify({ startedAt: new Date(s.startedAt).toISOString(), fixModel: LIVE_FIX_ON ? LIVE_FIX_MODEL : null, lines,
          // 雑音の定型文として外した区間（画面には出さない）
          rejected: (s.liveRejected || []).slice().sort((a, b) => a.t - b.t) }, null, 2));
        fs.writeFileSync(path.join(s.sessionDir, 'live.md'), `# リアルタイム文字起こし（速報・補正後）\n\n${lines.map((l) => `[${fmt(l.t)}] ${l.name}: ${l.text}`).join('\n')}\n`);
      } catch (e) { log('live save failed:', e.message); }
    }

    const durMin = ((Date.now() - s.startedAt) / 60000).toFixed(1);
    await s.channel.send(`⏳ 文字起こし中…（録音${durMin}分・${s.streams.size}人分）`);

    // 安全なファイル名（話者名 + userId 末尾）
    const safe = (str) => String(str).replace(/[^\p{L}\p{N}_-]/gu, '_').slice(0, 40);
    const participants = [];
    // まず全話者を FLAC 化（文字起こしより先に「録音を確実に残す」）
    for (const [userId, out] of s.streams) {
      const pcm = path.join(s.sessionDir, `${userId}.pcm`);
      // 無音パディングでファイルは必ず大きくなるので、ファイルサイズではなく
      // 実発話量で判定する（一言も喋っていない参加者を除外）
      if (!fs.existsSync(pcm) || (out._voiceBytes || 0) < 20000) continue;
      let name = userId;
      try { const m = await s.channel.guild.members.fetch(userId); name = m.displayName; } catch {}
      participants.push({ userId, name });
      const flac = path.join(s.sessionDir, `${safe(name)}_${String(userId).slice(-6)}.flac`);
      await new Promise((res) => {
        spawn('ffmpeg', ['-y', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', pcm, '-c:a', 'flac', flac])
          .on('close', () => res());
      });
      fs.unlinkSync(pcm);
    }

    // セッション情報を保存
    const info = {
      guild: s.channel.guild.name, channel: s.channelName,
      startedAt: new Date(s.startedAt).toISOString(),
      endedAt: new Date().toISOString(), durationMin: Number(durMin),
      participants: participants.map((p) => p.name), pending: true,
    };
    fs.writeFileSync(path.join(s.sessionDir, 'info.json'), JSON.stringify(info, null, 2));

    if (!participants.length) {
      s.channel.send('⚠️ 有効な音声を受信できませんでした。'); return;
    }

    // Whisperサーバーが落ちている場合は録音だけ残し、後で !retry を案内
    if (!(await whisperAlive())) {
      s.channel.send(`⚠️ 文字起こしサーバーが応答しません。**録音は保存済み**です。\nサーバー復帰後に \`!retry\` で文字起こしできます。`);
      log(`pending saved (server down): ${s.sessionDir}`);
      return;
    }
    // サーバー稼働中 → 文字起こし
    try {
      await processSession(s.sessionDir, s.channel, msg.guild);
      log(`done: ${s.sessionDir}`);
    } catch (e) {
      s.channel.send(`⚠️ 文字起こし中にエラー（${e.message}）。**録音は保存済み**。\`!retry\` で再試行できます。`);
    }
  }

  // 未処理(pending)の録音を後から文字起こしする
  if (msg.content === '!retry') {
    const dirs = fs.readdirSync(REC_DIR)
      .map((d) => path.join(REC_DIR, d))
      .filter((d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'info.json'), 'utf8')).pending; } catch { return false; } });
    if (!dirs.length) { msg.reply('未処理の録音はありません。'); return; }
    if (!(await whisperAlive())) { msg.reply('⚠️ 文字起こしサーバーがまだ応答しません。'); return; }
    msg.reply(`⏳ 未処理の録音 ${dirs.length} 件を文字起こしします…`);
    for (const dir of dirs) {
      try { await processSession(dir, msg.channel, msg.guild); }
      catch (e) { msg.channel.send(`（${path.basename(dir)} 失敗: ${e.message}）`); }
    }
  }
});

// 録音中セッションの生存状態（経過時間・話者ごとの実発話量・リアルタイム文字起こし）
const liveView = (s) => ({
    channelName: s.channelName,
    elapsedSec: (Date.now() - s.startedAt) / 1000,
    // 通話中だけ有効な共有リンク（管理画面にだけ出す。閲覧サーバーの API では外す）
    viewUrl: s.viewToken && VIEWER_BASE_URL ? `${VIEWER_BASE_URL}/v/${s.viewToken}` : '',
    speakers: [...s.streams.entries()].map(([userId, o]) => ({
      name: s.names?.get(userId) || userId,
      voiceSec: (o._voiceBytes || 0) / BYTES_PER_SEC,
    })).filter((x) => x.voiceSec > 0),
    live: {
      on: LIVE_ON,
      sid: String(s.startedAt),
      rev: s.liveRev || 0,
      lines: s.liveLines || [],
      queued: s.liveJobs?.length || 0,
      dropped: s.liveDropped || 0,
      errors: s.liveErrors || 0,
      lastError: s.liveLastError || '',
    },
});

// ---- 管理画面 ----
// 録音中の状態は sessions（メモリ上）にしか無いので、bot と同一プロセスで持つ。
startAdminServer({
  hostname: os.hostname(),
  whisperUrl: WHISPER_URL,
  client,
  whisperAlive,
  // 録音中セッションの生存状態（経過時間・話者ごとの実発話量）
  getLiveSessions: () => [...sessions.values()].map(liveView),
  // 管理画面からの文字起こし実行。Discordチャンネルが無くても動くようにする
  retrySession: async (id) => {
    const dir = path.join(REC_DIR, path.basename(id));
    const ch = lastChannel || { send: (m) => log('[admin]', typeof m === 'string' ? m : '(file)') };
    await processSession(dir, ch, null);
  },
  retryAll: async () => {
    const ch = lastChannel || { send: (m) => log('[admin]', typeof m === 'string' ? m : '(file)') };
    const dirs = fs.readdirSync(REC_DIR).map((d) => path.join(REC_DIR, d))
      .filter((d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'info.json'), 'utf8')).pending; } catch { return false; } });
    for (const dir of dirs) { try { await processSession(dir, ch, null); } catch (e) { log('[admin] retry failed:', e.message); } }
  },
}, Number(process.env.ADMIN_PORT) || 8080, process.env.ADMIN_HOST || '127.0.0.1');

// 外部公開用の閲覧サーバー（127.0.0.1 のみで待ち受け、トンネルやリバースプロキシ経由で公開）
if (VIEWER_BASE_URL) startViewerServer({ liveByToken: (t) => { const s = liveByToken(t); return s && liveView(s); } }, VIEWER_PORT);

client.login(process.env.DISCORD_TOKEN);
