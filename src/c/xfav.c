/*
 * xformat-av: a small, single-threaded media processing loop on top of the FFmpeg libraries.
 *
 * Why not the FFmpeg command-line program: since FFmpeg 6.0 it needs threads, and this engine must run
 * without SharedArrayBuffer (no COOP/COEP). The libraries work fine without threads, so this file
 * reimplements the small part of the command-line behaviour that is needed, as a step function that
 * JavaScript calls in a loop:
 *
 *   xf_open(spec_json)   set up inputs, the filter graph, encoders and the output
 *   xf_step()            do a small amount of work and return an event (see XF_* below)
 *   xf_close()           free everything
 *
 * Between steps JavaScript can wait for asynchronous work (the browser's H.264 encoder), check for
 * cancellation and report progress. That gives natural back-pressure without Asyncify.
 *
 * H.264 is never encoded here: frames for an "h264" output stream are handed to JavaScript
 * (XF_VIDEO_FRAME), which encodes them with WebCodecs and passes the packets back (xf_push_packet).
 *
 * Licensed under the GNU Lesser General Public License v2.1 or later (see LICENSE).
 */
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten.h>

#include <cjson/cJSON.h>
#include <libavcodec/avcodec.h>
#include <libavfilter/avfilter.h>
#include <libavfilter/buffersink.h>
#include <libavfilter/buffersrc.h>
#include <libavformat/avformat.h>
#include <libavutil/avstring.h>
#include <libavutil/bprint.h>
#include <libavutil/channel_layout.h>
#include <libavutil/display.h>
#include <libavutil/fifo.h>
#include <libavutil/imgutils.h>
#include <libavutil/intreadwrite.h>
#include <libavutil/macros.h>
#include <libavutil/opt.h>
#include <libavutil/pixdesc.h>

/* ---- events returned by xf_step() ---- */
#define XF_AGAIN 0          /* progress was made; call again */
#define XF_VIDEO_FRAME 1    /* a frame for the browser encoder is ready (xf_frame_*) */
#define XF_ENCODER_CONFIG 2 /* configure the browser encoder for xf_event_ost() (xf_ost_info) */
#define XF_VIDEO_FLUSH 3    /* flush the browser encoder for xf_event_ost(), push its packets, then step */
#define XF_DONE 4           /* output finished and closed */
#define XF_DECODER_QUERY 5  /* may the browser decode input stream xf_event_ost()? answer with xf_set_js_decoder */
#define XF_AUDIO_PACKET 6   /* an AAC packet for the browser decoder (xf_packet_*) */
#define XF_AUDIO_EOF 7      /* flush the browser decoder for xf_event_ost(), push its output, then xf_js_decoder_done */
/* negative values: error, message in xf_error() */

EM_JS(void, xf_js_log, (int level, const char *msg), {
  if (Module.onLog) Module.onLog(level, UTF8ToString(msg));
});

/* ------------------------------------------------------------------------------------------ */

typedef struct InputStream {
  int file, index, global;
  AVStream *st;
  int decode;             /* feeds the filter graph */
  int copy_osts[16];
  int nb_copy;
  AVCodecContext *dec;
  AVFilterContext *src;   /* buffersrc, once the graph is configured */
  AVFifo *pending;        /* frames decoded before the graph was configured */
  int ready;              /* has a first frame (or reached EOF) */
  int eof;                /* decoder flushed and source closed */
  int64_t last_pts;       /* in st->time_base: where the next frame starts, for frames without pts */
  int64_t last_end;       /* in the filter source's time base (video: st->time_base, audio: 1/sample_rate):
                             end of the last frame sent to the graph (EOF timestamp) */
  /* audio frames into the graph (audio_ts_process): timestamps of the previous frame and the rescale
     residue, both in a_tb */
  AVRational a_tb;
  int64_t a_last_pts, a_last_dur, a_delta;
  int consumer_ost;       /* simple chain: output stream fed by this input stream, or -1 */
  AVFilterContext *consumer_ctx; /* filter_complex input pad */
  int consumer_pad;
  int copy_started;
  int js_dec;             /* AAC decoded by the browser: 1 = asking, 2 = yes, -1 = no (wasm decoder) */
  int js_eof_pending;
  AVFifo *js_trims;       /* per packet sent to the browser: what FFmpeg's decoder would drop */
  int js_skip;            /* samples still to drop from the start; like the decoder's skip_samples it
                             runs across frames (a discarded frame uses up its share) */
} InputStream;

/* Container instructions the browser decoder does not see: packets marked "discard" (edit-list pre-roll)
   and AV_PKT_DATA_SKIP_SAMPLES (encoder delay / padding). FFmpeg's decoders apply them; so do we. */
typedef struct JsTrim {
  int64_t pts_us;
  int skip_start, skip_end, discard, has_skip;
} JsTrim;

typedef struct InputFile {
  AVFormatContext *ic;
  int64_t ts_offset;      /* AV_TIME_BASE units, added to every timestamp */
  int64_t recording_time; /* -t, AV_TIME_BASE units, or INT64_MAX */
  int64_t start_time;     /* -ss, AV_TIME_BASE units */
  int eof;
  int first_ist;          /* global index of stream 0 */
  int needed;             /* some stream is decoded or copied */
  int loops_left;         /* -stream_loop: remaining extra passes (-1 = forever) */
  int64_t max_end;        /* AV_TIME_BASE, largest packet end on the output timeline (after the offset) */
  int64_t pass_origin;    /* output time at which the current pass started */
} InputFile;

typedef struct OutputStream {
  int index;
  enum AVMediaType type;
  AVStream *st;
  int source;             /* global input stream index, or -1 for a filter_complex label */
  char label[64];
  int copy;
  int js;                 /* encoded by the browser (H.264) */
  const AVCodec *codec;
  AVCodecContext *enc;
  AVFilterContext *sink;
  AVFilterContext *label_ctx;  /* filter_complex output pad */
  int label_pad;
  cJSON *conf;            /* "video" / "audio" / "other" object from the spec */
  int finished;           /* no more input wanted */
  int flushed;
  int has_extradata;
  int64_t frames;
  int64_t max_frames;
  int64_t last_end_us;    /* end time of the last frame / packet sent to the muxer */
} OutputStream;

static struct {
  cJSON *spec;
  InputFile *files;
  int nb_files;
  InputStream *ists;
  int nb_ists;
  OutputStream *osts;
  int nb_osts;
  AVFormatContext *oc;
  AVDictionary *mux_opts;
  AVFilterGraph *graph;
  AVFilterInOut *fc_ins, *fc_outs;
  int need_graph;
  int graph_ready;
  int header_written;
  AVFifo *mux_queue;      /* packets waiting for the header (browser encoder extradata) */
  int state;
  int shortest;
  int64_t shortest_end_us;
  int64_t out_time_us;
  int64_t expected_us;    /* expected output length for progress, 0 = unknown */
  int read_rr;
  int events[64];
  int event_osts[64];
  int nb_events;
  int event_ost;
  /* frame handed to JavaScript */
  uint8_t *frame_buf;
  int frame_buf_size, frame_size, frame_w, frame_h;
  double frame_pts_us, frame_dur_us;
  AVFrame *frame;
  AVPacket *pkt;
  AVPacket *js_pkt;       /* packet handed to the browser decoder */
  char error[1024];
} J;

enum { ST_IDLE, ST_INIT, ST_RUN, ST_FLUSH, ST_DONE, ST_FAILED };

/* ------------------------------------------------------------------------------------------ */

/* FFmpeg logs lines in pieces; collect them and pass whole lines to JavaScript. */
static void log_cb(void *avcl, int level, const char *fmt, va_list vl) {
  static int print_prefix = 1;
  static char acc[2048];
  static size_t acc_len = 0;
  static int acc_level = AV_LOG_INFO;
  char part[1024];
  if (level > av_log_get_level()) return;
  av_log_format_line2(avcl, level, fmt, vl, part, sizeof(part), &print_prefix);
  if (!acc_len) acc_level = level;
  for (const char *p = part; *p; p++) {
    if (*p == '\n' || *p == '\r') {
      if (acc_len) {
        acc[acc_len] = 0;
        xf_js_log(acc_level, acc);
        acc_len = 0;
      }
      acc_level = level;
    } else if (acc_len < sizeof(acc) - 1) {
      acc[acc_len++] = *p;
    }
  }
}

static int fail(int err, const char *fmt, ...) {
  va_list vl;
  va_start(vl, fmt);
  vsnprintf(J.error, sizeof(J.error), fmt, vl);
  va_end(vl);
  if (err < 0) {
    char e[AV_ERROR_MAX_STRING_SIZE];
    av_strerror(err, e, sizeof(e));
    size_t n = strlen(J.error);
    snprintf(J.error + n, sizeof(J.error) - n, ": %s", e);
  }
  av_log(NULL, AV_LOG_ERROR, "%s\n", J.error);
  J.state = ST_FAILED;
  return err < 0 ? err : AVERROR(EINVAL);
}

static const char *jstr(const cJSON *o, const char *k) {
  const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
  return cJSON_IsString(v) ? v->valuestring : NULL;
}
static double jnum(const cJSON *o, const char *k, double def) {
  const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
  if (cJSON_IsNumber(v)) return v->valuedouble;
  if (cJSON_IsString(v)) return atof(v->valuestring);
  return def;
}
static int jbool(const cJSON *o, const char *k) {
  const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
  return cJSON_IsTrue(v) || (cJSON_IsNumber(v) && v->valuedouble != 0);
}

static void push_event(int ev, int ost) {
  if (J.nb_events < 64) {
    J.events[J.nb_events] = ev;
    J.event_osts[J.nb_events] = ost;
    J.nb_events++;
  }
}

static char type_char(enum AVMediaType t) {
  switch (t) {
  case AVMEDIA_TYPE_VIDEO: return 'v';
  case AVMEDIA_TYPE_AUDIO: return 'a';
  case AVMEDIA_TYPE_SUBTITLE: return 's';
  case AVMEDIA_TYPE_DATA: return 'd';
  case AVMEDIA_TYPE_ATTACHMENT: return 't';
  default: return '?';
  }
}

static int is_attached_pic(const AVStream *st) {
  return !!(st->disposition & AV_DISPOSITION_ATTACHED_PIC);
}

/* ---- muxing ------------------------------------------------------------------------------ */

static int64_t to_us(int64_t ts, AVRational tb) {
  return ts == AV_NOPTS_VALUE ? AV_NOPTS_VALUE : av_rescale_q(ts, tb, AV_TIME_BASE_Q);
}

static void ost_finish(OutputStream *ost);

static int write_packet(AVPacket *pkt) {
  OutputStream *ost = &J.osts[pkt->stream_index];
  av_packet_rescale_ts(pkt, pkt->time_base, ost->st->time_base);
  pkt->time_base = ost->st->time_base;
  int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
  int64_t end = to_us(ts + (pkt->duration > 0 ? pkt->duration : 0), ost->st->time_base);
  if (end != AV_NOPTS_VALUE) {
    if (end > ost->last_end_us) ost->last_end_us = end;
    if (end > J.out_time_us) J.out_time_us = end;
  }
  int ret = av_interleaved_write_frame(J.oc, pkt);
  if (ret < 0) return fail(ret, "Error writing a packet to the output");
  return 0;
}

static int header_ready(void) {
  if (J.need_graph && !J.graph_ready) return 0;
  for (int i = 0; i < J.nb_osts; i++)
    if (J.osts[i].js && !J.osts[i].has_extradata && !J.osts[i].finished) return 0;
  return 1;
}

static int write_header(void) {
  if (J.header_written) return 0;
  /* a browser-encoded stream that never produced a packet still needs sane parameters */
  int ret = avformat_write_header(J.oc, &J.mux_opts);
  if (ret < 0) return fail(ret, "Could not write the output header");
  av_dump_format(J.oc, 0, J.oc->url, 1);
  J.header_written = 1;
  AVPacket *p;
  while (av_fifo_read(J.mux_queue, &p, 1) >= 0) {
    ret = write_packet(p);
    av_packet_free(&p);
    if (ret < 0) return ret;
  }
  return 0;
}

