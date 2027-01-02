// Overlay.tsx - Handles overlay components and UI

import { BsCheckLg } from "react-icons/bs";
import { VFC, useEffect, useLayoutEffect, useState, useReducer, useRef, useCallback, useMemo } from "react";
import { TranslatedRegion } from "./TextTranslator";
import { regionLineCount, regionLineHeight } from "./TextRecognizer";
import type { TextRegion } from "./TextRecognizer";
import {
    BOX_PAD_X, GROUND_COLS, LABEL_LINE_HEIGHT, LABEL_PAD_X, backdropMoved, eraseText, evenPlates, inkRows, inkedLook, isErased, labelPaint, labelSpot, layoutLabels, lightStrokes, paintWiped, readBackdrop, sampleLook,
    textIsLight, turnedPlace, turnedRect,
} from "./LabelLook";
import type { Backdrop, FontCut, GlyphReach, Glyphs, LabelInput, LabelLook, LabelSpot, LabelStyle, LayoutMemory, Measure, Wiped } from "./LabelLook";
import { applyLabelInk, rectTouchesBlocks } from "./LiveLabels";
import type { LabelPercents } from "./LiveLabels";
import { hasTakenOff, wholeRegion } from "./Beside";
import type { Side } from "./Beside";
import { StatusFrame, StatusTab } from "./StatusTab";
import type { BorderStyle, ControlKeys, ScreenRect, TabPlace, TabStatus } from "./StatusTab";
import { CompositionRequest, UIComposition } from "./UIComposition";
import type { ProgressInfo } from "./Input";
import { logger } from "./Logger";
import { autoFont, buildTranslatedFontFamily, ensureFontLoaded, resolveFontStyleCSS } from "./fonts";
import type { FontStyleOption } from "./fonts";
import { t } from "./i18n";

export type HorizontalTextAlignment = 'auto' | 'left' | 'right' | 'center' | 'justify';

export type WordPick = { word: string; translation: string };

// Words a learner would look up: letters and digits, with inner apostrophes and hyphens kept and surrounding punctuation dropped.
export const tokenizeWords = (text: string): string[] =>
    (text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || []).filter(t => /\p{L}/u.test(t));

const KeyChip: VFC<{ label: string }> = ({ label }) => (
    <span style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        minWidth: "20px",
        height: "20px",
        padding: "0 8px",
        borderRadius: "999px",
        background: "rgba(255,255,255,0.16)",
        fontSize: "11px",
        fontWeight: 600,
        lineHeight: 1,
        whiteSpace: "nowrap",
    }}>
        {label}
    </span>
);

const GLASS_PAD = 3;
// The page draws no font smaller than this.
const MIN_FONT_PX = 8;
const MAX_FONT_PX = 34;
// Letters need this many pixels of the screen to be readable, however few of the page's own that is.
const MIN_SCREEN_PX = 12;
const DECK_PAGE = { width: 854, height: 480 };
// The line is the same everywhere, but a shadow on a calm panel would only look like dirt around the plate.
const glassEdge = ({ light, scene }: LabelSpot) => (light
    ? `inset 0 0 0 0.67px rgba(255,255,255,0.22), inset 0 1.3px 0 rgba(255,255,255,${0.1 * scene}), 0 1px 4px rgba(0,0,0,${0.35 * scene})`
    : `inset 0 0 0 0.67px rgba(0,0,0,0.18), 0 1px 4px rgba(0,0,0,${0.25 * scene})`);

// The game behind a label, blurred.
const PlateGlass: VFC<{ spot: LabelSpot, wider: [number, number], opacity: number }> = ({ spot, wider, opacity }) => (
    <div style={{
        position: 'absolute',
        inset: `0 ${-wider[1]}px 0 ${-wider[0]}px`,
        borderRadius: 'inherit',
        backgroundImage: `url(${spot.glass})`,
        backgroundSize: '100% 100%',
        opacity,
        pointerEvents: 'none',
        boxShadow: glassEdge(spot),
    }} />
);

// Text without a plate has a shadow, never a glow: dark text stays as it is.
const TEXT_SHADOW = '0 0 1.5px rgba(0,0,0,0.95), 0 0 2px rgba(0,0,0,0.9), 0 1px 3px rgba(0,0,0,0.8), 0 0 7px rgba(0,0,0,0.65)';
const TEXT_SHADOW_ON_PANEL = '0 1px 2px rgba(0,0,0,0.6)';

// What the screenshot looks like under its labels.
interface ShotLook {
    looks: Array<LabelLook | null>;
    backdrop: Backdrop | null;
}
const NO_SHOT: ShotLook = { looks: [], backdrop: null };

interface ShotText {
    rect: TextRegion['rect'];
    look: LabelLook | null;
    wiped: Wiped | null;
}

// The pixels of one screenshot and what was found under its texts, so that each text is looked at only once.
class ShotReader {
    readonly width: number;
    readonly height: number;
    readonly pixels: Uint8ClampedArray;
    private readonly texts = new Map<string, ShotText>();

    constructor(img: HTMLImageElement, readonly image: string, readonly wipes: boolean) {
        const canvas = img.ownerDocument.createElement('canvas');
        this.width = canvas.width = img.naturalWidth;
        this.height = canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('no canvas for the screenshot');
        ctx.drawImage(img, 0, 0);
        this.pixels = ctx.getImageData(0, 0, this.width, this.height).data;
    }

    read(region: TextRegion): ShotText {
        const { rect, inks, text, letters, angle } = region, lines = regionLineCount(region);
        const key = JSON.stringify([rect, inks, text, letters, angle, lines]);
        const known = this.texts.get(key);
        if (known) return known;
        // OCR boxes clip strokes, so the capture helper looks two pixels around them as well.
        const wide = { left: rect.left - 2, top: rect.top - 2, right: rect.right + 2, bottom: rect.bottom + 2 };
        const sampled = sampleLook(this.pixels, this.width, this.height, wide);
        let look = sampled && inkedLook(sampled, inks, text, undefined, letters);
        let wiped: Wiped | null = null;
        const erase = (by: LabelLook) => eraseText(this.pixels, this.width, this.height, rect, lines, by, angle,
            angle ? undefined : letters?.map(r => ({ top: rect.top + r.top, foot: rect.top + r.foot })));
        if (look && !look.flat && look.fg && !textIsLight(look)) {
            const light = lightStrokes(this.pixels, erase(look), this.width, wide, look.bg);
            if (light) look = { ...look, fg: light, accents: undefined };
        }
        if (look && this.wipes && (!look.flat || look.fg)) {
            wiped = erase(look);
            look = { ...look, filled: wiped.mean };
        }
        const found = { rect: wide, look, wiped };
        this.texts.set(key, found);
        return found;
    }
}

// holding: Live already loads, but the button that starts it is still held.
export type LiveStatus = 'holding' | 'starting' | 'on';

// Frame-pixel box of text the capture helper saw before OCR has read it.
export type LiveHint = TranslatedRegion['rect'];

// Other translations of a label, found by what the game says and what the label shows.
export type ShorterTexts = ReadonlyMap<string, string[]>;
export const shorterKey = (region: TranslatedRegion): string => `${region.text}\u0000${region.translatedText}`;

// Enhanced ImageState to handle translated text regions
export class ImageState {
    private visible = false;
    private imageData = "";
    private translatedRegions: TranslatedRegion[] = [];
    private loading = false;
    private processingStep = ""; // Added to track current processing step
    private processingIsError = false;
    // Non-zero fills the tab's strip over this many ms.
    private processingCountdownMs = 0;
    private loadingIndicatorTimer: ReturnType<typeof setTimeout> | null = null; // Timer for delayed indicator
    private translationsVisible = true; // New property to track translation visibility
    private fontScale = 1.0;
    private allowLabelGrowth = false;
    private shorterTexts: ShorterTexts = new Map();
    private translatedTextAlignment: HorizontalTextAlignment = 'auto';
    private translatedTextFontFamily = "";
    private labelLanguage = "";
    private labelOpacity = 1;
    private shotLabelStyle: LabelStyle = 'none';
    private liveLabelStyle: LabelStyle = 'glass';
    private backdrop: Backdrop | null = null;
    private coming: TextRegion[] = [];
    private borderStyle: BorderStyle = 'round';
    private tabPlace: TabPlace = 'center';
    private translatedTextFontStyle: FontStyleOption = 'auto';
    private liveMode: boolean = false;
    private liveFrameDims: { width: number; height: number } | null = null;
    private labelsStale: boolean = false;
    private liveStatus: LiveStatus | null = null;
    private liveHint: LiveHint | null = null;
    private userHidden: boolean = false;
    private gameFrozen: boolean | null = false;
    private dictionaryEnabled: boolean = false;
    private controlKeys: ControlKeys = { toggle: [], retry: [], close: [], closeNeedsHold: false };
    private onStateChangedListeners: Array<(visible: boolean, imageData: string, regions: TranslatedRegion[], loading: boolean, processingStep: string, processingIsError: boolean, translationsVisible: boolean, fontScale: number, allowLabelGrowth: boolean, translatedTextAlignment: HorizontalTextAlignment, translatedTextFontFamily: string, translatedTextFontStyle: FontStyleOption, liveMode: boolean, liveFrameDims: { width: number; height: number } | null, labelsStale: boolean, liveStatus: LiveStatus | null, userHidden: boolean, dictionaryEnabled: boolean, controlKeys: ControlKeys, processingCountdownMs: number, liveHint: LiveHint | null) => void> = [];

    onStateChanged(callback: (visible: boolean, imageData: string, regions: TranslatedRegion[], loading: boolean, processingStep: string, processingIsError: boolean, translationsVisible: boolean, fontScale: number, allowLabelGrowth: boolean, translatedTextAlignment: HorizontalTextAlignment, translatedTextFontFamily: string, translatedTextFontStyle: FontStyleOption, liveMode: boolean, liveFrameDims: { width: number; height: number } | null, labelsStale: boolean, liveStatus: LiveStatus | null, userHidden: boolean, dictionaryEnabled: boolean, controlKeys: ControlKeys, processingCountdownMs: number, liveHint: LiveHint | null) => void): void {
        this.onStateChangedListeners.push(callback);
    }

    offStateChanged(callback: (visible: boolean, imageData: string, regions: TranslatedRegion[], loading: boolean, processingStep: string, processingIsError: boolean, translationsVisible: boolean, fontScale: number, allowLabelGrowth: boolean, translatedTextAlignment: HorizontalTextAlignment, translatedTextFontFamily: string, translatedTextFontStyle: FontStyleOption, liveMode: boolean, liveFrameDims: { width: number; height: number } | null, labelsStale: boolean, liveStatus: LiveStatus | null, userHidden: boolean, dictionaryEnabled: boolean, controlKeys: ControlKeys, processingCountdownMs: number, liveHint: LiveHint | null) => void): void {
        const index = this.onStateChangedListeners.indexOf(callback);
        if (index !== -1) {
            this.onStateChangedListeners.splice(index, 1);
        }
    }

    // Show the overlay with loading indicator immediately
    startLoading(step: string = t('overlay.capturing')): void {
        // Set internal state immediately
        this.visible = true;
        this.loading = true;
        this.processingStep = step;
        this.processingIsError = false;
        this.processingCountdownMs = 0;
        this.translationsVisible = true; // Reset to visible when starting new translation

        // Clear any existing timer
        if (this.loadingIndicatorTimer) {
            clearTimeout(this.loadingIndicatorTimer);
            this.loadingIndicatorTimer = null;
        }

        // Show loading indicator immediately - no stealth mode
        // This ensures the overlay has visible content which properly maintains UI composition
        this.notifyListeners();
    }

    // Toggle translation visibility (user action; system hides go through setTranslationsVisible)
    toggleTranslationsVisibility(): void {
        this.translationsVisible = !this.translationsVisible;
        this.userHidden = !this.translationsVisible;
        logger.debug('ImageState', `Translations visibility toggled to: ${this.translationsVisible}`);
        this.notifyListeners();
    }

