// Live-mode label logic with no Decky imports, so the same code runs under plain node in replay tests.

import type { TextRegion } from "./TextRecognizer";
import type { TranslatedRegion } from "./TextTranslator";
import { hexRgb, inkDistance, inkedLook, sameInks } from "./LabelLook";
import type { Backdrop, LabelLook, Rgb } from "./LabelLook";
import { hasTakenOff, lettersFrom, takenOff, wholeRegion } from "./Beside";
import type { Beside, Side } from "./Beside";

type Rect = TranslatedRegion['rect'];
type FrameDims = { width: number; height: number };

// Label id -> percent, where -1 means the capture helper cannot tell for that label.
export type LabelPercents = Map<number, number>;

export const INK_LOST_PCT = 60;
// Coming back needs a margin, or a label hovering around the limit would blink.
export const INK_BACK_PCT = 70;
const RECT_UNCHANGED_PCT = 97;
const COVERED_SHARE = 0.8;
// In a frame as wide as the Deck's screen.
const SAME_PLACE_PX = 6;
const BOX_WOBBLE = 0.2;
const MATURE_LABEL_MS = 1000;
// Empty reads in a row a label survives: the helper never saw its text / its pixels changed / they did not.
const UNSEEN_MISSES = 2;
const CHANGED_MISSES = 4;
const UNCHANGED_MISSES = 10;
// Shortest gap between an OCR pass and one made because new text was seen coming to rest.
const NEW_TEXT_GAP_MS = 300;
const NEW_TEXT_HOLD_MS = 700;
const NEW_TEXT_HOLD_MAX_MS = 5600;
// A one-frame flash over the text is not a text change, because real changes stay.
const LOST_CONFIRM_MS = 200;
// Blinking text, or text over a busy background, loses its strokes while it is still there.
const UNRELIABLE_INK_FLAPS = 2;
const UNRELIABLE_HIDE_MS = 1000;
const LOOK_CHANGE = 40;
const INK_CHANGE = 6;
const LOOKS_KEPT = 5;

export function toLabelPercents(raw: Record<string, number> | null | undefined): LabelPercents | null {
    if (!raw) return null;
    const out: LabelPercents = new Map();
    for (const key of Object.keys(raw)) out.set(Number(key), raw[key]);
    return out;
}

export type LabelLooks = Map<number, LabelLook>;
export type LabelLooksWire = Record<string, [string, string | null, boolean, [number, number, number] | null]>;

export function toLabelLooks(raw: LabelLooksWire | null | undefined): LabelLooks {
    const out: LabelLooks = new Map();
    for (const key of Object.keys(raw ?? {})) {
        const [bg, fg, flat, reach] = (raw as LabelLooksWire)[key];
        out.set(Number(key), { bg: hexRgb(bg), fg: fg ? hexRgb(fg) : null, flat, reach: reach ? { left: reach[0], right: reach[1], down: reach[2] } : null });
    }
    return out;
}

export type BackdropWire = [number, number, string];

export function toBackdrop(raw: BackdropWire | null | undefined): Backdrop | null {
    if (!raw) return null;
    const [cols, rows, data] = raw, bytes = atob(data);
    return bytes.length === cols * rows * 3 ? { cols, rows, rgb: Uint8Array.from(bytes, c => c.charCodeAt(0)) } : null;
}

const rgbDistance = (a: Rgb, b: Rgb): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const isUneven = (look: LabelLook): boolean => !look.flat && !look.reach;

function lookChanged(was: LabelLook, now: LabelLook): boolean {
    if (rgbDistance(was.bg, now.bg) > LOOK_CHANGE) return true;
    // Only a clear change counts: a ground between even and uneven goes back and forth from pass to pass.
    if ((was.flat && isUneven(now)) || (isUneven(was) && now.flat)) return true;
    if (!was.fg || !now.fg) return !!was.fg !== !!now.fg;
    const a = was.accents ?? [], b = now.accents ?? [];
    return inkDistance(was.fg, now.fg) > INK_CHANGE || a.length !== b.length
        || a.some((x, i) => x.text !== b[i].text || x.kind !== b[i].kind || inkDistance(x.colour, b[i].colour) > INK_CHANGE);
}

const isLight = (fg: Rgb, bg: Rgb): boolean => 0.299 * (fg[0] - bg[0]) + 0.587 * (fg[1] - bg[1]) + 0.114 * (fg[2] - bg[2]) >= 0;

const middle = (colours: Rgb[]): Rgb => [0, 1, 2].map(c => colours.map(v => v[c]).sort((a, b) => a - b)[colours.length >> 1]) as Rgb;

// Label key -> the text colours of its last looks, the last look counted, and that look with the colour they give together.
export type LabelColours = Map<number, { seen: { fg: Rgb; light: boolean }[]; look: LabelLook; steady: LabelLook }>;

// Over moving scenery a look now and then gives the colour of a shadow for that of the text, so the middle of the last ones counts.
function steadyLook(key: number, look: LabelLook, colours: LabelColours): LabelLook {
    const was = colours.get(key);
    if (was?.look === look) return was.steady;
    if (!look.fg) {
        colours.set(key, { seen: [], look, steady: look });
        return look;
    }
    const now = { fg: look.fg, light: isLight(look.fg, look.bg) }, last = was?.seen[was.seen.length - 1];
    let seen = [...(was?.seen ?? []), now].slice(-LOOKS_KEPT);
    const shown = was?.steady.fg ?? null;
    const isOther = (c: Rgb) => !!shown && rgbDistance(c, shown) > LOOK_CHANGE;
    if (shown && isOther(now.fg)) {
        // On an even background it is the text that changed, while elsewhere a second look has to say the same.
        const again = !!last && isOther(last.fg) && rgbDistance(last.fg, now.fg) <= LOOK_CHANGE;
        const sameSide = now.light === isLight(shown, was!.look.bg);
        if (look.flat || (sameSide && look.reach)) seen = [now];
        else if (sameSide && again) seen = [last, now];
    }
    const light = 2 * seen.filter(s => s.light).length >= seen.length;
    const steady = { ...look, fg: middle(seen.filter(s => s.light === light).map(s => s.fg)) };
    colours.set(key, { seen, look, steady });
    return steady;
}