/* Queue or write a packet. pkt->time_base must be set; the packet is consumed. */
static int mux_packet(OutputStream *ost, AVPacket *pkt) {
  pkt->stream_index = ost->index;
  if (!J.header_written) {
    if (header_ready()) {
      int ret = write_header();
      if (ret < 0) return ret;
    } else {
      /* the clone carries pkt->time_base; unref resets the original's to 0/1, so do not copy it back */
      AVPacket *c = av_packet_clone(pkt);
      av_packet_unref(pkt);
      if (!c) return AVERROR(ENOMEM);
      if (av_fifo_write(J.mux_queue, &c, 1) < 0) return fail(AVERROR(ENOMEM), "Packet queue full");
      return 0;
    }
  }
  int ret = write_packet(pkt);
  av_packet_unref(pkt);
  return ret;
}

/* ---- stream end handling ----------------------------------------------------------------- */

static void ost_finish(OutputStream *ost) {
  if (ost->finished) return;
  ost->finished = 1;
  if (J.shortest && (J.shortest_end_us == AV_NOPTS_VALUE || ost->last_end_us < J.shortest_end_us))
    J.shortest_end_us = ost->last_end_us;
}

/* Returns 1 if a frame / packet ending at time ts_us must not be output (and finishes the stream). */
static int past_limits(OutputStream *ost, int64_t ts_us) {
  if (ost->finished) return 1;
  if (ost->max_frames > 0 && ost->frames >= ost->max_frames) {
    ost_finish(ost);
    return 1;
  }
  if (J.shortest && J.shortest_end_us != AV_NOPTS_VALUE && ts_us != AV_NOPTS_VALUE && ts_us >= J.shortest_end_us) {
    ost_finish(ost);
    return 1;
  }
  return 0;
}

static int all_finished(void) {
  for (int i = 0; i < J.nb_osts; i++)
    if (!J.osts[i].finished) return 0;
  return 1;
}

/* ---- encoding (wasm encoders) ------------------------------------------------------------ */

static int drain_encoder(OutputStream *ost) {
  for (;;) {
    int ret = avcodec_receive_packet(ost->enc, J.pkt);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) return 0;
    if (ret < 0) return fail(ret, "Encoding failed (output stream %d)", ost->index);
    J.pkt->time_base = ost->enc->time_base;
    ret = mux_packet(ost, J.pkt);
    if (ret < 0) return ret;
  }
}

static int encode_frame(OutputStream *ost, AVFrame *frame) {
  if (frame) frame->pict_type = AV_PICTURE_TYPE_NONE;
  int ret = avcodec_send_frame(ost->enc, frame);
  if (ret < 0 && ret != AVERROR_EOF) return fail(ret, "Could not send a frame to the encoder");
  return drain_encoder(ost);
}

/* ---- frames for the browser encoder ------------------------------------------------------ */

static int hand_frame_to_js(OutputStream *ost, AVFrame *frame) {
  AVRational tb = av_buffersink_get_time_base(ost->sink);
  int size = av_image_get_buffer_size(AV_PIX_FMT_YUV420P, frame->width, frame->height, 1);
  if (size < 0) return fail(size, "Bad frame size");
  if (size > J.frame_buf_size) {
    av_free(J.frame_buf);
    J.frame_buf = av_malloc(size);
    if (!J.frame_buf) return AVERROR(ENOMEM);
    J.frame_buf_size = size;
  }
  int ret = av_image_copy_to_buffer(J.frame_buf, size, (const uint8_t *const *)frame->data, frame->linesize,
                                    frame->format, frame->width, frame->height, 1);
  if (ret < 0) return fail(ret, "Could not copy a frame");
  J.frame_size = size;
  J.frame_w = frame->width;
  J.frame_h = frame->height;
  J.frame_pts_us = frame->pts == AV_NOPTS_VALUE ? NAN : (double)av_rescale_q(frame->pts, tb, AV_TIME_BASE_Q);
  J.frame_dur_us = frame->duration > 0 ? (double)av_rescale_q(frame->duration, tb, AV_TIME_BASE_Q) : 0;
  J.event_ost = ost->index;
  return XF_VIDEO_FRAME;
}

/* A frame came out of an output stream's buffersink. Returns XF_VIDEO_FRAME when JavaScript must
   take it, 0 otherwise, <0 on error. The frame is unreferenced in every case. */
static int handle_sink_frame(OutputStream *ost, AVFrame *frame) {
  AVRational tb = av_buffersink_get_time_base(ost->sink);
  int64_t pts_us = to_us(frame->pts, tb);
  if (past_limits(ost, pts_us)) {
    av_frame_unref(frame);
    return 0;
  }
  ost->frames++;
  int64_t dur = frame->duration > 0 ? frame->duration
              : (ost->type == AVMEDIA_TYPE_AUDIO ? av_rescale_q(frame->nb_samples, (AVRational){1, frame->sample_rate}, tb) : 0);
  if (pts_us != AV_NOPTS_VALUE) {
    int64_t end = pts_us + to_us(dur, tb);
    if (end > ost->last_end_us) ost->last_end_us = end;
  }
  int ret;
  if (ost->js) {
    ret = hand_frame_to_js(ost, frame);
  } else {
    /* the sink's time base can differ from the encoder's (audio: 1/sample_rate) */
    if (frame->pts != AV_NOPTS_VALUE) frame->pts = av_rescale_q(frame->pts, tb, ost->enc->time_base);
    if (frame->duration > 0) frame->duration = av_rescale_q(frame->duration, tb, ost->enc->time_base);
    frame->time_base = ost->enc->time_base;
    ret = encode_frame(ost, frame);
  }
  av_frame_unref(frame);
  if (ret >= 0 && ost->max_frames > 0 && ost->frames >= ost->max_frames) ost_finish(ost);
  return ret;
}

/* ---- filter graph ------------------------------------------------------------------------ */

static double display_rotation(const AVStream *st, int32_t **matrix_out) {
  const AVPacketSideData *sd = av_packet_side_data_get(st->codecpar->coded_side_data, st->codecpar->nb_coded_side_data,
                                                       AV_PKT_DATA_DISPLAYMATRIX);
  *matrix_out = NULL;
  if (!sd || sd->size < 9 * 4) return 0;
  int32_t *m = (int32_t *)sd->data;
  *matrix_out = m;
  double theta = -round(av_display_rotation_get(m));
  theta -= 360 * floor(theta / 360 + 0.9 / 360);
  return theta;
}

/* Same rules as the FFmpeg command-line program's automatic rotation. */
static void autorotate_filters(const AVStream *st, AVBPrint *bp) {
  int32_t *m;
  double theta = display_rotation(st, &m);
  if (!m) return;
  if (fabs(theta - 90) < 1.0) av_bprintf(bp, "%stranspose=%s", bp->len ? "," : "", m[3] > 0 ? "cclock_flip" : "clock");
  else if (fabs(theta - 180) < 1.0) {
    if (m[0] < 0) av_bprintf(bp, "%shflip", bp->len ? "," : "");
    if (m[4] < 0) av_bprintf(bp, "%svflip", bp->len ? "," : "");
  } else if (fabs(theta - 270) < 1.0) av_bprintf(bp, "%stranspose=%s", bp->len ? "," : "", m[3] < 0 ? "clock_flip" : "cclock");
  else if (fabs(theta) < 1.0) {
    if (m[4] < 0) av_bprintf(bp, "%svflip", bp->len ? "," : "");
  }
}

/* Link `chain` (a filter chain with one unlabeled input and one unlabeled output, may be empty)
   after (from, from_pad). On return (*to, *to_pad) is the chain's output. */
static int link_chain(const char *chain, AVFilterContext *from, int from_pad, AVFilterContext **to, int *to_pad) {
  if (!chain || !*chain) {
    *to = from;
    *to_pad = from_pad;
    return 0;
  }
  AVFilterInOut *ins = NULL, *outs = NULL;
  int ret = avfilter_graph_parse2(J.graph, chain, &ins, &outs);
  if (ret < 0) return fail(ret, "Invalid filter chain \"%s\"", chain);
  if (!ins || ins->next || !outs || outs->next) {
    avfilter_inout_free(&ins);
    avfilter_inout_free(&outs);
    return fail(0, "Filter chain \"%s\" must have exactly one input and one output", chain);
  }
  ret = avfilter_link(from, from_pad, ins->filter_ctx, ins->pad_idx);
  *to = outs->filter_ctx;
  *to_pad = outs->pad_idx;
  avfilter_inout_free(&ins);
  avfilter_inout_free(&outs);
  if (ret < 0) return fail(ret, "Could not link filter chain \"%s\"", chain);
  return 0;
}

static void join_list(AVBPrint *bp, const int *vals, int n, const char *(*name)(int)) {
  for (int i = 0; i < n; i++) av_bprintf(bp, "%s%s", i ? "|" : "", name(vals[i]));
}
static const char *pix_name(int f) { return av_get_pix_fmt_name(f); }
static const char *smp_name(int f) { return av_get_sample_fmt_name(f); }

/* Filters appended in front of an output stream's sink: frame rate, format the encoder accepts. */
static void encoder_tail(OutputStream *ost, AVBPrint *bp) {
  const char *rate = jstr(ost->conf, "rate");
  if (ost->type == AVMEDIA_TYPE_VIDEO) {
    if (rate) av_bprintf(bp, "%sfps=%s", bp->len ? "," : "", rate);
    const char *pix = jstr(ost->conf, "pix_fmt");
    if (ost->js) {
      /* H.264 4:2:0 needs even dimensions: drop at most one row / column. Convert first: crop rounds
         to the input's chroma subsampling, which would cut a 4:1:0 picture to a multiple of 4. */
      av_bprintf(bp, "%sformat=yuv420p,crop=trunc(iw/2)*2:trunc(ih/2)*2", bp->len ? "," : "");
    } else if (pix) {
      av_bprintf(bp, "%sformat=%s", bp->len ? "," : "", pix);
    } else {
      const int *fmts = NULL;
      int n = 0;
      avcodec_get_supported_config(NULL, ost->codec, AV_CODEC_CONFIG_PIX_FORMAT, 0, (const void **)&fmts, &n);
      if (fmts && n > 0) {
        av_bprintf(bp, "%sformat=", bp->len ? "," : "");
        join_list(bp, fmts, n, pix_name);
      }
    }
  } else if (ost->type == AVMEDIA_TYPE_AUDIO) {
    AVBPrint af;
    av_bprint_init(&af, 0, AV_BPRINT_SIZE_UNLIMITED);
    const int *fmts = NULL, *rates = NULL;
    const AVChannelLayout *layouts = NULL;
    int nf = 0, nr = 0, nl = 0;
    avcodec_get_supported_config(NULL, ost->codec, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0, (const void **)&fmts, &nf);
    avcodec_get_supported_config(NULL, ost->codec, AV_CODEC_CONFIG_SAMPLE_RATE, 0, (const void **)&rates, &nr);
    avcodec_get_supported_config(NULL, ost->codec, AV_CODEC_CONFIG_CHANNEL_LAYOUT, 0, (const void **)&layouts, &nl);
    if (fmts && nf > 0) {
      av_bprintf(&af, "sample_fmts=");
      join_list(&af, fmts, nf, smp_name);
    }
    double want_rate = jnum(ost->conf, "sample_rate", 0);
    if (want_rate > 0) {
      av_bprintf(&af, "%ssample_rates=%d", af.len ? ":" : "", (int)want_rate);
    } else if (rates && nr > 0) {
      av_bprintf(&af, "%ssample_rates=", af.len ? ":" : "");
      for (int i = 0; i < nr; i++) av_bprintf(&af, "%s%d", i ? "|" : "", rates[i]);
    }
    if (layouts && nl > 0) {
      av_bprintf(&af, "%schannel_layouts=", af.len ? ":" : "");
      for (int i = 0; i < nl; i++) {
        char name[64];
        av_channel_layout_describe(&layouts[i], name, sizeof(name));
        av_bprintf(&af, "%s%s", i ? "|" : "", name);
      }
    }
    if (af.len) av_bprintf(bp, "%saformat=%s", bp->len ? "," : "", af.str);
    av_bprint_finalize(&af, NULL);
  }
}

