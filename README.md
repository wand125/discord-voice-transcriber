# discord-voice-transcriber

Discord のボイスチャンネルの会話を**話者ごとに録音し、faster-whisper で文字起こし**して、テキストチャンネルに投稿する bot です。
2026 年 3 月から Discord の通話は DAVE（エンドツーエンド暗号化）が必須になりました。この bot は、その環境で録音できることを実際に運用して確かめています。

A Discord bot that records voice channels per speaker (with DAVE / E2EE support) and transcribes them with faster-whisper. Documentation is in Japanese.

## できること

- `!join` で、自分のいるボイスチャンネルに bot が入り、話者ごとに録音を始めます（録音中は bot の表示名が「🔴録音中」になります）
- `!leave` で録音を止め、話者ごとに文字起こしして、時刻・話者名つきの Markdown ファイルを投稿します
- 文字起こしサーバーが止まっていても録音は残ります。復旧後に `!retry` で文字起こしできます
- 録音中は、発言ごとの速報（リアルタイム文字起こし）を管理画面で見られます
- 任意で、通話中だけ有効な閲覧リンクを発行して、参加者がブラウザで速報を見られます
- 任意で、ローカル LLM（Ollama）で速報の句読点などを軽く整えます
- 雑音から Whisper が作りがちな定型文（「ご視聴ありがとうございました」など）を落とします

## 構成

```
[Discord ボイスチャンネル]
        │ DAVE で暗号化された Opus（話者ごと）
        ▼
[録音 bot: Node.js（bot/）]
  ├ @discordjs/voice 0.19.2 + @snazzah/davey … DAVE の復号と話者ごとの受信
  ├ 話者ごとに PCM を追記 → ffmpeg で FLAC にする
  ├ 管理画面（127.0.0.1:8080、認証なし）
  └ 任意: 閲覧ページ（127.0.0.1:8081、通話中だけ有効なトークン付き URL）
        │ HTTP（FLAC / WAV を POST）
        ▼
[文字起こしサーバー: Python（whisper-server/）]
  └ faster-whisper（既定 large-v3）。GPU 推奨、CPU でも動く
        │ JSON（区間ごとの時刻・本文・信頼度）
        ▼
[録音 bot] → 整形して Discord に投稿（常に .md 添付）
```

録音 bot と文字起こしサーバーは、同じ機械でも別の機械でも動きます。例: 録音は Mac、文字起こしは GPU のある Linux / WSL2。

## 必要なもの

| 用途 | 必要なもの |
|---|---|
| 録音 bot | Node.js 22.12 以上（運用実績は 24）、ffmpeg、Discord の Bot アカウント |
| 文字起こしサーバー | Python 3.10 以上（運用実績は 3.12）。GPU なら NVIDIA（CUDA 12 系のドライバ） |
| 任意 | Ollama（速報の補正）、Cloudflare Tunnel などの公開手段（閲覧リンク） |

## 導入

手順は [docs/setup.md](docs/setup.md) にまとめています。最短の流れは次のとおりです。

```bash
git clone <このリポジトリ>
cd discord-voice-transcriber

# 1. 文字起こしサーバー
cd whisper-server
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt          # GPU なら requirements-cuda.txt も
cp whisper.env.example whisper.env                  # 必要なら編集
./start.sh                                          # 初回はモデルのダウンロードに時間がかかる

# 2. 録音 bot（別の端末で）
cd bot
npm ci
cp .env.example .env && chmod 600 .env              # DISCORD_TOKEN を書く
node bot.js
```

## ドキュメント

| 文書 | 内容 |
|---|---|
| [docs/setup.md](docs/setup.md) | 導入手順（Discord の設定、各サーバーの準備、常駐化） |
| [docs/configuration.md](docs/configuration.md) | 環境変数の一覧 |
| [docs/operations.md](docs/operations.md) | 使い方、保存されるデータ、管理画面、閲覧リンク、異常時の通知 |
| [docs/updating.md](docs/updating.md) | ライブラリやモデルを更新するときの注意 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | よくある問題と、実際に踏んだ落とし穴 |
| [docs/privacy.md](docs/privacy.md) | 録音の同意と、録音データの扱い |
| [SECURITY.md](SECURITY.md) | 公開範囲の注意と、脆弱性の連絡方法 |

## 大事な注意

- **録音する前に、参加者全員の同意を得てください。** Discord の開発者ポリシーと、多くの国や地域の法律で求められます。詳しくは [docs/privacy.md](docs/privacy.md)
- **管理画面には認証がありません。** インターネットに出さないでください（既定では 127.0.0.1 だけで待ち受けます）
- **文字起こしサーバーにも認証がありません。** 信頼できるネットワーク（同じ機械、LAN、VPN）の中だけで使ってください
- `@discordjs/voice` と `@snazzah/davey` の版は固定しています。DAVE の受信はこの 2 つの版に強く依存するので、上げる前に [docs/updating.md](docs/updating.md) を読んでください

## ライセンス

[MIT](LICENSE)
