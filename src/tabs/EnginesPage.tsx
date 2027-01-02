// src/tabs/EnginesPage.tsx - What reads the screen, what translates, and everything they need

import { ConfirmModal, Focusable, ModalRoot, showModal } from "@decky/ui";
import { call, toaster } from "@decky/api";
import { ReactNode, RefObject, VFC, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BsArrowRepeat, BsArrowRight, BsCheckLg, BsCurrencyDollar, BsDownload, BsKeyFill, BsStarFill, BsTrash, BsWifi, BsWifiOff } from "react-icons/bs";
import { HiLockClosed } from "react-icons/hi2";
import { Settings, useSettings } from "../SettingsContext";
import { ActionRow, Chevron, Choice, DownloadRing, Group, Part, SelectRow, SettingsLook, StepRow, ToggleRow, useModeClass } from "./Rows";
import { CacheEntriesModal } from "./CacheEntriesModal";
import { askForKey } from "./KeyModal";
import { FromLanguageRow } from "./LanguageRows";
import {
    Engine, EngineStatus, ModelDownload, LIVE_OCR_ENGINE, OCR_ENGINES, TRANSLATION_ENGINES, engineProblem, hasFiles, keySetting,
    liveOn, missingFiles, ocrEngine, sizeToDownload, translatesItself, translationEngine, useModelDownload,
} from "./engines";
import { t } from "../i18n";

const Logo: VFC<{ src: string }> = ({ src }) => <img src={src} alt="" style={{ width: '24px', height: '24px', objectFit: 'contain', flex: 'none' }} />;

const Rating: VFC<{ name: string; value: number }> = ({ name, value }) => (
    <span style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
        <span style={{ width: '46px' }}>{name}</span>
        {[1, 2, 3].map(i => <span key={i} style={{ width: '9px', height: '4px', borderRadius: '2px', background: i <= value ? '#ffa726' : 'rgba(255,255,255,0.18)' }} />)}
    </span>
);

// Five engines with three lines each only fit between Steam's two bars with less air around them, hence dt-tight.
const PICKER_CSS = `
    .dt-picker-title { padding: 0 12px 10px; font-size: 18px; line-height: 24px; font-weight: 600; color: #ffffff; }
    .dt-tight { margin: -13px 0; }
    .dt-tight > .dt-picker-title { padding-bottom: 5px; }
    .dt-tight .dt-group { margin-bottom: 8px; }
    .dt-tight .dt-row { padding-top: 6px; padding-bottom: 6px; }
    .dt-tight .dt-part > .dt-card > .dt-row:first-child { padding-top: 17.5px; }
    .dt-needs { flex: none; display: grid; align-content: start; gap: 4px; width: 64px; height: 36px; font-size: 12px; line-height: 16px; color: #c3c9cf; white-space: nowrap; }
    .dt-needs > div { display: flex; align-items: center; gap: 5px; }
    .dt-needs > div:first-child > svg { color: #8fa0b3; }
    .dt-focus > .dt-needs { color: #dcdedf; }
    .dt-needs > .dt-done { color: #5fc487; }
    .dt-todo { color: #ffd23f; }
    .dt-size { display: inline-flex; align-items: center; gap: 3px; margin-left: 7px; font-size: 10.5px; line-height: 14px; vertical-align: 2px; }
    .dt-pills { display: flex; gap: 1px; width: fit-content; margin-top: 3px; border-radius: 7px; overflow: hidden; font-size: 8.5px; line-height: 14px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; }
    .dt-pills > span { padding: 0 6px; background: rgba(36, 121, 191, 0.34); color: #7cbdf0; }
    .dt-pills > .dt-pill-live { background: rgba(35, 137, 74, 0.34); color: #74d29a; }
    .dt-pills > .dt-pill-no { background: rgba(255, 255, 255, 0.06); color: #68717b; text-decoration: line-through; }
    .dt-focus .dt-pill-no { color: #98a1ab; }
    .dt-rating { flex: none; display: grid; gap: 4px; }
`;