// A label repaints only when the screen under it really changed colour, or its plate would shimmer from pass to pass.
export function applyLabelLooks(regions: TranslatedRegion[], looks: LabelLooks, ink: LabelPercents | null, colours: LabelColours = new Map()): TranslatedRegion[] {
    let changed = false;
    const keys = new Set(regions.map(r => r.labelKey ?? r.liveId));
    for (const key of [...colours.keys()]) if (!keys.has(key)) colours.delete(key);
    const next = regions.map(r => {
        const look = r.liveId === undefined ? undefined : looks.get(r.liveId);
        // Where the text is gone the colours are those of whatever replaced it.
        if (!look || r.lost || labelTextGone(r, ink) === true) return r;
        const steady = steadyLook((r.labelKey ?? r.liveId)!, look, colours);
        const inkedAs = r.inks ? r.inkedAs ?? steady.fg ?? undefined : undefined;
        const inked = inkedLook(steady, r.inks, r.text, inkedAs, r.letters);
        const same = !!r.look && !lookChanged(r.look, inked);
        if (same && r.inkedAs === inkedAs) return r;
        changed = true;
        // The plate changed and the text did not: its colour stays as it is drawn.
        const held = !same && !!r.look?.fg && !!inked.fg && inkDistance(r.look.fg, inked.fg) <= INK_CHANGE;
        return { ...r, look: same ? r.look : held ? { ...inked, fg: r.look!.fg } : inked, inkedAs };
    });
    return changed ? next : regions;
}

// A translation that says what the screen already says adds nothing over it.
export function translationAddsNothing(source: string, translated: string): boolean {
    return normalizeForMatch(source) === normalizeForMatch(translated);
}

function rectArea(r: Rect): number {
    return Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
}

function rectUnion(a: Rect, b: Rect): Rect {
    return { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
}

function rectIntersection(a: Rect, b: Rect): number {
    const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return ix <= 0 || iy <= 0 ? 0 : ix * iy;
}

export function rectIoU(a: Rect, b: Rect): number {
    const inter = rectIntersection(a, b);
    if (inter <= 0) return 0;
    return inter / (rectArea(a) + rectArea(b) - inter);
}

export function rectTouchesBlocks(rect: Rect, blocks: number[], dims: FrameDims): boolean {
    const G = 16;
    const bw = dims.width / G;
    const bh = dims.height / G;
    return blocks.some(b => {
        const bx = (b % G) * bw;
        const by = Math.floor(b / G) * bh;
        return rect.left < bx + bw && rect.right > bx && rect.top < by + bh && rect.bottom > by;
    });
}

const normalizeForMatch = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// OCR rereads of the same pixels wobble slightly, so fuzzy matching keeps settled labels untouched.
export function textSimilarity(a: string, b: string): number {
    const x = normalizeForMatch(a);
    const y = normalizeForMatch(b);
    if (!x.length && !y.length) return 1;
    if (!x.length || !y.length) return 0;
    if (x === y) return 1;
    const la = x.length, lb = y.length;
    if (Math.abs(la - lb) / Math.max(la, lb) > 0.25) return 0;
    let prev = new Array(lb + 1);
    let cur = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
        cur[0] = i;
        for (let j = 1; j <= lb; j++) {
            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)
            );
        }
        [prev, cur] = [cur, prev];
    }
    return 1 - prev[lb] / Math.max(la, lb);
}

const wordsOf = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// A text that lost a row is as large as what is left of it, while a piece is a small part, with whole words of the label.
function isPieceOf(f: TranslatedRegion, label: TranslatedRegion, place: Rect): boolean {
    if (rectArea(f.rect) > 0.5 * rectArea(place) || rectIntersection(place, f.rect) <= 0.8 * rectArea(f.rect)) return false;
    const piece = wordsOf(f.text), all = wordsOf(label.text);
    if (!/\s/.test(label.text.trim())) return piece.join('').length >= 3 && all.join('').includes(piece.join(''));
    return piece.length > 0 && piece.join('').length >= 2
        && all.some((_, i) => piece.every((w, k) => all[i + k] === w));
}

const rowCount = (r: TranslatedRegion): number => r.text.split('\n').length;

function rowsBetween(r: TranslatedRegion, top: number, bottom: number): string[] {
    const height = (r.rect.bottom - r.rect.top) / rowCount(r);
    return r.text.split('\n').map(normalizeForMatch).filter((_, i) => {
        const middle = r.rect.top + (i + 0.5) * height;
        return middle >= top && middle < bottom;
    });
}

// A short row covers little of its label's area, so what a read found again is counted in rows.
function everyRowRead(k: TranslatedRegion, next: TranslatedRegion[]): boolean {
    const height = (k.rect.bottom - k.rect.top) / rowCount(k);
    for (let middle = k.rect.top + height / 2; middle < k.rect.bottom; middle += height) {
        if (!next.some(n => n.rect.top <= middle && n.rect.bottom > middle && n.rect.left < k.rect.right && n.rect.right > k.rect.left)) return false;
    }
    return true;
}

// How many rows two labels both hold where one lies over the other. A log repeats its lines, so the rows must match by place.
function rowsInBoth(f: TranslatedRegion, k: TranslatedRegion): number {
    const wide = Math.min(f.rect.right, k.rect.right) - Math.max(f.rect.left, k.rect.left);
    if (wide < 0.5 * Math.min(f.rect.right - f.rect.left, k.rect.right - k.rect.left)) return 0;
    const mine = rowsBetween(f, k.rect.top, k.rect.bottom), theirs = rowsBetween(k, f.rect.top, f.rect.bottom);
    if (mine.length !== theirs.length || !mine.some(row => row.length >= 3)) return 0;
    return mine.every((row, i) => textSimilarity(row, theirs[i]) >= 0.85) ? mine.length : 0;
}

const digitsOf = (s: string): string => s.replace(/[^\p{N}]+/gu, ' ').trim();

