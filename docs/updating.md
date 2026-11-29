# 更新するときの注意

この bot の録音は、Discord の音声の仕組み（DAVE）と、それに対応した一部のライブラリの版に強く依存しています。
「とりあえず全部最新にする」と、**bot はオンラインなのに録音が 0 バイト**、のように気づきにくい壊れ方をすることがあります。
この文書は、何をどの順で、どう確かめて上げるかをまとめたものです。

## 基本の進め方

1. **録音していない時間に作業します。** 更新中に `!join` されると録音が失われます
2. **元に戻せるようにします。** `package-lock.json` と `requirements*.txt` は git で管理しているので、問題が出たら前のコミットに戻して `npm ci` / `pip install -r` で戻せます。文字起こしサーバーは `.venv` を丸ごと写しておくと、すぐに戻せます
3. **1 つずつ上げます。** 録音 bot と文字起こしサーバーを同時に上げると、壊れたときにどちらが原因か分かりません
4. **下の「更新後の確認」を全部やります。** `!join` できるだけでは不十分です
5. 上げた版と確認した結果を、コミットメッセージに残します

## 録音 bot（Node.js）

### 依存ごとの注意

| パッケージ | 今の版 | 注意 |
|---|---|---|
| `@discordjs/voice` | 0.19.2（固定） | **一番大事。** DAVE の受信は 0.19.2 で直った（それより前は RTP のパディングを外さずに復号して壊れていた）。0.19.2 より下げないこと。上げるときは必ず「更新後の確認」を全部やる |
| `@snazzah/davey` | 0.1.12（固定） | DAVE（MLS）の実装。`@discordjs/voice` が想定する版と組で動く。`@discordjs/voice` の依存の指定を見て、合う版にそろえる |
| `discord.js` | 14.x | 15 は大きな変更があるので、上げるときはコードの書き換えが要る。14 の中で上げるのは比較的安全。準備完了のイベントは `clientReady` を使っている（古い `ready` は非推奨） |
| `@discordjs/opus` | 0.10.x | ネイティブモジュール。**Node.js のメジャー版を上げたら、作り直しが要ることがある**（下の「Node.js を上げるとき」） |
| `prism-media` | 1.3.x | Opus を PCM に戻すのに使う。2.x は API が違うので、上げるならコードの書き換えが要る |
| `libsodium-wrappers` | 0.8.x | 音声の暗号化に使う。Discord は古い暗号化方式を順に廃止しているので、`@discordjs/voice` が求める版にそろえる |
| `dotenv` | 17.x | `.env` を読むだけ。影響は小さい |

`@discordjs/voice` と `@snazzah/davey` は `package.json` で版を固定しています（`^` を付けていません）。`npm update` で勝手に上がらないようにするためです。上げるときは、版を書き換えて `npm install` します。

### Discord 側の変更に気をつける

録音が壊れる原因は、ライブラリの更新だけではありません。Discord 側の変更で、何もしていないのに壊れることもあります。

- 2026 年 3 月の DAVE 必須化では、対応していないライブラリ（Python の discord.py / Pycord の録音拡張など）で録音が軒並み動かなくなりました
- 暗号化方式やボイスゲートウェイの版も、ときどき古いものが廃止されます

そのため、次の場所を時々見ておくと、壊れる前に気づけます。

