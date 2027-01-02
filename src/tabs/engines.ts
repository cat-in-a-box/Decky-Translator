// src/tabs/engines.ts - What the engines are called, what they can do and how they are doing

import { useCallback, useEffect, useState } from "react";
import { call, toaster } from "@decky/api";
import { Settings } from "../SettingsContext";
import { logger } from "../Logger";
import { isZhTW, t } from "../i18n";

// @ts-ignore
import ocrspaceLogo from "../../assets/ocrspace-logo.png";
// @ts-ignore
import googlecloudLogo from "../../assets/googlecloud-logo.png";
// @ts-ignore
import googletranslateLogo from "../../assets/googletranslate-logo.png";
// @ts-ignore
import geminiLogo from "../../assets/gemini-logo.png";
// @ts-ignore
import steamdeckLogo from "../../assets/steamdeck-logo.png";
// @ts-ignore
import chromeLogo from "../../assets/chrome-logo.png";

export interface Engine {
    id: string;
    name: string;
    logo: string;
    // What it is good at, while internet, key, files and modes are told apart from this.
    facts: string;
    // Out of three.
    quality: number;
    speed: number;
    recommended?: boolean;
    tag?: string;
}

export const OCR_ENGINES: Engine[] = [
    { id: 'chromescreenai', name: 'Chrome Screen AI', logo: chromeLogo, facts: t('engine.ocr.chromescreenai.facts'), quality: 3, speed: 2, recommended: true },
    { id: 'googlecloud', name: 'Google Cloud', logo: googlecloudLogo, facts: t('engine.ocr.googlecloud.facts'), quality: 3, speed: 3, recommended: true },
    { id: 'gemini_vision', name: 'Gemini Vision', logo: geminiLogo, facts: t('engine.ocr.gemini_vision.facts'), quality: 3, speed: 1 },
    { id: 'ocrspace', name: 'OCR.space', logo: ocrspaceLogo, facts: t('engine.ocr.ocrspace.facts'), quality: 2, speed: 3 },
    { id: 'rapidocr', name: 'RapidOCR', logo: steamdeckLogo, facts: t('engine.ocr.rapidocr.facts'), quality: 1, speed: 1 },
];
// Live reads with this engine only, so the one picked for Screenshot stays in the settings and comes back after Live.
export const LIVE_OCR_ENGINE = 'chromescreenai';
export const liveOn = (s: Settings): boolean => s.enabled && s.translationMode === 'live';
const ocrId = (s: Settings): string => liveOn(s) ? LIVE_OCR_ENGINE : s.ocrProvider;

// Both offline models are one provider in the settings, while here each is an engine of its own.
export const TRANSLATION_ENGINES: Engine[] = [
    { id: 'googlecloud', name: 'Google Cloud', logo: googlecloudLogo, facts: t('engine.tr.googlecloud.facts'), quality: 3, speed: 3 },
    { id: 'freegoogle', name: 'Google Translate', logo: googletranslateLogo, facts: t('engine.tr.freegoogle.facts'), quality: 2, speed: 3 },
    { id: 'sugoi', name: 'Sugoi V4', logo: steamdeckLogo, facts: t('engine.tr.sugoi.facts'), quality: 2, speed: 2, tag: t('engine.tag.experimental') },
    { id: 'nllb', name: 'NLLB-200', logo: steamdeckLogo, facts: t('engine.tr.nllb.facts'), quality: 1, speed: 1, tag: t('engine.tag.experimental') },
];

export const ocrEngine = (s: Settings): Engine => OCR_ENGINES.find(e => e.id === ocrId(s)) ?? OCR_ENGINES[0];
const translationEngineId = (s: Settings): string => s.translationProvider === 'ct2' ? s.ct2Model : s.translationProvider;
export const translationEngine = (s: Settings): Engine => TRANSLATION_ENGINES.find(e => e.id === translationEngineId(s)) ?? TRANSLATION_ENGINES[1];
// Gemini translates what it reads, so no other engine is in use beside it.
export const translatesItself = (s: Settings): boolean => ocrId(s) === 'gemini_vision';
export const translatesOffline = (s: Settings): boolean => s.translationProvider === 'ct2' && !translatesItself(s);
// Other wordings come from Google, and whoever translates offline does not want the text sent there.
export const asksShorter = (s: Settings): boolean => s.shorterTranslations && !s.allowLabelGrowth && !translatesOffline(s);
const translatesWith = (s: Settings, id: string): boolean => !translatesItself(s) && translationEngineId(s) === id;

