// Overlay.tsx - Handles overlay components and UI

import { findModuleChild } from "@decky/ui";
import { BsBook, BsCheckLg, BsPauseFill } from "react-icons/bs";


import { VFC, useEffect, useState, useRef, useCallback, useMemo } from "react";
import { TranslatedRegion } from "./TextTranslator";
import { logger } from "./Logger";
import { buildTranslatedFontFamily, ensureFontLoaded, resolveFontStyleCSS } from "./fonts";
import type { FontStyleOption } from "./fonts";

export type HorizontalTextAlignment = 'left' | 'right' | 'center' | 'justify';

export type WordPick = { word: string; translation: string };

// Words a learner would look up: letters and digits, with inner apostrophes and hyphens kept and surrounding punctuation dropped.
export const tokenizeWords = (text: string): string[] =>
    (text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || []).filter(t => /\p{L}/u.test(t));

export function rectTouchesBlocks(rect: TranslatedRegion['rect'], blocks: number[], dims: { width: number; height: number }): boolean {
    const G = 16;
    const bw = dims.width / G;
    const bh = dims.height / G;
    return blocks.some(b => {
        const bx = (b % G) * bw;
        const by = Math.floor(b / G) * bh;
        return rect.left < bx + bw && rect.right > bx && rect.top < by + bh && rect.bottom > by;
    });
}

// UI Composition for overlay
enum UIComposition {
    Hidden = 0,
    Notification = 1,
    Overlay = 2,
    Opaque = 3,
    OverlayKeyboard = 4,
}

const useUIComposition: (composition: UIComposition) => void = findModuleChild(
    (m) => {
        if (typeof m !== "object") return undefined;
        for (let prop in m) {
            if (
                typeof m[prop] === "function" &&
                m[prop].toString().includes("AddMinimumCompositionStateRequest") &&
                m[prop].toString().includes("ChangeMinimumCompositionStateRequest") &&
                m[prop].toString().includes("RemoveMinimumCompositionStateRequest") &&
                !m[prop].toString().includes("m_mapCompositionStateRequests")
            ) {
                return m[prop];
            }
        }
    }
);

// Mountable component that holds a composition state request.
// When unmounted, the hook cleanup calls RemoveMinimumCompositionStateRequest,
// fully releasing the request so Steam's own UI sections can get input focus.
const CompositionRequest: VFC<{ level: UIComposition }> = ({ level }) => {
    useUIComposition(level);
    return null;
};

// One row of the hidden-labels reminder: the button to press, how long to hold it, and what it does.
export type ControlHint = { key: string; holdSeconds?: number; action: string };

const KeyChip: VFC<{ label: string; holdSeconds?: number }> = ({ label, holdSeconds }) => (
    <span style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        gap: "8px",
        minWidth: "20px",
        height: "20px",
        padding: "0 8px",
        borderRadius: "999px",
        background: "rgba(255,255,255,0.16)",
        fontSize: "11px",
        fontWeight: 600,
        // Both text sizes center on their em boxes instead of their font's default line gap.
        lineHeight: 1,
        whiteSpace: "nowrap",
    }}>
        {label}
        {holdSeconds !== undefined && <span style={{ color: "#67c1f5", fontSize: "10px", fontWeight: 400 }}>hold {holdSeconds}s</span>}
    </span>
);

// Enhanced ImageState to handle translated text regions
export class ImageState {
    private visible = false;
    private imageData = "";
    private translatedRegions: TranslatedRegion[] = [];
    private loading = false;
    private processingStep = ""; // Added to track current processing step
    private processingDetail = "";
    private processingIsError = false;
    // Non-zero swaps the spinner for a bar that fills over this many ms, then runs until the step ends.
    private processingCountdownMs = 0;
    private loadingIndicatorTimer: ReturnType<typeof setTimeout> | null = null; // Timer for delayed indicator
    private translationsVisible = true; // New property to track translation visibility
    private fontScale = 1.0;
    private allowLabelGrowth = false;
    private translatedTextAlignment: HorizontalTextAlignment = 'center';
    private translatedTextFontFamily = "";
    private translatedTextFontStyle: FontStyleOption = 'normal';
    private liveMode: boolean = false;
    private liveFrameDims: { width: number; height: number } | null = null;
    private labelsStale: boolean = false;
    private liveStatus: 'starting' | 'on' | null = null;
    private userHidden: boolean = false;
    private dictionaryEnabled: boolean = false;
    private controlHints: ControlHint[] = [];
    private onStateChangedListeners: Array<(visible: boolean, imageData: string, regions: TranslatedRegion[], loading: boolean, processingStep: string, processingDetail: string, processingIsError: boolean, translationsVisible: boolean, fontScale: number, allowLabelGrowth: boolean, translatedTextAlignment: HorizontalTextAlignment, translatedTextFontFamily: string, translatedTextFontStyle: FontStyleOption, liveMode: boolean, liveFrameDims: { width: number; height: number } | null, labelsStale: boolean, liveStatus: 'starting' | 'on' | null, userHidden: boolean, dictionaryEnabled: boolean, controlHints: ControlHint[], processingCountdownMs: number) => void> = [];

    onStateChanged(callback: (visible: boolean, imageData: string, regions: TranslatedRegion[], loading: boolean, processingStep: string, processingDetail: string, processingIsError: boolean, translationsVisible: boolean, fontScale: number, allowLabelGrowth: boolean, translatedTextAlignment: HorizontalTextAlignment, translatedTextFontFamily: string, translatedTextFontStyle: FontStyleOption, liveMode: boolean, liveFrameDims: { width: number; height: number } | null, labelsStale: boolean, liveStatus: 'starting' | 'on' | null, userHidden: boolean, dictionaryEnabled: boolean, controlHints: ControlHint[], processingCountdownMs: number) => void): void {
        this.onStateChangedListeners.push(callback);
    }