    setTranslationsVisible(visible: boolean): void {
        if (this.translationsVisible === visible) return;
        this.translationsVisible = visible;
        this.notifyListeners();
    }

    // Getter for translation visibility state
    areTranslationsVisible(): boolean {
        return this.translationsVisible;
    }

    isUserHidden(): boolean {
        return this.userHidden;
    }

    getRegions(): TranslatedRegion[] {
        return this.translatedRegions;
    }

    setLiveMode(active: boolean): void {
        if (this.liveMode === active) return;
        this.liveMode = active;
        this.liveHint = null;
        this.backdrop = null;
        this.notifyListeners();
    }

    // Dims labels while a press-triggered recheck runs, so the user sees the plugin reacting.
    setLabelsStale(stale: boolean): void {
        if (this.labelsStale === stale) return;
        this.labelsStale = stale;
        this.notifyListeners();
    }

    setLiveStatus(status: LiveStatus | null): void {
        if (this.liveStatus === status) return;
        this.liveStatus = status;
        this.notifyListeners();
    }

    getLiveStatus(): LiveStatus | null {
        return this.liveStatus;
    }

    // The capture helper reports per label whether its text is still on screen.
    applyLiveInk(ink: LabelPercents): void {
        if (!this.liveMode || this.translatedRegions.length === 0) return;
        const regions = applyLabelInk(this.translatedRegions, ink, Date.now());
        if (regions !== this.translatedRegions) {
            this.translatedRegions = regions;
            this.notifyListeners();
        }
    }

    // The frame size comes along because a hint may be the first thing live mode draws.
    getLiveHint(): LiveHint | null {
        return this.liveHint;
    }

    setLiveHint(hint: LiveHint | null, frameDims: { width: number; height: number } | null = null): boolean {
        const was = this.liveHint;
        if (!hint && !was) return false;
        if (hint && was && hint.left === was.left && hint.top === was.top && hint.right === was.right && hint.bottom === was.bottom) return false;
        this.liveHint = hint;
        if (hint && frameDims && !this.liveFrameDims) this.liveFrameDims = frameDims;
        this.notifyListeners();
        return true;
    }

    // OCR is about 300 ms behind, so labels over a changed block are stale until it catches up.
    markLiveRegionsPendingInBlocks(blocks: number[]): boolean {
        if (!this.liveMode || !this.liveFrameDims || this.translatedRegions.length === 0) return false;
        const dims = this.liveFrameDims;
        let changed = false;
        const next = this.translatedRegions.map(r => {
            // Tracked labels are hidden by their own strokes, which a moving background does not fool.
            if (r.pending || r.tracked) return r;
            if (!rectTouchesBlocks(r.rect, blocks, dims)) return r;
            changed = true;
            // translatedText stays so reconciliation can restore the label if the text didn't really change.
            return { ...r, pending: true };
        });
        if (!changed) return false;
        this.translatedRegions = next;
        this.notifyListeners();
        return true;
    }

    // Silent while the overlay is closed: listeners take a hidden overlay as the sign to let the game go.
    setGameFrozen(frozen: boolean | null): void {
        if (this.gameFrozen === frozen) return;
        this.gameFrozen = frozen;
        if (this.visible) this.notifyListeners();
    }

    isGameFrozen(): boolean | null {
        return this.gameFrozen;
    }

    setFontScale(scale: number): void {
        this.fontScale = scale;
        this.notifyListeners();
    }

    getFontScale(): number {
        return this.fontScale;
    }

    setAllowLabelGrowth(allow: boolean): void {
        this.allowLabelGrowth = allow;
        this.notifyListeners();
    }

    getAllowLabelGrowth(): boolean {
        return this.allowLabelGrowth;
    }

    getShorterTexts(): ShorterTexts {
        return this.shorterTexts;
    }

    setShorterTexts(texts: ShorterTexts): void {
        this.shorterTexts = texts;
        this.notifyListeners();
    }

    setDictionaryEnabled(enabled: boolean): void {
        this.dictionaryEnabled = enabled;
        this.notifyListeners();
    }

    isDictionaryEnabled(): boolean {
        return this.dictionaryEnabled;
    }

    setControlKeys(keys: ControlKeys): void {
        this.controlKeys = keys;
        this.notifyListeners();
    }

    setTranslatedTextAlignment(alignment: HorizontalTextAlignment): void {
        this.translatedTextAlignment = alignment;
        this.notifyListeners();
    }

    getTranslatedTextAlignment(): HorizontalTextAlignment {
        return this.translatedTextAlignment;
    }

    setTranslatedTextFontFamily(fontFamily: string): void {
        this.translatedTextFontFamily = fontFamily;
        this.notifyListeners();
    }

    getTranslatedTextFontFamily(): string {
        return this.translatedTextFontFamily;
    }

    setLabelLanguage(language: string): void {
        this.labelLanguage = language;
        this.notifyListeners();
    }

    getLabelLanguage(): string {
        return this.labelLanguage;
    }

    setLabelOpacity(opacity: number): void {
        this.labelOpacity = opacity;
        this.notifyListeners();
    }

    getLabelOpacity(): number {
        return this.labelOpacity;
    }

    setLabelStyle(mode: 'screenshot' | 'live', style: LabelStyle): void {
        if (mode === 'live') this.liveLabelStyle = style;
        else this.shotLabelStyle = style;
        this.notifyListeners();
    }

    getLabelStyle(): LabelStyle {
        return this.liveMode ? this.liveLabelStyle : this.shotLabelStyle;
    }

    getBackdrop(): Backdrop | null {
        return this.backdrop;
    }

    // Drawn with the next labels. Tells whether the game under those on screen looks different now.
    setBackdrop(backdrop: Backdrop | null, newLabels: boolean): boolean {
        const was = this.backdrop, dims = this.liveFrameDims;
        const moved = newLabels || !was || !backdrop || !dims ? was !== backdrop : this.translatedRegions.some(r => !!r.look && !r.lost
            && backdropMoved(was, backdrop, {
                left: r.rect.left / dims.width, top: r.rect.top / dims.height,
                width: (r.rect.right - r.rect.left) / dims.width, height: (r.rect.bottom - r.rect.top) / dims.height,
            }));
        if (moved) this.backdrop = backdrop;
        return moved;
    }

    setBorderStyle(style: BorderStyle): void {
        this.borderStyle = style;
        this.notifyListeners();
    }

    getBorderStyle(): BorderStyle {
        return this.borderStyle;
    }

    setTabPlace(place: TabPlace): void {
        this.tabPlace = place;
        this.notifyListeners();
    }

    getTabPlace(): TabPlace {
        return this.tabPlace;
    }

    setTranslatedTextFontStyle(style: FontStyleOption): void {
        this.translatedTextFontStyle = style;
        this.notifyListeners();
    }

    getTranslatedTextFontStyle(): FontStyleOption {
        return this.translatedTextFontStyle;
    }

    // Update the current processing step
    updateProcessingStep(step: string, isError: boolean = false, countdownMs: number = 0): void {
        this.processingStep = step;
        this.processingIsError = isError;
        this.processingCountdownMs = countdownMs;
        // Update the loading state and keep the current image displayed
        this.loading = true;
        // Force immediate update
        this.notifyListeners();
    }

    showImage(imageData: string): void {
        // Clear any pending timer
        if (this.loadingIndicatorTimer) {
            clearTimeout(this.loadingIndicatorTimer);
            this.loadingIndicatorTimer = null;
        }

        // Always set a fresh image data - don't reuse old data
        this.imageData = imageData;

        // Clear any previous translations
        this.translatedRegions = [];
        this.coming = [];

        // Ensure the overlay is visible
        this.visible = true;

        // Reset translations visibility to true for new image
        this.translationsVisible = true;

        // Set loading state based on whether we're in the middle of processing
        this.loading = this.processingStep !== "";

        logger.debug('ImageState', `Showing new image, length: ${imageData.length}, loading: ${this.loading}, step: ${this.processingStep}`);

        // Notify all listeners about the state change
        this.notifyListeners();
    }

    showTranslatedImage(imageData: string, regions: TranslatedRegion[], preserveVisibilityState: boolean = false, liveFrameDims: { width: number; height: number } | null = null, failed: boolean = false): void {
        if (liveFrameDims) {
            this.liveFrameDims = liveFrameDims;
        }
        // Clear any pending timer
        if (this.loadingIndicatorTimer) {
            clearTimeout(this.loadingIndicatorTimer);
            this.loadingIndicatorTimer = null;
        }

        // Always set fresh image data
        this.imageData = imageData;

        // Set the translated regions
        this.translatedRegions = regions;
        this.coming = [];

        // Ensure the overlay is visible
        this.visible = true;

        // Live mode replays this per tick; don't override a user's hidden-labels choice there
        if (!preserveVisibilityState) {
            this.translationsVisible = true;
        }

        // Turn off loading state and clear processing step
        this.loading = false;
        this.processingStep = "";
        this.processingIsError = failed;
        this.processingCountdownMs = 0;

        logger.info('ImageState', `Showing translated image with ${regions.length} text regions`);

        this.notifyListeners();
    }

    // Texts of the screenshot that are being translated.
    setComing(regions: TextRegion[]): void {
        this.coming = regions;
        this.notifyListeners();
    }

    getComing(): TextRegion[] {
        return this.coming;
    }

    // The same labels with something added to them.
    setRegions(regions: TranslatedRegion[]): void {
        this.translatedRegions = regions;
        this.notifyListeners();
    }

    hideImage(): void {
        // Clear any pending timer
        if (this.loadingIndicatorTimer) {
            clearTimeout(this.loadingIndicatorTimer);
            this.loadingIndicatorTimer = null;
        }

        // Reset all state properties
        this.visible = false;
        this.loading = false;
        this.processingStep = "";
        this.processingIsError = false;
        this.processingCountdownMs = 0;
        this.translationsVisible = true; // Reset to default when hiding
        this.liveMode = false;
        this.liveFrameDims = null;
        this.labelsStale = false;
        this.liveStatus = null;
        this.liveHint = null;
        this.userHidden = false;

        // Important: Clear the image data and regions to prevent reuse
        this.imageData = "";
        this.translatedRegions = [];
        this.coming = [];

        logger.debug('ImageState', 'Hiding image and clearing all state');

        this.notifyListeners();
    }

    private notifyListeners(): void {
        for (const callback of this.onStateChangedListeners) {
            callback(this.visible, this.imageData, this.translatedRegions, this.loading, this.processingStep, this.processingIsError, this.translationsVisible, this.fontScale, this.allowLabelGrowth, this.translatedTextAlignment, this.translatedTextFontFamily, this.translatedTextFontStyle, this.liveMode, this.liveFrameDims, this.labelsStale, this.liveStatus, this.userHidden, this.dictionaryEnabled, this.controlKeys, this.processingCountdownMs, this.liveHint);
        }
    }

    isVisible(): boolean {
        return this.visible;
    }

    isLoading(): boolean {
        return this.loading;
    }

    getCurrentStep(): string {
        return this.processingStep;
    }
}

// Steam's page is the screen rounded up to whole CSS pixels, so its last row and column of pixels can lie off the screen.
const sizeOnScreen = (page: number, dpr: number): number => {
    let size = 0;
    for (let px = Math.floor((page - 1) * dpr) + 1; px <= page * dpr + 0.001; px++) {
        // Of the few sizes that round up to this page, a display has the one a high power of two divides.
        if ((px & -px) >= (size & -size)) size = px;
    }
    return size > 0 ? size / dpr : page;
};

const MEASURE_CACHE_MAX = 4000;

interface FontReach {
    glyphs: Glyphs;
    ascent: number;
    descent: number;
}
interface FontCaches {
    widths: Map<string, Map<string, number>>;
    reaches: Map<string, FontReach>;
    cuts: Map<string, FontCut[]>;
}
const fontCaches = new WeakMap<Document, FontCaches>();