// Text still being typed out reads as the old text plus more, which is new content and not OCR wobble.
function continuesText(longer: string, shorter: string): boolean {
    const l = normalizeForMatch(longer);
    const s = normalizeForMatch(shorter);
    return s.length > 0 && l.length > s.length && l.startsWith(s);
}

// A fuzzy match may hide a real edit: a changed number or a few more typed letters.
function sameText(oldText: string, newText: string): boolean {
    if (textSimilarity(oldText, newText) < 0.85) return false;
    if (digitsOf(oldText) !== digitsOf(newText)) return false;
    return !continuesText(newText, oldText);
}

const NUMBER = /\p{N}+/gu;

// The same words around other numbers. An icon beside them may be read as a letter or two at one pass and not at the next.
function renumbers(a: string, b: string): boolean {
    if (digitsOf(a) === digitsOf(b)) return false;
    const x = normalizeForMatch(a.replace(NUMBER, '0')), y = normalizeForMatch(b.replace(NUMBER, '0'));
    const [long, short] = x.length >= y.length ? [x, y] : [y, x];
    if (short.length >= 6 && long.length - short.length <= 2 && (long.startsWith(short) || long.endsWith(short))) return true;
    return textSimilarity(x, y) >= 0.85;
}

// A counter that ticked is the same text with other numbers, and a translation showing those numbers takes the new ones.
function ticked(p: TranslatedRegion, text: string): TranslatedRegion | null {
    const was = p.text.match(NUMBER), now = text.match(NUMBER), shown = p.translatedText.match(NUMBER);
    if (!was || !now || !shown || was.length !== now.length || !renumbers(p.text, text)) return null;
    let i = 0, k = 0;
    const retext = p.text.replace(NUMBER, () => now[i++]);
    if (was.join() === shown.join()) return { ...p, text: retext, translatedText: p.translatedText.replace(NUMBER, () => now[k++]) };
    // A translation that moved or added numbers: only a number standing once on both sides can be told apart.
    const swap = new Map<string, string>();
    for (let j = 0; j < was.length; j++) {
        if (was[j] === now[j]) continue;
        if (was.filter(w => w === was[j]).length !== 1 || shown.filter(w => w === was[j]).length !== 1) return null;
        swap.set(was[j], now[j]);
    }
    return { ...p, text: retext, translatedText: p.translatedText.replace(NUMBER, m => swap.get(m) ?? m) };
}

const NUMBER_FIRST = /^(\p{N}{1,3})(\s+)([\s\S]*\p{L}[\s\S]*)$/u;
const NUMBER_LAST = /^([\s\S]*\p{L}[\s\S]*?)(\s+)(\p{N}{1,3})$/u;

const sameWords = (x: string, y: string) => normalizeForMatch(x) === normalizeForMatch(y);

// A number beside a caption is read into its text at one pass and left out at the next, so the caption's translation stays and takes the number.
function gainedNumber(p: TranslatedRegion, text: string): TranslatedRegion | null {
    const first = NUMBER_FIRST.exec(text), last = NUMBER_LAST.exec(text);
    if (first && sameWords(first[3], p.text)) return { ...p, text, translatedText: first[1] + first[2] + p.translatedText };
    if (last && sameWords(last[1], p.text)) return { ...p, text, translatedText: p.translatedText + last[2] + last[3] };
    return null;
}

function lostNumber(p: TranslatedRegion, text: string): TranslatedRegion | null {
    const wasFirst = NUMBER_FIRST.exec(p.text), wasLast = NUMBER_LAST.exec(p.text);
    const shownFirst = NUMBER_FIRST.exec(p.translatedText), shownLast = NUMBER_LAST.exec(p.translatedText);
    if (wasFirst && shownFirst && shownFirst[1] === wasFirst[1] && sameWords(wasFirst[3], text)) return { ...p, text, translatedText: shownFirst[3] };
    if (wasLast && shownLast && shownLast[3] === wasLast[3] && sameWords(wasLast[1], text)) return { ...p, text, translatedText: shownLast[1] };
    return null;
}

const edged = (p: TranslatedRegion, text: string) => gainedNumber(p, text) ?? lostNumber(p, text);

// OCR misses a small number beside a caption far more often than it invents one.
const NUMBER_MISSES = 3;

// The text of `whole` is that of `bare` plus what stands beside it: one read set the key or the count apart, the other did not.
function holdsBoth(whole: TranslatedRegion, bare: TranslatedRegion): boolean {
    const before = takenOff(bare, 'before'), after = takenOff(bare, 'after');
    if ((!before && !after) || hasTakenOff(whole)) return false;
    const long = normalizeForMatch(whole.text), short = normalizeForMatch(bare.text);
    // An icon is read as another letter or two each time.
    const most = normalizeForMatch(`${before?.text ?? ''}${after?.text ?? ''}`).length + 2;
    if (short.length < 2 || long.length < short.length || long.length - short.length > most) return false;
    return (!!before && long.endsWith(short)) || (!!after && long.startsWith(short));
}

const withoutNumbers = (s: string): string => normalizeForMatch(s.replace(NUMBER, ''));

// Colours a later read found in the words of a label. One read can be wrong, so they count once two in a row agree.
function withInksOf(p: TranslatedRegion, n: TranslatedRegion): TranslatedRegion {
    if (!n.inks) return p;
    const same = p.inks && sameInks(p.inks, p.text, n.inks, n.text);
    if (same) return same === 'other words' || p.reinked ? { ...p, inks: n.inks, reinked: undefined } : p;
    if (p.inks && !(p.reinked && sameInks(p.reinked, n.text, n.inks, n.text))) return { ...p, reinked: n.inks };
    return { ...p, inks: n.inks, reinked: undefined, inkedAs: undefined };
}

const TILT_READS = 5;
const TILT_STEP_DEG = 0.5;

