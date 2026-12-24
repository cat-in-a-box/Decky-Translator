import { call } from "@decky/api";
import { logger } from "./Logger";
import { hexRgb, rowInk, wordsToMark } from "./LabelLook";
import type { Ink } from "./LabelLook";
import { latinRowBesideNative } from "./LiveLabels";
import { takenOff, wholeRegion } from "./Beside";
import type { Beside } from "./Beside";

export interface ErrorResponse {
    error: string;
    message: string;
}

export class NetworkError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'NetworkError';
    }
}

export class ApiKeyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ApiKeyError';
    }
}

export class RateLimitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RateLimitError';
    }
}

export class ModelNotAvailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ModelNotAvailableError';
    }
}

function isErrorResponse(value: unknown): value is ErrorResponse {
    return typeof value === 'object' && value !== null && 'error' in value && 'message' in value;
}

// Bounds of one row's letters in image px, counted from the corner of the region's rect. The foot is the baseline, or the lowest ink in scripts without one.
export interface RowLetters {
    text: string;
    left: number;
    top: number;
    right: number;
    foot: number;
    ink: number;  // how much the letters cover, in squares of their height, 0 when the bounds are only an estimate
    stroke?: number;  // how thick their lines are, in heights
    free?: number;  // empty ground above and below them, in heights
}

export interface TextRegion {
    text: string;
    rect: {
        left: number;
        top: number;
        right: number;
        bottom: number;
    };
    isDialog: boolean;
    confidence?: number;
    textColor?: string;
    bgColor?: number[];  // [R, G, B] average background color from screenshot
    fontSize?: number;
    textDensity?: number;
    textContext?: string;
    lineNumber?: number;
    indent?: number;
    typographyType?: string;
    alignment?: 'left' | 'center' | 'right';  // the edge the rows of this text share
    translatedText?: string;  // Pre-translated text from combined OCR+translation providers
    lineCount?: number;  // screen lines the text took
    lineHeight?: number;  // height of one of those lines in image px
    angle?: number;  // degrees clockwise the text is turned around the centre of rect
    tilts?: number[];  // the angles the last live reads gave
    uprightHeight?: number;  // height of the upright box around a tilted line
    block?: number;  // the OCR's own text block: lines with the same number belong together
    rubyRoom?: number;  // height the reading aids over this row took
    before?: Beside;  // what the game draws left of the text
    after?: Beside;
    inks?: Ink[][];  // the words of each row by the colours they are written in
    letters?: RowLetters[];  // one per row, only when every row could be measured
    marks?: string[];  // words in a colour of their own that the translator is asked to point out
    inkWords?: Record<string, string[]>;  // what they became in the translation, one for each time they stand in the text
    joined?: boolean;  // holds a count that was read apart, because its translation does
}

export function regionLineCount(region: TextRegion): number {
    return Math.max(1, region.lineCount ?? 1);
}

// Rows of a paragraph box are about a third of a row apart.
export function regionLineHeight(region: TextRegion): number {
    if (region.lineHeight) return region.lineHeight;
    const rows = regionLineCount(region);
    return (region.rect.bottom - region.rect.top) / (rows + (rows - 1) * 0.35);
}

// Union-Find with path compression and union by rank.
// Enables transitive merging: if A merges with B and B with C,
// all three end up in the same group regardless of check order.
class UnionFind {
    private parent: number[];
    private rank: number[];

    constructor(n: number) {
        this.parent = Array.from({ length: n }, (_, i) => i);
        this.rank = new Array(n).fill(0);
    }

    find(x: number): number {
        while (this.parent[x] !== x) {
            this.parent[x] = this.parent[this.parent[x]];
            x = this.parent[x];
        }
        return x;
    }

    union(x: number, y: number): void {
        const px = this.find(x), py = this.find(y);
        if (px === py) return;
        if (this.rank[px] < this.rank[py]) {
            this.parent[px] = py;
        } else if (this.rank[px] > this.rank[py]) {
            this.parent[py] = px;
        } else {
            this.parent[py] = px;
            this.rank[px]++;
        }
    }

    getGroups(): Map<number, number[]> {
        const groups = new Map<number, number[]>();
        for (let i = 0; i < this.parent.length; i++) {
            const root = this.find(i);
            if (!groups.has(root)) groups.set(root, []);
            groups.get(root)!.push(i);
        }
        return groups;
    }
}

const HAN = /\p{Script=Han}/u;
const RUBY = /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\u30FC\s]+$/u;

const SENTENCE_MARKS = /(?<!\d)[.!?](?!\d)|[\u2026\u3001\u3002\uFF01\uFF1F\uFF65\u300C\u300D\u300E\u300F\u00AB\u00BB\u201C\u201D]/u;
const UNSPACED_SCRIPTS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

// Short rows with no sentence marks are more often a stack of separate items than one wrapped sentence.
function isRunningText(text: string): boolean {
    const t = text.trim();
    if (SENTENCE_MARKS.test(t)) return true;
    return t.split(/\s+/).length >= 3 || (UNSPACED_SCRIPTS.test(t) && [...t].length >= 8);
}

const HAS_LETTERS = /\p{L}/u;
const SENTENCE_STOP = /[.!?:;\u2026\u3002\uFF01\uFF1F\u300D\u300F\u00BB"\u201D]$/u;

// A row of running text that stops mid-sentence goes on in the row under it, which then starts with a small letter.
function sentenceRunsOn(upper: string, lower: string): boolean {
    const a = upper.trim(), first = [...lower.trim()][0] ?? '';
    if (!isRunningText(a) || SENTENCE_STOP.test(a) || !/\p{L}/u.test(first)) return false;
    // Scripts without capitals give no such sign.
    return first.toLowerCase() === first.toUpperCase() || first === first.toLowerCase();
}

// A picture set into a sentence splits its row in two. The row below starts under the left half and goes on from the right one.
function rowGoesOnBelow(a: TextRegion, b: TextRegion, rows: TextRegion[]): boolean {
    const [left, right] = a.rect.left <= b.rect.left ? [a, b] : [b, a];
    const h = left.rect.bottom - left.rect.top;
    const gap = right.rect.left - left.rect.right;
    if (SENTENCE_STOP.test(left.text.trim())) return false;
    // Without capitals there is no sign of a sentence going on, so only a gap the size of an icon counts.
    return rows.some(c => c.rect.top >= left.rect.bottom - 0.2 * h && c.rect.top - left.rect.bottom <= 1.5 * h
        && Math.abs(c.rect.left - left.rect.left) <= 0.5 * h && c.rect.right > right.rect.left + h
        && sentenceRunsOn(right.text, c.text) && (gap <= 3 * h || /\p{Ll}/u.test([...c.text.trim()][0] ?? '')));
}

const WIDE = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFF60]/;
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;