/* Head of an input stream inside the graph: -ss / -t trimming and automatic rotation. */
static void input_head(InputStream *ist, AVBPrint *bp) {
  InputFile *f = &J.files[ist->file];
  int video = ist->st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO;
  if (f->start_time > 0 || f->recording_time != INT64_MAX) {
    av_bprintf(bp, "%s%s=start=0", bp->len ? "," : "", video ? "trim" : "atrim");
    if (f->recording_time != INT64_MAX) av_bprintf(bp, ":end=%.6f", f->recording_time / (double)AV_TIME_BASE);
  }
  if (video) autorotate_filters(ist->st, bp);
}

static int create_source(InputStream *ist, AVFrame *first) {
  const AVFilter *buf = avfilter_get_by_name(ist->st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO ? "buffer" : "abuffer");
  char name[32];
  snprintf(name, sizeof(name), "src_%d_%d", ist->file, ist->index);
  ist->src = avfilter_graph_alloc_filter(J.graph, buf, name);
  if (!ist->src) return AVERROR(ENOMEM);
  AVBufferSrcParameters *par = av_buffersrc_parameters_alloc();
  if (!par) return AVERROR(ENOMEM);
  AVCodecParameters *cp = ist->st->codecpar;
  par->time_base = ist->st->time_base;
  if (cp->codec_type == AVMEDIA_TYPE_VIDEO) {
    par->format = first ? first->format : (ist->dec ? ist->dec->pix_fmt : cp->format);
    par->width = first ? first->width : cp->width;
    par->height = first ? first->height : cp->height;
    par->sample_aspect_ratio = first ? first->sample_aspect_ratio : cp->sample_aspect_ratio;
    par->frame_rate = ist->st->avg_frame_rate.num ? ist->st->avg_frame_rate : ist->st->r_frame_rate;
    par->color_space = first ? first->colorspace : cp->color_space;
    par->color_range = first ? first->color_range : cp->color_range;
    par->chroma_location = first ? first->chroma_location : cp->chroma_location;
  } else {
    par->format = first ? first->format : (ist->dec ? ist->dec->sample_fmt : cp->format);
    par->sample_rate = first ? first->sample_rate : cp->sample_rate;
    /* audio frames arrive in 1/sample_rate (audio_ts_process) */
    if (par->sample_rate > 0) par->time_base = (AVRational){1, par->sample_rate};
    av_channel_layout_copy(&par->ch_layout, first ? &first->ch_layout : &cp->ch_layout);
    if (!par->ch_layout.nb_channels) av_channel_layout_default(&par->ch_layout, 2);
  }
  int ret = av_buffersrc_parameters_set(ist->src, par);
  av_channel_layout_uninit(&par->ch_layout);
  av_free(par);
  if (ret < 0) return fail(ret, "Could not set up a filter source");
  ret = avfilter_init_str(ist->src, NULL);
  if (ret < 0) return fail(ret, "Could not initialise the filter source for input %d stream %d (format unknown?)", ist->file, ist->index);
  return 0;
}

static int create_sink(OutputStream *ost) {
  char name[32];
  snprintf(name, sizeof(name), "out_%d", ost->index);
  const AVFilter *f = avfilter_get_by_name(ost->type == AVMEDIA_TYPE_VIDEO ? "buffersink" : "abuffersink");
  int ret = avfilter_graph_create_filter(&ost->sink, f, name, NULL, NULL, J.graph);
  if (ret < 0) return fail(ret, "Could not create a filter sink");
  return 0;
}

static int open_encoder(OutputStream *ost);
static int close_source(InputStream *ist);

static int configure_graph(void) {
  int ret;
  /* sources + head chains */
  for (int i = 0; i < J.nb_ists; i++) {
    InputStream *ist = &J.ists[i];
    if (!ist->decode) continue;
    AVFrame *first = NULL;
    av_fifo_peek(ist->pending, &first, 1, 0);
    if (!first && !ist->dec) return fail(0, "No decoder for input %d stream %d", ist->file, ist->index);
    ret = create_source(ist, first);
    if (ret < 0) return ret;
    AVBPrint head;
    av_bprint_init(&head, 0, AV_BPRINT_SIZE_UNLIMITED);
    input_head(ist, &head);
    AVFilterContext *to;
    int to_pad;
    if (ist->consumer_ost >= 0) {
      OutputStream *ost = &J.osts[ist->consumer_ost];
      const char *user = jstr(ost->conf, "filters");
      if (user && *user) av_bprintf(&head, "%s%s", head.len ? "," : "", user);
      encoder_tail(ost, &head);
      ret = link_chain(head.str, ist->src, 0, &to, &to_pad);
      av_bprint_finalize(&head, NULL);
      if (ret < 0) return ret;
      if ((ret = create_sink(ost)) < 0) return ret;
      if ((ret = avfilter_link(to, to_pad, ost->sink, 0)) < 0) return fail(ret, "Could not link the filter sink");
    } else {
      ret = link_chain(head.str, ist->src, 0, &to, &to_pad);
      av_bprint_finalize(&head, NULL);
      if (ret < 0) return ret;
      if ((ret = avfilter_link(to, to_pad, ist->consumer_ctx, ist->consumer_pad)) < 0)
        return fail(ret, "Could not link input %d stream %d to the filter graph", ist->file, ist->index);
    }
  }
  /* filter_complex outputs */
  for (int i = 0; i < J.nb_osts; i++) {
    OutputStream *ost = &J.osts[i];
    if (!ost->label_ctx) continue;
    AVBPrint tail;
    av_bprint_init(&tail, 0, AV_BPRINT_SIZE_UNLIMITED);
    encoder_tail(ost, &tail);
    AVFilterContext *to;
    int to_pad;
    ret = link_chain(tail.str, ost->label_ctx, ost->label_pad, &to, &to_pad);
    av_bprint_finalize(&tail, NULL);
    if (ret < 0) return ret;
    if ((ret = create_sink(ost)) < 0) return ret;
    if ((ret = avfilter_link(to, to_pad, ost->sink, 0)) < 0) return fail(ret, "Could not link the filter sink");
  }
  ret = avfilter_graph_config(J.graph, NULL);
  if (ret < 0) return fail(ret, "Could not configure the filter graph");
  J.graph_ready = 1;

  for (int i = 0; i < J.nb_osts; i++) {
    OutputStream *ost = &J.osts[i];
    if (!ost->sink) continue;
    if ((ret = open_encoder(ost)) < 0) return ret;
  }
  /* replay frames decoded before the graph existed */
  for (int i = 0; i < J.nb_ists; i++) {
    InputStream *ist = &J.ists[i];
    if (!ist->decode) continue;
    AVFrame *f;
    while (av_fifo_read(ist->pending, &f, 1) >= 0) {
      ret = av_buffersrc_add_frame_flags(ist->src, f, 0);
      av_frame_free(&f);
      if (ret < 0) return fail(ret, "Could not feed the filter graph");
    }
    if (ist->eof && (ret = close_source(ist)) < 0) return ret;
  }
  if (header_ready()) return write_header();
  return 0;
}

/* ---- encoders ---------------------------------------------------------------------------- */

static void apply_color(AVCodecParameters *cp, AVCodecContext *enc, const cJSON *conf) {
  const char *s;
  int v;
  if ((s = jstr(conf, "color_primaries")) && (v = av_color_primaries_from_name(s)) >= 0) {
    if (enc) enc->color_primaries = v;
    if (cp) cp->color_primaries = v;
  }
  if ((s = jstr(conf, "color_trc")) && (v = av_color_transfer_from_name(s)) >= 0) {
    if (enc) enc->color_trc = v;
    if (cp) cp->color_trc = v;
  }
  if ((s = jstr(conf, "colorspace")) && (v = av_color_space_from_name(s)) >= 0) {
    if (enc) enc->colorspace = v;
    if (cp) cp->color_space = v;
  }
}

static int open_encoder(OutputStream *ost) {
  AVFilterContext *sink = ost->sink;
  AVRational tb = av_buffersink_get_time_base(sink);
  if (ost->js) {
    AVCodecParameters *cp = ost->st->codecpar;
    cp->codec_type = AVMEDIA_TYPE_VIDEO;
    cp->codec_id = AV_CODEC_ID_H264;
    cp->width = av_buffersink_get_w(sink);
    cp->height = av_buffersink_get_h(sink);
    cp->format = AV_PIX_FMT_YUV420P;
    cp->sample_aspect_ratio = av_buffersink_get_sample_aspect_ratio(sink);
    cp->color_range = AVCOL_RANGE_MPEG;
    apply_color(cp, NULL, ost->conf);
    double br = jnum(ost->conf, "bitrate", 0);
    if (br > 0) cp->bit_rate = (int64_t)br;
    ost->st->time_base = tb;
    AVRational fr = av_buffersink_get_frame_rate(sink);
    if (fr.num > 0) ost->st->avg_frame_rate = fr;
    ost->st->sample_aspect_ratio = cp->sample_aspect_ratio;
    push_event(XF_ENCODER_CONFIG, ost->index);
    return 0;
  }
  AVCodecContext *enc = avcodec_alloc_context3(ost->codec);
  if (!enc) return AVERROR(ENOMEM);
  ost->enc = enc;
  enc->thread_count = 1;
  if (ost->type == AVMEDIA_TYPE_VIDEO) {
    enc->width = av_buffersink_get_w(sink);
    enc->height = av_buffersink_get_h(sink);
    enc->pix_fmt = av_buffersink_get_format(sink);
    enc->sample_aspect_ratio = av_buffersink_get_sample_aspect_ratio(sink);
    enc->colorspace = av_buffersink_get_colorspace(sink);
    enc->color_range = av_buffersink_get_color_range(sink);
    AVRational fr = av_buffersink_get_frame_rate(sink);
    enc->framerate = fr.num > 0 ? fr : (AVRational){25, 1};
    enc->time_base = tb;
    apply_color(NULL, enc, ost->conf);
  } else {
    enc->sample_fmt = av_buffersink_get_format(sink);
    enc->sample_rate = av_buffersink_get_sample_rate(sink);
    int ret = av_buffersink_get_ch_layout(sink, &enc->ch_layout);
    if (ret < 0) return fail(ret, "No channel layout");
    enc->time_base = (AVRational){1, enc->sample_rate};
  }
  double br = jnum(ost->conf, "bitrate", 0);
  if (br > 0) enc->bit_rate = (int64_t)br;
  double maxrate = jnum(ost->conf, "maxrate", 0);
  if (maxrate > 0) enc->rc_max_rate = (int64_t)maxrate;
  double bufsize = jnum(ost->conf, "bufsize", 0);
  if (bufsize > 0) enc->rc_buffer_size = (int)bufsize;
  double q = jnum(ost->conf, "quality", -1);
  if (q >= 0) {
    enc->flags |= AV_CODEC_FLAG_QSCALE;
    enc->global_quality = (int)(q * FF_QP2LAMBDA);
  }
  if (J.oc->oformat->flags & AVFMT_GLOBALHEADER) enc->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
  AVDictionary *opts = NULL;
  const cJSON *o = cJSON_GetObjectItemCaseSensitive(ost->conf, "options");
  const cJSON *it;
  cJSON_ArrayForEach(it, o) {
    if (cJSON_IsString(it)) av_dict_set(&opts, it->string, it->valuestring, 0);
    else if (cJSON_IsNumber(it)) av_dict_set_int(&opts, it->string, (int64_t)it->valuedouble, 0);
  }
  int ret = avcodec_open2(enc, ost->codec, &opts);
  const AVDictionaryEntry *left = av_dict_get(opts, "", NULL, AV_DICT_IGNORE_SUFFIX);
  if (left && ret >= 0) av_log(NULL, AV_LOG_WARNING, "Encoder option '%s' was not used\n", left->key);
  av_dict_free(&opts);
  if (ret < 0) return fail(ret, "Could not open the %s encoder", ost->codec->name);
  ret = avcodec_parameters_from_context(ost->st->codecpar, enc);
  if (ret < 0) return fail(ret, "Could not copy encoder parameters");
  ost->st->time_base = enc->time_base;
  if (ost->type == AVMEDIA_TYPE_VIDEO) {
    ost->st->avg_frame_rate = enc->framerate;
    ost->st->sample_aspect_ratio = enc->sample_aspect_ratio;
  }
  if (ost->type == AVMEDIA_TYPE_AUDIO && !(ost->codec->capabilities & AV_CODEC_CAP_VARIABLE_FRAME_SIZE) && enc->frame_size > 0)
    av_buffersink_set_frame_size(sink, enc->frame_size);
  return 0;
}

