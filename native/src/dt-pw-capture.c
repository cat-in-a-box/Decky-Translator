// dt-pw-capture - gamescope PipeWire capture helper for Decky Translator live mode.
// Negotiates gamescope's focus_appid so frames contain only the game
// streams 16x16 block-mean signatures on stdout
// writes the latest frame as PNG on a CAPTURE command from stdin.
//
// stdout:
//   READY <width> <height> <locked 0|1>
//   SIG <emit_seq> <frame_seq> <512 hex chars>
//   SAVED <frame_seq> <width> <height> <path>
//   ERR <message>
// stdin: "CAPTURE <path>\n" | "QUIT\n"

#include <errno.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <pipewire/pipewire.h>
#include <spa/param/video/format-utils.h>

// gamescope's custom SPA format properties (src/pipewire_gamescope.hpp).
enum {
    SPA_FORMAT_VIDEO_requested_size = 0x70000,
    SPA_FORMAT_VIDEO_gamescope_focus_appid = 0x70001,
};

#define GRID 16
#define SIG_BYTES (GRID * GRID)
#define EMIT_INTERVAL_NS (33 * SPA_NSEC_PER_MSEC)
#define HEARTBEAT_NS (200 * SPA_NSEC_PER_MSEC)
#define DRAIN_IDLE_NS (250 * SPA_NSEC_PER_MSEC)
#define DRAIN_UNLINK_NS (150 * SPA_NSEC_PER_MSEC)

struct state {
    struct pw_main_loop *loop;
    struct pw_stream *stream;
    struct spa_source *timer;

    int64_t appid;
    bool locked;
    bool ready_sent;
    bool quitting;
    bool draining;
    uint64_t drain_until;

    uint32_t width;
    uint32_t height;

    uint8_t *frame_copy;      // BGRx copy of the newest emitted frame
    size_t frame_copy_size;
    uint32_t frame_w, frame_h, frame_stride;  // geometry the copy was taken with
    uint64_t frame_seq;       // increments per real frame from gamescope
    uint64_t emit_seq;        // increments per SIG line (incl. heartbeats)
    uint8_t sig[SIG_BYTES];
    bool have_sig;
    uint64_t last_emit_ns;

    char stdin_buf[1024];
    size_t stdin_len;
};

static uint64_t now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return SPA_TIMESPEC_TO_NSEC(&ts);
}

// PNG writer using zlib stored blocks: one memcpy pass (about 10 ms) instead of a deflate, still a valid PNG.
static uint32_t g_crc_table[256];

static void crc_init(void)
{
    for (uint32_t n = 0; n < 256; n++) {
        uint32_t c = n;
        for (int k = 0; k < 8; k++)
            c = (c & 1) ? 0xEDB88320u ^ (c >> 1) : c >> 1;
        g_crc_table[n] = c;
    }
}

static uint32_t crc32_update(uint32_t c, const uint8_t *p, size_t n)
{
    for (size_t i = 0; i < n; i++)
        c = g_crc_table[(c ^ p[i]) & 0xFF] ^ (c >> 8);
    return c;
}

static uint32_t adler32_buf(const uint8_t *p, size_t n)
{
    uint32_t a = 1, b = 0;
    for (size_t i = 0; i < n; i++) {
        a += p[i];
        if (a >= 65521) a -= 65521;
        b += a;
        if (b >= 65521) b -= 65521;
    }
    return (b << 16) | a;
}

static void put_be32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

static size_t png_chunk(uint8_t *out, const char *type, const uint8_t *data, size_t len)
{
    put_be32(out, (uint32_t)len);
    memcpy(out + 4, type, 4);
    if (len)
        memcpy(out + 8, data, len);
    uint32_t c = crc32_update(0xFFFFFFFFu, out + 4, 4 + len);
    put_be32(out + 8 + len, ~c);
    return 12 + len;
}