// A reading aid sits right over the Han characters it spells, while small kana over anything else is text of its own.
function hanUnder(small: TextRegion, row: TextRegion): boolean {
    const chars = [...row.text];
    const widths = chars.map(c => /\s/.test(c) ? 0.35 : WIDE.test(c) ? 1 : 0.55);
    const unit = (row.rect.right - row.rect.left) / (widths.reduce((a, b) => a + b, 0) || 1);
    let x = row.rect.left;
    return chars.some((c, i) => {
        const from = x;
        x += unit * widths[i];
        return HAN.test(c) && x > small.rect.left - unit && from < small.rect.right + unit;
    });
}

// Reading aids printed small over Han characters repeat the row under them.
function isRubyOver(small: TextRegion, row: TextRegion): boolean {
    const h = row.rect.bottom - row.rect.top;
    return small.rect.bottom - small.rect.top <= 0.6 * h
        && row.rect.top - small.rect.bottom <= 0.35 * h && row.rect.top >= (small.rect.top + small.rect.bottom) / 2
        && small.rect.left >= row.rect.left - h && small.rect.right <= row.rect.right + h
        && RUBY.test(small.text) && hanUnder(small, row);
}

// Rows that start, end or centre on one line while their other edges differ show how the game aligned the text.
function sharedEdge(rows: TextRegion[], rowHeight: number): TextRegion['alignment'] {
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    const left = spread(rows.map(r => r.rect.left)), right = spread(rows.map(r => r.rect.right));
    const centre = spread(rows.map(r => (r.rect.left + r.rect.right) / 2));
    const near = Math.max(3, 0.35 * rowHeight);
    const running = rows.some(r => isRunningText(r.text));
    // An indented first row shifts the left edge of running text by a few letters, and its full rows end on one line.
    const far = running ? 2 * rowHeight : 2 * near;
    const fits: TextRegion['alignment'][] = [];
    if (left <= near && right > 2 * near) fits.push('left');
    if (right <= near && left > far && !running) fits.push('right');
    if (centre <= near && left > far && right > far) fits.push('center');
    return fits.length === 1 ? fits[0] : undefined;
}

// Text on a slope belongs only with text on the same slope.
function tiltsApart(a: TextRegion, b: TextRegion): boolean {
    return Math.abs((a.angle ?? 0) - (b.angle ?? 0)) > 5;
}

type Point = [number, number];
const SLOPE_FROM = 3;

const middleOf = ({ rect }: TextRegion): Point => [(rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2];

function movedTo(r: TextRegion, [x, y]: Point): TextRegion {
    const [cx, cy] = middleOf(r), dx = Math.round(x - cx), dy = Math.round(y - cy);
    return { ...r, rect: { left: r.rect.left + dx, top: r.rect.top + dy, right: r.rect.right + dx, bottom: r.rect.bottom + dy } };
}

function turnedAbout([x, y]: Point, [ox, oy]: Point, angle: number): Point {
    const cos = Math.cos(angle * Math.PI / 180), sin = Math.sin(angle * Math.PI / 180);
    return [ox + (x - ox) * cos - (y - oy) * sin, oy + (x - ox) * sin + (y - oy) * cos];
}

interface Slope {
    rows: TextRegion[];
    angle: number;
}

// Rows on one slope that stand close together, with the slope most of their text has.
function findSlopes(regions: TextRegion[], medianH: number): Slope[] {
    const near = (a: TextRegion, b: TextRegion) =>
        Math.max(a.rect.left, b.rect.left) - Math.min(a.rect.right, b.rect.right) <= 3 * medianH
        && Math.max(a.rect.top, b.rect.top) - Math.min(a.rect.bottom, b.rect.bottom) <= 4 * medianH;
    const left = regions.filter(r => Math.abs(r.angle ?? 0) >= SLOPE_FROM);
    const found: Slope[] = [];
    while (left.length) {
        const rows = [left.shift()!];
        for (let i = 0; i < rows.length; i++) {
            for (let j = left.length - 1; j >= 0; j--) {
                if (!tiltsApart(rows[i], left[j]) && near(rows[i], left[j])) rows.push(left.splice(j, 1)[0]);
            }
        }
        // A short row of the same text can be read as level.
        const mates = regions.filter(r => Math.abs(r.angle ?? 0) < SLOPE_FROM && r.block !== undefined
            && rows.some(q => q.block === r.block && near(q, r) && (r.angle === undefined || !tiltsApart(q, r))));
        const widths = rows.map(r => ({ angle: r.angle!, width: r.rect.right - r.rect.left })).sort((a, b) => a.angle - b.angle);
        let rest = widths.reduce((sum, w) => sum + w.width, 0) / 2;
        const { angle } = widths.find(w => (rest -= w.width) <= 0) ?? widths[0];
        if (rows.length + mates.length > 1) found.push({ rows: [...rows, ...mates], angle });
    }
    return found;
}

const COLUMN_SCRIPTS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

// Japanese and Chinese set top to bottom come as columns far taller than wide.
function isColumn(r: TextRegion): boolean {
    const w = r.rect.right - r.rect.left, h = r.rect.bottom - r.rect.top;
    return h > 2.5 * w && !r.angle && regionLineCount(r) <= 1 && [...r.text.replace(/\s/g, '')].length >= 3 && COLUMN_SCRIPTS.test(r.text);
}

// Columns of one text stand side by side and read right to left, and a paragraph's first column starts one letter lower.
function columnGoesOn(p: TextRegion, c: TextRegion): boolean {
    const wp = p.rect.right - p.rect.left, wc = c.rect.right - c.rect.left, w = Math.max(wp, wc);
    const gap = p.rect.left - c.rect.right;
    return gap <= w && gap >= -0.3 * w && Math.abs(p.rect.top - c.rect.top) <= 2 * w && w <= 1.8 * Math.min(wp, wc);
}

// The last column of a text can be two letters short, too short to tell from a row by itself.
function isColumnEnd(r: TextRegion, columns: TextRegion[]): boolean {
    const w = r.rect.right - r.rect.left, h = r.rect.bottom - r.rect.top;
    return h > 1.2 * w && !r.angle && regionLineCount(r) <= 1 && COLUMN_SCRIPTS.test(r.text) && columns.some(c => columnGoesOn(c, r));
}

function joinColumns(columns: TextRegion[]): TextRegion[] {
    const width = (r: TextRegion) => r.rect.right - r.rect.left;
    const groups: TextRegion[][] = [];
    for (const c of [...columns].sort((a, b) => b.rect.right - a.rect.right)) {
        const open = groups.find(g => columnGoesOn(g[g.length - 1], c));
        if (open) open.push(c);
        else groups.push([c]);
    }
    return groups.map(g => {
        if (g.length === 1) return g[0];
        const widths = g.map(width).sort((a, b) => a - b);
        const known = g.filter(c => c.confidence !== undefined);
        return {
            ...g[0],
            text: g.map(c => c.text.trim()).join(''),
            translatedText: g.every(c => c.translatedText) ? g.map(c => c.translatedText).join(' ') : undefined,
            confidence: known.length ? known.reduce((sum, c) => sum + (c.confidence as number), 0) / known.length : undefined,
            rect: {
                left: Math.min(...g.map(c => c.rect.left)), top: Math.min(...g.map(c => c.rect.top)),
                right: Math.max(...g.map(c => c.rect.right)), bottom: Math.max(...g.map(c => c.rect.bottom)),
            },
            lineCount: g.length,
            lineHeight: widths[widths.length >> 1],
            alignment: 'left' as const,
            inks: joinInks(g, "horizontal"),
            letters: undefined,
        };
    });
}

// Pieces of one row make one row of colours, and a row that was not measured keeps its place.
function joinInks(regions: TextRegion[], direction: "horizontal" | "vertical"): Ink[][] | undefined {
    if (!regions.some(r => r.inks)) return undefined;
    return direction === "horizontal" ? [regions.flatMap(r => r.inks?.flat() ?? [])] : regions.flatMap(r => r.inks ?? [[]]);
}

function joinLetters(regions: TextRegion[], rect: TextRegion['rect'], direction: "horizontal" | "vertical"): RowLetters[] | undefined {
    if (!regions.every(r => r.letters?.length)) return undefined;
    const rows = regions.flatMap(r => r.letters!.map(l => {
        const dx = r.rect.left - rect.left, dy = r.rect.top - rect.top;
        return { ...l, left: l.left + dx, right: l.right + dx, top: l.top + dy, foot: l.foot + dy };
    }));
    if (direction === "vertical") return rows;
    if (regions.some(r => r.letters!.length > 1)) return undefined;
    const top = Math.min(...rows.map(r => r.top)), foot = Math.max(...rows.map(r => r.foot));
    return [{
        text: rows.map(r => r.text).join(' '),
        left: Math.min(...rows.map(r => r.left)), right: Math.max(...rows.map(r => r.right)),
        top, foot,
        ink: rows.every(r => r.ink) ? rows.reduce((sum, r) => sum + r.ink * ((r.foot - r.top) / (foot - top)) ** 2, 0) : 0,
    }];
}

// Each of two words sees the other one beside it, or both see the edge of a card or a button that stands between them.
function wallBetween(left: TextRegion, right: TextRegion, gap: number): boolean {
    const { after } = left, { before } = right;
    return !!after && !!before && after.past === undefined && before.past === undefined && after.gap + before.gap < gap;
}

const LIST_NUMBER = /^\s*\p{N}{1,2}\s*[.):-]+\s*$/u;