/* ---- decoding ---------------------------------------------------------------------------- */

static int all_sources_ready(void) {
  for (int i = 0; i < J.nb_ists; i++)
    if (J.ists[i].decode && !J.ists[i].ready) return 0;
  return 1;
}

/* A video frame's duration in st->time_base: its own, else one frame at the stream's frame rate. */
static int64_t video_frame_duration(const InputStream *ist, const AVFrame *frame) {
  if (frame->duration > 0) return frame->duration;
  AVRational fr = ist->st->avg_frame_rate.num ? ist->st->avg_frame_rate : ist->st->r_frame_rate;
  return fr.num > 0 ? FFMAX(1, av_rescale_q(1, av_inv_q(fr), ist->st->time_base)) : 1;
}

static void note_frame_end(InputStream *ist, const AVFrame *frame) {
  if (frame->pts == AV_NOPTS_VALUE) return;
  int64_t dur = frame->duration;
  if (dur <= 0) {
    if (frame->sample_rate > 0) dur = av_rescale_q(frame->nb_samples, (AVRational){1, frame->sample_rate}, frame->time_base);
    else dur = video_frame_duration(ist, frame);
  }
  if (frame->pts + dur > ist->last_end || ist->last_end == AV_NOPTS_VALUE) ist->last_end = frame->pts + dur;
}

static int close_source(InputStream *ist) {
  int ret = av_buffersrc_close(ist->src, ist->last_end, AV_BUFFERSRC_FLAG_PUSH);
  if (ret < 0 && ret != AVERROR_EOF) return fail(ret, "Could not close a filter source");
  return 0;
}

/* Audio frames enter the graph in 1/sample_rate, as in the command-line program (audio_ts_process in
   fftools/ffmpeg_dec.c). In a coarse stream time base (AVI: one tick per AC-3 frame) the encoder's
   re-cut frames (AAC: 1024 samples) would round onto the same tick. av_rescale_delta carries the
   sub-tick rest from frame to frame so contiguous audio stays contiguous; a jump forward restarts it.
   In: pts in frame->time_base (st->time_base). Out: pts and duration in 1/sample_rate. */
static void audio_ts_process(InputStream *ist, AVFrame *f) {
  AVRational tb_filter = {1, f->sample_rate};
  if (!ist->a_tb.den) {
    /* working time base: the frame's own if it is finer and a multiple of the sample rate */
    ist->a_tb = tb_filter;
    if (f->time_base.num == 1 && f->time_base.den > tb_filter.den && !(f->time_base.den % tb_filter.den))
      ist->a_tb = f->time_base;
  }
  AVRational tb = ist->a_tb;
  int64_t pred = ist->a_last_pts == AV_NOPTS_VALUE ? 0 : ist->a_last_pts + ist->a_last_dur;
  if (f->pts == AV_NOPTS_VALUE) {
    f->pts = pred;
    f->time_base = tb;
  } else if (ist->a_last_pts != AV_NOPTS_VALUE && f->pts > av_rescale_q_rnd(pred, tb, f->time_base, AV_ROUND_UP)) {
    ist->a_delta = AV_NOPTS_VALUE; /* a gap: start the rounding afresh */
  }
  f->pts = av_rescale_delta(f->time_base, f->pts, tb, f->nb_samples, &ist->a_delta, tb);
  ist->a_last_pts = f->pts;
  ist->a_last_dur = av_rescale_q(f->nb_samples, tb_filter, tb);
  f->pts = av_rescale_q(f->pts, tb, tb_filter);
  f->duration = f->nb_samples;
  f->time_base = tb_filter;
}

static int push_frame(InputStream *ist, AVFrame *frame) {
  if (ist->st->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) audio_ts_process(ist, frame);
  note_frame_end(ist, frame);
  if (!J.graph_ready) {
    AVFrame *c = av_frame_clone(frame);
    av_frame_unref(frame);
    if (!c) return AVERROR(ENOMEM);
    if (av_fifo_write(ist->pending, &c, 1) < 0) {
      av_frame_free(&c);
      return fail(AVERROR(ENOMEM), "Too many frames before the filter graph could be set up");
    }
    ist->ready = 1;
    if (all_sources_ready()) return configure_graph();
    return 0;
  }
  int ret = av_buffersrc_add_frame_flags(ist->src, frame, 0);
  av_frame_unref(frame);
  if (ret < 0 && ret != AVERROR_EOF) return fail(ret, "Could not feed the filter graph");
  return 0;
}

static int decode_packet(InputStream *ist, AVPacket *pkt) {
  int ret = avcodec_send_packet(ist->dec, pkt);
  if (ret < 0 && ret != AVERROR_EOF) {
    /* corrupt data: keep going like the command-line program does */
    av_log(NULL, AV_LOG_WARNING, "Error decoding input %d stream %d\n", ist->file, ist->index);
    return 0;
  }
  for (;;) {
    ret = avcodec_receive_frame(ist->dec, J.frame);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) return 0;
    if (ret < 0) {
      av_log(NULL, AV_LOG_WARNING, "Error decoding input %d stream %d\n", ist->file, ist->index);
      return 0;
    }
    AVFrame *f = J.frame;
    f->pts = f->best_effort_timestamp;
    /* Frames without a timestamp continue from the previous one, like the command-line program
       does. Video: an AVI keeps only decode times, so the frames a B-frame decoder gives back when
       it is flushed at the end have none. */
    if (f->pts == AV_NOPTS_VALUE && ist->last_pts != AV_NOPTS_VALUE) f->pts = ist->last_pts;
    if (f->pts != AV_NOPTS_VALUE) {
      if (ist->st->codecpar->codec_type == AVMEDIA_TYPE_AUDIO)
        ist->last_pts = f->pts + av_rescale_q(f->nb_samples, (AVRational){1, f->sample_rate}, ist->st->time_base);
      else
        ist->last_pts = f->pts + video_frame_duration(ist, f);
    }
    f->time_base = ist->st->time_base;
    ret = push_frame(ist, f);
    if (ret < 0) return ret;
  }
}

static int finish_decoding(InputStream *ist) {
  int ret;
  ist->eof = 1;
  if (!J.graph_ready) {
    ist->ready = 1;
    if (all_sources_ready()) return configure_graph();
  } else if ((ret = close_source(ist)) < 0) {
    return ret;
  }
  return 0;
}

static int finish_input_stream(InputStream *ist) {
  for (int k = 0; k < ist->nb_copy; k++) ost_finish(&J.osts[ist->copy_osts[k]]);
  if (ist->decode && !ist->eof && ist->js_dec == 2) {
    /* the browser decoder still holds packets: let JavaScript flush it first */
    if (!ist->js_eof_pending) {
      ist->js_eof_pending = 1;
      push_event(XF_AUDIO_EOF, ist->global);
    }
    return 0;
  }
  if (ist->decode && !ist->eof) {
    int ret = decode_packet(ist, NULL);
    if (ret < 0) return ret;
    return finish_decoding(ist);
  }
  return 0;
}

/* ---- stream copy ------------------------------------------------------------------------- */

static int copy_packet(InputStream *ist, OutputStream *ost, const AVPacket *in) {
  InputFile *f = &J.files[ist->file];
  if (ost->finished) return 0;
  if (!ist->copy_started) {
    if (!(in->flags & AV_PKT_FLAG_KEY) && ist->st->codecpar->codec_type == AVMEDIA_TYPE_VIDEO) return 0;
    ist->copy_started = 1;
  }
  int64_t dts_us = to_us(in->dts != AV_NOPTS_VALUE ? in->dts : in->pts, ist->st->time_base);
  if (f->recording_time != INT64_MAX && dts_us != AV_NOPTS_VALUE && dts_us >= f->recording_time) {
    ost_finish(ost);
    return 0;
  }
  if (past_limits(ost, to_us(in->pts, ist->st->time_base))) return 0;
  int ret = av_packet_ref(J.pkt, in);
  if (ret < 0) return ret;
  J.pkt->time_base = ist->st->time_base;
  ost->frames++;
  return mux_packet(ost, J.pkt);
}

/* ---- reading ----------------------------------------------------------------------------- */

/* -stream_loop: start the file again, shifting timestamps by the length of the previous pass. */
static int loop_file(InputFile *f) {
  for (unsigned s = 0; s < f->ic->nb_streams; s++) {
    InputStream *ist = &J.ists[f->first_ist + s];
    if (ist->decode && !ist->eof && ist->dec) {
      int ret = decode_packet(ist, NULL);
      if (ret < 0) return ret;
      avcodec_flush_buffers(ist->dec);
    }
  }
  int64_t st0 = f->ic->start_time != AV_NOPTS_VALUE ? f->ic->start_time : 0;
  int64_t ts = st0 + f->start_time;
  int ret = avformat_seek_file(f->ic, -1, INT64_MIN, ts, ts, 0);
  if (ret < 0) return fail(ret, "Could not loop the input");
  int64_t len = f->max_end - f->pass_origin;
  if (len <= 0) len = 1;
  f->ts_offset += len;
  f->pass_origin = f->max_end;
  if (f->loops_left > 0) f->loops_left--;
  return 0;
}

static int read_file(int fi) {
  InputFile *f = &J.files[fi];
  AVPacket *pkt = av_packet_alloc();
  if (!pkt) return AVERROR(ENOMEM);
  int ret = av_read_frame(f->ic, pkt);
  if ((ret == AVERROR_EOF || (ret < 0 && avio_feof(f->ic->pb))) && f->loops_left != 0) {
    av_packet_free(&pkt);
    return loop_file(f);
  }
  if (ret == AVERROR_EOF || ret == AVERROR(EIO) || (ret < 0 && avio_feof(f->ic->pb))) {
    av_packet_free(&pkt);
    f->eof = 1;
    for (unsigned s = 0; s < f->ic->nb_streams; s++) {
      ret = finish_input_stream(&J.ists[f->first_ist + s]);
      if (ret < 0) return ret;
    }
    return 0;
  }
  if (ret < 0) {
    av_packet_free(&pkt);
    return fail(ret, "Error reading input %d", fi);
  }
  InputStream *ist = &J.ists[f->first_ist + pkt->stream_index];
  if (pkt->stream_index >= (int)f->ic->nb_streams || (!ist->decode && !ist->nb_copy)) {
    av_packet_free(&pkt);
    return 0;
  }
  int64_t off = av_rescale_q(f->ts_offset, AV_TIME_BASE_Q, ist->st->time_base);
  if (pkt->pts != AV_NOPTS_VALUE) pkt->pts += off;
  if (pkt->dts != AV_NOPTS_VALUE) pkt->dts += off;
  pkt->time_base = ist->st->time_base;
  {
    int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
    if (ts != AV_NOPTS_VALUE) {
      int64_t end = to_us(ts + (pkt->duration > 0 ? pkt->duration : 0), ist->st->time_base);
      if (end > f->max_end) f->max_end = end;
    }
  }
  ret = 0;
  for (int k = 0; k < ist->nb_copy && ret >= 0; k++) ret = copy_packet(ist, &J.osts[ist->copy_osts[k]], pkt);
  if (ret >= 0 && ist->decode && !ist->eof) {
    /* past -t: no need to decode further */
    int64_t ts_us = to_us(pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts, ist->st->time_base);
    if (f->recording_time != INT64_MAX && ts_us != AV_NOPTS_VALUE && ts_us > f->recording_time + AV_TIME_BASE) {
      ret = finish_input_stream(ist);
    } else if (ist->js_dec == 2) {
      JsTrim t = {0};
      int64_t ts = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts;
      t.pts_us = ts == AV_NOPTS_VALUE ? AV_NOPTS_VALUE : av_rescale_q(ts, ist->st->time_base, AV_TIME_BASE_Q);
      t.discard = !!(pkt->flags & AV_PKT_FLAG_DISCARD);
      size_t sd_size = 0;
      const uint8_t *sd = av_packet_get_side_data(pkt, AV_PKT_DATA_SKIP_SAMPLES, &sd_size);
      if (sd && sd_size >= 10) {
        t.skip_start = FFMAX(0, (int)AV_RL32(sd));
        t.skip_end = (int)AV_RL32(sd + 4);
        t.has_skip = 1;
      }
      if (t.discard || t.has_skip) av_fifo_write(ist->js_trims, &t, 1);
      av_packet_unref(J.js_pkt);
      ret = av_packet_ref(J.js_pkt, pkt);
      if (ret >= 0) {
        J.event_ost = ist->global;
        ret = XF_AUDIO_PACKET;
      }
    } else {
      ret = decode_packet(ist, pkt);
    }
  }
  av_packet_free(&pkt);
  return ret;
}

