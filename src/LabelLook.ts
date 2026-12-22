// Size, line breaks and colours of a translated label. Pure, so it runs under plain node.

export type Rgb = [number, number, number];

export interface Reach {
    left: number;
    right: number;
    down: number;
}

// Colours sampled where the text stood: what is behind it, the text itself, and whether the background is one even colour.
export interface LabelLook {
    bg: Rgb;
    fg: Rgb | null;
    flat: boolean;
    accents?: Accent[];     // parts of the text that have a colour of their own
    erased?: boolean;       // the letters are gone from the screenshot, so even a flat label needs no plate
    reach?: Reach | null;   // frame px of that background beside and under the text, null where it is not even
}

// Width of a string in em for the label font.
export type Measure = (text: string) => number;

export interface LabelBox {
    left: number;
    top: number;
    width: number;
    height: number;
}

export interface LabelInput {
    box: LabelBox;          // where the source text stood, in overlay px
    text: string;           // what the label shows
    source: string;         // what OCR read there
    lineCount: number;      // screen lines the source took
    rowsAlign?: LabelAlign; // the edge the source's own rows share
    beside?: 'left' | 'right';  // the side where the game's own key or count stands
    spare?: number;         // width that key or count takes in the source row
    plain?: Partial<LabelInput>;  // the label set over the things beside it, for a text that has no room next to them
    lineHeight: number;     // height of one source line in overlay px
    room: { left: number; right: number; down: number };  // free space up to the neighbours and the screen edge
    reach?: Reach | null;   // the text's own background around the box, in overlay px
    shorter?: string[];     // other translations, tried when the text does not fit its background
    fixed?: boolean;        // keeps the source box, e.g. while the translation is on its way
    key?: string;           // the same label over several layouts
    hidden?: boolean;       // not drawn, so it sets nobody's size
}

export type LabelAlign = 'left' | 'center' | 'right' | 'justify';

export interface LabelLayout {
    left: number;
    top: number;
    width: number;
    height: number;
    fontSize: number;
    // Empty for a label that is not drawn.
    lines: string[];
    align: LabelAlign;
    // Set when each drawn row stands for one source row: the rows are spread to the source rows' heights.
    rowStep?: number;
    squeeze?: Squeeze;
    lean?: boolean;         // gave up its edge or its centre for the room on one side
    cut?: boolean;          // the end of the text is missing
    tooLong?: boolean;      // the text does not fit its background at a readable size
    plain?: boolean;        // set over the things beside it
}

// How a text is set into a background that has no room for it.
export interface Squeeze {
    pad: number;
    narrow: number;         // width of the letters, 1 is their own
    leading: number;
    floor?: number;
}

// What a label looked like the last time, so it stays that way while nothing forces a change.
export interface LayoutMemo {
    size: number;
    made: string;
    layout: LabelLayout;
}

export type LayoutMemory = Map<string, LayoutMemo>;

export interface LayoutOptions {
    measure: Measure;
    fontScale: number;
    align: LabelAlign | 'auto';
    grow: boolean;          // the user lets labels take all the free room
    bounds: { width: number; height: number };
    minFont: number;
    maxFont: number;
    memory?: LayoutMemory;
}

export const LABEL_LINE_HEIGHT = 1.15;
export const LABEL_PAD_X = 3;
// What the overlay adds around the text rect to make a label's box.
export const BOX_PAD_X = 4;

const AS_IS: Squeeze = { pad: LABEL_PAD_X, narrow: 1, leading: LABEL_LINE_HEIGHT };
// From what nobody notices to what still reads well, and words are never broken.
const SQUEEZES: Squeeze[] = [
    { pad: 1, narrow: 1, leading: LABEL_LINE_HEIGHT },
    { pad: 1, narrow: 0.9, leading: LABEL_LINE_HEIGHT },
    { pad: 1, narrow: 0.9, leading: 1.02 },
    { pad: 1, narrow: 0.8, leading: 1.02 },
];
const LAST_SQUEEZE: Squeeze = { pad: 1, narrow: 0.8, leading: 1.02, floor: 7 };
// The probe of the background is that exact at best.
const OUTSIDE_PX = 2;

const SIZE_CLASS_RATIO = 1.12;
const SOFT_SHRINK = [1, 0.93, 0.86];
const HARD_SHRINK_FLOOR = 0.5;
const WIDTH_STEPS = [0.25, 0.5, 0.75, 1];
// Without the user's say-so a label may still widen this much before its text gets too small to read.
const QUIET_GROW_SHARE = 0.6;
const QUIET_GROW_PX = 16;
const SPARE_GROW_SHARE = 0.12;
const COLUMN_EDGE_PX = 3;
// Rows of one list stand within a few rows of each other, icon rows the furthest. Equal edges across the screen are chance.
const LIST_REACH_ROWS = 8;
// Rows further apart than this many of their own heights read as separate labels.
const ROW_STEP_MAX = 2;

const UNSPACED = /[฀-໿က-႟ក-៿⺀-鿿豈-﫿＀-￯]/;
const NO_LINE_START = /^[、。，．！？）」』】〉》…ー,.!?:;)\]]$/;
const SENTENCE_END = /[.!?。！？…"'”」』:;]$/;
const LIST_ITEM = /^(?:\d{1,2}[.)]|[•●▪■◆▶►➤·*–—-])\s/;

interface Token {
    text: string;
    gap: boolean;   // a space stood before it
}

function tokenize(line: string): Token[] {
    const out: Token[] = [];
    for (const word of line.split(/\s+/)) {
        if (!word) continue;
        let gap = out.length > 0;
        let run = '';
        const flush = () => {
            if (!run) return;
            out.push({ text: run, gap });
            gap = false;
            run = '';
        };
        for (const ch of word) {
            if (!UNSPACED.test(ch)) {
                run += ch;
                continue;
            }
            flush();
            const last = out[out.length - 1];
            if (NO_LINE_START.test(ch) && last && !gap) {
                last.text += ch;
            } else {
                out.push({ text: ch, gap });
                gap = false;
            }
        }
        flush();
    }
    return out;
}

function wrapTokens(tokens: Token[], widths: number[], space: number, maxEm: number): { lines: string[]; widest: number } {
    const lines: string[] = [];
    let widest = 0;
    let cur = '';
    let curW = 0;
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        const add = (t.gap ? space : 0) + widths[i];
        if (cur && curW + add > maxEm) {
            lines.push(cur);
            widest = Math.max(widest, curW);
            cur = t.text;
            curW = widths[i];
        } else {
            const first = cur === '';
            cur += (!first && t.gap ? ' ' : '') + t.text;
            curW += first ? widths[i] : add;
        }
    }
    if (cur) {
        lines.push(cur);
        widest = Math.max(widest, curW);
    }
    return { lines, widest };
}

// Same number of rows as a plain wrap, but with the rows as even as they get.
function wrapBalanced(tokens: Token[], widths: number[], space: number, maxEm: number): { lines: string[]; widest: number } {
    const first = wrapTokens(tokens, widths, space, maxEm);
    if (first.lines.length <= 1) return first;
    let lo = Math.max(...widths);
    let hi = maxEm;
    let best = first;
    for (let i = 0; i < 9 && hi - lo > 0.05; i++) {
        const mid = (lo + hi) / 2;
        const trial = wrapTokens(tokens, widths, space, mid);
        if (trial.lines.length <= first.lines.length) {
            best = trial;
            hi = mid;
        } else {
            lo = mid;
        }
    }
    return best;
}

const CLAUSE_MARK = /[,.!?\u2026](?=\s|$)/u;

// A narrow column breaks a sentence every few words: its rows fill the column and some go on with a small letter.
function isNarrowColumn(lines: string[]): boolean {
    if (!lines.some(l => CLAUSE_MARK.test(l))) return false;
    const longest = Math.max(...lines.map(l => l.length));
    let runsOn = false;
    for (let i = 0; i < lines.length - 1; i++) {
        if (SENTENCE_END.test(lines[i])) continue;
        const next = lines[i + 1].split(/\s+/)[0];
        if (lines[i].length + 1 + next.length < 0.85 * longest) return false;
        runsOn ||= /^\p{Ll}/u.test(next);
    }
    return runsOn;
}

// Lines of one wrapped sentence, as opposed to a list whose rows must stay rows.
export function isWrappedProse(source: string): boolean {
    const lines = source.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) return false;
    if (isNarrowColumn(lines)) return true;
    const size = (l: string) => (UNSPACED.test(l) ? l.length * 2 : l.length);
    const longest = Math.max(...lines.map(size));
    let unfinished = 0;
    for (let i = 0; i < lines.length - 1; i++) {
        const l = lines[i];
        const words = UNSPACED.test(l) ? Math.ceil(l.length / 3) : l.split(/\s+/).length;
        if (words < 3 || size(l) < longest * 0.6) return false;
        if (!SENTENCE_END.test(l)) unfinished++;
    }
    return unfinished > 0;
}

// Rows where all end a sentence or none does each stand alone, while a mix can be one sentence the game wrapped.
function isRowList(source: string): boolean {
    const ends = source.split('\n').map(l => l.trim()).filter(Boolean).map(l => SENTENCE_END.test(l));
    return ends.every(Boolean) || !ends.some(Boolean);
}