// How far apart two pieces of one row may stand: about a capital letter, or a letter's own step in fonts set as wide as that.
function widestSpace(a: TextRegion, b: TextRegion): number {
    const capital = (r: TextRegion) => (r.letters?.length === 1 ? r.letters[0].foot - r.letters[0].top : 0.7 * (r.rect.bottom - r.rect.top));
    const step = (r: TextRegion) => (r.rect.right - r.rect.left) / Math.max(1, [...r.text].length);
    return Math.max(Math.max(capital(a), capital(b)), 1.3 * Math.max(step(a), step(b)));
}

// Two rows that each open with an icon, the icons one under the other, are two items of a list.
function opensLikeItem(a: TextRegion, b: TextRegion): boolean {
    if (!a.before?.icon || !b.before?.icon) return false;
    const height = Math.min(a.rect.bottom - a.rect.top, b.rect.bottom - b.rect.top);
    return Math.abs(a.rect.left - a.before.gap - b.rect.left + b.before.gap) <= 0.35 * height;
}

// Names and headings begin their words with capitals, and a number under one is a value of its own.
const isProse = (text: string) => isRunningText(text) && (/\s\p{Ll}/u.test(text) || !/\p{Lu}/u.test(text));

// Counts with a unit, sums of money, coordinates, and icons that were read as letters beside a number.
const isReadout = (text: string) => /\p{N}/u.test(text) && !/\p{L}\p{M}*\p{L}/u.test(text) && !UNSPACED_SCRIPTS.test(text) && !/\p{sc=Hangul}/u.test(text);

// Captions with their value further along the row, as in lists of numbers. Such a row is an item of its own.
function valuesOf(lines: TextRegion[], medianH: number): Map<TextRegion, TextRegion> {
    const found = new Map<TextRegion, TextRegion>();
    const isValue = (r: TextRegion) => isReadout(r.text);
    for (const value of lines.filter(isValue)) {
        const height = value.rect.bottom - value.rect.top, middle = middleOf(value)[1];
        const before = lines.filter(l => l !== value && l.rect.right <= value.rect.left && Math.abs(middleOf(l)[1] - middle) < 0.4 * height);
        if (!before.length) continue;
        const caption = before.reduce((a, b) => (b.rect.right > a.rect.right ? b : a));
        if (isValue(caption) || isRunningText(caption.text) || value.rect.left - caption.rect.right > 20 * medianH) continue;
        found.set(caption, value);
    }
    return found;
}

function computeMedianHeight(regions: TextRegion[]): number {
    const heights = regions
        .map(r => r.uprightHeight ?? r.rect.bottom - r.rect.top)
        .filter(h => h > 0)
        .sort((a, b) => a - b);

    if (heights.length === 0) return 20;
    return heights[Math.floor(heights.length / 2)];
}

export class TextRecognizer {
    private confidenceThreshold: number = 0.6;
    private groupingPower: number = 0.25;
    private latinIsDecor: boolean = false;

    constructor() {
        logger.info('TextRecognizer', 'TextRecognizer initialized');
    }

    setConfidenceThreshold(threshold: number): void {
        this.confidenceThreshold = threshold;
    }

    getConfidenceThreshold(): number {
        return this.confidenceThreshold;
    }

    setGroupingPower(power: number): void {
        this.groupingPower = Math.max(0.25, Math.min(1.0, power));
        logger.debug('TextRecognizer', `Grouping power set to ${this.groupingPower}`);
    }

    getGroupingPower(): number {
        return this.groupingPower;
    }

    setLatinIsDecor(on: boolean): void {
        this.latinIsDecor = on;
    }

