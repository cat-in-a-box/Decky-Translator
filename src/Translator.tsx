// Translator.tsx - Handles translator logic and API interactions

import { call, toaster } from "@decky/api";
import { Router } from "@decky/ui";
import { TextRecognizer, TextRegion, NetworkError, ApiKeyError, RateLimitError, ModelNotAvailableError } from "./TextRecognizer";
import { TextTranslator } from "./TextTranslator";
import { Input, InputMode, ActionType, ProgressInfo, inputModeButtons } from "./Input";
import { ImageState, ControlHint, rectTouchesBlocks } from "./Overlay";
import { logger } from "./Logger";

// Screenshot response interface
export interface ScreenshotResponse {
    path: string;
    base64?: string;
    motion?: 'motion' | 'no_motion' | 'settled' | 'pending' | 'unavailable';
    no_frames?: boolean;
    blocks?: number[];
    changed_blocks?: number[] | null;
    unchanged?: boolean;
    width?: number;
    height?: number;
}

class CaptureTimeoutError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'CaptureTimeoutError';
    }
}

// A backend call that never returns would hold isProcessing forever, so cap the wait.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new CaptureTimeoutError('Screen capture timed out')), ms);
        promise.then(
            value => { clearTimeout(timer); resolve(value); },
            err => { clearTimeout(timer); reject(err); },
        );
    });
}

function rectIoU(a: TranslatedRegion['rect'], b: TranslatedRegion['rect']): number {
    const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (ix <= 0 || iy <= 0) return 0;
    const inter = ix * iy;
    const areaA = (a.right - a.left) * (a.bottom - a.top);
    const areaB = (b.right - b.left) * (b.bottom - b.top);
    return inter / (areaA + areaB - inter);
}

