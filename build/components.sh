# FFmpeg component whitelist. Derived from every command xFormat.space builds (see PLAN.md §2.3).
# The compat engine only runs when the browser cannot read a file, so decoders are broad;
# encoders are only what the site outputs. H.264 is encoded by the browser (WebCodecs), never here.

DECODERS="
h264 hevc mpeg4 msmpeg4v1 msmpeg4v2 msmpeg4v3 h263 h263i h263p flv vp6 vp6f vp6a vp8 vp9
mpeg1video mpeg2video wmv1 wmv2 wmv3 vc1 theora prores mjpeg mjpegb dvvideo
svq1 svq3 cinepak msvideo1 qtrle rawvideo png gif bmp webp
aac aac_latm mp3float mp2float mp1float ac3 eac3 dca wmav1 wmav2 wmapro vorbis opus flac alac
amrnb amrwb pcm_s16le pcm_s16be pcm_s24le pcm_s24be pcm_s32le pcm_f32le pcm_f64le pcm_u8
pcm_alaw pcm_mulaw adpcm_ima_wav adpcm_ima_qt adpcm_ms
"

ENCODERS="libvpx_vp8 aac libmp3lame libvorbis libopus flac pcm_s16le png gif"

DEMUXERS="
mov matroska avi flv asf mpegts mpegps mpegvideo m4v ogg mp3 aac ac3 eac3 dts wav w64 aiff caf flac amr
gif image2 image_png_pipe
"

MUXERS="mp4 mov ipod matroska webm avi flv mp3 adts wav ogg opus flac gif image2 image2pipe"

PARSERS="
h264 hevc aac aac_latm mpegaudio mpeg4video mpegvideo vc1 ac3 dca vorbis opus flac vp8 vp9 png gif mjpeg h263
"

BSFS="
aac_adtstoasc h264_mp4toannexb hevc_mp4toannexb extract_extradata mpeg4_unpack_bframes
vp9_superframe vp9_superframe_split null
"

FILTERS="
scale crop pad setsar fps format transpose hflip vflip setpts select split palettegen paletteuse concat trim null
aresample aformat anullsrc aevalsrc atrim atempo asetrate volume alimiter afade areverse anull asetpts asplit
"

PROTOCOLS="file"
# (buffer / buffersink / abuffer / abuffersink are always built by libavfilter.)