    // Phase 1: group OCR boxes that sit on the same horizontal line.
    // Checks: Y-center alignment, height compatibility, horizontal gap.
    // All thresholds relative to median line height -- never absolute pixels.
    private assembleLines(regions: TextRegion[], medianH: number): TextRegion[] {
        const n = regions.length;
        if (n <= 1) return [...regions];

        const uf = new UnionFind(n);

        // Sort by top edge so we can break early on large vertical gaps
        const indexed = regions.map((r, i) => ({ r, i }));
        indexed.sort((a, b) => a.r.rect.top - b.r.rect.top);

        for (let a = 0; a < n; a++) {
            for (let b = a + 1; b < n; b++) {
                const ra = indexed[a].r, rb = indexed[b].r;

                // If the top of b is way past the bottom of a, everything
                // further is even lower -- stop checking
                if (rb.rect.top - ra.rect.bottom > medianH) break;

                const yCenterA = (ra.rect.top + ra.rect.bottom) / 2;
                const yCenterB = (rb.rect.top + rb.rect.bottom) / 2;
                if (Math.abs(yCenterA - yCenterB) > 0.5 * medianH) continue;
                if (tiltsApart(ra, rb)) continue;
                // A key or a count that the game keeps stands between them.
                const [left, right] = ra.rect.left <= rb.rect.left ? [ra, rb] : [rb, ra];
                if (left.after?.text || right.before?.text) continue;

                const hA = ra.rect.bottom - ra.rect.top;
                const hB = rb.rect.bottom - rb.rect.top;
                if (hA > 0 && hB > 0 && Math.max(hA, hB) / Math.min(hA, hB) > 1.5) continue;

                // Horizontal gap: positive means space between boxes, negative means overlap
                const gap = Math.max(ra.rect.left, rb.rect.left) - Math.min(ra.rect.right, rb.rect.right);
                if (wallBetween(left, right, gap)) continue;
                // Text written without spaces uses a full-width blank between phrases, a little wider than a row is tall.
                const reach = UNSPACED_SCRIPTS.test(ra.text) && UNSPACED_SCRIPTS.test(rb.text) ? 1.3 : 1.0;
                const limit = reach > 1 || LIST_NUMBER.test(left.text) || sentenceRunsOn(left.text, right.text) ? reach * medianH : Math.min(medianH, widestSpace(ra, rb));
                if (gap > limit && !(gap <= 10 * medianH && rowGoesOnBelow(ra, rb, regions))) continue;

                uf.union(indexed[a].i, indexed[b].i);
            }
        }

        const groups = Array.from(uf.getGroups().values());
        return this.extractMergedRegions(groups, regions, "horizontal", medianH);
    }

    // Phase 2: group text lines into paragraphs.
    // Checks: vertical gap, horizontal overlap ratio, height compatibility.
    // groupingPower scales the vertical gap threshold.
    private assembleParagraphs(lines: TextRegion[], medianH: number, knownRows = false): TextRegion[] {
        const n = lines.length;
        if (n <= 1) return [...lines];

        const power = this.groupingPower;
        const uf = new UnionFind(n);

        const indexed = lines.map((l, i) => ({ l, i }));
        indexed.sort((a, b) => a.l.rect.top - b.l.rect.top);
        const proseBlocks = new Set(lines.filter(l => l.block !== undefined && isRunningText(l.text)).map(l => l.block));
        const rubyReach = Math.max(0, ...lines.map(l => l.rubyRoom ?? 0));
        const values = valuesOf(lines, medianH), listed = new Set(values.values());
        const inOneList = (a: TextRegion, b: TextRegion) => {
            const p = values.get(a)?.rect, q = values.get(b)?.rect;
            return !!p && !!q && Math.min(Math.abs(p.left - q.left), Math.abs(p.right - q.right)) < 0.6 * medianH;
        };
        // A row without letters in a text block is a counter or a clock next to the text.
        const inProse = (l: TextRegion) => l.block !== undefined && proseBlocks.has(l.block) && /\p{L}/u.test(l.text);

        for (let a = 0; a < n; a++) {
            for (let b = a + 1; b < n; b++) {
                const la = indexed[a].l, lb = indexed[b].l;

                // Early exit on large vertical distance
                const hA = la.rect.bottom - la.rect.top;
                const hB = lb.rect.bottom - lb.rect.top;
                if (lb.rect.top - la.rect.bottom > Math.max(3.0 * medianH * power, 3 * hA) + rubyReach) break;

                // Rows of running text the OCR keeps in one block are measured against each other, the screen's median row can be far smaller.
                const sameBlock = la.block === lb.block && inProse(la) && inProse(lb);
                const inkA = rowInk(la.text), inkB = rowInk(lb.text);
                const fontA = hA / inkA.span, fontB = hB / inkB.span;
                const unfilled = inkA.bottom * fontA + inkB.top * fontB;
                const runsOn = sentenceRunsOn(la.text, lb.text) && Math.max(fontA, fontB) <= 1.3 * Math.min(fontA, fontB);
                // Hand-written and wide-set text leaves more than a row between its rows. A small letter after a row with small letters is the surest sign.
                const cased = runsOn && /\p{Ll}/u.test([...lb.text.trim()][0] ?? '') && /\p{Ll}/u.test(la.text);
                // Each sign that two rows are one text lets them stand further apart.
                const reach = cased ? 1.3 : sameBlock && runsOn ? 1.0 : sameBlock || runsOn ? 0.7 : 0;
                const gapLimit = Math.max(1.5 * medianH * power, reach && reach * Math.max(fontA, fontB) + unfilled);

                // Rows with reading aids stand further apart, so an upper row with Han and no aids is not part of such text.
                const rubyRoom = la.rubyRoom ?? (HAN.test(la.text) ? 0 : lb.rubyRoom ?? 0);
                const vertGap = Math.max(0, lb.rect.top - la.rect.bottom - rubyRoom);
                if (vertGap > gapLimit) continue;
                // A bare number over or under a caption is a value the game shows, not a row of its text.
                if ((!HAS_LETTERS.test(la.text) && !isProse(lb.text)) || (!HAS_LETTERS.test(lb.text) && !isProse(la.text))) continue;
                // A row that opens with an icon or a count is an item of its own, and one that closes with it has ended.
                if (lb.before?.text || la.after?.text || listed.has(la) || listed.has(lb) || inOneList(la, lb)) continue;
                if (!runsOn && opensLikeItem(la, lb) || indexed.slice(a + 1, b).some(({ l }) => opensLikeItem(la, l) && !sentenceRunsOn(la.text, l.text))) continue;
                if (tiltsApart(la, lb)) continue;
                // A logo row over a native caption would be drawn again as text, and read differently at every pass.
                if (this.latinIsDecor && !runsOn && latinRowBesideNative(la.text, lb.text)) continue;

                // Horizontal overlap ratio -- how much do the two lines share horizontally?
                const overlapLeft = Math.max(la.rect.left, lb.rect.left);
                const overlapRight = Math.min(la.rect.right, lb.rect.right);
                const overlapWidth = Math.max(0, overlapRight - overlapLeft);
                const widthA = la.rect.right - la.rect.left;
                const widthB = lb.rect.right - lb.rect.left;
                const minWidth = Math.min(widthA, widthB);

                if (minWidth > 0 && overlapWidth / minWidth < 0.3) continue;

                // Height ratio (font size similarity).
                // For multi-line regions (e.g. OCR returned a block spanning
                // multiple visual lines), normalize by estimated line count
                // so the comparison reflects per-line font size, not total height.
                const estLinesA = knownRows ? regionLineCount(la) : Math.max(1, Math.round(hA / medianH));
                const estLinesB = knownRows ? regionLineCount(lb) : Math.max(1, Math.round(hB / medianH));
                const lineHA = sameBlock ? hA : hA / estLinesA;
                const lineHB = sameBlock ? hB : hB / estLinesB;
                const apart = (p: number, q: number) => p <= 0 || q <= 0 ? 1 : Math.max(p, q) / Math.min(p, q);
                // Rows of one font differ in height by which letters they hold, so the heights are compared with that taken out as well.
                if (Math.min(apart(lineHA, lineHB), apart(lineHA / inkA.span, lineHB / inkB.span)) > 1.4) continue;

                // Alignment check: reject pairs whose left edges, right edges,
                // AND horizontal centers are all far apart.  This allows
                // left-aligned, right-aligned, and center-aligned text to merge
                // while still separating unrelated UI elements.
                const leftEdgeDist = Math.abs(la.rect.left - lb.rect.left);
                const rightEdgeDist = Math.abs(la.rect.right - lb.rect.right);
                const centerA = (la.rect.left + la.rect.right) / 2;
                const centerB = (lb.rect.left + lb.rect.right) / 2;
                const centerDist = Math.abs(centerA - centerB);
                const edgeThresh = 2.0 * medianH;
                const centerThresh = 1.0 * medianH;
                // An indented row of the same block starts anywhere under the row above it.
                const inside = sameBlock && minWidth > 0 && overlapWidth >= 0.8 * minWidth;
                if (!inside && leftEdgeDist > edgeThresh && rightEdgeDist > edgeThresh && centerDist > centerThresh) continue;

                // Width ratio: a very narrow line next to a wide one is probably
                // a stray label, not a continuation. Skip this check for the
                // shorter of two lines when it could be a paragraph's last line
                // (i.e. when it's the lower one)
                const maxWidth = Math.max(widthA, widthB);
                if (maxWidth > 0) {
                    const widthRatio = minWidth / maxWidth;
                    // If the narrow line is the upper one, it's unlikely a paragraph tail
                    const narrowIsUpper = (widthA < widthB && la.rect.top < lb.rect.top) ||
                                          (widthB < widthA && lb.rect.top < la.rect.top);
                    if (widthRatio < 0.15 && narrowIsUpper) continue;
                }

                // Background color: different background = different UI element.
                // Uses simple RGB distance. Threshold of 60 catches obvious
                // differences (dark vs light, blue vs gray) while allowing
                // minor shading variation within the same panel.
                if (la.bgColor && lb.bgColor) {
                    const dr = la.bgColor[0] - lb.bgColor[0];
                    const dg = la.bgColor[1] - lb.bgColor[1];
                    const db = la.bgColor[2] - lb.bgColor[2];
                    const colorDist = Math.sqrt(dr * dr + dg * dg + db * db);
                    if (colorDist > 60) continue;
                }

                uf.union(indexed[a].i, indexed[b].i);
            }
        }

        const groups = Array.from(uf.getGroups().values());
        const refined = this.splitOvermerged(groups, lines, medianH);
        logger.debug('TextRecognizer', `Auto-glue: Split pass refined ${groups.length} groups into ${refined.length} groups`);
        return this.extractMergedRegions(refined, lines, "vertical", medianH);
    }

