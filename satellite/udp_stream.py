import subprocess
import time

# FFmpeg: capture from ReSpeaker XVF3800 (hw:1,0)
# Explicit -ar 16000 to ensure 16kHz output regardless of ALSA hardware default.
FFMPEG_CMD = [
    "ffmpeg",
    "-f", "alsa",
    "-i", "hw:1,0",
    "-ar", "16000",     # explicit 16kHz — ALSA default for USB may be 48kHz
    "-ac", "1",         # mono
    "-f", "s16le",
    "-loglevel", "error",
    "-hide_banner",
    "udp://10.0.0.101:5002"
]


def start_stream():
    print('Starting UDP audio stream (16kHz)...')
    return subprocess.Popen(FFMPEG_CMD, stderr=subprocess.PIPE, text=True)


def monitor_stream():
    while True:
        process = start_stream()
        for line in process.stderr:
            print(line.strip())
        process.wait()
        print('Stream ended, restarting in 2s...')
        time.sleep(2)


if __name__ == '__main__':
    monitor_stream()