const normalizeForMatch = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// OCR rereads of the same pixels wobble slightly; fuzzy matching keeps settled labels untouched.
function textSimilarity(a: string, b: string): number {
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

const RETRY_NOTICE_MS = 1000;

// Main app logic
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
    private hideIdenticalTranslations: boolean = false;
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
    private liveLastActivityAt: number = 0;
    private liveRegionsDirty: boolean = false;
    private liveVerifyAt: number | null = null;
    private liveWasUserHidden: boolean = false;
    private liveQuickUnavailable: number = 0;
    private livePendingTicks: number = 0;
    private liveLastKeepaliveAt: number = 0;
    private liveModeListeners: Array<(active: boolean) => void> = [];
    private translationMode: 'screenshot' | 'live' = 'screenshot';

    // Live loads during the hold but stays hidden until the hold commits; renders buffer here meanwhile.
    private liveCommitted: boolean = true;
    private livePendingRender: { regions: TranslatedRegion[]; frameDims: { width: number; height: number } } | null = null;
    // Fills the "Starting live translation" bar over the hold time (null when not holding).
    private liveHoldProgress: number | null = null;
    private liveHoldProgressListeners: Array<(p: number | null) => void> = [];

    private selectionModeActive: boolean = false;
    private selectionModeListeners: Array<(active: boolean) => void> = [];

    // Separately-bound single buttons (hidraw names like "L4"/"R5", or "none")
    private pauseButton: string = 'none';
    private toggleLabelsButton: string = 'none';
    private retryButton: string = 'none';

    // Provider settings for upfront validation
    private ocrProvider: string = "rapidocr";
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
                // Toggle translations action
                if (this.imageState.isVisible() && !this.imageState.isLoading()) {
                    logger.debug('Translator', 'Toggling translation visibility');
                    this.imageState.toggleTranslationsVisibility();
                }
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
                if (this.isProcessing) return;
                if (!this.canStartTranslation()) return;

                // Pause first so the game freezes before the screenshot
                if (this.pauseGameOnOverlay) {
                    this.pauseCurrentGame().catch(err => logger.error('Translator', 'Pause failed', err));
                }
                this.takeScreenshotAndTranslate().catch(err => logger.error('Translator', 'Screenshot failed', err));
            }
        });

        imageState.onStateChanged((visible, _, __, ___, ____, _____, ______, _______, ________) => {
            this.shortcutInput.setOverlayVisible(visible);

            if (!this.enabled) return;

            if (this.pauseGameOnOverlay && !visible) {
                this.resumeCurrentGame();
            }
        });

        // Set up progress listener
        this.shortcutInput.onProgress((progressInfo: ProgressInfo) => {
            this.notifyProgressListeners(progressInfo);
            // Live-start hold: fill the "Starting live translation" bar from the same hold clock.
            if (progressInfo.forLive) {
                this.setLiveHoldProgress(progressInfo.active ? progressInfo.progress : null);
            }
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

        // Save to server settings file
        call('set_setting', 'enabled', enabled).catch(error => {
            logger.error('Translator', 'Failed to save enabled state to server', error);
        });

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

    setPauseGameOnOverlay = (enabled: boolean): void => {
        logger.debug('Translator', `Setting pauseGameOnOverlay to: ${enabled}`);
        this.pauseGameOnOverlay = enabled;

        // Pausing during live would freeze the game and starve the capture of frames, so only the screenshot overlay counts.
        if (enabled && this.imageState.isVisible() && !this.liveLoopActive) {
            this.pauseCurrentGame();
        }
    }

    // Method to get pause game on overlay state
    getPauseGameOnOverlay = (): boolean => {
        return this.pauseGameOnOverlay;
    }

    // Method to pause the current game
    async pauseCurrentGame(): Promise<void> {
        try {
            // Get the current running app ID
            const mainApp = Router.MainRunningApp;
            if (!mainApp || !mainApp.appid) {
                logger.debug('Translator', 'No game running to pause');
                return;
            }

            // Use the pid_from_appid function to get the process ID
            const pid = await call<[number], number>('pid_from_appid', Number(mainApp.appid));

            if (pid) {
                logger.info('Translator', `Pausing game with appid ${mainApp.appid}, pid ${pid}`);

                // Call the pause function in the backend
                const pauseResult = await call<[number], boolean>('pause', pid);
                if (pauseResult) {
                    logger.info('Translator', 'Game paused successfully');
                } else {
                    logger.error('Translator', 'Failed to pause game');
                }
            } else {
                logger.error('Translator', 'Failed to get PID for game');
            }
        } catch (error) {
            logger.error('Translator', 'Error pausing game', error);
        }
    }

    // Method to resume the current game
    async resumeCurrentGame(): Promise<void> {
        try {
            // Get the current running app ID
            const mainApp = Router.MainRunningApp;
            if (!mainApp || !mainApp.appid) {
                logger.debug('Translator', 'No game running to resume');
                return;
            }

            // Use the pid_from_appid function to get the process ID
            const pid = await call<[number], number>('pid_from_appid', Number(mainApp.appid));

            if (pid) {
                logger.info('Translator', `Resuming game with appid ${mainApp.appid}, pid ${pid}`);

                // Call the resume function in the backend
                const resumeResult = await call<[number], boolean>('resume', pid);
                if (resumeResult) {
                    logger.info('Translator', 'Game resumed successfully');
                } else {
                    logger.error('Translator', 'Failed to resume game');
                }
            } else {
                logger.error('Translator', 'Failed to get PID for game');
            }
        } catch (error) {
            logger.error('Translator', 'Error resuming game', error);
        }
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

    private notifyProgressListeners(progressInfo: ProgressInfo): void {
        for (const callback of this.progressListeners) {
            callback(progressInfo);
        }
    }

    // Clean up resources when plugin is unmounted
    cleanup(): void {
        this.dismiss();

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
            if (this.selectionPausedGame) {
                this.selectionPausedGame = false;
                this.resumeCurrentGame().catch(() => {});
            }
            this.notifySelectionModeListeners();
        }
        if (this.liveLoopActive) {
            this.liveLoopActive = false;
            this.liveLoopRunId++;
            this.liveCommitted = true;
            this.livePendingRender = null;
            this.setLiveHoldProgress(null);
            this.liveMotionStartAt = null;
            this.liveAutoHidden = false;
            this.imageState.setLiveStatus(null);
            this.imageState.setLiveMode(false);
            call('set_session_persistent_ocr', false).catch(err =>
                logger.warn('Translator', 'set_session_persistent_ocr(false) failed', err)
            );
            call('set_session_persistent_capture', false).catch(err =>
                logger.warn('Translator', 'set_session_persistent_capture(false) failed', err)
            );
            this.notifyLiveModeListeners();
        }
        this.currentRunId++;
        this.isProcessing = false;
        this.lastShot = null;
        if (this.imageState.isVisible()) {
            this.imageState.hideImage();
            this.shortcutInput.setOverlayVisible(false);
        }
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

    onLiveHoldProgress(cb: (p: number | null) => void): void {
        this.liveHoldProgressListeners.push(cb);
    }

    offLiveHoldProgress(cb: (p: number | null) => void): void {
        const i = this.liveHoldProgressListeners.indexOf(cb);
        if (i !== -1) this.liveHoldProgressListeners.splice(i, 1);
    }

    private setLiveHoldProgress(p: number | null): void {
        if (this.liveHoldProgress === p) return;
        this.liveHoldProgress = p;
        for (const cb of this.liveHoldProgressListeners) cb(p);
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

    // Screenshot mode with "pause game on overlay" already holds the game under SIGSTOP; selection must not pause or resume it again.
    private gameHeldByOverlay = (): boolean => this.translationMode !== 'live' && this.pauseGameOnOverlay;
    // Remembered at entry so a settings change mid-selection can't leave the game frozen or resume it twice.
    private selectionPausedGame = false;

    enterSelectionMode = (): void => {
        if (this.selectionModeActive) return;
        if (!this.imageState.isVisible() || this.imageState.isLoading()) return;
        // Hidden labels leave nothing to highlight.
        if (!this.imageState.areTranslationsVisible()) return;
        if (this.translationMode === 'live' && !this.liveLoopActive) return;
        this.selectionModeActive = true;
        // Freeze the game so d-pad navigation can't move it.
        this.selectionPausedGame = !this.gameHeldByOverlay();
        if (this.selectionPausedGame) {
            this.pauseCurrentGame().catch(err => logger.error('Translator', 'Selection pause failed', err));
        }
        this.notifySelectionModeListeners();
    }

    exitSelectionMode = (): void => {
        if (!this.selectionModeActive) return;
        this.selectionModeActive = false;
        if (this.selectionPausedGame) {
            this.selectionPausedGame = false;
            this.resumeCurrentGame().catch(err => logger.error('Translator', 'Selection resume failed', err));
        }
        this.notifySelectionModeListeners();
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

    private syncAssignedButtons = (): void => {
        this.shortcutInput.setAssignedButtons([this.pauseButton, this.toggleLabelsButton, this.retryButton].filter(b => b !== 'none'));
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
        if (this.toggleLabelsButton !== 'none' && name === this.toggleLabelsButton) {
            if (this.imageState.isVisible() && !this.imageState.isLoading() && !this.selectionModeActive) {
                this.imageState.toggleTranslationsVisibility();
            }
        }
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
        this.liveVerifyAt = null;
        this.liveWasUserHidden = false;
        this.imageState.setLiveMode(true);
        this.imageState.setLiveStatus('starting');
        this.notifyLiveModeListeners();

        try {
            await call<[boolean], boolean>('set_session_persistent_ocr', true);
        } catch (err) {
            logger.warn('Translator', 'set_session_persistent_ocr(true) failed', err);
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

        // A quick hold-release can cancel us mid-setup; undo the session flags dismiss raced with.
        if (runId !== this.liveLoopRunId || !this.liveLoopActive) {
            call('set_session_persistent_ocr', false).catch(() => {});
            call('set_session_persistent_capture', false).catch(() => {});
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
        if (this.livePendingRender) {
            const { regions, frameDims } = this.livePendingRender;
            this.livePendingRender = null;
            this.imageState.showTranslatedImage("", regions, true, frameDims);
        }
        if (this.liveHasBootstrapped && this.imageState.getLiveStatus() === 'starting') {
            this.imageState.setLiveStatus('on');
        }
    }

    // Before commit, hold the latest labels back so nothing shows until the user finishes the hold.
    private renderLiveRegions = (regions: TranslatedRegion[], frameDims: { width: number; height: number }): void => {
        if (!this.liveCommitted) {
            this.livePendingRender = { regions, frameDims };
            return;
        }
        // A tick that was already in flight when selection started must not move the labels under the highlight.
        if (this.selectionModeActive) return;
        this.imageState.showTranslatedImage("", regions, true, frameDims);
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
            this.liveNextGap = 200;
            return true;
        }

        if (!this.liveHasBootstrapped) {
            return await this.runPhase2Tick(runId);
        }

        // User toggled labels off: idle the whole loop so hidden time can't spend OCR or translation quota.
        if (this.imageState.isUserHidden()) {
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

        if (motion === 'settled') {
            this.liveMotionStartAt = null;
            this.liveVerifyAt = null;
            this.liveNextGap = 100;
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
            // Idle poll: base-plane frames see under our labels, catching changes the gate can't.
            const pollMs = this.livePollIntervalMs();
            if (pollMs > 0 && Date.now() - this.liveLastPhase2At > pollMs) {
                return await this.runPhase2Tick(runId, true);
            }
            return true;
        }
        // 'pending': the worker had no fresh frame; keep state and retry soon.
        this.livePendingTicks++;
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

    // On-device OCR only (cloud would burn quota); fast cadence within 10 s of activity, a dead screen rarely changes by itself.
    private livePollIntervalMs = (): number => {
        const active = Date.now() - this.liveLastActivityAt < 10_000;
        if (this.ocrProvider === 'chromescreenai') return active ? 1000 : 4000;
        if (this.ocrProvider === 'rapidocr') return active ? 4000 : 8000;
        return 0;
    }

    // Phase 2: silent base-plane capture, then OCR + translate. quiet=true (idle poll) skips skeletons.
    private runPhase2Tick = async (runId: number, quiet: boolean = false): Promise<boolean> => {
        if (runId !== this.liveLoopRunId) return false;
        this.liveLastPhase2At = Date.now();

        const appName = Router.MainRunningApp?.display_name || "";
        // Polls let the backend skip capture+OCR when the frame signature barely moved.
        const captureMode = (quiet && !this.liveRegionsDirty) ? 'poll' : 'clean';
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
            const textRegions = await this.textRecognizer.recognizeTextFile(result.path);
            if (runId !== this.liveLoopRunId) return false;

            const prev = this.imageState.getRegions();
            const { merged, fresh, freshSet, changed } = this.reconcileRegions(prev, textRegions, result.changed_blocks, frameDims);
            keptOnError = merged.filter(r => !freshSet.has(r) && !r.pending);

            if (!this.liveRegionsDirty && !changed) {
                this.livePhase2Failures = 0;
                this.restoreAutoHiddenLabels();
                this.imageState.setLabelsStale(false);
                return true;
            }

            if (fresh.length === 0) {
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
            if (!fresh.every(r => r.translatedText)) {
                const instant = await this.textTranslator.translateCachedOnly(fresh);
                if (runId !== this.liveLoopRunId) return false;
                const preview = merged.map(r => {
                    if (!freshSet.has(r)) return r;
                    const inst = instant ? instant[fresh.indexOf(r)] : null;
                    return (inst && inst.translatedText) ? inst : { ...r, translatedText: "", pending: true };
                });
                skeletonShown = preview.some(r => r.pending);
                this.renderLiveRegions(preview, frameDims);
                this.restoreAutoHiddenLabels();
                this.imageState.setLabelsStale(false);
            }

            const translatedFresh = await this.textTranslator.translateText(fresh);
            if (runId !== this.liveLoopRunId) return false;

            const finalRegions: TranslatedRegion[] = [];
            for (const r of merged) {
                if (!freshSet.has(r)) {
                    finalRegions.push(r);
                    continue;
                }
                const t = translatedFresh[fresh.indexOf(r)];
                if (!t) continue;
                if (this.hideIdenticalTranslations
                    && t.translatedText.trim().toLowerCase() === t.text.trim().toLowerCase()) continue;
                finalRegions.push(t);
            }

            this.renderLiveRegions(finalRegions, frameDims);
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

    // Matched labels are reused verbatim; on pixel-stable areas OCR is overridden entirely (keep missed labels, drop noise reads).
    private reconcileRegions = (
        prev: TranslatedRegion[],
        next: TranslatedRegion[],
        changedBlocks: number[] | null | undefined,
        frameDims: { width: number; height: number },
    ) => {
        const pixelStable = (rect: TranslatedRegion['rect']): boolean =>
            Array.isArray(changedBlocks) && !rectTouchesBlocks(rect, changedBlocks, frameDims);

        const usedPrev = new Set<number>();
        let merged: TranslatedRegion[] = [];
        const freshSet = new Set<TranslatedRegion>();
        let restored = 0;
        for (const n of next) {
            let bestIdx = -1;
            let bestScore = 0;
            for (let i = 0; i < prev.length; i++) {
                if (usedPrev.has(i)) continue;
                const p = prev[i];
                if (!p.translatedText) continue;
                const overlap = rectIoU(p.rect, n.rect);
                if (overlap < 0.5) continue;
                const sim = textSimilarity(p.text, n.text);
                if (sim < 0.85) continue;
                const score = overlap + sim;
                if (score > bestScore) {
                    bestScore = score;
                    bestIdx = i;
                }
            }
            if (bestIdx >= 0) {
                usedPrev.add(bestIdx);
                const p = prev[bestIdx];
                if (p.pending) {
                    restored++;
                    merged.push({ ...p, pending: false });
                } else {
                    merged.push(p);
                }
            } else {
                freshSet.add(n);
                merged.push(n);
            }
        }

        // Unmatched old labels on unchanged pixels: the text is still there, OCR just misread it.
        let dropped = 0;
        for (let i = 0; i < prev.length; i++) {
            if (usedPrev.has(i)) continue;
            const p = prev[i];
            if (p.translatedText && pixelStable(p.rect)) {
                if (p.pending) {
                    restored++;
                    merged.push({ ...p, pending: false });
                } else {
                    merged.push(p);
                }
            } else {
                dropped++;
            }
        }

        // New reads on unchanged pixels that collide with a kept label are OCR noise.
        merged = merged.filter(r => {
            if (!freshSet.has(r)) return true;
            if (!pixelStable(r.rect)) return true;
            const conflicts = merged.some(m => !freshSet.has(m) && rectIoU(m.rect, r.rect) > 0.2);
            if (conflicts) {
                freshSet.delete(r);
                return false;
            }
            return true;
        });

        const fresh = merged.filter(r => freshSet.has(r));
        const changed = fresh.length > 0 || dropped > 0 || restored > 0;
        return { merged, fresh, freshSet, changed };
    }

    private notifyLabelsUpdated = async (): Promise<void> => {
        try {
            await call<[], boolean>('notify_live_labels_updated');
        } catch (err) {
            logger.warn('Translator', 'notify_live_labels_updated failed', err);
        }
    }

    takeScreenshotAndTranslate = async (): Promise<void> => {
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
                this.resumeIfPausedForCapture();
                return;
            }

            logger.debug('Translator', `Screenshot captured, path: ${result.path}, base64 length: ${result.base64.length}`);

            this.imageState.startLoading("Processing");
            this.imageState.showImage(result.base64);
            const recognizingStep = this.ocrProvider === 'gemini_vision'
                ? "Recognizing and Translating"
                : "Recognizing";
            this.imageState.updateProcessingStep(recognizingStep, false, this.ocrMethodHint());

            const textRegions = await this.textRecognizer.recognizeTextFile(result.path);
            if (isCancelled()) {
                logger.debug('Translator', 'Translation cancelled after OCR');
                return;
            }
            logger.info('Translator', `Found ${textRegions.length} text regions`);

            if (textRegions.length > 0) {
                const alreadyTranslated = textRegions.every(r => r.translatedText);
                if (!alreadyTranslated) {
                    this.imageState.updateProcessingStep("Translating text", false, this.translationMethodHint());
                }

                // Translate text (skips backend call if already translated by OCR provider)
                let translatedRegions = await this.textTranslator.translateText(textRegions);
                if (isCancelled()) {
                    logger.debug('Translator', 'Translation cancelled after translation step');
                    return;
                }
                logger.info('Translator', `Translation complete: ${translatedRegions.length} regions`);

                if (this.hideIdenticalTranslations) {
                    const before = translatedRegions.length;
                    translatedRegions = translatedRegions.filter(r =>
                        r.translatedText.trim().toLowerCase() !== r.text.trim().toLowerCase()
                    );
                    if (translatedRegions.length < before) {
                        logger.info('Translator', `Filtered ${before - translatedRegions.length} identical translations`);
                    }
                }

                this.imageState.showTranslatedImage(result.base64, translatedRegions);
                this.lastShot = { image: result.base64, regions: textRegions };
            } else {
                // No text found, show message
                this.imageState.updateProcessingStep("No text found");

                // Hide overlay after a short delay
                setTimeout(() => {
                    this.imageState.hideImage();
                }, 2000); // 2 seconds delay
            }
        } catch (error) {
            if (isCancelled()) {
                logger.debug('Translator', 'Translation cancelled, suppressing error UI', error);
                return;
            }

            logger.error('Translator', 'Screenshot and translation error', error);

            // Check if this is a network error
            if (error instanceof NetworkError) {
                const msg = error.message || "No internet connection";
                this.imageState.updateProcessingStep(msg, true);
                // Hide overlay after showing the error message
                setTimeout(() => {
                    this.imageState.hideImage();
                }, 2500); // 2.5 seconds delay for network error
            } else if (error instanceof ApiKeyError) {
                this.imageState.updateProcessingStep(error.message || "Invalid API key", true);
                // Hide overlay after showing the error message
                setTimeout(() => {
                    this.imageState.hideImage();
                }, 2500); // 2.5 seconds delay for API key error
            } else if (error instanceof ModelNotAvailableError) {
                this.imageState.updateProcessingStep(error.message, true);
                setTimeout(() => {
                    this.imageState.hideImage();
                }, 3000);
            } else if (error instanceof RateLimitError) {
                this.imageState.updateProcessingStep(error.message, true);
                // Hide overlay after showing the error message
                setTimeout(() => {
                    this.imageState.hideImage();
                }, 3000); // 3 seconds delay for rate limit error
            } else if (error instanceof CaptureTimeoutError) {
                this.notify(error.message, 2500, 'Wait a few seconds and try again');
                this.resumeIfPausedForCapture();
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

    // The shortcut pauses the game before the capture; when no overlay opens, nothing else would resume it.
    private resumeIfPausedForCapture(): void {
        if (!this.pauseGameOnOverlay) return;
        this.resumeCurrentGame().catch(err => logger.error('Translator', 'Resume after failed capture failed', err));
    }

    // Redoes the shown translation on the same frame; the overlay stays up, so a paused game stays paused.
    retryTranslation = async (): Promise<void> => {
        if (!this.enabled) return;
        if (this.translationMode === 'live' || this.liveLoopActive) {
            this.notify('Retry works in screenshot mode', 2000);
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
                "Translating again without cache",
                false,
                viaOcr ? this.ocrMethodHint() : this.translationMethodHint(),
                RETRY_NOTICE_MS
            );
            // Old labels would read as the result, so the screenshot stays bare until the new ones are ready.
            this.imageState.showImage(shot.image);
            // A retry often finishes in a fraction of a second; start only once the bar (which begins a frame late) is full.
            await new Promise(resolve => setTimeout(resolve, RETRY_NOTICE_MS + 100));
            if (isCancelled()) return;

            await this.textTranslator.evictCached(shot.regions.map(r => r.text));
            const regions = viaOcr ? await this.textRecognizer.recognizeText(shot.image) : shot.regions;
            if (isCancelled()) return;
            if (!regions.length) {
                this.notify('Retry found no text', 2000);
                this.imageState.showTranslatedImage(shot.image, previous);
                return;
            }

            let translated = await this.textTranslator.translateText(regions, true);
            if (isCancelled()) return;
            if (this.hideIdenticalTranslations) {
                translated = translated.filter(r =>
                    r.translatedText.trim().toLowerCase() !== r.text.trim().toLowerCase()
                );
            }
            this.lastShot = { image: shot.image, regions };
            this.imageState.showTranslatedImage(shot.image, translated);
        } catch (error) {
            if (isCancelled()) return;
            logger.error('Translator', 'Retry failed', error);
            this.notify('Retry failed', 2500, error instanceof Error ? error.message : undefined);
            this.imageState.showTranslatedImage(shot.image, previous);
        } finally {
            if (!isCancelled()) {
                this.isProcessing = false;
            }
        }
    }

    setInputLanguage = (language: string): void => {
        this.textTranslator.setInputLanguage(language);
    }

    getInputLanguage = (): string => {
        return this.textTranslator.getInputLanguage();
    }

    setTargetLanguage = (language: string): void => {
        this.textTranslator.setTargetLanguage(language);
    }

    getTargetLanguage = (): string => {
        return this.textTranslator.getTargetLanguage();
    }

    // Method to set input mode
    setInputMode = (mode: InputMode): void => {
        this.shortcutInput.setInputMode(mode);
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
        }
    }

    // Method to get quick toggle enabled state
    getQuickToggleEnabled = (): boolean => {
        return this.shortcutInput ? this.shortcutInput.getQuickToggleEnabled() : false;
    }

    setFontScale = (scale: number): void => {
        this.imageState.setFontScale(scale);
    }

    setAllowLabelGrowth = (allow: boolean): void => {
        this.imageState.setAllowLabelGrowth(allow);
    }

    setDictionaryEnabled = (enabled: boolean): void => {
        this.imageState.setDictionaryEnabled(enabled);
    }

    setControlHints = (hints: ControlHint[]): void => {
        this.imageState.setControlHints(hints);
    }

    setTranslatedTextAlignment = (alignment: 'left' | 'right' | 'center' | 'justify'): void => {
        this.imageState.setTranslatedTextAlignment(alignment);
    }

    setTranslatedTextFontFamily = (fontFamily: string): void => {
        this.imageState.setTranslatedTextFontFamily(fontFamily);
    }

    setTranslatedTextFontStyle = (style: 'normal' | 'bold' | 'italic' | 'bolditalic'): void => {
        this.imageState.setTranslatedTextFontStyle(style);
    }

    // Methods for provider settings (used for upfront API key validation)
    setOcrProvider = (provider: string): void => {
        this.ocrProvider = provider;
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

    private translationMethodHint(): string {
        if (this.translationProvider === 'ct2' && this.ct2Model === 'sugoi') {
            return "On-Device (Sugoi)";
        }
        const labels: Record<string, string> = {
            ct2: "On-Device",
            freegoogle: "Google Translate",
            googlecloud: "Google Cloud",
        };
        return labels[this.translationProvider] || this.translationProvider;
    }

    // Same id the backend writes into the cache; single words go through the translation provider even when Gemini Vision did the line.
    getProviderId = (viaTranslator: boolean = false): string => {
        if (!viaTranslator && this.ocrProvider === 'gemini_vision') return 'gemini_vision';
        if (this.translationProvider === 'ct2' && this.ct2Model === 'sugoi') return 'ct2_sugoi';
        return this.translationProvider;
    }

    private ocrMethodHint(): string {
        const labels: Record<string, string> = {
            rapidocr: "On-Device",
            chromescreenai: "On-Device",
            ocrspace: "OCR.space",
            googlecloud: "Google Cloud",
            gemini_vision: "Gemini Vision",
        };
        return labels[this.ocrProvider] || this.ocrProvider;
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
            this.notify("Input and output languages can not be the same", 3000, "Select change them in plugin settings");
            return false;
        }

        const apiKeyCheck = this.requiresApiKeyButMissing();
        if (apiKeyCheck.missing) {
            logger.warn('Translator', `Cannot start translation: ${apiKeyCheck.message}`);
            this.notify(apiKeyCheck.message, 3000, "Please configure your API key in the Translation settings tab.");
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
