# 設定（環境変数）

## 録音 bot（`bot/.env`）

`bot/.env` は起動時に読み込まれます（dotenv）。常駐設定（systemd の `Environment=` など）で渡しても構いません。

| 変数 | 既定値 | 内容 |
|---|---|---|
| `DISCORD_TOKEN` | （必須） | Discord の Bot トークン |
| `WHISPER_URL` | `http://127.0.0.1:8770` | 文字起こしサーバーの URL |
| `RECORDINGS_DIR` | `recordings` | 録音の保存先。相対パスは `bot/` から数える |
| `ADMIN_HOST` | `127.0.0.1` | 管理画面の待ち受けアドレス。認証が無いので、変えるのは VPN のアドレスなどにとどめる |
| `ADMIN_PORT` | `8080` | 管理画面のポート |
| `BOT_LOG_FILE` | `bot.log` | 管理画面の「ログ」で末尾を表示するファイル。常駐設定で標準出力を書き出す先と同じにする |
| `LIVE_TRANSCRIBE` | `1` | 速報（発言ごとのリアルタイム文字起こし）。`0` で無効 |
| `LIVE_HALLUC_FILTER` | `1` | 雑音から出る定型文を落とす。`0` で無効 |
| `LIVE_FIX` | `0` | Ollama による速報の補正。`1` で有効 |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama の URL |
| `LIVE_FIX_MODEL` | `gemma4:12b` | 補正に使うモデル |
| `VIEWER_BASE_URL` | （空） | 閲覧リンクの公開 URL。空なら閲覧リンクの機能ごと止まる |
| `VIEWER_PORT` | `8081` | 閲覧サーバーのポート（待ち受けは常に 127.0.0.1） |
| `VIEWER_MAX_HOURS` | `6` | 閲覧リンクが有効な最長時間 |
| `DAILY_RESTART` | `1` | 録音していない時間帯に、24 時間以上動いていたら自分で終了する。`0` で無効 |
| `DAILY_RESTART_HOURS` | `4-6` | 自分で終了してよい時間帯（ローカル時刻、開始-終了） |
| `TZ` | （OS の設定） | 上の時間帯の基準にする時刻帯（例: `Asia/Tokyo`） |

### コードの中で決めている値

よく変えたくなりそうなものだけ挙げます。変えるときは `bot/bot.js` を直接書き換えてください。

| 名前 | 値 | 内容 |
|---|---|---|
| `CHUNK_SEC` | 900 | 長い録音を何秒ずつに分けて文字起こしサーバーへ送るか |
| `LIVE_MIN_SEC` | 0.6 | 速報に送る発言の最短の長さ。短い音は雑音から存在しない文ができやすい |
| `LIVE_MAX_SEC` | 15 | 話し続けても、この長さで区切って速報に出す |
| `LIVE_MAX_QUEUE` | 20 | 速報の処理待ちの上限。超えたら古いものから捨てる（録音には影響しない） |
| `HALLUC_RE` | 日本語の定型文 | 雑音から出る定型文の判定。日本語以外で使う場合は、その言語の定型文に書き換える |
| `FIX_PROMPT` | 日本語 | 速報の補正に使う指示文 |
| `RECORDING_NICK` | `🔴録音中` | 録音中の bot の表示名 |
| `!join` などの返事 | 日本語 | `messageCreate` の中にある |

## 文字起こしサーバー（`whisper-server/whisper.env`）

`start.sh` が `whisper.env` を読み込みます。環境変数で渡しても構いません。

| 変数 | 既定値 | 内容 |
|---|---|---|
| `WHISPER_HOST` | `127.0.0.1` | 待ち受けるアドレス |
| `WHISPER_PORT` | `8770` | ポート |
| `WHISPER_MODEL` | `large-v3` | モデル。`large-v3-turbo`、`medium`、`small` など。Hugging Face から自動でダウンロードされる |
| `WHISPER_DEVICE` | `cuda` | `cuda` / `cpu` / `auto` |
| `WHISPER_COMPUTE` | `float16` | 計算の精度。GPU は `float16`、CPU は `int8` が目安 |
| `WHISPER_LANGUAGE` | `ja` | 言語。空にすると自動判定（話者の 1 発言ごとに判定するので、短い発言で外れやすい） |
| `WHISPER_MAX_MB` | `200` | 1 回に受け付けるファイルの上限 |
| `HF_HOME` | （Hugging Face の既定） | モデルのキャッシュ場所を変えたいときに使う |

## 文字起こしサーバーの API

録音 bot 以外から使うこともできます。

- `GET /health` → `{"ok": true, "model": "...", "device": "..."}`
- `POST /transcribe`（multipart/form-data）
  - `file`: WAV か FLAC
  - `name`: 任意の名前（ログ用）
  - 返り値:

```json
{
  "name": "test",
  "text": "全文",
  "duration": 12.3,
  "segments": [
    { "start": 0.0, "end": 2.4, "text": "こんにちは", "no_speech_prob": 0.01, "avg_logprob": -0.2, "compression_ratio": 1.1 }
  ]
}
```

`no_speech_prob` と `avg_logprob` は、bot が雑音から出た定型文を落とすのに使います。