const X_HEIGHT_SCRIPTS = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{P}\p{S}\p{M}\s]*$/u;
const TALL_GLYPHS = /[\p{Lu}\p{N}\p{M}bdfhklt\u0431!?()[\]{}\/|"'\u2018\u2019\u201C\u201D]/u;
const HANGING_GLYPHS = /[gjpqy\u0440\u0443\u0444,;()[\]{}\/|]/u;

// Share of the font's height an OCR box leaves out: the top for a row with no tall letters, the bottom for one with no hanging letters.
export function rowInk(text: string): { top: number; bottom: number; span: number } {
    const marked = text.normalize('NFD');
    const plain = !X_HEIGHT_SCRIPTS.test(text);
    const top = plain || TALL_GLYPHS.test(marked) ? 0 : 0.17;
    const bottom = plain || HANGING_GLYPHS.test(marked) ? 0 : 0.14;
    return { top, bottom, span: 1 - top - bottom };
}

function sourceFontSize(l: LabelInput, measure: Measure): number {
    const lines = l.source.split('\n').map(s => s.trim()).filter(Boolean);
    const letters = lines.reduce((n, s) => n + s.replace(/\s/g, '').length, 0);
    // Text that runs down the screen has its letter size in the box width, not its height.
    const upright = l.lineCount <= 1 && letters >= 3 && l.box.height > 2.5 * l.box.width;
    // One row's box is shorter than its font when the row has no tall or hanging letters, but the label still has to hold the font.
    const font = lines.length === 1 && l.lineCount <= 1
        ? Math.min(l.lineHeight / rowInk(lines[0]).span, l.box.height / LABEL_LINE_HEIGHT)
        : 0;
    const cap = upright ? l.box.width * 0.8 : Math.max(l.lineHeight, font);
    if (letters < 4 || cap <= 0 || upright) return cap * 0.9;
    // A paragraph that came as one string took lineCount rows on screen.
    const rows = Math.max(lines.length, l.lineCount, 1);
    const widest = lines.length >= rows
        ? Math.max(...lines.map(measure))
        : lines.reduce((sum, s) => sum + measure(s), 0) / rows * 1.05;
    if (widest <= 0) return cap * 0.9;
    const byWidth = (l.box.width - 2 * LABEL_PAD_X) / widest;
    return Math.min(cap, Math.max(cap * 0.7, byWidth));
}

const sameSizeClass = (a: number, b: number) => Math.max(a, b) <= Math.min(a, b) * SIZE_CLASS_RATIO;

// Labels the game drew at one size get one size. A label keeps the size it had, so it does not jump when a neighbour comes or goes.
function shareSizes(sizes: number[], held: (number | undefined)[]): number[] {
    const out = sizes.slice();
    const kept = sizes.map((s, i) => held[i] !== undefined && sameSizeClass(s, held[i]!));
    kept.forEach((k, i) => { if (k) out[i] = held[i]!; });
    const anchors = out.filter((_, i) => kept[i]);
    const order: number[] = [];
    for (let i = 0; i < sizes.length; i++) {
        if (kept[i]) continue;
        const off = (a: number) => Math.abs(Math.log(a / sizes[i]));
        const near = anchors.filter(a => sameSizeClass(sizes[i], a)).sort((a, b) => off(a) - off(b))[0];
        if (near !== undefined) out[i] = near;
        else order.push(i);
    }
    order.sort((a, b) => sizes[a] - sizes[b]);
    let start = 0;
    for (let i = 1; i <= order.length; i++) {
        if (i < order.length && sizes[order[i]] <= sizes[order[start]] * SIZE_CLASS_RATIO) continue;
        const mid = sizes[order[(start + i - 1) >> 1]];
        for (let k = start; k < i; k++) out[order[k]] = mid;
        start = i;
    }
    return out;
}

interface Fit {
    lines: string[];
    textWidth: number;
    size: number;
    lean?: boolean;
}

// A line of talk starts where the eye expects it, a short caption sits in the middle of its place.
const isPhrase = (s: string) => (UNSPACED.test(s) ? s.replace(/\s/g, '').length >= 8 : s.trim().split(/\s+/).length >= 3);

// Labels follow the layout they replace: a column that shares an edge keeps it, a paragraph starts at its left.
function sourceAlign(i: number, labels: LabelInput[], bounds: { width: number }): LabelAlign {
    const { rowsAlign: own, beside } = labels[i];
    if (beside === 'left') return 'left';
    if (own) return own;
    const b = labels[i].box;
    let left = 0, centre = 0, right = 0, both = 0, leftOff = 0, centreOff = 0, listed = false;
    for (let j = 0; j < labels.length; j++) {
        if (j === i) continue;
        const o = labels[j].box;
        const atLeft = Math.abs(o.left - b.left), atCentre = Math.abs(o.left + o.width / 2 - b.left - b.width / 2);
        if (atLeft <= COLUMN_EDGE_PX) left++;
        if (Math.abs(o.left + o.width - b.left - b.width) <= COLUMN_EDGE_PX) right++;
        if (atCentre <= COLUMN_EDGE_PX) centre++;
        if (atLeft <= COLUMN_EDGE_PX && atCentre <= COLUMN_EDGE_PX) {
            both++;
            leftOff += atLeft;
            centreOff += atCentre;
            if (Math.max(o.top - b.top - b.height, b.top - o.top - o.height) <= LIST_REACH_ROWS * Math.min(b.height / labels[i].lineCount, o.height / labels[j].lineCount)) listed = true;
        }
    }
    // The text stays next to the key after it, unless it belongs to a column that starts on the left.
    if (beside === 'right') return left > 0 && left >= right ? 'left' : 'right';
    // Rows of nearly one width share an edge and a middle at once. In a list the fit that is closer by a pixel is the one the game set.
    const leftFitsBetter = listed && left === both && centre === both && centreOff - leftOff >= both;
    if ((left > centre || leftFitsBetter) && left >= right) return 'left';
    if (right > centre) return 'right';
    if (centre > 0 || (labels[i].lineCount < 2 && !isPhrase(labels[i].source))) return 'center';
    return Math.abs(b.left + b.width / 2 - bounds.width / 2) <= bounds.width * 0.04 ? 'center' : 'left';
}

const roomInside = ({ room, reach }: LabelInput) => ({
    left: Math.min(room.left, reach!.left), right: Math.min(room.right, reach!.right), down: Math.min(room.down, reach!.down),
});

// blocks: source boxes and plates of other labels that this one must not cover.
function layoutOne(l: LabelInput, base: number, align: LabelAlign, opts: LayoutOptions, blocks: LabelBox[]): LabelLayout {
    const r = opts.grow ? null : l.reach;
    // Text that its own background cannot hold at any size is set as if the background went on.
    const inside = r && setLabel({ ...l, room: roomInside(l) }, base, align, opts, false, blocks);
    return inside || setLabel(l, base, align, opts, true, blocks)!;
}

const standsOutside = (o: LabelBox, { box, reach }: LabelInput): boolean => Math.max(
    box.left - reach!.left - o.left,
    o.left + o.width - box.left - box.width - reach!.right,
    o.top + o.height - box.top - box.height - reach!.down) > OUTSIDE_PX;

// Takes a label that left its background back inside: all the room there first, then tighter text, then a shorter one, and a tiny font last.
function setInside(l: LabelInput, now: LabelLayout, base: number, align: LabelAlign, opts: LayoutOptions, blocks: LabelBox[]): LabelLayout {
    const room = roomInside(l);
    const first = (text: string, ways: Squeeze[], fits: (o: LabelLayout) => boolean = () => true): LabelLayout | null => {
        for (const way of ways) {
            const o = setLabel({ ...l, text, room }, base, align, opts, true, blocks, way)!;
            // A label that leans leaves the edge it shares with the rows around it.
            if (!o.cut && (align === 'center' || !o.lean) && fits(o)) return o;
        }
        return null;
    };
    // Text the user made bigger is not made smaller for this.
    const bigEnough = (o: LabelLayout) => opts.fontScale <= 1 || o.fontSize >= now.fontSize - 0.01;
    const ways = [AS_IS, ...SQUEEZES];
    const whole = first(l.text, [AS_IS], o => o.fontSize >= now.fontSize - 0.01 && o.lines.length <= now.lines.length) ?? first(l.text, ways, bigEnough);
    if (whole) return whole;
    const shorter = l.shorter ?? [];
    for (const text of shorter) {
        const o = first(text, ways, bigEnough);
        if (o) return { ...o, tooLong: true };
    }
    for (const text of [l.text, ...shorter]) {
        const o = first(text, [LAST_SQUEEZE], bigEnough);
        if (o) return { ...o, tooLong: true };
    }
    return { ...now, tooLong: true };
}

const ROOMY_SHARE = 0.8;
const LEAST_SHARE = 0.62;
const isRoomy = (o: LabelLayout, base: number) => !o.cut && o.fontSize >= ROOMY_SHARE * base;

// A label between things of the game that is cut or small as it stands: narrower letters first, then a shorter wording.
function squeezeBeside(l: LabelInput, now: LabelLayout, base: number, align: LabelAlign, opts: LayoutOptions, blocks: LabelBox[]): LabelLayout {
    let best = now;
    for (const text of [l.text, ...(l.shorter ?? [])]) {
        for (const way of text === l.text ? SQUEEZES : [AS_IS, ...SQUEEZES]) {
            const o = setLabel({ ...l, text }, base, align, opts, true, blocks, way)!;
            if (!o.cut && (best.cut || isRoomy(o, base) || o.fontSize > best.fontSize * 1.05)) best = o;
            if (isRoomy(best, base)) return text === l.text ? best : { ...best, tooLong: true };
        }
    }
    return { ...best, tooLong: true };
}

// The last resort: over the things beside it, as if nothing stood there. null when that is no better.
function setOver(i: number, labels: LabelInput[], now: LabelLayout, base: number, opts: LayoutOptions, blocks: LabelBox[]): LabelLayout | null {
    const l: LabelInput = { ...labels[i], beside: undefined, spare: 0, ...labels[i].plain };
    const align = opts.align === 'auto' ? sourceAlign(i, labels.map((m, j) => (j === i ? l : m)), opts.bounds) : opts.align;
    let o = layoutOne(l, base, align, opts, blocks);
    if (!opts.grow && l.reach && standsOutside(o, l)) o = setInside(l, o, base, align, opts, blocks);
    for (const way of SQUEEZES) if (o.cut) o = setLabel(l, base, align, opts, true, blocks, way)!;
    const better = now.cut ? !o.cut || o.fontSize > 1.12 * now.fontSize : !o.cut && o.fontSize > 1.12 * now.fontSize;
    return better ? { ...o, plain: true, tooLong: true } : null;
}

function setLabel(l: LabelInput, base: number, align: LabelAlign, opts: LayoutOptions, force: boolean, blocks: LabelBox[], way: Squeeze = AS_IS): LabelLayout | null {
    const { bounds } = opts, { pad, narrow, leading } = way;
    const measure: Measure = narrow === 1 ? opts.measure : text => opts.measure(text) * narrow;
    const W0 = l.box.width;
    const H0 = l.box.height;
    let leaning = false;
    const place = (width: number, height: number): LabelBox => {
        let left = align === 'left' ? l.box.left
            : align === 'right' ? l.box.left + W0 - width
            : l.box.left + (W0 - width) / 2;
        // A leaning label gives up its edge or its centre and goes where its room is.
        if (leaning) left = Math.max(l.box.left - l.room.left, Math.min(left, l.box.left + W0 + l.room.right - width));
        left = Math.max(0, Math.min(left, bounds.width - width));
        let top = l.box.top;
        if (top + height > bounds.height) top = Math.max(0, bounds.height - height);
        return { left, top, width, height };
    };
    // A plate that already lies over this label's own source box is for its owner to take back.
    blocks = blocks.filter(o => !hit(o, shrunk(l.box)));
    const free = (width: number, height: number) => !blocks.some(o => hit(shrunk(place(width, height)), o));
    if (l.fixed || !l.text.trim()) {
        return { left: l.box.left, top: l.box.top, width: W0, height: H0, fontSize: base, lines: [l.text], align };
    }

    const joiner = UNSPACED.test(l.text) ? '' : ' ';
    // A wrapped sentence flows as one piece, but each answer of a numbered or bulleted list starts its own row.
    const flow = (lines: string[]) => lines.reduce<string[]>((out, s) => {
        if (out.length && !LIST_ITEM.test(s)) out[out.length - 1] += joiner + s;
        else out.push(s);
        return out;
    }, []);
    const lines = l.text.split('\n').map(s => s.trim());
    const prose = isWrappedProse(l.source);
    const rows = (prose ? flow(lines) : lines).map(tokenize).filter(t => t.length > 0);
    // A list row that wraps pushes the rows under it off their places, away from the values beside them.
    const list = rows.length > 1 && !prose && isRowList(l.source);
    let keepRows = false;
    const widths = rows.map(r => r.map(t => measure(t.text)));
    const space = measure('a a') - measure('aa');

    const fit = (width: number, height: number, size: number, force: boolean): Fit | null => {
        const maxEm = (width - 2 * pad) / size;
        const lines: string[] = [];
        let widest = 0;
        for (let i = 0; i < rows.length; i++) {
            const w = wrapBalanced(rows[i], widths[i], space, maxEm);
            lines.push(...w.lines);
            widest = Math.max(widest, w.widest);
        }
        const tooWide = widest > maxEm + 0.01;
        const tooTall = lines.length * size * leading > height + 0.5;
        if (!force && (tooWide || tooTall || (keepRows && lines.length > rows.length))) return null;
        const textWidth = widest * size + 2 * pad;
        if (!force && blocks.length && !free(Math.min(Math.max(W0, textWidth), Math.max(W0, bounds.width)), Math.max(H0, lines.length * size * leading))) return null;
        return { lines, textWidth, size };
    };

    // A label that grows from its centre shares the gap with the neighbour on each side.
    const sideRoom = align === 'left' ? l.room.right
        : align === 'right' ? l.room.left
        : Math.min(l.room.left, l.room.right);
    // Text that runs down the screen is one letter wide, which says nothing about the room a row of words needs.
    const upright = H0 > 2.5 * W0 && (l.lineCount <= 1 || l.lineCount * l.lineHeight * 1.35 < 0.6 * H0);
    // A key beside the text takes away room that the label would have with it inside.
    const quietGrow = W0 * (QUIET_GROW_SHARE + (l.spare ? SPARE_GROW_SHARE : 0)) + QUIET_GROW_PX + (l.spare ?? 0);
    const extraW = Math.max(0, opts.grow || upright ? sideRoom : Math.min(sideRoom, quietGrow));
    const lineStep = base * leading;
    const extraH = Math.max(0, Math.min(l.room.down, lineStep * (opts.grow ? 3 : 1.2)));
    const maxW = W0 + extraW;
    const maxH = H0 + extraH;
    const floor = way.floor ?? Math.max(opts.minFont, base * HARD_SHRINK_FLOOR);
    // The page draws nothing below the smallest font, so a smaller try would only measure wrong.
    const soft = [...new Set(SOFT_SHRINK.map(s => Math.max(opts.minFont, base * s)))];

    let found: Fit | null = null;
    for (keepRows of list ? [true, false] : [false]) {
        if (found) break;
        for (const size of soft) {
            if ((found = fit(W0, H0, size, false))) break;
        }
        if (!found && extraW > 1) {
            search: for (const size of soft) {
                for (const step of WIDTH_STEPS) {
                    if ((found = fit(W0 + extraW * step, H0, size, false))) break search;
                }
            }
        }
        if (!found) {
            for (const size of soft) {
                if ((found = fit(maxW, maxH, size, false))) break;
            }
        }
    }
    keepRows = false;
    if (!found) {
        for (let size = base * 0.8; size >= floor; size -= base * 0.06) {
            if ((found = fit(maxW, maxH, size, false))) break;
        }
    }
    if (!found && !force) return null;
    // Before anything is cut the label may take all the room it has, then lean to the side that is free.
    const fullW = W0 + Math.max(0, sideRoom);
    const fullH = H0 + Math.max(0, l.room.down);
    if (!found) {
        for (const [w, h] of [[maxW, fullH], [fullW, fullH]]) {
            if ((found = fit(w, h, floor, false))) break;
        }
    }
    if (!found && !upright) {
        leaning = true;
        const both = Math.max(0, l.room.left) + Math.max(0, l.room.right);
        search: for (const h of [maxH, fullH]) {
            for (const step of WIDTH_STEPS) {
                if ((found = fit(W0 + both * step, h, floor, false))) break search;
            }
        }
        if (found) found.lean = true;
        leaning = false;
    }
    // Text that fits nowhere: the biggest free box, as many rows as it holds, the rest behind an ellipsis.
    const cutFit = (size: number): Fit => {
        const boxes: [number, number][] = [[fullW, fullH], [maxW, fullH], [W0, fullH], [fullW, H0], [W0, H0]];
        const [width, height] = boxes.find(([w, h]) => free(w, h)) ?? [W0, H0];
        const maxEm = (width - 2 * pad) / size;
        const all = fit(width, height, size, true)!.lines;
        const keep = Math.max(1, Math.floor((height + 0.5) / (size * leading)));
        const kept = all.slice(0, keep);
        const shorten = (row: string, mark: boolean) => {
            if (!mark && measure(row) <= maxEm + 0.01) return row;
            let chars = [...row];
            while (chars.length > 1 && measure(chars.join('').trimEnd() + ELLIPSIS) > maxEm + 0.01) chars = chars.slice(0, -1);
            return chars.join('').trimEnd() + ELLIPSIS;
        };
        const out = kept.map((row, i) => shorten(row, i === kept.length - 1 && all.length > keep));
        return { lines: out, textWidth: Math.min(width, Math.max(...out.map(measure)) * size + 2 * pad), size };
    };
    const done = found ?? cutFit(floor);

    const width = Math.min(Math.max(W0, done.textWidth), Math.max(W0, bounds.width));
    const height = Math.max(H0, done.lines.length * done.size * leading);
    leaning = !!done.lean;
    const layout: LabelLayout = { ...place(width, height), fontSize: done.size, lines: done.lines, align };
    const rowForRow = found && !prose && rows.length > 1 && done.lines.length === rows.length && rows.length === l.lineCount;
    if (rowForRow && height === H0) layout.rowStep = Math.min(H0 / rows.length, ROW_STEP_MAX * done.size * leading);
    if (way !== AS_IS) layout.squeeze = way;
    if (done.lean) layout.lean = true;
    if (!found) layout.cut = true;
    return layout;
}

const ELLIPSIS = '\u2026';
const area = (b: LabelBox) => Math.max(0, b.width) * Math.max(0, b.height);
const sharedArea = (a: LabelBox, b: LabelBox) =>
    Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left))
    * Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