    // Post-merge split pass: break apart over-merged groups by checking
    // for internal gap inconsistencies and separator lines.
    private splitOvermerged(groups: number[][], lines: TextRegion[], medianH: number): number[][] {
        const result: number[][] = [];

        for (const group of groups) {
            // Groups of 1-2 lines can't have internal inconsistencies
            if (group.length <= 2) {
                result.push(group);
                continue;
            }

            // Sort constituent lines top-to-bottom
            const sorted = [...group].sort((a, b) => {
                const yA = (lines[a].rect.top + lines[a].rect.bottom) / 2;
                const yB = (lines[b].rect.top + lines[b].rect.bottom) / 2;
                return yA - yB;
            });

            // Compute vertical gaps between consecutive lines
            const gaps: number[] = [];
            for (let i = 0; i < sorted.length - 1; i++) {
                gaps.push(Math.max(0, lines[sorted[i + 1]].rect.top - lines[sorted[i]].rect.bottom));
            }

            const sortedGaps = [...gaps].sort((a, b) => a - b);
            const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)];

            // Find indices after which to split (between sorted[i] and sorted[i+1])
            const splitAfter = new Set<number>();

            for (let i = 0; i < gaps.length; i++) {
                // Gap inconsistency: this gap is much larger than the group's typical gap,
                // and large enough to not just be bounding box jitter
                if (medianGap > 0 && gaps[i] > 2.5 * medianGap && gaps[i] > 0.8 * medianH) {
                    splitAfter.add(i);
                }
                // When lines nearly overlap (medianGap ~ 0), any real gap stands out
                if (medianGap <= 1 && gaps[i] > 1.2 * medianH) {
                    splitAfter.add(i);
                }

                // Separator line: text is just dashes, equals, underscores, etc.
                const text = lines[sorted[i]].text.trim();
                if (/^[-=_*~.]{3,}$/.test(text)) {
                    if (i > 0) splitAfter.add(i - 1);
                    splitAfter.add(i);
                }
                if (i + 1 < sorted.length) {
                    const nextText = lines[sorted[i + 1]].text.trim();
                    if (/^[-=_*~.]{3,}$/.test(nextText)) {
                        splitAfter.add(i);
                    }
                }
            }

            if (splitAfter.size === 0) {
                result.push(sorted);
                continue;
            }