const usesGoogleKey = (s: Settings): boolean => ocrId(s) === 'googlecloud' || translatesWith(s, 'googlecloud');

// The setting with the key an engine cannot work without.
export const keySetting = (id: string): 'googleApiKey' | 'geminiApiKey' | null =>
    id === 'googlecloud' ? 'googleApiKey' : id === 'gemini_vision' ? 'geminiApiKey' : null;

// The key the chosen engines cannot work without, when it is not there yet.
export const missingKey = (s: Settings): 'google' | 'gemini' | null =>
    usesGoogleKey(s) && !s.googleApiKey ? 'google' : translatesItself(s) && !s.geminiApiKey ? 'gemini' : null;

type Reach = { ok: boolean; reason: string; provider: string } | null | undefined;
export interface EngineStatus {
    provider: any;
    reach: { ocr?: Reach; translation?: Reach } | null;
}

interface EngineFiles { id: string; downloading: boolean; progress: number }

// The first engine in use whose files are not on the disk yet.
export const missingFiles = (s: Settings, status: EngineStatus): EngineFiles | null => {
    const { provider } = status;
    if (!provider || provider.error) return null;
    for (const id of [ocrId(s), translatesItself(s) ? '' : translationEngineId(s)]) {
        if (hasFiles(id) && !provider[`${id}_downloaded`]) {
            return { id, downloading: !!provider[`${id}_downloading`], progress: provider[`${id}_progress`] || 0 };
        }
    }
    return null;
};

// How much an engine still has to download, null when nothing or when that is not known yet.
export const sizeToDownload = (id: string, { provider }: EngineStatus): string | null =>
    hasFiles(id) && provider && !provider.error && !provider[`${id}_downloaded`] ? formatApproxSize(DOWNLOADS[id].approxMb) : null;

// Why a web engine does not answer, null when it does or when that is not known yet.
export const engineProblem = (s: Settings, status: EngineStatus, kind: 'ocr' | 'translation'): string | null => {
    const reach = status.reach?.[kind];
    if (reach && !reach.ok && reach.provider === (kind === 'ocr' ? ocrId(s) : s.translationProvider)) {
        return t('engine.notReachable', { reason: reach.reason || t('engine.noAnswer') });
    }
    const usage = kind === 'ocr' && ocrId(s) === 'ocrspace' ? status.provider?.ocr_usage : null;
    if (usage?.rate_remaining === 0 && usage.rate_reset_seconds > 0) return t('engine.limitReached', { min: Math.ceil(usage.rate_reset_seconds / 60) });
    return usage?.remaining === 0 ? t('engine.noRequestsToday') : null;
};

const engineId = (s: Settings, kind: 'ocr' | 'translation'): string => kind === 'ocr' || translatesItself(s) ? ocrId(s) : translationEngineId(s);

export const engineName = (s: Settings, kind: 'ocr' | 'translation'): string =>
    kind === 'ocr' || translatesItself(s) ? ocrEngine(s).name : translationEngine(s).name;

// Whether the engine doing this part can work now, null while its files are not known yet.
export const engineReady = (s: Settings, status: EngineStatus, kind: 'ocr' | 'translation'): boolean | null => {
    const id = engineId(s, kind);
    const key = keySetting(id);
    if (key && !s[key]) return false;
    const { provider } = status;
    if (!provider || provider.error) return null;
    if (hasFiles(id) && !provider[`${id}_downloaded`]) return false;
    return engineProblem(s, status, translatesItself(s) ? 'ocr' : kind) === null;
};

export const hasProblem = (s: Settings, status: EngineStatus): boolean =>
    missingKey(s) !== null || missingFiles(s, status) !== null
    || engineProblem(s, status, 'ocr') !== null || (!translatesItself(s) && engineProblem(s, status, 'translation') !== null);

// Only for the engine in use, because the settings show the files of no other.
export const updateIsOut = (s: Settings, { provider }: EngineStatus): boolean => !!provider?.[`${ocrId(s)}_update`];

const STATUS_MS = 30000;
const RETRY_MS = 3000;
const DOWNLOAD_MS = 1000;