// Boxes that only touch do not collide.
const shrunk = (b: LabelBox): LabelBox => ({ left: b.left + 0.5, top: b.top + 0.5, width: b.width - 1, height: b.height - 1 });

// Two reads of one text: the shorter one shares most of its letters, in a row, with the longer one.
function repeats(a: string, b: string): boolean {
    const norm = (s: string) => s.toLowerCase().replace(/[\s\p{P}]/gu, '');
    const [long, short] = norm(a).length >= norm(b).length ? [norm(a), norm(b)] : [norm(b), norm(a)];
    if (short.length < 2) return false;
    const need = Math.max(2, Math.ceil(short.length * 0.6));
    for (let i = 0; i + need <= short.length; i++) {
        if (long.includes(short.slice(i, i + need))) return true;
    }
    return false;
}

const TWIN_SHARE = 0.25;

// Labels that repeat the text of a bigger label they lie under: OCR read one text twice, and one label is enough.
function twinLabels(labels: LabelInput[]): Set<number> {
    const twins = new Set<number>();
    const order = labels.map((_, i) => i).filter(i => !labels[i].hidden).sort((a, b) => area(labels[b].box) - area(labels[a].box));
    for (let x = 0; x < order.length; x++) {
        if (twins.has(order[x])) continue;
        for (let y = x + 1; y < order.length; y++) {
            const big = labels[order[x]], small = labels[order[y]];
            // A placeholder gives way to a finished label, never the other way round.
            if (big.fixed && !small.fixed) continue;
            if (sharedArea(big.box, small.box) >= TWIN_SHARE * Math.max(1, area(small.box)) && repeats(big.source, small.source)) twins.add(order[y]);
        }
    }
    return twins;
}

// Where only the padding of two source boxes meets, each gives way to the middle.
function trimPads(labels: LabelInput[]): LabelBox[] {
    const padY = (l: LabelInput) => Math.max(1, Math.min(4, Math.round(l.lineHeight * 0.15)));
    const edges = labels.map(l => ({ l: l.box.left, t: l.box.top, r: l.box.left + l.box.width, b: l.box.top + l.box.height }));
    const raw = labels.map((l, i) => ({ l: edges[i].l + BOX_PAD_X, t: edges[i].t + padY(l), r: edges[i].r - BOX_PAD_X, b: edges[i].b - padY(l) }));
    for (let i = 0; i < labels.length; i++) {
        for (let j = 0; j < labels.length; j++) {
            if (i === j || labels[i].hidden || labels[j].hidden || !hit(labels[i].box, labels[j].box)) continue;
            if (raw[i].r <= raw[j].l) {
                const mid = (raw[i].r + raw[j].l) / 2;
                edges[i].r = Math.min(edges[i].r, mid);
                edges[j].l = Math.max(edges[j].l, mid);
            } else if (raw[i].b <= raw[j].t && raw[i].l < raw[j].r && raw[j].l < raw[i].r) {
                const mid = (raw[i].b + raw[j].t) / 2;
                edges[i].b = Math.min(edges[i].b, mid);
                edges[j].t = Math.max(edges[j].t, mid);
            }
        }
    }
    return edges.map(e => ({ left: e.l, top: e.t, width: e.r - e.l, height: e.b - e.t }));
}

const hit = (a: LabelBox, b: LabelBox) =>
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

function inRoom(o: LabelLayout, l: LabelInput): boolean {
    return o.left >= l.box.left - l.room.left - 0.5
        && o.left + o.width <= l.box.left + l.box.width + l.room.right + 0.5
        && o.top + o.height <= l.box.top + l.box.height + l.room.down + 0.5;
}

export function layoutLabels(labels: LabelInput[], opts: LayoutOptions): LabelLayout[] {
    const clamp = (v: number) => Math.max(opts.minFont, Math.min(v, opts.maxFont));
    const memory = opts.memory;
    const twins = twinLabels(labels);
    if (twins.size) labels = labels.map((l, i) => (twins.has(i) ? { ...l, hidden: true } : l));
    const seen = labels.map((l, i) => (l.hidden ? -1 : i)).filter(i => i >= 0);
    const sizes = shareSizes(
        seen.map(i => sourceFontSize(labels[i], opts.measure)),
        seen.map(i => memory?.get(labels[i].key ?? '')?.size));
    const shared = labels.map(() => opts.minFont);
    seen.forEach((i, k) => { shared[i] = clamp(sizes[k] * opts.fontScale); });
    const aligns = labels.map((_, i) => opts.align === 'auto' ? sourceAlign(i, labels, opts.bounds) : opts.align);
    const made = labels.map((l, i) => JSON.stringify([l.text, l.source, l.box, l.lineCount, l.lineHeight, !!l.fixed,
        shared[i], aligns[i], opts.grow, opts.bounds, l.reach ?? null, l.shorter ?? null, l.beside, l.spare, l.plain]));
    const tight = trimPads(labels);
    // A grown label must stay off every other label's place, not only off those beside it or under it.
    const blocksFor = (i: number, plates?: LabelLayout[]): LabelBox[] => {
        const out: LabelBox[] = [];
        labels.forEach((m, j) => {
            if (j === i || m.hidden || hit(labels[i].box, m.box)) return;
            out.push(tight[j]);
            if (plates) out.push(plates[j]);
        });
        return out;
    };
    // The trimmed box is taken only where the text sits in it just as it sits in the full one.
    const setOne = (i: number, l: LabelInput, plates?: LabelLayout[]): LabelLayout => {
        const blocks = blocksFor(i, plates);
        const t = tight[i];
        if (t.width === l.box.width && t.height === l.box.height) return layoutOne(l, shared[i], aligns[i], opts, blocks);
        if (l.fixed) return layoutOne({ ...l, box: t }, shared[i], aligns[i], opts, blocks);
        const full = layoutOne(l, shared[i], aligns[i], opts, blocks);
        const small = layoutOne({ ...l, box: t }, shared[i], aligns[i], opts, blocks);
        return small.width <= t.width + 0.5 && small.height <= t.height + 0.5 && small.fontSize >= full.fontSize - 0.01
            && small.lines.length === full.lines.length ? small : full;
    };
    let out = labels.map((l, i): LabelLayout => {
        if (l.hidden) return { ...l.box, fontSize: shared[i], lines: [], align: aligns[i] };
        const was = memory?.get(l.key ?? '');
        // A neighbour that came or went changes the free room, and that alone is no reason to set the label anew.
        if (was && was.made === made[i] && inRoom(was.layout, l)) return was.layout;
        return setOne(i, l);
    });
    if (opts.align === 'auto') {
        const first = out;
        // Neighbours aligned differently can grow towards each other, so those share the gap between them.
        out = first.map((o, i) => {
            const l = labels[i];
            if (l.hidden || !labels.some((m, j) => j !== i && !m.hidden && hit(o, first[j]) && !hit(l.box, m.box))) return o;
            return setOne(i, { ...l, room: { ...l.room, left: l.room.left / 2, right: l.room.right / 2 } });
        });
    }
    // One label at a time: a label that left its source box and runs into a plate is set again around the plates as they stand.
    for (let i = 0; i < labels.length; i++) {
        const l = labels[i], o = out[i];
        if (l.hidden || l.fixed || (o.width <= l.box.width + 0.5 && o.height <= l.box.height + 0.5)) continue;
        if (!labels.some((m, j) => j !== i && !m.hidden && !hit(l.box, m.box) && hit(shrunk(o), out[j]))) continue;
        out = out.slice();
        out[i] = setOne(i, l, out);
    }
    // When every plate has its place, so that nobody else moves. What was settled before stays.
    if (!opts.grow) labels.forEach((l, i) => {
        if (l.hidden || l.fixed || !l.reach || out[i].tooLong || !standsOutside(out[i], l)) return;
        const inside = setInside(l, out[i], shared[i], aligns[i], opts, blocksFor(i, out));
        out = out.slice();
        out[i] = inside;
    });
    labels.forEach((l, i) => {
        if (!l.plain || l.hidden || l.fixed || isRoomy(out[i], shared[i])) return;
        const set = squeezeBeside(l, out[i], shared[i], aligns[i], opts, blocksFor(i, out));
        const tight = set.cut || set.fontSize < LEAST_SHARE * shared[i];
        out = out.slice();
        out[i] = (tight && setOver(i, labels, set, shared[i], opts, blocksFor(i, out))) || set;
    });
    if (memory) {
        const next: LayoutMemory = new Map();
        seen.forEach((i, k) => {
            const key = labels[i].key;
            if (key !== undefined) next.set(key, { size: sizes[k], made: made[i], layout: out[i] });
        });
        // A label that is hidden for a moment comes back the way it was.
        for (const l of labels) {
            const was = l.hidden && l.key !== undefined ? memory.get(l.key) : undefined;
            if (was) next.set(l.key!, was);
        }
        memory.clear();
        for (const [key, memo] of next) memory.set(key, memo);
    }
    return out;
}