function cachesOf(doc: Document): FontCaches {
    let caches = fontCaches.get(doc);
    if (!caches) fontCaches.set(doc, caches = { widths: new Map(), reaches: new Map(), cuts: new Map() });
    return caches;
}

// Widths come from a canvas in the overlay's own document, the only place where the label font is sure to be loaded.
function labelMeasure(doc: Document, font: string): Measure {
    const fonts = cachesOf(doc).widths;
    let cache = fonts.get(font);
    if (!cache) fonts.set(font, cache = new Map());
    const widths = cache;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
        ctx = doc.createElement('canvas').getContext('2d');
        if (ctx) ctx.font = font;
    } catch {
        ctx = null;
    }
    return (text: string) => {
        const hit = widths.get(text);
        if (hit !== undefined) return hit;
        const width = ctx
            ? ctx.measureText(text).width / 100
            : [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2E7F ? 1 : ch === ' ' ? 0.28 : 0.55), 0);
        if (widths.size >= MEASURE_CACHE_MAX) widths.clear();
        widths.set(text, width);
        return width;
    };
}

// How far the letters of a text reach, which its width does not tell.
function labelReach(doc: Document, font: string): FontReach | undefined {
    const { reaches } = cachesOf(doc), known = reaches.get(font);
    if (known) return known;
    const ctx = doc.createElement('canvas').getContext('2d');
    if (!ctx) return undefined;
    ctx.font = font;
    const cache = new Map<string, GlyphReach>();
    const { fontBoundingBoxAscent, fontBoundingBoxDescent } = ctx.measureText('Hg');
    const made: FontReach = {
        ascent: fontBoundingBoxAscent / 100,
        descent: fontBoundingBoxDescent / 100,
        glyphs: text => {
            const hit = cache.get(text);
            if (hit) return hit;
            const m = ctx.measureText(text);
            const reach = {
                up: m.actualBoundingBoxAscent / 100, down: m.actualBoundingBoxDescent / 100,
                left: -m.actualBoundingBoxLeft / 100, right: m.actualBoundingBoxRight / 100,
            };
            if (cache.size >= MEASURE_CACHE_MAX) cache.clear();
            cache.set(text, reach);
            return reach;
        },
    };
    reaches.set(font, made);
    return made;
}

const CUT_WEIGHTS = [400, 500, 700];
const INK_PX = 48;

// The label font from light to heavy, with what each letter covers at that weight.
function labelCuts(doc: Document, family: string): FontCut[] | undefined {
    const { cuts } = cachesOf(doc), known = cuts.get(family);
    if (known) return known;
    const canvas = doc.createElement('canvas');
    const size = canvas.width = canvas.height = INK_PX * 2;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    const made: FontCut[] = [];
    for (const weight of CUT_WEIGHTS) {
        const font = `normal ${weight} 100px ${family}`, reach = labelReach(doc, font);
        if (!reach) return undefined;
        const covered = new Map<string, [ink: number, edges: number]>();
        const letter = (c: string): [ink: number, edges: number] => {
            const known = covered.get(c);
            if (known !== undefined) return known;
            ctx.clearRect(0, 0, size, size);
            ctx.font = `normal ${weight} ${INK_PX}px ${family}`;
            ctx.fillText(c, INK_PX / 2, INK_PX * 1.4);
            const { data } = ctx.getImageData(0, 0, size, size);
            let ink = 0, edges = 0;
            for (let i = 7; i < data.length; i += 4) {
                ink += data[i];
                edges += Math.abs(data[i] - data[i - 4]) / 2;
            }
            const made: [number, number] = [ink / 255 / INK_PX ** 2, edges / 255 / INK_PX];
            covered.set(c, made);
            return made;
        };
        const total = (text: string) => [...text].reduce(([ink, edges], c) => {
            const [i, e] = c.trim() ? letter(c) : [0, 0];
            return [ink + i, edges + e];
        }, [0, 0]);
        made.push({
            weight, measure: labelMeasure(doc, font), glyphs: reach.glyphs,
            ink: text => total(text)[0],
            stroke: text => total(text)[0] / Math.max(1e-6, total(text)[1]),
        });
    }
    cuts.set(family, made);
    return made;
}