const EnginePicker: VFC<{ kind: 'ocr' | 'translation'; settings: Settings; status: EngineStatus; selected: string; mode: string; onPick: (id: string) => void; closeModal?: () => void }> = ({ kind, settings, status, selected, mode, onPick, closeModal }) => {
    const ocr = kind === 'ocr';
    const engines = ocr ? OCR_ENGINES : TRANSLATION_ENGINES;
    const recommended = engines.filter(e => e.recommended);

    const rowOf = (e: Engine) => {
        const key = keySetting(e.id);
        const size = sizeToDownload(e.id, status);
        const worksLive = e.id === LIVE_OCR_ENGINE;
        return (
            <Focusable
                key={e.id}
                className="dt-row"
                focusClassName="dt-focus"
                noFocusRing
                preferredFocus={e.id === selected}
                onActivate={() => { onPick(e.id); closeModal?.(); }}
            >
                <Logo src={e.logo} />
                <div className="dt-label">
                    {e.name}
                    {e.tag && <span style={{ marginLeft: '6px', fontSize: '10px', fontStyle: 'italic', color: '#9aa0a6' }}>{e.tag}</span>}
                    {size && <span className="dt-size dt-todo"><BsDownload size={10} />{size}</span>}
                    <div className="dt-hint" style={{ marginTop: 0 }}>{e.facts}</div>
                    {ocr && <div className="dt-pills"><span>{t('mode.screenshot')}</span><span className={worksLive ? 'dt-pill-live' : 'dt-pill-no'}>{t('mode.live')}</span></div>}
                </div>
                <div className="dt-needs">
                    {hasFiles(e.id) ? <div><BsWifiOff size={12} />{t('engine.offline')}</div> : <div><BsWifi size={12} />{t('engine.online')}</div>}
                    {key && (settings[key]
                        ? <div className="dt-done"><BsCheckLg size={12} />{t('engine.apiKey')}</div>
                        : <div className="dt-todo"><BsKeyFill size={12} style={{ transform: 'rotate(90deg)' }} />{t('engine.apiKey')}</div>)}
                </div>
                <div className="dt-hint dt-rating" style={{ marginTop: 0 }}><Rating name={t('engine.quality')} value={e.quality} /><Rating name={t('engine.speed')} value={e.speed} /></div>
                <div style={{ flex: 'none', width: '20px' }}>{e.id === selected && <BsCheckLg size={15} style={{ marginLeft: 'auto' }} />}</div>
            </Focusable>
        );
    };

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <SettingsLook mode={mode} className={ocr ? 'dt-tight' : ''}>
                <style>{PICKER_CSS}</style>
                <div className="dt-picker-title">{ocr ? t('engine.pickerOcrTitle') : t('engine.pickerTrTitle')}</div>
                {recommended.length > 0 && <Part look="best" tab={<><BsStarFill size={9} />{t('engine.recommended')}</>}>{recommended.map(rowOf)}</Part>}
                <div className="dt-card">{engines.filter(e => !e.recommended).map(rowOf)}</div>
            </SettingsLook>
        </ModalRoot>
    );
};

const EngineRow: VFC<{ caption: string; engine: Engine; ready: boolean; problem: string | null; onActivate: () => void }> = ({ caption, engine, ready, problem, onActivate }) => (
    <ActionRow
        icon={<Logo src={engine.logo} />}
        label={<><div className="dt-hint" style={{ margin: 0 }}>{caption}</div>{engine.name}</>}
        hint={problem}
        tone="warn"
        value={<><div className={`dt-dot ${ready && !problem ? '' : 'dt-warn'}`} /><Chevron /></>}
        onActivate={onActivate}
    />
);

// Live has no choice of engine, so A only shakes the lock.
const LockedEngineRow: VFC<{ engine: Engine; ready: boolean }> = ({ engine, ready }) => {
    const lock = useRef<HTMLDivElement>(null);
    const shake = () => { lock.current?.animate({ transform: ['none', 'translateX(-3px)', 'translateX(3px)', 'translateX(-3px)', 'translateX(3px)', 'none'] }, 400); };
    return (
        <div className="dt-group dt-locked">
            <ActionRow
                icon={<Logo src={engine.logo} />}
                label={<><div className="dt-hint" style={{ margin: 0 }}>{t('engine.recognition')}</div>{engine.name}</>}
                hint={t('engine.lockedLive')}
                value={<><div className={`dt-dot ${ready ? '' : 'dt-warn'}`} /><div ref={lock} style={{ color: '#ffffff' }}><HiLockClosed size={14} /></div></>}
                onActivate={shake}
                actionName={t('engine.locked')}
            />
        </div>
    );
};