// Words of a row that share a colour, as the OCR worker measured them.
export interface Ink {
    text: string;
    colour: Rgb;
}

// A whole row, the name or number a row starts with, or words inside it.
export interface Accent {
    text: string;
    colour: Rgb;
    row: number;
    kind: 'row' | 'head' | 'word';
}

export const hexRgb = (hex: string): Rgb => [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)) as Rgb;

const SAME_INK = 11;
const OWN_HUE = 5;
const LETTER = /[\p{L}\p{N}]/gu;
const HEAD_END = /[:\uFF1A]$/;
const COLON_FIRST = /^[:\uFF1A]/;
const ROW_NUMBER = /^\W*\d{1,3}[\s.)\]:\u2013\u2014-]*$/;

// Lightness and two axes of hue, 0 to 100, even to the eye.
function toLab(c: Rgb): Rgb {
    const [r, g, b] = c.map(linear);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
        100 * (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s),
        100 * (1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s),
        100 * (0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s),
    ];
}

// Blur makes thin letters paler, so a difference in lightness counts less than one in hue.
export function inkDistance(a: Rgb, b: Rgb): number {
    const p = toLab(a), q = toLab(b);
    return Math.hypot(0.6 * (p[0] - q[0]), 1.6 * (p[1] - q[1]), 1.6 * (p[2] - q[2]));
}

function hueDistance(a: Rgb, b: Rgb): number {
    const p = toLab(a), q = toLab(b);
    return Math.hypot(p[1] - q[1], p[2] - q[2]);
}

// The colour most letters wear, and the parts that stand out from it. rows: the inks of each source row.
export function sortInks(rows: Ink[][], source: string): { main: Rgb; accents: Accent[] } | null {
    const groups: { colour: Rgb; size: number }[] = [];
    for (const { text, colour } of rows.flat()) {
        const size = (text.match(LETTER) ?? []).length;
        if (!size) continue;
        const group = groups.find(g => inkDistance(g.colour, colour) < SAME_INK);
        if (!group) {
            groups.push({ colour, size });
            continue;
        }
        group.colour = group.colour.map((v, c) => (v * group.size + colour[c] * size) / (group.size + size)) as Rgb;
        group.size += size;
    }
    if (!groups.length) return null;
    const main = groups.reduce((a, b) => (b.size > a.size ? b : a)).colour;

    const prose = isWrappedProse(source);
    const accents: Accent[] = [];
    let last: Accent | undefined;
    rows.forEach((row, i) => row.forEach(({ text, colour }, k) => {
        const before = last;
        last = undefined;
        if (!text.match(LETTER) || inkDistance(colour, main) < SAME_INK) return;
        // In a wrapped sentence a row in another hue is a phrase, and the translator may move it to another row.
        const whole = row.length === 1 && !(prose && hueDistance(colour, main) >= OWN_HUE);
        const head = k === 0 && row.length > 1 && (HEAD_END.test(text) || COLON_FIRST.test(row[1].text) || ROW_NUMBER.test(text));
        // Inside a row only another hue counts: words that are still fading in or lie over a bright spot are just paler or brighter.
        if (!whole && !head && hueDistance(colour, main) < OWN_HUE) return;
        if (before?.kind === 'word' && k === 0 && !head && !whole && inkDistance(before.colour, colour) < SAME_INK) {
            before.text += `\n${text}`;
            last = before;
            return;
        }
        last = { text, colour, row: i, kind: whole ? 'row' : head ? 'head' : 'word' };
        accents.push(last);
    }));
    return { main, accents };
}

// Whether two reads of a text agree on its colours: 'other words' when only the words in them differ, as in a counter that ticked.
export function sameInks(a: Ink[][], aText: string, b: Ink[][], bText: string): 'yes' | 'other words' | null {
    const x = sortInks(a, aText), y = sortInks(b, bText);
    if (!x || !y) return !x && !y ? 'yes' : null;
    if (inkDistance(x.main, y.main) >= SAME_INK || x.accents.length !== y.accents.length) return null;
    if (x.accents.some((p, i) => p.kind !== y.accents[i].kind || p.row !== y.accents[i].row || inkDistance(p.colour, y.accents[i].colour) >= SAME_INK)) return null;
    return x.accents.every((p, i) => p.text === y.accents[i].text) ? 'yes' : 'other words';
}

const MARKS_MAX = 12;

// Words whose place in the translation only the translator can tell, while numbers are found as they are.
export function wordsToMark(rows: Ink[][], source: string): string[] {
    return (sortInks(rows, source)?.accents ?? []).filter(a => a.kind === 'word' && /\p{L}/u.test(a.text)).slice(0, MARKS_MAX).map(a => a.text);
}

const SEEN_AS = 13;

// The look with the colours the OCR worker found in the words. readAs: the colour the look gave when that text was read.
export function inkedLook(look: LabelLook, rows: Ink[][] | undefined, source: string, readAs: Rgb | null = look.fg): LabelLook {
    const inks = look.fg && rows?.length ? sortInks(rows, source) : null;
    if (!inks || !look.fg) return look;
    const { main } = inks, isLight = (c: Rgb) => lum(c) >= lum(look.bg);
    // One of the two took an outline or the scenery for the letters.
    if (isLight(main) !== isLight(look.fg)) return look;
    const accents = inks.accents.filter(a => isLight(a.colour) === isLight(main));
    const near = (c: Rgb) => inkDistance(look.fg!, c) < SEEN_AS;
    if (!near(main) && !(readAs && near(readAs)) && !accents.some(a => near(a.colour))) return look;
    // A paler reading of the same hue is only blur.
    if (!accents.length) return near(main) || hueDistance(main, look.fg) < OWN_HUE ? look : { ...look, fg: main };
    return { ...look, fg: main, accents };
}

// A piece of a drawn row, where accent is the index of the one it belongs to.
export interface InkPart {
    text: string;
    accent?: number;
}

const SPACE = /\s/;
// Languages write decimals with a point or a comma.
const squashed = (s: string) => [...s].filter(c => !SPACE.test(c)).map(c => (c === ',' ? '.' : c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join('');
const bare = (s: string) => squashed(s).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu, '');
const HEAD_OF = /^[^:\uFF1A\n]{1,60}[:\uFF1A]/;
const NUMBER_OF = /^\W*\d{1,3}[.)\]:]*(?:\s*[-\u2013\u2014](?=\s))?/;
const STEM_MIN = 4;
const STEM_MIN_IN_PHRASE = 3;
const STEM_SHARE = 0.6;

// Where the accents are in the drawn rows. texts: what the rows may have been made of, words: what the translator made of marked words.
export function inkRows(lines: string[], texts: string[], rowCount: number, accents: Accent[], words: Record<string, string[]> = {}): InkPart[][] {
    const chars: { row: number; at: number; c: string }[] = [];
    lines.forEach((line, row) => [...line].reduce((at, c) => {
        // An emoji or a rare Han character counts as two in the string positions used below.
        if (!SPACE.test(c)) for (let i = 0; i < c.length; i++) chars.push({ row, at: at + i, c });
        return at + c.length;
    }, 0));
    const flat = squashed(lines.join(' ')), owner = new Map<number, number>();
    const place = new Map<string, number>();
    chars.forEach(({ row, at }, i) => place.set(`${row},${at}`, i));
    // The next character in the row, none across a space.
    const beside = (i: number, step: -1 | 1): string => {
        const { row, at } = chars[i], k = place.get(`${row},${at + step}`);
        return k === undefined ? '' : chars[k].c;
    };
    const wordEdge = (i: number, step: -1 | 1) => {
        const { c } = chars[i], next = beside(i, step);
        if (UNSPACED.test(c) || !/[\p{L}\p{N}]/u.test(c) || !next || UNSPACED.test(next)) return true;
        // A number inside a version or a clock time is no number of its own.
        return !/[\p{L}\p{N}]/u.test(next) && !(/\d/.test(c) && /[.,:/]/.test(next) && /\d/.test(beside(i + step, step)));
    };
    const claim = (from: number, length: number, accent: number) => {
        for (let i = from; i < from + length; i++) if (!owner.has(i)) owner.set(i, accent);
    };
    const find = (wanted: string, from = 0): number => {
        for (let i = flat.indexOf(wanted, from); wanted && i >= 0; i = flat.indexOf(wanted, i + 1)) {
            if (wordEdge(i, -1) && wordEdge(i + wanted.length - 1, 1)) return i;
        }
        return -1;
    };
    const shown = texts.find(t => squashed(t) === flat)?.split('\n').filter(t => t.trim());
    const rowStart = (k: number) => squashed(shown!.slice(0, k).join(' ')).length;
    const sameRows = shown?.length === rowCount;
    const used = new Map<string, number>();
    let after = 0;
    accents.forEach((accent, n) => {
        if (accent.kind !== 'word' && shown && (sameRows || accent.row === 0)) {
            const text = shown[accent.row];
            const part = accent.kind === 'row' ? (sameRows ? text : '') : (ROW_NUMBER.test(accent.text) ? NUMBER_OF : HEAD_OF).exec(text)?.[0] ?? '';
            if (part) {
                claim(rowStart(accent.row), squashed(part).length, n);
                return;
            }
        }
        const time = used.get(accent.text) ?? 0, became = words[accent.text]?.[time] || '';
        used.set(accent.text, time + 1);
        for (const wanted of [bare(became), bare(accent.text)]) {
            const at = find(wanted, after) >= 0 ? find(wanted, after) : find(wanted);
            if (at < 0) continue;
            claim(at, wanted.length, n);
            after = at + wanted.length;
            return;
        }
        // Another engine may have chosen another ending.
        const long = became.split(/\s+/).map(bare).filter(w => w.length >= STEM_MIN);
        const least = long.length > 1 ? STEM_MIN_IN_PHRASE : STEM_MIN;
        const stems = long.map(w => w.slice(0, Math.max(least, Math.ceil(w.length * STEM_SHARE))));
        const hits = stems.map(stem => {
            let i = flat.indexOf(stem);
            while (i >= 0 && (!wordEdge(i, -1) || owner.has(i))) i = flat.indexOf(stem, i + 1);
            return i;
        });
        if (!hits.length || hits.some(i => i < 0)) return;
        for (const i of hits) {
            let end = i;
            while (!wordEdge(end, 1)) end++;
            claim(i, end - i + 1, n);
        }
    });
    return lines.map((line, row) => {
        const parts: InkPart[] = [];
        let at = 0;
        for (const c of line) {
            const i = place.get(`${row},${at}`);
            const last = parts[parts.length - 1];
            const accent = i === undefined ? last?.accent : owner.get(i);
            if (last && last.accent === accent) last.text += c;
            else parts.push(accent === undefined ? { text: c } : { text: c, accent });
            at += c.length;
        }
        return parts;
    });
}

