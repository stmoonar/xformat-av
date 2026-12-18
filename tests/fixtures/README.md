# Test fixtures

Real public-domain / CC0 material only (copied from the xFormat.space test fixtures). No generated or synthetic media.

| File | Source | License | Notes |
| --- | --- | --- | --- |
| `apollo11-clip.mp4` | [NASA Image and Video Library: Apollo_11_Intro_720p](https://images.nasa.gov/details/Apollo_11_Intro_720p) (`~mobile.mp4`), 8 s from 0:20, stream copy | Public domain (NASA) | H.264 320×180 + AAC 22.05 kHz stereo |
| `apollo11-clip.mov` | `apollo11-clip.mp4` remuxed (stream copy) | Public domain (NASA) | Same streams in a MOV container |
| `apollo11-clip.mp3` | Audio of `apollo11-clip.mp4`, MP3 96 kb/s | Public domain (NASA) | |
| `apollo11-clip-portrait.mp4` | `apollo11-clip.mp4` cropped to 100×180, 4 s, re-encoded | Public domain (NASA) | Different size, for concat tests |
| `apollo11-clip-rot90.mp4` | `apollo11-clip.mp4` with a 90° display rotation tag (`-display_rotation 90 -c copy`), pixels unchanged | Public domain (NASA) | Rotated phone video: autorotate and tag copy |
| `cake-small.png` | Derived from [Wikimedia Commons: "25 Jahre Wikipedia"-Torte.jpg](https://commons.wikimedia.org/wiki/File:%2225_Jahre_Wikipedia%22-Torte.jpg), resized to 320 px | CC0 | Still picture for picture + audio → video |
| `apollo11-clip.gif` | `apollo11-clip.mp4`: `ffmpeg -ss 1 -t 2 -i … -vf "fps=10,scale=160:-1:flags=lanczos"` | Public domain (NASA) | 160×90, 2 s animated GIF, for GIF → MP4 |
| `apollo11-clip-hevc.avi` | `apollo11-clip.mp4` re-encoded: `-c:v libx265 -x265-params bframes=4 -tag:v HEVC -crf 30 -c:a libmp3lame -b:a 96k` | Public domain (NASA) | HEVC with B-frames in AVI: the container keeps only decode times, so the last frames out of the decoder have no timestamp |
