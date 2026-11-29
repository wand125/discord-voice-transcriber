# 導入手順

この文書では、何もない状態から「Discord で `!join` → 会話 → `!leave` → 文字起こしが届く」までを順に説明します。
作業は次の 5 段階です。

1. Discord で Bot を作り、サーバーに招待する
2. 文字起こしサーバー（`whisper-server/`）を用意する
3. 録音 bot（`bot/`）を用意する
4. 動作を確かめる
5. 常駐させる（自動起動）

任意の機能（速報の補正、閲覧リンク）は最後に説明します。

---

## 0. 構成を決める

録音 bot と文字起こしサーバーを、同じ機械で動かすか、別の機械で動かすかを決めます。

| 構成 | 向いている場合 | `WHISPER_URL` の例 |
|---|---|---|
| 同じ機械 | GPU のある 1 台で全部やる。CPU だけで小さいモデルを使う | `http://127.0.0.1:8770` |
| 別の機械 | 録音は常時起動の Mac / 小型 PC、文字起こしは GPU 機 | `http://192.168.1.20:8770` や VPN のアドレス |

文字起こしサーバーには認証がありません。別の機械で動かすときは、LAN か VPN（Tailscale、WireGuard など）の中だけでつなぎ、インターネットには出さないでください。

### 文字起こしの速さの目安

- **NVIDIA GPU + large-v3（float16）:** VRAM を約 5GB 使います。1 時間の録音が数分で終わります。日本語の精度は一番良いです
- **CPU + small / medium（int8）:** GPU が無くても動きますが、録音の長さと同じくらいかそれ以上かかります。精度も下がります
- Apple Silicon の GPU は faster-whisper（CTranslate2）では使えません。Mac だけで動かすなら CPU になります

---

## 1. Discord で Bot を作る

