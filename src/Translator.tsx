// Translator.tsx - Handles translator logic and API interactions

import { call, toaster } from "@decky/api";
import { Router } from "@decky/ui";
import { TextRecognizer, TextRegion, NetworkError, ApiKeyError, RateLimitError, ModelNotAvailableError } from "./TextRecognizer";
import { TextTranslator } from "./TextTranslator";
import type { TranslatedRegion } from "./TextTranslator";
import { Input, InputMode, ActionType, ProgressInfo, inputModeButtons, quickToggleButton } from "./Input";
import { ImageState, shorterKey } from "./Overlay";
import { RECOGNIZING, TRANSLATING } from "./StatusTab";
import type { BorderStyle, ControlKeys, TabPlace } from "./StatusTab";
import {
    LiveDebug, LiveOcrPacer, applyLabelInk, applyLabelLooks, keepLabelKeys, latinRowsAreDecor, livePacingFor, reconcileLiveRegions, rejoinReads, toBackdrop,
    toLabelLooks, toLabelPercents, translationAddsNothing,
} from "./LiveLabels";
import type { BackdropWire, LabelLooks, LabelLooksWire, LabelColours, LabelPercents } from "./LiveLabels";
import { hasTakenOff, wholeRegion } from "./Beside";
import { MIN_LABEL_OPACITY } from "./LabelLook";
import type { Backdrop, LabelStyle } from "./LabelLook";
import type { FontStyleOption } from "./fonts";
import { logger } from "./Logger";
import { t } from "./i18n";

// Screenshot response interface
export interface ScreenshotResponse {
    path: string;
    base64?: string;
    motion?: 'motion' | 'no_motion' | 'settled' | 'pending' | 'unavailable';
    no_frames?: boolean;
    blocks?: number[];
    changed_blocks?: number[] | null;
    unchanged?: boolean;
    // Per live label id, in percent: strokes still on screen (ink) and rect pixels unchanged since the label was read (same).
    ink?: Record<string, number>;
    same?: Record<string, number>;
    new_text?: boolean;
    // Frame-pixel box of that new text, width and height then give the frame size.
    new_box?: number[];
    width?: number;
    height?: number;
}

class CaptureTimeoutError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CaptureTimeoutError';
    }
}

type GameHold = 'overlay' | 'selection';

// A backend call that never returns would hold isProcessing forever, so cap the wait.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new CaptureTimeoutError(t('translator.captureTimeout'))), ms);
        promise.then(
            value => { clearTimeout(timer); resolve(value); },
            err => { clearTimeout(timer); reject(err); },
        );
    });
}

const RETRY_NOTICE_MS = 1000;
// A quicker translation would only flash its word half faded in.
const TRANSLATING_AFTER_MS = 300;
const READY_POLL_MS = 200;
// Every portion of ready labels sets all of them anew, so a full screen comes in fewer and bigger portions.
const LABELS_SET_ANEW = 400;
// Holding the hide button this long makes it a peek: the labels come back on release.
const PEEK_HOLD_MS = 400;
// The status tab fits about this much of an error.
const ERROR_TEXT_MAX = 48;
const LIVE_INK_POLL_MS = 100;
// Two reads count as running one after the other only this close together.
const LIVE_VANISHED_MS = 2500;
// A failed translation is asked for again after this long, then twice as long each time, this many times.
const LIVE_RETRY_MS = 3000;
const LIVE_RETRY_MAX = 3;
const LIVE_SHORTER_WAIT_MS = 400;
const SHORTER_RETRY_MS = 60_000;
const SHORTER_KEPT = 400;
const INK_WORDS_KEPT = 400;

// Main app logic
const isTranslated = (r: TranslatedRegion): boolean => !!r.translatedText && !r.silent && !r.pending && !r.failed;

export class GameTranslatorLogic {
    private isProcessing = false;
    public imageState: ImageState;
    private textRecognizer: TextRecognizer;
    private textTranslator: TextTranslator;
    private shortcutInput: Input; // Added shortcut input handler
    private progressListeners: Array<(progressInfo: ProgressInfo) => void> = [];
    private enabled: boolean = true; // Add enabled state
    private confidenceThreshold: number = 0.6; // Default confidence threshold
    private pauseGameOnOverlay: boolean = false;
    // The game stays frozen while anyone here holds it and resumes when the last one lets go.
    private gameHolds = new Set<GameHold>();
    private hideIdenticalTranslations: boolean = false;
    private shorterTranslations: boolean = false;
    // Labels already asked about, and when they may be asked about again.
    private shorterAsked: Map<string, number> = new Map();
    // Source text -> where its coloured words went in the translation, null while nobody knows. That answer often comes after the label is up.
    private inkWords: Map<string, Record<string, string[]> | null> = new Map();
    private currentRunId: number = 0;
    // Last screenshot-mode result, so a retry can redo it on the same frame without a new capture.
    private lastShot: { image: string; regions: TextRegion[] } | null = null;

    private liveLoopActive: boolean = false;
    private liveLoopRunId: number = 0;
    private liveHasBootstrapped: boolean = false;
    private liveSuspectedMotionAt: number | null = null;
    private liveMotionStartAt: number | null = null;
    private liveAutoHidden: boolean = false;
    private liveNextGap: number = 100;
    private livePhase2Failures: number = 0;
    private liveLastPhase2At: number = 0;
    private liveHintAt: number = 0;
    private liveLastActivityAt: number = 0;
    private liveRegionsDirty: boolean = false;
    // A label is in doubt: idle polls read the screen even when it has not changed.
    private liveDoubted: boolean = false;
    private liveSettleRead: boolean = false;
    private liveVanished: { regions: TranslatedRegion[]; at: number } | null = null;
    private liveKeepTranslation: boolean = false;
    // True while the capture helper follows each label's strokes. Labels then hide one by one and the pacer schedules OCR.
    private liveTracking: boolean = false;
    private liveLastInk: LabelPercents | null = null;
    private liveLooks: LabelLooks | null = null;
    private liveBackdrop: Backdrop | null = null;
    private liveColours: LabelColours = new Map();
    private liveLabelSeq: number = 0;
    private livePacer: LiveOcrPacer = new LiveOcrPacer(livePacingFor(''), 0);
    private liveDebug: LiveDebug | null = null;
    private liveVerifyAt: number | null = null;
    private liveWasUserHidden: boolean = false;
    private liveQuickUnavailable: number = 0;
    private livePendingTicks: number = 0;
    private liveLastKeepaliveAt: number = 0;
    private liveModeListeners: Array<(active: boolean) => void> = [];
    private translationMode: 'screenshot' | 'live' = 'screenshot';

    // Live loads during the hold but stays hidden until the hold commits; renders buffer here meanwhile.
    private liveCommitted: boolean = true;
    // Set from a start with the button until its first labels are up.
    private liveShortcutUsed: boolean = false;
    private onShortcutUsed: () => void = () => {};
    private livePendingRender: { regions: TranslatedRegion[]; frameDims: { width: number; height: number } } | null = null;

    private selectionModeActive: boolean = false;
    private selectionModeListeners: Array<(active: boolean) => void> = [];

    // Separately-bound single buttons (hidraw names like "L4"/"R5", or "none")
    private pauseButton: string = 'none';
    private toggleLabelsButton: string = 'none';
    private retryButton: string = 'none';
    // The label toggle whose button is still down.
    private togglePress: { at: number; hid: boolean } | null = null;
    private toggleHeldListeners: Array<(held: boolean) => void> = [];

    // Provider settings for upfront validation
    private chosenOcrProvider: string = "rapidocr";
    private translationProvider: string = "freegoogle";
    private ct2Model: string = "nllb";
    private hasGoogleApiKey: boolean = false;
    private hasGeminiApiKey: boolean = false;

    isOverlayVisible(): boolean {
        return this.imageState.isVisible();
    }

    // Add public access to shortcutInput for diagnostics
    public get shortcutInputHandler(): Input {
        return this.shortcutInput;
    }

