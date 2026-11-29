#!/bin/bash
# faster-whisper HTTP サーバーを起動する。
# 前提: このフォルダに .venv があり、requirements.txt（GPU なら requirements-cuda.txt も）を入れてあること。
# 設定は環境変数か、このフォルダの whisper.env（あれば読み込む）で行う。
set -euo pipefail
cd "$(dirname "$0")"
[ -f whisper.env ] && set -a && . ./whisper.env && set +a

: "${WHISPER_HOST:=127.0.0.1}"   # ほかの機械の bot から使うときは、その機械から届くアドレス（LAN / VPN）にする
: "${WHISPER_PORT:=8770}"
export WHISPER_MODEL="${WHISPER_MODEL:-large-v3}"
export WHISPER_DEVICE="${WHISPER_DEVICE:-cuda}"
export WHISPER_COMPUTE="${WHISPER_COMPUTE:-float16}"

PY=.venv/bin/python
# WSL2 では GPU ドライバのライブラリがここにある
[ -d /usr/lib/wsl/lib ] && export PATH="$PATH:/usr/lib/wsl/lib"
# pip で入れた cuBLAS / cuDNN を CTranslate2 が見つけられるようにする（GPU 用の追加パッケージがあるときだけ）
if [ "$WHISPER_DEVICE" != "cpu" ]; then
  NV_LIBS=$("$PY" - <<'PY' 2>/dev/null || true
import importlib, os
dirs = []
for m in ("nvidia.cublas.lib", "nvidia.cudnn.lib"):
    try:
        mod = importlib.import_module(m)
        dirs.append(os.path.dirname(mod.__file__) if getattr(mod, "__file__", None) else list(mod.__path__)[0])
    except Exception:
        pass
print(":".join(dirs))
PY
)
  [ -n "$NV_LIBS" ] && export LD_LIBRARY_PATH="$NV_LIBS${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi

exec "$PY" -m uvicorn whisper_server:app --host "$WHISPER_HOST" --port "$WHISPER_PORT"