// Overlay component to display translated text
export const TranslatedTextOverlay: VFC<{
    visible: boolean,
    imageData: string,
    regions: TranslatedRegion[],
    coming?: TextRegion[],
    loading: boolean,
    processingStep: string,
    processingIsError: boolean,
    processingCountdownMs: number,
    translationsVisible: boolean,
    fontScale: number,
    allowLabelGrowth: boolean,
    translatedTextAlignment: HorizontalTextAlignment,
    translatedTextFontFamily: string,
    labelLanguage: string,
    labelOpacity: number,
    labelStyle: LabelStyle,
    liveBackdrop: Backdrop | null,
    borderStyle: BorderStyle,
    tabPlace: TabPlace,
    translatedTextFontStyle: FontStyleOption,
    liveMode: boolean,
    liveFrameDims: { width: number; height: number } | null,
    labelsStale: boolean,
    liveStatus: LiveStatus | null,
    liveHint: LiveHint | null,
    userHidden: boolean,
    gameFrozen: boolean | null,
    controlKeys: ControlKeys,
    onAddToDictionary?: (region: TranslatedRegion, pick?: WordPick) => Promise<boolean> | void,
    onRemoveFromDictionary?: (region: TranslatedRegion, word?: string) => Promise<boolean>,
    onGetSavedFlags?: (regions: TranslatedRegion[]) => Promise<boolean[]>,
    onCheckWordsSaved?: (words: string[]) => Promise<boolean[]>,
    onTranslateWord?: (word: string) => Promise<string | null>,
    shorterTexts?: ShorterTexts,
    onTooLong?: (regions: TranslatedRegion[]) => void,
    subscribeSelectionMode?: (cb: (active: boolean) => void) => void,
    unsubscribeSelectionMode?: (cb: (active: boolean) => void) => void,
    subscribeNavButton?: (cb: (name: string) => void) => void,
    unsubscribeNavButton?: (cb: (name: string) => void) => void,
    onExitSelection?: () => void,
    subscribeProgress?: (cb: (info: ProgressInfo) => void) => void,
    unsubscribeProgress?: (cb: (info: ProgressInfo) => void) => void,
    subscribeToggleHeld?: (cb: (held: boolean) => void) => void,
    unsubscribeToggleHeld?: (cb: (held: boolean) => void) => void,
    // Drawn as an example inside the settings: nothing goes over the game and nothing takes a tap.
    preview?: boolean,
    // The screen the example pretends to fill, because the page this code runs in is 1x1 until the overlay is mounted.
    previewScreen?: { width: number; height: number },
    // How much the example is shrunk on its page, so sizes measured there are divided by it.
    previewScale?: number
}> = ({ visible, imageData, regions, coming, loading, processingStep, processingIsError, processingCountdownMs, translationsVisible, fontScale, allowLabelGrowth, translatedTextAlignment, translatedTextFontFamily, labelLanguage, labelOpacity, labelStyle, liveBackdrop, borderStyle, tabPlace, translatedTextFontStyle, liveMode, liveFrameDims, labelsStale, liveStatus, liveHint, userHidden, gameFrozen, controlKeys, onAddToDictionary, onRemoveFromDictionary, onGetSavedFlags, onCheckWordsSaved, onTranslateWord, shorterTexts, onTooLong, subscribeSelectionMode, unsubscribeSelectionMode, subscribeNavButton, unsubscribeNavButton, onExitSelection, subscribeProgress, unsubscribeProgress, subscribeToggleHeld, unsubscribeToggleHeld, preview, previewScreen, previewScale = 1 }) => {
    // Composition layer is handled by CompositionRequest below -- only mounted when visible

    // Ref to the screenshot image element
    const imgRef = useRef<HTMLImageElement>(null);

    // This code runs in SharedJSContext, whose own window is 1x1, while the overlay is drawn in another one.
    const overlayRootRef = useRef<HTMLDivElement>(null);
    const getPage = (): Window => overlayRootRef.current?.ownerDocument.defaultView ?? window;
    const getViewport = () => {
        if (previewScreen) return { vw: previewScreen.width, vh: previewScreen.height };
        const { innerWidth, innerHeight, devicePixelRatio } = getPage();
        return { vw: sizeOnScreen(innerWidth, devicePixelRatio), vh: sizeOnScreen(innerHeight, devicePixelRatio) };
    };
    const { vw: screenWidth, vh: screenHeight } = getViewport();
    const dpr = getPage().devicePixelRatio;
    const [, redraw] = useReducer((n: number) => n + 1, 0);

    // State to track actual rendered image dimensions
    const [imageDimensions, setImageDimensions] = useState({ width: 0, height: 0 });

    // State to track the natural (original) image dimensions from the screenshot
    const [naturalDimensions, setNaturalDimensions] = useState({ width: 1280, height: 800 });

    // An example sets its picture's width itself, so a new size never tells that the picture has loaded.
    const [exampleLoads, setExampleLoads] = useState(0);

    const [savedRegions, setSavedRegions] = useState<boolean[]>([]);
    const [confirm, setConfirm] = useState<{ index: number; text: string } | null>(null);
    const [selectionActive, setSelectionActive] = useState<boolean>(false);
    const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);
    const [peek, setPeek] = useState<boolean>(false);
    // Word strip under the highlighted line; translation is undefined while loading and null when it failed.
    const [wordPick, setWordPick] = useState<{ openId: number; index: number; tokens: string[]; wordIdx: number; saved: boolean[]; translation: string | null | undefined } | null>(null);
    const wordOpenId = useRef(0);
    const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const labelRefs = useRef<Array<HTMLDivElement | null>>([]);
    const layoutMemory = useRef<{ font: string; labels: LayoutMemory }>({ font: '', labels: new Map() });
    // Screenshot mode: what is under each label, read from the screenshot itself.
    const [shot, setShot] = useState<ShotLook>(NO_SHOT);
    const erasedRef = useRef<HTMLCanvasElement>(null);
    const shotReader = useRef<ShotReader | null>(null);
    const tooLong = useRef<TranslatedRegion[]>([]);
    tooLong.current = [];
    useEffect(() => { if (tooLong.current.length) onTooLong?.(tooLong.current); });
    const spotsMade = useRef<{ backdrop: Backdrop | null; spots: Map<string, LabelSpot | null> }>({ backdrop: null, spots: new Map() });
    const [, setFontEpoch] = useState(0);

    const clearConfirm = () => {
        if (confirmTimer.current) clearTimeout(confirmTimer.current);
        setConfirm(null);
    };

    useEffect(() => {
        clearConfirm();
        setSavedRegions([]);
        setWordPick(null);
        if (!onGetSavedFlags || regions.length === 0 || regions.every(r => r.pending)) return;
        let cancelled = false;
        onGetSavedFlags(regions).then(flags => { if (!cancelled) setSavedRegions(flags || []); }).catch(() => {});
        return () => { cancelled = true; };
    }, [regions]);

    const confirmInPlace = (index: number, text: string) => {
        setConfirm({ index, text });
        if (confirmTimer.current) clearTimeout(confirmTimer.current);
        confirmTimer.current = setTimeout(() => setConfirm(null), 1200);
    };

    const handleAddToDictionary = async (index: number, region: TranslatedRegion) => {
        const ok = onAddToDictionary ? await onAddToDictionary(region) : false;
        if (ok !== false) {
            setSavedRegions(prev => { const next = [...prev]; next[index] = true; return next; });
            confirmInPlace(index, t('overlay.addedToDict'));
        }
    };

    const handleRemoveFromDictionary = async (index: number, region: TranslatedRegion) => {
        const ok = onRemoveFromDictionary ? await onRemoveFromDictionary(region) : false;
        if (ok) {
            setSavedRegions(prev => { const next = [...prev]; next[index] = false; return next; });
            confirmInPlace(index, t('overlay.removedFromDict'));
        }
    };

    const toggleDictionary = (index: number, region: TranslatedRegion) => {
        // A carried translation belongs to a shorter text.
        if (region.carried) return;
        if (savedRegions[index]) handleRemoveFromDictionary(index, region);
        else handleAddToDictionary(index, region);
    };

    const openWordPick = (index: number, tokens: string[]) => {
        const openId = ++wordOpenId.current;
        setWordPick({ openId, index, tokens, wordIdx: 0, saved: tokens.map(() => false), translation: undefined });
        onCheckWordsSaved?.(tokens)
            .then(flags => setWordPick(p => (p && p.openId === openId) ? { ...p, saved: flags || p.saved } : p))
            .catch(() => {});
    };

    const toggleWord = async () => {
        if (!wordPick) return;
        const { openId, index, tokens, wordIdx, saved, translation } = wordPick;
        const region = regions[index];
        if (!region) return;
        const word = tokens[wordIdx];
        const mark = (val: boolean) => setWordPick(p => (p && p.openId === openId)
            ? { ...p, saved: p.saved.map((s, i) => i === wordIdx ? val : s) }
            : p);
        if (saved[wordIdx]) {
            const ok = onRemoveFromDictionary ? await onRemoveFromDictionary(region, word) : false;
            if (ok) {
                mark(false);
                confirmInPlace(index, t('overlay.removedWord', { word }));
            }
            return;
        }
        if (!translation) return;
        const ok = onAddToDictionary ? await onAddToDictionary(region, { word, translation }) : false;
        if (ok !== false) {
            mark(true);
            confirmInPlace(index, t('overlay.savedWord', { word }));
        }
    };

    // Fetch the highlighted word's translation after a short pause so d-pad scrubbing doesn't fire a request per step.
    useEffect(() => {
        if (!wordPick) return;
        const { openId, wordIdx } = wordPick;
        const word = wordPick.tokens[wordIdx];
        setWordPick(p => (p && p.openId === openId) ? { ...p, translation: undefined } : p);
        const timer = setTimeout(() => {
            const apply = (tr: string | null) => setWordPick(p => (p && p.openId === openId && p.wordIdx === wordIdx) ? { ...p, translation: tr } : p);
            if (!onTranslateWord) {
                apply(null);
                return;
            }
            onTranslateWord(word).then(apply).catch(() => apply(null));
        }, 300);
        return () => clearTimeout(timer);
    }, [wordPick?.openId, wordPick?.wordIdx]);

    // Center of a rendered label, or null if it isn't on screen (pending/unmounted).
    const labelCenter = (index: number): { x: number; y: number } | null => {
        const el = labelRefs.current[index];
        if (!el || regions[index]?.pending) return null;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return null;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };

    // Closest selectable label to screen center, used as the entry highlight.
    const nearestToCenter = (): number | null => {
        const { vw, vh } = getViewport();
        const cx = vw / 2, cy = vh / 2;
        let best = -1, bestD = Infinity;
        for (let i = 0; i < regions.length; i++) {
            const c = labelCenter(i);
            if (!c) continue;
            const d = (c.x - cx) ** 2 + (c.y - cy) ** 2;
            if (d < bestD) { bestD = d; best = i; }
        }
        return best === -1 ? null : best;
    };

    // Nearest label in a d-pad direction; perpendicular drift is penalized so the highlight tracks the axis.
    const nextInDirection = (from: number, dir: 'up' | 'down' | 'left' | 'right'): number | null => {
        const origin = labelCenter(from);
        if (!origin) return nearestToCenter();
        let best = -1, bestCost = Infinity;
        for (let i = 0; i < regions.length; i++) {
            if (i === from) continue;
            const c = labelCenter(i);
            if (!c) continue;
            const dx = c.x - origin.x, dy = c.y - origin.y;
            let along = 0, perp = 0;
            if (dir === 'right') { along = dx; perp = Math.abs(dy); }
            else if (dir === 'left') { along = -dx; perp = Math.abs(dy); }
            else if (dir === 'down') { along = dy; perp = Math.abs(dx); }
            else { along = -dy; perp = Math.abs(dx); }
            if (along <= 0) continue;
            const cost = along + perp * 2;
            if (cost < bestCost) { bestCost = cost; best = i; }
        }
        return best === -1 ? null : best;
    };

    // Latest-state handler for controller events, refreshed each render to avoid stale closures.
    const navHandler = (name: string) => {
        if (!selectionActive) return;
        if (name === 'Y') {
            setPeek(p => !p);
            return;
        }
        if (wordPick) {
            if (name === 'B') {
                setWordPick(null);
                return;
            }
            if (name === 'A') {
                toggleWord();
                return;
            }
            if (name === 'X') {
                const line = regions[wordPick.index];
                if (line && !line.pending) toggleDictionary(wordPick.index, line);
                return;
            }
            if (name === 'DPAD_LEFT' || name === 'DPAD_RIGHT') {
                const step = name === 'DPAD_LEFT' ? -1 : 1;
                setWordPick(p => p ? { ...p, wordIdx: Math.min(p.tokens.length - 1, Math.max(0, p.wordIdx + step)) } : p);
                return;
            }
            // Up and down leave the word strip and move between lines as usual.
            if (name !== 'DPAD_UP' && name !== 'DPAD_DOWN') return;
            setWordPick(null);
        }
        if (name === 'B') {
            onExitSelection?.();
            return;
        }
        if (name === 'A') {
            const idx = highlightedIndex;
            if (idx === null) return;
            const region = regions[idx];
            if (!region || region.pending) return;
            const tokens = tokenizeWords(region.text);
            if (tokens.length > 1) openWordPick(idx, tokens);
            else toggleDictionary(idx, region);
            return;
        }
        if (name === 'X') {
            const idx = highlightedIndex;
            if (idx === null) return;
            const region = regions[idx];
            if (region && !region.pending) toggleDictionary(idx, region);
            return;
        }
        const dir = name === 'DPAD_UP' ? 'up' : name === 'DPAD_DOWN' ? 'down'
            : name === 'DPAD_LEFT' ? 'left' : name === 'DPAD_RIGHT' ? 'right' : null;
        if (!dir) return;
        setHighlightedIndex(prev => {
            const base = prev ?? nearestToCenter();
            if (base === null) return null;
            const next = nextInDirection(base, dir);
            return next ?? base;
        });
    };
    const navHandlerRef = useRef(navHandler);
    navHandlerRef.current = navHandler;

    useEffect(() => {
        if (!subscribeSelectionMode || !unsubscribeSelectionMode) return;
        const cb = (active: boolean) => setSelectionActive(active);
        subscribeSelectionMode(cb);
        return () => unsubscribeSelectionMode(cb);
    }, [subscribeSelectionMode, unsubscribeSelectionMode]);

    useEffect(() => {
        if (!selectionActive) {
            setHighlightedIndex(null);
            setWordPick(null);
            setPeek(false);
            clearConfirm();
            return;
        }
        setHighlightedIndex(nearestToCenter());
        if (!subscribeNavButton || !unsubscribeNavButton) return;
        const cb = (name: string) => navHandlerRef.current(name);
        subscribeNavButton(cb);
        return () => unsubscribeNavButton(cb);
    }, [selectionActive, subscribeNavButton, unsubscribeNavButton]);

    // Load font as a side-effect (network request / DOM injection)
    useEffect(() => {
        ensureFontLoaded(translatedTextFontFamily);
    }, [translatedTextFontFamily]);

    // Live mode ships no image; the backend-provided frame size drives the scaling math instead.
    useEffect(() => {
        if (liveFrameDims && liveFrameDims.width > 0 && liveFrameDims.height > 0) {
            setNaturalDimensions(prev =>
                (prev.width === liveFrameDims.width && prev.height === liveFrameDims.height) ? prev : liveFrameDims
            );
        }
    }, [liveFrameDims]);

    const liveBox = (liveMode && !imageData && liveFrameDims && liveFrameDims.width > 0 && liveFrameDims.height > 0)
        ? (() => {
            const ar = liveFrameDims.width / liveFrameDims.height;
            const { vw, vh } = getViewport();
            return vw / vh > ar
                ? { width: Math.round(vh * ar), height: Math.round(vh) }
                : { width: Math.round(vw), height: Math.round(vw / ar) };
        })()
        : null;

    const readerOf = (img: HTMLImageElement): ShotReader => {
        const last = shotReader.current, wipes = labelStyle === 'none';
        return last && last.image === imageData && last.wipes === wipes ? last : new ShotReader(img, imageData, wipes);
    };

    // The wait for the translation is long enough to read the colours, so the labels are drawn right after it.
    useEffect(() => {
        const img = imgRef.current;
        if (!coming?.length) {
            shotReader.current = null;
            return;
        }
        if (liveMode || !imageData || !img || !img.complete || !img.naturalWidth) return;
        try {
            const reader = shotReader.current = readerOf(img);
            coming.forEach(region => reader.read(region));
        } catch (error) {
            logger.debug('Overlay', 'Label colours could not be read ahead', error);
        }
    }, [liveMode, imageData, coming, imageDimensions.width, labelStyle]);

    // Before the labels are painted, or they would show on plain plates first.
    useLayoutEffect(() => {
        const img = imgRef.current;
        if (liveMode || !imageData || !img || !img.complete || !img.naturalWidth || regions.length === 0) {
            setShot(NO_SHOT);
            return;
        }
        try {
            const reader = readerOf(img), { width, height } = reader;
            const texts = regions.map(region => reader.read(region));
            const erased = erasedRef.current;
            if (erased) {
                erased.width = width;
                erased.height = height;
            }
            const out = erased?.getContext('2d');
            const clean = out?.createImageData(width, height);
            const pixels = clean ? reader.pixels.slice() : reader.pixels;
            if (out && clean) {
                texts.forEach(({ wiped }, i) => {
                    if (!wiped || regions[i].silent) return;
                    paintWiped(clean.data, wiped);
                    paintWiped(pixels, wiped);
                });
                out.putImageData(clean, 0, 0);
            }
            const needed = texts.some(({ look }) => look && (labelStyle === 'glass' || !look.flat || (out && look.fg)));
            setShot({
                // An even ground is erased too, and only where pieces of letters are left the label keeps its plate.
                looks: texts.map(({ rect, look }) => (out && look?.flat && look.fg && isErased(pixels, width, height, rect, look.bg) ? { ...look, erased: true } : look)),
                backdrop: !needed || labelStyle === 'solid' ? null
                    : out ? readBackdrop(pixels, width, height, [], GROUND_COLS)
                    : readBackdrop(pixels, width, height, texts.map(({ rect, look }, i) => ({ rect: turnedRect(rect, regions[i].angle ?? 0), look }))),
            });
        } catch (error) {
            logger.debug('Overlay', 'Label colours could not be read from the screenshot', error);
            setShot(NO_SHOT);
        }
    }, [liveMode, imageData, regions, imageDimensions.width, labelStyle, exampleLoads]);

    // A web font that arrives late changes every measured width.
    useEffect(() => {
        const doc = overlayRootRef.current?.ownerDocument;
        const fonts = doc?.fonts;
        if (!doc || !fonts || !fonts.addEventListener) return;
        const onLoaded = () => {
            fontCaches.delete(doc);
            layoutMemory.current.labels.clear();
            setFontEpoch(n => n + 1);
        };
        fonts.addEventListener('loadingdone', onLoaded);
        return () => fonts.removeEventListener('loadingdone', onLoaded);
    }, []);

    // Pure computation — no side-effects
    const translatedOverlayFontFamily = useMemo(
        () => {
            const resolved = buildTranslatedFontFamily(translatedTextFontFamily, labelLanguage);
            logger.debug('Overlay', `Font resolved: "${translatedTextFontFamily}" → "${resolved}"`);
            return resolved;
        },
        [translatedTextFontFamily, labelLanguage]
    );

    const formattedImageData = imageData && imageData.startsWith('data:')
        ? imageData
        : imageData ? `data:image/png;base64,${imageData}` : "";

    // Update image dimensions when the image loads or window resizes
    const updateImageDimensions = useCallback(() => {
        if (imgRef.current) {
            const seen = imgRef.current.getBoundingClientRect();
            const rect = { width: seen.width / previewScale, height: seen.height / previewScale };
            setImageDimensions(prev => {
                if (prev.width === rect.width && prev.height === rect.height) return prev;
                logger.debug('Overlay', `Rendered image dimensions: ${rect.width}x${rect.height}`);
                return { width: rect.width, height: rect.height };
            });

            const natWidth = imgRef.current.naturalWidth;
            const natHeight = imgRef.current.naturalHeight;
            if (natWidth > 0 && natHeight > 0) {
                setNaturalDimensions(prev => {
                    if (prev.width === natWidth && prev.height === natHeight) return prev;
                    logger.debug('Overlay', `Natural image dimensions: ${natWidth}x${natHeight}`);
                    return { width: natWidth, height: natHeight };
                });
            }
        }
    }, [previewScale]);

    // Plugging in a monitor changes the size of the page.
    useEffect(() => {
        const page = getPage();
        redraw();
        page.addEventListener('resize', redraw);
        return () => page.removeEventListener('resize', redraw);
    }, []);

    useLayoutEffect(updateImageDimensions, [screenWidth, screenHeight, previewScale]);

    // Function to calculate the scaling factor based on actual rendered image size
    function getScalingFactor() {
        if (liveBox && liveFrameDims) {
            const widthFactor = liveBox.width / liveFrameDims.width;
            const heightFactor = liveBox.height / liveFrameDims.height;
            return { widthFactor, heightFactor, generalFactor: (widthFactor + heightFactor) / 2 };
        }
        // Use natural image dimensions as base (the actual screenshot resolution)
        // OCR coordinates are based on these dimensions
        const baseWidth = naturalDimensions.width;
        const baseHeight = naturalDimensions.height;

        // Use actual rendered image dimensions if available
        let renderedWidth = imageDimensions.width;
        let renderedHeight = imageDimensions.height;

        // Fallback: try to get dimensions from the img element directly
        if ((renderedWidth === 0 || renderedHeight === 0) && imgRef.current) {
            const rect = imgRef.current.getBoundingClientRect();
            renderedWidth = rect.width / previewScale;
            renderedHeight = rect.height / previewScale;
        }

        // Final fallback: use viewport dimensions if image not yet loaded
        if (renderedWidth === 0 || renderedHeight === 0) {
            // Calculate based on viewport while maintaining aspect ratio
            const { vw: viewportWidth, vh: viewportHeight } = getViewport();
            const aspectRatio = baseWidth / baseHeight;

            if (viewportWidth / viewportHeight > aspectRatio) {
                // Viewport is wider - height is the constraint
                renderedHeight = viewportHeight;
                renderedWidth = viewportHeight * aspectRatio;
            } else {
                // Viewport is taller - width is the constraint
                renderedWidth = viewportWidth;
                renderedHeight = viewportWidth / aspectRatio;
            }
        }

        return {
            widthFactor: renderedWidth / baseWidth,
            heightFactor: renderedHeight / baseHeight,
            generalFactor: ((renderedWidth / baseWidth) + (renderedHeight / baseHeight)) / 2
        };
    }

    // Where the translated text sits on the screen, so the tab can keep off it.
    const textRects: ScreenRect[] = (() => {
        if (!visible || regions.length === 0) return [];
        const { vw, vh } = getViewport();
        const box = liveBox ?? { width: imageDimensions.width || vw, height: imageDimensions.height || vh };
        const offX = (vw - box.width) / 2;
        const offY = (vh - box.height) / 2;
        const { widthFactor, heightFactor } = getScalingFactor();
        // The tab would jump with every label that comes in, so it keeps off all of them from the start.
        return regions.filter(r => coming?.length || (!r.silent && !r.lost)).map(r => ({
            left: offX + r.rect.left * widthFactor,
            top: offY + r.rect.top * heightFactor,
            right: offX + r.rect.right * widthFactor,
            bottom: offY + r.rect.bottom * heightFactor,
        }));
    })();

    // The answer comes a moment later and is nearly always yes, so the tab does not wait for it.
    const frozenForPicking = gameFrozen !== false;
    const tabStatus = ((): TabStatus | null => {
        if (visible && loading && processingStep) {
            return processingIsError ? { kind: 'error', text: processingStep } : { kind: 'busy', text: processingStep, fillMs: processingCountdownMs };
        }
        if (selectionActive) return { kind: 'picking', live: liveStatus !== null, frozen: frozenForPicking };
        if (liveStatus === 'holding' || liveStatus === 'starting') return { kind: 'live-starting' };
        if (liveStatus === 'on') {
            return userHidden ? { kind: 'live-original' } : { kind: 'live', working: regions.some(r => r.carried || (r.pending && !r.translatedText)) };
        }
        if (!visible || !imageData) return null;
        return translationsVisible ? { kind: 'translated', frozen: gameFrozen === true, failed: processingIsError } : { kind: 'original', frozen: gameFrozen === true };
    })();
    // A press that is let go too early would flash the frame around the whole screen.
    const framed = borderStyle !== 'off' && liveStatus !== 'holding';
    // The part of the screen the picture fills, in whole pixels of the display.
    const pictureArea = ((): ScreenRect => {
        const gap = (screen: number, picture: number): number => {
            const space = imageData && picture > 0 ? (screen - picture) / 2 : 0;
            // A picture that misses the edge by a fraction of a pixel still fills the screen.
            return space >= 1 ? Math.round(space * dpr) / dpr : 0;
        };
        const left = gap(screenWidth, imageDimensions.width);
        const top = gap(screenHeight, imageDimensions.height);
        return { left, top, right: screenWidth - left, bottom: screenHeight - top };
    })();

    return (
        <>
        {(visible || liveStatus !== null) && !preview && <CompositionRequest level={UIComposition.Notification} />}
        <div id={preview ? undefined : 'translation-overlay'}
             ref={overlayRootRef}
             style={{
                 height: `${screenHeight}px`,
                 width: `${screenWidth}px`,
                 display: "flex",
                 justifyContent: "center",
                 alignItems: "center",
                 zIndex: 7002,
                 position: "fixed",
                 top: 0,
                 left: 0,
                 backgroundColor: "transparent",
                 opacity: (visible || liveStatus !== null) ? 1 : 0,
                 pointerEvents: visible && !preview ? "auto" : "none",
             }}>

            <style>{`
                @keyframes dtSkeletonSweep {
                    0% { background-position: 200% 0; }
                    100% { background-position: -200% 0; }
                }
                @keyframes dtHintPulse {
                    0%, 100% { opacity: 0.6; }
                    50% { opacity: 1; }
                }
            `}</style>

            {selectionActive && (() => {
                const hi = highlightedIndex !== null ? regions[highlightedIndex] : null;
                const hiSaved = highlightedIndex !== null && !!savedRegions[highlightedIndex];
                const multiWord = !!hi && !hi.pending && tokenizeWords(hi.text).length > 1;
                const peekLabel = peek ? 'Show labels' : 'Peek';
                const lineLabel = (saved: boolean) => saved ? 'Remove line' : 'Save line';
                const keys: Array<[string, string]> = wordPick
                    ? [['D-pad', 'Word'], ['A', wordPick.saved[wordPick.wordIdx] ? 'Remove word' : (wordPick.translation === undefined ? 'Translating...' : wordPick.translation === null ? 'No translation' : 'Save word')], ['X', lineLabel(!!savedRegions[wordPick.index])], ['Y', peekLabel], ['B', 'Back']]
                    : [['D-pad', 'Navigate'], ['A', multiWord ? 'Pick word' : (hiSaved ? 'Remove' : 'Save')], ...(multiWord ? [['X', lineLabel(hiSaved)] as [string, string]] : []), ['Y', peekLabel], ['B', 'Exit']];
                const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
                return (
                    <div style={{
                        position: "absolute",
                        top: "26px",
                        left: "50%",
                        transform: "translateX(-50%)",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        gap: "6px",
                        background: "rgba(0, 0, 0, 0.8)",
                        padding: "8px 16px",
                        borderRadius: "12px",
                        color: "#ffffff",
                        fontSize: "12px",
                        fontFamily: '"Motiva Sans", system-ui, sans-serif',
                        zIndex: 7004,
                        pointerEvents: "none",
                        boxShadow: "0 2px 8px rgba(0,0,0,0.3)",
                    }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "16px" }}>
                            {keys.map(([btn, label]) => (
                                <span key={btn} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                    <KeyChip label={btn} />
                                    <span style={{ opacity: 0.85 }}>{label}</span>
                                </span>
                            ))}
                        </div>
                        {hi && !hi.pending && (
                            <div style={{ maxWidth: "70vw", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                                <span style={{ color: "#f2c94c", fontWeight: 600 }}>{flat(hi.text)}</span>
                                <span style={{ opacity: 0.6 }}> → </span>
                                <span style={{ color: "#6fcf97" }}>{flat(hi.translatedText || '')}</span>
                            </div>
                        )}
                    </div>
                );
            })()}

            {/* Screenshot with Translations. Live mode has no image: the container is sized from the frame dimensions instead. */}
            {(imageData || liveBox || liveStatus !== null) && (
                <div style={{
                    position: "relative",
                    ...(liveBox
                        ? { width: `${liveBox.width}px`, height: `${liveBox.height}px` }
                        : { maxHeight: `${screenHeight}px`, maxWidth: `${screenWidth}px` }),
                }}>
                    {framed && <StatusFrame status={tabStatus} rounded={borderStyle === 'round'} area={pictureArea} dpr={dpr} subscribeProgress={subscribeProgress} unsubscribeProgress={unsubscribeProgress} />}
                    {imageData && (
                    <img
                        ref={imgRef}
                        src={formattedImageData}
                        onLoad={() => {
                            updateImageDimensions();
                            if (previewScreen) setExampleLoads(n => n + 1);
                        }}
                        style={{
                            display: "block",
                            // A zoomed example is bigger than the picture itself, so it is stretched to the screen.
                            width: previewScreen ? `${Math.min(screenWidth, screenHeight * naturalDimensions.width / naturalDimensions.height)}px` : undefined,
                            maxHeight: `${screenHeight}px`,
                            maxWidth: `${screenWidth}px`,
                            objectFit: "contain",
                            backgroundColor: liveMode ? "transparent" : "rgba(0, 0, 0, 0.15)",
                            imageRendering: "pixelated",
                            opacity: liveMode ? 0 : 1
                        }}
                        alt="Screenshot"
                    />
                    )}

                    {/* The same screenshot without the letters under the labels. */}
                    {imageData && !liveMode && labelStyle === 'none' && regions.length > 0 && (
                        <canvas ref={erasedRef} style={{
                            position: 'absolute',
                            left: 0,
                            top: 0,
                            width: `${imageDimensions.width}px`,
                            height: `${imageDimensions.height}px`,
                            imageRendering: 'pixelated',
                            visibility: translationsVisible && !peek ? 'visible' : 'hidden',
                            pointerEvents: 'none',
                        }} />
                    )}

                    {/* New text the helper has seen and OCR has not read yet: drawn first, so labels stay on top. */}
                    {liveMode && liveHint && translationsVisible && !userHidden && !selectionActive && !peek && (() => {
                        const { widthFactor, heightFactor } = getScalingFactor();
                        return (
                            <div style={{
                                position: 'absolute',
                                left: `${Math.round(liveHint.left * widthFactor)}px`,
                                top: `${Math.round(liveHint.top * heightFactor)}px`,
                                width: `${Math.round((liveHint.right - liveHint.left) * widthFactor)}px`,
                                height: `${Math.round((liveHint.bottom - liveHint.top) * heightFactor)}px`,
                                borderRadius: '4px',
                                // See-through: the game's own text stays readable until its translation is there.
                                backgroundColor: 'rgba(12, 14, 18, 0.45)',
                                overflow: 'hidden',
                                pointerEvents: 'none',
                                animation: 'dtHintPulse 1.2s ease-in-out infinite',
                            }}>
                                <div style={{
                                    position: 'absolute',
                                    inset: 0,
                                    background: 'linear-gradient(90deg, rgba(255,255,255,0.04) 25%, rgba(255,255,255,0.22) 50%, rgba(255,255,255,0.04) 75%)',
                                    backgroundSize: '200% 100%',
                                    animation: 'dtSkeletonSweep 1.1s linear infinite',
                                }} />
                            </div>
                        );
                    })()}

                    {/* Overlay translated text boxes with adaptive font sizing */}
                    {translationsVisible && (() => {
                        const { widthFactor, heightFactor, generalFactor } = getScalingFactor();
                        const padX = BOX_PAD_X;
                        const gap = 2;
                        const imgWidth = (liveBox ? liveBox.width : imageDimensions.width) || getViewport().vw;
                        const imgHeight = (liveBox ? liveBox.height : imageDimensions.height) || getViewport().vh;
                        const markerSize = Math.max(10, Math.round(11 * generalFactor));

                        // Pre-compute scaled rects for collision detection
                        // Free overlay px up to the thing beside the text, a hair less so that the label does not touch it.
                        const freeTo = (region: TranslatedRegion, side: Side, past = false) => {
                            const thing = region[side], gap = thing && past && thing.past !== undefined ? thing.past : thing?.gap;
                            return gap == null ? Infinity : Math.max(0, gap * widthFactor - 0.7);
                        };
                        const scaled = regions.map(region => {
                            // A taller pad makes the plates of neighbouring rows overlap.
                            const padY = Math.max(1, Math.min(4, Math.round(regionLineHeight(region) * heightFactor * 0.15)));
                            const padLeft = Math.min(padX, freeTo(region, 'before')), padRight = Math.min(padX, freeTo(region, 'after'));
                            const walled = padLeft < padX || padRight < padX;
                            const x0 = region.rect.left * widthFactor - padLeft, x1 = region.rect.right * widthFactor + padRight;
                            const left = padLeft < padX ? Math.ceil(x0) : Math.round(x0);
                            return {
                                left,
                                top: Math.round(region.rect.top * heightFactor - padY),
                                width: walled ? Math.max(4, Math.floor(x1 - left)) : Math.round((region.rect.right - region.rect.left) * widthFactor + padX * 2),
                                height: Math.round((region.rect.bottom - region.rect.top) * heightFactor + padY * 2),
                            };
                        });

                        // An icon this near belongs to the text, which grows away from it.
                        const standsBy = (region: TranslatedRegion, side: Side) => !!region[side]?.icon && region[side]!.gap <= regionLineHeight(region);
                        // Rows of a tight list touch with their padding and still do not stand beside each other.
                        const sameRow = (i: number, j: number) => {
                            const a = regions[i].rect, b = regions[j].rect;
                            return Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.2 * Math.min(a.bottom - a.top, b.bottom - b.top);
                        };
                        // For each label, find how far it can grow in both directions
                        const roomOf = (i: number, past = false) => {
                            const rect = scaled[i];
                            let maxRight = Math.min(imgWidth, regions[i].rect.right * widthFactor + freeTo(regions[i], 'after', past));
                            let minLeft = Math.max(0, regions[i].rect.left * widthFactor - freeTo(regions[i], 'before', past));
                            let maxBottom = imgHeight;
                            const rectBottom = rect.top + rect.height;

                            for (let j = 0; j < scaled.length; j++) {
                                if (i === j || regions[j].lost) continue;
                                const other = scaled[j];

                                // Check vertical overlap
                                if (sameRow(i, j)) {
                                    // Neighbor to the right
                                    if (other.left > rect.left) {
                                        maxRight = Math.min(maxRight, other.left - gap);
                                    }
                                    // Neighbor to the left
                                    if (other.left < rect.left) {
                                        minLeft = Math.max(minLeft, other.left + other.width + gap);
                                    }
                                }
                                // Neighbor below, in the same columns
                                if (other.top >= rect.top + rect.height / 2
                                    && rect.left < other.left + other.width && rect.left + rect.width > other.left) {
                                    maxBottom = Math.min(maxBottom, other.top - gap);
                                }
                            }

                            return {
                                left: Math.max(0, rect.left - minLeft),
                                right: Math.max(0, maxRight - (rect.left + rect.width)),
                                down: Math.max(0, maxBottom - rectBottom),
                            };
                        };
                        const rooms = scaled.map((_, i) => roomOf(i));

                        const fontStyle = resolveFontStyleCSS(translatedTextFontStyle, !!autoFont(translatedTextFontFamily, labelLanguage));
                        const labelFont = `${fontStyle.fontStyle} ${fontStyle.fontWeight} 100px ${translatedOverlayFontFamily}`;
                        // The probe starts at the text, the room at the padded box around it.
                        const reachOf = (i: number, past = false) => {
                            const reach = (regions[i].look ?? shot.looks[i])?.reach;
                            const padY = (scaled[i].height - (regions[i].rect.bottom - regions[i].rect.top) * heightFactor) / 2;
                            return reach && {
                                left: Math.max(0, Math.min(reach.left * widthFactor, freeTo(regions[i], 'before', past)) - padX),
                                right: Math.max(0, Math.min(reach.right * widthFactor, freeTo(regions[i], 'after', past)) - padX),
                                down: Math.max(0, reach.down * heightFactor - padY),
                            };
                        };
                        // The label as it would stand with nothing beside it, so what was taken off the text goes back into it.
                        const plainOf = (region: TranslatedRegion, i: number): Partial<LabelInput> | undefined => {
                            if (!region.before && !region.after) return undefined;
                            const { rect, text, translatedText } = wholeRegion(region), own = scaled[i];
                            const look = region.look ?? shot.looks[i], reach = reachOf(i);
                            const left = Math.round(rect.left * widthFactor - padX), width = Math.round((rect.right - rect.left) * widthFactor + padX * 2);
                            let minLeft = 0, maxRight = imgWidth;
                            scaled.forEach((other, j) => {
                                if (j === i || regions[j].lost || !sameRow(i, j)) return;
                                if (other.left > own.left) maxRight = Math.min(maxRight, other.left - gap);
                                else minLeft = Math.max(minLeft, other.left + other.width + gap);
                            });
                            return {
                                box: { left, width, top: own.top, height: own.height },
                                room: { left: Math.max(0, left - minLeft), right: Math.max(0, maxRight - left - width), down: rooms[i].down },
                                reach: look?.reach && reach && {
                                    left: Math.max(0, (look.reach.left - region.rect.left + rect.left) * widthFactor - padX),
                                    right: Math.max(0, (look.reach.right - rect.right + region.rect.right) * widthFactor - padX),
                                    down: reach.down,
                                },
                                ...(hasTakenOff(region) ? { text: translatedText, source: text } : {}),
                            };
                        };
                        const kept = layoutMemory.current;
                        if (kept.font !== labelFont || !liveMode) kept.labels.clear();
                        kept.font = labelFont;
                        const spareOf = (region: TranslatedRegion) => {
                            const { rect } = wholeRegion(region);
                            return Math.max(0, (rect.right - rect.left - region.rect.right + region.rect.left) * widthFactor);
                        };
                        const labelDoc = overlayRootRef.current?.ownerDocument ?? document;
                        const pageScale = Math.max(1, Math.min(screenWidth / DECK_PAGE.width, screenHeight / DECK_PAGE.height));
                        const maxFont = MAX_FONT_PX * pageScale;
                        const fontReach = labelReach(labelDoc, labelFont);
                        const layouts = layoutLabels(regions.map((region, i): LabelInput => ({
                            box: scaled[i],
                            text: region.translatedText || region.text,
                            source: region.text,
                            lineCount: regionLineCount(region),
                            rowsAlign: region.alignment,
                            beside: region.before?.text || standsBy(region, 'before') ? 'left' : region.after?.text || standsBy(region, 'after') ? 'right' : undefined,
                            spare: spareOf(region),
                            plain: plainOf(region, i),
                            lineHeight: regionLineHeight(region) * heightFactor,
                            room: rooms[i],
                            reach: reachOf(i),
                            past: region.before?.past !== undefined || region.after?.past !== undefined ? { room: roomOf(i, true), reach: reachOf(i, true) } : undefined,
                            shorter: shorterTexts?.get(shorterKey(region)),
                            fixed: region.pending,
                            [region.angle ? 'slanted' : 'letters']: region.letters?.map(r => ({
                                text: r.text,
                                left: (region.rect.left + r.left) * widthFactor, right: (region.rect.left + r.right) * widthFactor,
                                top: (region.rect.top + r.top) * heightFactor, foot: (region.rect.top + r.foot) * heightFactor, ink: r.ink, stroke: r.stroke, free: r.free,
                            })),
                            key: region.liveId !== undefined ? `${region.labelKey ?? region.liveId}` : undefined,
                            // Sets the sizes of its list already, so the labels before it do not change when it comes.
                            hidden: region.lost || (region.silent && !region.waiting),
                        })), {
                            measure: labelMeasure(labelDoc, labelFont),
                            glyphs: fontReach?.glyphs,
                            cuts: translatedTextFontStyle === 'auto' ? labelCuts(labelDoc, translatedOverlayFontFamily) : undefined,
                            fontScale,
                            align: translatedTextAlignment,
                            grow: allowLabelGrowth,
                            bounds: { width: imgWidth, height: imgHeight },
                            minFont: Math.max(MIN_FONT_PX, MIN_SCREEN_PX / dpr),
                            maxFont,
                            pageScale,
                            memory: liveMode ? kept.labels : undefined,
                        });

                        tooLong.current = regions.filter((region, i) => layouts[i].tooLong && !region.pending && !region.waiting);

                        const backdrop = liveMode ? liveBackdrop : shot.backdrop;
                        const made = spotsMade.current;
                        if (made.backdrop !== backdrop) made.spots.clear();
                        made.backdrop = backdrop;
                        const spotFor = (look: LabelLook | null | undefined, left: number, top: number, width: number, height: number, angle: number, inPlace: boolean) => {
                            // Under two pixels the picture is not laid out yet, and boxes in shares of it come out huge.
                            if (!backdrop || !look || (look.flat && !look.erased && labelStyle !== 'glass') || labelStyle === 'solid' || imgWidth < 2 || imgHeight < 2) return null;
                            const key = [labelStyle, left, top, width, height, angle, inPlace, look.bg, look.fg, look.flat, !!look.reach, look.accents?.map(a => a.colour.join()).join(';')].join();
                            let spot = made.spots.get(key);
                            if (spot === undefined) {
                                const box = { left: left / imgWidth, top: top / imgHeight, width: width / imgWidth, height: height / imgHeight };
                                made.spots.set(key, spot = labelSpot(look, backdrop, box, labelStyle, angle, inPlace));
                            }
                            return spot;
                        };

                        let plates = layouts;
                        const panelBeside = (index: number, side: -1 | 1, toWall = false) => {
                            const reach = allowLabelGrowth ? null : reachOf(index), own = plates[index], box = scaled[index], { rect } = regions[index];
                            if (own.plain) return 0;
                            const wall = side > 0 ? rect.right * widthFactor + freeTo(regions[index], 'after') - own.left - own.width
                                : own.left - rect.left * widthFactor + freeTo(regions[index], 'before');
                            const panel = toWall ? wall : !reach ? GLASS_PAD : side > 0 ? reach.right - (own.left + own.width - box.left - box.width) : reach.left - (box.left - own.left);
                            return Math.max(0, Math.min(panel, wall));
                        };
                        // Text must not touch the line around its glass, so the plate takes a little room beside it where there is some.
                        const widerBy = (index: number, side: -1 | 1) => plates.reduce((most, other, j) => {
                            const own = plates[index];
                            if (j === index || !other.lines.length || other.top >= own.top + own.height || other.top + other.height <= own.top) return most;
                            const apart = side > 0 ? other.left - own.left - own.width : own.left - other.left - other.width;
                            return apart < -own.width / 2 ? most : Math.max(0, Math.min(most, apart / 2));
                        }, Math.min(GLASS_PAD, panelBeside(index, side)));

                        const inList = (i: number) => layouts[i].lines.length > 0 && !regions[i].lost && !regions[i].silent && !regions[i].angle;
                        const memo = (i: number) => (liveMode ? kept.labels.get(`${regions[i].labelKey ?? regions[i].liveId}`) : undefined);
                        plates = labelStyle === 'glass' ? evenPlates(layouts, inList, i => panelBeside(i, 1), i => panelBeside(i, 1, true), GLASS_PAD, i => memo(i)?.plate) : layouts;
                        plates.forEach((plate, i) => {
                            const known = memo(i);
                            if (known?.layout === layouts[i]) known.plate = plate;
                        });

                        return regions.map((region, index) => {
                            const layout = plates[index];
                            if (region.lost || region.silent || layout.lines.length === 0) return null;
                            const tilt = region.angle ?? 0;
                            const { left, top } = tilt ? turnedPlace(layout, scaled[index], tilt) : layout;
                            const look = region.look ?? shot.looks[index];
                            const { letters } = region, spill = layout.fontSize / 2;
                            // Of bigger letters it is not sure which of the two colours is theirs.
                            const inPlace = !!layout.set && !!letters && layout.lines.length <= letters.length && layout.fontSize <= maxFont && layout.set.x > (region.rect.left + Math.min(...letters.map(r => r.left))) * widthFactor - spill
                                && layout.set.x + layout.set.width < (region.rect.left + Math.max(...letters.map(r => r.right))) * widthFactor + spill;
                            const spot = spotFor(look, left, top, layout.width, layout.height, tilt, inPlace);
                            // A plate that carries on the panel under the text has the panel's own colour.
                            const paint = labelPaint(look?.reach && !spot && labelStyle === 'none' ? { ...look, flat: true } : look, labelOpacity);
                            const inked = look?.accents && region.inks
                                ? inkRows(layout.lines, [region.translatedText, ...(shorterTexts?.get(shorterKey(region)) ?? []), wholeRegion(region).translatedText], region.inks.length, look.accents, region.inkWords)
                                : null;
                            const inkColours = spot ? spot.accents : paint.accents;
                            const { squeeze } = layout;
                            // A font the page does not draw is drawn bigger and shrunk.
                            const shrink = Math.min(1, layout.fontSize / MIN_FONT_PX);
                            const narrow = (layout.set?.narrow ?? squeeze?.narrow ?? 1) * shrink;
                            // The baseline goes on a whole screen pixel, as the game's own does, and the browser rounds the font's height the same way.
                            const { set } = layout, dpr = labelDoc.defaultView?.devicePixelRatio || 1;
                            const fontPx = Math.round(layout.fontSize / shrink * 100) / 100;
                            const placed = set && fontReach ? (() => {
                                const up = Math.round(fontReach.ascent * fontPx * dpr) / dpr, down = Math.round(fontReach.descent * fontPx * dpr) / dpr;
                                const onPixel = (v: number) => Math.round(v * dpr) / dpr;
                                const line = onPixel(set.step) / shrink, first = onPixel(set.baseline);
                                // The browser rounds the room above a row down to whole pixels too.
                                const head = (Math.floor((line - up - down) / 2 * dpr) / dpr + up) * shrink;
                                return {
                                    x: set.x - Math.round(left), y: first - head - Math.round(top), line, width: set.width / narrow,
                                    off: set.rows?.map((at, i) => (onPixel(at) - first) / shrink - i * line),
                                };
                            })() : null;
                            // Labels in the bottom quarter get the word strip above them, and the confirm bubble moves below.
                            const stripAbove = scaled[index].top + scaled[index].height > imgHeight * 0.75;

                            const alignmentStyles =
                                layout.align === 'right'
                                    ? { textAlign: 'right' as const, justifyContent: 'flex-end' as const }
                                    : layout.align === 'center'
                                        ? { textAlign: 'center' as const, justifyContent: 'center' as const }
                                        : { textAlign: 'start' as const, justifyContent: 'flex-start' as const };

                            return (
                                <div
                                    key={region.liveId !== undefined ? `live${region.labelKey ?? region.liveId}` : index}
                                    ref={(el) => { labelRefs.current[index] = el; }}
                                    onClick={(onAddToDictionary && !region.pending) ? (ev) => {
                                        ev.stopPropagation();
                                        toggleDictionary(index, region);
                                    } : undefined}
                                    style={{
                                        position: "absolute",
                                        display: 'flex',
                                        justifyContent: squeeze ? 'flex-start' : alignmentStyles.justifyContent,
                                        alignItems: 'center',
                                        left: `${Math.round(left)}px`,
                                        top: `${Math.round(top)}px`,
                                        rotate: tilt ? `${tilt}deg` : undefined,
                                        // The plate follows the text if the browser sets it wider than it was measured. Squeezed text still counts at its full width there.
                                        width: placed ? `${Math.ceil(layout.width)}px` : squeeze ? undefined : 'max-content',
                                        maxWidth: squeeze ? `${Math.ceil(layout.width)}px` : undefined,
                                        height: squeeze ? `${Math.ceil(layout.height)}px` : undefined,
                                        minWidth: `${Math.ceil(layout.width)}px`,
                                        minHeight: `${Math.ceil(layout.height)}px`,
                                        boxSizing: 'border-box',
                                        cursor: onAddToDictionary ? 'pointer' : undefined,

                                        backgroundColor: spot ? undefined : paint.plate,
                                        color: spot?.text ?? paint.text,

                                        padding: `0 ${squeeze?.pad ?? LABEL_PAD_X}px`,
                                        borderRadius: `${Math.max(4, Math.round(5 * generalFactor))}px`,

                                        fontSize: `${placed ? fontPx : Math.round(layout.fontSize / shrink * 10) / 10}px`,
                                        lineHeight: placed ? `${placed.line}px` : layout.rowStep ? `${Math.round(layout.rowStep / shrink * 10) / 10}px` : `${squeeze?.leading ?? LABEL_LINE_HEIGHT}`,
                                        ...fontStyle,
                                        ...(layout.weight ? { fontWeight: layout.weight } : {}),
                                        fontFamily: translatedOverlayFontFamily,

                                        whiteSpace: "nowrap",

                                        opacity: labelsStale ? 0.55 : 1,
                                        // Not opacity: the fade-in animation's forwards fill would override an inline opacity.
                                        visibility: peek ? 'hidden' : 'visible',
                                        transition: "opacity 0.15s ease",

                                        animation: liveMode ? "fadeInLabel 0.12s ease-out forwards" : "fadeInTranslation 0.2s ease-out forwards"
                                    }}
                                >
                                    {spot?.glass && <PlateGlass spot={spot} wider={[widerBy(index, -1), widerBy(index, 1)]} opacity={labelOpacity} />}
                                    {region.pending ? (
                                        <div style={{
                                            position: 'absolute',
                                            top: '2px', left: '2px', right: '2px', bottom: '2px',
                                            borderRadius: 'inherit',
                                            background: 'linear-gradient(90deg, rgba(255,255,255,0.07) 25%, rgba(255,255,255,0.22) 50%, rgba(255,255,255,0.07) 75%)',
                                            backgroundSize: '200% 100%',
                                            animation: 'dtSkeletonSweep 1.1s linear infinite',
                                            pointerEvents: 'none',
                                        }} />
                                    ) : (
                                    <div dir="auto" style={{
                                        position: placed ? 'absolute' : 'relative',
                                        ...(placed ? { left: `${placed.x}px`, top: `${placed.y}px` } : {}),
                                        width: placed ? `${placed.width + 0.5}px` : `${100 / narrow}%`,
                                        flexShrink: squeeze ? 0 : undefined,
                                        transform: narrow < 1 ? `scale(${narrow}, ${shrink})` : undefined,
                                        transformOrigin: placed ? 'left top' : 'left center',
                                        textAlign: alignmentStyles.textAlign,
                                        letterSpacing: set?.spacing ? `${set.spacing}em` : undefined,
                                        textShadow: spot?.light && !spot.glass ? (spot.scene < 0.5 ? TEXT_SHADOW_ON_PANEL : TEXT_SHADOW) : undefined,
                                    }}>
                                        {layout.lines.map((line, row) => (
                                            <div key={row} style={{
                                                ...(layout.align === 'justify' && row < layout.lines.length - 1 ? { textAlignLast: 'justify' as const } : {}),
                                                ...(placed?.off?.[row] ? { position: 'relative' as const, top: `${placed.off[row]}px` } : {}),
                                            }}>{inked?.[row].map(({ text, accent }, i) => (
                                                accent === undefined ? text : <span key={i} style={{ color: inkColours?.[accent] }}>{text}</span>
                                            )) ?? line}</div>
                                        ))}
                                    </div>
                                    )}
                                    {savedRegions[index] && !region.pending && (
                                        <div style={{
                                            position: 'absolute',
                                            top: `${-Math.round(markerSize * 0.4)}px`,
                                            right: `${-Math.round(markerSize * 0.4)}px`,
                                            width: `${markerSize}px`,
                                            height: `${markerSize}px`,
                                            borderRadius: '50%',
                                            background: '#f2c94c',
                                            boxShadow: '0 0 0 2px rgba(0,0,0,0.7)',
                                            display: 'flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            pointerEvents: 'none',
                                        }}>
                                            <BsCheckLg style={{ fontSize: `${Math.round(markerSize * 0.65)}px`, color: '#0a0a0a' }} />
                                        </div>
                                    )}
                                    {selectionActive && highlightedIndex === index && !region.pending && (
                                        <div style={{
                                            position: 'absolute',
                                            top: '-3px', left: '-3px', right: '-3px', bottom: '-3px',
                                            border: '2px solid #f2c94c',
                                            borderRadius: 'inherit',
                                            boxShadow: '0 0 0 2px rgba(0,0,0,0.55)',
                                            pointerEvents: 'none',
                                        }} />
                                    )}
                                    {confirm && confirm.index === index && (
                                        <div style={{
                                            position: 'absolute',
                                            ...(wordPick && wordPick.index === index && stripAbove
                                                ? { top: 'calc(100% + 4px)' }
                                                : { bottom: 'calc(100% + 4px)' }),
                                            left: '50%',
                                            transform: 'translateX(-50%)',
                                            zIndex: 10,
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '5px',
                                            background: 'rgba(20,20,20,0.96)',
                                            border: '1px solid rgba(255,255,255,0.18)',
                                            borderRadius: '6px',
                                            boxShadow: '0 2px 10px rgba(0,0,0,0.5)',
                                            padding: '3px 8px',
                                            whiteSpace: 'nowrap',
                                            fontSize: '12px',
                                            fontStyle: 'normal',
                                            fontWeight: 400,
                                            lineHeight: 'normal',
                                            letterSpacing: 'normal',
                                            fontFamily: '"Motiva Sans", system-ui, sans-serif',
                                            color: '#6fcf97',
                                            pointerEvents: 'none',
                                        }}>
                                            <BsCheckLg /> {confirm.text}
                                        </div>
                                    )}
                                    {wordPick && wordPick.index === index && (
                                        <div style={{
                                            position: 'absolute',
                                            ...(stripAbove ? { bottom: 'calc(100% + 6px)' } : { top: 'calc(100% + 6px)' }),
                                            ...(scaled[index].left + scaled[index].width / 2 > imgWidth / 2 ? { right: 0 } : { left: 0 }),
                                            zIndex: 11,
                                            display: 'flex',
                                            flexWrap: 'wrap',
                                            alignItems: 'center',
                                            gap: '4px',
                                            width: 'max-content',
                                            minWidth: '100%',
                                            maxWidth: '60vw',
                                            background: 'rgba(20,20,20,0.96)',
                                            border: '1px solid rgba(255,255,255,0.18)',
                                            borderRadius: '6px',
                                            boxShadow: '0 2px 10px rgba(0,0,0,0.5)',
                                            padding: '5px 6px',
                                            fontFamily: '"Motiva Sans", system-ui, sans-serif',
                                            fontStyle: 'normal',
                                            fontWeight: 400,
                                            lineHeight: 'normal',
                                            letterSpacing: 'normal',
                                            textAlign: 'left',
                                            pointerEvents: 'none',
                                        }}>
                                            {wordPick.tokens.map((w, i) => {
                                                const current = i === wordPick.wordIdx;
                                                return (
                                                    <span key={i} style={{
                                                        fontSize: '13px',
                                                        padding: '1px 6px',
                                                        borderRadius: '3px',
                                                        background: current ? '#f2c94c' : 'transparent',
                                                        color: current ? '#0a0a0a' : (wordPick.saved[i] ? '#f2c94c' : 'rgba(255,255,255,0.85)'),
                                                        fontWeight: current ? 600 : 400,
                                                    }}>{w}</span>
                                                );
                                            })}
                                            <span style={{
                                                fontSize: '13px',
                                                color: wordPick.translation === null ? 'rgba(255,255,255,0.45)' : '#6fcf97',
                                                marginLeft: '4px',
                                                paddingLeft: '8px',
                                                borderLeft: '1px solid rgba(255,255,255,0.18)',
                                                whiteSpace: 'nowrap',
                                            }}>
                                                {wordPick.translation === undefined ? '...' : (wordPick.translation ?? t('overlay.noTranslation'))}
                                            </span>
                                        </div>
                                    )}
                                </div>
                            );
                        });
                    })()}

                </div>
            )}

        </div>
        <StatusTab
            quiet={preview}
            scale={previewScale}
            status={tabStatus}
            keys={controlKeys}
            framed={framed}
            place={tabPlace}
            obstacles={textRects}
            area={pictureArea}
            dpr={dpr}
            subscribeProgress={subscribeProgress}
            unsubscribeProgress={unsubscribeProgress}
            subscribeToggleHeld={subscribeToggleHeld}
            unsubscribeToggleHeld={unsubscribeToggleHeld}
        />
        </>
    );
};