1. [Discord Developer Portal](https://discord.com/developers/applications) で「New Application」を押し、名前を付けて作ります
2. 左の「Bot」を開きます
   - 「Reset Token」でトークンを発行し、控えておきます。**トークンは誰にも見せず、git にも入れないでください**。漏れたらすぐに Reset します
   - 「Privileged Gateway Intents」の **Message Content Intent** をオンにします（`!join` などの文字を読むため）
   - 「Public Bot」はオフにしておくと、他人に勝手に招待されません
3. 左の「OAuth2」→「URL Generator」を開きます
   - Scopes: `bot`
   - Bot Permissions: 下の表の 5 つ
4. 作られた URL をブラウザで開き、使うサーバーに招待します

| 権限 | 使い道 |
|---|---|
| View Channels | チャンネルを見る |
| Send Messages | 結果やお知らせを投稿する |
| Attach Files | 文字起こしを .md ファイルで投稿する |
| Connect | ボイスチャンネルに入る |
| Change Nickname | 録音中に表示名を「🔴録音中」にする（無くても録音はできる） |

URL を手で作る場合は `https://discord.com/oauth2/authorize?client_id=<アプリのID>&scope=bot&permissions=68193280` です（上の 5 つの権限の合計値）。

---

## 2. 文字起こしサーバーを用意する

`whisper-server/` を、文字起こしに使う機械に置きます。以下は Linux / WSL2 の例です。macOS でも CPU なら同じ手順で動きます。

### 2-1. Python の環境を作る

```bash
cd whisper-server
python3 -m venv .venv
.venv/bin/pip install -U pip
.venv/bin/pip install -r requirements.txt
```

NVIDIA GPU を使う場合は、続けて cuBLAS と cuDNN も入れます。CTranslate2 は PyTorch とは別にこれらを必要とします。

```bash
.venv/bin/pip install -r requirements-cuda.txt
```

GPU のドライバが入っているかは `nvidia-smi` で確かめます。WSL2 では Windows 側の NVIDIA ドライバがそのまま使われるので、WSL の中にドライバを入れる必要はありません。

### 2-2. 設定する

```bash
cp whisper.env.example whisper.env
```

`whisper.env` を開き、必要なところだけ変えます。

| 項目 | GPU の例 | CPU の例 |
|---|---|---|
| `WHISPER_MODEL` | `large-v3` | `small` か `medium` |
| `WHISPER_DEVICE` | `cuda` | `cpu` |
| `WHISPER_COMPUTE` | `float16` | `int8` |
| `WHISPER_HOST` | 別の機械の bot から使うなら、その機械から届くアドレス | 同じ機械なら `127.0.0.1` のまま |

`WHISPER_HOST=0.0.0.0` にするとすべてのネットワークから届くようになります。その場合はファイアウォールで、bot の機械以外から 8770 番に届かないようにしてください。

### 2-3. 起動して確かめる

```bash
./start.sh
```

初回はモデルのダウンロード（large-v3 で約 3GB）があるので、数分かかります。`model loaded` と出たら準備完了です。別の端末から確かめます。

```bash
curl http://127.0.0.1:8770/health
# {"ok":true,"model":"large-v3","device":"cuda"}

# 手元の音声ファイルで試す（WAV か FLAC）
curl -F file=@sample.wav -F name=test http://127.0.0.1:8770/transcribe
```

`libcublas.so.12` が見つからないというエラーが出たら、[troubleshooting.md](troubleshooting.md) を見てください。

---

## 3. 録音 bot を用意する

`bot/` を、録音に使う機械に置きます。この機械は通話中ずっと起動している必要があります。

### 3-1. Node.js と ffmpeg を入れる

- Node.js 22.12 以上（LTS 推奨）。`node -v` で確かめます
- ffmpeg。`ffmpeg -version` で確かめます
  - macOS: `brew install ffmpeg`
  - Ubuntu / Debian: `sudo apt install ffmpeg`

### 3-2. 依存を入れる

```bash
cd bot
npm ci
```

`npm ci` は `package-lock.json` のとおりの版を入れます。`npm install` だと版が変わることがあるので、最初は `npm ci` を使ってください。

npm 11 以降では、`@discordjs/opus` のインストールスクリプトについて警告が出ることがあります。そのあと次のコマンドで `opus OK` と出れば問題ありません。

```bash
node -e 'const O=require("@discordjs/opus");new O.OpusEncoder(48000,2);console.log("opus OK")'
```

失敗する場合は [troubleshooting.md](troubleshooting.md) の「Opus が読み込めない」を見てください。

### 3-3. 設定する

```bash
cp .env.example .env
chmod 600 .env
```

`.env` を開き、少なくとも次の 2 つを書きます。

```
DISCORD_TOKEN=（1 で控えたトークン）
WHISPER_URL=http://127.0.0.1:8770
```

ほかの設定は [configuration.md](configuration.md) にあります。最初は既定のままで構いません。

### 3-4. 起動する

```bash
node bot.js
```

`logged in as <bot の名前>` と出れば Discord に接続できています。管理画面は `http://127.0.0.1:8080/` で開けます。

---

## 4. 動作を確かめる

1. Discord で、自分がボイスチャンネルに入ります
2. 同じサーバーのテキストチャンネルで `!join` と送ります
   - bot がボイスチャンネルに入り、「録音開始」と返事をします
   - 表示名が「🔴録音中」に変わります（Change Nickname の権限があるとき）
3. 20〜30 秒ほど話します。できれば 2 人で交互に話すと、話者ごとの時刻がそろうかも確かめられます
4. 管理画面の「リアルタイム文字起こし」に、発言が数秒遅れで出ることを確かめます
5. `!leave` と送ります
   - 「文字起こし中…」のあと、`transcript_….md` が投稿されます
   - `bot/recordings/` に、話者ごとの FLAC と `transcript.md` ができています

60 秒たっても音声が届かないときは、bot が「音声を 1 バイトも受信できていません」と知らせます。[troubleshooting.md](troubleshooting.md) を見てください。

---

## 5. 常駐させる

bot と文字起こしサーバーは、落ちても自動で立ち上がるようにしておきます。
bot には、長く動かすと音声接続がつながらなくなる問題への対策として、録音していない早朝に自分で終了する仕組みがあります（`DAILY_RESTART`）。これは、終了したあと自動で再起動されることが前提です。

### 文字起こしサーバー（Linux / WSL2 の systemd）

```bash
sudo cp -r whisper-server /opt/whisper-server       # 置き場所は自由。下の unit ファイルと合わせる
sudo useradd -r -s /usr/sbin/nologin whisper        # 専用ユーザー（任意）
sudo chown -R whisper: /opt/whisper-server
sudo cp deploy/linux/whisper-server.service /etc/systemd/system/
sudoedit /etc/systemd/system/whisper-server.service # User とパスを確認
sudo systemctl daemon-reload
sudo systemctl enable --now whisper-server
journalctl -u whisper-server -f                     # ログ
```

- 専用ユーザーで動かす場合、モデルのキャッシュはそのユーザーのホーム（`~/.cache/huggingface`）に置かれます。ホームが無いユーザーなら、unit ファイルに `Environment=HF_HOME=/opt/whisper-server/.cache` を足してください
- WSL2 で systemd を使うには、`/etc/wsl.conf` に `[boot]` と `systemd=true` が要ります。Windows の再起動後に WSL を自動で起動するには、Windows のタスク スケジューラなどで `wsl.exe` を起動しておく必要があります

### 録音 bot（macOS の LaunchDaemon）

`deploy/macos/com.example.discord-voice-transcriber.plist` の `__NODE__`・`__REPO__`・`__USER__` を置き換えて使います。

```bash
which node          # __NODE__ に入れる絶対パス
pwd                 # リポジトリの場所（__REPO__）
whoami              # __USER__

sed -e "s|__NODE__|$(which node)|" -e "s|__REPO__|$(pwd)|g" -e "s|__USER__|$(whoami)|" \
  deploy/macos/com.example.discord-voice-transcriber.plist > /tmp/dvt.plist
sudo cp /tmp/dvt.plist /Library/LaunchDaemons/com.example.discord-voice-transcriber.plist
sudo chown root:wheel /Library/LaunchDaemons/com.example.discord-voice-transcriber.plist
sudo launchctl bootstrap system /Library/LaunchDaemons/com.example.discord-voice-transcriber.plist
```

- 止める: `sudo launchctl bootout system/com.example.discord-voice-transcriber`
- コードを更新したあとの反映: bot のプロセスを終了させれば、KeepAlive で新しいコードが起動します（`pkill -f 'node .*bot/bot.js'`）
- LaunchDaemon はログインしていなくても起動します。ログインしているときだけ動けばよいなら、`~/Library/LaunchAgents/` に置いて `launchctl bootstrap gui/$(id -u) …` でも構いません
- nvm で入れた Node.js を使う場合、`__NODE__` は版番号を含むパスになります。Node.js を上げたら plist も書き換えてください（[updating.md](updating.md)）

### 録音 bot（Linux の systemd）

`deploy/linux/discord-voice-transcriber.service` の User とパスを直して、上の文字起こしサーバーと同じ手順で登録します。

---

## 任意の機能

### 速報の補正（Ollama）

速報（リアルタイム文字起こし）の句読点、つなぎ言葉、明らかな同音の誤変換だけを、ローカル LLM で整えます。正式な記録（`!leave` 後の `transcript.md`）には使いません。

1. [Ollama](https://ollama.com/) を入れ、モデルを取得します（例: `ollama pull gemma4:12b`）。日本語が得意なモデルを選んでください
2. `.env` に書きます

```
LIVE_FIX=1
OLLAMA_URL=http://127.0.0.1:11434
LIVE_FIX_MODEL=gemma4:12b
```

LLM は語を落とすことがあるので、補正の前後で文字数が 15% より大きく変わったときは補正を捨て、元の文を出します。補正前の文は `live.json` の `raw` に残ります。

### 通話中だけ有効な閲覧リンク

管理画面に入れない参加者にも、速報をブラウザで見てもらうための機能です。`!join` のたびにランダムなトークン（192 ビット）を作り、`<VIEWER_BASE_URL>/v/<トークン>` をテキストチャンネルに投稿します。`!leave`、bot の再起動、`VIEWER_MAX_HOURS`（既定 6 時間）のどれかで無効になります。

1. 閲覧サーバーは `127.0.0.1:8081` で待ち受けます。これを HTTPS でインターネットに出す手段を用意します
   - Cloudflare Tunnel の例: `deploy/cloudflared/config.example.yml`（`/v/` 以外は 404 にしています）
   - Tailscale Funnel、Caddy / nginx のリバースプロキシでも構いません
2. `.env` に公開した URL を書きます

```
VIEWER_BASE_URL=https://live.example.com
```

注意:

- リンクを知っている人は誰でも見られます（ログインはありません）。通話の外に転送しないよう、投稿にも書いています
- 公開するのは閲覧サーバー（8081）だけにしてください。**管理画面（8080）は絶対に公開しないでください**
- `VIEWER_BASE_URL` を空にすると、リンクの発行も閲覧サーバーも止まります
