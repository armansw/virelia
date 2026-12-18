#!/usr/bin/env python3
"""Transcribe a voice/audio file locally using ffmpeg + faster-whisper (bypasses PyAV version mismatch)."""

import subprocess
import sys
import numpy as np
from faster_whisper import WhisperModel

if len(sys.argv) < 2:
    sys.exit("Usage: transcribe.py <audio_path>")

audio_path = sys.argv[1]

# Decode any browser/Telegram format (webm, ogg, mp4, m4a, wav, mp3) to 16kHz mono float32 PCM
proc = subprocess.run(
    [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        audio_path,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "f32le",
        "pipe:1",
    ],
    capture_output=True,
    check=False,
)

if proc.returncode != 0 or not proc.stdout:
    err = proc.stderr.decode("utf-8", errors="replace").strip()
    sys.exit(f"ffmpeg decode failed: {err or 'empty audio'}")

audio = np.frombuffer(proc.stdout, dtype=np.float32)
if audio.size < 1600:
    print("")
    sys.exit(0)

model = WhisperModel("tiny", device="cpu", compute_type="int8")
segments, _ = model.transcribe(audio, beam_size=1, vad_filter=True)
text = " ".join(seg.text.strip() for seg in segments).strip()
print(text)