    offStateChanged(callback: (visible: boolean, imageData: string, regions: TranslatedRegion[], loading: boolean, processingStep: string, processingDetail: string, processingIsError: boolean, translationsVisible: boolean, fontScale: number, allowLabelGrowth: boolean, translatedTextAlignment: HorizontalTextAlignment, translatedTextFontFamily: string, translatedTextFontStyle: FontStyleOption, liveMode: boolean, liveFrameDims: { width: number; height: number } | null, labelsStale: boolean, liveStatus: 'starting' | 'on' | null, userHidden: boolean, dictionaryEnabled: boolean, controlHints: ControlHint[], processingCountdownMs: number) => void): void {
        const index = this.onStateChangedListeners.indexOf(callback);
        if (index !== -1) {
            this.onStateChangedListeners.splice(index, 1);
        }
    }

    // Show the overlay with loading indicator immediately
    startLoading(step: string = "Capturing"): void {
        // Set internal state immediately
        this.visible = true;
        this.loading = true;
        this.processingStep = step;
        this.processingDetail = "";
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
        this.notifyListeners();
    }

    // Dims labels while a press-triggered recheck runs, so the user sees the plugin reacting.
    setLabelsStale(stale: boolean): void {
        if (this.labelsStale === stale) return;
        this.labelsStale = stale;
        this.notifyListeners();
    }

    setLiveStatus(status: 'starting' | 'on' | null): void {
        if (this.liveStatus === status) return;
        this.liveStatus = status;
        this.notifyListeners();
    }

    getLiveStatus(): 'starting' | 'on' | null {
        return this.liveStatus;
    }