const lum = (c: Rgb) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
const css = (c: Rgb) => `rgb(${c.map(v => Math.max(0, Math.min(255, Math.round(v)))).join(',')})`;

export const PLAIN_PLATE = 'rgb(14,14,16)';
export const PLAIN_TEXT = '#FFFFFF';

const MIN_CONTRAST = 100;

export const textIsLight = ({ bg, fg }: LabelLook): boolean => (fg ? lum(fg) >= lum(bg) : lum(bg) < 140);

// The plate takes the colour that was behind the text and the text keeps its own, as long as that stays readable.
function solidPaint(look: LabelLook): { plate: Rgb; text: Rgb } {
    const { bg, fg } = look;
    const lightText = textIsLight(look);
    // On an even panel the plate takes the panel's own colour and disappears into it.
    const plate: Rgb = look.flat ? bg : lightText
        ? [bg[0] * 0.55, bg[1] * 0.55, bg[2] * 0.55]
        : [bg[0] + (255 - bg[0]) * 0.45, bg[1] + (255 - bg[1]) * 0.45, bg[2] + (255 - bg[2]) * 0.45];
    return { plate, text: readableOn(plate, fg ?? (lightText ? [255, 255, 255] : [0, 0, 0]), lightText) };
}

function readableOn(plate: Rgb, text: Rgb, lightText: boolean): Rgb {
    const gap = Math.abs(lum(text) - lum(plate));
    if (gap >= MIN_CONTRAST) return text;
    const push = (MIN_CONTRAST - gap + 10) * (lightText ? 1 : -1);
    const pushed: Rgb = [text[0] + push, text[1] + push, text[2] + push];
    const clamped = pushed.map(v => Math.max(0, Math.min(255, v))) as Rgb;
    // A saturated colour runs out of headroom before it reads, while plain white or black always reads.
    return Math.abs(lum(clamped) - lum(plate)) < 70 ? (lightText ? [255, 255, 255] : [0, 0, 0]) : clamped;
}

export function labelPaint(look: LabelLook | null | undefined, opacity = 1): { plate: string; text: string; accents?: string[] } {
    const seeThrough = (plate: string) => (opacity >= 1 ? plate : plate.replace(')', `,${opacity})`).replace('rgb(', 'rgba('));
    if (!look) return { plate: seeThrough(PLAIN_PLATE), text: PLAIN_TEXT };
    const { plate, text } = solidPaint(look);
    const accents = look.accents?.map(a => css(readableOn(plate, a.colour, textIsLight(look))));
    return { plate: seeThrough(css(plate)), text: css(text), accents };
}

// What is behind a label: nothing, the blurred game, or one colour.
export type LabelStyle = 'none' | 'glass' | 'solid';

// Below half the plate no longer hides the game's own text under the translation.
export const MIN_LABEL_OPACITY = 50;

// The frame in coarse cells, rgb row by row, without the letters of the labels.
export interface Backdrop {
    cols: number;
    rows: number;
    rgb: Uint8Array;
}

const BACKDROP_STEP = 8;

// Whether a box given in shares of the frame shows something else now than it did.
export function backdropMoved(was: Backdrop, now: Backdrop, box: LabelBox): boolean {
    if (was.cols !== now.cols || was.rows !== now.rows) return true;
    const x1 = Math.min(now.cols, Math.ceil((box.left + box.width) * now.cols)), y1 = Math.min(now.rows, Math.ceil((box.top + box.height) * now.rows));
    for (let y = Math.max(0, Math.floor(box.top * now.rows)); y < y1; y++) {
        for (let i = (y * now.cols + Math.max(0, Math.floor(box.left * now.cols))) * 3; i < (y * now.cols + x1) * 3; i++) {
            if (Math.abs(was.rgb[i] - now.rgb[i]) > BACKDROP_STEP) return true;
        }
    }
    return false;
}

export const BACKDROP_COLS = 80;
// Fine enough to tell a letter's own ground from what is beside it.
export const GROUND_COLS = 320;
const CELL_FREE_SHARE = 0.2;

// Cells that were all letters take the colour of the cells around them.
function fillCells(rgb: Float32Array, known: Uint8Array, cols: number, rows: number): void {
    for (let left = known.reduce((n, k) => n + (k ? 0 : 1), 0); left > 0 && left < known.length;) {
        const was = known.slice();
        for (let y = 0; y < rows; y++) {
            for (let x = 0; x < cols; x++) {
                const i = y * cols + x;
                if (was[i]) continue;
                let n = 0;
                const sum = [0, 0, 0];
                for (let b = Math.max(0, y - 1); b <= Math.min(rows - 1, y + 1); b++) {
                    for (let a = Math.max(0, x - 1); a <= Math.min(cols - 1, x + 1); a++) {
                        const k = b * cols + a;
                        if (!was[k]) continue;
                        n++;
                        for (let c = 0; c < 3; c++) sum[c] += rgb[k * 3 + c];
                    }
                }
                if (!n) continue;
                for (let c = 0; c < 3; c++) rgb[i * 3 + c] = sum[c] / n;
                known[i] = 1;
                left--;
            }
        }
    }
}

// The capture helper makes the same for live labels.
export function readBackdrop(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number,
                             texts: Array<{ rect: { left: number; top: number; right: number; bottom: number }; look: LabelLook | null }>, cols = BACKDROP_COLS): Backdrop {
    const rows = Math.max(1, Math.floor(cols * frameHeight / frameWidth));
    const w = frameWidth >> 1, h = frameHeight >> 1;
    const ink = new Uint8Array(w * h);
    for (const { rect, look } of texts) {
        if (!look?.fg) continue;
        const { bg } = look, inks = [look.fg, ...(look.accents ?? []).map(a => a.colour)];
        const x0 = Math.max(1, rect.left >> 1), x1 = Math.min(w - 1, Math.ceil(rect.right / 2));
        const y0 = Math.max(1, rect.top >> 1), y1 = Math.min(h - 1, Math.ceil(rect.bottom / 2));
        for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
                const i = (y * 2 * frameWidth + x * 2) * 4;
                let toText = Infinity;
                for (const c of inks) toText = Math.min(toText, (rgba[i] - c[0]) ** 2 + (rgba[i + 1] - c[1]) ** 2 + (rgba[i + 2] - c[2]) ** 2);
                const toBack = (rgba[i] - bg[0]) ** 2 + (rgba[i + 1] - bg[1]) ** 2 + (rgba[i + 2] - bg[2]) ** 2;
                if (toText >= toBack * 0.56) continue;
                // The blurred rim of a letter is neither colour.
                for (let k = (y - 1) * w; k <= (y + 1) * w; k += w) ink[k + x - 1] = ink[k + x] = ink[k + x + 1] = 1;
            }
        }
    }
    const sum = new Float32Array(cols * rows * 3), free = new Uint32Array(cols * rows), all = new Uint32Array(cols * rows);
    for (let y = 0; y < h; y++) {
        const row = Math.min(rows - 1, Math.floor(y * rows / h)) * cols;
        for (let x = 0, i = y * 2 * frameWidth * 4; x < w; x++, i += 8) {
            const cell = row + Math.floor(x * cols / w);
            all[cell]++;
            if (ink[y * w + x]) continue;
            free[cell]++;
            sum[cell * 3] += rgba[i];
            sum[cell * 3 + 1] += rgba[i + 1];
            sum[cell * 3 + 2] += rgba[i + 2];
        }
    }
    const known = new Uint8Array(cols * rows);
    for (let k = 0; k < known.length; k++) {
        if (free[k] < all[k] * CELL_FREE_SHARE || !free[k]) continue;
        known[k] = 1;
        for (let c = 0; c < 3; c++) sum[k * 3 + c] /= free[k];
    }
    fillCells(sum, known, cols, rows);
    return { cols, rows, rgb: Uint8Array.from(sum, v => Math.round(v)) };
}

// Colours of a box given in shares of the frame, on a grid about as fine as the cells, with `angle` as the label is turned on screen.
function cutBackdrop(b: Backdrop, box: LabelBox, angle: number): { w: number; h: number; rgb: Float32Array } {
    const w = Math.max(2, Math.ceil(box.width * b.cols) + 1), h = Math.max(2, Math.ceil(box.height * b.rows) + 1);
    const rgb = new Float32Array(w * h * 3);
    const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
    const at = (x: number, y: number, c: number) => b.rgb[(Math.max(0, Math.min(b.rows - 1, y)) * b.cols + Math.max(0, Math.min(b.cols - 1, x))) * 3 + c];
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const dx = box.width * ((x + 0.5) / w - 0.5) * b.cols, dy = box.height * ((y + 0.5) / h - 0.5) * b.rows;
            const fx = (box.left + box.width / 2) * b.cols + dx * cos - dy * sin - 0.5, fy = (box.top + box.height / 2) * b.rows + dx * sin + dy * cos - 0.5;
            const ix = Math.floor(fx), iy = Math.floor(fy), ax = fx - ix, ay = fy - iy;
            for (let c = 0; c < 3; c++) {
                // Wider than the cells themselves, so their edges do not show.
                let v = 0;
                for (let k = -1; k <= 2; k++) {
                    const my = spread(k - ay);
                    for (let j = -1; j <= 2; j++) v += my * spread(j - ax) * at(ix + j, iy + k, c);
                }
                rgb[(y * w + x) * 3 + c] = v;
            }
        }
    }
    return { w, h, rgb };
}

const spread = (d: number): number => {
    const a = Math.abs(d);
    return a < 1 ? 2 / 3 - a * a + a * a * a / 2 : a < 2 ? (2 - a) ** 3 / 6 : 0;
};