const UPDATED_MS = 2500;
const UPDATED = <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#5fc487' }}><BsCheckLg size={13} />{t('engine.updated')}</div>;

// Files to get or to update. They download inside the tile, where the button was.
const FilesTile: VFC<{ engine: Engine; files: ModelDownload; blocked?: string; rowRef: RefObject<HTMLDivElement> }> = ({ engine, files, blocked, rowRef }) => {
    const lastUpdate = useRef(files.update);
    if (files.update) lastUpdate.current = files.update;
    const update = files.downloaded ? lastUpdate.current : null;
    const running = update ? update.running : files.downloading;
    const problem = update ? update.problem : files.error ?? blocked;
    const size = update ? update.size : files.size;
    const button = blocked ? t('engine.download') : problem ? t('common.tryAgain') : update ? t('engine.update') : t('engine.download');
    const state = update ? (running ? t('engine.updatingCancel') : engine.name) : running ? t('engine.downloadingCancel') : t('engine.notDownloaded');
    return (
        <div className="dt-part dt-tile">
            <div className="dt-card">
                <ActionRow
                    rowRef={rowRef}
                    icon={<Logo src={engine.logo} />}
                    label={(
                        <>
                            <div className={`dt-hint ${problem ? 'dt-warn' : ''}`} style={{ margin: 0 }}>{problem ?? state}</div>
                            {update?.from && <><span className="dt-old">{update.from}</span><span className="dt-to"><BsArrowRight size={13} /></span></>}
                            {update ? update.to : engine.name}
                            {size && <span className="dt-bytes">({size})</span>}
                        </>
                    )}
                    value={running
                        ? <div style={{ display: 'flex', alignItems: 'center', gap: '9px' }}>{Math.round(files.progress * 100)}%<DownloadRing size={20} progress={files.progress} /></div>
                        : <div className="dt-go" style={{ opacity: blocked ? 0.45 : 1 }}><DownloadRing size={16} />{button}</div>}
                    onActivate={running ? files.cancel : update ? files.startUpdate : blocked ? undefined : files.start}
                    actionName={running ? t('common.cancel') : button}
                />
            </div>
        </div>
    );
};

// The files of an offline engine: getting them, how far that is, what is installed and how to be rid of it.
const FilesGroup: VFC<{ engine: Engine; blocked?: string; focus: boolean; onFocused: () => void; onChanged: () => void; children: ReactNode }> = ({ engine, blocked, focus, onFocused, onChanged, children }) => {
    const files = useModelDownload(engine.id);
    const row = useRef<HTMLDivElement>(null);
    const tile = useRef<HTMLDivElement>(null);
    const updating = useRef(false);
    const removing = useRef(false);
    const known = files !== null;
    const outdated = !!files?.update;
    const needsRow = !!files?.downloaded;
    const needsTile = known && (outdated || !needsRow);
    const [kept, setKept] = useState({ tile: false, row: false });
    const [updated, setUpdated] = useState(false);

    if (files?.update) updating.current = files.update.running;
    useLayoutEffect(() => {
        // Steam loses the focus with an element that goes away, so that one hands it on first.
        const [leaving, staying] = needsTile ? [row, tile] : [tile, row];
        if (needsTile !== needsRow && leaving.current?.contains(leaving.current.ownerDocument.activeElement)) staying.current?.focus();
        setKept({ tile: needsTile, row: needsRow });
    }, [needsTile, needsRow]);

    useEffect(() => {
        if (needsRow || !removing.current) return undefined;
        removing.current = false;
        // Steam may still be closing the question and would then put the focus on a neighbour.
        const id = setTimeout(() => tile.current?.focus(), 100);
        return () => clearTimeout(id);
    }, [needsRow]);

    useLayoutEffect(() => {
        if (outdated) return;
        setUpdated(updating.current && !!files?.downloaded);
        updating.current = false;
    }, [outdated]);

    useEffect(() => {
        if (!updated) return undefined;
        const id = setTimeout(() => setUpdated(false), UPDATED_MS);
        return () => clearTimeout(id);
    }, [updated]);

    useEffect(() => {
        if (!focus || !known) return;
        // Steam puts the focus on the list of pages after the page has opened, so this has to come later.
        const id = setTimeout(() => {
            (tile.current ?? row.current)?.focus();
            onFocused();
        }, 400);
        return () => clearTimeout(id);
    }, [focus, known]);

    useEffect(() => { if (known) onChanged(); }, [files?.downloaded, files?.downloading]);

    if (!files) return <Group title={engine.name}>{children}</Group>;
    // The tile tells about a failed update itself.
    const error = outdated ? null : files.error;
    const askRemove = () => showModal(
        <ConfirmModal
            strTitle={t('engine.removeTitle', { name: engine.name })}
            strDescription={t('engine.removeDesc', { name: engine.name })}
            strOKButtonText={t('common.remove')}
            bDestructiveWarning={true}
            onOK={() => {
                removing.current = true;
                files.remove();
            }}
        />
    );
    return (
        <Group title={engine.name} top={(needsTile || kept.tile) && <FilesTile engine={engine} files={files} blocked={blocked} rowRef={tile} />}>
            {(needsRow || kept.row) && (
                <ActionRow rowRef={row} label={t('engine.files', { name: engine.name })} hint={error ?? (updated ? files.installed : files.newest ?? files.installed)} tone={error ? 'bad' : undefined} value={updated ? UPDATED : <BsTrash size={15} />} onActivate={askRemove} actionName={t('common.remove')} />
            )}
            {engine.id === 'chromescreenai' && (
                <div className="dt-note"><i>{t('engine.chromeNote1')}</i><i>{t('engine.chromeNote2')}</i></div>
            )}
            {children}
        </Group>
    );
};