static bool write_png_stored(const char *path, const uint8_t *bgrx,
                             uint32_t w, uint32_t h, uint32_t stride)
{
    size_t raw_len = (size_t)h * (1 + (size_t)w * 3);
    uint8_t *raw = malloc(raw_len);
    if (!raw)
        return false;
    uint8_t *dst = raw;
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *src = bgrx + (size_t)y * stride;
        *dst++ = 0;   // per-row filter: none
        for (uint32_t x = 0; x < w; x++) {
            *dst++ = src[x * 4 + 2];
            *dst++ = src[x * 4 + 1];
            *dst++ = src[x * 4 + 0];
        }
    }

    size_t nblocks = (raw_len + 65534) / 65535;
    size_t zlen = 2 + raw_len + nblocks * 5 + 4;
    size_t cap = 8 + 25 + 12 + zlen + 12;
    uint8_t *out = malloc(cap);
    if (!out) {
        free(raw);
        return false;
    }

    static const uint8_t sig[8] = { 0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n' };
    memcpy(out, sig, 8);
    size_t off = 8;

    uint8_t ihdr[13];
    put_be32(ihdr, w);
    put_be32(ihdr + 4, h);
    ihdr[8] = 8;    // bit depth
    ihdr[9] = 2;    // truecolor RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    off += png_chunk(out + off, "IHDR", ihdr, 13);

    uint8_t *idat = out + off + 8;
    size_t zoff = 0;
    idat[zoff++] = 0x78;
    idat[zoff++] = 0x01;
    size_t remaining = raw_len;
    const uint8_t *rp = raw;
    while (remaining > 0) {
        uint16_t blen = remaining > 65535 ? 65535 : (uint16_t)remaining;
        idat[zoff++] = remaining <= 65535 ? 1 : 0;
        idat[zoff++] = (uint8_t)(blen & 0xFF);
        idat[zoff++] = (uint8_t)(blen >> 8);
        idat[zoff++] = (uint8_t)(~blen & 0xFF);
        idat[zoff++] = (uint8_t)((~blen >> 8) & 0xFF);
        memcpy(idat + zoff, rp, blen);
        zoff += blen;
        rp += blen;
        remaining -= blen;
    }
    put_be32(idat + zoff, adler32_buf(raw, raw_len));
    zoff += 4;
    put_be32(out + off, (uint32_t)zoff);
    memcpy(out + off + 4, "IDAT", 4);
    uint32_t c = crc32_update(0xFFFFFFFFu, out + off + 4, 4 + zoff);
    put_be32(out + off + 8 + zoff, ~c);
    off += 12 + zoff;

    off += png_chunk(out + off, "IEND", NULL, 0);
    free(raw);

    FILE *f = fopen(path, "wb");
    if (!f) {
        free(out);
        return false;
    }
    size_t wrote = fwrite(out, 1, off, f);
    fclose(f);
    free(out);
    return wrote == off;
}

static void emit_sig(struct state *s)
{
    static const char hexd[] = "0123456789abcdef";
    char line[64 + SIG_BYTES * 2];
    int off = snprintf(line, sizeof(line), "SIG %llu %llu ",
                       (unsigned long long)++s->emit_seq,
                       (unsigned long long)s->frame_seq);
    for (int i = 0; i < SIG_BYTES; i++) {
        line[off++] = hexd[s->sig[i] >> 4];
        line[off++] = hexd[s->sig[i] & 0xF];
    }
    line[off++] = '\n';
    fwrite(line, 1, off, stdout);
    fflush(stdout);
    s->last_emit_ns = now_ns();
}

static void compute_sig(struct state *s, const uint8_t *data, uint32_t stride)
{
    for (int by = 0; by < GRID; by++) {
        uint32_t y0 = (uint32_t)((uint64_t)by * s->height / GRID);
        uint32_t y1 = (uint32_t)((uint64_t)(by + 1) * s->height / GRID);
        if (y1 <= y0) y1 = y0 + 1;
        for (int bx = 0; bx < GRID; bx++) {
            uint32_t x0 = (uint32_t)((uint64_t)bx * s->width / GRID);
            uint32_t x1 = (uint32_t)((uint64_t)(bx + 1) * s->width / GRID);
            if (x1 <= x0) x1 = x0 + 1;
            uint32_t sum = 0, n = 0;
            uint32_t ystep = (y1 - y0 + 7) / 8;
            uint32_t xstep = (x1 - x0 + 7) / 8;
            for (uint32_t y = y0; y < y1; y += ystep) {
                const uint8_t *row = data + (size_t)y * stride;
                for (uint32_t x = x0; x < x1; x += xstep) {
                    const uint8_t *px = row + (size_t)x * 4;   // B,G,R,x
                    sum += (px[2] + 2 * px[1] + px[0]) >> 2;
                    n++;
                }
            }
            s->sig[by * GRID + bx] = (uint8_t)(n ? sum / n : 0);
        }
    }
    s->have_sig = true;
}