const linear = (v: number): number => (v <= 10.3 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const lightness = (r: number, g: number, b: number): number => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
const contrast = (a: number, b: number): number => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

const READS = 4.5;
const GLASS_TONE = 0.78;
const PANEL_SPREAD = 1.4;
const SCENE_SPREAD = 2;
const PASSES = 3;
const LOST = 2.5;
const SMALL_ROWS = 2.5;
const LEAK = 52;
const SMALL_PLAY = 8;
// Text with less colour than this counts as grey.
const COLOURED = 3;
const COLOUR_READS = 3.6;
const COLOUR_GLASS_TONE = 0.7;
const COLOUR_LIFT = 10;
const COLOUR_LIFT_BARE = 12;
const COLOUR_KEPT = 0.75;
// Over a scene the glass is toned down to about this ground in any case.
const MIDDLE_GROUND = 0.18;
// How dark the ground can still get under a label: glass over a scene is toned further, bare text has its shadow.
const GROUND_FLOOR = 0.3;
// A shadow alone does not carry text that hardly differs from its ground.
const BARE_READS = 2;

const colourfulness = (c: Rgb): number => Math.hypot(toLab(c)[1], toLab(c)[2]);

function fromLab([lightness, a, b]: Rgb): Rgb {
    const l = ((lightness + 0.3963377774 * a + 0.2158037573 * b) / 100) ** 3;
    const m = ((lightness - 0.1055613458 * a - 0.0638541728 * b) / 100) ** 3;
    const s = ((lightness - 0.0894841775 * a - 1.291485548 * b) / 100) ** 3;
    return [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
}

const gamma = (v: number): number => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

// The same hue at another lightness, with as much of its colour as a screen can show there.
function atLightness(c: Rgb, to: number): Rgb {
    const [, a, b] = toLab(c);
    const shows = (share: number) => fromLab([to, a * share, b * share]).every(v => v >= -0.0005 && v <= 1.0005);
    let most = 0, over = 1;
    if (shows(1)) most = 1;
    else for (let n = 0; n < 10; n++) {
        const share = (most + over) / 2;
        if (shows(share)) most = share;
        else over = share;
    }
    return fromLab([to, a * most, b * most]).map(v => gamma(Math.max(0, Math.min(1, v)))) as Rgb;
}

// Moves a colour away from the ground until it reads. Light text stops before its colour fades to white, once it can be told from `darkest`.
function readableHue(c: Rgb, light: boolean, ground: number, darkest: number, enough: number, lift: number): Rgb {
    const from = toLab(c)[0], full = colourfulness(c);
    // Where not even white would stand out, whitening only costs the colour.
    const pays = contrast(1, darkest) >= PASSES;
    let out = c;
    for (let n = 1; contrast(lightness(...out), ground) < enough; n++) {
        const to = light ? from + n : from - 2 * n;
        if (to <= 0) return [0, 0, 0];
        if (to >= 100) break;
        const next = atLightness(c, to);
        if (light && (!pays || contrast(lightness(...out), darkest) >= PASSES) && (n > lift || colourfulness(next) < COLOUR_KEPT * full)) break;
        out = next;
    }
    return out;
}

// Lightness of the darkest and the lightest parts, leaving out a tenth at either end.
function groundRange(rgb: Float32Array): [number, number] {
    const cells: number[] = [];
    for (let i = 0; i < rgb.length; i += 3) cells.push(lightness(rgb[i], rgb[i + 1], rgb[i + 2]));
    cells.sort((a, b) => a - b);
    return [cells[Math.floor(cells.length * 0.1)], cells[Math.floor((cells.length - 1) * 0.9)]];
}

// How a label is drawn over the picture behind it.
export interface LabelSpot {
    text: string;
    accents?: string[];
    light: boolean;
    scene: number;   // 0 for one panel behind the whole label, as in menus and books, up to 1 for a busy picture
    glass: string;   // the picture behind it, blurred, or empty without a plate
}

// Grey text gives way before the glass, under light coloured text the glass goes first. null where dark text runs off its panel and only a plate helps.
export function labelSpot(look: LabelLook, backdrop: Backdrop, box: LabelBox, style: LabelStyle, angle = 0): LabelSpot | null {
    const { w, h, rgb } = cutBackdrop(backdrop, box, angle);
    const bare = style === 'none';
    let light = textIsLight(look);
    const small = box.height * backdrop.rows < SMALL_ROWS;
    if (!bare && (look.reach || (small && !light))) {
        // Cells as big as the text mix in what lies beside its panel, and what makes the text harder to read is never the panel's.
        for (let i = 0; i < rgb.length; i++) {
            const bg = look.bg[i % 3], off = rgb[i] - bg;
            // On an even ground anything else is what the letters left behind.
            const most = look.flat ? SMALL_PLAY : !small ? REACH_SAME : off > 0 === light ? SMALL_PLAY : Math.max(0, LEAK - Math.abs(off));
            rgb[i] = bg + Math.max(-most, Math.min(most, off));
        }
    }
    const [low, high] = groundRange(rgb);
    const scene = !bare && look.reach ? 0 : Math.max(0, Math.min(1, (contrast(low, high) - PANEL_SPREAD) / (SCENE_SPREAD - PANEL_SPREAD)));
    const calm = scene < 0.5;

    const { plate, text: onPlate } = solidPaint(look);
    let text: Rgb = calm && look.fg ? [...look.fg] : onPlate;
    const ownColours = light;
    // Dark letters get no glow, so where the ground is too dark for them they turn white and take the shadow.
    if (bare && !light && (look.flat || look.reach) && contrast(0, low) < LOST && contrast(0, lightness(...look.bg)) >= READS) return null;
    if (bare && !light && (contrast(0, low) < LOST || (contrast(0, low) < PASSES && contrast(1, high) > contrast(0, low)))) {
        light = true;
        text = [255, 255, 255];
    }
    const worst = light ? high : low;
    // Where the letters had to change sides, colours made for the other side would not read.
    const isColoured = (c: Rgb) => light === ownColours && colourfulness(c) >= COLOURED;
    // A colour need not stand out more than the game lets it.
    const enough = (c: Rgb) => (light && isColoured(c) ? Math.max(COLOUR_READS, Math.min(READS, contrast(lightness(...c), lightness(...look.bg)))) : READS);
    if (light && !bare && look.fg) {
        const colours = [look.fg, ...(look.accents ?? []).map(a => a.colour)].filter(isColoured).map(c => ({ ink: lightness(...c), enough: enough(c) }));
        for (let i = 0; colours.length && i < rgb.length; i += 3) {
            let tone = 1;
            while (tone > COLOUR_GLASS_TONE && colours.some(c => contrast(c.ink, lightness(rgb[i] * tone, rgb[i + 1] * tone, rgb[i + 2] * tone)) < c.enough)) tone -= 0.04;
            for (let c = 0; c < 3; c++) rgb[i + c] *= tone;
        }
    }
    const ground = groundRange(rgb)[light ? 1 : 0];
    const against = calm ? ground : light ? Math.min(ground, MIDDLE_GROUND) : Math.max(ground, MIDDLE_GROUND);
    const floor = calm && !bare ? against : against * GROUND_FLOOR;
    // Passing on this ground means BARE_READS on the real one.
    const darkest = bare ? Math.max(floor, BARE_READS * (against + 0.05) / PASSES - 0.05) : floor;
    const readable = (c: Rgb): Rgb => {
        if (isColoured(c)) return readableHue(c, light, against, darkest, enough(c), bare ? COLOUR_LIFT_BARE : COLOUR_LIFT);
        for (let n = 0; n < (calm ? 20 : 4) && contrast(lightness(...c), worst) < READS; n++) c = c.map(v => (light ? v + (255 - v) * 0.1 : v * 0.9)) as Rgb;
        return c;
    };
    const inkEnough = look.fg ? enough(look.fg) : READS;
    text = readable(look.fg && isColoured(look.fg) ? look.fg : text);
    const accents = light === ownColours ? look.accents?.map(a => css(readable(calm || isColoured(a.colour) ? a.colour : readableOn(plate, a.colour, light)))) : undefined;
    if (bare) return { text: css(text), accents, light, scene, glass: '' };

    const ink = lightness(...text);
    const towards = (v: number, k: number) => (light ? v * k : 255 - (255 - v) * k);
    for (let i = 0; i < rgb.length; i += 3) {
        let toned = [rgb[i], rgb[i + 1], rgb[i + 2]].map(v => towards(v, 1 - (1 - GLASS_TONE) * scene)) as Rgb;
        for (let n = 0; n < 24 && contrast(ink, lightness(...toned)) < (calm ? PASSES : inkEnough); n++) toned = toned.map(v => towards(v, 0.94)) as Rgb;
        rgb.set(toned, i);
    }
    return { text: css(text), accents, light, scene, glass: bitmapUrl(w, h, rgb) };
}

// A bitmap needs no canvas and no encoder, and the browser smooths it when it is stretched over the plate.
function bitmapUrl(w: number, h: number, rgb: Float32Array): string {
    const line = (w * 3 + 3) & ~3, size = 54 + line * h;
    const out = new Uint8Array(size), head = new DataView(out.buffer);
    out[0] = 0x42;
    out[1] = 0x4d;
    head.setUint32(2, size, true);
    head.setUint32(10, 54, true);
    head.setUint32(14, 40, true);
    head.setInt32(18, w, true);
    head.setInt32(22, -h, true);
    head.setUint16(26, 1, true);
    head.setUint16(28, 24, true);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            for (let c = 0; c < 3; c++) out[54 + y * line + x * 3 + 2 - c] = Math.max(0, Math.min(255, Math.round(rgb[(y * w + x) * 3 + c])));
        }
    }
    let raw = '';
    for (let i = 0; i < size; i++) raw += String.fromCharCode(out[i]);
    return `data:image/bmp;base64,${btoa(raw)}`;
}

// The highest value within r pixels of each pixel, first along the lines of length n that lie `step` apart.
function spreadMax(src: Uint8Array, n: number, lines: number, step: number, next: number, r: number): Uint8Array {
    const size = 2 * r + 1, out = new Uint8Array(src.length);
    const fromStart = new Uint8Array(n), toEnd = new Uint8Array(n);
    for (let l = 0; l < lines; l++) {
        const base = l * next;
        for (let i = 0; i < n; i++) {
            const v = src[base + i * step];
            fromStart[i] = i % size && fromStart[i - 1] > v ? fromStart[i - 1] : v;
        }
        for (let i = n - 1; i >= 0; i--) {
            const v = src[base + i * step];
            toEnd[i] = i < n - 1 && (i + 1) % size && toEnd[i + 1] > v ? toEnd[i + 1] : v;
        }
        for (let i = 0; i < n; i++) {
            const a = i - r, b = Math.min(n - 1, i + r);
            if (a < 0) out[base + i * step] = fromStart[b];
            else if (Math.floor(a / size) === Math.floor(b / size)) out[base + i * step] = toEnd[a];
            else out[base + i * step] = Math.max(toEnd[a], fromStart[b]);
        }
    }
    return out;
}

const grow = (src: Uint8Array, w: number, h: number, r: number): Uint8Array => spreadMax(spreadMax(src, w, h, 1, w, r), h, w, w, 1, r);
const inverted = (src: Uint8Array): Uint8Array => src.map(v => 255 - v);

// Pixels of weight 0 are filled from coarser and coarser averages of what is around them.
function fillHoles(rgb: Float32Array, weight: Float32Array, w: number, h: number): void {
    if (w <= 1 && h <= 1) return;
    const cw = (w + 1) >> 1, ch = (h + 1) >> 1;
    const coarse = new Float32Array(cw * ch * 3), share = new Float32Array(cw * ch);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const k = weight[y * w + x];
            if (!k) continue;
            const q = (y >> 1) * cw + (x >> 1), i = (y * w + x) * 3;
            share[q] += k;
            coarse[q * 3] += k * rgb[i];
            coarse[q * 3 + 1] += k * rgb[i + 1];
            coarse[q * 3 + 2] += k * rgb[i + 2];
        }
    }
    for (let q = 0; q < share.length; q++) {
        if (!share[q]) continue;
        for (let c = 0; c < 3; c++) coarse[q * 3 + c] /= share[q];
        share[q] = Math.min(1, share[q]);
    }
    fillHoles(coarse, share, cw, ch);
    for (let y = 0; y < h; y++) {
        const fy = Math.max(0, Math.min(ch - 1, (y - 0.5) / 2)), y0 = Math.floor(fy), y1 = Math.min(ch - 1, y0 + 1), ay = fy - y0;
        for (let x = 0; x < w; x++) {
            const i = y * w + x, k = weight[i];
            if (k >= 1) continue;
            const fx = Math.max(0, Math.min(cw - 1, (x - 0.5) / 2)), x0 = Math.floor(fx), x1 = Math.min(cw - 1, x0 + 1), ax = fx - x0;
            const a = (y0 * cw + x0) * 3, b = (y0 * cw + x1) * 3, c = (y1 * cw + x0) * 3, d = (y1 * cw + x1) * 3;
            for (let j = 0; j < 3; j++) {
                const v = (coarse[a + j] * (1 - ax) + coarse[b + j] * ax) * (1 - ay) + (coarse[c + j] * (1 - ax) + coarse[d + j] * ax) * ay;
                rgb[i * 3 + j] = rgb[i * 3 + j] * k + v * (1 - k);
            }
        }
    }
}