// One wrong read turns no label, and a turned one goes level only when most of the last reads say so.
function withTiltOf(p: TranslatedRegion, n: TranslatedRegion): TranslatedRegion {
    if (!p.angle && !n.angle && !p.tilts) return p;
    const tilts = [...(p.tilts ?? [p.angle ?? 0]), n.angle ?? 0].slice(-TILT_READS);
    const turned = tilts.filter(t => t).sort((a, b) => a - b);
    const onSlope = p.angle ? turned.length * 3 >= tilts.length : turned.length * 2 > tilts.length;
    const middle = onSlope ? turned[turned.length >> 1] : undefined;
    const angle = middle && p.angle && Math.abs(middle - p.angle) < TILT_STEP_DEG ? p.angle : middle;
    if (angle === p.angle && String(tilts) === String(p.tilts)) return p;
    return { ...p, angle, tilts: turned.length ? tilts : undefined };
}

// A read that missed the key its label knows, as if it had been set apart there too.
function asBare(n: TranslatedRegion, p: TranslatedRegion): TranslatedRegion {
    const whole = wholeRegion(p).rect, width = (r: Rect) => r.right - r.left;
    // The key can be in the text of a read and not in its box.
    const inBox = Math.abs(width(n.rect) - width(whole)) <= Math.abs(width(n.rect) - width(p.rect));
    const rect = inBox ? { ...n.rect, left: n.rect.left + p.rect.left - whole.left, right: n.rect.right + p.rect.right - whole.right } : n.rect;
    const beside = (side: Side) => (p[side]?.text ? thingAfterMove(p, { ...n, rect, [side]: undefined }, side) : n[side]);
    return { ...n, text: p.text, rect, letters: p.letters, before: beside('before'), after: beside('after') };
}

// A label that had the key or the count in its text gives it up, null when its translation does not show it at that edge.
function givesUp(p: TranslatedRegion, n: TranslatedRegion): TranslatedRegion | null {
    const at = p.text.indexOf(n.text);
    if (at < 0) return null;
    const first = p.text.slice(0, at).trim(), last = p.text.slice(at + n.text.length).trim();
    let shown = p.translatedText;
    if (first) {
        if (!shown.startsWith(`${first} `)) return null;
        shown = shown.slice(first.length).trim();
    }
    if (last) {
        if (!shown.endsWith(` ${last}`)) return null;
        shown = shown.slice(0, -last.length).trim();
    }
    return shown ? { ...p, text: n.text, translatedText: shown, silent: translationAddsNothing(n.text, shown) } : null;
}

// A moved label takes the walls of the new read, but a key it knows stays known when that read has none.
function thingAfterMove(p: TranslatedRegion, n: TranslatedRegion, side: Side): Beside | undefined {
    const known = p[side], now = n[side];
    if (now?.text || !known?.text) return now;
    const dx = side === 'before' ? n.rect.left - p.rect.left : n.rect.right - p.rect.right;
    return { ...known, gap: now?.gap ?? known.gap, left: known.left! + dx, right: known.right! + dx };
}

// The translator can move a count into the sentence, and then the label holds it. The next read sets it apart again, which would look like another text.
export function rejoinReads<T extends TextRegion>(reads: T[], shown: TranslatedRegion[]): T[] {
    const joined = shown.filter(p => p.joined);
    if (!joined.length) return reads;
    return reads.map(n => {
        const whole = wholeRegion(n, 'counts');
        if (whole === n) return n;
        const same = joined.some(p => rectIoU(p.rect, whole.rect) >= 0.5 && withoutNumbers(p.text) === withoutNumbers(whole.text));
        return same ? { ...whole, joined: true } : n;
    });
}

const NON_LATIN_LANGUAGE = /^(ja|ko|zh|th|ar|he|hi)/;
const NATIVE_LETTER = /[^\p{Script=Latin}\P{L}]/u;

// In a language written without Latin letters a Latin-only row is a logo, and OCR reads a logo differently at every pass.
export const latinRowsAreDecor = (language: string): boolean => NON_LATIN_LANGUAGE.test(language);

const latinOnly = (row: string): boolean => /\p{Script=Latin}{2}/u.test(row) && !NATIVE_LETTER.test(row);

export function latinRowBesideNative(a: string, b: string): boolean {
    return latinOnly(a) ? NATIVE_LETTER.test(b) : latinOnly(b) && NATIVE_LETTER.test(a);
}

function withoutLatinRows(text: string): string {
    const rows = text.split('\n');
    const native = rows.filter(r => NATIVE_LETTER.test(r));
    return native.length > 0 && native.length < rows.length ? native.join('\n') : text;
}

const samePlaceIn = (frame: FrameDims): number => SAME_PLACE_PX * Math.max(1, frame.width / 1280);

function samePlace(a: Rect, b: Rect, within: number): boolean {
    return Math.abs(a.left - b.left) <= within && Math.abs(a.right - b.right) <= within
        && Math.abs(a.top - b.top) <= within && Math.abs(a.bottom - b.bottom) <= within;
}

// The same text read again comes back in a box a little wider or narrower, while a box that went somewhere has moved.
function boxWentElsewhere(a: Rect, b: Rect, within: number): boolean {
    const resized = (x: number, y: number) => Math.abs(x - y) > BOX_WOBBLE * Math.max(x, y);
    return Math.abs(a.left + a.right - b.left - b.right) > 2 * within
        || Math.abs(a.top + a.bottom - b.top - b.bottom) > 2 * within
        || resized(a.right - a.left, b.right - b.left) || resized(a.bottom - a.top, b.bottom - b.top);
}

// true: the label's strokes are gone, false: still there, null: nobody can tell.
export function labelTextGone(r: TranslatedRegion, ink: LabelPercents | null): boolean | null {
    if (!ink || r.liveId === undefined || r.adrift) return null;
    const pct = ink.get(r.liveId);
    if (pct === undefined || pct < 0) return null;
    return pct < INK_LOST_PCT;
}

function isTracked(id: number | undefined, ink: LabelPercents | null): boolean {
    if (!ink || id === undefined) return false;
    const pct = ink.get(id);
    return pct !== undefined && pct >= 0;
}

const inkUnreliable = (r: TranslatedRegion): boolean => (r.inkFlaps ?? 0) >= UNRELIABLE_INK_FLAPS;

// A sync answered from a frame the helper did not capture lists no labels at all.
const helperSaw = (id: number | undefined, ink: LabelPercents | null): boolean => !!ink && id !== undefined && ink.has(id);