    constructor(imageState: ImageState) {
        this.imageState = imageState;
        this.textRecognizer = new TextRecognizer();
        this.textTranslator = new TextTranslator();

        // Initialize for hidraw-based button detection
        this.shortcutInput = new Input();

        // Set up listener for translate, dismiss, and toggle actions
        this.shortcutInput.onShortcutPressed((actionType: ActionType) => {
            // Only process inputs if the plugin is enabled
            if (!this.enabled) return;

            if (actionType === ActionType.DISMISS) {
                this.dismiss();
            } else if (actionType === ActionType.TOGGLE_TRANSLATIONS) {
                this.pressToggle();
            } else if (actionType === ActionType.TOGGLE_RELEASED) {
                this.releaseToggle();
            } else if (actionType === ActionType.TOGGLE_CANCELLED) {
                this.cancelToggle();
            } else if (actionType === ActionType.PREWARM_LIVE) {
                // Hold began in live mode: start loading now, but stay hidden until the hold commits.
                if (this.translationMode !== 'live' || this.liveLoopActive) return;
                if (this.imageState.isVisible()) this.dismiss();
                this.startLiveLoop(true).catch(err => logger.error('Translator', 'Live prewarm failed', err));
            } else if (actionType === ActionType.CANCEL_LIVE) {
                // Hold released before it completed: drop the prewarmed session.
                if (this.liveLoopActive && !this.liveCommitted) this.dismiss();
            } else {
                // Translate action: the mode selector decides what the shortcut does.
                if (this.translationMode === 'live') {
                    // Hold completed: reveal the prewarmed session, or toggle a running one off.
                    if (this.liveLoopActive) {
                        if (!this.liveCommitted) this.commitLive();
                        else this.stopLiveLoop();
                    }
                    return;
                }
                if (this.imageState.isVisible()) return;
                this.takeScreenshotAndTranslate(true).catch(err => logger.error('Translator', 'Screenshot failed', err));
            }
        });

        imageState.onStateChanged((visible, _, __, ___, ____, _____, ______, _______, ________) => {
            this.shortcutInput.setOverlayVisible(visible);
            if (!visible) this.releaseGame('overlay');
        });

        // Set up progress listener
        this.shortcutInput.onProgress((progressInfo: ProgressInfo) => {
            this.notifyProgressListeners(progressInfo);
        });

        // A button press may advance text hidden under a label, invisible to the motion gate -- recheck.
        this.shortcutInput.onAnyButtonPressed(() => {
            if (this.liveLoopActive) {
                this.liveLastActivityAt = Date.now();
                if (this.liveSuspectedMotionAt === null) {
                    this.liveSuspectedMotionAt = Date.now();
                }
            }
        });

        // The separately-bound pause and hide-labels buttons fire on a single press.
        this.shortcutInput.onButtonDown((name: string) => this.handleAssignedButton(name));
        this.shortcutInput.onButtonUp((name: string) => {
            if (name === this.toggleLabelsButton) this.releaseToggle();
        });

        // A UI reload forgets the holds, but the backend may still keep a game frozen from before it.
        call<[], boolean>('resume_game').catch(err => logger.error('Translator', 'Error resuming game', err));

        // Load enabled state from server
        this.loadInitialState();
    }

    // Load initial state from server
    private async loadInitialState() {
        try {
            const result = await call<[], boolean>('get_enabled_state');
            this.enabled = !!result;
            logger.info('Translator', `Loaded initial enabled state: ${this.enabled}`);

            if (this.shortcutInput) {
                this.shortcutInput.setEnabled(this.enabled);
            }

            // If plugin starts disabled, stop the hidraw monitor that was auto-started
            if (!this.enabled) {
                logger.info('Translator', 'Plugin is disabled on startup, stopping hidraw monitor');
                call('stop_hidraw_monitor').catch(error => {
                    logger.error('Translator', 'Failed to stop hidraw monitor on startup', error);
                });
            }
        } catch (error) {
            logger.error('Translator', 'Failed to load initial state', error);
        }
    }

    // Add method to enable/disable the plugin
    setEnabled(enabled: boolean): void {
        this.enabled = enabled;

        if (this.shortcutInput) {
            this.shortcutInput.setEnabled(enabled);
        }

        if (!enabled) {
            this.dismiss();
        }

        // Stop or start the backend hidraw monitor based on enabled state
        if (enabled) {
            // Re-start hidraw monitor when re-enabling
            call('start_hidraw_monitor').then(result => {
                logger.info('Translator', `Hidraw monitor start result: ${JSON.stringify(result)}`);
            }).catch(error => {
                logger.error('Translator', 'Failed to start hidraw monitor', error);
            });
        } else {
            // Stop hidraw monitor when disabling to save resources
            call('stop_hidraw_monitor').then(result => {
                logger.info('Translator', `Hidraw monitor stop result: ${JSON.stringify(result)}`);
            }).catch(error => {
                logger.error('Translator', 'Failed to stop hidraw monitor', error);
            });
        }
    }

    // Add method to get enabled state
    isEnabled(): boolean {
        return this.enabled;
    }

    // Method to get full diagnostic information
    getInputDiagnostics(): object | null {
        if (!this.shortcutInput) return null;
        return this.shortcutInput.getDiagnostics();
    }

    // New methods for confidence threshold
    setConfidenceThreshold(threshold: number): void {
        logger.debug('Translator', `Setting confidence threshold to: ${threshold}`);
        this.confidenceThreshold = threshold;

        // Update the textRecognizer with the new threshold
        this.textRecognizer.setConfidenceThreshold(threshold);
    }

    getConfidenceThreshold(): number {
        return this.confidenceThreshold;
    }

    setGroupingPower = (power: number): void => {
        this.textRecognizer.setGroupingPower(power);
    }

    setHideIdenticalTranslations = (enabled: boolean): void => {
        this.hideIdenticalTranslations = enabled;
    }

    // Once its icon or count is left to the game, a name or a unit often reads the same in both languages. Its place stays taken.
    private hideNamesBesideIcons = (regions: TranslatedRegion[]): TranslatedRegion[] =>
        regions.map(r => (hasTakenOff(r) && translationAddsNothing(r.text, r.translatedText) ? { ...r, silent: true } : r));

    setShorterTranslations = (enabled: boolean): void => {
        this.shorterTranslations = enabled;
        this.forgetShorter();
    }

    private forgetShorter(): void {
        this.shorterAsked.clear();
        this.imageState.setShorterTexts(new Map());
    }

    // The overlay calls this for every label it could not fit, on each drawing.
    askShorter = async (tooLong: TranslatedRegion[]): Promise<void> => {
        if (!this.shorterTranslations) return;
        const wanted = new Map(tooLong.map(r => [shorterKey(r), r] as const).filter(([key]) => (this.shorterAsked.get(key) ?? 0) <= Date.now()));
        if (!wanted.size) return;
        for (const key of wanted.keys()) this.shorterAsked.set(key, Infinity);
        if (this.liveLoopActive) {
            // A line that is still being typed out is another text a moment later.
            await new Promise(r => setTimeout(r, LIVE_SHORTER_WAIT_MS));
            const shown = new Set(this.imageState.getRegions().map(shorterKey));
            for (const key of [...wanted.keys()]) {
                if (shown.has(key)) continue;
                wanted.delete(key);
                this.shorterAsked.delete(key);
            }
            if (!wanted.size) return;
        }
        const keys = [...wanted.keys()];
        const answers = await this.textTranslator.shorterTranslations([...wanted.values()].map(r => [r.text, r.translatedText]));
        // Switched off, or off and on again, while the answer was on its way.
        if (!this.shorterTranslations || !keys.every(key => this.shorterAsked.has(key))) return;
        const texts = new Map(this.imageState.getShorterTexts());
        let found = false;
        answers.forEach((shorter, i) => {
            if (!shorter) this.shorterAsked.set(keys[i], Date.now() + SHORTER_RETRY_MS);
            else if (shorter.length) {
                texts.set(keys[i], shorter);
                found = true;
            }
        });
        if (!found) return;
        while (texts.size > SHORTER_KEPT) {
            const oldest = texts.keys().next().value as string;
            texts.delete(oldest);
            this.shorterAsked.delete(oldest);
        }
        this.imageState.setShorterTexts(texts);
    }

    setPauseGameOnOverlay = (enabled: boolean): void => {
        logger.debug('Translator', `Setting pauseGameOnOverlay to: ${enabled}`);
        this.pauseGameOnOverlay = enabled;

        // Pausing during live would freeze the game and starve the capture of frames, so only the screenshot overlay counts.
        if (enabled && this.imageState.isVisible() && !this.liveLoopActive) {
            this.holdGame('overlay');
        } else if (!enabled) {
            this.releaseGame('overlay');
        }
    }

    // Method to get pause game on overlay state
    getPauseGameOnOverlay = (): boolean => {
        return this.pauseGameOnOverlay;
    }

    private holdGame = (by: GameHold): void => {
        const alreadyHeld = this.gameHolds.size > 0;
        this.gameHolds.add(by);
        if (alreadyHeld) return;
        const appid = Number(Router.MainRunningApp?.appid);
        if (!appid) {
            logger.debug('Translator', 'No game running to pause');
            return;
        }
        this.imageState.setGameFrozen(null);
        call<[number], boolean>('pause_game', appid).then(paused => {
            if (paused) logger.info('Translator', `Game paused, appid ${appid}`);
            else logger.error('Translator', `Failed to pause game, appid ${appid}`);
            if (this.gameHolds.size > 0) this.imageState.setGameFrozen(paused);
        }).catch(err => {
            logger.error('Translator', 'Error pausing game', err);
            this.imageState.setGameFrozen(false);
        });
    }

    private releaseGame = (by: GameHold): void => {
        if (!this.gameHolds.delete(by) || this.gameHolds.size > 0) return;
        this.imageState.setGameFrozen(false);
        call<[], boolean>('resume_game').catch(err => logger.error('Translator', 'Error resuming game', err));
    }

    // Methods for progress indicator
    onProgress(callback: (progressInfo: ProgressInfo) => void): void {
        this.progressListeners.push(callback);
    }

    offProgress(callback: (progressInfo: ProgressInfo) => void): void {
        const index = this.progressListeners.indexOf(callback);
        if (index !== -1) {
            this.progressListeners.splice(index, 1);
        }
    }