- [discord.js のリリース](https://github.com/discordjs/discord.js/releases)（`@discordjs/voice` の項目）
- [Snazzah/davey](https://github.com/Snazzah/davey)
- [Discord Developers の Change Log](https://discord.com/developers/docs/change-log)

「録音が急に 0 バイトになった」ときは、まず Discord 側の変更と、`@discordjs/voice` に新しい版が出ていないかを確かめてください。

### Node.js を上げるとき

- `@discordjs/opus` はネイティブモジュールなので、Node.js のメジャー版（22 → 24 など）を上げると読み込めなくなることがあります。上げたら `npm rebuild @discordjs/opus` を実行して、[setup.md](setup.md) の `opus OK` の確認をします
- npm 11 以降では、依存のインストールスクリプトが既定で実行されないことがあります。`@discordjs/opus` が読み込めないときは、`npm install-scripts approve @discordjs/opus` で許可してから `npm rebuild @discordjs/opus` します
- macOS の LaunchDaemon の plist には、node の**絶対パス**を書いています。nvm などで入れていると、パスに版番号が入ります（例: `.../node/v24.22.1/bin/node`）。古い版を消すと、bot は起動に失敗し続けます。Node.js を上げたら plist のパスも書き換え、登録し直してください
- Node.js の対応版は `package.json` の `engines` に書いています

### npm audit の警告が出たとき

`npm audit fix --force` は、メジャー版を上げることがあるので使わないでください。警告の出たパッケージを確かめ、上の表の注意を読んでから、1 つずつ上げます。

## 文字起こしサーバー（Python）

| パッケージ | 今の版 | 注意 |
|---|---|---|
| `faster-whisper` | 1.2.1 | 区間（segment）の項目名が変わると、bot の定型文の判定（`no_speech_prob` を使う）が黙って効かなくなる。上げたら `/transcribe` の返り値に `no_speech_prob` と `avg_logprob` があるか確かめる |
| `ctranslate2` | 4.8.1 | 計算の本体。**CUDA と cuDNN の版との組み合わせが決まっている。** 4.x は CUDA 12 系と cuDNN 9 を使う。新しい世代の GPU（例: Blackwell / sm_120）は、新しい版でないと `no kernel image` のエラーになる |
| `nvidia-cublas-cu12` / `nvidia-cudnn-cu12` | 12.9 / 9.24 | `ctranslate2` が求める版に合わせる。`cu12` の名前どおり CUDA 12 系。CUDA 13 系に移るときは `ctranslate2` の対応を先に確かめる |
| `fastapi` / `uvicorn` / `python-multipart` | 固定 | ファイルの受け取りに `python-multipart` が要る。外すと起動時か受け取り時にエラーになる |

- GPU のドライバを上げたら、`nvidia-smi` で動くことと、`/health` と `/transcribe` が通ることを確かめます
- WSL2 では、Windows 側の NVIDIA ドライバの更新で WSL の GPU も変わります。Windows Update のあとも確かめてください

## モデルを変えるとき

- Whisper のモデル（`large-v3` → `large-v3-turbo` など）を変えると、速さや精度だけでなく、**雑音から作る定型文の傾向も変わります。** 今の判定（`HALLUC_RE` と `no_speech_prob >= 0.25`）は large-v3 の日本語で測って決めたものです。モデルを変えたら、`transcript_rejected.json` と `live.json` の `rejected` を数回分見て、本物の発言を落としていないか、定型文が残っていないかを確かめてください
- 速報の補正に使う Ollama のモデルを変えたら、補正の前後の文字数の差で補正を捨てた件数（ログの `live fix rejected`）を確かめます。急に増えたら、そのモデルは語を落としやすいということです

## 更新後の確認

録音の不具合は、静かに起きるものが多いです。次を全部確かめてください。

1. bot が起動し、`logged in as …` と出る
2. `!join` で入り、「録音開始」と返事がある。60 秒の警告（音声を受信できていない）が**出ない**
3. 2 人以上で、交互に 1 分ほど話す。管理画面の録音中の欄で、話者ごとの発話量が増えていく
4. 速報（`/live`）に発言が出る。`LIVE_FIX=1` なら、少し遅れて補正が入る
5. `!leave` で `transcript.md` が届く。**話者の順番と時刻が実際の会話と合っている**（時刻がずれるのは無音の補い方が壊れたしるし）
6. 15 分を超える録音で、分割して処理されることを確かめる（大きな変更をしたときだけ）
7. 文字起こしサーバーを止めた状態で `!leave` し、録音が `pending` で残ること、サーバーを戻して `!retry` で処理できることを確かめる（大きな変更をしたときだけ）
8. ログに `decode error` が大量に出ていない（DAVE の切り替わりで少し出るのは正常）

問題が出たら、前のコミットに戻して `npm ci`（または `pip install -r requirements.txt`）で戻します。

## 依存の自動更新（Dependabot / Renovate）を使う場合

使っても構いませんが、`@discordjs/voice`・`@snazzah/davey`・`@discordjs/opus`・`ctranslate2`・`nvidia-*` は自動でマージしないでください。上の確認を手でやってから取り込みます。