// Shown only until the key's own model list arrives (no key yet, or the request failed).
const fallbackGeminiModels = ["gemini-helium", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-flash-lite"];
const defaultGeminiModel = "gemini-3.5-flash-lite";

// "gemini-3.5-flash-lite" reads as "3.5 Flash Lite", "gemini-3-flash-preview" as "3 Flash (Preview)".
const geminiModelLabel = (id: string): string => {
    const words: string[] = [];
    let preview = false;
    for (const part of id.replace(/^gemini-/, "").split("-")) {
        if (part === "preview") { preview = true; continue; }
        words.push(/^[0-9.]+$/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1));
    }
    return words.join(" ") + (preview ? " (Preview)" : "");
};
// Google's list does not say which models have no free tier.
const isPaidOnly = (id: string): boolean => /-(pro|neon|carbon)(-|$)/.test(id);
const NEWEST = Number.MAX_SAFE_INTEGER;
// Google gave this one no number, but it belongs to Gemini 4.
const UNNUMBERED: Record<string, number[]> = { 'gemini-helium': [4, NEWEST] };
// Compared part by part, so a future 3.10 sorts above 3.9 instead of between 3.1 and 3.2.
const geminiModelVersion = (id: string): number[] => {
    const m = /[0-9]+([.][0-9]+)*/.exec(id);
    if (m) return m[0].split(".").map(Number);
    return UNNUMBERED[id] ?? [id.endsWith("-latest") ? 0 : NEWEST];
};
const compareVersions = (a: number[], b: number[]): number => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] || 0) - (b[i] || 0);
        if (d !== 0) return d;
    }
    return 0;
};
// Newest first, and within a version the free ones before the paid ones and stable before preview.
const sortGeminiModels = (ids: string[]): string[] => [...ids].sort((a, b) => {
    const byVersion = compareVersions(geminiModelVersion(b), geminiModelVersion(a));
    if (byVersion !== 0) return byVersion;
    const byPrice = Number(isPaidOnly(a)) - Number(isPaidOnly(b));
    if (byPrice !== 0) return byPrice;
    const previewA = a.includes("preview") ? 1 : 0;
    const previewB = b.includes("preview") ? 1 : 0;
    if (previewA !== previewB) return previewA - previewB;
    return a.localeCompare(b);
});

// A model without a number that nobody knows yet counts to the newest generation.
const geminiModelChoices = (ids: string[]): Choice[] => {
    const generations = ids.map(id => geminiModelVersion(id)[0]);
    const newest = Math.max(...generations.filter(g => g !== NEWEST));
    const headingOf = (generation: number) => generation === 0 ? t('engine.alwaysLatest') : `Gemini ${generation === NEWEST ? newest : generation}`;
    let heading = '';
    return sortGeminiModels(ids).flatMap((id): Choice[] => {
        const item = { label: <>{geminiModelLabel(id)}{isPaidOnly(id) && <BsCurrencyDollar className="dt-menu-mark" size={14} />}</>, data: id };
        const next = headingOf(geminiModelVersion(id)[0]);
        if (next === heading) return [item];
        heading = next;
        return [{ heading }, item];
    });
};