static void on_process(void *userdata)
{
    struct state *s = userdata;
    struct pw_buffer *b = pw_stream_dequeue_buffer(s->stream);
    if (!b)
        return;

    struct spa_data *d = &b->buffer->datas[0];
    const uint8_t *data = d->data;
    if (data && !s->draining) {
        uint32_t stride = d->chunk->stride;
        if (stride == 0)
            stride = s->width * 4;
        s->frame_seq++;

        uint64_t t = now_ns();
        if (t - s->last_emit_ns >= EMIT_INTERVAL_NS || !s->have_sig) {
            compute_sig(s, data, stride);

            size_t need = (size_t)s->height * stride;
            if (s->frame_copy_size != need) {
                free(s->frame_copy);
                s->frame_copy = malloc(need);
                s->frame_copy_size = s->frame_copy ? need : 0;
            }
            if (s->frame_copy) {
                memcpy(s->frame_copy, data, need);
                s->frame_w = s->width;
                s->frame_h = s->height;
                s->frame_stride = stride;
            }

            if (!s->ready_sent) {
                s->ready_sent = true;
                printf("READY %u %u %d\n", s->width, s->height, s->locked ? 1 : 0);
            }
            emit_sig(s);
        }
    }

    pw_stream_queue_buffer(s->stream, b);
}

static void on_param_changed(void *userdata, uint32_t id, const struct spa_pod *param)
{
    struct state *s = userdata;
    if (!param || id != SPA_PARAM_Format)
        return;

    struct spa_video_info_raw info;
    spa_zero(info);
    if (spa_format_video_raw_parse(param, &info) < 0) {
        fprintf(stderr, "failed to parse negotiated format\n");
        return;
    }
    s->width = info.size.width;
    s->height = info.size.height;

    // A gamescope without focus_appid support can still negotiate; only trust the lock if the prop came back.
    const struct spa_pod_object *obj = (const struct spa_pod_object *)param;
    const struct spa_pod_prop *prop =
        spa_pod_object_find_prop(obj, NULL, SPA_FORMAT_VIDEO_gamescope_focus_appid);
    s->locked = (s->appid != 0 && prop != NULL);
    fprintf(stderr, "focus_appid prop %s in fixated format\n", prop ? "present" : "absent");
    fprintf(stderr, "format: %ux%u appid=%lld locked=%d\n",
            s->width, s->height, (long long)s->appid, s->locked ? 1 : 0);

    uint8_t buf[512];
    struct spa_pod_builder pb = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    const struct spa_pod *params[1];
    params[0] = spa_pod_builder_add_object(&pb,
        SPA_TYPE_OBJECT_ParamBuffers, SPA_PARAM_Buffers,
        SPA_PARAM_BUFFERS_buffers, SPA_POD_CHOICE_RANGE_Int(4, 2, 8),
        SPA_PARAM_BUFFERS_blocks, SPA_POD_Int(1),
        SPA_PARAM_BUFFERS_size, SPA_POD_Int(s->width * s->height * 4),
        SPA_PARAM_BUFFERS_stride, SPA_POD_Int(s->width * 4),
        // gamescope handles only MemFd and DmaBuf; offering anything else makes it abort on teardown.
        SPA_PARAM_BUFFERS_dataType,
            SPA_POD_CHOICE_FLAGS_Int(1 << SPA_DATA_MemFd));
    pw_stream_update_params(s->stream, params, 1);
}

static void on_state_changed(void *userdata, enum pw_stream_state old,
                             enum pw_stream_state cur, const char *error)
{
    struct state *s = userdata;
    fprintf(stderr, "stream state: %s -> %s%s%s\n",
            pw_stream_state_as_string(old), pw_stream_state_as_string(cur),
            error ? " error: " : "", error ? error : "");
    if (s->quitting)
        return;
    if (cur == PW_STREAM_STATE_ERROR || (cur == PW_STREAM_STATE_UNCONNECTED && old != PW_STREAM_STATE_UNCONNECTED)) {
        printf("ERR stream %s\n", error ? error : "disconnected");
        fflush(stdout);
        pw_main_loop_quit(s->loop);
    }
}

static const struct pw_stream_events stream_events = {
    PW_VERSION_STREAM_EVENTS,
    .param_changed = on_param_changed,
    .process = on_process,
    .state_changed = on_state_changed,
};