export function useEngineStatus(settings: Settings, active: boolean): { status: EngineStatus; refresh: () => void } {
    const [provider, setProvider] = useState<any>(null);
    const [reach, setReach] = useState<EngineStatus['reach']>(null);
    const downloading = !!missingFiles(settings, { provider, reach })?.downloading;

    const refresh = useCallback(async () => {
        try {
            const result = await call<[], any>('get_provider_status');
            if (result) setProvider(result);
        } catch (error) {
            logger.error('engines', 'Failed to fetch provider status', error);
        }
    }, []);

    useEffect(() => {
        if (!active) return;
        refresh();
        const id = setInterval(refresh, downloading ? DOWNLOAD_MS : STATUS_MS);
        return () => clearInterval(id);
    }, [active, downloading, ocrId(settings), settings.translationProvider, settings.ct2Model, refresh]);

    useEffect(() => {
        setReach(null);
        if (!active || !settings.enabled) return;
        let gone = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const probe = async () => {
            let wait = STATUS_MS;
            try {
                const result = await call<[], any>('check_web_reachability');
                if (gone) return;
                if (result && !result.error) {
                    setReach({ ocr: result.ocr, translation: result.translation });
                    if (result.ocr?.ok === false || result.translation?.ok === false) wait = RETRY_MS;
                }
            } catch (error) {
                logger.error('engines', 'Failed to probe web reachability', error);
            }
            if (!gone) timer = setTimeout(probe, wait);
        };
        probe();
        return () => { gone = true; clearTimeout(timer); };
    }, [active, settings.enabled, ocrId(settings), settings.translationProvider, settings.googleApiKey, settings.geminiApiKey]);

    return { status: { provider, reach }, refresh };
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return Math.round(bytes / (1024 * 1024)) + ' MB';
}

// The backend sends YYYY-MM-DD, so build a local date or the day shifts with the timezone.
function formatBuildDate(iso: string, month: 'long' | 'short' = 'long'): string {
    const parts = (iso || "").split("-").map(Number);
    if (parts.length !== 3 || parts.some(n => !n)) return iso || "";
    return new Date(parts[0], parts[1] - 1, parts[2]).toLocaleDateString(isZhTW() ? 'zh-TW' : undefined, { day: "numeric", month, year: "numeric" });
}

function formatCheckDay(seconds: number): string {
    const day = new Date(seconds * 1000).toDateString();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (day === new Date().toDateString()) return t('engine.checkedToday');
    return day === yesterday.toDateString() ? t('engine.checkedYesterday') : t('engine.checkedOn', { date: new Date(seconds * 1000).toLocaleDateString(isZhTW() ? 'zh-TW' : undefined, { day: "numeric", month: "long" }) });
}

// Only Chrome Screen AI counts the bytes, the others just show the full size.
function withLoaded(status: any, total: string): string {
    return status.downloading && status.downloaded_bytes ? t('engine.ofTotal', { loaded: Math.round(status.downloaded_bytes / (1024 * 1024)), total }) : total;
}