export interface ReconcileInput {
    prev: TranslatedRegion[];
    next: TranslatedRegion[];
    changedBlocks: number[] | null | undefined;
    frameDims: FrameDims;
    // Strokes of each label still on screen right now, null when the helper is not tracking.
    ink: LabelPercents | null;
    // Pixels of each old label's rect unchanged between its own read and this capture.
    same: LabelPercents | null;
    // Reads the last read dropped because their strokes were gone by the time OCR finished.
    vanished?: TranslatedRegion[];
    // Latin-only rows do not count when two reads are compared.
    latinIsDecor?: boolean;
    // A label takes a slightly different box only once two reads in a row agree on it.
    steadyBox?: boolean;
}

// Moving text is found a little further on at each read.
function near(a: Rect, b: Rect): boolean {
    const h = Math.min(a.bottom - a.top, b.bottom - b.top);
    return a.left - h < b.right && b.left - h < a.right && a.top - h < b.bottom && b.top - h < a.bottom;
}

// Matched labels keep their translation, while unmatched old ones stay only as long as their text is still on screen.
export function reconcileLiveRegions(input: ReconcileInput) {
    const { next, changedBlocks, frameDims, ink, same } = input;
    const within = samePlaceIn(frameDims);
    const pixelStable = (rect: Rect): boolean =>
        Array.isArray(changedBlocks) && !rectTouchesBlocks(rect, changedBlocks, frameDims);

    let restored = 0;
    // Miss counts changed: the labels have to be stored, though nothing on screen changed.
    let counted = false;
    // Once the helper stops tracking, nothing would ever bring a hidden label back.
    const prev = ink ? input.prev : input.prev.map(r => {
        if (!r.tracked && !r.lost) return r;
        restored++;
        return { ...r, tracked: false, lost: false, lostAt: undefined };
    });

    const usedPrev = new Set<number>();
    // Where a label stood before it took the place of this read.
    const was = new Map<TranslatedRegion, Rect>();
    let merged: TranslatedRegion[] = [];
    const freshSet = new Set<TranslatedRegion>();
    const keptUnread: TranslatedRegion[] = [];
    const body = input.latinIsDecor ? withoutLatinRows : (s: string) => s;
    let replaced = 0;
    for (let n of next) {
        let bestIdx = -1;
        let bestScore = 0;
        for (let i = 0; i < prev.length; i++) {
            if (usedPrev.has(i)) continue;
            const p = prev[i];
            if (!p.translatedText || p.carried) continue;
            const overlap = Math.max(rectIoU(p.rect, n.rect), rectIoU(wholeRegion(p).rect, wholeRegion(n).rect));
            if (overlap < 0.5 && !(p.adrift && near(p.rect, n.rect))) continue;
            if (!sameText(body(p.text), body(n.text)) && !holdsBoth(n, p) && !holdsBoth(p, n) && !ticked(p, n.text) && !edged(p, n.text)) continue;
            const score = overlap + textSimilarity(body(p.text), body(n.text));
            if (score > bestScore) {
                bestScore = score;
                bestIdx = i;
            }
        }
        if (bestIdx < 0) {
            const added = ink ? { ...n, tracked: isTracked(n.liveId, ink), unseen: helperSaw(n.liveId, ink) ? undefined : true } : n;
            freshSet.add(added);
            merged.push(added);
            continue;
        }
        usedPrev.add(bestIdx);
        let before = prev[bestIdx];
        // The first read to tell the key from the text settles it, and a later one that does not changes nothing.
        const learned = hasTakenOff(n) && !hasTakenOff(before);
        if (learned && holdsBoth(before, n) && normalizeForMatch(before.text) !== normalizeForMatch(n.text)) {
            const bare = givesUp(before, n);
            if (!bare) {
                const added = ink ? { ...n, tracked: isTracked(n.liveId, ink), unseen: helperSaw(n.liveId, ink) ? undefined : true } : n;
                freshSet.add(added);
                merged.push(added);
                replaced++;
                continue;
            }
            before = bare;
        } else if (n.text.length > before.text.length && holdsBoth(n, before)) {
            n = asBare(n, before);
        }
        const numberMisses = (before.numberMisses ?? 0) + 1;
        const held = numberMisses < NUMBER_MISSES && !!lostNumber(before, n.text);
        const edge = held ? null : edged(before, n.text);
        const tick = edge ?? (held ? null : ticked(before, n.text));
        if (tick || held || before.numberMisses !== undefined) counted = true;
        const numbered = held ? { ...before, numberMisses } : (tick ?? before).numberMisses !== undefined ? { ...(tick ?? before), numberMisses: undefined } : tick ?? before;
        const p = withTiltOf(withInksOf(numbered, n), n);
        if (p !== numbered) counted = true;
        // A label that keeps its number keeps the box that covers it.
        const off = !!ink && !held && !samePlace(p.rect, n.rect, within);
        // A label whose text gained or lost a number goes where the new text is, so the number is not shown twice.
        const moved = learned || off && (!!edge || !input.steadyBox || boxWentElsewhere(p.rect, n.rect, within) || (!!p.reread && samePlace(p.reread, n.rect, within)));
        const reread = off && !moved ? n.rect : undefined;
        const missing = !!ink && (p.lostAt !== undefined || labelTextGone(p, ink) === true);
        // The helper has now seen this text, so the label takes the strokes of this read.
        const adopt = !!p.unseen && helperSaw(n.liveId, ink);
        // Moving text that has come to rest is followed by its strokes again.
        const settled = !!p.adrift && labelTextGone(n, ink) === false;
        if (!moved && !missing && !adopt && !settled) {
            const touched = p.pending || p.misses !== undefined || p.reread !== reread || !!p.renumbered;
            if (p.pending) restored++;
            else if (touched) counted = true;
            merged.push(touched ? { ...p, pending: false, misses: undefined, renumbered: undefined, reread } : p);
            continue;
        }
        // The strokes OCR just read are gone as well: the text left while OCR ran, so the label stays as it is.
        if (labelTextGone(n, ink) === true && !p.adrift) {
            merged.push(p);
            continue;
        }
        restored++;
        // A box that shrank off the key beside the text leaves the key's letter behind.
        const bare = moved && p.text !== n.text ? givesUp(p, n) : null;
        const taken = {
            ...(bare ?? p),
            rect: moved ? n.rect : p.rect,
            letters: moved ? n.letters : p.letters,
            before: moved ? thingAfterMove(p, n, 'before') : p.before,
            after: moved ? thingAfterMove(p, n, 'after') : p.after,
            liveId: n.liveId,
            tracked: isTracked(n.liveId, ink),
            pending: false,
            lost: false,
            lostAt: undefined,
            unseen: adopt ? undefined : p.unseen,
            adrift: settled ? undefined : p.adrift,
            misses: undefined,
            renumbered: undefined,
            reread,
            // OCR read the text where its old strokes were missing.
            inkFlaps: missing && !moved ? (p.inkFlaps ?? 0) + 1 : p.inkFlaps,
        };
        if (moved) was.set(taken, p.rect);
        merged.push(taken);
    }

    let dropped = replaced;
    const doubtful = new Set<TranslatedRegion>();
    const renumberedBefore = new Set<TranslatedRegion>();
    const renumbered = new Set<TranslatedRegion>();
    for (let i = 0; i < prev.length; i++) {
        if (usedPrev.has(i)) continue;
        const p = prev[i];
        const gone = labelTextGone(p, ink);
        // A read that found other text on the label's place has looked there, so only an empty one counts against the label.
        const empty = !next.some(n => rectIntersection(n.rect, p.rect) > 0.5 * rectArea(p.rect));
        const misses = empty ? (p.misses ?? 0) + 1 : p.misses;
        const pct = p.liveId !== undefined && same ? same.get(p.liveId) : undefined;
        const limit = p.unseen ? UNSEEN_MISSES : pct !== undefined && pct >= RECT_UNCHANGED_PCT ? UNCHANGED_MISSES : CHANGED_MISSES;
        const outvoted = (misses ?? 0) >= limit;
        // OCR missed it, but the text is still there: by its strokes, or by pixel stability when strokes can't be followed.
        const stillThere = (gone === null ? !p.adrift && pixelStable(p.rect) : !gone) && !outvoted;
        if (!p.translatedText || p.carried || !stillThere) {
            dropped++;
            continue;
        }
        const kept = p.lost ? { ...p, pending: false, lost: false, lostAt: undefined, inkFlaps: (p.inkFlaps ?? 0) + 1, misses, renumbered: undefined }
            : p.pending || misses !== p.misses || p.renumbered ? { ...p, pending: false, misses, renumbered: undefined } : p;
        if (p.renumbered) renumberedBefore.add(kept);
        if (p.lost || p.pending) restored++;
        else if (kept !== p) counted = true;
        keptUnread.push(kept);
        merged.push(kept);
        // A label this read missed on pixels it was not read from is settled by more reads, and a still screen brings none.
        const repainted = pct !== undefined && pct >= 0 && pct < RECT_UNCHANGED_PCT;
        if (empty && (p.unseen || repainted)) doubtful.add(kept);
    }

    const removed = new Set<TranslatedRegion>();
    const pieces = new Map<TranslatedRegion, TranslatedRegion>();
    const vanished: TranslatedRegion[] = [];
    const moving = [...(input.vanished ?? []), ...prev.filter(p => p.adrift)];
    // Fresh labels that go on from a label they replace, with that label's translation.
    const grown = new Map<TranslatedRegion, string>();
    // New reads taken for OCR noise, with the old labels they were dropped for.
    const noise = new Map<TranslatedRegion, TranslatedRegion[]>();
    for (const f of merged) {
        if (!freshSet.has(f)) continue;
        if (labelTextGone(f, ink) === true) {
            // Text that two reads running found nearby did not vanish while OCR ran: it moves.
            if (!input.vanished || !moving.some(v => sameText(v.text, f.text) && near(v.rect, f.rect))) {
                removed.add(f);
                vanished.push(f);
                continue;
            }
            f.adrift = true;
        }
        // A piece that OCR split off a label which is still up is that label's text, not a new line.
        const host = merged.find(m => !freshSet.has(m) && !removed.has(m) && !m.lost && isPieceOf(f, m, was.get(m) ?? m.rect));
        if (host) {
            removed.add(f);
            pieces.set(f, host);
            continue;
        }
        if (!ink) {
            // New reads on unchanged pixels that collide with a kept label are OCR noise.
            if (pixelStable(f.rect) && merged.some(m => !freshSet.has(m) && rectIoU(m.rect, f.rect) > 0.2)) {
                removed.add(f);
            }
            continue;
        }
        const fArea = rectArea(f.rect);
        const clash = keptUnread.filter(k => {
            if (removed.has(k)) return false;
            const inter = rectIntersection(k.rect, f.rect);
            return inter > 0 && (rectIoU(k.rect, f.rect) > 0.2 || inter > 0.6 * Math.min(rectArea(k.rect), fArea));
        });
        if (clash.length === 0) continue;
        const unchanged = clash.every(k => {
            const pct = k.liveId !== undefined && same ? same.get(k.liveId) : undefined;
            return pct === undefined || pct < 0 ? pixelStable(k.rect) : pct >= RECT_UNCHANGED_PCT;
        });
        const covered = clash.reduce((sum, k) => sum + rectIntersection(k.rect, f.rect), 0) >= COVERED_SHARE * fArea;
        const from = clash.find(k => continuesText(f.text, k.text));
        const grew = !!from;
        if (from && !from.silent) grown.set(f, from.translatedText);
        const stale = clash.filter(k => renumbers(k.text, f.text));
        // One changed digit moves too few pixels to show, so a number that reads differently twice running counts as changed.
        const ticking = stale.length > 0 && stale.every(k => renumberedBefore.has(k));
        if (unchanged && covered && !grew && !ticking) {
            // Same pixels, same area, different read: OCR noise.
            removed.add(f);
            noise.set(f, clash);
            for (const k of stale) renumbered.add(k);
        } else {
            for (const k of clash) {
                removed.add(k);
                dropped++;
            }
        }
    }
    const drop = (k: TranslatedRegion): void => {
        removed.add(k);
        dropped++;
        for (const [f, over] of noise) {
            if (!over.includes(k)) continue;
            noise.delete(f);
            removed.delete(f);
            for (const other of over) if (!removed.has(other)) drop(other);
        }
    };
    // A label this read missed and one it found would show the same row twice: the read grouped that text another way.
    const unread = new Set(keptUnread);
    for (const f of merged) {
        if (unread.has(f) || removed.has(f) || f.adrift) continue;
        for (const k of keptUnread) {
            if (removed.has(k) || k.adrift) continue;
            const held = rowsInBoth(f, k);
            if (held === 0) continue;
            if (freshSet.has(f) && held === rowCount(f)) {
                removed.add(f);
                pieces.set(f, k);
                break;
            }
            if (everyRowRead(k, next)) drop(k);
        }
    }
    for (const [f, host] of pieces) {
        if (removed.has(host)) removed.delete(f);
        // The label shrank to the rest of its text in this read, but it still stands for the piece.
        else if (was.has(host)) {
            const rect = rectUnion(host.rect, f.rect);
            host.letters = lettersFrom(host, rect);
            host.rect = rect;
        }
    }
    if (removed.size > 0) {
        merged = merged.filter(m => !removed.has(m));
        for (const m of removed) freshSet.delete(m);
    }
    if (renumbered.size > 0) {
        merged = merged.map(m => renumbered.has(m) ? { ...m, renumbered: true } : m);
        counted = true;
    }

    const fresh = merged.filter(r => freshSet.has(r));
    const changed = fresh.length > 0 || dropped > 0 || restored > 0;
    // A still screen brings no reads, and reads are all that keeps a label on moving text right.
    const doubted = [...doubtful].some(k => !removed.has(k)) || merged.some(m => m.adrift);
    return { merged, fresh, freshSet, grown, changed, counted, doubted, vanished, unread: keptUnread.filter(k => !removed.has(k)) };
}