// Main image overlay component
export const ImageOverlay: VFC<{ state: ImageState, onDismiss: () => void, onAddToDictionary?: (region: TranslatedRegion, pick?: WordPick) => Promise<boolean> | void, onRemoveFromDictionary?: (region: TranslatedRegion, word?: string) => Promise<boolean>, onGetSavedFlags?: (regions: TranslatedRegion[]) => Promise<boolean[]>, onCheckWordsSaved?: (words: string[]) => Promise<boolean[]>, onTranslateWord?: (word: string) => Promise<string | null>, onTooLong?: (regions: TranslatedRegion[]) => void, subscribeSelectionMode?: (cb: (active: boolean) => void) => void, unsubscribeSelectionMode?: (cb: (active: boolean) => void) => void, subscribeNavButton?: (cb: (name: string) => void) => void, unsubscribeNavButton?: (cb: (name: string) => void) => void, onExitSelection?: () => void, subscribeProgress?: (cb: (info: ProgressInfo) => void) => void, unsubscribeProgress?: (cb: (info: ProgressInfo) => void) => void, subscribeToggleHeld?: (cb: (held: boolean) => void) => void, unsubscribeToggleHeld?: (cb: (held: boolean) => void) => void }> = ({ state, onDismiss, onAddToDictionary, onRemoveFromDictionary, onGetSavedFlags, onCheckWordsSaved, onTranslateWord, onTooLong, subscribeSelectionMode, unsubscribeSelectionMode, subscribeNavButton, unsubscribeNavButton, onExitSelection, subscribeProgress, unsubscribeProgress, subscribeToggleHeld, unsubscribeToggleHeld }) => {
    const [visible, setVisible] = useState<boolean>(false);
    const [imageData, setImageData] = useState<string>("");
    const [regions, setRegions] = useState<TranslatedRegion[]>([]);
    const [coming, setComing] = useState<TextRegion[]>([]);
    const [loading, setLoading] = useState<boolean>(false);
    const [processingStep, setProcessingStep] = useState<string>("");
    const [processingIsError, setProcessingIsError] = useState<boolean>(false);
    const [translationsVisible, setTranslationsVisible] = useState<boolean>(true);
    const [fontScale, setFontScale] = useState<number>(1.0);
    const [allowLabelGrowth, setAllowLabelGrowth] = useState<boolean>(false);
    const [shorterTexts, setShorterTexts] = useState<ShorterTexts>(new Map());
    const [translatedTextAlignment, setTranslatedTextAlignment] = useState<HorizontalTextAlignment>('auto');
    const [translatedTextFontFamily, setTranslatedTextFontFamily] = useState<string>("");
    const [translatedTextFontStyle, setTranslatedTextFontStyle] = useState<FontStyleOption>('auto');
    const [labelLanguage, setLabelLanguage] = useState<string>("");
    const [labelOpacity, setLabelOpacity] = useState<number>(1);
    const [labelStyle, setLabelStyle] = useState<LabelStyle>('solid');
    const [liveBackdrop, setLiveBackdrop] = useState<Backdrop | null>(null);
    const [borderStyle, setBorderStyle] = useState<BorderStyle>('round');
    const [tabPlace, setTabPlace] = useState<TabPlace>('center');
    const [liveMode, setLiveMode] = useState<boolean>(false);
    const [liveFrameDims, setLiveFrameDims] = useState<{ width: number; height: number } | null>(null);
    const [labelsStale, setLabelsStale] = useState<boolean>(false);
    const [liveStatus, setLiveStatus] = useState<LiveStatus | null>(null);
    const [liveHint, setLiveHint] = useState<LiveHint | null>(null);
    const [userHidden, setUserHidden] = useState<boolean>(false);
    const [gameFrozen, setGameFrozen] = useState<boolean | null>(false);
    const [dictionaryEnabled, setDictionaryEnabled] = useState<boolean>(false);
    const [controlKeys, setControlKeys] = useState<ControlKeys>({ toggle: [], retry: [], close: [], closeNeedsHold: false });
    const [processingCountdownMs, setProcessingCountdownMs] = useState<number>(0);

    useEffect(() => {
        logger.debug('ImageOverlay', 'useEffect mounting, registering state listener');

        const handleStateChanged = (
            isVisible: boolean,
            imgData: string,
            textRegions: TranslatedRegion[],
            isLoading: boolean,
            currProcessingStep: string,
            currProcessingIsError: boolean,
            areTranslationsVisible: boolean,
            currentFontScale: number,
            currentAllowLabelGrowth: boolean,
            currentTranslatedTextAlignment: HorizontalTextAlignment,
            currentTranslatedTextFontFamily: string,
            currentTranslatedTextFontStyle: FontStyleOption,
            currentLiveMode: boolean,
            currentLiveFrameDims: { width: number; height: number } | null,
            currentLabelsStale: boolean,
            currentLiveStatus: LiveStatus | null,
            currentUserHidden: boolean,
            currentDictionaryEnabled: boolean,
            currentControlKeys: ControlKeys,
            currentProcessingCountdownMs: number,
            currentLiveHint: LiveHint | null
        ) => {
            logger.debug('ImageOverlay', `State changed - visible=${isVisible}, imgData.length=${imgData?.length || 0}, regions=${textRegions?.length || 0}`);
            setVisible(isVisible);
            setImageData(imgData);
            setRegions(textRegions);
            setComing(state.getComing());
            setLoading(isLoading);
            setProcessingStep(currProcessingStep);
            setProcessingIsError(currProcessingIsError);
            setTranslationsVisible(areTranslationsVisible);
            setFontScale(currentFontScale);
            setAllowLabelGrowth(currentAllowLabelGrowth);
            setTranslatedTextAlignment(currentTranslatedTextAlignment);
            setTranslatedTextFontFamily(currentTranslatedTextFontFamily);
            setTranslatedTextFontStyle(currentTranslatedTextFontStyle);
            setLabelLanguage(state.getLabelLanguage());
            setLabelOpacity(state.getLabelOpacity());
            setShorterTexts(state.getShorterTexts());
            setLabelStyle(state.getLabelStyle());
            setLiveBackdrop(state.getBackdrop());
            setBorderStyle(state.getBorderStyle());
            setTabPlace(state.getTabPlace());
            setGameFrozen(state.isGameFrozen());
            setLiveMode(currentLiveMode);
            setLiveFrameDims(currentLiveFrameDims);
            setLabelsStale(currentLabelsStale);
            setLiveStatus(currentLiveStatus);
            setUserHidden(currentUserHidden);
            setDictionaryEnabled(currentDictionaryEnabled);
            setControlKeys(currentControlKeys);
            setProcessingCountdownMs(currentProcessingCountdownMs);
            setLiveHint(currentLiveHint);
        };

        state.onStateChanged(handleStateChanged);

        const suspend_register = SteamClient.User.RegisterForPrepareForSystemSuspendProgress(() => {
            onDismiss();
        });

        return () => {
            state.offStateChanged(handleStateChanged);
            suspend_register.unregister();
        };
    }, [state, onDismiss]);

    return (
        <TranslatedTextOverlay
            visible={visible}
            imageData={imageData}
            regions={regions}
            coming={coming}
            loading={loading}
            processingStep={processingStep}
            processingIsError={processingIsError}
            processingCountdownMs={processingCountdownMs}
            translationsVisible={translationsVisible}
            fontScale={fontScale}
            allowLabelGrowth={allowLabelGrowth}
            shorterTexts={shorterTexts}
            onTooLong={onTooLong}
            translatedTextAlignment={translatedTextAlignment}
            translatedTextFontFamily={translatedTextFontFamily}
            labelLanguage={labelLanguage}
            labelOpacity={labelOpacity}
            labelStyle={labelStyle}
            liveBackdrop={liveBackdrop}
            borderStyle={borderStyle}
            tabPlace={tabPlace}
            translatedTextFontStyle={translatedTextFontStyle}
            liveMode={liveMode}
            liveFrameDims={liveFrameDims}
            labelsStale={labelsStale}
            liveStatus={liveStatus}
            liveHint={liveHint}
            userHidden={userHidden}
            gameFrozen={gameFrozen}
            controlKeys={controlKeys}
            onAddToDictionary={dictionaryEnabled ? onAddToDictionary : undefined}
            onRemoveFromDictionary={dictionaryEnabled ? onRemoveFromDictionary : undefined}
            onGetSavedFlags={dictionaryEnabled ? onGetSavedFlags : undefined}
            onCheckWordsSaved={dictionaryEnabled ? onCheckWordsSaved : undefined}
            onTranslateWord={dictionaryEnabled ? onTranslateWord : undefined}
            subscribeSelectionMode={subscribeSelectionMode}
            unsubscribeSelectionMode={unsubscribeSelectionMode}
            subscribeNavButton={subscribeNavButton}
            unsubscribeNavButton={unsubscribeNavButton}
            onExitSelection={onExitSelection}
            subscribeProgress={subscribeProgress}
            unsubscribeProgress={unsubscribeProgress}
            subscribeToggleHeld={subscribeToggleHeld}
            unsubscribeToggleHeld={unsubscribeToggleHeld}
        />
    );
};