            // Build sub-groups at split points
            let subGroup: number[] = [];
            for (let i = 0; i < sorted.length; i++) {
                subGroup.push(sorted[i]);
                if (splitAfter.has(i)) {
                    if (subGroup.length > 0) result.push(subGroup);
                    subGroup = [];
                }
            }
            if (subGroup.length > 0) result.push(subGroup);
        }

        return result;
    }

    // Extract connected components from Union-Find, merge text and bounding boxes.
    private extractMergedRegions(
        groups: number[][],
        regions: TextRegion[],
        direction: "horizontal" | "vertical",
        medianH: number
    ): TextRegion[] {
        const merged: TextRegion[] = [];

        for (const indices of groups) {
            if (indices.length === 1) {
                merged.push({ ...regions[indices[0]] });
                continue;
            }

            // Sort in reading order: along the row for horizontal, top-to-bottom for vertical
            const group = indices.map(i => regions[i]);
            const rtl = group.filter(r => RTL.test(r.text)).length * 2 > group.length;
            const sorted = group
                .sort((a, b) => {
                    if (direction === "horizontal") return rtl ? b.rect.right - a.rect.right : a.rect.left - b.rect.left;
                    const yCenterA = (a.rect.top + a.rect.bottom) / 2;
                    const yCenterB = (b.rect.top + b.rect.bottom) / 2;
                    return yCenterA - yCenterB;
                });

            if (direction === "vertical") {
                // Rows that start under the key of the first one leave it no place of its own, so it goes back into the text.
                const end = sorted.length - 1;
                const first = takenOff(sorted[0], 'before'), last = takenOff(sorted[end], 'after');
                const left = Math.min(...sorted.map(r => r.rect.left)), right = Math.max(...sorted.map(r => r.rect.right));
                if (first && left < sorted[0].rect.left - Math.max(1, first.gap)) sorted[0] = wholeRegion(sorted[0]);
                if (last && right > sorted[end].rect.right + Math.max(1, last.gap)) sorted[end] = wholeRegion(sorted[end]);
            }

            let combinedText = sorted[0].text;
            let combinedTranslatedText = sorted[0].translatedText ?? null;
            let combinedRect = { ...sorted[0].rect };
            let isDialog = sorted[0].isDialog;
            let confidenceSum = sorted[0].confidence ?? 0;
            let confidenceCount = sorted[0].confidence !== undefined ? 1 : 0;
            let lineCount = regionLineCount(sorted[0]);
            const lineHeights = [regionLineHeight(sorted[0])];
            // Accumulate bgColor for averaging
            let colorR = 0, colorG = 0, colorB = 0, colorCount = 0;
            if (sorted[0].bgColor) {
                colorR += sorted[0].bgColor[0];
                colorG += sorted[0].bgColor[1];
                colorB += sorted[0].bgColor[2];
                colorCount++;
            }

            for (let i = 1; i < sorted.length; i++) {
                const region = sorted[i];
                const separator = direction === "horizontal"
                    ? this.getHorizontalSpacing(sorted[i - 1], region, medianH)
                    : "\n";

                combinedText += separator + region.text;
                if (combinedTranslatedText !== null && region.translatedText) {
                    combinedTranslatedText += separator + region.translatedText;
                }

                combinedRect = {
                    left: Math.min(combinedRect.left, region.rect.left),
                    top: Math.min(combinedRect.top, region.rect.top),
                    right: Math.max(combinedRect.right, region.rect.right),
                    bottom: Math.max(combinedRect.bottom, region.rect.bottom),
                };

                isDialog = isDialog || region.isDialog;
                if (region.confidence !== undefined) {
                    confidenceSum += region.confidence;
                    confidenceCount++;
                }
                lineCount = direction === "horizontal"
                    ? Math.max(lineCount, regionLineCount(region))
                    : lineCount + regionLineCount(region);
                lineHeights.push(regionLineHeight(region));
                if (region.bgColor) {
                    colorR += region.bgColor[0];
                    colorG += region.bgColor[1];
                    colorB += region.bgColor[2];
                    colorCount++;
                }
            }

            lineHeights.sort((a, b) => a - b);
            const tilt = sorted.reduce((sum, r) => sum + (r.angle ?? 0), 0) / sorted.length;
            const block = sorted.every(r => r.block === sorted[0].block) ? sorted[0].block : undefined;
            const result: TextRegion = {
                text: combinedText,
                rect: combinedRect,
                isDialog,
                lineCount,
                lineHeight: direction === "horizontal"
                    ? lineHeights[lineHeights.length - 1]
                    : lineHeights[lineHeights.length >> 1],
            };
            if (combinedTranslatedText !== null) {
                result.translatedText = combinedTranslatedText;
            }
            for (const side of ['before', 'after'] as const) {
                const inset = (r: TextRegion) => side === 'before' ? r.rect.left - combinedRect.left : combinedRect.right - r.rect.right;
                const things = sorted.filter(r => r[side]).map(r => ({ ...r[side]!, gap: r[side]!.gap - inset(r), ...(r[side]!.past ? { past: r[side]!.past! - inset(r) } : {}) }));
                const read = things.find(t => t.text);
                const walls = things.filter(t => t === read || t.gap >= 1), gap = Math.min(...walls.map(t => t.gap));
                if (read || gap < Infinity) result[side] = { ...read, gap: Math.max(0, gap) };
                const past = Math.min(...walls.map(t => (t.past === undefined ? t.gap : t.past ?? Infinity)));
                if (!read && past > gap + 1) result[side]!.past = past < Infinity ? past : null;
            }
            const inks = joinInks(sorted, direction);
            if (inks) result.inks = inks;
            const letters = joinLetters(sorted, combinedRect, direction);
            if (letters) result.letters = letters;
            const rubyRoom = Math.max(...sorted.map(r => r.rubyRoom ?? 0));
            if (rubyRoom) result.rubyRoom = rubyRoom;
            if (tilt) result.angle = tilt;
            if (block !== undefined) result.block = block;
            const edge = direction === "vertical" && !tilt ? sharedEdge(sorted, result.lineHeight ?? medianH) : undefined;
            if (edge) result.alignment = edge;
            if (confidenceCount > 0) {
                result.confidence = confidenceSum / confidenceCount;
            }
            if (colorCount > 0) {
                result.bgColor = [
                    Math.round(colorR / colorCount),
                    Math.round(colorG / colorCount),
                    Math.round(colorB / colorCount)
                ];
            }
            merged.push(result);
        }

        return merged;
    }

    // Spacing for horizontal (same-line) merging
    private getHorizontalSpacing(a: TextRegion, b: TextRegion, medianH: number): string {
        // No space before closing punctuation
        if (/^[.,!?:;)\]"'\u3002\u3001\uFF09\u300D\u300F\u3011\u3009\u300B)]/.test(b.text)) {
            return "";
        }
        // No space after opening punctuation
        if (/[(\["'\uFF08\u300C\u300E\u3010\u3008\u300A(]\s*$/.test(a.text)) {
            return "";
        }

        const cjkPattern = /[\u3000-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
        if (cjkPattern.test(a.text.slice(-1)) || cjkPattern.test(b.text.charAt(0))) {
            return "";
        }

        return " ";
    }

    // Post-merge dialog detection on complete text blocks
    private detectDialog(region: TextRegion): boolean {
        if (region.isDialog) return true;

        const text = region.text;
        let score = 0;

        if (/"[^"]+"/g.test(text) || /[\u00AB\u00BB]/g.test(text)) score += 2;

        const excl = (text.match(/!/g) || []).length;
        const quest = (text.match(/\?/g) || []).length;
        score += (excl + quest) * 0.5;

        if (/[A-Z][^.!?]+[.!?]\s*"/.test(text) || /"[^"]+"\s*[A-Z][^.!?]+[.!?]/.test(text)) {
            score += 2;
        }

        score += Math.min(2, text.length / 50);
        if (text.includes('\n')) score += 1.5;

        return score >= 3;
    }

    // Resolve overlapping rects in the final region list.
    // Merged paragraphs can have union rects that extend into neighbors.
    // For each overlapping pair: absorb the smaller if mostly contained,
    // otherwise trim the smaller region's rect at the overlapping edge.
    private resolveOverlaps(regions: TextRegion[]): TextRegion[] {
        if (regions.length <= 1) return regions;

        // Work on copies so we can mutate rects
        const result = regions.map(r => ({ ...r, rect: { ...r.rect } }));

        // Sort by area descending so larger (merged) regions take priority
        const byArea = result
            .map((r, i) => ({ i, area: (r.rect.right - r.rect.left) * (r.rect.bottom - r.rect.top) }))
            .sort((a, b) => b.area - a.area);

        const removed = new Set<number>();

        for (let ai = 0; ai < byArea.length; ai++) {
            const idxA = byArea[ai].i;
            if (removed.has(idxA)) continue;
            const a = result[idxA].rect;

            for (let bi = ai + 1; bi < byArea.length; bi++) {
                const idxB = byArea[bi].i;
                if (removed.has(idxB)) continue;
                const b = result[idxB].rect;

                // Check overlap
                const oLeft = Math.max(a.left, b.left);
                const oTop = Math.max(a.top, b.top);
                const oRight = Math.min(a.right, b.right);
                const oBottom = Math.min(a.bottom, b.bottom);

                if (oLeft >= oRight || oTop >= oBottom) continue;

                const overlapArea = (oRight - oLeft) * (oBottom - oTop);
                const bArea = (b.right - b.left) * (b.bottom - b.top);

                // If b is mostly inside a, absorb it
                if (bArea > 0 && overlapArea / bArea > 0.5) {
                    removed.add(idxB);
                    continue;
                }

                // Partial overlap: trim b at the edge that loses the least area
                const bW = b.right - b.left;
                const bH = b.bottom - b.top;
                const oW = oRight - oLeft;
                const oH = oBottom - oTop;

                // For each possible trim, how much of b's area is lost?
                // Only consider trims where the overlap is actually on that edge
                const candidates: { edge: string; loss: number }[] = [];

                // Trim b's left edge rightward (overlap is on b's left side)
                if (oLeft === b.left || oLeft - b.left < oW) {
                    candidates.push({ edge: 'left', loss: oW * bH });
                }
                // Trim b's right edge leftward (overlap is on b's right side)
                if (oRight === b.right || b.right - oRight < oW) {
                    candidates.push({ edge: 'right', loss: oW * bH });
                }
                // Trim b's top edge downward
                if (oTop === b.top || oTop - b.top < oH) {
                    candidates.push({ edge: 'top', loss: bW * oH });
                }
                // Trim b's bottom edge upward
                if (oBottom === b.bottom || b.bottom - oBottom < oH) {
                    candidates.push({ edge: 'bottom', loss: bW * oH });
                }

                if (candidates.length === 0) {
                    removed.add(idxB);
                    continue;
                }

                // Pick the trim with least area loss
                candidates.sort((x, y) => x.loss - y.loss);
                switch (candidates[0].edge) {
                    case 'left': b.left = oRight; break;
                    case 'right': b.right = oLeft; break;
                    case 'top': b.top = oBottom; break;
                    case 'bottom': b.bottom = oTop; break;
                }

                // If trimmed to nothing useful, remove it
                if (b.right - b.left < 5 || b.bottom - b.top < 5) {
                    removed.add(idxB);
                }
            }
        }

        return result.filter((_, i) => !removed.has(i));
    }

    // Rows on a slope are laid level around one point, put together like any others and turned back.
    private assembleSlope({ rows, angle }: Slope, medianH: number): TextRegion[] {
        const about = middleOf(rows[0]);
        const level = rows.map(r => ({ ...movedTo(r, turnedAbout(middleOf(r), about, -angle)), angle: undefined }));
        const knownRows = rows.some(r => regionLineCount(r) > 1);
        return this.assembleParagraphs(this.assembleLines(level, medianH), medianH, knownRows).map(p => {
            const alone = level.findIndex(r => r.text === p.text && r.rect.left === p.rect.left && r.rect.top === p.rect.top);
            return alone >= 0 ? rows[alone] : { ...movedTo(p, turnedAbout(middleOf(p), about, angle)), angle };
        });
    }

    applyAutoGlue(regions: TextRegion[]): TextRegion[] {
        if (!regions || regions.length <= 1) return regions;

        logger.debug('TextRecognizer', `Auto-glue: Processing ${regions.length} regions`);

        const ruby = new Set<TextRegion>();
        for (const small of regions) {
            const row = regions.find(r => !isColumn(r) && isRubyOver(small, r));
            if (!row) continue;
            ruby.add(small);
            row.rubyRoom = Math.max(row.rubyRoom ?? 0, row.rect.top - small.rect.top);
        }
        const tall = regions.filter(isColumn);
        const columns = new Set([...tall, ...regions.filter(r => isColumnEnd(r, tall))]);
        regions = regions.filter(r => !ruby.has(r) && !columns.has(r));

        const medianH = computeMedianHeight(regions);
        logger.debug('TextRecognizer', `Auto-glue: Median line height = ${medianH}px, grouping power = ${this.groupingPower}`);

        // Phase 1: assemble word-level boxes into lines
        const slopes = findSlopes(regions, medianH);
        const onSlope = new Set(slopes.flatMap(s => s.rows));
        const lines = this.assembleLines(regions.filter(r => !onSlope.has(r)), medianH);
        logger.debug('TextRecognizer', `Auto-glue: Phase 1 produced ${lines.length} lines from ${regions.length} boxes`);

        // Phase 2: assemble lines into paragraphs
        const paragraphs = this.assembleParagraphs(lines, medianH);
        logger.debug('TextRecognizer', `Auto-glue: Phase 2 produced ${paragraphs.length} paragraphs from ${lines.length} lines`);
        for (const slope of slopes) paragraphs.push(...this.assembleSlope(slope, medianH));
        paragraphs.push(...joinColumns([...columns].filter(c => !ruby.has(c))));

        // Sort into reading order: top-to-bottom, left-to-right with tolerance
        paragraphs.sort((a, b) => {
            const yCenterA = (a.rect.top + a.rect.bottom) / 2;
            const yCenterB = (b.rect.top + b.rect.bottom) / 2;
            if (Math.abs(yCenterA - yCenterB) < 0.3 * medianH) {
                return a.rect.left - b.rect.left;
            }
            return yCenterA - yCenterB;
        });

        // Post-merge: dialog detection on complete blocks
        const annotated = paragraphs.map(p => ({
            ...p,
            isDialog: this.detectDialog(p),
        }));

        // Final pass: resolve any overlapping rects caused by merge union rects
        const resolved = this.resolveOverlaps(annotated);
        if (resolved.length !== annotated.length) {
            logger.debug('TextRecognizer', `Auto-glue: Overlap resolution reduced ${annotated.length} to ${resolved.length} regions`);
        }
        // Reading aids over a label's first row would stay visible above its plate.
        for (const small of ruby) {
            const under = resolved.find(p => small.rect.left < p.rect.right && small.rect.right > p.rect.left
                && small.rect.top < p.rect.top && p.rect.top - small.rect.bottom < small.rect.bottom - small.rect.top);
            const raised = under && { ...under.rect, top: small.rect.top };
            const free = raised && !resolved.some(o => o !== under && o.rect.left < raised.right && o.rect.right > raised.left && o.rect.top < raised.bottom && o.rect.bottom > raised.top);
            if (under && raised && free) under.rect = raised;
        }
        return resolved;
    }

    filterUntranslatableText(regions: TextRegion[]): TextRegion[] {
        if (!regions || regions.length === 0) return regions;

        logger.debug('TextRecognizer', `Filtering untranslatable text from ${regions.length} regions`);

        return regions.filter(region => {
            // A short caption is told from noise by the key or the count it was read with.
            const text = [region.before?.text, region.text, region.after?.text].filter(Boolean).join(' ').trim();

            if (!text) return false;

            if (region.confidence !== undefined && region.confidence < this.confidenceThreshold) {
                return false;
            }

            if (text.length === 1) return false;

            // Numeric patterns
            if (
                /^\d+$/.test(text) ||
                /^[\d\/]+$/.test(text) ||
                /^[\d\s]+$/.test(text) ||
                /^[\d\s\+\-\*\/\=\(\)]+$/.test(text) ||
                /^[\d\s,\.:\/\-]+$/.test(text) ||
                /^[+-]?\s*\d+\s*%$/.test(text) ||
                /^\d{1,2}:\d{1,2}(:\d{1,2})?\s*(AM|PM|am|pm|a\.m\.|p\.m\.)?$/.test(text) ||
                /^([WDL]\d+\s*)+$|^\d+[\-:]\d+$/.test(text)
            ) {
                return false;
            }

            if (isReadout(text)) return false;

            // Punctuation-only
            if (/^[^\p{L}\p{N}\s]+$/u.test(text) || /^[_\-\+\*\/\=\.,;:!?@#$%^&*()[\]{}|<>~`"']+$/.test(text)) {
                return false;
            }

            // Decorative separators
            if (/^[-=_*]{3,}$/.test(text) || /^[~\u2022]{3,}$/.test(text)) {
                return false;
            }

            // Very short non-words (Latin only -- CJK carries more meaning per character)
            const hasNonLatinLetter = /[^\x00-\x7F]/.test(text) && /\p{L}/u.test(text);
            if (text.length <= 3 && !hasNonLatinLetter && !/^(OK|GO|NO|YES|ON|OFF|NEW|ADD|ALL|BUY|THE|AND|FOR|TO|IN|IS|IT|BE|BY)$/i.test(text)) {
                return false;
            }

            // File extensions
            if (/^\.[a-zA-Z0-9]{2,4}$/.test(text)) return false;

            // Social media tags
            if (/^[@#][a-zA-Z0-9_]+$/.test(text)) return false;

            // URLs and emails
            if (/^(https?:\/\/|www\.|[\w.-]+@)/.test(text)) return false;

            // Game UI patterns
            if (
                /^[xX\u00D7]\d+$|^\d+[xX\u00D7]$/.test(text) ||
                /^\d+\s*\/\s*\d+$|^\d+\s+of\s+\d+$/i.test(text) ||
                /^(LVL|LEVEL)\s*\d+$/i.test(text) ||
                /^(HP|MP|SP|AP)\s*\d+$/i.test(text) ||
                /^(STR|DEX|INT|WIS|CHA|CON|AGI)\s*\d+$/i.test(text)
            ) {
                return false;
            }

            return true;
        });
    }

    async recognizeText(imageData: string): Promise<TextRegion[]> {
        return this.runRecognition('recognize_text', imageData, 'base64');
    }

    async recognizeTextFile(imagePath: string): Promise<TextRegion[]> {
        return this.runRecognition('recognize_text_file', imagePath, 'file-based');
    }

    private async runRecognition(method: string, arg: string, source: string): Promise<TextRegion[]> {
        try {
            const response = await call<[string], TextRegion[] | ErrorResponse>(method, arg);
            if (response) {
                if (isErrorResponse(response)) {
                    const errorResponse = response as ErrorResponse;
                    if (errorResponse.error === 'network_error') {
                        throw new NetworkError(errorResponse.message);
                    }
                    if (errorResponse.error === 'api_key_error') {
                        throw new ApiKeyError(errorResponse.message);
                    }
                    if (errorResponse.error === 'rate_limit_error') {
                        throw new RateLimitError(errorResponse.message);
                    }
                    if (errorResponse.error === 'model_not_available') {
                        throw new ModelNotAvailableError(errorResponse.message);
                    }
                    logger.error('TextRecognizer', `Error from backend: ${errorResponse.error} - ${errorResponse.message}`);
                    return [];
                }

                const regions = (response as Array<Omit<TextRegion, 'inks' | 'letters'> & { inks?: [string, string][]; letters?: number[] }>).map(({ inks, letters, ...r }) => ({
                    ...r,
                    ...(inks && { inks: [inks.map(([text, colour]) => ({ text, colour: hexRgb(colour) }))] }),
                    ...(letters && { letters: [{ text: r.text, left: letters[0], top: letters[1], right: letters[2], foot: letters[3], ink: letters[4], stroke: letters[5], free: letters[6] }] }),
                })) as TextRegion[];
                logger.info('TextRecognizer', `Got ${regions.length} regions from ${source} OCR`);

                const mergedRegions = this.applyAutoGlue(regions);
                const filteredRegions = this.filterUntranslatableText(mergedRegions);
                logger.info('TextRecognizer', `After filtering, ${filteredRegions.length} regions remain`);

                return filteredRegions.map(r => {
                    const marks = r.inks ? wordsToMark(r.inks, r.text) : [];
                    return marks.length ? { ...r, marks } : r;
                });
            }
            logger.error('TextRecognizer', `Failed to recognize text (${source})`);
            return [];
        } catch (error) {
            if (error instanceof NetworkError || error instanceof ApiKeyError || error instanceof RateLimitError || error instanceof ModelNotAvailableError) {
                throw error;
            }
            logger.error('TextRecognizer', `Text recognition error (${source})`, error);
            return [];
        }
    }
}
