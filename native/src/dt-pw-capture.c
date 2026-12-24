// dt-pw-capture - gamescope PipeWire capture helper for Decky Translator live mode.
// Negotiates gamescope's focus_appid so frames contain only the game
// streams 16x16 block-mean signatures on stdout
// writes the latest frame (.png, .jpg or .dtraw) on a CAPTURE command from stdin
// tells per label whether the text OCR read there is still on screen.
//
// stdout:
//   READY <width> <height> <locked 0|1>
//   SIG <emit_seq> <frame_seq> <512 hex chars>
//   INK <frame_seq> <n> {<id> <pct>}     strokes of each label still on screen, -1 = cannot tell
//   SAME <n> {<id> <pct>}                sent before SAVED: pixels of each label's rect unchanged since it was read
//   SAVED <frame_seq> <width> <height> <path>
//   LOOK <n> {<id> <bg rrggbb|-> <fg rrggbb|-> <flat 0|1> <left> <right> <down>}   sent before SYNCED: colours behind and of each label's text, and how far that background goes on around it (-1 = no even background)
//   BACK <columns> <rows> <rrggbb...>    sent before SYNCED: the frame in coarse cells, row by row, without the labels' letters
//   SYNCED <seq> <n> {<id> <pct>}        reply to LABELS, values as in INK
//   NEW <frame_seq> <cells> <x0> <y0> <x1> <y1>   a line of text came to rest where the last capture had none
//   NEW <frame_seq>                      that line left before a capture read it
//   ERR <message>
// stdin: "CAPTURE <path>\n" | "LABELS <seq> <n> {<id> <x0> <y0> <x1> <y1>}\n" | "QUIT\n"

#include <errno.h>
#include <math.h>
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

#define MAX_LABELS 160
#define INK_INTERVAL_NS (66 * SPA_NSEC_PER_MSEC)
#define INK_RADIUS 8            // strokes are judged against a 17x17 neighbourhood
#define INK_MIN_DEV 30
#define INK_FAINT_DEV 20        // floor tried when text is too faint to give strokes at INK_MIN_DEV
#define INK_MIN_STROKES 24
#define INK_FLOOR 12            // a fainter stroke is not there
#define INK_MIN_GAIN_PCT 20     // text below this share of its old contrast counts as gone
#define INK_DIMMED_SIGN_PCT 80  // dimmed text keeps the polarity of nearly every stroke, a new background does not
#define INK_DRIFT_MAX 6         // text may float this many pixels from where it was read and still be followed
#define INK_DRIFT_BELOW 90      // ink under this share starts a look around
#define INK_DRIFT_STEPS 3
#define SAME_TOL 28
#define TEXT_INTERVAL_NS (66 * SPA_NSEC_PER_MSEC)
#define TEXT_CELL 8             // samples per cell side, every second pixel is sampled, so a cell is 16 px
#define TEXT_EDGE 28            // luma step between neighbouring samples that counts as an edge
#define TEXT_STILL_TOL 10
#define TEXT_STILL_PASSES 3     // scenery moves, text drawn over it does not
#define TEXT_CALM_PASSES 3      // a line that is still being typed out keeps growing
#define TEXT_TYPED_CALM_PASSES 9  // typed-out text also stops at commas
#define TEXT_NEWS_PASSES 15     // news this old is part of the picture, whether or not a capture saw it
#define TEXT_CELL_EDGES 6       // still edges that make a cell look like text
#define TEXT_RUN_CELLS 5        // new cells in a row that make a line of text
#define TEXT_SURE_CELLS 16      // a run this long is a line of text whatever is around it
#define TEXT_SCENE_CELLS 400    // this many new cells at once is a new scene, which the motion gate reports
#define TEXT_ABSORB_PASSES 5    // edges the capture already showed may still be coming to rest
#define TEXT_TYPED_GROWTHS 3    // a line that got longer this many times is being typed out
#define TEXT_BOX_ROWS 6         // cell rows of more new text a reported line takes in, above and below
#define TEXT_GONE_PASSES 3      // passes a reported line stays away before the report is taken back
#define TEXT_LABEL_INK 60       // a label with this share of its strokes still shows its text
#define LOOK_FAR 60             // further than this from the background colour is text or its shadow
#define LOOK_TIGHT 18
#define LOOK_TEXT_PCT 6         // the text colour is the mean of this share of the rect, its most distant pixels
#define LOOK_DIST_BINS 444
#define SIDE_NEAR 50            // a pixel this close to one of the two candidates for the text colour belongs to it
#define SIDE_RING 3             // pixels around the rect that show what goes on outside it
#define SIDE_STROKE 12          // a letter is no wider than this in a 1280 px frame
#define SIDE_STROKE_SHARE 0.28
#define SIDE_OUTLINE_OPEN 0.7
#define SIDE_LIGHT_BONUS 1.2    // games write light text more often than dark
#define FILL_CORE 0.15          // the share of an outlined stroke that shows its own colour
#define FILL_STEP 60            // luma between an outline and the text in it
#define FILL_HELD 0.3
#define BACK_COLS 80
#define BACK_ROWS_MAX 160
#define BACK_FREE_PCT 20        // a cell with less than this left beside the letters takes its neighbours' colour
#define REACH_SAME 34           // largest channel step from the background colour that is still background
#define REACH_NEAR 60
#define RIM_SAME 24
#define RIM_PLAY 12
#define REACH_SHARE_PCT 78      // a column or row with less background than this is an edge
#define REACH_SKIP_MIN 6        // half a text row beside the rect is looked through, within these bounds
#define REACH_SKIP_MAX 20
#define REACH_ROWS 8            // a short word in a list looks as far as the long ones do
#define JPEG_QUALITY 92         // below this Vision starts to lose punctuation

// One OCR label: where its text sat and what its strokes looked like in the frame OCR read.
struct label {
    uint32_t id;
    int x0, y0, x1, y1;
    uint32_t nstroke;
    int pct;            // strokes still there at the last look
    int dx, dy;         // how far the text has floated since it was read
    uint16_t *sx, *sy;
    int16_t *sdev;      // signed difference of each stroke pixel from its neighbourhood
    uint8_t *patch;     // luma of the whole rect
};

struct state {
    struct pw_main_loop *loop;
    struct pw_stream *stream;
    struct spa_source *timer;
    struct spa_source *stdin_src;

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

    uint8_t *cap_luma;        // luma of the last captured frame, the one OCR reads
    uint32_t cap_w, cap_h;
    struct label labels[MAX_LABELS];
    int nlabels;
    uint64_t last_ink_ns;
    uint32_t *integ;          // scratch integral image
    size_t integ_cap;

    uint8_t *tx_prev;         // half-resolution luma of the previous text pass
    uint8_t *tx_age;          // passes each sample has stood still
    uint8_t *tx_cell;         // per cell, bit 0: text-like and still now, bit 1: has edges now, bit 2: news, bit 3: hardly any still edges
    uint8_t *tx_known;        // per cell, bit 0: not news any more, bit 1: had edges at the capture, bits 2+: passes spent as news
    uint8_t *tx_since;        // per cell, 0: no edges, 1: edges that still change, more: passes spent text-like and still
    uint8_t *cap_since;       // tx_since as it stood at the capture
    uint32_t tx_w, tx_h, tx_cw, tx_ch;
    int tx_absorb, tx_calm, tx_total, tx_grown;
    int tx_run_row, tx_run_start, tx_run_len;
    int tx_box[4], tx_box_cells, tx_box_gone;   // the reported line in cells, its text-like cells then, passes without them
    bool tx_sent;
    uint64_t last_text_ns;