/* Pick the file to read from next. */
static int choose_file(void) {
  if (J.graph_ready && J.graph) {
    int best = -1;
    unsigned most = 0;
    for (int i = 0; i < J.nb_ists; i++) {
      InputStream *ist = &J.ists[i];
      if (!ist->decode || ist->eof || J.files[ist->file].eof) continue;
      unsigned n = av_buffersrc_get_nb_failed_requests(ist->src);
      if (best < 0 || n > most) {
        best = ist->file;
        most = n;
      }
    }
    if (best >= 0 && most > 0) return best;
  }
  if (!J.graph_ready && J.need_graph) {
    for (int i = 0; i < J.nb_ists; i++) {
      InputStream *ist = &J.ists[i];
      if (ist->decode && !ist->ready && !J.files[ist->file].eof) return ist->file;
    }
  }
  /* round robin over files that still feed something */
  for (int k = 0; k < J.nb_files; k++) {
    int fi = (J.read_rr + k) % J.nb_files;
    InputFile *f = &J.files[fi];
    if (f->eof || !f->needed) continue;
    int wanted = 0;
    for (unsigned s = 0; s < f->ic->nb_streams && !wanted; s++) {
      InputStream *ist = &J.ists[f->first_ist + s];
      if (ist->decode && !ist->eof) wanted = 1;
      for (int c = 0; c < ist->nb_copy; c++)
        if (!J.osts[ist->copy_osts[c]].finished) wanted = 1;
    }
    if (!wanted) continue;
    J.read_rr = fi + 1;
    return fi;
  }
  return -1;
}

/* ---- setup ------------------------------------------------------------------------------- */

static int open_inputs(const cJSON *inputs) {
  J.nb_files = cJSON_GetArraySize(inputs);
  if (J.nb_files < 1) return fail(0, "No inputs");
  J.files = av_calloc(J.nb_files, sizeof(*J.files));
  int total = 0;
  for (int i = 0; i < J.nb_files; i++) {
    const cJSON *in = cJSON_GetArrayItem(inputs, i);
    InputFile *f = &J.files[i];
    const char *path = jstr(in, "path");
    if (!path) return fail(0, "Input %d has no path", i);
    AVDictionary *opts = NULL;
    const char *fmtname = jstr(in, "format");
    const AVInputFormat *ifmt = fmtname ? av_find_input_format(fmtname) : NULL;
    if (fmtname && !ifmt) return fail(0, "Unknown input format '%s'", fmtname);
    if (jnum(in, "loop", 0) > 0) {
      /* only the image2 reader can loop a picture (png_pipe would win the probe and ignore -loop) */
      av_dict_set(&opts, "loop", "1", 0);
      if (!ifmt) ifmt = av_find_input_format("image2");
    }
    const char *fr = jstr(in, "framerate");
    if (fr) av_dict_set(&opts, "framerate", fr, 0);
    int ret = avformat_open_input(&f->ic, path, ifmt, &opts);
    av_dict_free(&opts);
    if (ret < 0) return fail(ret, "Could not open input %d", i);
    ret = avformat_find_stream_info(f->ic, NULL);
    if (ret < 0) return fail(ret, "Could not read stream info of input %d", i);
    /* A channel count without a layout (AVI, ASF, WAV, AIFF...) gets the default layout for that
       count, like the command-line program (guess_input_channel_layout): encoders such as AAC refuse
       "2 channels", and decoders, stream copy and the filter graph all start from codecpar. */
    for (unsigned s = 0; s < f->ic->nb_streams; s++) {
      AVCodecParameters *cp = f->ic->streams[s]->codecpar;
      if (cp->codec_type == AVMEDIA_TYPE_AUDIO && cp->ch_layout.order == AV_CHANNEL_ORDER_UNSPEC && cp->ch_layout.nb_channels > 0)
        av_channel_layout_default(&cp->ch_layout, cp->ch_layout.nb_channels);
    }
    double ss = jnum(in, "ss", 0), t = jnum(in, "t", 0);
    f->start_time = (int64_t)llround(ss * AV_TIME_BASE);
    f->recording_time = t > 0 ? (int64_t)llround(t * AV_TIME_BASE) : INT64_MAX;
    int64_t st0 = f->ic->start_time != AV_NOPTS_VALUE ? f->ic->start_time : 0;
    if (f->start_time > 0) {
      int64_t ts = st0 + f->start_time;
      ret = avformat_seek_file(f->ic, -1, INT64_MIN, ts, ts, 0);
      if (ret < 0) av_log(NULL, AV_LOG_WARNING, "Could not seek input %d to %.3f\n", i, ss);
    }
    f->ts_offset = -(st0 + f->start_time);
    f->loops_left = (int)jnum(in, "stream_loop", 0);
    f->first_ist = total;
    total += f->ic->nb_streams;
    av_dump_format(f->ic, i, path, 0);
  }
  J.nb_ists = total;
  J.ists = av_calloc(total ? total : 1, sizeof(*J.ists));
  for (int i = 0; i < J.nb_files; i++) {
    InputFile *f = &J.files[i];
    for (unsigned s = 0; s < f->ic->nb_streams; s++) {
      InputStream *ist = &J.ists[f->first_ist + s];
      ist->file = i;
      ist->index = s;
      ist->global = f->first_ist + s;
      ist->st = f->ic->streams[s];
      ist->consumer_ost = -1;
      ist->last_pts = AV_NOPTS_VALUE;
      ist->last_end = AV_NOPTS_VALUE;
      ist->a_last_pts = ist->a_delta = AV_NOPTS_VALUE;
      ist->st->discard = AVDISCARD_ALL;
    }
  }
  return 0;
}

/* "0:v:0", "1:a", "0" -> first matching global stream index, or -1 */
static int resolve_stream_spec(const char *spec, int *used_mask_unused) {
  (void)used_mask_unused;
  char *end;
  long fi = strtol(spec, &end, 10);
  if (end == spec || fi < 0 || fi >= J.nb_files) return -1;
  char type = 0;
  long idx = -1;
  if (*end == ':') {
    end++;
    if (*end == 'v' || *end == 'a' || *end == 's' || *end == 'd' || *end == 't') {
      type = *end++;
      if (*end == ':') idx = strtol(end + 1, NULL, 10);
    } else {
      idx = strtol(end, NULL, 10);
      InputFile *f = &J.files[fi];
      return idx >= 0 && idx < (long)f->ic->nb_streams ? f->first_ist + (int)idx : -1;
    }
  }
  InputFile *f = &J.files[fi];
  long n = 0;
  for (unsigned s = 0; s < f->ic->nb_streams; s++) {
    InputStream *ist = &J.ists[f->first_ist + s];
    if (type && type_char(ist->st->codecpar->codec_type) != type) continue;
    if (type == 'v' && is_attached_pic(ist->st) && idx < 0) continue;
    if (idx < 0 || n == idx) return ist->global;
    n++;
  }
  return -1;
}

static int match_map(const cJSON *m, const InputStream *ist) {
  int fi = (int)jnum(m, "input", -1);
  if (fi != ist->file) return 0;
  const char *type = jstr(m, "type");
  if (type && *type && type_char(ist->st->codecpar->codec_type) != *type) return 0;
  double idx = jnum(m, "index", -1);
  if (idx >= 0) {
    /* index within the type (or within the file when no type) */
    InputFile *f = &J.files[fi];
    int n = 0;
    for (unsigned s = 0; s < f->ic->nb_streams; s++) {
      const InputStream *o = &J.ists[f->first_ist + s];
      if (type && *type && type_char(o->st->codecpar->codec_type) != *type) continue;
      if (o == ist) return n == (int)idx;
      n++;
    }
    return 0;
  }
  return 1;
}

typedef struct MapEntry {
  int ist;          /* global input stream, or -1 */
  char label[64];
} MapEntry;

static int collect_maps(const cJSON *out, MapEntry **list_out, int *nb_out) {
  const cJSON *maps = cJSON_GetObjectItemCaseSensitive(out, "maps");
  int cap = 16 + J.nb_ists * 2, nb = 0;
  MapEntry *list = av_calloc(cap, sizeof(*list));
  int no_v = jbool(out, "no_video"), no_a = jbool(out, "no_audio");
  int no_s = jbool(out, "no_subtitles"), no_d = jbool(out, "no_data");
  const AVOutputFormat *of = J.oc->oformat;
  if (cJSON_GetArraySize(maps) > 0) {
    const cJSON *m;
    cJSON_ArrayForEach(m, maps) {
      const char *label = jstr(m, "label");
      if (label) {
        if (nb < cap) {
          list[nb].ist = -1;
          av_strlcpy(list[nb].label, label, sizeof(list[nb].label));
          nb++;
        }
        continue;
      }
      int matched = 0;
      if (jbool(m, "exclude")) {
        for (int k = 0; k < nb; k++)
          if (list[k].ist >= 0 && match_map(m, &J.ists[list[k].ist])) {
            list[k].ist = -2;
            matched = 1;
          }
      } else {
        for (int g = 0; g < J.nb_ists && nb < cap; g++) {
          if (!match_map(m, &J.ists[g])) continue;
          list[nb].ist = g;
          list[nb].label[0] = 0;
          nb++;
          matched = 1;
        }
      }
      if (!matched && !jbool(m, "optional") && !jbool(m, "exclude")) {
        av_free(list);
        return fail(0, "Stream map matches no streams (input %d, type %s)", (int)jnum(m, "input", -1),
                    jstr(m, "type") ? jstr(m, "type") : "any");
      }
    }
    /* drop excluded and type-disabled entries */
    int w = 0;
    for (int k = 0; k < nb; k++) {
      if (list[k].ist == -2) continue;
      if (list[k].ist >= 0) {
        enum AVMediaType t = J.ists[list[k].ist].st->codecpar->codec_type;
        if ((t == AVMEDIA_TYPE_VIDEO && no_v) || (t == AVMEDIA_TYPE_AUDIO && no_a) ||
            (t == AVMEDIA_TYPE_SUBTITLE && no_s) || (t == AVMEDIA_TYPE_DATA && no_d))
          continue;
      }
      list[w++] = list[k];
    }
    nb = w;
  } else {
    /* automatic selection: the best video (largest picture, no cover art) and the best audio (most channels) */
    int best_v = -1, best_a = -1;
    int64_t v_score = -1, a_score = -1;
    for (int g = 0; g < J.nb_ists; g++) {
      AVStream *st = J.ists[g].st;
      AVCodecParameters *cp = st->codecpar;
      if (cp->codec_type == AVMEDIA_TYPE_VIDEO && !is_attached_pic(st) && !no_v && of->video_codec != AV_CODEC_ID_NONE) {
        int64_t s = (int64_t)cp->width * cp->height;
        if (s > v_score) { v_score = s; best_v = g; }
      } else if (cp->codec_type == AVMEDIA_TYPE_AUDIO && !no_a && of->audio_codec != AV_CODEC_ID_NONE) {
        int64_t s = cp->ch_layout.nb_channels;
        if (s > a_score) { a_score = s; best_a = g; }
      }
    }
    if (best_v >= 0) { list[nb].ist = best_v; nb++; }
    if (best_a >= 0) { list[nb].ist = best_a; nb++; }
    /* unlabeled filter_complex outputs */
    for (AVFilterInOut *o = J.fc_outs; o; o = o->next)
      if (!o->name && nb < cap) { list[nb].ist = -1; list[nb].label[0] = 0; nb++; }
  }
  if (!nb) {
    av_free(list);
    return fail(0, "The output would contain no streams");
  }
  *list_out = list;
  *nb_out = nb;
  return 0;
}