// DTRW: 12-byte header (magic, w, h LE) + RGBA, so the OCR worker needs no decode.
static bool write_raw_rgba(const char *path, const uint8_t *bgrx,
                           uint32_t w, uint32_t h, uint32_t stride)
{
    size_t out_len = 12 + (size_t)w * h * 4;
    uint8_t *out = malloc(out_len);
    if (!out)
        return false;
    memcpy(out, "DTRW", 4);
    for (int i = 0; i < 4; i++) {
        out[4 + i] = (uint8_t)(w >> (8 * i));
        out[8 + i] = (uint8_t)(h >> (8 * i));
    }
    uint8_t *dst = out + 12;
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *src = bgrx + (size_t)y * stride;
        for (uint32_t x = 0; x < w; x++) {
            dst[0] = src[x * 4 + 2];
            dst[1] = src[x * 4 + 1];
            dst[2] = src[x * 4 + 0];
            dst[3] = 255;
            dst += 4;
        }
    }
    FILE *f = fopen(path, "wb");
    if (!f) {
        free(out);
        return false;
    }
    size_t wrote = fwrite(out, 1, out_len, f);
    fclose(f);
    free(out);
    return wrote == out_len;
}

static bool path_ends_with(const char *path, const char *suffix)
{
    size_t lp = strlen(path), ls = strlen(suffix);
    return lp >= ls && strcmp(path + lp - ls, suffix) == 0;
}

static void do_capture(struct state *s, const char *path)
{
    if (!s->frame_copy || s->frame_w == 0) {
        printf("ERR no frame yet\n");
        fflush(stdout);
        return;
    }
    // After a format change the copy keeps the old geometry until a new frame lands; the caller falls back to gamescopectl.
    if (s->frame_w != s->width || s->frame_h != s->height) {
        printf("ERR no frame for current size\n");
        fflush(stdout);
        return;
    }
    uint32_t w = s->frame_w, h = s->frame_h, stride = s->frame_stride;
    int ok = path_ends_with(path, ".dtraw")
        ? write_raw_rgba(path, s->frame_copy, w, h, stride)
        : write_png_stored(path, s->frame_copy, w, h, stride);
    if (ok)
        printf("SAVED %llu %u %u %s\n", (unsigned long long)s->frame_seq, w, h, path);
    else
        printf("ERR png write failed %s\n", path);
    fflush(stdout);
}

static void handle_line(struct state *s, char *line)
{
    if (strncmp(line, "CAPTURE ", 8) == 0) {
        char *path = line + 8;
        while (*path == ' ')
            path++;
        if (*path)
            do_capture(s, path);
        else {
            printf("ERR capture needs a path\n");
            fflush(stdout);
        }
    } else if (strcmp(line, "QUIT") == 0) {
        s->quitting = true;
        pw_main_loop_quit(s->loop);
    }
}

static void on_stdin(void *userdata, int fd, uint32_t mask)
{
    struct state *s = userdata;
    ssize_t n = read(fd, s->stdin_buf + s->stdin_len, sizeof(s->stdin_buf) - s->stdin_len - 1);
    if (n <= 0) {
        // Parent closed the pipe: shut down with it.
        s->quitting = true;
        pw_main_loop_quit(s->loop);
        return;
    }
    s->stdin_len += (size_t)n;
    s->stdin_buf[s->stdin_len] = '\0';

    char *start = s->stdin_buf;
    char *nl;
    while ((nl = strchr(start, '\n')) != NULL) {
        *nl = '\0';
        handle_line(s, start);
        start = nl + 1;
    }
    s->stdin_len = strlen(start);
    memmove(s->stdin_buf, start, s->stdin_len + 1);
}

// Static screens push no frames; heartbeats keep the consumer's staleness logic alive.
static void on_timer(void *userdata, uint64_t expirations)
{
    struct state *s = userdata;
    if (s->draining) {
        if (now_ns() >= s->drain_until)
            pw_main_loop_quit(s->loop);
        return;
    }
    if (s->have_sig && now_ns() - s->last_emit_ns >= HEARTBEAT_NS)
        emit_sig(s);
}

static void on_quit_signal(void *userdata, int signal_number)
{
    struct state *s = userdata;
    s->quitting = true;
    pw_main_loop_quit(s->loop);
}

