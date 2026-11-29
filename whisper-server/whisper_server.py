"""faster-whisper HTTP サーバー（Discord 録音 bot の文字起こし層）。
起動時にモデル（既定 large-v3）を読み込んで常駐。POST /transcribe でWAV/FLACを受け取り、
セグメント(時刻付き)+全文を返す。長時間音声もfaster-whisperが内部でチャンク処理。

環境変数:
  WHISPER_MODEL    モデル名（large-v3 / large-v3-turbo / medium / small など）。既定 large-v3
  WHISPER_DEVICE   cuda / cpu / auto。既定 cuda
  WHISPER_COMPUTE  float16（GPU）/ int8（CPU）/ int8_float16 など。既定 float16
  WHISPER_LANGUAGE 言語コード。既定 ja。空にすると自動判定
  WHISPER_MAX_MB   受け付ける1ファイルの上限（MB）。既定 200

認証は無い。待ち受けるアドレスは start.sh の WHISPER_HOST で決まる（既定 127.0.0.1）。
"""
import os, tempfile, logging
from fastapi import FastAPI, UploadFile, Form, HTTPException
from faster_whisper import WhisperModel

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("whisper-server")

MODEL = os.getenv("WHISPER_MODEL", "large-v3")
DEVICE = os.getenv("WHISPER_DEVICE", "cuda")
COMPUTE = os.getenv("WHISPER_COMPUTE", "float16")
LANGUAGE = os.getenv("WHISPER_LANGUAGE", "ja") or None
MAX_BYTES = int(float(os.getenv("WHISPER_MAX_MB", "200")) * 1024 * 1024)
log.info(f"loading {MODEL} {DEVICE} {COMPUTE} ...")
model = WhisperModel(MODEL, device=DEVICE, compute_type=COMPUTE)
log.info("model loaded")

app = FastAPI()


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL, "device": DEVICE}


@app.post("/transcribe")
async def transcribe(file: UploadFile, name: str = Form("")):
    data = await file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="file too large")
    suffix = os.path.splitext(file.filename or "a.wav")[1] or ".wav"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tf:
        tf.write(data)
        tmp = tf.name
    try:
        segments, info = model.transcribe(
            tmp, language=LANGUAGE, vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=500),
        )
        # 信頼度も返す（bot が雑音から出る定型文を落とすのに使う。既存の利用者には追加項目なので影響なし）
        segs = [{"start": s.start, "end": s.end, "text": s.text,
                 "no_speech_prob": round(s.no_speech_prob, 4), "avg_logprob": round(s.avg_logprob, 4),
                 "compression_ratio": round(s.compression_ratio, 3)} for s in segments]
        text = "".join(s["text"] for s in segs).strip()
        log.info(f"{name}: {info.duration:.1f}s -> {len(text)}字")
        return {"name": name, "segments": segs, "text": text, "duration": info.duration}
    finally:
        os.unlink(tmp)