static int setup_output_stream(OutputStream *ost, const cJSON *out) {
  const char *key = ost->type == AVMEDIA_TYPE_VIDEO ? "video" : ost->type == AVMEDIA_TYPE_AUDIO ? "audio" : "other";
  ost->conf = cJSON_GetObjectItemCaseSensitive(out, key);
  const char *codec = jstr(ost->conf, "codec");
  const char *all = jstr(out, "codec");
  if (!codec) codec = all;
  if (!codec && ost->type != AVMEDIA_TYPE_VIDEO && ost->type != AVMEDIA_TYPE_AUDIO) codec = "copy";
  if (codec && !strcmp(codec, "copy")) {
    if (ost->source < 0) return fail(0, "Cannot stream-copy a filter graph output");
    ost->copy = 1;
    return 0;
  }
  if (!codec) {
    enum AVCodecID id = av_guess_codec(J.oc->oformat, NULL, J.oc->url, NULL, ost->type);
    if (id == AV_CODEC_ID_H264) codec = "h264";
    else {
      const AVCodec *c = avcodec_find_encoder(id);
      if (!c) return fail(0, "No default %s encoder for this output format", av_get_media_type_string(ost->type));
      codec = c->name;
    }
  }
  if (!strcmp(codec, "h264")) {
    if (ost->type != AVMEDIA_TYPE_VIDEO) return fail(0, "h264 is a video codec");
    ost->js = 1;
    return 0;
  }
  ost->codec = avcodec_find_encoder_by_name(codec);
  if (!ost->codec) return fail(0, "Encoder '%s' is not available in this build", codec);
  if (ost->codec->type != ost->type) return fail(0, "Encoder '%s' does not match the stream type", codec);
  return 0;
}

static int open_output(const cJSON *out) {
  const char *path = jstr(out, "path");
  if (!path) return fail(0, "Output has no path");
  const char *format = jstr(out, "format");
  int ret = avformat_alloc_output_context2(&J.oc, NULL, format, path);
  if (ret < 0 || !J.oc) return fail(ret, "Unknown output format for '%s'", path);

  MapEntry *maps = NULL;
  int nb_maps = 0;
  ret = collect_maps(out, &maps, &nb_maps);
  if (ret < 0) return ret;
  J.osts = av_calloc(nb_maps, sizeof(*J.osts));
  J.nb_osts = nb_maps;
  double max_v = jnum(out, "frames_video", 0);
  for (int i = 0; i < nb_maps; i++) {
    OutputStream *ost = &J.osts[i];
    ost->index = i;
    ost->source = maps[i].ist;
    ost->last_end_us = 0;
    if (ost->source >= 0) {
      ost->type = J.ists[ost->source].st->codecpar->codec_type;
    } else {
      /* find the filter_complex output pad */
      AVFilterInOut *o;
      int unnamed_i = 0;
      for (o = J.fc_outs; o; o = o->next) {
        if (maps[i].label[0] ? (o->name && !strcmp(o->name, maps[i].label)) : (!o->name && unnamed_i++ == 0)) break;
      }
      if (!o) {
        av_free(maps);
        return fail(0, "Filter graph output [%s] not found", maps[i].label);
      }
      ost->label_ctx = o->filter_ctx;
      ost->label_pad = o->pad_idx;
      av_strlcpy(ost->label, maps[i].label, sizeof(ost->label));
      ost->type = avfilter_pad_get_type(o->filter_ctx->output_pads, o->pad_idx);
    }
    ost->st = avformat_new_stream(J.oc, NULL);
    if (!ost->st) {
      av_free(maps);
      return AVERROR(ENOMEM);
    }
    ret = setup_output_stream(ost, out);
    if (ret < 0) {
      av_free(maps);
      return ret;
    }
    if (ost->type == AVMEDIA_TYPE_VIDEO && max_v > 0) ost->max_frames = (int64_t)max_v;
    if (ost->source >= 0) {
      InputStream *ist = &J.ists[ost->source];
      ist->st->discard = AVDISCARD_DEFAULT;
      J.files[ist->file].needed = 1;
      av_dict_copy(&ost->st->metadata, ist->st->metadata, 0);
      if (ost->copy) {
        if (ist->nb_copy >= 16) return fail(0, "Too many outputs for one input stream");
        ist->copy_osts[ist->nb_copy++] = i;
        ret = avcodec_parameters_copy(ost->st->codecpar, ist->st->codecpar);
        if (ret < 0) return ret;
        AVCodecParameters *cp = ost->st->codecpar;
        /* keep the input's codec tag (e.g. hvc1) where the output format accepts it, else let the
           muxer choose; same rule as the command-line program (streamcopy_init) */
        const struct AVCodecTag *const *ct = J.oc->oformat->codec_tag;
        unsigned int tag_tmp;
        if (ct && av_codec_get_id(ct, cp->codec_tag) != cp->codec_id && av_codec_get_tag2(ct, cp->codec_id, &tag_tmp))
          cp->codec_tag = 0;
        ost->st->time_base = ist->st->time_base;
        ost->st->avg_frame_rate = ist->st->avg_frame_rate;
        ost->st->r_frame_rate = ist->st->r_frame_rate;
        /* one aspect ratio for stream and codec (muxers such as Matroska refuse a mismatch): the
           container's if it states one, else the codec's, like the command-line program */
        if (cp->codec_type == AVMEDIA_TYPE_VIDEO) {
          AVRational sar = ist->st->sample_aspect_ratio.num ? ist->st->sample_aspect_ratio : cp->sample_aspect_ratio;
          ost->st->sample_aspect_ratio = cp->sample_aspect_ratio = sar;
        }
        ost->st->disposition = ist->st->disposition;
      } else {
        if (ist->decode) return fail(0, "Input %d stream %d is used twice for filtering", ist->file, ist->index);
        ist->decode = 1;
        ist->consumer_ost = i;
        J.need_graph = 1;
        /* the encoder output is upright: the rotation is applied by the filters */
        av_dict_set(&ost->st->metadata, "rotate", NULL, 0);
      }
    } else if (ost->copy) {
      return fail(0, "Cannot stream-copy a filter graph output");
    }
    /* codec tag, e.g. hvc1 */
    const char *tag = jstr(ost->conf, "tag");
    if (tag && strlen(tag) == 4) ost->st->codecpar->codec_tag = MKTAG(tag[0], tag[1], tag[2], tag[3]);
    if (ost->copy) apply_color(ost->st->codecpar, NULL, ost->conf);
  }
  av_free(maps);

  /* metadata: global from input 0 unless map_metadata = -1, then explicit values (empty = delete) */
  int mm = (int)jnum(out, "map_metadata", 0);
  if (mm >= 0 && mm < J.nb_files) av_dict_copy(&J.oc->metadata, J.files[mm].ic->metadata, 0);
  const cJSON *md = cJSON_GetObjectItemCaseSensitive(out, "metadata");
  const cJSON *it;
  cJSON_ArrayForEach(it, md) {
    if (cJSON_IsString(it)) av_dict_set(&J.oc->metadata, it->string, *it->valuestring ? it->valuestring : NULL, 0);
  }
  const cJSON *smd = cJSON_GetObjectItemCaseSensitive(out, "stream_metadata");
  cJSON_ArrayForEach(it, smd) {
    const char *type = jstr(it, "type"), *k = jstr(it, "key"), *v = jstr(it, "value");
    int idx = (int)jnum(it, "index", -1);
    if (!k) continue;
    int n = 0;
    for (int i = 0; i < J.nb_osts; i++) {
      OutputStream *ost = &J.osts[i];
      if (type && *type && type_char(ost->type) != *type) continue;
      if (idx < 0 || n == idx) {
        if (!strcmp(k, "rotate")) {
          /* only "rotate=0" is used: the picture is already upright after filtering */
        } else {
          av_dict_set(&ost->st->metadata, k, v && *v ? v : NULL, 0);
        }
      }
      n++;
    }
  }
  const cJSON *disp = cJSON_GetObjectItemCaseSensitive(out, "dispositions");
  cJSON_ArrayForEach(it, disp) {
    const char *type = jstr(it, "type"), *v = jstr(it, "value");
    if (!v) continue;
    int d = 0;
    if (strcmp(v, "0") && strcmp(v, "none")) {
      d = av_disposition_from_string(v);
      if (d < 0) return fail(0, "Unknown disposition '%s'", v);
    }
    for (int i = 0; i < J.nb_osts; i++)
      if (!type || !*type || type_char(J.osts[i].type) == *type) J.osts[i].st->disposition = d;
  }
  const cJSON *mo = cJSON_GetObjectItemCaseSensitive(out, "muxer_options");
  cJSON_ArrayForEach(it, mo) {
    if (cJSON_IsString(it)) av_dict_set(&J.mux_opts, it->string, it->valuestring, 0);
    else if (cJSON_IsNumber(it)) av_dict_set_int(&J.mux_opts, it->string, (int64_t)it->valuedouble, 0);
  }
  J.shortest = jbool(out, "shortest");
  J.shortest_end_us = AV_NOPTS_VALUE;

  if (!(J.oc->oformat->flags & AVFMT_NOFILE)) {
    ret = avio_open(&J.oc->pb, path, AVIO_FLAG_WRITE);
    if (ret < 0) return fail(ret, "Could not open the output file");
  }
  return 0;
}

static int browser_decodes(const char *codec) {
  const cJSON *list = cJSON_GetObjectItemCaseSensitive(J.spec, "browser_decoders");
  const cJSON *it;
  cJSON_ArrayForEach(it, list) if (cJSON_IsString(it) && !strcmp(it->valuestring, codec)) return 1;
  return 0;
}

static int setup_decoders(void) {
  for (int i = 0; i < J.nb_ists; i++) {
    InputStream *ist = &J.ists[i];
    if (!ist->decode) continue;
    J.files[ist->file].needed = 1;
    ist->st->discard = AVDISCARD_DEFAULT;
    const AVCodec *dec = avcodec_find_decoder(ist->st->codecpar->codec_id);
    if (!dec) return fail(0, "No decoder for input %d stream %d (%s)", ist->file, ist->index,
                           avcodec_get_name(ist->st->codecpar->codec_id));
    ist->dec = avcodec_alloc_context3(dec);
    if (!ist->dec) return AVERROR(ENOMEM);
    int ret = avcodec_parameters_to_context(ist->dec, ist->st->codecpar);
    if (ret < 0) return ret;
    ist->dec->pkt_timebase = ist->st->time_base;
    ist->dec->thread_count = 1;
    ret = avcodec_open2(ist->dec, dec, NULL);
    if (ret < 0) return fail(ret, "Could not open the %s decoder", dec->name);
    ist->pending = av_fifo_alloc2(16, sizeof(AVFrame *), AV_FIFO_FLAG_AUTO_GROW);
    av_fifo_auto_grow_limit(ist->pending, 4096);
    if (ist->st->codecpar->codec_id == AV_CODEC_ID_AAC && browser_decodes("aac")) {
      ist->js_dec = 1;
      ist->js_trims = av_fifo_alloc2(16, sizeof(JsTrim), AV_FIFO_FLAG_AUTO_GROW);
      push_event(XF_DECODER_QUERY, ist->global);
    }
  }
  return 0;
}

static int parse_filter_complex(const char *fc) {
  int ret = avfilter_graph_parse2(J.graph, fc, &J.fc_ins, &J.fc_outs);
  if (ret < 0) return fail(ret, "Invalid filter_complex");
  return 0;
}

static int link_filter_complex_inputs(void) {
  for (AVFilterInOut *in = J.fc_ins; in; in = in->next) {
    if (!in->name) return fail(0, "filter_complex inputs must be labeled, e.g. [0:v:0]");
    int g = resolve_stream_spec(in->name, NULL);
    if (g < 0) return fail(0, "filter_complex input [%s] matches no stream", in->name);
    InputStream *ist = &J.ists[g];
    if (ist->decode) return fail(0, "Input stream [%s] is used twice for filtering", in->name);
    ist->decode = 1;
    ist->consumer_ctx = in->filter_ctx;
    ist->consumer_pad = in->pad_idx;
  }
  return 0;
}

/* ------------------------------------------------------------------------------------------ */

EMSCRIPTEN_KEEPALIVE
const char *xf_error(void) { return J.error; }

EMSCRIPTEN_KEEPALIVE
void xf_set_log_level(int level) { av_log_set_level(level); }