type GeminiModels = { models?: string[]; replaced?: Record<string, string>; message?: string };

const GeminiModelRows: VFC<{ selectedModel: string; hasApiKey: boolean; keySaves: number; onChange: (model: string) => void }> = ({ selectedModel, hasApiKey, keySaves, onChange }) => {
    // The saved model stays listed even offline, otherwise the list would have nothing selected.
    const [models, setModels] = useState<string[]>([...new Set([selectedModel, ...fallbackGeminiModels])]);
    const [loading, setLoading] = useState(false);
    const [problem, setProblem] = useState('');
    const [updated, setUpdated] = useState(false);
    const asked = useRef(0);

    const refresh = async (): Promise<boolean> => {
        const mine = ++asked.current;
        setLoading(true);
        const { models: available = [], replaced = {}, message } = await call<[], GeminiModels>('get_gemini_models')
            .catch((): GeminiModels => ({ message: t('engine.pluginNoAnswer') }));
        // A key saved in the meantime has started a newer request.
        if (mine !== asked.current) return false;
        setLoading(false);
        setProblem(available.length > 0 ? '' : message || t('engine.geminiNoModel'));
        if (available.length === 0) return false;
        setModels(available);
        if (available.includes(selectedModel)) return true;
        const heir = replaced[selectedModel];
        const newestFirst = sortGeminiModels(available);
        const next = [heir, defaultGeminiModel].find(id => available.includes(id)) ?? newestFirst.find(id => !isPaidOnly(id)) ?? newestFirst[0];
        onChange(next);
        toaster.toast({
            title: t('engine.geminiChangedTitle'),
            body: next === heir
                ? t('engine.geminiReplacedBody', { next: geminiModelLabel(next), prev: geminiModelLabel(selectedModel) })
                : t('engine.geminiUnavailableBody', { prev: geminiModelLabel(selectedModel), next: geminiModelLabel(next) }),
            duration: 4000,
        });
        return true;
    };

    useEffect(() => { if (hasApiKey) refresh(); }, [hasApiKey, keySaves]);
    useEffect(() => {
        if (!updated) return undefined;
        const id = setTimeout(() => setUpdated(false), UPDATED_MS);
        return () => clearTimeout(id);
    }, [updated]);

    // The row keeps its press while loading, or Steam would take the focus off it.
    const press = async () => {
        if (loading) return;
        setUpdated(false);
        setUpdated(await refresh());
    };
    const state = loading ? t('common.loading')
        : updated ? UPDATED
        : <BsArrowRepeat size={15} />;

    return (
        <>
            <SelectRow
                label={t('engine.geminiModel')}
                hint={t('engine.geminiNewestTop')}
                value={geminiModelLabel(selectedModel)}
                choices={geminiModelChoices(models)}
                selected={selectedModel}
                onChange={onChange}
            />
            <ActionRow label={t('engine.refreshModels')} hint={problem || t('engine.asksGoogle')} tone={problem ? 'bad' : undefined} value={state} onActivate={hasApiKey ? press : undefined} />
        </>
    );
};