// The upright rect around one that is turned by `angle` degrees about its centre.
export function turnedRect(r: { left: number; top: number; right: number; bottom: number }, angle: number): { left: number; top: number; right: number; bottom: number } {
    if (!angle) return r;
    const cos = Math.abs(Math.cos(angle * Math.PI / 180)), sin = Math.abs(Math.sin(angle * Math.PI / 180));
    const w = (r.right - r.left) / 2, h = (r.bottom - r.top) / 2, x = r.left + w, y = r.top + h;
    return { left: x - w * cos - h * sin, top: y - w * sin - h * cos, right: x + w * cos + h * sin, bottom: y + w * sin + h * cos };
}

// Where a plate turned about its centre goes: what the layout moved it by from its box is moved along the slope.
export function turnedPlace(plate: LabelBox, box: LabelBox, angle: number): { left: number; top: number } {
    const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
    const growX = (box.width - plate.width) / 2, growY = (box.height - plate.height) / 2;
    const dx = plate.left - box.left - growX, dy = plate.top - box.top - growY;
    return { left: box.left + growX + dx * cos - dy * sin, top: box.top + growY + dx * sin + dy * cos };
}

const ERASE_STEP = 34;
const ERASE_CONTEXT = 8;
const GROUND_WEIGHT = 0.5;
const TIGHT_SHARE = 0.3;

// Paints over the letters in a rect with what is around them. Only those pixels are written to `out`, a frame of the same size.
export function eraseText(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number,
                          rect: { left: number; top: number; right: number; bottom: number }, lineCount: number, look: LabelLook,
                          out: Uint8ClampedArray, angle = 0): void {
    const scale = Math.max(1, frameWidth / 1280);
    const line = Math.min((rect.bottom - rect.top) / Math.max(1, lineCount), rect.right - rect.left, 72 * scale);
    const clamp = (v: number, low: number, high: number) => Math.round(Math.max(low * scale, Math.min(high * scale, v)));
    const sideways = clamp(line * 0.35, 6, 16) + ERASE_CONTEXT, upright = clamp(line * 0.15, 4, 8) + ERASE_CONTEXT;
    const around = turnedRect({ left: rect.left - sideways, top: rect.top - upright, right: rect.right + sideways, bottom: rect.bottom + upright }, angle);
    const left = Math.max(0, Math.floor(around.left)), right = Math.min(frameWidth, Math.ceil(around.right));
    const top = Math.max(0, Math.floor(around.top)), bottom = Math.min(frameHeight, Math.ceil(around.bottom));
    const w = right - left, h = bottom - top;
    const grey = new Uint8Array(w * h), ink = new Uint8Array(w * h);
    const { bg, fg } = look;
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = ((y + top) * frameWidth + left) * 4; x < w; x++, i += 4) {
            const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
            grey[y * w + x] = (r * 77 + g * 150 + b * 29) >> 8;
            if (!fg) continue;
            const toText = (r - fg[0]) ** 2 + (g - fg[1]) ** 2 + (b - fg[2]) ** 2;
            if (toText < 2025 && toText < 0.36 * ((r - bg[0]) ** 2 + (g - bg[1]) ** 2 + (b - bg[2]) ** 2)) ink[y * w + x] = 1;
        }
    }
    // A letter is a thin stroke: lighter or darker than everything a stroke's width away, whatever its colour.
    const reach = clamp(line * 0.17, 2, 14);
    const light = inverted(grow(inverted(grey), w, h, reach)), dark = grow(grey, w, h, reach);
    const withoutLight = grow(light, w, h, reach), withoutDark = inverted(grow(inverted(dark), w, h, reach));
    for (let i = 0; i < ink.length; i++) if (grey[i] - withoutLight[i] > ERASE_STEP || withoutDark[i] - grey[i] > ERASE_STEP) ink[i] = 1;
    // A line of the picture runs on past the text, while the part of a letter that sticks out of its box ends there.
    const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
    const beyond = (x: number, y: number, byX: number, byY: number) => {
        const dx = x + left + 0.5 - (rect.left + rect.right) / 2, dy = y + top + 0.5 - (rect.top + rect.bottom) / 2;
        return Math.abs(dx * cos + dy * sin) > (rect.right - rect.left) / 2 + byX || Math.abs(dy * cos - dx * sin) > (rect.bottom - rect.top) / 2 + byY;
    };
    const outside = (x: number, y: number) => beyond(x, y, 0, 0);
    const scenery: number[] = [];
    const drop = (x: number, y: number) => {
        if (x < 0 || y < 0 || x >= w || y >= h || !ink[y * w + x] || !outside(x, y)) return;
        ink[y * w + x] = 0;
        scenery.push(y * w + x);
    };
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) if (beyond(x, y, sideways - ERASE_CONTEXT, upright - ERASE_CONTEXT)) drop(x, y);
    }
    for (let n = 0; n < scenery.length; n++) {
        const k = scenery[n], x = k % w, y = (k - x) / w;
        drop(x - 1, y);
        drop(x + 1, y);
        drop(x, y - 1);
        drop(x, y + 1);
    }
    const letters = grow(ink, w, h, clamp(line / 11, 2, 5));
    // Its colour must not run into the hole either, or a dark edge of the picture smears over the paper beside it.
    const edges = new Uint8Array(w * h);
    for (const k of scenery) edges[k] = 1;
    const apart = grow(edges, w, h, clamp(line / 11, 2, 5));
    // Between tight letters on a small panel hardly a free pixel is left, so those of its colour count as well.
    const isGround = (i: number) => Math.max(Math.abs(rgba[i] - bg[0]), Math.abs(rgba[i + 1] - bg[1]), Math.abs(rgba[i + 2] - bg[2])) <= TIGHT;
    let free = 0, ground = 0, all = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = ((y + top) * frameWidth + left) * 4; x < w; x++, i += 4) {
            if (outside(x, y)) continue;
            all++;
            if (!letters[y * w + x]) free++;
            if (isGround(i)) ground++;
        }
    }
    const tight = free < all * TIGHT_SHARE && ground > all * TIGHT_SHARE;
    const rgb = new Float32Array(w * h * 3), weight = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = ((y + top) * frameWidth + left) * 4; x < w; x++, i += 4) {
            const k = y * w + x;
            weight[k] = tight && letters[k] && isGround(i) ? GROUND_WEIGHT : letters[k] || apart[k] ? 0 : 1;
            rgb[k * 3] = rgba[i];
            rgb[k * 3 + 1] = rgba[i + 1];
            rgb[k * 3 + 2] = rgba[i + 2];
        }
    }
    fillHoles(rgb, weight, w, h);
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = ((y + top) * frameWidth + left) * 4; x < w; x++, i += 4) {
            const k = y * w + x;
            if (!letters[k]) continue;
            for (let c = 0; c < 3; c++) out[i + c] = rgb[k * 3 + c];
            out[i + 3] = 255;
        }
    }
}

const DARK_GROUND = 130;
const STROKE_STEP = 60;

// The colour of strokes that stand out light from a dark ground: no dark text has those, however much of it lies on a bright one.
export function lightStrokes(rgba: Uint8ClampedArray | Uint8Array, clean: Uint8ClampedArray, frameWidth: number, frameHeight: number,
                             rect: { left: number; top: number; right: number; bottom: number }, bg: Rgb): Rgb | null {
    if (lum(bg) >= DARK_GROUND) return null;
    const strokes: { step: number; at: number }[] = [];
    let erased = 0, onDark = 0;
    for (let y = Math.max(0, Math.floor(rect.top)); y < Math.min(frameHeight, rect.bottom); y++) {
        for (let x = Math.max(0, Math.floor(rect.left)); x < Math.min(frameWidth, rect.right); x++) {
            const at = (y * frameWidth + x) * 4;
            if (!clean[at + 3]) continue;
            erased++;
            const ground = lum([clean[at], clean[at + 1], clean[at + 2]]);
            if (ground >= DARK_GROUND) continue;
            onDark++;
            const step = lum([rgba[at], rgba[at + 1], rgba[at + 2]]) - ground;
            if (step > STROKE_STEP) strokes.push({ step, at });
        }
    }
    if (erased < 60 || onDark < erased * 0.15 || strokes.length < onDark * 0.11) return null;
    // The middle of a stroke, not its blurred rim.
    const core = strokes.sort((a, b) => b.step - a.step).slice(0, Math.ceil(strokes.length / 4));
    return [0, 1, 2].map(c => core.reduce((sum, { at }) => sum + rgba[at + c], 0) / core.length) as Rgb;
}

const GROUND_STEP = 40;
const GROUND_SHARE = 0.997;

// After erasing on an even ground nothing but that ground may be left, but a font the eraser does not know leaves pieces.
export function isErased(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number,
                         rect: { left: number; top: number; right: number; bottom: number }, bg: Rgb): boolean {
    let all = 0, ground = 0;
    for (let y = Math.max(0, Math.floor(rect.top)); y < Math.min(frameHeight, rect.bottom); y++) {
        for (let x = Math.max(0, Math.floor(rect.left)); x < Math.min(frameWidth, rect.right); x++) {
            const i = (y * frameWidth + x) * 4;
            all++;
            if (Math.max(Math.abs(rgba[i] - bg[0]), Math.abs(rgba[i + 1] - bg[1]), Math.abs(rgba[i + 2] - bg[2])) <= GROUND_STEP) ground++;
        }
    }
    return ground >= all * GROUND_SHARE;
}

const FAR = 60;
const TIGHT = 18;
const REACH_SAME = 34;
const REACH_NEAR = 60;
const REACH_SHARE = 0.78;
const REACH_SKIP_MIN = 6;
const REACH_SKIP_MAX = 20;

// How far the background of the text in a rect goes on beside and under it. The capture helper does the same for live labels.
function sampleReach(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number,
                     x0: number, y0: number, x1: number, y1: number, bg: Rgb): Reach | null {
    const dist = (i: number) => Math.max(Math.abs(rgba[i] - bg[0]), Math.abs(rgba[i + 1] - bg[1]), Math.abs(rgba[i + 2] - bg[2]));
    const w = x1 - x0, h = y1 - y0;
    let near = 0, same = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0, i = (y * frameWidth + x0) * 4; x < x1; x++, i += 4) {
            const d = dist(i);
            if (d <= REACH_NEAR) near++;
            if (d <= REACH_SAME) same++;
        }
    }
    if (near * 10 < w * h * 4 || same * 100 < near * 80) return null;
    // Lines of pixels one step apart: how many come before two in a row that are not background. A letter boxed too tightly may stand within `skip`.
    const run = (x: number, y: number, sx: number, sy: number, lx: number, ly: number, len: number, limit: number, skip: number) => {
        let wall = -1;
        for (let n = 0; n < limit; n++) {
            let hits = 0;
            for (let k = 0; k < len; k++) {
                if (dist(((y + n * sy + k * ly) * frameWidth + x + n * sx + k * lx) * 4) <= REACH_SAME) hits++;
            }
            if (hits >= len * REACH_SHARE) {
                wall = -1;
                continue;
            }
            if (wall < 0) wall = n;
            if (n > wall && n >= skip) return wall;
        }
        return wall >= 0 ? wall : limit;
    };
    const skip = Math.max(REACH_SKIP_MIN, Math.min(REACH_SKIP_MAX, Math.floor(h / 2)));
    return {
        left: run(x0 - 1, y0, -1, 0, 0, 1, h, Math.min(w + 32, x0), skip),
        right: run(x1, y0, 1, 0, 0, 1, h, Math.min(w + 32, frameWidth - x1), skip),
        down: run(x0, y1, 0, 1, 1, 0, w, Math.min(2 * h, 200, frameHeight - y1), 0),
    };
}