    char stdin_buf[16384];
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

// Baseline JPEG writer, 4:4:4, one quant table and one Huffman pair for all components: cloud OCR uploads shrink about five times.
static const uint8_t jpg_zz[64] = {
    0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42,
    3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18, 24, 31, 40, 44, 53,
    10, 19, 23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60,
    21, 34, 37, 47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58, 62, 63 };
static const uint8_t jpg_qbase[64] = {
    16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
    14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
    18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
    49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99 };
static const uint8_t jpg_dc_bits[16] = { 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0 };
static const uint8_t jpg_dc_vals[12] = { 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11 };
static const uint8_t jpg_ac_bits[16] = { 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d };
static const uint8_t jpg_ac_vals[162] = {
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
    0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
    0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa };

struct jpg {
    uint8_t *out;
    size_t len, cap;
    uint32_t bitbuf;
    int bitcnt;
    uint16_t dc_code[12], ac_code[256];
    uint8_t dc_len[12], ac_len[256];
    float fdt[64];
};

static void jpg_byte(struct jpg *j, uint8_t b)
{
    if (j->len < j->cap)
        j->out[j->len] = b;
    j->len++;
}

static void jpg_bits(struct jpg *j, uint32_t code, int len)
{
    j->bitcnt += len;
    j->bitbuf |= code << (24 - j->bitcnt);
    while (j->bitcnt >= 8) {
        uint8_t b = (uint8_t)(j->bitbuf >> 16);
        jpg_byte(j, b);
        if (b == 0xFF)
            jpg_byte(j, 0);
        j->bitbuf <<= 8;
        j->bitcnt -= 8;
    }
}

static void jpg_huff(const uint8_t *bits, const uint8_t *vals, uint16_t *codes, uint8_t *lens)
{
    uint16_t code = 0;
    int k = 0;
    for (int len = 1; len <= 16; len++) {
        for (int i = 0; i < bits[len - 1]; i++, k++) {
            codes[vals[k]] = code++;
            lens[vals[k]] = (uint8_t)len;
        }
        code <<= 1;
    }
}

static void jpg_dct8(float *d, int step)
{
    float t0 = d[0] + d[7 * step], t7 = d[0] - d[7 * step];
    float t1 = d[step] + d[6 * step], t6 = d[step] - d[6 * step];
    float t2 = d[2 * step] + d[5 * step], t5 = d[2 * step] - d[5 * step];
    float t3 = d[3 * step] + d[4 * step], t4 = d[3 * step] - d[4 * step];
    float t10 = t0 + t3, t13 = t0 - t3, t11 = t1 + t2, t12 = t1 - t2;
    d[0] = t10 + t11;
    d[4 * step] = t10 - t11;
    float z1 = (t12 + t13) * 0.707106781f;
    d[2 * step] = t13 + z1;
    d[6 * step] = t13 - z1;
    t10 = t4 + t5;
    t11 = t5 + t6;
    t12 = t6 + t7;
    float z5 = (t10 - t12) * 0.382683433f;
    float z2 = t10 * 0.541196100f + z5;
    float z4 = t12 * 1.306562965f + z5;
    float z3 = t11 * 0.707106781f;
    float z11 = t7 + z3, z13 = t7 - z3;
    d[5 * step] = z13 + z2;
    d[3 * step] = z13 - z2;
    d[step] = z11 + z4;
    d[7 * step] = z11 - z4;
}

static int jpg_block(struct jpg *j, float *blk, int last_dc)
{
    int du[64];
    for (int i = 0; i < 8; i++)
        jpg_dct8(blk + i * 8, 1);
    for (int i = 0; i < 8; i++)
        jpg_dct8(blk + i, 8);
    for (int k = 0; k < 64; k++) {
        float v = blk[k] * j->fdt[k];
        du[jpg_zz[k]] = (int)(v < 0 ? v - 0.5f : v + 0.5f);
    }

    int diff = du[0] - last_dc;
    int a = diff < 0 ? -diff : diff, cat = 0;
    while (a) { cat++; a >>= 1; }
    jpg_bits(j, j->dc_code[cat], j->dc_len[cat]);
    if (cat)
        jpg_bits(j, (uint32_t)(diff < 0 ? diff - 1 : diff) & ((1u << cat) - 1), cat);

    int end = 63;
    while (end > 0 && du[end] == 0)
        end--;
    for (int i = 1; i <= end; i++) {
        int run = 0;
        while (du[i] == 0) { run++; i++; }
        while (run >= 16) {
            jpg_bits(j, j->ac_code[0xF0], j->ac_len[0xF0]);
            run -= 16;
        }
        int v = du[i];
        a = v < 0 ? -v : v;
        cat = 0;
        while (a) { cat++; a >>= 1; }
        int sym = (run << 4) | cat;
        jpg_bits(j, j->ac_code[sym], j->ac_len[sym]);
        jpg_bits(j, (uint32_t)(v < 0 ? v - 1 : v) & ((1u << cat) - 1), cat);
    }
    if (end != 63)
        jpg_bits(j, j->ac_code[0x00], j->ac_len[0x00]);
    return du[0];
}

static bool write_jpeg(const char *path, const uint8_t *bgrx,
                       uint32_t w, uint32_t h, uint32_t stride, int quality)
{
    static const float aasf[8] = { 1.0f, 1.387039845f, 1.306562965f, 1.175875602f,
                                   1.0f, 0.785694958f, 0.541196100f, 0.275899379f };
    struct jpg j;
    memset(&j, 0, sizeof(j));
    j.cap = (size_t)w * h * 3 + 4096;
    j.out = malloc(j.cap);
    if (!j.out)
        return false;

    int scale = quality < 50 ? 5000 / quality : 200 - quality * 2;
    uint8_t qt[64];
    for (int k = 0; k < 64; k++) {
        int q = (jpg_qbase[k] * scale + 50) / 100;
        qt[k] = (uint8_t)(q < 1 ? 1 : q > 255 ? 255 : q);
        j.fdt[k] = 1.0f / (qt[k] * aasf[k / 8] * aasf[k % 8] * 8.0f);
    }
    jpg_huff(jpg_dc_bits, jpg_dc_vals, j.dc_code, j.dc_len);
    jpg_huff(jpg_ac_bits, jpg_ac_vals, j.ac_code, j.ac_len);

    static const uint8_t head[] = { 0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
                                    0xFF, 0xDB, 0, 67, 0 };
    for (size_t i = 0; i < sizeof(head); i++)
        jpg_byte(&j, head[i]);
    uint8_t qzz[64];
    for (int k = 0; k < 64; k++)
        qzz[jpg_zz[k]] = qt[k];
    for (int k = 0; k < 64; k++)
        jpg_byte(&j, qzz[k]);
    const uint8_t sof[] = { 0xFF, 0xC0, 0, 17, 8, (uint8_t)(h >> 8), (uint8_t)h, (uint8_t)(w >> 8), (uint8_t)w,
                            3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0,
                            0xFF, 0xC4, 0, 19 + 12, 0x00 };
    for (size_t i = 0; i < sizeof(sof); i++)
        jpg_byte(&j, sof[i]);
    for (int i = 0; i < 16; i++) jpg_byte(&j, jpg_dc_bits[i]);
    for (int i = 0; i < 12; i++) jpg_byte(&j, jpg_dc_vals[i]);
    const uint8_t dht_ac[] = { 0xFF, 0xC4, 0, 19 + 162, 0x10 };
    for (size_t i = 0; i < sizeof(dht_ac); i++)
        jpg_byte(&j, dht_ac[i]);
    for (int i = 0; i < 16; i++) jpg_byte(&j, jpg_ac_bits[i]);
    for (int i = 0; i < 162; i++) jpg_byte(&j, jpg_ac_vals[i]);
    static const uint8_t sos[] = { 0xFF, 0xDA, 0, 12, 3, 1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0 };
    for (size_t i = 0; i < sizeof(sos); i++)
        jpg_byte(&j, sos[i]);

    int dc[3] = { 0, 0, 0 };
    float blk[3][64];
    for (uint32_t by = 0; by < h; by += 8) {
        for (uint32_t bx = 0; bx < w; bx += 8) {
            for (int y = 0; y < 8; y++) {
                uint32_t sy = by + y < h ? by + y : h - 1;
                const uint8_t *row = bgrx + (size_t)sy * stride;
                for (int x = 0; x < 8; x++) {
                    uint32_t sx = bx + x < w ? bx + x : w - 1;
                    float b = row[sx * 4], g = row[sx * 4 + 1], r = row[sx * 4 + 2];
                    blk[0][y * 8 + x] = 0.299f * r + 0.587f * g + 0.114f * b - 128.0f;
                    blk[1][y * 8 + x] = -0.16874f * r - 0.33126f * g + 0.5f * b;
                    blk[2][y * 8 + x] = 0.5f * r - 0.41869f * g - 0.08131f * b;
                }
            }
            for (int c = 0; c < 3; c++)
                dc[c] = jpg_block(&j, blk[c], dc[c]);
        }
    }
    jpg_bits(&j, 0x7F, 7);
    jpg_byte(&j, 0xFF);
    jpg_byte(&j, 0xD9);

    bool ok = j.len <= j.cap;
    if (ok) {
        FILE *f = fopen(path, "wb");
        ok = f && fwrite(j.out, 1, j.len, f) == j.len;
        if (f)
            fclose(f);
    }
    free(j.out);
    return ok;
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

static inline int luma_of(const uint8_t *px, int bpp)
{
    return bpp == 1 ? px[0] : (px[2] + 2 * px[1] + px[0]) >> 2;
}

struct box { int x0, y0, x1, y1; };

static struct box label_box(const struct label *l, uint32_t w, uint32_t h)
{
    int m = INK_RADIUS + INK_DRIFT_MAX;
    struct box b = { l->x0 - m, l->y0 - m, l->x1 + m, l->y1 + m };
    if (b.x0 < 0) b.x0 = 0;
    if (b.y0 < 0) b.y0 = 0;
    if (b.x1 > (int)w) b.x1 = (int)w;
    if (b.y1 > (int)h) b.y1 = (int)h;
    return b;
}

// Integral image of the luma inside the box, where bpp 1 is a luma plane and 4 is BGRx.
static const uint32_t *integral(struct state *s, const uint8_t *img, uint32_t stride, int bpp, struct box b)
{
    int w = b.x1 - b.x0, h = b.y1 - b.y0;
    size_t need = (size_t)(w + 1) * (h + 1);
    if (s->integ_cap < need) {
        free(s->integ);
        s->integ = malloc(need * sizeof(uint32_t));
        s->integ_cap = s->integ ? need : 0;
        if (!s->integ)
            return NULL;
    }
    uint32_t *ii = s->integ;
    memset(ii, 0, (size_t)(w + 1) * sizeof(uint32_t));
    for (int y = 0; y < h; y++) {
        const uint8_t *px = img + (size_t)(b.y0 + y) * stride + (size_t)b.x0 * bpp;
        uint32_t *cur = ii + (size_t)(y + 1) * (w + 1);
        const uint32_t *up = cur - (w + 1);
        uint32_t acc = 0;
        cur[0] = 0;
        for (int x = 0; x < w; x++, px += bpp) {
            acc += (uint32_t)luma_of(px, bpp);
            cur[x + 1] = up[x + 1] + acc;
        }
    }
    return ii;
}

static int local_mean(const uint32_t *ii, struct box b, int x, int y)
{
    int ax0 = x - INK_RADIUS < b.x0 ? b.x0 : x - INK_RADIUS;
    int ay0 = y - INK_RADIUS < b.y0 ? b.y0 : y - INK_RADIUS;
    int ax1 = x + INK_RADIUS + 1 > b.x1 ? b.x1 : x + INK_RADIUS + 1;
    int ay1 = y + INK_RADIUS + 1 > b.y1 ? b.y1 : y + INK_RADIUS + 1;
    size_t row = (size_t)(b.x1 - b.x0 + 1);
    const uint32_t *top = ii + (size_t)(ay0 - b.y0) * row, *bot = ii + (size_t)(ay1 - b.y0) * row;
    uint32_t sum = bot[ax1 - b.x0] - top[ax1 - b.x0] - bot[ax0 - b.x0] + top[ax0 - b.x0];
    return (int)(sum / (uint32_t)((ax1 - ax0) * (ay1 - ay0)));
}

static int row_mean(const uint32_t *ii, struct box b, int x, int y, int half)
{
    int ax0 = x - half < b.x0 ? b.x0 : x - half;
    int ax1 = x + half + 1 > b.x1 ? b.x1 : x + half + 1;
    size_t row = (size_t)(b.x1 - b.x0 + 1);
    const uint32_t *top = ii + (size_t)(y - b.y0) * row, *bot = top + row;
    uint32_t sum = bot[ax1 - b.x0] - top[ax1 - b.x0] - bot[ax0 - b.x0] + top[ax0 - b.x0];
    return (int)(sum / (uint32_t)(ax1 - ax0));
}

static void label_free(struct label *l)
{
    free(l->sx);
    free(l->sy);
    free(l->sdev);
    free(l->patch);
    memset(l, 0, sizeof(*l));
}

// Remembers the label's strokes: pixels that stand out from their neighbourhood in the captured frame.
static void label_build(struct state *s, struct label *l)
{
    int rw = l->x1 - l->x0, rh = l->y1 - l->y0;
    size_t n = (size_t)rw * rh;
    struct box b = label_box(l, s->cap_w, s->cap_h);
    const uint32_t *ii = integral(s, s->cap_luma, s->cap_w, 1, b);
    int16_t *dev = malloc(n * sizeof(int16_t));
    l->patch = malloc(n);
    if (!ii || !dev || !l->patch) {
        free(dev);
        free(l->patch);
        l->patch = NULL;
        return;
    }

    uint32_t hist[256] = { 0 };
    for (int y = 0; y < rh; y++) {
        const uint8_t *row = s->cap_luma + (size_t)(l->y0 + y) * s->cap_w + l->x0;
        for (int x = 0; x < rw; x++) {
            int d = row[x] - local_mean(ii, b, l->x0 + x, l->y0 + y);
            int along = row[x] - row_mean(ii, b, l->x0 + x, l->y0 + y, rh);
            // A frame line or the edge of the picture under a label stays when the text goes, so it is no stroke.
            if ((d > 0 ? along : -along) * 2 < (d > 0 ? d : -d))
                d = 0;
            l->patch[(size_t)y * rw + x] = row[x];
            dev[(size_t)y * rw + x] = (int16_t)d;
            hist[d < 0 ? -d : d]++;
        }
    }
    // Half of the 95th percentile keeps thin antialiased strokes, the floor drops flat backgrounds.
    size_t rank = n * 95 / 100, seen = 0;
    int p95 = 255;
    for (int v = 0; v < 256; v++) {
        seen += hist[v];
        if (seen > rank) {
            p95 = v;
            break;
        }
    }
    int thr = p95 / 2 > INK_MIN_DEV ? p95 / 2 : INK_MIN_DEV;

    uint32_t count = 0;
    for (size_t i = 0; i < n; i++)
        count += dev[i] >= thr || dev[i] <= -thr;
    if (count < INK_MIN_STROKES && INK_FAINT_DEV < thr) {
        thr = p95 / 2 > INK_FAINT_DEV ? p95 / 2 : INK_FAINT_DEV;
        count = 0;
        for (size_t i = 0; i < n; i++)
            count += dev[i] >= thr || dev[i] <= -thr;
    }
    if (count >= INK_MIN_STROKES) {
        l->sx = malloc(count * sizeof(uint16_t));
        l->sy = malloc(count * sizeof(uint16_t));
        l->sdev = malloc(count * sizeof(int16_t));
    }
    if (l->sx && l->sy && l->sdev) {
        uint32_t k = 0;
        for (size_t i = 0; i < n; i++) {
            if (dev[i] < thr && dev[i] > -thr)
                continue;
            l->sx[k] = (uint16_t)(l->x0 + (int)(i % rw));
            l->sy[k] = (uint16_t)(l->y0 + (int)(i / rw));
            l->sdev[k++] = dev[i];
        }
        l->nstroke = count;
    } else {
        free(l->sx);
        free(l->sy);
        free(l->sdev);
        l->sx = l->sy = NULL;
        l->sdev = NULL;
    }
    free(dev);
}

// How far stroke k stands out now, positive when it still has its old polarity.
static inline int stroke_now(const struct label *l, uint32_t k, const uint32_t *ii, struct box b,
                             const uint8_t *bgrx, uint32_t stride, int dx, int dy)
{
    int x = l->sx[k] + dx, y = l->sy[k] + dy;
    if (x < b.x0 || y < b.y0 || x >= b.x1 || y >= b.y1)
        return 0;
    int now = luma_of(bgrx + (size_t)y * stride + (size_t)x * 4, 4) - local_mean(ii, b, x, y);
    return l->sdev[k] < 0 ? -now : now;
}

// Share of the label's strokes still there, judged against the label's contrast now so dimmed text keeps them.
static int ink_at(const struct label *l, const uint32_t *ii, struct box b, const uint8_t *bgrx, uint32_t stride,
                  int dx, int dy)
{
    int64_t was_sum = 0, now_sum = 0;
    uint32_t same_sign = 0;
    for (uint32_t k = 0; k < l->nstroke; k++) {
        int now = stroke_now(l, k, ii, b, bgrx, stride, dx, dy);
        was_sum += l->sdev[k] < 0 ? -l->sdev[k] : l->sdev[k];
        if (now > 0) {
            now_sum += now;
            same_sign++;
        }
    }
    if (now_sum * 100 < was_sum * INK_MIN_GAIN_PCT)
        return 0;
    if (now_sum > was_sum || (uint64_t)same_sign * 100 < (uint64_t)l->nstroke * INK_DIMMED_SIGN_PCT)
        now_sum = was_sum;
    uint32_t keep = 0;
    for (uint32_t k = 0; k < l->nstroke; k++) {
        int now = stroke_now(l, k, ii, b, bgrx, stride, dx, dy);
        int was = l->sdev[k] < 0 ? -l->sdev[k] : l->sdev[k];
        if (now >= INK_FLOOR && now * 5 * was_sum >= was * 2 * now_sum)
            keep++;
    }
    return (int)((uint64_t)keep * 100 / l->nstroke);
}

static int label_ink(struct state *s, struct label *l, const uint8_t *bgrx, uint32_t stride)
{
    if (!l->nstroke)
        return -1;
    struct box b = label_box(l, s->cap_w, s->cap_h);
    const uint32_t *ii = integral(s, bgrx, stride, 4, b);
    if (!ii)
        return -1;
    int best = ink_at(l, ii, b, bgrx, stride, l->dx, l->dy);
    // Text in a floating bubble or on a shaking screen is still there, a few pixels off.
    for (int step = 0; step < INK_DRIFT_STEPS && best < INK_DRIFT_BELOW; step++) {
        int bx = l->dx, by = l->dy;
        for (int ny = l->dy - 1; ny <= l->dy + 1; ny++) {
            for (int nx = l->dx - 1; nx <= l->dx + 1; nx++) {
                if (nx < -INK_DRIFT_MAX || nx > INK_DRIFT_MAX || ny < -INK_DRIFT_MAX || ny > INK_DRIFT_MAX)
                    continue;
                int pct = ink_at(l, ii, b, bgrx, stride, nx, ny);
                if (pct > best) {
                    best = pct;
                    bx = nx;
                    by = ny;
                }
            }
        }
        if (bx == l->dx && by == l->dy)
            break;
        l->dx = bx;
        l->dy = by;
    }
    return best;
}

static int label_same(const struct state *s, const struct label *l)
{
    if (!l->patch)
        return -1;
    int rw = l->x1 - l->x0, rh = l->y1 - l->y0;
    uint32_t same = 0;
    for (int y = 0; y < rh; y++) {
        const uint8_t *now = s->cap_luma + (size_t)(l->y0 + y) * s->cap_w + l->x0;
        const uint8_t *was = l->patch + (size_t)y * rw;
        for (int x = 0; x < rw; x++) {
            int d = now[x] - was[x];
            same += d <= SAME_TOL && d >= -SAME_TOL;
        }
    }
    return (int)((uint64_t)same * 100 / ((uint64_t)rw * rh));
}

static void labels_clear(struct state *s)
{
    for (int i = 0; i < s->nlabels; i++)
        label_free(&s->labels[i]);
    s->nlabels = 0;
}

static inline int look_dist(const uint8_t *px, const int bg[3])
{
    int dr = px[2] - bg[0], dg = px[1] - bg[1], db = px[0] - bg[2];
    return (int)sqrt((double)(dr * dr + dg * dg + db * db));
}

static inline int reach_dist(const uint8_t *px, const int bg[3])
{
    int dr = abs(px[2] - bg[0]), dg = abs(px[1] - bg[1]), db = abs(px[0] - bg[2]);
    return dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
}

// Lines of pixels from (x, y) on, each `len` long along (lx, ly) and one step (sx, sy) apart: how many come before two in a row that are not background.
// skip: lines next to the rect where a letter OCR boxed too tightly may stand. A wall that starts there counts only if it goes on past them.
static int reach_run(const uint8_t *bgrx, uint32_t stride, const int bg[3], int x, int y, int sx, int sy, int lx, int ly, int len, int limit, int skip)
{
    int wall = -1;
    for (int i = 0; i < limit; i++) {
        const uint8_t *px = bgrx + (size_t)(y + i * sy) * stride + (size_t)(x + i * sx) * 4;
        int same = 0;
        for (int k = 0; k < len; k++, px += (ptrdiff_t)ly * stride + lx * 4)
            same += reach_dist(px, bg) <= REACH_SAME;
        if (same * 100 >= len * REACH_SHARE_PCT) {
            wall = -1;
            continue;
        }
        if (wall < 0)
            wall = i;
        if (i > wall && i >= skip)
            return wall;
    }
    return wall >= 0 ? wall : limit;
}

// Writes " <left> <right> <down>": pixels of the text's own background beside and under the rect.
static int label_reach(const struct label *l, const uint8_t *bgrx, uint32_t stride, int fw, int fh, const int bg[3], char *out, size_t cap)
{
    int w = l->x1 - l->x0, h = l->y1 - l->y0;
    uint32_t total = 0, near = 0, same = 0;
    for (int y = l->y0; y < l->y1; y++) {
        const uint8_t *px = bgrx + (size_t)y * stride + (size_t)l->x0 * 4;
        for (int x = l->x0; x < l->x1; x++, px += 4) {
            int d = reach_dist(px, bg);
            total++;
            near += d <= REACH_NEAR;
            same += d <= REACH_SAME;
        }
    }
    if ((uint64_t)near * 10 < (uint64_t)total * 4 || (uint64_t)same * 100 < (uint64_t)near * 80)
        return snprintf(out, cap, " -1 -1 -1");
    int side = w + 32 > REACH_ROWS * h ? w + 32 : REACH_ROWS * h, below = 2 * h < 200 ? 2 * h : 200;
    int skip = h / 2 < REACH_SKIP_MIN ? REACH_SKIP_MIN : h / 2 > REACH_SKIP_MAX ? REACH_SKIP_MAX : h / 2;
    int left = side < l->x0 ? side : l->x0;
    int right = side < fw - l->x1 ? side : fw - l->x1;
    int down = below < fh - l->y1 ? below : fh - l->y1;
    return snprintf(out, cap, " %d %d %d",
                    left > 0 ? reach_run(bgrx, stride, bg, l->x0 - 1, l->y0, -1, 0, 0, 1, h, left, skip) : 0,
                    right > 0 ? reach_run(bgrx, stride, bg, l->x1, l->y0, 1, 0, 0, 1, h, right, skip) : 0,
                    down > 0 ? reach_run(bgrx, stride, bg, l->x0, l->y1, 0, 1, 1, 0, w, down, 0) : 0);
}

struct look {
    int bg[3], fg[3];
    bool sampled, has_fg, flat;
};

static void *grown(void **buf, size_t *cap, size_t need)
{
    if (*cap < need) {
        free(*buf);
        *buf = malloc(need);
        *cap = *buf ? need : 0;
    }
    return *buf;
}

static inline int colour_dist2(const uint8_t *px, const int c[3])
{
    int dr = px[2] - c[0], dg = px[1] - c[1], db = px[0] - c[2];
    return dr * dr + dg * dg + db * db;
}

// 0 near the light candidate, 1 near the dark one, 2 neither.
static inline int side_of(const uint8_t *px, int colour[2][3])
{
    int a = colour_dist2(px, colour[0]), b = colour_dist2(px, colour[1]);
    return (a < b ? a : b) >= SIDE_NEAR * SIDE_NEAR ? 2 : a <= b ? 0 : 1;
}

static void hold_gaps(const uint8_t *kind, uint8_t *held, int n, int lines, int along, int next, double stroke)
{
    for (int l = 0; l < lines; l++) {
        int from = -1;
        for (int i = 0; i < n; i++) {
            if (kind[(size_t)l * next + (size_t)i * along] != 1)
                continue;
            for (int j = from + 1; from >= 0 && i - from - 1 <= stroke && j < i; j++)
                held[(size_t)l * next + (size_t)j * along] = 1;
            from = i;
        }
    }
}

// The colour inside a thin dark outline, false where the dark strokes are the letters themselves. Same as outlinedFill in src/LabelLook.ts.
static bool outlined_fill(const struct label *l, const uint8_t *bgrx, uint32_t stride, int fw, int fh, int step, const uint8_t *kind, uint8_t *held,
                          int w, int h, double stroke, const int outline[3], int fill[3])
{
    uint32_t bins[LOOK_DIST_BINS] = { 0 }, total = 0, n = 0;
    uint64_t sum[3] = { 0, 0, 0 };
    memset(held, 0, (size_t)w * h);
    hold_gaps(kind, held, w, h, 1, w, stroke);
    hold_gaps(kind, held, h, w, w, 1, stroke);
#define HELD_PX(x, y) (bgrx + (size_t)(l->y0 + (y) * step) * stride + (size_t)(l->x0 + (x) * step) * 4)
    for (int y = 0; y < h; y++) {
        for (int x = 0; x < w; x++) {
            if (!held[(size_t)y * w + x])
                continue;
            bins[look_dist(HELD_PX(x, y), outline)]++;
            total++;
        }
    }
    if (!total)
        return false;
    // The middle of a thin stroke is furthest from its outline, the rest is blurred into it.
    int cut = LOOK_DIST_BINS - 1;
    for (uint32_t seen = bins[cut]; cut > 0 && seen < total * FILL_CORE; seen += bins[cut])
        cut--;
    for (int y = 0; y < h; y++) {
        for (int x = 0; x < w; x++) {
            const uint8_t *px = HELD_PX(x, y);
            if (!held[(size_t)y * w + x] || look_dist(px, outline) < cut)
                continue;
            n++;
            for (int c = 0; c < 3; c++)
                sum[c] += px[2 - c];
        }
    }
    for (int c = 0; c < 3; c++)
        fill[c] = (int)(sum[c] / (n ? n : 1));
    if ((fill[0] - outline[0]) * 299 + (fill[1] - outline[1]) * 587 + (fill[2] - outline[2]) * 114 <= FILL_STEP * 1000)
        return false;
    uint32_t alike = 0, within = 0, around = 0, ring = 0;
    for (int y = 0; y < h; y++) {
        for (int x = 0; x < w; x++) {
            if (colour_dist2(HELD_PX(x, y), fill) >= SIDE_NEAR * SIDE_NEAR)
                continue;
            alike++;
            within += held[(size_t)y * w + x];
        }
    }
#undef HELD_PX
    for (int y = l->y0 - SIDE_RING < 0 ? 0 : l->y0 - SIDE_RING; y < l->y1 + SIDE_RING && y < fh; y++) {
        for (int x = l->x0 - SIDE_RING < 0 ? 0 : l->x0 - SIDE_RING; x < l->x1 + SIDE_RING && x < fw; x++) {
            if (x >= l->x0 && x < l->x1 && y >= l->y0 && y < l->y1)
                continue;
            around += colour_dist2(bgrx + (size_t)y * stride + (size_t)x * 4, fill) < SIDE_NEAR * SIDE_NEAR;
            ring++;
        }
    }
    double inside = alike / ((double)w * h), outside = around / (double)(ring ? ring : 1);
    return inside >= 0.02 && outside < 0.5 * inside && within >= FILL_HELD * alike;
}

// Light (0) or dark (1) text: scenery goes on around the rect and comes in blots, letters stay inside and are thin. Same as textColour in src/LabelLook.ts.
static int text_side(const struct label *l, const uint8_t *bgrx, uint32_t stride, int fw, int fh, int step, int colour[2][3], const double weight[2])
{
    static void *buf;
    static size_t cap;
    int w = (l->x1 - l->x0 + step - 1) / step, h = (l->y1 - l->y0 + step - 1) / step;
    uint16_t *across = grown(&buf, &cap, (size_t)w * h * 4);
    if (!across)
        return weight[0] >= weight[1] ? 0 : 1;
    uint8_t *kind = (uint8_t *)(across + (size_t)w * h);
    // `open` counts run ends that meet the picture: an outline has them, the letter inside it does not.
    double runs[2] = { 0, 0 }, open[2] = { 0, 0 }, count[2] = { 0, 0 }, thin[2] = { 0, 0 };
    for (int y = 0; y < h; y++) {
        const uint8_t *px = bgrx + (size_t)(l->y0 + y * step) * stride + (size_t)l->x0 * 4;
        uint8_t *row = kind + (size_t)y * w;
        for (int x = 0; x < w; x++, px += 4 * step)
            row[x] = (uint8_t)side_of(px, colour);
        int last = 2, gap = 0;
        for (int x = 0, end; x < w; x = end) {
            int k = row[x];
            for (end = x + 1; end < w && row[end] == k; end++)
                ;
            for (int i = x; i < end; i++)
                across[(size_t)y * w + i] = (uint16_t)(end - x);
            if (k == 2) {
                gap = end - x;
                continue;
            }
            bool apart = gap * step > 2;
            if (k != last || apart) {
                runs[k]++;
                if (last == 2 || apart) {
                    open[k]++;
                    if (last != 2)
                        open[last]++;
                }
            }
            last = k;
            gap = 0;
        }
        if (last != 2 && gap * step > 2)
            open[last]++;
    }
    double widest = SIDE_STROKE * (fw > 1280 ? fw / 1280.0 : 1), share = (l->y1 - l->y0) * SIDE_STROKE_SHARE;
    double stroke = (share > widest ? widest : share < 3 ? 3 : share) / step;
    for (int x = 0; x < w; x++) {
        for (int y = 0, end; y < h; y = end) {
            int k = kind[(size_t)y * w + x];
            for (end = y + 1; end < h && kind[(size_t)end * w + x] == k; end++)
                ;
            if (k == 2)
                continue;
            count[k] += end - y;
            for (int i = y; i < end; i++)
                thin[k] += end - y <= stroke || across[(size_t)i * w + x] <= stroke;
        }
    }
    double around[2] = { 0, 0 };
    int ring = 0;
    for (int y = l->y0 - SIDE_RING < 0 ? 0 : l->y0 - SIDE_RING; y < l->y1 + SIDE_RING && y < fh; y++) {
        for (int x = l->x0 - SIDE_RING < 0 ? 0 : l->x0 - SIDE_RING; x < l->x1 + SIDE_RING && x < fw; x++) {
            if (x >= l->x0 && x < l->x1 && y >= l->y0 && y < l->y1) {
                x = l->x1 - 1;
                continue;
            }
            int k = side_of(bgrx + (size_t)y * stride + (size_t)x * 4, colour);
            if (k != 2)
                around[k]++;
            ring++;
        }
    }
    double inside[2], score[2], meets[2], outside[2];
    for (int k = 0; k < 2; k++) {
        inside[k] = count[k] / ((double)w * h);
        outside[k] = around[k] / (ring ? ring : 1);
        meets[k] = open[k] / (runs[k] ? runs[k] : 1);
        double own = inside[k] - 0.5 * outside[k];
        score[k] = weight[k] * (own > 0.02 ? own : 0.02) / (inside[k] + 0.02) * (thin[k] / (count[k] ? count[k] : 1) + 0.1);
    }
    if (inside[1] >= 0.03 && outside[1] < 0.5 * inside[1] && inside[1] > 0.6 * inside[0] && meets[0] < SIDE_OUTLINE_OPEN * meets[1])
        return 0;
    if (score[0] * SIDE_LIGHT_BONUS >= score[1])
        return 0;
    int fill[3];
    if (inside[1] >= 0.03 && outside[1] < 0.5 * inside[1]
        && outlined_fill(l, bgrx, stride, fw, fh, step, kind, kind + (size_t)w * h, w, h, stroke, colour[1], fill)) {
        memcpy(colour[0], fill, sizeof(fill));
        return 0;
    }
    return 1;
}

static inline bool on_rim(const struct label *l, int x, int y)
{
    return y < l->y0 + 2 || y >= l->y1 - 2 || x < l->x0 + 2 || x >= l->x1 - 2;
}

// Heavy letters fill half of their box, and then its middle tone is neither letter nor ground. The rim of the box is right when more pixels have its tone.
static void rim_ground(const struct label *l, const uint8_t *bgrx, uint32_t stride, int step, int bg[3])
{
    static uint32_t hist[3][256];
    memset(hist, 0, sizeof(hist));
    uint32_t rim = 0, total = 0, even = 0, as_rim = 0, as_middle = 0;
    for (int y = l->y0; y < l->y1; y += step) {
        const uint8_t *px = bgrx + (size_t)y * stride + (size_t)l->x0 * 4;
        for (int x = l->x0; x < l->x1; x += step, px += 4 * step) {
            if (!on_rim(l, x, y))
                continue;
            for (int c = 0; c < 3; c++)
                hist[c][px[2 - c]]++;
            rim++;
        }
    }
    int around[3], off = 0;
    for (int c = 0; c < 3; c++) {
        uint32_t seen = 0;
        int v = 0;
        while (v < 255 && (seen += hist[c][v]) <= rim / 2)
            v++;
        around[c] = v;
        if (abs(v - bg[c]) > off)
            off = abs(v - bg[c]);
    }
    if (off <= RIM_PLAY)
        return;
    for (int y = l->y0; y < l->y1; y += step) {
        const uint8_t *px = bgrx + (size_t)y * stride + (size_t)l->x0 * 4;
        for (int x = l->x0; x < l->x1; x += step, px += 4 * step) {
            total++;
            as_middle += reach_dist(px, bg) <= RIM_SAME;
            if (reach_dist(px, around) > RIM_SAME)
                continue;
            as_rim++;
            even += on_rim(l, x, y);
        }
    }
    if (even * 2 >= rim && as_rim * 5 > total && as_rim > as_middle)
        memcpy(bg, around, sizeof(around));
}

// The colour behind the text, and that of the text: the far side with the most weight.
static struct look label_look(const struct label *l, const uint8_t *bgrx, uint32_t stride, int fw, int fh)
{
    struct look out = { .sampled = false };
    int step = (int64_t)(l->x1 - l->x0) * (l->y1 - l->y0) > 200000 ? 2 : 1;
    static uint32_t hist[3][256], dist[2][LOOK_DIST_BINS];
    memset(hist, 0, sizeof(hist));
    memset(dist, 0, sizeof(dist));
    uint32_t total = 0;
    for (int y = l->y0; y < l->y1; y += step) {
        const uint8_t *px = bgrx + (size_t)y * stride + (size_t)l->x0 * 4;
        for (int x = l->x0; x < l->x1; x += step, px += 4 * step) {
            hist[0][px[2]]++;
            hist[1][px[1]]++;
            hist[2][px[0]]++;
            total++;
        }
    }
    if (!total)
        return out;
    int *bg = out.bg;
    for (int c = 0; c < 3; c++) {
        uint32_t seen = 0;
        int v = 0;
        for (; v < 255; v++) {
            seen += hist[c][v];
            if (seen * 2 >= total)
                break;
        }
        bg[c] = v;
    }
    rim_ground(l, bgrx, stride, step, bg);
    int bg_luma = (bg[0] * 299 + bg[1] * 587 + bg[2] * 114) / 1000;

    uint32_t far[2] = { 0, 0 }, near = 0, tight = 0;
    for (int y = l->y0; y < l->y1; y += step) {
        const uint8_t *px = bgrx + (size_t)y * stride + (size_t)l->x0 * 4;
        for (int x = l->x0; x < l->x1; x += step, px += 4 * step) {
            int d = look_dist(px, bg);
            int side = (px[2] * 299 + px[1] * 587 + px[0] * 114) / 1000 >= bg_luma ? 0 : 1;
            dist[side][d]++;
            if (d > LOOK_FAR)
                far[side]++;
            else
                near++;
            if (d <= LOOK_TIGHT)
                tight++;
        }
    }
    out.sampled = true;
    out.flat = (uint64_t)near * 10 >= (uint64_t)total * 4 && (uint64_t)tight * 100 >= (uint64_t)near * 85;

    uint32_t want = total * LOOK_TEXT_PCT / 100;
    if (want < 3)
        want = 3;
    int cut[2];
    for (int side = 0; side < 2; side++) {
        uint32_t seen = 0;
        int d = LOOK_DIST_BINS - 1;
        for (; d > 0; d--) {
            seen += dist[side][d];
            if (seen >= want)
                break;
        }
        cut[side] = d;
    }
    uint64_t sum[2][3] = { { 0 } }, dsum[2] = { 0, 0 };
    uint32_t count[2] = { 0, 0 };
    for (int y = l->y0; y < l->y1; y += step) {
        const uint8_t *px = bgrx + (size_t)y * stride + (size_t)l->x0 * 4;
        for (int x = l->x0; x < l->x1; x += step, px += 4 * step) {
            int d = look_dist(px, bg);
            int side = (px[2] * 299 + px[1] * 587 + px[0] * 114) / 1000 >= bg_luma ? 0 : 1;
            if (d < cut[side])
                continue;
            sum[side][0] += px[2];
            sum[side][1] += px[1];
            sum[side][2] += px[0];
            dsum[side] += (uint64_t)d;
            count[side]++;
        }
    }
    double score[2];
    for (int side = 0; side < 2; side++)
        score[side] = count[side] && far[side] ? (double)dsum[side] / count[side] * sqrt((double)far[side]) : -1;
    if (score[0] < 0 && score[1] < 0)
        return out;
    int colour[2][3] = { { 0 } };
    for (int side = 0; side < 2; side++)
        for (int c = 0; c < 3 && count[side]; c++)
            colour[side][c] = (int)(sum[side][c] / count[side]);
    int win = score[1] < 0 ? 0 : score[0] < 0 ? 1 : text_side(l, bgrx, stride, fw, fh, step, colour, score);
    out.has_fg = true;
    memcpy(out.fg, colour[win], sizeof(out.fg));
    return out;
}

// Cells that were all letters take the colour of the cells around them.
static void fill_cells(float *rgb, uint8_t *known, int cols, int rows)
{
    static uint8_t was[BACK_COLS * BACK_ROWS_MAX];
    int n = cols * rows, left = 0;
    for (int i = 0; i < n; i++)
        left += !known[i];
    while (left > 0 && left < n) {
        memcpy(was, known, n);
        for (int i = 0; i < n; i++) {
            if (was[i])
                continue;
            int x = i % cols, y = i / cols, found = 0;
            float sum[3] = { 0, 0, 0 };
            for (int b = y > 0 ? y - 1 : 0; b <= y + 1 && b < rows; b++) {
                for (int a = x > 0 ? x - 1 : 0; a <= x + 1 && a < cols; a++) {
                    if (!was[b * cols + a])
                        continue;
                    found++;
                    for (int c = 0; c < 3; c++)
                        sum[c] += rgb[(b * cols + a) * 3 + c];
                }
            }
            if (!found)
                continue;
            for (int c = 0; c < 3; c++)
                rgb[i * 3 + c] = sum[c] / found;
            known[i] = 1;
            left--;
        }
    }
}

// The frame in coarse cells without the letters, for plates that show the game blurred. Same as readBackdrop in src/LabelLook.ts.
static void emit_backdrop(struct state *s, const struct look *looks, const uint8_t *bgrx, uint32_t stride)
{
    static void *buf;
    static size_t cap;
    static float sum[BACK_COLS * BACK_ROWS_MAX * 3];
    static uint32_t beside[BACK_COLS * BACK_ROWS_MAX], all[BACK_COLS * BACK_ROWS_MAX];
    static uint8_t known[BACK_COLS * BACK_ROWS_MAX];
    static char line[48 + BACK_COLS * BACK_ROWS_MAX * 6];
    int w = (int)s->frame_w / 2, h = (int)s->frame_h / 2, cols = BACK_COLS;
    int rows = (int)((uint64_t)cols * s->frame_h / s->frame_w);
    if (rows < 1 || rows > BACK_ROWS_MAX || w < cols || h < rows)
        return;
    uint8_t *ink = grown(&buf, &cap, (size_t)w * h);
    if (!ink)
        return;
    memset(ink, 0, (size_t)w * h);
    for (int i = 0; i < s->nlabels; i++) {
        const struct label *l = &s->labels[i];
        if (!looks[i].has_fg)
            continue;
        int x0 = l->x0 / 2 > 1 ? l->x0 / 2 : 1, x1 = (l->x1 + 1) / 2 < w - 1 ? (l->x1 + 1) / 2 : w - 1;
        int y0 = l->y0 / 2 > 1 ? l->y0 / 2 : 1, y1 = (l->y1 + 1) / 2 < h - 1 ? (l->y1 + 1) / 2 : h - 1;
        for (int y = y0; y < y1; y++) {
            const uint8_t *px = bgrx + (size_t)y * 2 * stride + (size_t)x0 * 8;
            for (int x = x0; x < x1; x++, px += 8) {
                if (colour_dist2(px, looks[i].fg) >= colour_dist2(px, looks[i].bg) * 0.56)
                    continue;
                // The blurred rim of a letter is neither colour.
                for (int k = y - 1; k <= y + 1; k++)
                    memset(ink + (size_t)k * w + x - 1, 1, 3);
            }
        }
    }
    memset(sum, 0, sizeof(sum));
    memset(beside, 0, sizeof(beside));
    memset(all, 0, sizeof(all));
    for (int y = 0; y < h; y++) {
        const uint8_t *px = bgrx + (size_t)y * 2 * stride;
        int row = (int)((int64_t)y * rows / h) * cols;
        for (int x = 0; x < w; x++, px += 8) {
            int cell = row + x * cols / w;
            all[cell]++;
            if (ink[(size_t)y * w + x])
                continue;
            beside[cell]++;
            sum[cell * 3] += px[2];
            sum[cell * 3 + 1] += px[1];
            sum[cell * 3 + 2] += px[0];
        }
    }
    for (int i = 0; i < cols * rows; i++) {
        known[i] = beside[i] && beside[i] * 100 >= all[i] * BACK_FREE_PCT;
        for (int c = 0; c < 3 && known[i]; c++)
            sum[i * 3 + c] /= beside[i];
    }
    fill_cells(sum, known, cols, rows);
    int off = snprintf(line, sizeof(line), "BACK %d %d ", cols, rows);
    for (int i = 0; i < cols * rows * 3; i++) {
        int v = (int)(sum[i] + 0.5f);
        line[off++] = "0123456789abcdef"[v >> 4 & 15];
        line[off++] = "0123456789abcdef"[v & 15];
    }
    line[off++] = '\n';
    fwrite(line, 1, off, stdout);
}

static void emit_looks(struct state *s, const uint8_t *bgrx, uint32_t stride)
{
    static char line[32 + MAX_LABELS * 56];
    static struct look looks[MAX_LABELS];
    int off = snprintf(line, sizeof(line), "LOOK %d", s->nlabels);
    for (int i = 0; i < s->nlabels; i++) {
        const struct label *l = &s->labels[i];
        looks[i] = (struct look){ .sampled = false };
        if (l->x1 - l->x0 >= 2 && l->y1 - l->y0 >= 2)
            looks[i] = label_look(l, bgrx, stride, (int)s->frame_w, (int)s->frame_h);
        const int *bg = looks[i].bg, *fg = looks[i].fg;
        if (!looks[i].sampled) {
            off += snprintf(line + off, sizeof(line) - off, " %u - - 0 -1 -1 -1", l->id);
            continue;
        }
        off += snprintf(line + off, sizeof(line) - off, " %u %02x%02x%02x ", l->id, bg[0], bg[1], bg[2]);
        off += looks[i].has_fg ? snprintf(line + off, sizeof(line) - off, "%02x%02x%02x %d", fg[0], fg[1], fg[2], looks[i].flat)
                               : snprintf(line + off, sizeof(line) - off, "- %d", looks[i].flat);
        off += label_reach(l, bgrx, stride, (int)s->frame_w, (int)s->frame_h, bg, line + off, sizeof(line) - off);
    }
    line[off++] = '\n';
    fwrite(line, 1, off, stdout);
    emit_backdrop(s, looks, bgrx, stride);
}

// With a frame this measures the strokes still on screen, without one how much of each rect stayed the same.
static void emit_labels(struct state *s, const char *head, const uint8_t *bgrx, uint32_t stride)
{
    char line[96 + MAX_LABELS * 24];
    int off = snprintf(line, sizeof(line), "%s %d", head, s->nlabels);
    for (int i = 0; i < s->nlabels; i++) {
        struct label *l = &s->labels[i];
        int pct = bgrx ? label_ink(s, l, bgrx, stride) : label_same(s, l);
        if (bgrx)
            l->pct = pct;
        off += snprintf(line + off, sizeof(line) - off, " %u %d", l->id, pct);
    }
    line[off++] = '\n';
    fwrite(line, 1, off, stdout);
    fflush(stdout);
}

static void text_reset(struct state *s)
{
    free(s->tx_prev);
    free(s->tx_age);
    free(s->tx_cell);
    free(s->tx_known);
    free(s->tx_since);
    free(s->cap_since);
    s->tx_prev = s->tx_age = s->tx_cell = s->tx_known = s->tx_since = s->cap_since = NULL;
    s->tx_w = s->tx_h = 0;
}

// What the capture shows is not news, and neither are its edges once they come to rest.
static void text_rebase(struct state *s)
{
    if (!s->tx_cell)
        return;
    for (size_t i = 0; i < (size_t)s->tx_cw * s->tx_ch; i++)
        s->tx_known[i] = s->tx_cell[i] & 3;
    s->tx_absorb = TEXT_ABSORB_PASSES;
    s->tx_calm = 0;
    s->tx_run_len = 0;
    s->tx_grown = 0;
    s->tx_box_cells = 0;
    s->tx_sent = false;
}

static bool text_run_alone(const struct state *s, int cy, int from, int len)
{
    int around = 0;
    for (int dy = -1; dy <= 2; dy += 3) {
        int y = cy + dy;
        if (y < 0 || y >= (int)s->tx_ch)
            continue;
        const uint8_t *r = s->tx_cell + (size_t)y * s->tx_cw;
        for (int x = from; x < from + len; x++)
            around += (r[x] & 4) ? 1 : 0;
    }
    return around * 4 <= len;
}

static int text_row_cells(const struct state *s, int y, int x0, int x1, uint8_t bit)
{
    const uint8_t *r = s->tx_cell + (size_t)y * s->tx_cw;
    int n = 0;
    for (int x = x0; x < x1; x++)
        n += (r[x] & bit) ? 1 : 0;
    return n;
}

// The box a reported line fills, with the new lines right above and below it: a paragraph shows up as one.
static void text_line_box(struct state *s, int row, int start, int len)
{
    int ch = (int)s->tx_ch, end = start + len;
    int top = row, bottom = row + 1 < ch ? row + 1 : row;
    if (top < bottom && !text_row_cells(s, top, start, end, 4))
        top++;
    if (top < bottom && !text_row_cells(s, bottom, start, end, 4))
        bottom--;
    for (int n = 0; n < TEXT_BOX_ROWS && top > 0 && text_row_cells(s, top - 1, start, end, 4) >= 2; n++)
        top--;
    for (int n = 0; n < TEXT_BOX_ROWS && bottom + 1 < ch && text_row_cells(s, bottom + 1, start, end, 4) >= 2; n++)
        bottom++;
    s->tx_box[0] = start;
    s->tx_box[1] = top;
    s->tx_box[2] = end;
    s->tx_box[3] = bottom + 1;
    s->tx_box_cells = 0;
    for (int y = top; y <= bottom; y++)
        s->tx_box_cells += text_row_cells(s, y, start, end, 1);
    s->tx_box_gone = 0;
}

static bool text_cell_labelled(const struct state *s, int cx, int cy)
{
    int px = TEXT_CELL * 2, x0 = cx * px, y0 = cy * px;
    for (int i = 0; i < s->nlabels; i++) {
        const struct label *l = &s->labels[i];
        if (!l->nstroke || l->pct < TEXT_LABEL_INK)
            continue;
        int w = (l->x1 < x0 + px ? l->x1 : x0 + px) - (l->x0 > x0 ? l->x0 : x0);
        int h = (l->y1 < y0 + px ? l->y1 : y0 + px) - (l->y0 > y0 ? l->y0 : y0);
        if (w >= px / 4 && h >= px / 4)
            return true;
    }
    return false;
}

// Text can come to rest after the read that gave it a label. That line is not news, unless the capture had no edges there yet.
static bool text_box_labelled(struct state *s)
{
    int cells = 0, held = 0, news = 0, typed = 0;
    for (int y = s->tx_box[1]; y < s->tx_box[3]; y++)
        for (int x = s->tx_box[0]; x < s->tx_box[2]; x++, cells++) {
            size_t i = (size_t)y * s->tx_cw + x;
            held += text_cell_labelled(s, x, y) ? 1 : 0;
            news += (s->tx_cell[i] & 4) ? 1 : 0;
            typed += (s->tx_cell[i] & 4) && s->cap_since && !s->cap_since[i] ? 1 : 0;
        }
    if (!cells || held * 4 < cells * 3 || typed * 2 > news)
        return false;
    for (int y = s->tx_box[1]; y < s->tx_box[3]; y++)
        for (int x = s->tx_box[0]; x < s->tx_box[2]; x++)
            if (text_cell_labelled(s, x, y))
                s->tx_known[(size_t)y * s->tx_cw + x] |= 1;
    return true;
}

// Tells when a line of text appears on a picture that keeps moving, where the motion gate never settles.
static void text_pass(struct state *s, const uint8_t *bgrx, uint32_t stride, uint32_t width, uint32_t height)
{
    uint32_t w = width / 2, h = height / 2, cw = w / TEXT_CELL, ch = h / TEXT_CELL;
    static uint16_t still[1024], edges[1024];
    if (cw < 4 || ch < 4 || cw > 1024)
        return;
    bool fresh = s->tx_w != w || s->tx_h != h;
    if (fresh) {
        text_reset(s);
        s->tx_prev = malloc((size_t)w * h);
        s->tx_age = calloc((size_t)w * h, 1);
        s->tx_cell = calloc((size_t)cw * ch, 1);
        s->tx_known = calloc((size_t)cw * ch, 1);
        s->tx_since = calloc((size_t)cw * ch, 1);
        if (!s->tx_prev || !s->tx_age || !s->tx_cell || !s->tx_known || !s->tx_since) {
            text_reset(s);
            return;
        }
        s->tx_w = w;
        s->tx_h = h;
        s->tx_cw = cw;
        s->tx_ch = ch;
    }
    for (uint32_t cy = 0; cy < ch; cy++) {
        memset(still, 0, cw * sizeof(still[0]));
        memset(edges, 0, cw * sizeof(edges[0]));
        for (uint32_t y = cy * TEXT_CELL; y < (cy + 1) * TEXT_CELL; y++) {
            const uint8_t *px = bgrx + (size_t)(y * 2) * stride;
            uint8_t *prev = s->tx_prev + (size_t)y * w, *age = s->tx_age + (size_t)y * w;
            int left = 0;
            for (uint32_t x = 0; x < cw * TEXT_CELL; x++, px += 8) {
                int now = luma_of(px, 4);
                int d = now - prev[x];
                if (fresh || d > TEXT_STILL_TOL || d < -TEXT_STILL_TOL)
                    age[x] = 0;
                else if (age[x] < 255)
                    age[x]++;
                prev[x] = (uint8_t)now;
                int step = now - left;
                left = now;
                if (x == 0 || (step < TEXT_EDGE && step > -TEXT_EDGE))
                    continue;
                edges[x / TEXT_CELL]++;
                if (age[x] >= TEXT_STILL_PASSES && age[x - 1] >= TEXT_STILL_PASSES)
                    still[x / TEXT_CELL]++;
            }
        }
        uint8_t *cell = s->tx_cell + (size_t)cy * cw, *since = s->tx_since + (size_t)cy * cw;
        for (uint32_t cx = 0; cx < cw; cx++) {
            cell[cx] = (still[cx] >= TEXT_CELL_EDGES ? 1 : 0) | (edges[cx] >= TEXT_CELL_EDGES ? 2 : 0) | (still[cx] <= 1 ? 8 : 0);
            if (cell[cx] & 1)
                since[cx] = since[cx] < 2 ? 2 : since[cx] < 255 ? since[cx] + 1 : 255;
            else
                since[cx] = (cell[cx] & 2) ? 1 : 0;
        }
    }
    if (fresh) {
        text_rebase(s);
        return;
    }

    int total = 0;
    for (size_t i = 0; i < (size_t)cw * ch; i++) {
        uint8_t *cell = &s->tx_cell[i], *known = &s->tx_known[i];
        if (!(*cell & 1)) {
            // Text that left frees its cell for the next line.
            if (*cell & 8)
                *known = 0;
            continue;
        }
        if (*known & 1)
            continue;
        if ((s->tx_absorb > 0 && (*known & 2)) || (*known >> 2) >= TEXT_NEWS_PASSES) {
            *known |= 1;
            continue;
        }
        *known += 4;
        *cell |= 4;
        total++;
    }
    if (s->tx_absorb > 0)
        s->tx_absorb--;

    // A line of text is a long run of new cells, two cell rows tall, where one cell may be missing between words.
    int row = 0, start = 0, len = 0;
    for (uint32_t cy = 0; cy < ch; cy++) {
        const uint8_t *a = s->tx_cell + (size_t)cy * cw, *b = cy + 1 < ch ? a + cw : a;
        int run = 0, gap = 0, from = 0;
        for (uint32_t cx = 0; cx <= cw; cx++) {
            if (cx < cw && ((a[cx] | b[cx]) & 4)) {
                if (!run)
                    from = (int)cx;
                run += gap + 1;
                gap = 0;
                continue;
            }
            if (cx < cw && run && !gap) {
                gap = 1;
                continue;
            }
            // Short runs count only with clear rows above and below: still scenery comes in patches, not lines.
            if (run > len && (run >= TEXT_SURE_CELLS || text_run_alone(s, (int)cy, from, run))) {
                len = run;
                row = (int)cy;
                start = from;
            }
            run = gap = 0;
        }
    }
    bool same = len >= TEXT_RUN_CELLS && s->tx_run_len >= TEXT_RUN_CELLS
        && row - s->tx_run_row <= 1 && s->tx_run_row - row <= 1
        && start - s->tx_run_start <= 1 && s->tx_run_start - start <= 1
        && len <= s->tx_run_len && len >= s->tx_run_len - 1;
    int end = start + len, was_end = s->tx_run_start + s->tx_run_len;
    bool grew = s->tx_run_len > 0 && row - s->tx_run_row <= 1 && s->tx_run_row - row <= 1
        && start < was_end && end > s->tx_run_start && (end > was_end || start < s->tx_run_start);
    if (grew && s->tx_grown < TEXT_TYPED_GROWTHS)
        s->tx_grown++;
    // Text that is typed out may go on below its first line, so the whole screen has to stop gaining cells.
    bool typed = s->tx_grown >= TEXT_TYPED_GROWTHS;
    if (typed)
        same = total <= s->tx_total;
    s->tx_calm = same ? s->tx_calm + 1 : 0;
    s->tx_run_row = row;
    s->tx_run_start = start;
    s->tx_run_len = len;
    s->tx_total = total;
    if (s->tx_sent && s->tx_box_cells > 0) {
        int left = 0;
        for (int y = s->tx_box[1]; y < s->tx_box[3]; y++)
            left += text_row_cells(s, y, s->tx_box[0], s->tx_box[2], 1);
        s->tx_box_gone = left * 3 < s->tx_box_cells ? s->tx_box_gone + 1 : 0;
        if (s->tx_box_gone >= TEXT_GONE_PASSES) {
            // No capture came in time to read it, so the next line gets a report of its own.
            s->tx_sent = false;
            s->tx_box_cells = 0;
            s->tx_calm = 0;
            printf("NEW %llu\n", (unsigned long long)s->frame_seq);
            fflush(stdout);
        }
    }
    if (!s->tx_sent && len > 0 && s->tx_calm >= (typed ? TEXT_TYPED_CALM_PASSES : TEXT_CALM_PASSES) && total < TEXT_SCENE_CELLS) {
        text_line_box(s, row, start, len);
        if (text_box_labelled(s)) {
            s->tx_calm = 0;
            s->tx_box_cells = 0;
            return;
        }
        s->tx_sent = true;
        printf("NEW %llu %d %d %d %d %d\n", (unsigned long long)s->frame_seq, len,
               s->tx_box[0] * TEXT_CELL * 2, s->tx_box[1] * TEXT_CELL * 2, s->tx_box[2] * TEXT_CELL * 2, s->tx_box[3] * TEXT_CELL * 2);
        fflush(stdout);
    }
}

static bool frame_matches_capture(const struct state *s)
{
    return s->cap_luma && s->frame_copy && s->frame_w == s->cap_w && s->frame_h == s->cap_h;
}

// The watch list becomes exactly the given set: known ids keep their strokes, new ones take them from the last capture.
static void sync_labels(struct state *s, char *args)
{
    static struct label next[MAX_LABELS];
    int count = 0;
    char *p = args, *e;
    unsigned long seq = strtoul(p, &e, 10);
    p = e;
    long n = strtol(p, &e, 10);
    p = e;
    for (long i = 0; i < n && count < MAX_LABELS; i++) {
        long v[5];
        int k = 0;
        for (; k < 5; k++) {
            v[k] = strtol(p, &e, 10);
            if (e == p)
                break;
            p = e;
        }
        if (k < 5 || v[0] <= 0)
            break;

        struct label *old = NULL;
        for (int j = 0; j < s->nlabels; j++)
            if (s->labels[j].id == (uint32_t)v[0])
                old = &s->labels[j];
        if (old) {
            next[count++] = *old;
            memset(old, 0, sizeof(*old));
            continue;
        }

        struct label l;
        memset(&l, 0, sizeof(l));
        l.id = (uint32_t)v[0];
        if (frame_matches_capture(s)) {
            // Two pixels of margin catch strokes that OCR boxes clip.
            l.x0 = v[1] - 2 < 0 ? 0 : (int)v[1] - 2;
            l.y0 = v[2] - 2 < 0 ? 0 : (int)v[2] - 2;
            l.x1 = v[3] + 2 > (long)s->cap_w ? (int)s->cap_w : (int)v[3] + 2;
            l.y1 = v[4] + 2 > (long)s->cap_h ? (int)s->cap_h : (int)v[4] + 2;
            if (l.x1 - l.x0 >= 2 && l.y1 - l.y0 >= 2)
                label_build(s, &l);
        }
        next[count++] = l;
    }
    labels_clear(s);
    memcpy(s->labels, next, (size_t)count * sizeof(struct label));
    s->nlabels = count;

    char head[48];
    snprintf(head, sizeof(head), "SYNCED %lu", seq);
    if (frame_matches_capture(s)) {
        emit_looks(s, s->frame_copy, s->frame_stride);
        emit_labels(s, head, s->frame_copy, s->frame_stride);
    } else {
        printf("%s 0\n", head);
        fflush(stdout);
    }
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

            if (t - s->last_text_ns >= TEXT_INTERVAL_NS) {
                text_pass(s, data, stride, s->width, s->height);
                s->last_text_ns = t;
            }

            if (s->nlabels && s->cap_w == s->width && s->cap_h == s->height
                    && t - s->last_ink_ns >= INK_INTERVAL_NS) {
                char head[48];
                snprintf(head, sizeof(head), "INK %llu", (unsigned long long)s->frame_seq);
                emit_labels(s, head, data, stride);
                s->last_ink_ns = t;
            }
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
    s->ready_sent = false;
    // Label rects belong to the old frame size.
    labels_clear(s);
    free(s->cap_luma);
    s->cap_luma = NULL;
    s->cap_w = s->cap_h = 0;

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

// Labels read from this capture take their strokes from it, so it has to outlive the OCR call.
static void keep_capture_luma(struct state *s)
{
    uint32_t w = s->frame_w, h = s->frame_h;
    if (s->cap_w != w || s->cap_h != h) {
        // Labels of another frame size can't be compared any more.
        labels_clear(s);
        free(s->cap_luma);
        s->cap_luma = malloc((size_t)w * h);
        s->cap_w = s->cap_luma ? w : 0;
        s->cap_h = s->cap_luma ? h : 0;
    }
    if (!s->cap_luma)
        return;
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t *src = s->frame_copy + (size_t)y * s->frame_stride;
        uint8_t *dst = s->cap_luma + (size_t)y * w;
        for (uint32_t x = 0; x < w; x++)
            dst[x] = (uint8_t)luma_of(src + (size_t)x * 4, 4);
    }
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
    bool ok;
    if (path_ends_with(path, ".dtraw"))
        ok = write_raw_rgba(path, s->frame_copy, w, h, stride);
    else if (path_ends_with(path, ".jpg"))
        ok = write_jpeg(path, s->frame_copy, w, h, stride, JPEG_QUALITY);
    else
        ok = write_png_stored(path, s->frame_copy, w, h, stride);
    if (!ok) {
        printf("ERR frame write failed %s\n", path);
        fflush(stdout);
        return;
    }
    keep_capture_luma(s);
    if (s->tx_since) {
        size_t cells = (size_t)s->tx_cw * s->tx_ch;
        uint8_t *copy = realloc(s->cap_since, cells);
        if (copy) {
            memcpy(copy, s->tx_since, cells);
            s->cap_since = copy;
        }
    }
    text_rebase(s);
    if (s->nlabels && s->cap_luma)
        emit_labels(s, "SAME", NULL, 0);
    printf("SAVED %llu %u %u %s\n", (unsigned long long)s->frame_seq, w, h, path);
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
    } else if (strncmp(line, "LABELS ", 7) == 0) {
        sync_labels(s, line + 7);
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
        // Parent closed the pipe: shut down with it. A closed pipe stays readable and would cut the shutdown waits short.
        pw_loop_destroy_source(pw_main_loop_get_loop(s->loop), s->stdin_src);
        s->stdin_src = NULL;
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
    s.stdin_src = pw_loop_add_io(loop, 0, SPA_IO_IN, false, on_stdin, &s);
    // A parent that died must end the helper through its closed stdin, not through a failed print.
    signal(SIGPIPE, SIG_IGN);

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
            "node.dont-fallback", "true",  // or a webcam stands in for gamescope on a desktop
            "node.linger", "true",  // the session manager loses sight of gamescope for a moment when a stream starts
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
    labels_clear(&s);
    free(s.cap_luma);
    free(s.integ);
    free(s.frame_copy);
    pw_deinit();
    return 0;
}