function formatApproxSize(mb: number): string {
    return mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

interface ModelUpdate {
    // Versions, or dates where the versions do not tell which build is newer.
    from: string;
    to: string;
    size: string;
    running: boolean;
    problem: string | null;
}

const CANCELLED = 'Download cancelled';
const OFFLINE = t('engine.noGoogleConn');

function describeUpdate(status: any): ModelUpdate {
    const { installed_version: old, latest_version: latest, updating } = status;
    const versions = !!old && !!latest && latest.localeCompare(old, 'en', { numeric: true }) > 0;
    const total = (updating && status.total_bytes) || status.update_size;
    const reason = status.error_offline ? OFFLINE : t('engine.updateFailed');
    return {
        from: versions ? old : formatBuildDate(status.installed_build_date, 'short'),
        to: versions ? latest : formatBuildDate(status.latest_build_date, 'short') || t('engine.newerBuild'),
        size: total ? withLoaded(status, formatBytes(total)) : '',
        running: !!updating,
        problem: !updating && status.error && status.error !== CANCELLED ? t('engine.stillWorks', { reason, build: versions ? old : t('engine.oldBuild') }) : null,
    };
}

export interface ModelDownload {
    downloading: boolean;
    downloaded: boolean;
    progress: number;
    error: string | null;
    size: string;
    installed: string;
    // The same line once it is known that nothing newer is out.
    newest: string | null;
    // From the moment a newer build is out until it is installed.
    update: ModelUpdate | null;
    start: () => Promise<void>;
    cancel: () => void;
    remove: () => Promise<void>;
    startUpdate: () => Promise<void>;
}

interface DownloadCalls { status: string; download: string; cancel: string; remove: string; clearError: string; update?: string; approxMb: number }

const DOWNLOADS: Record<string, DownloadCalls> = {
    chromescreenai: {
        status: 'get_chromescreenai_status', download: 'download_chromescreenai', cancel: 'cancel_chromescreenai_download',
        remove: 'delete_chromescreenai', clearError: 'clear_chromescreenai_error', update: 'update_chromescreenai', approxMb: 92,
    },
    rapidocr: {
        status: 'get_rapidocr_models_status', download: 'download_rapidocr_models', cancel: 'cancel_rapidocr_models_download',
        remove: 'delete_rapidocr_models', clearError: 'clear_rapidocr_models_error', approxMb: 75,
    },
    nllb: {
        status: 'get_nllb_model_status', download: 'download_nllb_model', cancel: 'cancel_nllb_download',
        remove: 'delete_nllb_model', clearError: 'clear_nllb_model_error', approxMb: 1410,
    },
    sugoi: {
        status: 'get_sugoi_model_status', download: 'download_sugoi_model', cancel: 'cancel_sugoi_download',
        remove: 'delete_sugoi_model', clearError: 'clear_sugoi_model_error', approxMb: 285,
    },
};
export const hasFiles = (id: string): boolean => id in DOWNLOADS;

export function useModelDownload(id: string): ModelDownload | null {
    const calls = DOWNLOADS[id];
    const [status, setStatus] = useState<any>(null);

    const refresh = useCallback(async () => {
        try {
            const s = await call<[], any>(calls.status);
            if (s) setStatus(s);
        } catch (e) { /* ignore */ }
    }, [id]);

    useEffect(() => { refresh(); }, [refresh]);

    // Right after plugin start the backend may still be asking CIPD for the newest build, so poll until it answers.
    useEffect(() => {
        if (!status?.update_check_pending) return;
        const t = setTimeout(refresh, 3000);
        return () => clearTimeout(t);
    }, [status, refresh]);

    useEffect(() => {
        if (!status?.downloading) return;
        const poll = setInterval(refresh, 500);
        return () => clearInterval(poll);
    }, [status?.downloading, refresh]);

    if (!status) return null;

    const busy = { downloading: true, progress: 0, downloaded_bytes: 0, error: null, update_available: false };
    const update = !!calls.update && !!status.downloaded && (status.updating || (status.update_available && !status.downloading));
    const onDisk = status.size ? formatBytes(status.size) : '';
    return {
        downloading: !!status.downloading,
        downloaded: !!status.downloaded,
        progress: status.progress || 0,
        // One line has room for the first sentence only.
        error: status.downloading || !status.error || status.error === CANCELLED ? null : status.error_offline ? OFFLINE : status.error.split('. ')[0],
        size: withLoaded(status, status.total_bytes ? formatBytes(status.total_bytes) : formatApproxSize(status.approx_size_mb || calls.approxMb)),
        installed: [t('engine.installed'), onDisk, formatBuildDate(status.installed_build_date)].filter(Boolean).join(', '),
        newest: !update && status.update_checked_at ? [t('engine.newestVersion'), formatCheckDay(status.update_checked_at), onDisk].filter(Boolean).join(', ') : null,
        update: update ? describeUpdate(status) : null,
        start: async () => {
            await call(calls.clearError);
            if (await call<[], boolean>(calls.download)) setStatus((prev: any) => ({ ...prev, ...busy }));
        },
        cancel: () => { call(calls.cancel); },
        remove: async () => { await call(calls.remove); refresh(); },
        startUpdate: async () => {
            await call(calls.clearError);
            const res = await call<[], any>(calls.update ?? '');
            if (res?.ok) setStatus((prev: any) => ({ ...prev, ...busy, updating: true }));
            else toaster.toast({ title: t('engine.updateNotStarted'), body: res?.error || t('common.unknownError'), duration: 3000 });
        },
    };
}