    onToggleHeld(callback: (held: boolean) => void): void {
        this.toggleHeldListeners.push(callback);
    }

    offToggleHeld(callback: (held: boolean) => void): void {
        const index = this.toggleHeldListeners.indexOf(callback);
        if (index !== -1) {
            this.toggleHeldListeners.splice(index, 1);
        }
    }

    private setTogglePress(press: { at: number; hid: boolean } | null): void {
        this.togglePress = press;
        for (const callback of this.toggleHeldListeners) callback(press !== null);
    }

    private notifyProgressListeners(progressInfo: ProgressInfo): void {
        for (const callback of this.progressListeners) {
            callback(progressInfo);
        }
    }

    // Clean up resources when plugin is unmounted
    cleanup(): void {
        this.dismiss();
        this.setLiveDebug(false);

        if (this.shortcutInput) {
            this.shortcutInput.unregister();
        }

        // Stop backend hidraw monitor
        call('stop_hidraw_monitor').catch(error => {
            logger.error('Translator', 'Failed to stop hidraw monitor', error);
        });
    }

    notify = async (message: string, duration: number = 1000, body?: string): Promise<void> => {
        toaster.toast({
            title: message,
            body: body || message,
            duration: duration,
            critical: true
        });
    }

    dismiss = (): void => {
        if (this.selectionModeActive) {
            this.selectionModeActive = false;
            this.notifySelectionModeListeners();
            this.releaseGame('selection');
        }
        if (this.liveLoopActive) {
            this.liveLoopActive = false;
            this.liveLoopRunId++;
            this.liveCommitted = true;
            this.livePendingRender = null;
            this.liveMotionStartAt = null;
            this.liveAutoHidden = false;
            this.imageState.setLiveStatus(null);
            this.imageState.setLiveMode(false);
            call('set_session_light_ocr', false).catch(err =>
                logger.warn('Translator', 'set_session_light_ocr(false) failed', err)
            );
            call('set_session_persistent_capture', false).catch(err =>
                logger.warn('Translator', 'set_session_persistent_capture(false) failed', err)
            );
            this.notifyLiveModeListeners();
        }
        this.currentRunId++;
        this.isProcessing = false;
        this.lastShot = null;
        this.setTogglePress(null);
        if (this.imageState.isVisible()) {
            this.imageState.hideImage();
            this.shortcutInput.setOverlayVisible(false);
        }
        // Dismissed during the capture there is no overlay to hide yet, but the game is already frozen.
        this.releaseGame('overlay');
    }

    // A running game is not enough -- backgrounded games keep MainRunningApp set while the menu is on screen.
    private isGameOnScreen = (): boolean =>
        !!Number(Router.MainRunningApp?.appid) && window.location.pathname.includes('apprunning');

    isLiveLoopActive = (): boolean => this.liveLoopActive;

    onLiveModeChanged(cb: (active: boolean) => void): void {
        this.liveModeListeners.push(cb);
    }

    offLiveModeChanged(cb: (active: boolean) => void): void {
        const i = this.liveModeListeners.indexOf(cb);
        if (i !== -1) this.liveModeListeners.splice(i, 1);
    }

    private notifyLiveModeListeners(): void {
        for (const cb of this.liveModeListeners) cb(this.liveLoopActive);
    }

    isSelectionModeActive = (): boolean => this.selectionModeActive;

    onSelectionModeChanged(cb: (active: boolean) => void): void {
        this.selectionModeListeners.push(cb);
    }

    offSelectionModeChanged(cb: (active: boolean) => void): void {
        const i = this.selectionModeListeners.indexOf(cb);
        if (i !== -1) this.selectionModeListeners.splice(i, 1);
    }

    private notifySelectionModeListeners(): void {
        for (const cb of this.selectionModeListeners) cb(this.selectionModeActive);
    }

    // Per-button edge events, used by the overlay to move the selection highlight.
    onNavButton(cb: (name: string) => void): void {
        this.shortcutInput.onButtonDown(cb);
    }

    offNavButton(cb: (name: string) => void): void {
        this.shortcutInput.offButtonDown(cb);
    }

    toggleSelectionMode = (): void => {
        if (this.selectionModeActive) this.exitSelectionMode();
        else this.enterSelectionMode();
    }

    enterSelectionMode = (): void => {
        if (this.selectionModeActive) return;
        if (!this.imageState.isVisible() || this.imageState.isLoading()) return;
        // Hidden labels leave nothing to highlight.
        if (!this.imageState.areTranslationsVisible()) return;
        if (this.translationMode === 'live' && !this.liveLoopActive) return;
        this.selectionModeActive = true;
        // Freeze the game so d-pad navigation can't move it.
        this.holdGame('selection');
        this.notifySelectionModeListeners();
    }

    exitSelectionMode = (): void => {
        if (!this.selectionModeActive) return;
        this.selectionModeActive = false;
        this.notifySelectionModeListeners();
        this.releaseGame('selection');
    }

    setPauseButton = (name: string): void => {
        this.pauseButton = name || 'none';
        this.syncAssignedButtons();
    }

    setToggleLabelsButton = (name: string): void => {
        this.toggleLabelsButton = name || 'none';
        this.syncAssignedButtons();
    }

    setRetryButton = (name: string): void => {
        this.retryButton = name || 'none';
        this.syncAssignedButtons();
    }

    // A button left over from Pick words does nothing while that is hidden, so it must not block the others.
    private usablePauseButton = (): string => this.imageState.isDictionaryEnabled() ? this.pauseButton : 'none';

    // With the right half of the shortcut showing the original, a separately bound Original button is out of use.
    private quickShowsOriginal = (): boolean => {
        const quick = quickToggleButton(this.shortcutInput.getInputMode());
        const taken = [this.usablePauseButton(), this.retryButton].flatMap(b => b === 'BOTH_PADS' ? ['LEFT_PAD_TOUCH', 'RIGHT_PAD_TOUCH'] : [b]);
        return this.shortcutInput.getQuickToggleEnabled() && quick !== null && !taken.includes(quick);
    }

    private syncAssignedButtons = (): void => {
        const toggle = this.quickShowsOriginal() ? 'none' : this.toggleLabelsButton;
        this.shortcutInput.setAssignedButtons([this.usablePauseButton(), toggle, this.retryButton].filter(b => b !== 'none'));
    }

    // Fires on a single press of either separately-bound button.
    private handleAssignedButton = (name: string): void => {
        if (!this.enabled) return;
        // Each half of the main combo arrives as its own press, so a button shared with it must not double as an action.
        const mainButtons = inputModeButtons(this.shortcutInput.getInputMode());
        const pressed = name === 'BOTH_PADS' ? ['LEFT_PAD_TOUCH', 'RIGHT_PAD_TOUCH'] : [name];
        if (pressed.some(b => mainButtons.includes(b))) return;
        // While the dictionary is hidden a leftover Pick Words binding must fall through to Hide / Show Labels.
        if (this.pauseButton !== 'none' && name === this.pauseButton && this.imageState.isDictionaryEnabled()) {
            this.toggleSelectionMode();
            return;
        }
        if (this.retryButton !== 'none' && name === this.retryButton) {
            this.retryTranslation().catch(err => logger.error('Translator', 'Retry failed', err));
            return;
        }
        if (this.toggleLabelsButton !== 'none' && name === this.toggleLabelsButton && !this.quickShowsOriginal()) {
            this.pressToggle();
        }
    }

    private pressToggle = (): void => {
        this.setTogglePress(null);
        if (!this.imageState.isVisible() || this.imageState.isLoading() || this.selectionModeActive) return;
        this.imageState.toggleTranslationsVisibility();
        this.setTogglePress({ at: Date.now(), hid: !this.imageState.areTranslationsVisible() });
    }

    private releaseToggle = (): void => {
        const press = this.togglePress;
        this.setTogglePress(null);
        if (!press?.hid || Date.now() - press.at < PEEK_HOLD_MS) return;
        if (this.imageState.isVisible() && !this.imageState.areTranslationsVisible()) this.imageState.toggleTranslationsVisibility();
    }

    // The press turned into the shortcut combo, so put the labels back the way they were.
    private cancelToggle = (): void => {
        const press = this.togglePress;
        this.setTogglePress(null);
        if (press && this.imageState.isVisible()) this.imageState.toggleTranslationsVisibility();
    }