static void drain(struct state *s, uint64_t duration_ns)
{
    s->draining = true;
    s->drain_until = now_ns() + duration_ns;
    pw_main_loop_run(s->loop);
}

// gamescope frees a capture buffer from two places guarded only by a non-atomic flag,
// so disconnecting while it is still copying a frame makes it abort.
static void shutdown_stream(struct state *s)
{
    s->quitting = true;
    pw_stream_set_active(s->stream, false);
    drain(s, DRAIN_IDLE_NS);

    pw_stream_disconnect(s->stream);
    drain(s, DRAIN_UNLINK_NS);

    pw_stream_destroy(s->stream);
}

int main(int argc, char **argv)
{
    struct state s;
    memset(&s, 0, sizeof(s));

    for (int i = 1; i < argc - 1; i++) {
        if (strcmp(argv[i], "--appid") == 0)
            s.appid = atoll(argv[i + 1]);
    }

    crc_init();
    pw_init(&argc, &argv);

    s.loop = pw_main_loop_new(NULL);
    if (!s.loop) {
        printf("ERR pw_main_loop_new failed\n");
        return 1;
    }
    struct pw_loop *loop = pw_main_loop_get_loop(s.loop);
    pw_loop_add_signal(loop, SIGINT, on_quit_signal, &s);
    pw_loop_add_signal(loop, SIGTERM, on_quit_signal, &s);
    pw_loop_add_io(loop, 0, SPA_IO_IN, false, on_stdin, &s);

    s.timer = pw_loop_add_timer(loop, on_timer, &s);
    if (s.timer) {
        struct timespec interval = { 0, 100 * SPA_NSEC_PER_MSEC };
        pw_loop_update_timer(loop, s.timer, &interval, &interval, false);
    }

    s.stream = pw_stream_new_simple(
        loop, "decky-translator-live",
        pw_properties_new(
            PW_KEY_MEDIA_TYPE, "Video",
            PW_KEY_MEDIA_CATEGORY, "Capture",
            PW_KEY_MEDIA_ROLE, "Screen",
            PW_KEY_TARGET_OBJECT, "gamescope",
            NULL),
        &stream_events, &s);
    if (!s.stream) {
        printf("ERR pw_stream_new failed\n");
        return 1;
    }

    uint8_t buf[1024];
    struct spa_pod_builder pb = SPA_POD_BUILDER_INIT(buf, sizeof(buf));
    struct spa_pod_frame f;
    spa_pod_builder_push_object(&pb, &f, SPA_TYPE_OBJECT_Format, SPA_PARAM_EnumFormat);
    spa_pod_builder_add(&pb,
        SPA_FORMAT_mediaType, SPA_POD_Id(SPA_MEDIA_TYPE_video),
        SPA_FORMAT_mediaSubtype, SPA_POD_Id(SPA_MEDIA_SUBTYPE_raw),
        SPA_FORMAT_VIDEO_format, SPA_POD_Id(SPA_VIDEO_FORMAT_BGRx),
        SPA_FORMAT_VIDEO_size, SPA_POD_CHOICE_RANGE_Rectangle(
            &SPA_RECTANGLE(1280, 800), &SPA_RECTANGLE(16, 16), &SPA_RECTANGLE(8192, 8192)),
        SPA_FORMAT_VIDEO_framerate, SPA_POD_CHOICE_RANGE_Fraction(
            &SPA_FRACTION(60, 1), &SPA_FRACTION(0, 1), &SPA_FRACTION(1000, 1)),
        0);
    if (s.appid != 0)
        spa_pod_builder_add(&pb,
            SPA_FORMAT_VIDEO_gamescope_focus_appid, SPA_POD_Long(s.appid), 0);
    const struct spa_pod *params[1];
    params[0] = spa_pod_builder_pop(&pb, &f);

    int res = pw_stream_connect(s.stream, PW_DIRECTION_INPUT, PW_ID_ANY,
                                PW_STREAM_FLAG_AUTOCONNECT | PW_STREAM_FLAG_MAP_BUFFERS,
                                params, 1);
    if (res < 0) {
        printf("ERR pw_stream_connect failed: %s\n", strerror(-res));
        return 1;
    }

    pw_main_loop_run(s.loop);

    shutdown_stream(&s);
    pw_main_loop_destroy(s.loop);
    free(s.frame_copy);
    pw_deinit();
    return 0;
}