export const EnginesPage: VFC<{ status: EngineStatus; focusFiles: boolean; onFilesFocused: () => void; onFilesChanged: () => void }> = ({ status, focusFiles, onFilesFocused, onFilesChanged }) => {
    const { settings, updateSetting } = useSettings();
    const mode = useModeClass();
    const [cacheEntries, setCacheEntries] = useState<number | null>(null);
    // The models may only be asked for once the backend has the new key.
    const [keySaves, setKeySaves] = useState(0);
    const saveKey: typeof updateSetting = async (...args) => {
        const saved = await updateSetting(...args);
        setKeySaves(n => n + 1);
        return saved;
    };
    const live = settings.translationMode === 'live';
    const locked = liveOn(settings);
    const ocr = ocrEngine(settings);
    const translation = translatesItself(settings) ? null : translationEngine(settings);
    const missing = missingFiles(settings, status);

    // Once asked for, the row stays while the page is open, or it would vanish from under the focus.
    const askLanguage = useRef(false);
    if (settings.inputLanguage === '') askLanguage.current = true;

    const refreshCacheStats = useCallback(async () => {
        try {
            const stats = await call<[], { entries: number }>('get_translation_cache_stats');
            setCacheEntries(stats?.entries ?? 0);
        } catch {
            setCacheEntries(null);
        }
    }, []);
    useEffect(() => { refreshCacheStats(); }, [refreshCacheStats]);

    const pickOcr = () => showModal(
        <EnginePicker
            kind="ocr"
            settings={settings}
            status={status}
            selected={ocr.id}
            mode={mode}
            onPick={(id) => {
                if (id === ocr.id) return;
                updateSetting('ocrProvider', id, 'OCR provider');
            }}
        />
    );
    const pickTranslation = () => translation && showModal(
        <EnginePicker
            kind="translation"
            settings={settings}
            status={status}
            selected={translation.id}
            mode={mode}
            onPick={async (id) => {
                if (id === translation.id) return;
                const offline = id === 'nllb' || id === 'sugoi';
                if (offline) await updateSetting('ct2Model', id, 'Offline model');
                await updateSetting('translationProvider', offline ? 'ct2' : id, 'Translation provider');
            }}
        />
    );

    // Two model downloads at once would split the bandwidth, so the second one waits.
    const otherModel = translation?.id === 'sugoi' ? 'nllb' : 'sugoi';
    const blocked = status.provider?.[`${otherModel}_downloading`]
        ? t('engine.waitOtherModel', { name: otherModel === 'sugoi' ? 'Sugoi V4' : 'NLLB-200' })
        : undefined;
    const usage = ocr.id === 'ocrspace' ? status.provider?.ocr_usage : null;
    const problem = { ocr: engineProblem(settings, status, 'ocr'), translation: engineProblem(settings, status, 'translation') };
    const keyValue = (id: string, key: string) => {
        if (!key) return <>{t('engine.notAdded')}<div className="dt-dot dt-warn" /></>;
        const refused = (ocr.id === id && problem.ocr) || (translation?.id === id && problem.translation);
        return refused ? <div className="dt-dot dt-warn" /> : <BsCheckLg size={15} style={{ color: '#5fc487' }} />;
    };
    const tuning = (steps: ReactNode): ReactNode => (
        <>
            <ToggleRow
                label={t('engine.fineTuning')}
                hint={t('engine.fineTuningHint')}
                checked={settings.customRecognitionSettings}
                onChange={(value) => {
                    updateSetting('customRecognitionSettings', value, 'Custom recognition settings');
                    if (!value) {
                        updateSetting('rapidocrConfidence', 0.5, 'RapidOCR confidence');
                        updateSetting('rapidocrBoxThresh', 0.5, 'RapidOCR box threshold');
                        updateSetting('rapidocrUnclipRatio', 1.6, 'RapidOCR unclip ratio');
                        updateSetting('confidenceThreshold', 0.6, 'Text recognition confidence');
                    }
                }}
            />
            {settings.customRecognitionSettings && steps}
        </>
    );

    const optionsOf = (engine: Engine): ReactNode => {
        switch (engine.id) {
            case 'googlecloud': return (
                <>
                    <ActionRow
                        label={t('engine.googleCloudKey')}
                        hint={ocr.id === translation?.id && t('engine.forRecAndTr')}
                        value={keyValue('googlecloud', settings.googleApiKey)}
                        onActivate={() => askForKey('google', settings, updateSetting)}
                    />
                    {ocr.id === 'googlecloud' && tuning(
                        <StepRow label={t('engine.confidence')} hint={t('engine.confidenceHint')} value={settings.confidenceThreshold} min={0} max={1} step={0.05} show={v => v.toFixed(2)} onChange={(value) => updateSetting('confidenceThreshold', value, 'Text recognition confidence')} />
                    )}
                </>
            );
            case 'gemini_vision': return (
                <>
                    <ActionRow label={t('engine.geminiKey')} value={keyValue('gemini_vision', settings.geminiApiKey)} onActivate={() => askForKey('gemini', settings, saveKey)} />
                    <GeminiModelRows selectedModel={settings.geminiModel} hasApiKey={!!settings.geminiApiKey} keySaves={keySaves} onChange={(model) => updateSetting('geminiModel', model, 'Gemini model')} />
                </>
            );
            case 'ocrspace': return usage && (
                <>
                    <ActionRow label={t('engine.requestsLeftNow')} value={t('engine.ofTotal', { loaded: usage.rate_remaining, total: usage.rate_limit })} valueTone={usage.rate_remaining <= 2 ? 'warn' : undefined} />
                    <ActionRow label={t('engine.requestsLeftToday')} value={t('engine.ofTotal', { loaded: usage.remaining, total: usage.limit })} valueTone={usage.remaining < 50 ? 'warn' : undefined} />
                </>
            );
            default: return hasFiles(engine.id) && (
                <>
                    {engine.id === 'sugoi' && <div className="dt-note">{t('engine.sugoiFixedNote')}</div>}
                    {engine.id === 'rapidocr' && tuning(
                        <>
                            <StepRow label={t('engine.confidence')} hint={t('engine.confidenceHint')} value={settings.rapidocrConfidence ?? 0.5} min={0} max={1} step={0.05} show={v => v.toFixed(2)} onChange={(value) => updateSetting('rapidocrConfidence', value, 'RapidOCR confidence')} />
                            <StepRow label={t('engine.detection')} hint={t('engine.detectionHint')} value={settings.rapidocrBoxThresh ?? 0.5} min={0.1} max={1} step={0.05} show={v => v.toFixed(2)} onChange={(value) => updateSetting('rapidocrBoxThresh', value, 'RapidOCR box threshold')} />
                            <StepRow label={t('engine.boxSize')} hint={t('engine.boxSizeHint')} value={settings.rapidocrUnclipRatio ?? 1.6} min={1} max={3} step={0.1} show={v => v.toFixed(1)} onChange={(value) => updateSetting('rapidocrUnclipRatio', value, 'RapidOCR unclip ratio')} />
                        </>
                    )}
                </>
            );
        }
    };
    const inUse = translation && translation.id !== ocr.id ? [ocr, translation] : [ocr];

    return (
        <>
            {locked && <LockedEngineRow engine={ocr} ready={missing?.id !== ocr.id} />}
            <Group>
                {!locked && (
                    <EngineRow
                        caption={translation ? t('engine.recognition') : t('engine.recognitionAndTr')}
                        engine={ocr}
                        ready={missing?.id !== ocr.id && !(ocr.id === 'googlecloud' && !settings.googleApiKey) && !(ocr.id === 'gemini_vision' && !settings.geminiApiKey)}
                        problem={problem.ocr}
                        onActivate={pickOcr}
                    />
                )}
                {translation && (
                    <EngineRow
                        caption={t('engine.pickerTrTitle')}
                        engine={translation}
                        ready={missing?.id !== translation.id && !(translation.id === 'googlecloud' && !settings.googleApiKey)}
                        problem={problem.translation}
                        onActivate={pickTranslation}
                    />
                )}
                {askLanguage.current && <FromLanguageRow />}
            </Group>

            {inUse.map(engine => {
                const options = optionsOf(engine);
                if (hasFiles(engine.id)) return (
                    <FilesGroup key={engine.id} engine={engine} blocked={engine === translation ? blocked : undefined} focus={focusFiles && missing?.id === engine.id} onFocused={onFilesFocused} onChanged={onFilesChanged}>{options}</FilesGroup>
                );
                return options && <Group key={engine.id} title={engine.name}>{options}</Group>;
            })}

            <Group title={t('engine.general')}>
                <ToggleRow
                    label={t('engine.rememberTr')}
                    hint={live ? t('engine.alwaysOnLive') : t('engine.rememberTrHint')}
                    checked={live || settings.translationCacheEnabled}
                    disabled={live}
                    icon={live ? <HiLockClosed size={14} style={{ color: '#8b929a' }} /> : undefined}
                    onChange={(value) => {
                        updateSetting('translationCacheEnabled', value, 'Translation cache');
                        if (value) refreshCacheStats();
                    }}
                />
                {(live || settings.translationCacheEnabled) && (
                    <ActionRow
                        label={t('engine.viewSavedTr')}
                        hint={t('engine.viewSavedTrHint')}
                        value={<>{cacheEntries !== null && cacheEntries.toLocaleString()}<Chevron /></>}
                        onActivate={() => showModal(<CacheEntriesModal mode={mode} dictionaryEnabled={settings.dictionaryEnabled} />, undefined, { fnOnClose: refreshCacheStats })}
                    />
                )}
            </Group>
        </>
    );
};