    startLiveLoop = async (prewarm: boolean = false): Promise<void> => {
        if (this.liveLoopActive) return;
        if (!this.enabled) return;
        // Without a focused game there is no layer separation: captures would contain our own labels and the loop feeds on itself.
        if (!this.isGameOnScreen()) {
            this.notify('Live translation needs a game on screen', 3000, 'Switch to a running game, then enable live mode');
            return;
        }
        if (!this.canStartTranslation()) return;

        const runId = ++this.liveLoopRunId;
        this.liveLoopActive = true;
        // Prewarm keeps labels buffered and the pill on "starting" until the hold commits.
        this.liveCommitted = !prewarm;
        this.liveShortcutUsed = false;
        this.livePendingRender = null;
        this.liveHasBootstrapped = false;
        this.liveSuspectedMotionAt = null;
        this.liveMotionStartAt = null;
        this.liveAutoHidden = false;
        this.liveNextGap = 100;
        this.livePhase2Failures = 0;
        this.liveQuickUnavailable = 0;
        this.livePendingTicks = 0;
        this.liveLastKeepaliveAt = 0;
        this.liveLastPhase2At = 0;
        this.liveRegionsDirty = false;
        this.liveDoubted = false;
        this.liveSettleRead = false;
        this.liveVanished = null;
        this.liveTracking = false;
        this.liveLastInk = null;
        this.liveLooks = null;
        this.liveColours.clear();
        this.inkWords.clear();
        const pacing = { ...livePacingFor(this.ocrProvider), ...this.liveDebug?.switches.pacing };
        this.livePacer = new LiveOcrPacer(pacing, Date.now());
        this.liveDebug?.log('start', { provider: this.ocrProvider, pacing, switches: this.liveDebug.switches });
        this.liveVerifyAt = null;
        this.liveWasUserHidden = false;
        this.imageState.setLiveMode(true);
        this.imageState.setLiveStatus(prewarm ? 'holding' : 'starting');
        this.notifyLiveModeListeners();

        try {
            await call<[boolean], boolean>('set_session_light_ocr', true);
        } catch (err) {
            logger.warn('Translator', 'set_session_light_ocr(true) failed', err);
        }
        try {
            // The appid lets the backend lock the pipewire stream to game-only frames.
            const appid = Number(Router.MainRunningApp?.appid) || 0;
            await call<[boolean, number], boolean>('set_session_persistent_capture', true, appid);
        } catch (err) {
            logger.warn('Translator', 'set_session_persistent_capture(true) failed', err);
        }
        try {
            await call<[], boolean>('reset_live_motion_state');
        } catch (err) {
            logger.warn('Translator', 'reset_live_motion_state failed', err);
        }

        // A quick hold-release can cancel us mid-setup, so undo the session flags dismiss raced with unless a newer session needs them.
        if (runId !== this.liveLoopRunId || !this.liveLoopActive) {
            if (!this.liveLoopActive) {
                call('set_session_light_ocr', false).catch(() => {});
                call('set_session_persistent_capture', false).catch(() => {});
            }
            return;
        }

        logger.info('Translator', 'Live translation loop started');
        while (this.liveLoopActive && runId === this.liveLoopRunId) {
            if (!this.isGameOnScreen()) {
                this.stopLiveWithError('The game left the screen');
                break;
            }
            let ok = false;
            try {
                ok = await this.runOneLiveTick(runId);
            } catch (err) {
                if (runId !== this.liveLoopRunId) break;
                logger.error('Translator', 'Live tick error', err);
            }
            if (this.liveLoopActive && runId === this.liveLoopRunId) {
                if (ok && this.liveCommitted && this.liveHasBootstrapped && this.imageState.getLiveStatus() === 'starting') {
                    this.imageState.setLiveStatus('on');
                }
                // Adaptive cadence: 50 ms while the screen moves, 150 ms when idle.
                await new Promise(r => setTimeout(r, ok ? this.liveNextGap : 500));
            }
        }
        logger.info('Translator', 'Live translation loop ended');
        this.liveDebug?.log('stop', { starved: this.livePacer.starved });
    }

    stopLiveLoop = (): void => {
        if (!this.liveLoopActive) return;
        this.dismiss();
    }

    private stopLiveWithError = (body: string): void => {
        this.notify('Live translation stopped', 3000, body);
        this.dismiss();
    }

    // The hold completed: reveal whatever loaded during it, otherwise keep the pill on "starting" until it does.
    private commitLive = (): void => {
        if (!this.liveLoopActive || this.liveCommitted) return;
        this.liveCommitted = true;
        this.liveShortcutUsed = true;
        if (this.livePendingRender) {
            const { regions, frameDims } = this.livePendingRender;
            this.livePendingRender = null;
            this.imageState.showTranslatedImage("", regions, true, frameDims);
            this.countLiveShortcut(regions);
        }
        this.imageState.setLiveStatus(this.liveHasBootstrapped ? 'on' : 'starting');
    }

    private countLiveShortcut(shown: TranslatedRegion[]): void {
        if (!this.liveShortcutUsed || !shown.some(isTranslated)) return;
        this.liveShortcutUsed = false;
        this.onShortcutUsed();
    }

    private withInkWords(regions: TranslatedRegion[]): TranslatedRegion[] {
        const late = (r: TranslatedRegion) => (r.marks && !r.inkWords && this.inkWords.get(r.text)) || undefined;
        return regions.some(late) ? regions.map(r => ({ ...r, inkWords: late(r) ?? r.inkWords })) : regions;
    }

    private findInkWords = async (runId: number): Promise<void> => {
        const wanted = this.imageState.getRegions().filter(r => r.marks && !r.inkWords && !r.pending && !r.carried && !r.lost && !r.silent && !this.inkWords.has(r.text));
        if (!wanted.length) return;
        if (this.inkWords.size > INK_WORDS_KEPT) this.inkWords.clear();
        for (const r of wanted) this.inkWords.set(r.text, null);
        const answers = await this.textTranslator.findInkWords(wanted);
        if (!answers || runId !== this.liveLoopRunId) return;
        wanted.forEach((r, i) => this.inkWords.set(r.text, answers[i]));
        const shown = this.imageState.getRegions(), filled = this.withInkWords(shown);
        if (filled !== shown && !this.selectionModeActive) this.imageState.setRegions(filled);
    }

    // Before commit, hold the latest labels back so nothing shows until the user finishes the hold.
    private renderLiveRegions = (regions: TranslatedRegion[], frameDims: { width: number; height: number }): void => {
        regions = this.withInkWords(regions);
        if (this.liveLooks) regions = applyLabelLooks(regions, this.liveLooks, this.liveLastInk, this.liveColours);
        // Text that left while OCR or translation ran must not flash its label.
        if (this.liveLastInk) regions = applyLabelInk(regions, this.liveLastInk, Date.now());
        regions = keepLabelKeys(this.imageState.getRegions(), regions);
        this.livePacer.labelsShown(regions.flatMap(r => r.liveId === undefined ? [] : [r.liveId]), Date.now());
        if (!this.liveCommitted) {
            this.livePendingRender = { regions, frameDims };
            return;
        }
        // A tick that was already in flight when selection started must not move the labels under the highlight.
        if (this.selectionModeActive) return;
        this.imageState.showTranslatedImage("", regions, true, frameDims);
        this.countLiveShortcut(regions);
        // A placeholder that went up after this read's capture marks text the read has not seen.
        if (this.liveHintAt <= this.liveLastPhase2At) this.imageState.setLiveHint(null);
    }

    // Marks where the helper saw new text, so the wait for OCR and translation is visible on screen.
    private showLiveHint = (seen: { new_box?: number[]; width?: number; height?: number } | null, now: number): void => {
        const b = seen?.new_box;
        const off = this.liveDebug?.switches.noHint || this.liveDebug?.switches.noNewText;
        if (!seen || !b || b.length !== 4 || !seen.width || !seen.height || off || !this.livePacer.trustsNewText(now)) {
            this.imageState.setLiveHint(null);
            return;
        }
        const rect = { left: b[0], top: b[1], right: b[2], bottom: b[3] };
        if (this.imageState.setLiveHint(rect, { width: seen.width, height: seen.height })) this.liveHintAt = now;
    }