// A label drawn again for the same text is the same label to the page, so it does not fade in a second time.
export function keepLabelKeys(shown: TranslatedRegion[], next: TranslatedRegion[]): TranslatedRegion[] {
    const keyOf = (r: TranslatedRegion) => r.labelKey ?? r.liveId;
    const free = new Set(shown.filter(p => p.liveId !== undefined));
    const from = new Map<TranslatedRegion, TranslatedRegion>();
    // The label itself first, so a look-alike never takes its key.
    for (const itself of [true, false]) {
        for (const n of next) {
            if (n.liveId === undefined || from.has(n)) continue;
            for (const p of free) {
                const hit = itself
                    ? p.liveId === n.liveId || keyOf(p) === n.labelKey
                    : !p.pending && !n.pending && !!n.translatedText && p.translatedText === n.translatedText && rectIoU(p.rect, n.rect) >= 0.5;
                if (!hit) continue;
                from.set(n, p);
                free.delete(p);
                break;
            }
        }
    }
    const own = new Set(next.map(n => n.liveId));
    const used = new Set<number>();
    return next.map(n => {
        if (n.liveId === undefined) return n;
        let key = keyOf(from.get(n) ?? n) as number;
        // A read that comes back from memory brings its old id, which a later label may hold as its key by now.
        if (key !== n.liveId && (own.has(key) || used.has(key))) key = n.liveId;
        used.add(key);
        return key === keyOf(n) ? n : { ...n, labelKey: key };
    });
}