EMSCRIPTEN_KEEPALIVE
/* Expected output length, for progress when the caller gives none: the longest input that is used,
   after -ss / -t / -stream_loop. Unknown (0) when no used input has a known, finite length. */
static int64_t expected_length(void) {
  int64_t best = 0;
  for (int i = 0; i < J.nb_files; i++) {
    InputFile *f = &J.files[i];
    if (!f->needed) continue;
    int64_t len = INT64_MAX;
    if (f->ic->duration != AV_NOPTS_VALUE && f->ic->duration > 0 && f->loops_left >= 0) {
      int64_t per = f->ic->duration - (f->start_time > 0 ? f->start_time : 0);
      if (per > 0) len = per * (f->loops_left + 1);
    }
    if (f->recording_time != INT64_MAX) len = FFMIN(len, f->recording_time);
    if (len != INT64_MAX) best = FFMAX(best, len);
  }
  return best;
}

int xf_open(const char *json) {
  memset(&J, 0, sizeof(J));
  av_log_set_callback(log_cb);
  J.spec = cJSON_Parse(json);
  if (!J.spec) return fail(0, "Invalid job description (JSON)");
  av_log_set_level((int)jnum(J.spec, "log_level", AV_LOG_INFO));
  J.frame = av_frame_alloc();
  J.pkt = av_packet_alloc();
  J.js_pkt = av_packet_alloc();
  J.mux_queue = av_fifo_alloc2(64, sizeof(AVPacket *), AV_FIFO_FLAG_AUTO_GROW);
  av_fifo_auto_grow_limit(J.mux_queue, 1 << 16);
  int ret = open_inputs(cJSON_GetObjectItemCaseSensitive(J.spec, "inputs"));
  if (ret < 0) return ret;
  const char *fc = jstr(J.spec, "filter_complex");
  if (fc && *fc) {
    J.graph = avfilter_graph_alloc();
    J.graph->nb_threads = 1;
    J.need_graph = 1;
    if ((ret = parse_filter_complex(fc)) < 0) return ret;
    if ((ret = link_filter_complex_inputs()) < 0) return ret;
  }
  const cJSON *out = cJSON_GetObjectItemCaseSensitive(J.spec, "output");
  if (!out) return fail(0, "No output");
  if ((ret = open_output(out)) < 0) return ret;
  if (J.need_graph && !J.graph) {
    J.graph = avfilter_graph_alloc();
    J.graph->nb_threads = 1;
  }
  if ((ret = setup_decoders()) < 0) return ret;
  /* a filter_complex with only source filters (e.g. anullsrc) has no inputs to wait for */
  if (J.need_graph && all_sources_ready()) {
    if ((ret = configure_graph()) < 0) return ret;
  } else if (!J.need_graph && header_ready()) {
    if ((ret = write_header()) < 0) return ret;
  }
  J.state = J.need_graph && !J.graph_ready ? ST_INIT : ST_RUN;
  J.expected_us = expected_length();
  return 0;
}

static int js_flush_pending(void) {
  for (int i = 0; i < J.nb_ists; i++)
    if (J.ists[i].js_eof_pending) return 1;
  return 0;
}

static int step_run(void) {
  int ret;
  /* 1. pull frames that are ready */
  if (J.graph_ready) {
    for (int i = 0; i < J.nb_osts; i++) {
      OutputStream *ost = &J.osts[i];
      if (!ost->sink) continue;
      ret = av_buffersink_get_frame_flags(ost->sink, J.frame, AV_BUFFERSINK_FLAG_NO_REQUEST);
      if (ret == AVERROR(EAGAIN)) continue;
      if (ret == AVERROR_EOF) {
        ost_finish(ost);
        continue;
      }
      if (ret < 0) return fail(ret, "Filtering failed");
      if (ost->finished) { /* keep the graph moving, drop the frame */
        av_frame_unref(J.frame);
        return XF_AGAIN;
      }
      return handle_sink_frame(ost, J.frame);
    }
  }
  if (all_finished()) {
    J.state = ST_FLUSH;
    return XF_AGAIN;
  }
  /* 2. ask the graph for more */
  if (J.graph_ready && J.graph) {
    int any_sink = 0;
    for (int i = 0; i < J.nb_osts; i++)
      if (J.osts[i].sink && !J.osts[i].finished) any_sink = 1;
    if (any_sink) {
      ret = avfilter_graph_request_oldest(J.graph);
      if (ret >= 0) return XF_AGAIN;
      if (ret == AVERROR_EOF) {
        for (int i = 0; i < J.nb_osts; i++)
          if (J.osts[i].sink) {
            /* drain what is left before finishing */
            while (av_buffersink_get_frame_flags(J.osts[i].sink, J.frame, AV_BUFFERSINK_FLAG_NO_REQUEST) >= 0) {
              ret = handle_sink_frame(&J.osts[i], J.frame);
              if (ret != 0) return ret;
            }
            ost_finish(&J.osts[i]);
          }
        return XF_AGAIN;
      }
      if (ret != AVERROR(EAGAIN)) return fail(ret, "Filtering failed");
    }
  }
  /* 3. read more input */
  int fi = choose_file();
  if (fi < 0 && js_flush_pending()) return XF_AGAIN;
  if (fi < 0) {
    /* nothing left to read: everything that is not finished yet is done */
    for (int i = 0; i < J.nb_osts; i++)
      if (!J.osts[i].sink) ost_finish(&J.osts[i]);
    int sinks_open = 0;
    for (int i = 0; i < J.nb_osts; i++)
      if (J.osts[i].sink && !J.osts[i].finished) sinks_open = 1;
    if (!sinks_open) J.state = ST_FLUSH;
    else if (J.graph_ready) {
      /* all sources closed; the graph will report EOF on the next request */
      ret = avfilter_graph_request_oldest(J.graph);
      if (ret == AVERROR(EAGAIN)) {
        for (int i = 0; i < J.nb_osts; i++) ost_finish(&J.osts[i]);
        J.state = ST_FLUSH;
      }
    }
    return XF_AGAIN;
  }
  ret = read_file(fi);
  return ret < 0 ? ret : ret > 0 ? ret : XF_AGAIN;
}

static int step_flush(void) {
  int ret;
  for (int i = 0; i < J.nb_osts; i++) {
    OutputStream *ost = &J.osts[i];
    if (ost->flushed) continue;
    ost->flushed = 1;
    if (ost->js) {
      J.event_ost = i;
      return XF_VIDEO_FLUSH;
    }
    if (ost->enc) {
      if (!J.header_written && header_ready()) {
        if ((ret = write_header()) < 0) return ret;
      }
      if ((ret = encode_frame(ost, NULL)) < 0) return ret;
    }
  }
  if (!J.header_written) {
    /* browser encoder produced nothing (e.g. zero frames): write what we have */
    if ((ret = write_header()) < 0) return ret;
  }
  ret = av_write_trailer(J.oc);
  if (ret < 0) return fail(ret, "Could not finish the output file");
  if (!(J.oc->oformat->flags & AVFMT_NOFILE)) avio_closep(&J.oc->pb);
  J.state = ST_DONE;
  return XF_DONE;
}

EMSCRIPTEN_KEEPALIVE
int xf_step(void) {
  if (J.state == ST_FAILED) return AVERROR(EINVAL);
  if (J.nb_events) {
    int ev = J.events[0];
    J.event_ost = J.event_osts[0];
    J.nb_events--;
    memmove(J.events, J.events + 1, J.nb_events * sizeof(int));
    memmove(J.event_osts, J.event_osts + 1, J.nb_events * sizeof(int));
    return ev;
  }
  int ret;
  switch (J.state) {
  case ST_INIT: {
    int fi = choose_file();
    if (fi < 0 && js_flush_pending()) return XF_AGAIN;
    if (fi < 0) {
      /* every source reached EOF without a frame */
      for (int i = 0; i < J.nb_ists; i++)
        if (J.ists[i].decode) J.ists[i].ready = 1;
      if ((ret = configure_graph()) < 0) return ret;
    } else if ((ret = read_file(fi)) != 0) {
      if (J.graph_ready && J.state == ST_INIT) J.state = ST_RUN;
      return ret;
    }
    if (J.graph_ready) J.state = ST_RUN;
    return XF_AGAIN;
  }
  case ST_RUN:
    return step_run();
  case ST_FLUSH:
    return step_flush();
  case ST_DONE:
    return XF_DONE;
  default:
    return fail(0, "Not opened");
  }
}

/* ---- browser encoder interface ----------------------------------------------------------- */

EMSCRIPTEN_KEEPALIVE int xf_event_ost(void) { return J.event_ost; }
EMSCRIPTEN_KEEPALIVE uint8_t *xf_frame_data(void) { return J.frame_buf; }
EMSCRIPTEN_KEEPALIVE int xf_frame_size(void) { return J.frame_size; }
EMSCRIPTEN_KEEPALIVE int xf_frame_width(void) { return J.frame_w; }
EMSCRIPTEN_KEEPALIVE int xf_frame_height(void) { return J.frame_h; }
EMSCRIPTEN_KEEPALIVE double xf_frame_pts_us(void) { return J.frame_pts_us; }
EMSCRIPTEN_KEEPALIVE double xf_frame_duration_us(void) { return J.frame_dur_us; }
EMSCRIPTEN_KEEPALIVE double xf_out_time_us(void) { return (double)J.out_time_us; }
EMSCRIPTEN_KEEPALIVE double xf_expected_us(void) { return (double)J.expected_us; }

/* JSON description of an output stream for the browser encoder. Free with xf_free. */
EMSCRIPTEN_KEEPALIVE
char *xf_ost_info(int i) {
  if (i < 0 || i >= J.nb_osts) return NULL;
  OutputStream *ost = &J.osts[i];
  cJSON *o = cJSON_CreateObject();
  cJSON_AddNumberToObject(o, "index", i);
  cJSON_AddStringToObject(o, "type", av_get_media_type_string(ost->type));
  if (ost->sink && ost->type == AVMEDIA_TYPE_VIDEO) {
    cJSON_AddNumberToObject(o, "width", av_buffersink_get_w(ost->sink));
    cJSON_AddNumberToObject(o, "height", av_buffersink_get_h(ost->sink));
    AVRational fr = av_buffersink_get_frame_rate(ost->sink);
    if (fr.num > 0 && fr.den > 0) cJSON_AddNumberToObject(o, "framerate", av_q2d(fr));
  }
  if (ost->conf) cJSON_AddItemToObject(o, "conf", cJSON_Duplicate(ost->conf, 1));
  cJSON_AddStringToObject(o, "format", J.oc->oformat->name);
  char *s = cJSON_PrintUnformatted(o);
  cJSON_Delete(o);
  return s;
}

EMSCRIPTEN_KEEPALIVE void xf_free(void *p) { free(p); }

/* Codec configuration record (avcC) from the browser encoder. */
EMSCRIPTEN_KEEPALIVE
int xf_set_extradata(int i, const uint8_t *data, int size) {
  if (i < 0 || i >= J.nb_osts || !J.osts[i].js) return fail(0, "Bad output stream");
  OutputStream *ost = &J.osts[i];
  if (J.header_written) return 0; /* already written; later changes are ignored */
  AVCodecParameters *cp = ost->st->codecpar;
  av_freep(&cp->extradata);
  cp->extradata_size = 0;
  if (size <= 0) { /* Annex B stream: parameter sets travel in the packets */
    ost->has_extradata = 1;
    return header_ready() ? write_header() : 0;
  }
  cp->extradata = av_mallocz(size + AV_INPUT_BUFFER_PADDING_SIZE);
  if (!cp->extradata) return AVERROR(ENOMEM);
  memcpy(cp->extradata, data, size);
  cp->extradata_size = size;
  ost->has_extradata = 1;
  if (header_ready()) return write_header();
  return 0;
}