    private runOneLiveTick = async (runId: number): Promise<boolean> => {
        if (runId !== this.liveLoopRunId) return false;

        // These branches skip backend calls; ping anyway or the backend watchdog reaps the session after 30 s.
        if (this.selectionModeActive || this.imageState.isUserHidden()) {
            if (Date.now() - this.liveLastKeepaliveAt > 5000) {
                this.liveLastKeepaliveAt = Date.now();
                call('take_screenshot', '', 'quick').catch(() => {});
            }
        }

        // Selection mode freezes the labels: don't capture or re-OCR so they stay put under the highlight.
        if (this.selectionModeActive) {
            this.imageState.setLiveHint(null);
            this.liveNextGap = 200;
            return true;
        }

        if (!this.liveHasBootstrapped) {
            return await this.runPhase2Tick(runId);
        }

        // User toggled labels off: idle the whole loop so hidden time can't spend OCR or translation quota.
        if (this.imageState.isUserHidden()) {
            this.imageState.setLiveHint(null);
            this.liveWasUserHidden = true;
            this.liveSuspectedMotionAt = null;
            this.liveMotionStartAt = null;
            this.liveVerifyAt = null;
            this.liveNextGap = 300;
            return true;
        }
        if (this.liveWasUserHidden) {
            this.liveWasUserHidden = false;
            // The backend dedups unchanged frames, so a static screen restores labels without OCR.
            return await this.runPhase2Tick(runId);
        }

        const result = await call<[string, string], ScreenshotResponse>('take_screenshot', '', 'quick');
        if (runId !== this.liveLoopRunId) return false;
        const motion = result?.motion;

        if (motion === 'unavailable') {
            this.liveQuickUnavailable++;
            if (this.liveQuickUnavailable >= 5) {
                this.stopLiveWithError('Screen monitoring is not available');
            }
            return false;
        }
        this.liveQuickUnavailable = 0;
        if (motion !== 'pending') this.livePendingTicks = 0;

        const now = Date.now();
        let paced = false;
        if (this.liveTracking) {
            const ink = toLabelPercents(result?.ink);
            if (ink) {
                this.liveLastInk = ink;
                this.imageState.applyLiveInk(ink);
            }
            // A yes from the pacer has already paid for the OCR call out of the budget.
            const newText = !!result?.new_text && !this.liveDebug?.switches.noNewText;
            paced = this.livePacer.tick(now, motion ?? 'pending', this.liveLastPhase2At, this.imageState.getRegions(), newText);
            if (paced) this.liveDebug?.log('paced', { why: this.livePacer.lastCall });
        }
        this.liveDebug?.change('probe', { motion, newText: !!result?.new_text, box: result?.new_box ?? null });
        this.showLiveHint(this.liveTracking && result?.new_text ? result : null, now);

        if (motion === 'settled') {
            this.liveMotionStartAt = null;
            this.liveVerifyAt = null;
            this.liveNextGap = 100;
            // On an empty budget the read waits, and the pacer fires it once a call is free again.
            if (this.liveTracking && !paced) return true;
            return await this.runPhase2Tick(runId);
        }
        // Selection may have started while the probe was in flight; leave the labels exactly as they are.
        if (this.selectionModeActive) return true;
        if (motion === 'motion') {
            // Visible motion supersedes the button hint; the settle path will fire phase 2.
            this.liveSuspectedMotionAt = null;
            this.liveVerifyAt = null;
            this.liveLastActivityAt = Date.now();
            this.liveNextGap = 50;
            // Labels sitting on the changed area are stale right now -- shimmer them immediately.
            if (result.blocks && result.blocks.length > 0) {
                if (this.imageState.markLiveRegionsPendingInBlocks(result.blocks)) {
                    this.liveRegionsDirty = true;
                }
            }
            // Tracked labels hide by their own strokes, so the rest stay up while the scene keeps moving.
            if (this.liveTracking) {
                return paced ? await this.runPhase2Tick(runId) : true;
            }
            if (this.liveMotionStartAt === null) {
                this.liveMotionStartAt = Date.now();
            } else if (!this.liveAutoHidden && Date.now() - this.liveMotionStartAt > 300
                && this.imageState.areTranslationsVisible()) {
                // Sustained motion means the text under the labels moved or is gone -- hide them.
                this.liveAutoHidden = true;
                this.imageState.setTranslationsVisible(false);
            }
            return true;
        }
        if (motion === 'no_motion') {
            this.liveMotionStartAt = null;
            this.liveNextGap = 100;
            // 300 ms is enough for the game UI to react to a press; the debounce keeps button mashing from spamming captures.
            if (this.liveSuspectedMotionAt !== null
                && Date.now() - this.liveSuspectedMotionAt > 300
                && Date.now() - this.liveLastPhase2At > 700) {
                this.imageState.setLabelsStale(true);
                // A press gets its read even on an empty budget.
                if (this.liveTracking && !paced) this.livePacer.spend(now);
                const ok = await this.runPhase2Tick(runId);
                if (ok && runId === this.liveLoopRunId) {
                    // One converging recheck catches typewriter text that was still animating.
                    this.liveVerifyAt = Date.now() + 900;
                }
                return ok;
            }
            if (this.liveVerifyAt !== null && Date.now() >= this.liveVerifyAt) {
                this.liveVerifyAt = null;
                return await this.runPhase2Tick(runId, true);
            }
            if (paced || this.liveRetryDue()) return await this.runPhase2Tick(runId);
            // Idle poll: base-plane frames see under our labels, catching changes the gate can't.
            // The second read of new text does not wait for the slow poll.
            const pollMs = this.livePollIntervalMs(this.liveSettleRead);
            if (pollMs > 0 && Date.now() - this.liveLastPhase2At > pollMs) {
                return await this.runPhase2Tick(runId, true);
            }
            return true;
        }
        // 'pending': the worker had no fresh frame; keep state and retry soon.
        this.livePendingTicks++;
        if (paced || this.liveRetryDue()) return await this.runPhase2Tick(runId);
        // A stalled stream (paused or frozen game) never delivers the settle that restores hidden labels; recheck directly.
        if (this.livePendingTicks >= 6 && (this.liveAutoHidden || this.liveRegionsDirty)
            && Date.now() - this.liveLastPhase2At > 700) {
            this.imageState.setLabelsStale(true);
            return await this.runPhase2Tick(runId);
        }
        // Until the first frame arrives the stream may be locked to the wrong appid, so poll through gamescopectl meanwhile.
        const pendingPollMs = this.livePollIntervalMs();
        if (result?.no_frames && pendingPollMs > 0 && this.livePendingTicks >= 6
            && Date.now() - this.liveLastPhase2At > pendingPollMs) {
            return await this.runPhase2Tick(runId, true);
        }
        this.liveNextGap = 75;
        return true;
    }

    // A still screen gets no read by itself, so a translation that failed there would never be asked for again.
    private liveRetryDue = (): boolean => Date.now() - this.liveLastPhase2At > 700
        && this.imageState.getRegions().some(r => r.retryAt !== undefined && Date.now() >= r.retryAt);

    // On-device OCR only (cloud would burn quota); fast cadence within 10 s of activity, a dead screen rarely changes by itself.
    private livePollIntervalMs = (soon = false): number => {
        const active = soon || Date.now() - this.liveLastActivityAt < 10_000;
        if (this.ocrProvider === 'chromescreenai') return active ? 1000 : 4000;
        if (this.ocrProvider === 'rapidocr') return active ? 4000 : 8000;
        return 0;
    }