// Applies a helper report to the labels and returns the same array when nothing changed.
export function applyLabelInk(regions: TranslatedRegion[], ink: LabelPercents, now: number): TranslatedRegion[] {
    let changed = false;
    const next = regions.map(r => {
        if (r.liveId === undefined || r.adrift) return r;
        const pct = ink.get(r.liveId);
        if (pct === undefined) return r;
        const tracked = pct >= 0;
        const wasMissing = r.lostAt !== undefined;
        const missing = tracked && pct < (wasMissing ? INK_BACK_PCT : INK_LOST_PCT);
        const lostAt = missing ? (r.lostAt ?? now) : undefined;
        // Strokes that come and go hide the label only once they stay away.
        const lost = missing && (!inkUnreliable(r) || now - (lostAt as number) >= UNRELIABLE_HIDE_MS);
        if (tracked === !!r.tracked && lost === !!r.lost && lostAt === r.lostAt) return r;
        changed = true;
        // Strokes that come back by themselves were never gone.
        const inkFlaps = wasMissing && !missing ? (r.inkFlaps ?? 0) + 1 : r.inkFlaps;
        return { ...r, tracked, lost, lostAt, inkFlaps };
    });
    return changed ? next : regions;
}

export interface LivePacing {
    // OCR calls a minute in the long run, and how many may run back to back.
    perMinute: number;
    burst: number;
    // Calls kept back for text that is known to have changed, and the longest a routine check waits behind them.
    reserve: number;
    checkMaxGapMs: number;
    // Shortest gap between OCR calls made because a label lost its text.
    lostGapMs: number;
    // The screen keeps moving without settling: OCR anyway after this long, doubling up to the max while nothing new turns up.
    motionWaitMs: number;
    motionWaitMaxMs: number;
}

export function livePacingFor(ocrProvider: string): LivePacing {
    if (ocrProvider === 'chromescreenai') {
        return { perMinute: 60, burst: 10, reserve: 2, checkMaxGapMs: 1600, lostGapMs: 500, motionWaitMs: 1000, motionWaitMaxMs: 2000 };
    }
    if (ocrProvider === 'rapidocr') {
        // Every read takes CPU time away from the game.
        return { perMinute: 20, burst: 4, reserve: 0, checkMaxGapMs: 4800, lostGapMs: 1500, motionWaitMs: 4000, motionWaitMaxMs: 8000 };
    }
    // Cloud OCR is paid per call.
    return { perMinute: 24, burst: 6, reserve: 1, checkMaxGapMs: 4000, lostGapMs: 700, motionWaitMs: 1000, motionWaitMaxMs: 3000 };
}

export type LiveMotion = 'motion' | 'no_motion' | 'settled' | 'pending';