const TEXT_NEAR = 50;
const RING_PX = 3;
const STROKE_PX = 12;
const STROKE_SHARE = 0.28;
const OUTLINE_OPEN = 0.7;
const LIGHT_TEXT_BONUS = 1.2;
const LOOK_BINS = 444;
const FILL_CORE = 0.15;
const FILL_STEP = 60;
const FILL_HELD = 0.3;

// The colour inside a thin dark outline, or null where the dark strokes are the letters themselves and the picture shows between them.
function outlinedFill(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number, x0: number, y0: number, x1: number, y1: number,
                      step: number, kind: Uint8Array, w: number, h: number, stroke: number, outline: Rgb): Rgb | null {
    const held = new Uint8Array(w * h);
    const walk = (n: number, lines: number, along: number, next: number) => {
        for (let l = 0; l < lines; l++) {
            let from = -1;
            for (let i = 0; i < n; i++) {
                if (kind[l * next + i * along] !== 1) continue;
                if (from >= 0 && i - from - 1 <= stroke) for (let j = from + 1; j < i; j++) held[l * next + j * along] = 1;
                from = i;
            }
        }
    };
    walk(w, h, 1, w);
    walk(h, w, w, 1);
    const at = (k: number) => ((y0 + Math.floor(k / w) * step) * frameWidth + x0 + (k % w) * step) * 4;
    const away = (i: number, c: Rgb) => (rgba[i] - c[0]) ** 2 + (rgba[i + 1] - c[1]) ** 2 + (rgba[i + 2] - c[2]) ** 2;
    // The middle of a thin stroke is furthest from its outline, the rest is blurred into it.
    const bins = new Uint32Array(LOOK_BINS);
    let total = 0;
    for (let k = 0; k < held.length; k++) {
        if (!held[k]) continue;
        bins[Math.min(LOOK_BINS - 1, Math.floor(Math.sqrt(away(at(k), outline))))]++;
        total++;
    }
    if (!total) return null;
    let cut = LOOK_BINS - 1;
    for (let seen = bins[cut]; cut > 0 && seen < total * FILL_CORE; seen += bins[cut]) cut--;
    const fill: Rgb = [0, 0, 0];
    let n = 0;
    for (let k = 0; k < held.length; k++) {
        if (!held[k] || Math.floor(Math.sqrt(away(at(k), outline))) < cut) continue;
        n++;
        for (let c = 0; c < 3; c++) fill[c] += rgba[at(k) + c];
    }
    for (let c = 0; c < 3; c++) fill[c] /= Math.max(1, n);
    if (lum(fill) - lum(outline) <= FILL_STEP) return null;
    let alike = 0, within = 0, around = 0, ring = 0;
    for (let k = 0; k < held.length; k++) {
        if (away(at(k), fill) >= TEXT_NEAR * TEXT_NEAR) continue;
        alike++;
        within += held[k];
    }
    for (let y = Math.max(0, y0 - RING_PX); y < Math.min(frameHeight, y1 + RING_PX); y++) {
        for (let x = Math.max(0, x0 - RING_PX); x < Math.min(frameWidth, x1 + RING_PX); x++) {
            if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
            if (away((y * frameWidth + x) * 4, fill) < TEXT_NEAR * TEXT_NEAR) around++;
            ring++;
        }
    }
    const inside = alike / held.length, outside = around / Math.max(1, ring);
    return inside >= 0.02 && outside < 0.5 * inside && within >= FILL_HELD * alike ? fill : null;
}

// Light or dark text: scenery goes on around the rect and comes in blots, letters stay inside and are thin. The capture helper does the same.
function textColour(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number,
                    x0: number, y0: number, x1: number, y1: number, step: number, colour: [Rgb, Rgb], weight: number[]): Rgb {
    const [light, dark] = colour;
    const kindAt = (i: number): 0 | 1 | 2 => {
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        const toLight = (r - light[0]) ** 2 + (g - light[1]) ** 2 + (b - light[2]) ** 2;
        const toDark = (r - dark[0]) ** 2 + (g - dark[1]) ** 2 + (b - dark[2]) ** 2;
        return Math.min(toLight, toDark) >= TEXT_NEAR * TEXT_NEAR ? 2 : toLight <= toDark ? 0 : 1;
    };
    const w = Math.ceil((x1 - x0) / step), h = Math.ceil((y1 - y0) / step);
    const kind = new Uint8Array(w * h), across = new Uint16Array(w * h);
    // `open` counts run ends that meet the picture: an outline has them, the letter inside it does not.
    const runs = [0, 0], open = [0, 0];
    for (let y = 0; y < h; y++) {
        for (let x = 0, i = ((y0 + y * step) * frameWidth + x0) * 4; x < w; x++, i += 4 * step) kind[y * w + x] = kindAt(i);
        let last = 2, gap = 0;
        for (let x = 0; x < w;) {
            const k = kind[y * w + x];
            let end = x + 1;
            while (end < w && kind[y * w + end] === k) end++;
            across.fill(end - x, y * w + x, y * w + end);
            if (k === 2) {
                gap = end - x;
            } else {
                const apart = gap * step > 2;
                if (k !== last || apart) {
                    runs[k]++;
                    if (last === 2 || apart) {
                        open[k]++;
                        if (last !== 2) open[last]++;
                    }
                }
                last = k;
                gap = 0;
            }
            x = end;
        }
        if (last !== 2 && gap * step > 2) open[last]++;
    }
    const stroke = Math.max(3, Math.min(STROKE_PX * Math.max(1, frameWidth / 1280), (y1 - y0) * STROKE_SHARE)) / step;
    const count = [0, 0], thin = [0, 0];
    for (let x = 0; x < w; x++) {
        for (let y = 0; y < h;) {
            const k = kind[y * w + x];
            let end = y + 1;
            while (end < h && kind[end * w + x] === k) end++;
            if (k !== 2) {
                for (let n = y; n < end; n++) if (Math.min(across[n * w + x], end - y) <= stroke) thin[k]++;
                count[k] += end - y;
            }
            y = end;
        }
    }
    const around = [0, 0];
    let ring = 0;
    for (let y = Math.max(0, y0 - RING_PX); y < Math.min(frameHeight, y1 + RING_PX); y++) {
        for (let x = Math.max(0, x0 - RING_PX); x < Math.min(frameWidth, x1 + RING_PX); x++) {
            if (x === x0 && y >= y0 && y < y1) x = x1;
            if (x >= Math.min(frameWidth, x1 + RING_PX)) break;
            const k = kindAt((y * frameWidth + x) * 4);
            if (k !== 2) around[k]++;
            ring++;
        }
    }
    const inside = count.map(n => n / (w * h)), outside = around.map(n => n / Math.max(1, ring));
    const meets = open.map((n, k) => n / Math.max(1, runs[k]));
    const outlined = inside[1] >= 0.03 && outside[1] < 0.5 * inside[1] && inside[1] > 0.6 * inside[0] && meets[0] < OUTLINE_OPEN * meets[1];
    if (outlined) return light;
    const score = [0, 1].map(k => weight[k] * Math.max(0.02, inside[k] - 0.5 * outside[k]) / (inside[k] + 0.02) * (thin[k] / Math.max(1, count[k]) + 0.1));
    if (score[0] * LIGHT_TEXT_BONUS >= score[1]) return light;
    const fill = inside[1] >= 0.03 && outside[1] < 0.5 * inside[1]
        ? outlinedFill(rgba, frameWidth, frameHeight, x0, y0, x1, y1, step, kind, w, h, stroke, dark) : null;
    return fill ?? dark;
}

// Background and text colour inside a rect of an RGBA frame.
export function sampleLook(rgba: Uint8ClampedArray | Uint8Array, frameWidth: number, frameHeight: number,
                           rect: { left: number; top: number; right: number; bottom: number }): LabelLook | null {
    const x0 = Math.max(0, Math.floor(rect.left)), y0 = Math.max(0, Math.floor(rect.top));
    const x1 = Math.min(frameWidth, Math.ceil(rect.right)), y1 = Math.min(frameHeight, Math.ceil(rect.bottom));
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    const step = (x1 - x0) * (y1 - y0) > 200000 ? 2 : 1;

    const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    let total = 0;
    for (let y = y0; y < y1; y += step) {
        for (let x = x0, i = (y * frameWidth + x0) * 4; x < x1; x += step, i += 4 * step) {
            hist[0][rgba[i]]++;
            hist[1][rgba[i + 1]]++;
            hist[2][rgba[i + 2]]++;
            total++;
        }
    }
    const median = (h: Uint32Array) => {
        let seen = 0;
        for (let v = 0; v < 256; v++) {
            seen += h[v];
            if (seen * 2 >= total) return v;
        }
        return 255;
    };
    const bg: Rgb = [median(hist[0]), median(hist[1]), median(hist[2])];
    const bgLum = lum(bg);

    const MAXD = LOOK_BINS;
    const dist = [new Uint32Array(MAXD), new Uint32Array(MAXD)];
    const far = [0, 0];
    let near = 0, tight = 0;
    for (let y = y0; y < y1; y += step) {
        for (let x = x0, i = (y * frameWidth + x0) * 4; x < x1; x += step, i += 4 * step) {
            const dr = rgba[i] - bg[0], dg = rgba[i + 1] - bg[1], db = rgba[i + 2] - bg[2];
            const d = Math.min(MAXD - 1, Math.floor(Math.sqrt(dr * dr + dg * dg + db * db)));
            const side = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2] >= bgLum ? 0 : 1;
            dist[side][d]++;
            if (d > FAR) far[side]++;
            else near++;
            if (d <= TIGHT) tight++;
        }
    }
    const flat = near * 10 >= total * 4 && tight * 100 >= near * 85;

    const want = Math.max(3, Math.floor(total * 6 / 100));
    const cut = [0, 0];
    for (let side = 0; side < 2; side++) {
        let seen = 0, d = MAXD - 1;
        for (; d > 0; d--) {
            seen += dist[side][d];
            if (seen >= want) break;
        }
        cut[side] = d;
    }
    const sum = [[0, 0, 0], [0, 0, 0]];
    const dsum = [0, 0], count = [0, 0];
    for (let y = y0; y < y1; y += step) {
        for (let x = x0, i = (y * frameWidth + x0) * 4; x < x1; x += step, i += 4 * step) {
            const dr = rgba[i] - bg[0], dg = rgba[i + 1] - bg[1], db = rgba[i + 2] - bg[2];
            const d = Math.floor(Math.sqrt(dr * dr + dg * dg + db * db));
            const side = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2] >= bgLum ? 0 : 1;
            if (d < cut[side]) continue;
            sum[side][0] += rgba[i];
            sum[side][1] += rgba[i + 1];
            sum[side][2] += rgba[i + 2];
            dsum[side] += d;
            count[side]++;
        }
    }
    const score = [0, 1].map(s => (count[s] && far[s] ? dsum[s] / count[s] * Math.sqrt(far[s]) : -1));
    const reach = sampleReach(rgba, frameWidth, frameHeight, x0, y0, x1, y1, bg);
    if (score[0] < 0 && score[1] < 0) return { bg, fg: null, flat, reach };
    const mean = (s: number): Rgb => [sum[s][0] / count[s], sum[s][1] / count[s], sum[s][2] / count[s]];
    const fg = score[1] < 0 ? mean(0) : score[0] < 0 ? mean(1)
        : textColour(rgba, frameWidth, frameHeight, x0, y0, x1, y1, step, [mean(0), mean(1)], score);
    return { bg, fg, flat, reach };
}