    // Phase 2: silent base-plane capture, then OCR + translate. quiet=true (idle poll) skips skeletons.
    private runPhase2Tick = async (runId: number, quiet: boolean = false): Promise<boolean> => {
        if (runId !== this.liveLoopRunId) return false;
        // An unchanged frame is read again only for dirty labels.
        if (this.liveRetryDue()) this.liveRegionsDirty = true;
        this.liveLastPhase2At = Date.now();

        const appName = Router.MainRunningApp?.display_name || "";
        // A line caught while it was typing out leaves the screen too still for the poll to notice, so new text gets one more read.
        const settle = quiet && this.liveSettleRead;
        // Polls let the backend skip capture+OCR when the frame signature barely moved.
        const captureMode = (quiet && !settle && !this.liveRegionsDirty && !this.liveDoubted) ? 'poll' : 'clean';
        let result: ScreenshotResponse | null = null;
        try {
            result = await call<[string, string], ScreenshotResponse>('take_screenshot', appName, captureMode);
        } catch (err) {
            logger.warn('Translator', 'Live clean capture failed', err);
        }
        if (runId !== this.liveLoopRunId) return false;

        if (!result || (!result.path && !result.unchanged)) {
            return this.countPhase2Failure('Screen capture keeps failing');
        }
        this.liveSettleRead = false;
        this.liveDebug?.log('pass', { quiet, mode: captureMode, settle, unchanged: !!result.unchanged, askedAt: this.liveLastPhase2At });
        this.liveHasBootstrapped = true;
        this.liveSuspectedMotionAt = null;

        // Same frame as last time -- labels are correct unless we dropped some on a transient change.
        if (result.unchanged && !this.liveRegionsDirty) {
            this.livePhase2Failures = 0;
            this.restoreAutoHiddenLabels();
            this.imageState.setLabelsStale(false);
            return true;
        }
        if (!result.width || !result.height) {
            return this.countPhase2Failure('Screen capture keeps failing');
        }
        const frameDims = { width: result.width, height: result.height };

        let skeletonShown = false;
        let keptOnError: TranslatedRegion[] = [];
        try {
            const textRegions = await this.watchInkDuring(runId, this.textRecognizer.recognizeTextFile(result.path));
            if (runId !== this.liveLoopRunId) return false;

            const prev = this.imageState.getRegions();
            const reads = rejoinReads(textRegions, prev).map(r => ({ ...r, liveId: ++this.liveLabelSeq })) as TranslatedRegion[];
            // The helper takes the strokes of the new reads from the frame it just captured and says which labels still show.
            const ink = await this.syncLiveLabels([...reads, ...prev]);
            if (runId !== this.liveLoopRunId) return false;
            this.liveTracking = ink !== null;
            if (!ink) {
                this.liveLastInk = null;
                this.liveLooks = null;
            }
            const same = toLabelPercents(result.same);
            const lately = this.liveVanished && Date.now() - this.liveVanished.at <= LIVE_VANISHED_MS ? this.liveVanished.regions : [];
            const { merged, fresh, freshSet, grown, changed, counted, doubted, vanished, unread } = reconcileLiveRegions({
                prev,
                next: reads,
                changedBlocks: result.changed_blocks,
                frameDims,
                ink,
                same,
                vanished: this.liveDebug?.switches.noAdrift ? undefined : lately,
                latinIsDecor: latinRowsAreDecor(this.getInputLanguage()) && !this.liveDebug?.switches.noDecor,
                steadyBox: !this.liveDebug?.switches.noSteadyBox,
            });
            let backdropMoved = false;
            if (ink) {
                await this.syncLiveLabels(merged, true);
                if (runId !== this.liveLoopRunId) return false;
                backdropMoved = this.imageState.setBackdrop(this.liveBackdrop, changed || fresh.length > 0);
            }
            keptOnError = merged.filter(r => !freshSet.has(r) && !r.pending);
            this.liveVanished = { regions: vanished, at: Date.now() };
            this.liveDoubted = doubted && !this.liveDebug?.switches.noDoubtReads;
            this.liveSettleRead = fresh.length > 0 && (!settle || grown.size > 0) && this.livePollIntervalMs() > 0 && !this.liveDebug?.switches.noSettleRead;
            // A label whose translation failed is invisible, so nothing else would ever ask for it again.
            const retry = merged.filter(r => !freshSet.has(r) && r.retryAt !== undefined && Date.now() >= r.retryAt);
            retry.forEach(r => freshSet.add(r));
            const wanted = [...fresh, ...retry];
            // The backend skips a region that already carries a translation.
            const asked = wanted.map(r => r.retryAt === undefined ? r : { ...r, translatedText: undefined } as unknown as TranslatedRegion);
            const waiting = (r: TranslatedRegion): TranslatedRegion => ({ ...r, translatedText: "", pending: true });
            this.livePacer.passDone(Date.now(), changed, !!this.liveDebug?.switches.noWaitReset);
            this.liveDebug?.log('read', {
                regions: reads.length, fresh: fresh.length, changed, vanished: vanished.length,
                unread: unread.map(k => [k.liveId, ink?.get(k.liveId as number) ?? null, same?.get(k.liveId as number) ?? null, k.misses ?? 0]),
            });
            // A highlight that moved to another menu row changes colours, not text.
            const repainted = !!this.liveLooks && applyLabelLooks(merged, this.liveLooks, ink, this.liveColours) !== merged;

            if (!this.liveRegionsDirty && !changed && !repainted && retry.length === 0) {
                if (counted || backdropMoved) this.renderLiveRegions(merged, frameDims);
                this.livePhase2Failures = 0;
                this.restoreAutoHiddenLabels();
                this.imageState.setLabelsStale(false);
                return true;
            }

            if (wanted.length === 0) {
                // Only removals or shimmer-restores: nothing to translate.
                this.renderLiveRegions(merged, frameDims);
                this.liveRegionsDirty = false;
                this.livePhase2Failures = 0;
                this.restoreAutoHiddenLabels();
                this.imageState.setLabelsStale(false);
                await this.notifyLabelsUpdated();
                return true;
            }

            // Instant preview: settled labels stay put, cached new text renders now, the rest shimmer.
            if (!wanted.every(r => r.translatedText)) {
                const instant = await this.textTranslator.translateCachedOnly(asked);
                if (runId !== this.liveLoopRunId) return false;
                const preview = merged.map(r => {
                    // A label that is asked for again stays hidden, or it would pulse at every try.
                    if (!freshSet.has(r) || r.retryAt !== undefined) return r;
                    const inst = instant ? instant[wanted.indexOf(r)] : null;
                    if (inst && inst.translatedText) {
                        return { ...inst, liveId: r.liveId, tracked: r.tracked, unseen: r.unseen, adrift: r.adrift, silent: translationAddsNothing(inst.text, inst.translatedText) };
                    }
                    // A line that is typing out keeps its last translation until the longer one arrives, so it does not blink.
                    const keep = this.liveDebug?.switches.carry ?? this.liveKeepTranslation;
                    const last = keep ? grown.get(r) : undefined;
                    return last ? { ...r, translatedText: last, carried: true } : waiting(r);
                });
                skeletonShown = preview.some(r => r.pending || r.carried);
                this.renderLiveRegions(preview, frameDims);
                this.restoreAutoHiddenLabels();
                this.imageState.setLabelsStale(false);
            }

            const translatedFresh = await this.watchInkDuring(runId, this.textTranslator.translateText(asked));
            if (runId !== this.liveLoopRunId) return false;

            const finalRegions: TranslatedRegion[] = [];
            for (const r of merged) {
                if (!freshSet.has(r)) {
                    finalRegions.push(r);
                    continue;
                }
                const t = translatedFresh[wanted.indexOf(r)];
                if (!t) continue;
                // Kept but not drawn, so the next pass does not take the same text for new again.
                const silent = translationAddsNothing(t.text, t.translatedText);
                const tries = t.failed ? (r.tries ?? 0) + 1 : undefined;
                const retryAt = tries !== undefined && tries <= LIVE_RETRY_MAX ? Date.now() + LIVE_RETRY_MS * 2 ** (tries - 1) : undefined;
                finalRegions.push({ ...t, failed: undefined, liveId: r.liveId, tracked: r.tracked, unseen: r.unseen, adrift: r.adrift, silent, tries, retryAt });
            }

            this.renderLiveRegions(finalRegions, frameDims);
            void this.findInkWords(runId);
            this.liveRegionsDirty = false;
            this.livePhase2Failures = 0;
            this.restoreAutoHiddenLabels();
            this.imageState.setLabelsStale(false);
            await this.notifyLabelsUpdated();
            return true;
        } catch (err) {
            if (runId !== this.liveLoopRunId) return false;
            this.imageState.setLabelsStale(false);
            // Don't leave shimmering boxes up after a failure; the labels that were already valid stay.
            if (skeletonShown) {
                this.renderLiveRegions(keptOnError, frameDims);
            }
            logger.error('Translator', 'Live OCR/translate failed', err);
            this.liveDebug?.log('error', { message: String(err) });
            const msg = err instanceof NetworkError ? 'No internet connection'
                : err instanceof ApiKeyError ? (err.message || 'Invalid API key')
                : err instanceof RateLimitError ? (err.message || 'Rate limit reached')
                : err instanceof ModelNotAvailableError ? err.message
                : 'Recognition or translation keeps failing';
            return this.countPhase2Failure(msg);
        }
    }

    // Only undoes our own motion-hide, never a manual hide via the toggle shortcut.
    private restoreAutoHiddenLabels = (): void => {
        if (!this.liveAutoHidden) return;
        this.liveAutoHidden = false;
        this.imageState.setTranslationsVisible(true);
    }

    private countPhase2Failure = (message: string): boolean => {
        this.imageState.setLabelsStale(false);
        this.livePhase2Failures++;
        if (this.livePhase2Failures >= 4) {
            this.stopLiveWithError(message);
        }
        return false;
    }

    // Makes these labels the set the capture helper follows, null when it is not tracking.
    private syncLiveLabels = async (regions: TranslatedRegion[], withBackdrop = false): Promise<LabelPercents | null> => {
        const rows = regions.flatMap(r => r.liveId === undefined ? [] : [[
            r.liveId, Math.round(r.rect.left), Math.round(r.rect.top), Math.round(r.rect.right), Math.round(r.rect.bottom),
        ]]);
        try {
            const synced = await call<[number[][], boolean], { ink: Record<string, number>; looks?: LabelLooksWire; backdrop?: BackdropWire | null } | null>('sync_live_labels', rows, withBackdrop);
            const ink = toLabelPercents(synced?.ink);
            if (ink) {
                this.liveLastInk = ink;
                this.liveLooks = toLabelLooks(synced?.looks);
                this.liveBackdrop = toBackdrop(synced?.backdrop);
            }
            return ink;
        } catch (err) {
            logger.warn('Translator', 'sync_live_labels failed', err);
            return null;
        }
    }

    // The loop is blocked during an OCR or translation request, but labels must still hide when their text leaves.
    private watchInkDuring = async <T,>(runId: number, work: Promise<T>): Promise<T> => {
        if (!this.liveTracking) return work;
        let busy = true;
        const done = () => { busy = false; };
        work.then(done, done);
        while (busy) {
            await new Promise(r => setTimeout(r, LIVE_INK_POLL_MS));
            if (!busy || runId !== this.liveLoopRunId) break;
            try {
                const seen = await call<[], { ink?: Record<string, number>; new_box?: number[]; width?: number; height?: number } | null>('live_label_ink');
                if (!busy || runId !== this.liveLoopRunId) break;
                const ink = toLabelPercents(seen?.ink);
                if (ink && !this.selectionModeActive) {
                    this.liveLastInk = ink;
                    this.imageState.applyLiveInk(ink);
                }
                // Text that turns up while this read is still running gets its placeholder right away.
                if (seen?.new_box && !this.selectionModeActive) this.showLiveHint(seen, Date.now());
            } catch (err) {
                break;
            }
        }
        return work;
    }

    private notifyLabelsUpdated = async (): Promise<void> => {
        try {
            await call<[], boolean>('notify_live_labels_updated');
        } catch (err) {
            logger.warn('Translator', 'notify_live_labels_updated failed', err);
        }
    }