/* An encoded packet from the browser encoder. Timestamps in microseconds. */
EMSCRIPTEN_KEEPALIVE
int xf_push_packet(int i, const uint8_t *data, int size, double pts_us, double duration_us, int key) {
  if (i < 0 || i >= J.nb_osts || !J.osts[i].js) return fail(0, "Bad output stream");
  OutputStream *ost = &J.osts[i];
  AVPacket *pkt = J.pkt;
  int ret = av_new_packet(pkt, size);
  if (ret < 0) return ret;
  memcpy(pkt->data, data, size);
  pkt->pts = pkt->dts = (int64_t)llround(pts_us);
  pkt->duration = duration_us > 0 ? (int64_t)llround(duration_us) : 0;
  pkt->time_base = AV_TIME_BASE_Q;
  if (key) pkt->flags |= AV_PKT_FLAG_KEY;
  return mux_packet(ost, pkt);
}

/* ---- browser decoder interface ----------------------------------------------------------- */

/* JSON description of an input stream (codec, sample rate, channels, profile). Free with xf_free. */
EMSCRIPTEN_KEEPALIVE
char *xf_ist_info(int g) {
  if (g < 0 || g >= J.nb_ists) return NULL;
  AVCodecParameters *cp = J.ists[g].st->codecpar;
  cJSON *o = cJSON_CreateObject();
  cJSON_AddStringToObject(o, "codec", avcodec_get_name(cp->codec_id));
  cJSON_AddNumberToObject(o, "sampleRate", cp->sample_rate);
  cJSON_AddNumberToObject(o, "channels", cp->ch_layout.nb_channels);
  cJSON_AddNumberToObject(o, "profile", cp->profile);
  cJSON_AddNumberToObject(o, "extradataSize", cp->extradata_size);
  char *s = cJSON_PrintUnformatted(o);
  cJSON_Delete(o);
  return s;
}
EMSCRIPTEN_KEEPALIVE uint8_t *xf_ist_extradata(int g) { return g >= 0 && g < J.nb_ists ? J.ists[g].st->codecpar->extradata : NULL; }

EMSCRIPTEN_KEEPALIVE
void xf_set_js_decoder(int g, int ok) {
  if (g >= 0 && g < J.nb_ists && J.ists[g].js_dec == 1) {
    J.ists[g].js_dec = ok ? 2 : -1;
    if (ok) av_log(NULL, AV_LOG_INFO, "Input %d stream %d: decoded by the browser\n", J.ists[g].file, J.ists[g].index);
  }
}

EMSCRIPTEN_KEEPALIVE uint8_t *xf_packet_data(void) { return J.js_pkt->data; }
EMSCRIPTEN_KEEPALIVE int xf_packet_size(void) { return J.js_pkt->size; }
EMSCRIPTEN_KEEPALIVE double xf_packet_pts_us(void) {
  const InputStream *ist = &J.ists[J.event_ost];
  int64_t ts = J.js_pkt->pts != AV_NOPTS_VALUE ? J.js_pkt->pts : J.js_pkt->dts;
  return ts == AV_NOPTS_VALUE ? NAN : (double)av_rescale_q(ts, ist->st->time_base, AV_TIME_BASE_Q);
}
EMSCRIPTEN_KEEPALIVE double xf_packet_duration_us(void) {
  const InputStream *ist = &J.ists[J.event_ost];
  return J.js_pkt->duration > 0 ? (double)av_rescale_q(J.js_pkt->duration, ist->st->time_base, AV_TIME_BASE_Q) : 0;
}

/* Decoded audio from the browser: planar float, channel after channel. */
EMSCRIPTEN_KEEPALIVE
int xf_push_audio(int g, const float *data, int nb_samples, int channels, int sample_rate, double pts_us) {
  if (g < 0 || g >= J.nb_ists || J.ists[g].js_dec != 2) return fail(0, "Bad input stream");
  InputStream *ist = &J.ists[g];
  /* find this frame's trim instructions (matched by timestamp; packets without any were not queued) */
  /* Same order as FFmpeg's decode.c (discard_samples): side data resets the running skip count, a
     discarded frame uses up its length of it, then the rest of the count comes off this frame's start. */
  int skip_start = 0, skip_end = 0;
  JsTrim t;
  while (isfinite(pts_us) && av_fifo_peek(ist->js_trims, &t, 1, 0) >= 0) {
    if (t.pts_us == AV_NOPTS_VALUE || t.pts_us < pts_us - 1000) {
      av_fifo_drain2(ist->js_trims, 1); /* that packet produced no output */
      if (t.has_skip) ist->js_skip = t.skip_start;
      continue;
    }
    if (t.pts_us <= pts_us + 1000) {
      av_fifo_drain2(ist->js_trims, 1);
      if (t.has_skip) {
        ist->js_skip = t.skip_start;
        if (t.skip_end > 0 && t.skip_end < nb_samples) skip_end = t.skip_end;
      }
      if (t.discard) {
        ist->js_skip = FFMAX(0, ist->js_skip - nb_samples);
        ist->last_pts = av_rescale_q((int64_t)llround(pts_us), AV_TIME_BASE_Q, ist->st->time_base) +
                        av_rescale_q(nb_samples, (AVRational){1, sample_rate}, ist->st->time_base);
        return 0;
      }
    }
    break;
  }
  if (ist->js_skip > 0) {
    skip_start = FFMIN(ist->js_skip, nb_samples);
    ist->js_skip -= skip_start;
  }
  skip_end = FFMIN(skip_end, nb_samples - skip_start);
  int keep = nb_samples - skip_start - skip_end;
  if (keep <= 0) return 0;
  AVFrame *f = av_frame_alloc();
  if (!f) return AVERROR(ENOMEM);
  f->format = AV_SAMPLE_FMT_FLTP;
  f->nb_samples = keep;
  f->sample_rate = sample_rate;
  av_channel_layout_default(&f->ch_layout, channels);
  int ret = av_frame_get_buffer(f, 0);
  if (ret < 0) {
    av_frame_free(&f);
    return ret;
  }
  for (int c = 0; c < channels; c++)
    memcpy(f->extended_data[c], data + (size_t)c * nb_samples + skip_start, sizeof(float) * keep);
  if (isfinite(pts_us)) {
    int64_t start_us = (int64_t)llround(pts_us) + av_rescale(skip_start, AV_TIME_BASE, sample_rate);
    f->pts = av_rescale_q(start_us, AV_TIME_BASE_Q, ist->st->time_base);
  } else {
    f->pts = ist->last_pts;
  }
  if (f->pts != AV_NOPTS_VALUE)
    ist->last_pts = f->pts + av_rescale_q(keep + skip_end, (AVRational){1, sample_rate}, ist->st->time_base);
  f->time_base = ist->st->time_base;
  ret = push_frame(ist, f);
  av_frame_free(&f);
  return ret;
}

EMSCRIPTEN_KEEPALIVE
int xf_js_decoder_done(int g) {
  if (g < 0 || g >= J.nb_ists) return fail(0, "Bad input stream");
  InputStream *ist = &J.ists[g];
  if (!ist->js_eof_pending || ist->eof) return 0;
  ist->js_eof_pending = 0;
  int ret = finish_decoding(ist);
  if (J.graph_ready && J.state == ST_INIT) J.state = ST_RUN;
  return ret;
}

/* ---- teardown ---------------------------------------------------------------------------- */

EMSCRIPTEN_KEEPALIVE
void xf_close(void) {
  if (J.oc) {
    if (J.oc->pb && !(J.oc->oformat->flags & AVFMT_NOFILE)) avio_closep(&J.oc->pb);
    avformat_free_context(J.oc);
  }
  for (int i = 0; i < J.nb_osts; i++) avcodec_free_context(&J.osts[i].enc);
  for (int i = 0; i < J.nb_ists; i++) {
    InputStream *ist = &J.ists[i];
    avcodec_free_context(&ist->dec);
    if (ist->pending) {
      AVFrame *f;
      while (av_fifo_read(ist->pending, &f, 1) >= 0) av_frame_free(&f);
      av_fifo_freep2(&ist->pending);
    }
    av_fifo_freep2(&ist->js_trims);
  }
  for (int i = 0; i < J.nb_files; i++) avformat_close_input(&J.files[i].ic);
  avfilter_inout_free(&J.fc_ins);
  avfilter_inout_free(&J.fc_outs);
  avfilter_graph_free(&J.graph);
  if (J.mux_queue) {
    AVPacket *p;
    while (av_fifo_read(J.mux_queue, &p, 1) >= 0) av_packet_free(&p);
    av_fifo_freep2(&J.mux_queue);
  }
  av_frame_free(&J.frame);
  av_packet_free(&J.pkt);
  av_packet_free(&J.js_pkt);
  av_free(J.frame_buf);
  av_free(J.files);
  av_free(J.ists);
  av_free(J.osts);
  av_dict_free(&J.mux_opts);
  cJSON_Delete(J.spec);
  memset(&J, 0, sizeof(J));
}

/* ---- probe ------------------------------------------------------------------------------- */

/* Stream information for each input path. Input: JSON array of paths. Free the result with xf_free. */
EMSCRIPTEN_KEEPALIVE
char *xf_probe(const char *json) {
  av_log_set_callback(log_cb);
  cJSON *paths = cJSON_Parse(json);
  cJSON *res = cJSON_CreateArray();
  const cJSON *p;
  cJSON_ArrayForEach(p, paths) {
    cJSON *o = cJSON_CreateObject();
    cJSON_AddItemToArray(res, o);
    if (!cJSON_IsString(p)) continue;
    AVFormatContext *ic = NULL;
    int ret = avformat_open_input(&ic, p->valuestring, NULL, NULL);
    if (ret >= 0) ret = avformat_find_stream_info(ic, NULL);
    if (ret < 0) {
      char e[AV_ERROR_MAX_STRING_SIZE];
      av_strerror(ret, e, sizeof(e));
      cJSON_AddStringToObject(o, "error", e);
      avformat_close_input(&ic);
      continue;
    }
    cJSON_AddStringToObject(o, "format", ic->iformat->name);
    cJSON_AddNumberToObject(o, "duration", ic->duration != AV_NOPTS_VALUE ? ic->duration / (double)AV_TIME_BASE : 0);
    cJSON_AddNumberToObject(o, "bitRate", (double)ic->bit_rate);
    cJSON *streams = cJSON_AddArrayToObject(o, "streams");
    for (unsigned i = 0; i < ic->nb_streams; i++) {
      AVStream *st = ic->streams[i];
      AVCodecParameters *cp = st->codecpar;
      cJSON *s = cJSON_CreateObject();
      cJSON_AddItemToArray(streams, s);
      cJSON_AddNumberToObject(s, "index", i);
      cJSON_AddStringToObject(s, "type", av_get_media_type_string(cp->codec_type) ? av_get_media_type_string(cp->codec_type) : "unknown");
      cJSON_AddStringToObject(s, "codec", avcodec_get_name(cp->codec_id));
      if (st->duration != AV_NOPTS_VALUE) cJSON_AddNumberToObject(s, "duration", st->duration * av_q2d(st->time_base));
      if (cp->bit_rate) cJSON_AddNumberToObject(s, "bitRate", (double)cp->bit_rate);
      if (cp->codec_type == AVMEDIA_TYPE_VIDEO) {
        cJSON_AddNumberToObject(s, "width", cp->width);
        cJSON_AddNumberToObject(s, "height", cp->height);
        AVRational fr = st->avg_frame_rate.num ? st->avg_frame_rate : st->r_frame_rate;
        if (fr.num && fr.den) cJSON_AddNumberToObject(s, "frameRate", av_q2d(fr));
        const char *pf = av_get_pix_fmt_name(cp->format);
        if (pf) cJSON_AddStringToObject(s, "pixelFormat", pf);
        int32_t *m;
        double rot = display_rotation(st, &m);
        cJSON_AddNumberToObject(s, "rotation", m ? rot : 0);
        cJSON_AddBoolToObject(s, "attachedPic", is_attached_pic(st));
      } else if (cp->codec_type == AVMEDIA_TYPE_AUDIO) {
        cJSON_AddNumberToObject(s, "sampleRate", cp->sample_rate);
        cJSON_AddNumberToObject(s, "channels", cp->ch_layout.nb_channels);
        if (cp->profile >= 0) {
          const char *prof = avcodec_profile_name(cp->codec_id, cp->profile);
          if (prof) cJSON_AddStringToObject(s, "profile", prof);
        }
      }
    }
    avformat_close_input(&ic);
  }
  cJSON_Delete(paths);
  char *s = cJSON_PrintUnformatted(res);
  cJSON_Delete(res);
  return s;
}
