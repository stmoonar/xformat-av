#!/usr/bin/env bash
# Download pinned source tarballs into build/work/src and verify their SHA-256.
#   ./build/fetch.sh            download + verify
#   ./build/fetch.sh --record   download + (re)write sources.sha256 (only when bumping versions)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/versions.env"
SRC="$HERE/work/src"; mkdir -p "$SRC"
SUMS="$HERE/sources.sha256"

urls() {
  cat <<URLS
ffmpeg-$FFMPEG_VERSION.tar.xz https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz
libvpx-$LIBVPX_VERSION.tar.gz https://github.com/webmproject/libvpx/archive/refs/tags/v$LIBVPX_VERSION.tar.gz
lame-$LAME_VERSION.tar.gz https://downloads.sourceforge.net/project/lame/lame/$LAME_VERSION/lame-$LAME_VERSION.tar.gz
libogg-$LIBOGG_VERSION.tar.xz https://downloads.xiph.org/releases/ogg/libogg-$LIBOGG_VERSION.tar.xz
libvorbis-$LIBVORBIS_VERSION.tar.xz https://downloads.xiph.org/releases/vorbis/libvorbis-$LIBVORBIS_VERSION.tar.xz
opus-$OPUS_VERSION.tar.gz https://downloads.xiph.org/releases/opus/opus-$OPUS_VERSION.tar.gz
zlib-$ZLIB_VERSION.tar.gz https://github.com/madler/zlib/archive/refs/tags/v$ZLIB_VERSION.tar.gz
cJSON-$CJSON_VERSION.tar.gz https://github.com/DaveGamble/cJSON/archive/refs/tags/v$CJSON_VERSION.tar.gz
URLS
}

record=0; [[ "${1:-}" == "--record" ]] && record=1
[[ $record == 1 ]] && : > "$SUMS"
while read -r name url; do
  f="$SRC/$name"
  if [[ ! -s "$f" ]]; then
    echo "download $name"
    curl -fsSL --retry 3 -o "$f.part" "$url" && mv "$f.part" "$f"
  fi
  sum=$(shasum -a 256 "$f" | cut -d' ' -f1)
  if [[ $record == 1 ]]; then
    echo "$sum  $name  $url" >> "$SUMS"
  else
    want=$(awk -v n="$name" '$2==n{print $1}' "$SUMS")
    [[ "$sum" == "$want" ]] || { echo "SHA-256 mismatch for $name: got $sum, want ${want:-<none>}"; exit 1; }
  fi
done < <(urls)
echo "sources ok"