    takeScreenshotAndTranslate = async (byShortcut = false): Promise<void> => {
        // If already processing or disabled, return
        if (this.isProcessing || !this.enabled) {
            logger.debug('Translator', 'Already processing a screenshot or plugin disabled, skipping');
            return;
        }

        if (this.liveLoopActive) {
            logger.debug('Translator', 'Live mode active, ignoring single-shot trigger');
            return;
        }

        if (!this.canStartTranslation()) return;

        const runId = ++this.currentRunId;
        const isCancelled = (): boolean => runId !== this.currentRunId;
        this.lastShot = null;

        try {
            this.isProcessing = true;

            // Pause first so the game freezes before the screenshot
            if (this.pauseGameOnOverlay) this.holdGame('overlay');

            // Take screenshot FIRST while screen is clean (no overlay visible)
            const appName = Router.MainRunningApp?.display_name || "";
            logger.info('Translator', `Taking new screenshot for: ${appName}`);
            const result = await withTimeout(call<[string], ScreenshotResponse>('take_screenshot', appName), 20000);

            if (isCancelled()) {
                logger.debug('Translator', 'Translation cancelled before screenshot processed');
                return;
            }

            if (!result || !result.path || !result.base64) {
                logger.warn('Translator', 'Screenshot capture failed, not opening overlay');
                this.notify('Screen capture failed', 2500, 'Try pressing the shortcut again');
                // No overlay opened, so no overlay closing will release the game.
                this.releaseGame('overlay');
                return;
            }

            logger.debug('Translator', `Screenshot captured, path: ${result.path}, base64 length: ${result.base64.length}`);

            this.imageState.startLoading(t('translator.processing'));
            this.imageState.showImage(result.base64);
            const recognizingStep = this.ocrProvider === 'gemini_vision'
                ? t('translator.recognizingAndTranslating')
                : RECOGNIZING;
            this.imageState.updateProcessingStep(recognizingStep);

            const textRegions = await this.textRecognizer.recognizeTextFile(result.path);
            if (isCancelled()) {
                logger.debug('Translator', 'Translation cancelled after OCR');
                return;
            }
            logger.info('Translator', `Found ${textRegions.length} text regions`);

            if (textRegions.length > 0) {
                const alreadyTranslated = textRegions.every(r => r.translatedText);
                const stepTimer = alreadyTranslated ? undefined : setTimeout(() => {
                    if (!isCancelled()) this.imageState.updateProcessingStep(TRANSLATING);
                }, TRANSLATING_AFTER_MS);

                const translated = await this.translateShot(textRegions, isCancelled).finally(() => clearTimeout(stepTimer));
                if (!translated) {
                    logger.debug('Translator', 'Translation cancelled after translation step');
                    return;
                }
                logger.info('Translator', `Translation complete: ${translated.labels.length} of ${textRegions.length} regions shown`);

                if (translated.problem) {
                    this.showError(translated.problem, 2000);
                    return;
                }
                this.imageState.showTranslatedImage(result.base64, translated.labels);
                this.lastShot = { image: result.base64, regions: textRegions };
                if (byShortcut && translated.labels.some(isTranslated)) this.onShortcutUsed();
            } else {
                this.showError(t('translator.noTextFound'), 2000);
            }
        } catch (error) {
            if (isCancelled()) {
                logger.debug('Translator', 'Translation cancelled, suppressing error UI', error);
                return;
            }

            logger.error('Translator', 'Screenshot and translation error', error);

            if (error instanceof NetworkError) {
                this.showError(error.message || t('translator.noInternet'), 2500);
            } else if (error instanceof ApiKeyError) {
                this.showError(error.message || t('translator.invalidApiKey'), 2500);
            } else if (error instanceof ModelNotAvailableError || error instanceof RateLimitError) {
                this.showError(error.message, 3000);
            } else if (error instanceof CaptureTimeoutError) {
                this.notify(error.message, 2500, t('translator.waitAndRetry'));
                this.releaseGame('overlay');
            } else {
                this.imageState.hideImage();
            }
        }
        finally {
            if (!isCancelled()) {
                this.isProcessing = false;
            }
        }
    }

    // The labels for the texts of a screenshot and what to say when none can be drawn, null when the run was cancelled meanwhile.
    private translateShot = async (regions: TextRegion[], isCancelled: () => boolean, fresh = false): Promise<{ labels: TranslatedRegion[]; problem?: string } | null> => {
        let answered = false;
        const answer = this.textTranslator.translateText(regions, fresh).finally(() => { answered = true; });
        this.imageState.setComing(regions);
        if (this.translationProvider === 'ct2' && this.ocrProvider !== 'gemini_vision') {
            void this.showReadyLabels(regions, () => answered || isCancelled());
        }
        const translated = await answer;
        if (isCancelled()) return null;
        const labels = this.hideNamesBesideIcons(translated).filter(r => !this.isRepeat(r));
        if (labels.some(r => !r.silent)) return { labels };
        return { labels, problem: translated.some(r => r.failed) ? t('translator.translationFailed') : t('translator.nothingToTranslate') };
    }

    private isRepeat = (r: TranslatedRegion): boolean =>
        this.hideIdenticalTranslations && r.translatedText.trim().toLowerCase() === r.text.trim().toLowerCase();

    // Offline translation takes seconds, so each label shows as soon as it is ready.
    private showReadyLabels = async (regions: TextRegion[], isOver: () => boolean): Promise<void> => {
        let labels: TranslatedRegion[] = regions.map(r => ({ ...r, translatedText: '', silent: true, waiting: true }));
        let known = 0;
        while (true) {
            await new Promise(resolve => setTimeout(resolve, READY_POLL_MS));
            if (isOver()) return;
            const ready = await this.textTranslator.translatedSoFar(known);
            if (isOver()) return;
            if (!ready.length || ready.length * LABELS_SET_ANEW < regions.length ** 2) continue;
            known += ready.length;
            const byPlace = new Map(ready);
            labels = this.hideNamesBesideIcons(labels.map((r, i) => byPlace.get(i) ?? r)).map(r => (this.isRepeat(r) ? { ...r, silent: true } : r));
            this.imageState.setRegions(labels);
        }
    }

    // Shows the reason in the status tab, then closes the overlay. What does not fit there goes to a toast.
    private showError = (message: string, ms: number): void => {
        const first = message.split('\n')[0].split('. ')[0].replace(/\.$/, '');
        const text = first.length > ERROR_TEXT_MAX ? `${first.slice(0, ERROR_TEXT_MAX - 1)}…` : first;
        this.imageState.updateProcessingStep(text, true);
        if (message.length > text.length + 1) this.notify(t('translator.translationFailed'), 5000, message);
        // Closed by hand, the overlay may already belong to a newer translation when the timer ends.
        const runId = this.currentRunId;
        setTimeout(() => {
            if (runId === this.currentRunId) this.imageState.hideImage();
        }, ms);
    }

    // Redoes the shown translation on the same frame; the overlay stays up, so a paused game stays paused.
    retryTranslation = async (): Promise<void> => {
        if (!this.enabled) return;
        if (this.translationMode === 'live' || this.liveLoopActive) {
            this.notify(t('translator.retryScreenshotOnly'), 2000);
            return;
        }
        // Nothing on screen means nothing to redo; stay quiet like the other out-of-context presses.
        if (!this.imageState.isVisible() || this.imageState.isLoading()) return;
        if (this.isProcessing || this.selectionModeActive) return;
        const shot = this.lastShot;
        if (!shot) return;

        const runId = ++this.currentRunId;
        const isCancelled = (): boolean => runId !== this.currentRunId;
        const previous = this.imageState.getRegions();

        try {
            this.isProcessing = true;
            // Gemini reads and translates in one call, so only a new call can change its answer.
            const viaOcr = this.ocrProvider === 'gemini_vision';
            this.imageState.updateProcessingStep(
                t('translator.translatingAgain'),
                false,
                RETRY_NOTICE_MS
            );
            // Old labels would read as the result, so the screenshot stays bare until the new ones are ready.
            this.imageState.showImage(shot.image);
            // A retry often finishes in a fraction of a second, too short to read what is going on.
            await new Promise(resolve => setTimeout(resolve, RETRY_NOTICE_MS));
            if (isCancelled()) return;

            await this.textTranslator.evictCached(shot.regions.map(r => wholeRegion(r, 'counts').text));
            this.forgetShorter();
            const regions = viaOcr ? await this.textRecognizer.recognizeText(shot.image) : shot.regions;
            if (isCancelled()) return;
            if (!regions.length) {
                this.notify(t('translator.retryNoText'), 2000);
                this.imageState.showTranslatedImage(shot.image, previous, false, null, true);
                return;
            }

            const translated = await this.translateShot(regions, isCancelled, true);
            if (!translated) return;
            if (translated.problem) {
                this.notify('Retry failed', 2500, translated.problem);
                this.imageState.showTranslatedImage(shot.image, previous, false, null, true);
                return;
            }
            this.lastShot = { image: shot.image, regions };
            this.imageState.showTranslatedImage(shot.image, translated.labels);
        } catch (error) {
            if (isCancelled()) return;
            logger.error('Translator', 'Retry failed', error);
            this.notify('Retry failed', 2500, error instanceof Error ? error.message : undefined);
            this.imageState.showTranslatedImage(shot.image, previous, false, null, true);
        } finally {
            if (!isCancelled()) {
                this.isProcessing = false;
            }
        }
    }

    setInputLanguage = (language: string): void => {
        this.textTranslator.setInputLanguage(language);
        this.textRecognizer.setLatinIsDecor(latinRowsAreDecor(language));
    }