// Decides on every quick tick whether an OCR pass should start now, within a call budget.
export class LiveOcrPacer {
    private pacing: LivePacing;
    private tokens: number;
    private tokenAt: number;
    private owed: boolean = false;
    private motionStartAt: number | null = null;
    private motionWait: number;
    private bornAt: Map<number, number> = new Map();
    private lostIds: number[] = [];
    // Lost labels an OCR pass has already gone after, because asking again for the same loss would loop.
    private chased: Set<number> = new Set();
    private byNewText: boolean = false;
    // Why the last call was let through, and how many asks found the budget empty.
    lastCall: 'lost' | 'heard' | 'check' | '' = '';
    starved: number = 0;
    private newTextHold: number = NEW_TEXT_HOLD_MS;
    private newTextHoldUntil: number = 0;

    constructor(pacing: LivePacing, now: number) {
        this.pacing = pacing;
        this.tokens = pacing.burst;
        this.tokenAt = now;
        this.motionWait = pacing.motionWaitMs;
    }

    private refill(now: number): void {
        this.tokens = Math.min(this.pacing.burst, this.tokens + (now - this.tokenAt) * this.pacing.perMinute / 60000);
        this.tokenAt = now;
    }

    // Labels on screen after a render, where ids seen before keep their age.
    labelsShown(ids: number[], now: number): void {
        const next = new Map<number, number>();
        for (const id of ids) next.set(id, this.bornAt.get(id) ?? now);
        this.bornAt = next;
    }

    // An OCR pass came back with or without a change in the labels.
    passDone(now: number, changed: boolean, keepMotionWait: boolean = false): void {
        if (changed) {
            this.newTextHold = NEW_TEXT_HOLD_MS;
            if (!keepMotionWait) this.motionWait = this.pacing.motionWaitMs;
        } else if (this.byNewText) {
            // Scenery that stood still for a moment looked like text, so believe the next such report later.
            this.newTextHoldUntil = now + this.newTextHold;
            this.newTextHold = Math.min(this.newTextHold * 2, NEW_TEXT_HOLD_MAX_MS);
        }
        this.byNewText = false;
    }

    // False for a while after a report of new text turned out to be scenery.
    trustsNewText(now: number): boolean {
        return now >= this.newTextHoldUntil;
    }

    // A label that vanished right after it appeared sat on moving text, and going after it would ping-pong.
    private lostTextWaiting(regions: TranslatedRegion[], now: number): boolean {
        const lost = regions.filter(r => r.lost && !r.silent && r.liveId !== undefined && r.lostAt !== undefined);
        this.lostIds = lost.map(r => r.liveId as number);
        for (const id of this.chased) if (!this.lostIds.includes(id)) this.chased.delete(id);
        return lost.some(r => {
            const id = r.liveId as number, lostAt = r.lostAt as number;
            return !this.chased.has(id) && now - lostAt >= LOST_CONFIRM_MS
                && lostAt - (this.bornAt.get(id) ?? lostAt) >= MATURE_LABEL_MS;
        });
    }

    // True means: run OCR now, the call is already paid for.
    tick(now: number, motion: LiveMotion, lastOcrAt: number, regions: TranslatedRegion[], newText: boolean = false): boolean {
        this.refill(now);
        const lostText = this.lostTextWaiting(regions, now);
        let check = this.owed;
        if (motion === 'settled') {
            this.motionStartAt = null;
            this.motionWait = this.pacing.motionWaitMs;
            check = true;
        } else if (motion === 'motion') {
            if (this.motionStartAt === null) this.motionStartAt = now;
            if (now - Math.max(this.motionStartAt, lastOcrAt) >= this.motionWait) {
                check = true;
                this.motionWait = Math.min(this.motionWait * 2, this.pacing.motionWaitMaxMs);
            }
        } else if (motion === 'no_motion') {
            this.motionStartAt = null;
        }
        const lost = lostText && now - lastOcrAt >= this.pacing.lostGapMs;
        // The helper saw a line of text come to rest that the motion gate may never report.
        const heard = newText && now >= this.newTextHoldUntil && now - lastOcrAt >= NEW_TEXT_GAP_MS;
        if (!check && !lost && !heard) return false;
        // A moved picture only may have new text, while a lost label or a new line does, so those get the call first.
        const sure = lost || heard || now - lastOcrAt >= this.pacing.checkMaxGapMs;
        if (this.tokens < (sure ? 1 : 1 + this.pacing.reserve)) {
            if (check) this.owed = true;
            this.starved++;
            return false;
        }
        this.spend(now);
        this.byNewText = heard && !lost;
        this.lastCall = lost ? 'lost' : heard ? 'heard' : 'check';
        return true;
    }

    // For OCR passes that start outside tick(), such as a button press: they run even on an empty budget.
    spend(now: number): void {
        this.refill(now);
        this.tokens = Math.max(-2, this.tokens - 1);
        this.owed = false;
        this.chased = new Set(this.lostIds);
    }
}

export interface LiveDebugSwitches {
    noNewText?: boolean;
    noHint?: boolean;
    noDoubtReads?: boolean;
    noSettleRead?: boolean;
    carry?: boolean;
    noAdrift?: boolean;
    noDecor?: boolean;
    noWaitReset?: boolean;
    noSteadyBox?: boolean;
    pacing?: Partial<LivePacing>;
}

// Test hooks behind the hand-set live_debug setting: a log of what the live loop did, and switches for comparing variants.
export class LiveDebug {
    switches: LiveDebugSwitches = {};
    events: Array<Record<string, unknown>> = [];
    private last: Map<string, string> = new Map();

    constructor(readonly logic: unknown) {}

    log(type: string, data: Record<string, unknown> = {}): void {
        if (this.events.length >= 12000) this.events.splice(0, 2000);
        this.events.push({ t: Date.now(), type, ...data });
    }

    // Logs only when the value differs from the last one of its type.
    change(type: string, data: Record<string, unknown>): void {
        const key = JSON.stringify(data);
        if (this.last.get(type) === key) return;
        this.last.set(type, key);
        this.log(type, data);
    }
}