    // OCR is about 300 ms behind, so labels over a changed block are stale until it catches up.
    markLiveRegionsPendingInBlocks(blocks: number[]): boolean {
        if (!this.liveMode || !this.liveFrameDims || this.translatedRegions.length === 0) return false;
        const dims = this.liveFrameDims;
        let changed = false;
        const next = this.translatedRegions.map(r => {
            if (r.pending) return r;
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

    setDictionaryEnabled(enabled: boolean): void {
        this.dictionaryEnabled = enabled;
        this.notifyListeners();
    }

    isDictionaryEnabled(): boolean {
        return this.dictionaryEnabled;
    }

    setControlHints(hints: ControlHint[]): void {
        this.controlHints = hints;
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

    setTranslatedTextFontStyle(style: FontStyleOption): void {
        this.translatedTextFontStyle = style;
        this.notifyListeners();
    }

    getTranslatedTextFontStyle(): FontStyleOption {
        return this.translatedTextFontStyle;
    }

    // Update the current processing step
    updateProcessingStep(step: string, isError: boolean = false, detail: string = "", countdownMs: number = 0): void {
        this.processingStep = step;
        this.processingDetail = detail;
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

    showTranslatedImage(imageData: string, regions: TranslatedRegion[], preserveVisibilityState: boolean = false, liveFrameDims: { width: number; height: number } | null = null): void {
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

        // Ensure the overlay is visible
        this.visible = true;

        // Live mode replays this per tick; don't override a user's hidden-labels choice there
        if (!preserveVisibilityState) {
            this.translationsVisible = true;
        }

        // Turn off loading state and clear processing step
        this.loading = false;
        this.processingStep = "";
        this.processingDetail = "";
        this.processingIsError = false;
        this.processingCountdownMs = 0;

        logger.info('ImageState', `Showing translated image with ${regions.length} text regions`);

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
        this.processingDetail = "";
        this.processingIsError = false;
        this.processingCountdownMs = 0;
        this.translationsVisible = true; // Reset to default when hiding
        this.liveMode = false;
        this.liveFrameDims = null;
        this.labelsStale = false;
        this.liveStatus = null;
        this.userHidden = false;

        // Important: Clear the image data and regions to prevent reuse
        this.imageData = "";
        this.translatedRegions = [];

        logger.debug('ImageState', 'Hiding image and clearing all state');

        this.notifyListeners();
    }

    private notifyListeners(): void {
        for (const callback of this.onStateChangedListeners) {
            callback(this.visible, this.imageData, this.translatedRegions, this.loading, this.processingStep, this.processingDetail, this.processingIsError, this.translationsVisible, this.fontScale, this.allowLabelGrowth, this.translatedTextAlignment, this.translatedTextFontFamily, this.translatedTextFontStyle, this.liveMode, this.liveFrameDims, this.labelsStale, this.liveStatus, this.userHidden, this.dictionaryEnabled, this.controlHints, this.processingCountdownMs);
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

// Redistribute text evenly across maxLines via binary search for minimum line width.
// CJK (no spaces): splits by character count.
function redistributeText(flat: string, maxLines: number): string {
    if (maxLines <= 1 || flat.length === 0) return flat;

    const hasSpaces = flat.includes(' ');

    if (hasSpaces) {
        const words = flat.split(/\s+/);
        if (words.length <= maxLines) return words.join('\n');

        // Binary search: find minimum max-line-width that fits in maxLines
        const longestWord = Math.max(...words.map(w => w.length));
        let lo = longestWord;
        let hi = flat.length;

        const canFit = (maxWidth: number): boolean => {
            let lines = 1;
            let lineLen = 0;
            for (const word of words) {
                if (lineLen === 0) {
                    lineLen = word.length;
                } else if (lineLen + 1 + word.length <= maxWidth) {
                    lineLen += 1 + word.length;
                } else {
                    lines++;
                    lineLen = word.length;
                    if (lines > maxLines) return false;
                }
            }
            return lines <= maxLines;
        };

        while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (canFit(mid)) {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }

        const optimalWidth = lo;
        const lines: string[] = [];
        let currentLine = '';
        for (const word of words) {
            if (currentLine.length === 0) {
                currentLine = word;
            } else if (currentLine.length + 1 + word.length <= optimalWidth) {
                currentLine += ' ' + word;
            } else {
                lines.push(currentLine);
                currentLine = word;
            }
        }
        if (currentLine) lines.push(currentLine);

        return lines.join('\n');
    } else {
        const charsPerLine = Math.ceil(flat.length / maxLines);
        const lines: string[] = [];
        for (let i = 0; i < flat.length; i += charsPerLine) {
            lines.push(flat.slice(i, i + charsPerLine));
        }
        return lines.join('\n');
    }
}

// Area-based font sizing: picks a font size so the text fills the region
function calculateFontSize(region: TranslatedRegion, scalingFactor: number, fontScale: number): number {
    const regionWidth = (region.rect.right - region.rect.left) * scalingFactor;
    const regionHeight = (region.rect.bottom - region.rect.top) * scalingFactor;
    const text = region.translatedText || region.text;
    const charCount = text.length;

    if (charCount === 0) return 12;

    const fillFactor = 0.7;
    const charArea = (regionWidth * regionHeight) / charCount * fillFactor;
    let fontSize = Math.sqrt(charArea);

    const availableWidth = regionWidth - 4;
    const availableHeight = regionHeight - 2;

    if (availableWidth <= 0 || availableHeight <= 0) return 7;

    const charsPerLine = Math.max(1, Math.floor(availableWidth / (fontSize * 0.6)));
    const explicitLines = text.split('\n');
    const lines = explicitLines.reduce((total, line) =>
        total + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
    const neededHeight = lines * fontSize * 1.15;

    if (neededHeight > availableHeight) {
        fontSize *= availableHeight / neededHeight;
    }

    fontSize *= fontScale;
    return Math.max(7, Math.min(fontSize, 48));
}

// Overlay component to display translated text
export const TranslatedTextOverlay: VFC<{
    visible: boolean,
    imageData: string,
    regions: TranslatedRegion[],
    loading: boolean,
    processingStep: string,
    processingDetail: string,
    processingIsError: boolean,
    processingCountdownMs: number,
    translationsVisible: boolean,
    fontScale: number,
    allowLabelGrowth: boolean,
    translatedTextAlignment: HorizontalTextAlignment,
    translatedTextFontFamily: string,
    translatedTextFontStyle: FontStyleOption,
    liveMode: boolean,
    liveFrameDims: { width: number; height: number } | null,
    labelsStale: boolean,
    liveStatus: 'starting' | 'on' | null,
    userHidden: boolean,
    controlHints: ControlHint[],
    onAddToDictionary?: (region: TranslatedRegion, pick?: WordPick) => Promise<boolean> | void,
    onRemoveFromDictionary?: (region: TranslatedRegion, word?: string) => Promise<boolean>,
    onGetSavedFlags?: (regions: TranslatedRegion[]) => Promise<boolean[]>,
    onCheckWordsSaved?: (words: string[]) => Promise<boolean[]>,
    onTranslateWord?: (word: string) => Promise<string | null>,
    subscribeSelectionMode?: (cb: (active: boolean) => void) => void,
    unsubscribeSelectionMode?: (cb: (active: boolean) => void) => void,
    subscribeNavButton?: (cb: (name: string) => void) => void,
    unsubscribeNavButton?: (cb: (name: string) => void) => void,
    onExitSelection?: () => void,
    subscribeLiveHoldProgress?: (cb: (p: number | null) => void) => void,
    unsubscribeLiveHoldProgress?: (cb: (p: number | null) => void) => void
}> = ({ visible, imageData, regions, loading, processingStep, processingDetail, processingIsError, processingCountdownMs, translationsVisible, fontScale, allowLabelGrowth, translatedTextAlignment, translatedTextFontFamily, translatedTextFontStyle, liveMode, liveFrameDims, labelsStale, liveStatus, userHidden, controlHints, onAddToDictionary, onRemoveFromDictionary, onGetSavedFlags, onCheckWordsSaved, onTranslateWord, subscribeSelectionMode, unsubscribeSelectionMode, subscribeNavButton, unsubscribeNavButton, onExitSelection, subscribeLiveHoldProgress, unsubscribeLiveHoldProgress }) => {
    // Composition layer is handled by CompositionRequest below -- only mounted when visible

    // Ref to the screenshot image element
    const imgRef = useRef<HTMLImageElement>(null);

    // SharedJSContext's window is 1x1, so window.innerWidth is useless here.
    const overlayRootRef = useRef<HTMLDivElement>(null);
    const getViewport = () => {
        const r = overlayRootRef.current?.getBoundingClientRect();
        if (r && r.width > 1 && r.height > 1) return { vw: r.width, vh: r.height };
        return { vw: window.innerWidth, vh: window.innerHeight };
    };

    // State to track actual rendered image dimensions
    const [imageDimensions, setImageDimensions] = useState({ width: 0, height: 0 });

    // State to track the natural (original) image dimensions from the screenshot
    const [naturalDimensions, setNaturalDimensions] = useState({ width: 1280, height: 800 });

    const [savedRegions, setSavedRegions] = useState<boolean[]>([]);
    const [confirm, setConfirm] = useState<{ index: number; text: string } | null>(null);
    const [selectionActive, setSelectionActive] = useState<boolean>(false);
    const [liveHoldProgress, setLiveHoldProgress] = useState<number | null>(null);
    const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);
    const [peek, setPeek] = useState<boolean>(false);
    // Word strip under the highlighted line; translation is undefined while loading and null when it failed.
    const [wordPick, setWordPick] = useState<{ openId: number; index: number; tokens: string[]; wordIdx: number; saved: boolean[]; translation: string | null | undefined } | null>(null);
    const wordOpenId = useRef(0);
    const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const labelRefs = useRef<Array<HTMLDivElement | null>>([]);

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
            confirmInPlace(index, "Added to dictionary");
        }
    };

    const handleRemoveFromDictionary = async (index: number, region: TranslatedRegion) => {
        const ok = onRemoveFromDictionary ? await onRemoveFromDictionary(region) : false;
        if (ok) {
            setSavedRegions(prev => { const next = [...prev]; next[index] = false; return next; });
            confirmInPlace(index, "Removed from dictionary");
        }
    };

    const toggleDictionary = (index: number, region: TranslatedRegion) => {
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
                confirmInPlace(index, `Removed "${word}"`);
            }
            return;
        }
        if (!translation) return;
        const ok = onAddToDictionary ? await onAddToDictionary(region, { word, translation }) : false;
        if (ok !== false) {
            mark(true);
            confirmInPlace(index, `Saved "${word}"`);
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
        if (!subscribeLiveHoldProgress || !unsubscribeLiveHoldProgress) return;
        const cb = (p: number | null) => setLiveHoldProgress(p);
        subscribeLiveHoldProgress(cb);
        return () => unsubscribeLiveHoldProgress(cb);
    }, [subscribeLiveHoldProgress, unsubscribeLiveHoldProgress]);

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

    // Pure computation — no side-effects
    const translatedOverlayFontFamily = useMemo(
        () => {
            const resolved = buildTranslatedFontFamily(translatedTextFontFamily);
            logger.debug('Overlay', `Font resolved: "${translatedTextFontFamily}" → "${resolved}"`);
            return resolved;
        },
        [translatedTextFontFamily]
    );

    const formattedImageData = imageData && imageData.startsWith('data:')
        ? imageData
        : imageData ? `data:image/png;base64,${imageData}` : "";

    // Update image dimensions when the image loads or window resizes
    const updateImageDimensions = useCallback(() => {
        if (imgRef.current) {
            const rect = imgRef.current.getBoundingClientRect();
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
    }, []);

    // Listen for window resize to update image dimensions
    useEffect(() => {
        window.addEventListener('resize', updateImageDimensions);
        return () => {
            window.removeEventListener('resize', updateImageDimensions);
        };
    }, [updateImageDimensions]);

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
            renderedWidth = rect.width;
            renderedHeight = rect.height;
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

    // The live pill avoids covering labels: first corner (bottom-left first) that no label touches wins.
    const liveIndicatorPos = (() => {
        if (!liveStatus) return null;
        const IND_W = 210, IND_H = 32, M = 16;
        const { vw, vh } = getViewport();
        const corners: Array<{ zone: TranslatedRegion['rect']; style: Record<string, string> }> = [
            { zone: { left: M, top: vh - M - IND_H, right: M + IND_W, bottom: vh - M }, style: { left: `${M}px`, bottom: `${M}px` } },
            { zone: { left: vw - M - IND_W, top: vh - M - IND_H, right: vw - M, bottom: vh - M }, style: { right: `${M}px`, bottom: `${M}px` } },
            { zone: { left: M, top: M, right: M + IND_W, bottom: M + IND_H }, style: { left: `${M}px`, top: `${M}px` } },
            { zone: { left: vw - M - IND_W, top: M, right: vw - M, bottom: M + IND_H }, style: { right: `${M}px`, top: `${M}px` } },
        ];
        if (!translationsVisible || regions.length === 0) return corners[0].style;
        const box = liveBox ?? { width: imageDimensions.width || vw, height: imageDimensions.height || vh };
        const offX = (vw - box.width) / 2;
        const offY = (vh - box.height) / 2;
        const { widthFactor, heightFactor } = getScalingFactor();
        const labelRects = regions.map(r => ({
            left: offX + r.rect.left * widthFactor,
            top: offY + r.rect.top * heightFactor,
            right: offX + r.rect.right * widthFactor,
            bottom: offY + r.rect.bottom * heightFactor,
        }));
        for (const c of corners) {
            const blocked = labelRects.some(l =>
                l.left < c.zone.right && l.right > c.zone.left && l.top < c.zone.bottom && l.bottom > c.zone.top);
            if (!blocked) return c.style;
        }
        return corners[0].style;
    })();

    return (
        <>
        {(visible || liveStatus !== null) && <CompositionRequest level={UIComposition.Notification} />}
        <div id='translation-overlay'
             ref={overlayRootRef}
             style={{
                 height: "100vh",
                 width: "100vw",
                 display: "flex",
                 justifyContent: "center",
                 alignItems: "center",
                 zIndex: 7002,
                 position: "fixed",
                 top: 0,
                 left: 0,
                 backgroundColor: "transparent",
                 opacity: (visible || liveStatus !== null) ? 1 : 0,
                 pointerEvents: visible ? "auto" : "none",
             }}>

            <style>{`
                @keyframes dtSkeletonSweep {
                    0% { background-position: 200% 0; }
                    100% { background-position: -200% 0; }
                }
                @keyframes dtSpin {
                    0% { transform: rotate(0deg); }
                    100% { transform: rotate(360deg); }
                }
                @keyframes dtLiveIndeterminate {
                    0% { transform: translateX(-120%); }
                    100% { transform: translateX(430%); }
                }
            `}</style>

            {/* Live-mode status pill; static in the ON state so it can't feed the motion gate on the gst fallback */}
            {liveStatus && liveIndicatorPos && (
                <div style={{
                    position: "absolute",
                    ...(selectionActive ? { left: "16px", bottom: "16px" } : liveIndicatorPos),
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    background: "rgba(0, 0, 0, 0.7)",
                    padding: "5px 10px",
                    borderRadius: "14px",
                    color: "#ffffff",
                    fontSize: "11px",
                    zIndex: 7004,
                    pointerEvents: "none",
                    boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
                }}>
                    {selectionActive ? (
                        <>
                            <BsPauseFill style={{ fontSize: "13px", color: "#f2c94c", flexShrink: 0 }} />
                            <span>Live Translation PAUSED</span>
                        </>
                    ) : liveStatus === 'starting' ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: "150px" }}>
                            <span>Starting live translation...</span>
                            <div style={{
                                height: "3px",
                                borderRadius: "2px",
                                background: "rgba(255, 255, 255, 0.25)",
                                overflow: "hidden",
                            }}>
                                {liveHoldProgress != null ? (
                                    <div style={{
                                        height: "100%",
                                        width: "100%",
                                        borderRadius: "2px",
                                        background: "#3498db",
                                        transformOrigin: "left",
                                        transform: `scaleX(${liveHoldProgress})`,
                                    }} />
                                ) : (
                                    <div style={{
                                        height: "100%",
                                        width: "30%",
                                        borderRadius: "2px",
                                        background: "#3498db",
                                        animation: "dtLiveIndeterminate 1s linear infinite",
                                    }} />
                                )}
                            </div>
                        </div>
                    ) : (
                        <>
                            <span style={{
                                width: "7px",
                                height: "7px",
                                borderRadius: "50%",
                                background: userHidden ? "#e74c3c" : "#4caf50",
                                flexShrink: 0,
                            }} />
                            <span>{userHidden ? "Live translation OFF" : "Live translation ON"}</span>
                        </>
                    )}
                </div>
            )}

            {selectionActive && !liveStatus && (
                <div style={{
                    position: "absolute",
                    left: "16px",
                    bottom: "16px",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    background: "rgba(0, 0, 0, 0.7)",
                    padding: "5px 10px",
                    borderRadius: "14px",
                    color: "#ffffff",
                    fontSize: "11px",
                    zIndex: 7004,
                    pointerEvents: "none",
                    boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
                }}>
                    <BsBook style={{ fontSize: "12px", color: "#6fcf97", flexShrink: 0 }} />
                    <span>Pick words</span>
                </div>
            )}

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
                        top: "16px",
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
            {(imageData || liveBox) && (
                <div style={{
                    position: "relative",
                    ...(liveBox
                        ? { width: `${liveBox.width}px`, height: `${liveBox.height}px` }
                        : { maxHeight: "100vh", maxWidth: "100vw" }),
                }}>
                    {/* Same red frame screenshot mode shows, to signal the game is frozen for selection. */}
                    {selectionActive && (
                        <div style={{
                            position: "absolute",
                            inset: 0,
                            border: "3px solid #f44336",
                            boxSizing: "border-box",
                            pointerEvents: "none",
                        }} />
                    )}
                    {imageData && (
                    <img
                        ref={imgRef}
                        src={formattedImageData}
                        onLoad={updateImageDimensions}
                        style={{
                            maxHeight: "calc(100vh - 2px)",
                            maxWidth: "calc(100vw - 2px)",
                            objectFit: "contain",
                            backgroundColor: liveMode ? "transparent" : "rgba(0, 0, 0, 0.15)",
                            border: liveMode ? "none" : (translationsVisible ? "1px solid #f44336" : "1px solid #ffc107"),
                            imageRendering: "pixelated",
                            opacity: liveMode ? 0 : 1
                        }}
                        alt="Screenshot"
                    />
                    )}

                    {/* Overlay translated text boxes with adaptive font sizing */}
                    {translationsVisible && (() => {
                        const { widthFactor, heightFactor, generalFactor } = getScalingFactor();
                        const pad = 4;
                        const gap = 2;
                        const imgWidth = (liveBox ? liveBox.width : imageDimensions.width) || getViewport().vw;
                        const imgHeight = (liveBox ? liveBox.height : imageDimensions.height) || getViewport().vh;
                        const markerSize = Math.max(10, Math.round(11 * generalFactor));

                        // Pre-compute scaled rects for collision detection
                        const scaled = regions.map(region => ({
                            left: Math.round(region.rect.left * widthFactor - pad),
                            top: Math.round(region.rect.top * heightFactor - pad),
                            width: Math.round((region.rect.right - region.rect.left) * widthFactor + pad * 2),
                            height: Math.round((region.rect.bottom - region.rect.top) * heightFactor + pad * 2),
                        }));

                        // For each label, find how far it can grow in both directions
                        const expansionLimits = scaled.map((rect, i) => {
                            let maxRight = imgWidth;
                            let minLeft = 0;
                            const rectBottom = rect.top + rect.height;

                            for (let j = 0; j < scaled.length; j++) {
                                if (i === j) continue;
                                const other = scaled[j];

                                // Check vertical overlap
                                if (rect.top < other.top + other.height && rectBottom > other.top) {
                                    // Neighbor to the right
                                    if (other.left > rect.left) {
                                        maxRight = Math.min(maxRight, other.left - gap);
                                    }
                                    // Neighbor to the left
                                    if (other.left < rect.left) {
                                        minLeft = Math.max(minLeft, other.left + other.width + gap);
                                    }
                                }
                            }

                            const maxExpandRight = Math.max(0, maxRight - (rect.left + rect.width));
                            const maxExpandLeft = Math.max(0, rect.left - minLeft);

                            return { maxExpandRight, maxExpandLeft };
                        });

                        return regions.map((region, index) => {
                            const fontSize = calculateFontSize(region, generalFactor, fontScale);
                            let displayText = region.translatedText || region.text;
                            // Labels in the bottom quarter get the word strip above them, and the confirm bubble moves below.
                            const stripAbove = scaled[index].top + scaled[index].height > imgHeight * 0.75;

                            // Redistribute text to fill original block height, minimising width
                            if (allowLabelGrowth && !region.pending) {
                                const lineHeight = fontSize * 1.15;
                                const availableHeight = scaled[index].height - 4;
                                const maxLines = Math.max(1, Math.floor(availableHeight / lineHeight));

                                const flatText = displayText.replace(/\n/g, ' ').trim();
                                if (maxLines > 1 && flatText.length > 0) {
                                    displayText = redistributeText(flatText, maxLines);
                                    logger.debug('Overlay',
                                        `[Redistribute] blockH=${scaled[index].height}px fontSize=${Math.round(fontSize)}px ` +
                                        `maxLines=${maxLines} → ${displayText.split('\n').length} lines: "${displayText}"`
                                    );
                                }
                            }

                            const alignmentStyles =
                                translatedTextAlignment === 'right'
                                    ? { textAlign: 'right' as const, justifyContent: 'flex-end' as const }
                                    : translatedTextAlignment === 'center'
                                        ? { textAlign: 'center' as const, justifyContent: 'center' as const }
                                        : translatedTextAlignment === 'justify'
                                            ? { textAlign: 'justify' as const, justifyContent: 'flex-start' as const }
                                            : { textAlign: 'left' as const, justifyContent: 'flex-start' as const };

                            // Compute label position and size based on alignment and expansion
                            let labelMaxWidth = scaled[index].width;
                            // Use max-content width for right/center/justify so single-line
                            // blocks don't over-stretch while multi-line blocks still expand
                            let useMaxContentWidth = false;
                            // Position styles differ per alignment direction
                            let positionStyles: Record<string, string> = {
                                left: `${scaled[index].left}px`,
                            };

                            if (allowLabelGrowth && !region.pending) {
                                const { maxExpandRight, maxExpandLeft } = expansionLimits[index];

                                if (translatedTextAlignment === 'left') {
                                    // Expand to the right — anchor left edge, auto-size width
                                    labelMaxWidth = scaled[index].width + maxExpandRight;
                                    positionStyles = { left: `${scaled[index].left}px` };
                                } else if (translatedTextAlignment === 'right') {
                                    // Expand to the left — anchor right edge
                                    labelMaxWidth = scaled[index].width + maxExpandLeft;
                                    useMaxContentWidth = true;
                                    positionStyles = { right: `${imgWidth - (scaled[index].left + scaled[index].width)}px` };
                                } else {
                                    // Center or Justify — expand equally from center
                                    const expandEach = Math.min(maxExpandLeft, maxExpandRight);
                                    labelMaxWidth = scaled[index].width + expandEach * 2;
                                    useMaxContentWidth = true;
                                    const centerX = scaled[index].left + scaled[index].width / 2;
                                    positionStyles = { left: `${centerX}px`, transform: 'translateX(-50%)' };
                                }
                            }

                            return (
                                <div
                                    key={index}
                                    ref={(el) => { labelRefs.current[index] = el; }}
                                    onClick={(onAddToDictionary && !region.pending) ? (ev) => {
                                        ev.stopPropagation();
                                        toggleDictionary(index, region);
                                    } : undefined}
                                    style={{
                                        position: "absolute",
                                        display: 'flex',
                                        justifyContent: alignmentStyles.justifyContent,
                                        alignItems: 'center',
                                        ...positionStyles,
                                        top: `${scaled[index].top}px`,
                                        minWidth: `${scaled[index].width}px`,
                                        ...(useMaxContentWidth
                                            ? { width: 'max-content', maxWidth: `${labelMaxWidth}px` }
                                            : { maxWidth: `${labelMaxWidth}px` }),
                                        minHeight: `${scaled[index].height}px`,
                                        boxSizing: 'border-box',
                                        cursor: onAddToDictionary ? 'pointer' : undefined,

                                        backgroundColor: "rgba(0, 0, 0, 0.8)",
                                        color: "#FFFFFF",

                                        padding: '1px 2px',
                                        borderRadius: `${Math.round(6 * generalFactor)}px`,

                                        fontSize: `${Math.round(fontSize)}px`,
                                        lineHeight: '1.15',
                                        ...resolveFontStyleCSS(translatedTextFontStyle),
                                        fontFamily: translatedOverlayFontFamily,

                                        wordWrap: "break-word",
                                        whiteSpace: "pre-wrap",

                                        opacity: labelsStale ? 0.55 : 1,
                                        // Not opacity: the fade-in animation's forwards fill would override an inline opacity.
                                        visibility: peek ? 'hidden' : 'visible',
                                        transition: "opacity 0.15s ease",

                                        animation: "fadeInTranslation 0.2s ease-out forwards"
                                    }}
                                >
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
                                    <div style={{
                                        width: '100%',
                                        textAlign: alignmentStyles.textAlign,
                                        textAlignLast: translatedTextAlignment === 'justify' ? 'justify' : alignmentStyles.textAlign,
                                    }}>
                                        {displayText}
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
                                                {wordPick.translation === undefined ? '...' : (wordPick.translation ?? 'no translation')}
                                            </span>
                                        </div>
                                    )}
                                </div>
                            );
                        });
                    })()}

                    {/* Hidden labels in screenshot mode: remind which buttons bring them back or act on this screenshot (live mode uses the status pill instead) */}
                    {!translationsVisible && !loading && !liveMode && (
                        <div style={{
                            position: "absolute",
                            bottom: "20px",
                            left: "20px",
                            zIndex: 7003,
                            display: "flex",
                            flexDirection: "column",
                            gap: "8px",
                            background: "rgba(0, 0, 0, 0.8)",
                            padding: "10px 14px",
                            borderRadius: "20px",
                            boxShadow: "0 2px 8px rgba(0,0,0,0.3)",
                            color: "#ffffff",
                            fontSize: "12px",
                            fontFamily: '"Motiva Sans", system-ui, sans-serif',
                            pointerEvents: "none",
                        }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                <svg
                                    width="18"
                                    height="18"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="#ffc107"
                                    strokeWidth="2"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                >
                                    {/* Eye closed icon */}
                                    <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                                    <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                                    <path d="M1 1l22 22" />
                                    <path d="M8.71 8.71a4 4 0 1 0 5.66 5.66" />
                                </svg>
                                <span style={{ color: "#ffc107", fontWeight: 600, fontSize: "13px" }}>Translations hidden</span>
                            </div>
                            {controlHints.length > 0 && (
                                <div style={{ display: "grid", gridTemplateColumns: "auto auto", columnGap: "10px", rowGap: "6px", alignItems: "center", justifyItems: "start" }}>
                                    {controlHints.map(h => [
                                        <KeyChip key={`key-${h.action}`} label={h.key} holdSeconds={h.holdSeconds} />,
                                        <span key={`action-${h.action}`} style={{ opacity: 0.85 }}>{h.action}</span>,
                                    ])}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Loading Indicator - now shown on top of the image when processing */}
            {loading && processingStep && (
                <div style={{
                    display: "flex",
                    ...(processingCountdownMs > 0 && !processingIsError
                        ? { flexDirection: "column" as const, alignItems: "stretch" as const, gap: "6px", minWidth: "220px" }
                        : { flexDirection: "row" as const, alignItems: "center" as const }),
                    position: "absolute",
                    bottom: "20px",
                    left: "20px",
                    color: "#ffffff",
                    background: "rgba(0, 0, 0, 0.7)",
                    padding: '8px 12px',
                    borderRadius: '20px',
                    maxWidth: "420px",
                    boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
                    zIndex: 7003, // Higher than the image
                }}>
                    {processingCountdownMs > 0 && !processingIsError ? (
                        <div style={{
                            position: "relative",
                            height: "3px",
                            borderRadius: "2px",
                            background: "rgba(255, 255, 255, 0.25)",
                            overflow: "hidden",
                        }}>
                            {/* Fills, then fades out as the running segment takes over for the actual work */}
                            <div style={{
                                position: "absolute",
                                inset: 0,
                                borderRadius: "2px",
                                background: "#3498db",
                                transformOrigin: "left",
                                animation: `dtCountdownFill ${processingCountdownMs}ms linear forwards, dtCountdownFadeOut 200ms linear ${processingCountdownMs}ms forwards`,
                            }} />
                            <div style={{
                                position: "absolute",
                                top: 0,
                                left: 0,
                                height: "100%",
                                width: "30%",
                                borderRadius: "2px",
                                background: "#3498db",
                                animation: `dtLiveIndeterminate 1s linear ${processingCountdownMs}ms infinite backwards`,
                            }} />
                        </div>
                    ) : processingIsError ? (
                        <svg
                            width="18"
                            height="18"
                            viewBox="0 0 24 24"
                            fill="#ff6b6b"
                            style={{ flexShrink: 0, marginRight: "10px" }}
                        >
                            <path d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z" />
                        </svg>
                    ) : (
                        <div className="loader" style={{
                            border: "3px solid #f3f3f3",
                            borderTop: "3px solid #3498db",
                            borderRadius: "50%",
                            width: "16px",
                            height: "16px",
                            flexShrink: 0,
                            animation: "spin 1.5s linear infinite",
                            marginRight: "10px",
                        }}></div>
                    )}
                    <style>{`
                        @keyframes spin {
                            0% { transform: rotate(0deg); }
                            100% { transform: rotate(360deg); }
                        }
                        @keyframes fadeInTranslation {
                            0% { opacity: 0; transform: translateY(10px); }
                            100% { opacity: 1; transform: translateY(0); }
                        }
                        @keyframes dtCountdownFill {
                            0% { transform: scaleX(0); }
                            100% { transform: scaleX(1); }
                        }
                        @keyframes dtCountdownFadeOut {
                            0% { opacity: 1; }
                            100% { opacity: 0; }
                        }
                    `}</style>
                    <div style={{ fontSize: "14px", whiteSpace: "pre-line", lineHeight: "1.3" }}>
                        {processingIsError ? processingStep : `${processingStep}...`}
                        {!processingIsError && processingDetail && (
                            <div style={{ fontSize: "10px", opacity: 0.7 }}>{processingDetail}</div>
                        )}
                    </div>
                </div>
            )}
        </div>
        </>
    );
};



// Main image overlay component
export const ImageOverlay: VFC<{ state: ImageState, onDismiss: () => void, onAddToDictionary?: (region: TranslatedRegion, pick?: WordPick) => Promise<boolean> | void, onRemoveFromDictionary?: (region: TranslatedRegion, word?: string) => Promise<boolean>, onGetSavedFlags?: (regions: TranslatedRegion[]) => Promise<boolean[]>, onCheckWordsSaved?: (words: string[]) => Promise<boolean[]>, onTranslateWord?: (word: string) => Promise<string | null>, subscribeSelectionMode?: (cb: (active: boolean) => void) => void, unsubscribeSelectionMode?: (cb: (active: boolean) => void) => void, subscribeNavButton?: (cb: (name: string) => void) => void, unsubscribeNavButton?: (cb: (name: string) => void) => void, onExitSelection?: () => void, subscribeLiveHoldProgress?: (cb: (p: number | null) => void) => void, unsubscribeLiveHoldProgress?: (cb: (p: number | null) => void) => void }> = ({ state, onDismiss, onAddToDictionary, onRemoveFromDictionary, onGetSavedFlags, onCheckWordsSaved, onTranslateWord, subscribeSelectionMode, unsubscribeSelectionMode, subscribeNavButton, unsubscribeNavButton, onExitSelection, subscribeLiveHoldProgress, unsubscribeLiveHoldProgress }) => {
    const [visible, setVisible] = useState<boolean>(false);
    const [imageData, setImageData] = useState<string>("");
    const [regions, setRegions] = useState<TranslatedRegion[]>([]);
    const [loading, setLoading] = useState<boolean>(false);
    const [processingStep, setProcessingStep] = useState<string>("");
    const [processingDetail, setProcessingDetail] = useState<string>("");
    const [processingIsError, setProcessingIsError] = useState<boolean>(false);
    const [translationsVisible, setTranslationsVisible] = useState<boolean>(true);
    const [fontScale, setFontScale] = useState<number>(1.0);
    const [allowLabelGrowth, setAllowLabelGrowth] = useState<boolean>(false);
    const [translatedTextAlignment, setTranslatedTextAlignment] = useState<HorizontalTextAlignment>('center');
    const [translatedTextFontFamily, setTranslatedTextFontFamily] = useState<string>("");
    const [translatedTextFontStyle, setTranslatedTextFontStyle] = useState<FontStyleOption>('normal');
    const [liveMode, setLiveMode] = useState<boolean>(false);
    const [liveFrameDims, setLiveFrameDims] = useState<{ width: number; height: number } | null>(null);
    const [labelsStale, setLabelsStale] = useState<boolean>(false);
    const [liveStatus, setLiveStatus] = useState<'starting' | 'on' | null>(null);
    const [userHidden, setUserHidden] = useState<boolean>(false);
    const [dictionaryEnabled, setDictionaryEnabled] = useState<boolean>(false);
    const [controlHints, setControlHints] = useState<ControlHint[]>([]);
    const [processingCountdownMs, setProcessingCountdownMs] = useState<number>(0);

    useEffect(() => {
        logger.debug('ImageOverlay', 'useEffect mounting, registering state listener');

        const handleStateChanged = (
            isVisible: boolean,
            imgData: string,
            textRegions: TranslatedRegion[],
            isLoading: boolean,
            currProcessingStep: string,
            currProcessingDetail: string,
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
            currentLiveStatus: 'starting' | 'on' | null,
            currentUserHidden: boolean,
            currentDictionaryEnabled: boolean,
            currentControlHints: ControlHint[],
            currentProcessingCountdownMs: number
        ) => {
            logger.debug('ImageOverlay', `State changed - visible=${isVisible}, imgData.length=${imgData?.length || 0}, regions=${textRegions?.length || 0}`);
            setVisible(isVisible);
            setImageData(imgData);
            setRegions(textRegions);
            setLoading(isLoading);
            setProcessingStep(currProcessingStep);
            setProcessingDetail(currProcessingDetail);
            setProcessingIsError(currProcessingIsError);
            setTranslationsVisible(areTranslationsVisible);
            setFontScale(currentFontScale);
            setAllowLabelGrowth(currentAllowLabelGrowth);
            setTranslatedTextAlignment(currentTranslatedTextAlignment);
            setTranslatedTextFontFamily(currentTranslatedTextFontFamily);
            setTranslatedTextFontStyle(currentTranslatedTextFontStyle);
            setLiveMode(currentLiveMode);
            setLiveFrameDims(currentLiveFrameDims);
            setLabelsStale(currentLabelsStale);
            setLiveStatus(currentLiveStatus);
            setUserHidden(currentUserHidden);
            setDictionaryEnabled(currentDictionaryEnabled);
            setControlHints(currentControlHints);
            setProcessingCountdownMs(currentProcessingCountdownMs);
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
            loading={loading}
            processingStep={processingStep}
            processingDetail={processingDetail}
            processingIsError={processingIsError}
            processingCountdownMs={processingCountdownMs}
            translationsVisible={translationsVisible}
            fontScale={fontScale}
            allowLabelGrowth={allowLabelGrowth}
            translatedTextAlignment={translatedTextAlignment}
            translatedTextFontFamily={translatedTextFontFamily}
            translatedTextFontStyle={translatedTextFontStyle}
            liveMode={liveMode}
            liveFrameDims={liveFrameDims}
            labelsStale={labelsStale}
            liveStatus={liveStatus}
            userHidden={userHidden}
            controlHints={controlHints}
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
            subscribeLiveHoldProgress={subscribeLiveHoldProgress}
            unsubscribeLiveHoldProgress={unsubscribeLiveHoldProgress}
        />
    );
};