    getInputLanguage = (): string => {
        return this.textTranslator.getInputLanguage();
    }

    setTargetLanguage = (language: string): void => {
        this.textTranslator.setTargetLanguage(language);
        this.inkWords.clear();
        this.imageState.setLabelLanguage(language);
    }

    getTargetLanguage = (): string => {
        return this.textTranslator.getTargetLanguage();
    }

    // Method to set input mode
    setInputMode = (mode: InputMode): void => {
        this.shortcutInput.setInputMode(mode);
        this.syncAssignedButtons();
    }

    // Method to get current input mode
    getInputMode = (): InputMode => {
        return this.shortcutInput.getInputMode();
    }

    // Method to set translation hold time
    setHoldTimeTranslate = (ms: number): void => {
        if (this.shortcutInput) {
            this.shortcutInput.setTranslateHoldTime(ms);
        }
    }

    // Method to get translation hold time
    getHoldTimeTranslate = (): number => {
        return this.shortcutInput ? this.shortcutInput.getTranslateHoldTime() : 1000;
    }

    // Method to set dismiss hold time
    setHoldTimeDismiss = (ms: number): void => {
        if (this.shortcutInput) {
            this.shortcutInput.setDismissHoldTime(ms);
        }
    }

    // Method to get dismiss hold time
    getHoldTimeDismiss = (): number => {
        return this.shortcutInput ? this.shortcutInput.getDismissHoldTime() : 500;
    }

    setTranslationMode = (mode: 'screenshot' | 'live'): void => {
        this.translationMode = mode === 'live' ? 'live' : 'screenshot';
        this.shortcutInput.setLiveActivation(this.translationMode === 'live');
        // A running live session is inconsistent with screenshot mode.
        if (this.translationMode !== 'live' && this.liveLoopActive) {
            this.stopLiveLoop();
        }
    }

    // Method to set quick toggle enabled
    setQuickToggleEnabled = (enabled: boolean): void => {
        if (this.shortcutInput) {
            this.shortcutInput.setQuickToggleEnabled(enabled);
            this.syncAssignedButtons();
        }
    }

    // Method to get quick toggle enabled state
    getQuickToggleEnabled = (): boolean => {
        return this.shortcutInput ? this.shortcutInput.getQuickToggleEnabled() : false;
    }

    setFontScale = (scale: number): void => {
        this.imageState.setFontScale(scale);
    }

    setBorderStyle = (style: BorderStyle): void => {
        this.imageState.setBorderStyle(style);
    }

    setTabPlace = (place: TabPlace): void => {
        this.imageState.setTabPlace(place);
    }

    setLabelOpacity = (percent: number): void => {
        this.imageState.setLabelOpacity(Math.max(MIN_LABEL_OPACITY, Math.min(100, percent)) / 100);
    }

    setLabelStyle = (mode: 'screenshot' | 'live', style: LabelStyle): void => {
        this.imageState.setLabelStyle(mode, style);
    }

    setLiveKeepTranslation = (keep: boolean): void => {
        this.liveKeepTranslation = keep;
    }

    setAllowLabelGrowth = (allow: boolean): void => {
        this.imageState.setAllowLabelGrowth(allow);
    }

    // Puts the live loop's log and A/B switches where a debugger can reach them.
    setLiveDebug = (enabled: boolean): void => {
        if (enabled === !!this.liveDebug) return;
        const host = window as unknown as { __dtLiveDebug?: LiveDebug };
        if (!enabled) {
            this.imageState.offStateChanged(this.logLiveState);
            this.liveDebug = null;
            delete host.__dtLiveDebug;
            return;
        }
        this.liveDebug = new LiveDebug(this);
        host.__dtLiveDebug = this.liveDebug;
        this.imageState.onStateChanged(this.logLiveState);
    }

    private logLiveState = (): void => {
        if (!this.liveDebug || !this.liveLoopActive) return;
        const s = this.imageState;
        this.liveDebug.change('state', {
            shown: s.areTranslationsVisible() && !s.isUserHidden(),
            status: s.getLiveStatus(),
            hint: s.getLiveHint(),
            labels: s.getRegions().map(r => ({
                id: r.liveId, key: r.labelKey ?? r.liveId, s: r.text, tr: r.translatedText, p: !!r.pending, l: !!r.lost, q: !!r.silent, k: !!r.tracked, u: r.unseen, m: r.misses, a: !!r.adrift,
                x: [r.rect.left, r.rect.top, r.rect.right, r.rect.bottom].map(Math.round),
            })),
        });
    }

    setDictionaryEnabled = (enabled: boolean): void => {
        this.imageState.setDictionaryEnabled(enabled);
        this.syncAssignedButtons();
    }

    setOnShortcutUsed = (cb: () => void): void => {
        this.onShortcutUsed = cb;
    }

    setControlKeys = (keys: ControlKeys): void => {
        this.imageState.setControlKeys(keys);
    }

    setTranslatedTextAlignment = (alignment: 'left' | 'right' | 'center' | 'justify'): void => {
        this.imageState.setTranslatedTextAlignment(alignment);
    }

    setTranslatedTextFontFamily = (fontFamily: string): void => {
        this.imageState.setTranslatedTextFontFamily(fontFamily);
    }

    setTranslatedTextFontStyle = (style: FontStyleOption): void => {
        this.imageState.setTranslatedTextFontStyle(style);
    }

    // Live reads with Chrome Screen AI only, whatever is chosen for Screenshot.
    private get ocrProvider(): string {
        return this.translationMode === 'live' ? 'chromescreenai' : this.chosenOcrProvider;
    }

    // Methods for provider settings (used for upfront API key validation)
    setOcrProvider = (provider: string): void => {
        this.chosenOcrProvider = provider;
        logger.debug('Translator', `OCR provider set to: ${provider}`);
    }

    setTranslationProvider = (provider: string): void => {
        this.translationProvider = provider;
        logger.debug('Translator', `Translation provider set to: ${provider}`);
    }

    setCt2Model = (model: string): void => {
        this.ct2Model = model;
        logger.debug('Translator', `CT2 model set to: ${model}`);
    }

    // Same id the backend writes into the cache; single words go through the translation provider even when Gemini Vision did the line.
    getProviderId = (viaTranslator: boolean = false): string => {
        if (!viaTranslator && this.ocrProvider === 'gemini_vision') return 'gemini_vision';
        if (this.translationProvider === 'ct2' && this.ct2Model === 'sugoi') return 'ct2_sugoi';
        return this.translationProvider;
    }

    setHasGoogleApiKey = (hasKey: boolean): void => {
        this.hasGoogleApiKey = hasKey;
        logger.debug('Translator', `Google API key available: ${hasKey}`);
    }

    setHasGeminiApiKey = (hasKey: boolean): void => {
        this.hasGeminiApiKey = hasKey;
        logger.debug('Translator', `Gemini API key available: ${hasKey}`);
    }

    // Runs all pre-checks that would prevent a translation from starting.
    // Returns false and shows a toast if any check fails.
    private canStartTranslation(): boolean {
        const inputLang = this.getInputLanguage();
        const targetLang = this.getTargetLanguage();
        if (!inputLang && targetLang) {
            logger.warn('Translator', 'Cannot start translation: languages not configured');
            this.notify("Input language is not set", 3000, "Please select it in the plugin settings");
            return false;
        }
        if (!targetLang && inputLang) {
            logger.warn('Translator', 'Cannot start translation: languages not configured');
            this.notify("Output language is not set", 3000, "Please select it in the plugin settings");
            return false;
        }
        if (!inputLang && !targetLang) {
            logger.warn('Translator', 'Cannot start translation: languages not configured');
            this.notify("Output and Input languages are not set", 3000, "Please select them in the plugin settings");
            return false;
        }

        if (inputLang !== 'auto' && inputLang === targetLang) {
            logger.warn('Translator', `Cannot start translation: input and output language are both ${inputLang}`);
            this.notify("Input and output languages can not be the same", 3000, "Please change them in the plugin settings");
            return false;
        }

        const apiKeyCheck = this.requiresApiKeyButMissing();
        if (apiKeyCheck.missing) {
            logger.warn('Translator', `Cannot start translation: ${apiKeyCheck.message}`);
            this.notify(apiKeyCheck.message, 3000, "Add it on the Engines page of the plugin settings.");
            return false;
        }

        return true;
    }

    // Check if the current provider configuration requires an API key that's missing
    private requiresApiKeyButMissing(): { missing: boolean; message: string } {
        if (this.ocrProvider === 'gemini_vision' && !this.hasGeminiApiKey) {
            return { missing: true, message: "Gemini API key required for Gemini Vision" };
        }

        const ocrNeedsKey = this.ocrProvider === 'googlecloud';
        const translationNeedsKey = this.translationProvider === 'googlecloud';

        if ((ocrNeedsKey || translationNeedsKey) && !this.hasGoogleApiKey) {
            if (ocrNeedsKey && translationNeedsKey) {
                return { missing: true, message: "API key required for OCR & Translation" };
            } else if (ocrNeedsKey) {
                return { missing: true, message: "API key required for OCR" };
            } else {
                return { missing: true, message: "API key required for Translation" };
            }
        }
        return { missing: false, message: "" };
    }
}
