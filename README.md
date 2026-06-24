# swim

Web UI for downloading audio directly to a Shokz x20 bone conduction headphone (or any USB mass storage device).

Paste a YouTube/SoundCloud/etc. URL, hit download — yt-dlp fetches and converts it to MP3 and writes it straight to the mounted device.

## Requirements

- Node.js
- [yt-dlp](https://github.com/yt-dlp/yt-dlp)
- [ffmpeg](https://ffmpeg.org/)

## Setup

```bash
cp .env.example .env   # edit paths to match your system
cd server && npm install
node index.js
```

Open `http://localhost:5185` (or whatever port you set).

## .env

| Variable     | Default              | Description                        |
|--------------|----------------------|------------------------------------|
| `PORT`       | `5185`               | HTTP port                          |
| `MOUNT_PATH` | `/mnt/sandisk`       | Mount point of the target device   |
| `YTDLP`      | `yt-dlp`             | Path to yt-dlp binary              |
| `FFMPEG`     | `ffmpeg`             | Path to ffmpeg binary              |

## systemd

A sample unit file is at `swim-web.service`. Copy it to `/etc/systemd/system/` and run `systemctl enable --now swim-web`.
