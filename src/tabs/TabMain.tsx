// src/tabs/TabMain.tsx - Main tab with enable toggle and translate button

import {
    PanelSection,
    PanelSectionRow,
    Router,
    Navigation,
    DialogButton,
    Focusable,
    showModal
} from "@decky/ui";
import { toaster } from "@decky/api";

import { VFC, useRef, useEffect, useState } from "react";
import { BsTranslate, BsXLg, BsEye, BsStars, BsBook, BsPower, BsCamera, BsBroadcast, BsArrowRepeat } from "react-icons/bs";
import { SiKofi } from "react-icons/si";
import { HiQrCode, HiInboxArrowDown } from "react-icons/hi2";
import showQrModal from "../showQrModal";
import { useSettings } from "../SettingsContext";
import { GameTranslatorLogic } from "../Translator";
import { logger } from "../Logger";
import { DictionaryModal, useDictionaryDue } from "./DictionaryModal";

const HairLine: VFC = () => {
    const ref = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        const snap = () => {
            const dpr = window.devicePixelRatio || 1;
            const dev = el.getBoundingClientRect().top * dpr;
            const delta = (Math.round(dev) - dev) / dpr;
            if (Math.abs(delta) > 0.002) el.style.top = `${(parseFloat(el.style.top) || 0) + delta}px`;
        };
        const raf = requestAnimationFrame(snap);
        const later = setTimeout(snap, 400);
        window.addEventListener("resize", snap);
        return () => { cancelAnimationFrame(raf); clearTimeout(later); window.removeEventListener("resize", snap); };
    }, []);
    return <div ref={ref} style={{ position: "relative", height: "1px", background: "rgba(255,255,255,0.12)", margin: "8px 0" }} />;
};

const StatusDot: VFC<{ ok: boolean }> = ({ ok }) => (
    <span style={{
        display: 'inline-block',
        width: '5px',
        height: '5px',
        borderRadius: '50%',
        backgroundColor: ok ? '#4caf50' : '#ff6b6b',
        marginRight: '6px',
        flexShrink: 0
    }} />
);

const PendingDot: VFC = () => (
    <span style={{
        display: 'inline-block',
        width: '5px',
        height: '5px',
        borderRadius: '50%',
        backgroundColor: '#888',
        marginRight: '6px',
        flexShrink: 0
    }} />
);

const InstallingDot: VFC = () => (
    <span style={{
        display: 'inline-block',
        width: '5px',
        height: '5px',
        borderRadius: '50%',
        backgroundColor: '#ffa726',
        marginRight: '6px',
        flexShrink: 0
    }} />
);

type ReachResult = { ok: boolean; reason: string; provider: string } | null | undefined;

const ReachabilityRow: VFC<{ result: ReachResult; expectedProvider: string }> = ({ result, expectedProvider }) => {
    if (!result || result.provider !== expectedProvider) {
        return (
            <div style={{ color: '#666', fontSize: '10px', display: 'flex', alignItems: 'center' }}>
                <PendingDot />
                <span>Checking...</span>
            </div>
        );
    }
    return (
        <div style={{ color: '#666', fontSize: '10px', display: 'flex', alignItems: 'center' }}>
            <StatusDot ok={result.ok} />
            <span>{result.ok ? 'Ready' : `Not ready (${result.reason || 'unreachable'})`}</span>
        </div>
    );
};

interface TabMainProps {
    logic: GameTranslatorLogic;
    overlayVisible: boolean;
    providerStatus: any;
    webReachability: {
        ocr?: ReachResult;
        translation?: ReachResult;
    } | null;
    onNavigateToTab: (tabId: string, scrollTargetId?: string) => void;
}

export const TabMain: VFC<TabMainProps> = ({ logic, overlayVisible, providerStatus, webReachability, onNavigateToTab }) => {
    const { settings, updateSetting } = useSettings();
    const [liveActive, setLiveActive] = useState<boolean>(logic.isLiveLoopActive());
    const [focusedSeg, setFocusedSeg] = useState<number | null>(null);
    const { due: dictDue, refresh: refreshDictDue } = useDictionaryDue(settings.dictionaryEnabled);

    // Words picked in-game are due right away; recount when the overlay goes down.
    useEffect(() => { if (!overlayVisible) refreshDictDue(); }, [overlayVisible]);

    useEffect(() => {
        const cb = (active: boolean) => setLiveActive(active);
        logic.onLiveModeChanged(cb);
        setLiveActive(logic.isLiveLoopActive());
        return () => logic.offLiveModeChanged(cb);
    }, [logic]);

    const ocrNeedsDownload =
        !!providerStatus
        && ((settings.ocrProvider === 'chromescreenai' && !providerStatus.chromescreenai_downloaded)
            || (settings.ocrProvider === 'rapidocr' && !providerStatus.rapidocr_downloaded));

    const translationNeedsDownload =
        settings.ocrProvider !== 'gemini_vision'
        && settings.translationProvider === 'ct2'
        && !!providerStatus
        && !(settings.ct2Model === 'sugoi' ? providerStatus.sugoi_downloaded : providerStatus.nllb_downloaded);

    const handleButtonClick = () => {
        if (settings.translationMode === 'live' && liveActive) {
            logic.stopLiveLoop();
            return;
        }
        if (overlayVisible) {
            logic.dismiss();
            Router.CloseSideMenus();
            return;
        }
        if (ocrNeedsDownload) {
            const target = settings.ocrProvider === 'rapidocr' ? 'rapidocr-action' : 'chromescreenai-action';
            onNavigateToTab('translation', target);
            return;
        }
        if (translationNeedsDownload) {
            onNavigateToTab('translation', 'ct2-action');
            return;
        }
        // Close menu first, then wait for UI to fully close before acting
        Router.CloseSideMenus();
        if (settings.translationMode === 'live') {
            setTimeout(() => {
                logic.startLiveLoop().catch(err => logger.error('TabMain', 'startLiveLoop failed', err));
            }, 200);
            return;
        }
        setTimeout(() => {
            logic.takeScreenshotAndTranslate().catch(err => logger.error('TabMain', 'Screenshot failed', err));
        }, 200);
    };

    // The selector sets the mode; sessions start from the action button or the shortcut.
    const handleModeChange = async (value: number) => {
        if (value === 0) {
            await updateSetting('enabled', false, 'Decky Translator');
            return;
        }
        if (!settings.enabled) {
            await updateSetting('enabled', true, 'Decky Translator');
        }
        const mode = value === 2 ? 'live' : 'screenshot';
        if (settings.translationMode !== mode) {
            // Live mode only supports Chrome Screen AI and Google Cloud OCR.
            if (mode === 'live' && settings.ocrProvider !== 'chromescreenai' && settings.ocrProvider !== 'googlecloud') {
                await updateSetting('ocrProvider', 'chromescreenai', 'OCR provider');
                toaster.toast({ title: 'OCR switched to Chrome Screen AI', body: 'Live mode works only with Chrome Screen AI or Google Cloud OCR', duration: 3500 });
            }
            await updateSetting('translationMode', mode, 'Translation mode');
        }
    };

    const renderButtonContent = () => {
        if (settings.translationMode === 'live' && liveActive) {
            return <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}><BsXLg /> Stop Live</span>;
        }
        if (overlayVisible) {
            return <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}><BsXLg /> Close Overlay</span>;
        }
        if (ocrNeedsDownload || translationNeedsDownload) {
            return <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}><HiInboxArrowDown size={20} /> Download required</span>;
        }
        if (settings.translationMode === 'live') {
            return <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}><BsBroadcast /> Live Translation</span>;
        }
        return <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}><BsTranslate /> Translate</span>;
    };

    return (
        <div>
            <PanelSection>
                <PanelSectionRow>
                    <Focusable
                        flow-children="horizontal"
                        style={{
                            display: "flex",
                            gap: "3px",
                        }}
                    >
                        {[
                            { value: 0, label: "Off", icon: <BsPower size={14} /> },
                            { value: 1, label: "Screenshot", icon: <BsCamera size={14} /> },
                            { value: 2, label: "Live", icon: <BsBroadcast size={14} /> },
                        ].map((seg, idx) => {
                            const current = !settings.enabled ? 0 : (settings.translationMode === 'live' ? 2 : 1);
                            const active = current === seg.value;
                            const focused = focusedSeg === idx;
                            return (
                                <Focusable
                                    key={seg.value}
                                    noFocusRing={true}
                                    onActivate={() => handleModeChange(seg.value)}
                                    onClick={() => handleModeChange(seg.value)}
                                    onFocus={() => setFocusedSeg(idx)}
                                    onBlur={() => setFocusedSeg(s => (s === idx ? null : s))}
                                    style={{
                                        flex: 1,
                                        display: "flex",
                                        flexDirection: "column",
                                        alignItems: "center",
                                        justifyContent: "center",
                                        gap: "3px",
                                        padding: "5px 0 4px 0",
                                        borderRadius: "3px",
                                        // Focused active segment mirrors the native focused DialogButton: white fill, dark text
                                        background: active
                                            ? (focused ? "#ffffff" : "rgba(255, 255, 255, 0.16)")
                                            : focused ? "rgba(255, 255, 255, 0.09)" : "transparent",
                                        color: active
                                            ? (focused ? "#0a0a0a" : "#ffffff")
                                            : focused ? "#e5e5e5" : "#8b929a",
                                        outline: "none",
                                        transition: "background 0.12s ease, color 0.12s ease",
                                        cursor: "pointer",
                                    }}
                                >
                                    {seg.icon}
                                    <span style={{ fontSize: "11px", fontWeight: active ? 500 : 400 }}>{seg.label}</span>
                                </Focusable>
                            );
                        })}
                    </Focusable>
                </PanelSectionRow>

                {settings.enabled && (
                    <>
                        <HairLine />
                        <PanelSectionRow>
                            <Focusable flow-children="horizontal" style={{ display: "flex", gap: "8px" }}>
                                <DialogButton
                                    onClick={handleButtonClick}
                                    style={{ flex: "1", minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
                                    {renderButtonContent()}
                                </DialogButton>
                                {overlayVisible && settings.translationMode !== 'live' && (
                                    <DialogButton
                                        onClick={() => logic.retryTranslation()}
                                        style={{ flex: "0 0 auto", width: "40px", minWidth: "40px", padding: "0", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                        <BsArrowRepeat />
                                    </DialogButton>
                                )}
                                {settings.dictionaryEnabled && (
                                    <DialogButton
                                        onClick={() => showModal(<DictionaryModal />, window, { fnOnClose: refreshDictDue })}
                                        style={{ flex: "0 0 auto", width: "40px", minWidth: "40px", padding: "0", display: "flex", alignItems: "center", justifyContent: "center", position: "relative" }}>
                                        <BsBook />
                                        {dictDue > 0 && (
                                            <span style={{ position: "absolute", top: "3px", right: "3px", minWidth: "15px", height: "15px", padding: "0 3px", borderRadius: "8px", background: "#f2c94c", color: "#0a0a0a", fontSize: "9px", fontWeight: 700, lineHeight: "15px", textAlign: "center" }}>
                                                {dictDue > 99 ? "99+" : dictDue}
                                            </span>
                                        )}
                                    </DialogButton>
                                )}
                            </Focusable>
                        </PanelSectionRow>

                        <HairLine />

                        {/* Provider Status */}
                        <PanelSectionRow>
                            <div style={{ fontSize: '12px', marginTop: '8px' }}>
                                {settings.ocrProvider === 'gemini_vision' && (
                                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: '4px' }}>
                                        <BsStars style={{ marginRight: '8px', color: '#aaa' }} />
                                        <span style={{ color: '#888' }}>Recognize + Translate:</span>
                                        <span style={{ marginLeft: '6px', fontWeight: 'bold' }}>Gemini</span>
                                    </div>
                                )}
                                {settings.ocrProvider !== 'gemini_vision' && (
                                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: '4px' }}>
                                        <BsEye style={{ marginRight: '8px', color: '#aaa' }} />
                                        <span style={{ color: '#888' }}>Text Recognition:</span>
                                        <span style={{ marginLeft: '6px', fontWeight: 'bold' }}>
                                            {settings.ocrProvider === 'chromescreenai' ? 'On-Device' :
                                             settings.ocrProvider === 'rapidocr' ? 'On-Device' :
                                             settings.ocrProvider === 'ocrspace' ? 'OCR.space' : 'Google Cloud'}
                                        </span>
                                    </div>
                                )}
                                {settings.ocrProvider === 'rapidocr' && (
                                    <div style={{ marginLeft: '22px', marginBottom: '6px' }}>
                                        {providerStatus?.rapidocr_downloaded && (
                                            <div style={{ color: '#666', fontSize: '10px' }}>
                                                Installed model: RapidOCR{providerStatus?.rapidocr_info?.version ? ` v${providerStatus.rapidocr_info.version}` : ''}
                                            </div>
                                        )}
                                        <div style={{ color: '#666', fontSize: '10px', display: 'flex', alignItems: 'center' }}>
                                            {providerStatus?.rapidocr_downloading ? (
                                                <>
                                                    <InstallingDot />
                                                    <span>Installing...</span>
                                                </>
                                            ) : (
                                                <>
                                                    <StatusDot ok={!!providerStatus?.rapidocr_downloaded} />
                                                    <span>{providerStatus?.rapidocr_downloaded ? 'Ready' : 'Not ready (Model not installed)'}</span>
                                                </>
                                            )}
                                        </div>
                                    </div>
                                )}
                                {settings.ocrProvider === 'chromescreenai' && (
                                    <div style={{ marginLeft: '22px', marginBottom: '6px' }}>
                                        {providerStatus?.chromescreenai_downloaded && (
                                            <div style={{ color: '#666', fontSize: '10px', marginBottom: '4px' }}>Engine: Chrome Screen AI</div>
                                        )}
                                        <div style={{ color: '#666', fontSize: '10px', display: 'flex', alignItems: 'center' }}>
                                            {providerStatus?.chromescreenai_downloading ? (
                                                <>
                                                    <InstallingDot />
                                                    <span>Installing...</span>
                                                </>
                                            ) : (
                                                <>
                                                    <StatusDot ok={!!providerStatus?.chromescreenai_downloaded} />
                                                    <span>{providerStatus?.chromescreenai_downloaded ? 'Ready' : 'Not ready (Engine not installed)'}</span>
                                                </>
                                            )}
                                        </div>
                                    </div>
                                )}
                                {settings.ocrProvider === 'googlecloud' && (
                                    <div style={{ marginLeft: '22px', marginBottom: '6px' }}>
                                        <ReachabilityRow result={webReachability?.ocr} expectedProvider="googlecloud" />
                                    </div>
                                )}
                                {settings.ocrProvider === 'ocrspace' && (
                                    <div style={{ marginLeft: '22px', marginBottom: '6px' }}>
                                        <div style={{ color: '#666', fontSize: '10px', marginBottom: '4px' }}>Free, no API key needed</div>
                                        {providerStatus?.ocr_usage && (
                                            <>
                                                <div style={{
                                                    display: 'flex',
                                                    justifyContent: 'space-between',
                                                    alignItems: 'center',
                                                    marginBottom: '3px'
                                                }}>
                                                    <span style={{ color: '#666', fontSize: '10px' }}>
                                                        10 min limit:
                                                    </span>
                                                    <span style={{
                                                        fontSize: '10px',
                                                        color: providerStatus.ocr_usage.rate_remaining <= 2 ? '#ff6b6b' : '#888'
                                                    }}>
                                                        {providerStatus.ocr_usage.rate_remaining}/{providerStatus.ocr_usage.rate_limit}
                                                    </span>
                                                </div>
                                                <div style={{
                                                    height: '3px',
                                                    backgroundColor: 'rgba(255,255,255,0.1)',
                                                    borderRadius: '2px',
                                                    overflow: 'hidden',
                                                    marginBottom: '4px'
                                                }}>
                                                    <div style={{
                                                        height: '100%',
                                                        width: `${(providerStatus.ocr_usage.rate_remaining / providerStatus.ocr_usage.rate_limit) * 100}%`,
                                                        backgroundColor: providerStatus.ocr_usage.rate_remaining <= 2
                                                            ? '#ff6b6b'
                                                            : providerStatus.ocr_usage.rate_remaining <= 5
                                                                ? '#ffa726'
                                                                : '#4caf50',
                                                        borderRadius: '2px',
                                                        transition: 'width 0.3s ease'
                                                    }} />
                                                </div>
                                                {providerStatus.ocr_usage.rate_remaining === 0 && providerStatus.ocr_usage.rate_reset_seconds > 0 && (
                                                    <div style={{ color: '#ff6b6b', fontSize: '10px', marginBottom: '4px' }}>
                                                        Rate limit exceeded - resets in {Math.ceil(providerStatus.ocr_usage.rate_reset_seconds / 60)} min
                                                    </div>
                                                )}

                                                <div style={{
                                                    display: 'flex',
                                                    justifyContent: 'space-between',
                                                    alignItems: 'center',
                                                    marginBottom: '3px'
                                                }}>
                                                    <span style={{ color: '#666', fontSize: '10px' }}>
                                                        Daily limit:
                                                    </span>
                                                    <span style={{
                                                        fontSize: '10px',
                                                        color: providerStatus.ocr_usage.remaining < 50 ? '#ff6b6b' : '#888'
                                                    }}>
                                                        {providerStatus.ocr_usage.remaining}/{providerStatus.ocr_usage.limit}
                                                    </span>
                                                </div>
                                                <div style={{
                                                    height: '3px',
                                                    backgroundColor: 'rgba(255,255,255,0.1)',
                                                    borderRadius: '2px',
                                                    overflow: 'hidden',
                                                    marginBottom: '4px'
                                                }}>
                                                    <div style={{
                                                        height: '100%',
                                                        width: `${(providerStatus.ocr_usage.remaining / providerStatus.ocr_usage.limit) * 100}%`,
                                                        backgroundColor: providerStatus.ocr_usage.remaining < 50
                                                            ? '#ff6b6b'
                                                            : providerStatus.ocr_usage.remaining < 100
                                                                ? '#ffa726'
                                                                : '#4caf50',
                                                        borderRadius: '2px',
                                                        transition: 'width 0.3s ease'
                                                    }} />
                                                </div>
                                                {providerStatus.ocr_usage.remaining < 50 && (
                                                    <div style={{ color: '#ff6b6b', fontSize: '10px', marginBottom: '4px' }}>
                                                        Low daily requests remaining
                                                    </div>
                                                )}
                                            </>
                                        )}
                                        <ReachabilityRow result={webReachability?.ocr} expectedProvider="ocrspace" />
                                    </div>
                                )}
                                {settings.ocrProvider !== 'gemini_vision' && (
                                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: '2px' }}>
                                        <BsTranslate style={{ marginRight: '8px', color: '#aaa' }} />
                                        <span style={{ color: '#888' }}>Translation:</span>
                                        <span style={{ marginLeft: '6px', fontWeight: 'bold' }}>
                                            {settings.translationProvider === 'googlecloud' ? 'Google Cloud' :
                                             settings.translationProvider === 'ct2' ? 'On-Device' : 'Google Translate'}
                                        </span>
                                    </div>
                                )}
                                <div style={{ marginLeft: '22px', marginBottom: '6px' }}>
                                    {settings.ocrProvider === 'gemini_vision' && (
                                        <>
                                            <div style={{ color: '#666', fontSize: '10px' }}>
                                                Model: {settings.geminiModel.replace(/^gemini-/, '').split('-').map((w: string) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')}
                                            </div>
                                            <ReachabilityRow result={webReachability?.ocr} expectedProvider="gemini_vision" />
                                        </>
                                    )}
                                    {settings.ocrProvider !== 'gemini_vision' && settings.translationProvider === 'freegoogle' && (
                                        <>
                                            <div style={{ color: '#666', fontSize: '10px' }}>No API key needed</div>
                                            <ReachabilityRow result={webReachability?.translation} expectedProvider="freegoogle" />
                                        </>
                                    )}
                                    {settings.ocrProvider !== 'gemini_vision' && settings.translationProvider === 'googlecloud' && (
                                        <>
                                            <ReachabilityRow result={webReachability?.translation} expectedProvider="googlecloud" />
                                        </>
                                    )}
                                    {settings.ocrProvider !== 'gemini_vision' && settings.translationProvider === 'ct2' && (() => {
                                        const isSugoi = settings.ct2Model === 'sugoi';
                                        const ct2Downloaded = isSugoi ? providerStatus?.sugoi_downloaded : providerStatus?.nllb_downloaded;
                                        const ct2Downloading = isSugoi ? providerStatus?.sugoi_downloading : providerStatus?.nllb_downloading;
                                        return (
                                            <>
                                                {ct2Downloaded && (
                                                    <div style={{ color: '#666', fontSize: '10px' }}>Model: {isSugoi ? 'Sugoi V4' : 'NLLB-200 1.3B'}</div>
                                                )}
                                                <div style={{ color: '#666', fontSize: '10px', display: 'flex', alignItems: 'center' }}>
                                                    {ct2Downloading ? (
                                                        <>
                                                            <InstallingDot />
                                                            <span>Installing...</span>
                                                        </>
                                                    ) : (
                                                        <>
                                                            <StatusDot ok={!!ct2Downloaded} />
                                                            <span>{ct2Downloaded ? 'Ready' : 'Not ready (Model not installed)'}</span>
                                                        </>
                                                    )}
                                                </div>
                                            </>
                                        );
                                    })()}
                                </div>
                            </div>
                        </PanelSectionRow>
                    </>
                )}

                {/* Ko-fi Support Button */}
                <PanelSectionRow>
                    <div
                        style={{
                            display: 'flex',
                            justifyContent: 'center',
                            marginTop: '12px',
                        }}
                    >
                        <Focusable>
                            <DialogButton
                                onClick={() => {
                                    Navigation.CloseSideMenus();
                                    Navigation.NavigateToExternalWeb('https://ko-fi.com/alexanderdev');
                                }}
                                onSecondaryButton={() => showQrModal('https://ko-fi.com/alexanderdev')}
                                onSecondaryActionDescription="Show QR Code"
                                style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '8px',
                                    padding: '6px 12px',
                                    fontSize: '11px',
                                    minWidth: 'auto',
                                }}
                            >
                                <SiKofi style={{ fontSize: '13px' }} />
                                <span>Support on Ko-fi</span>
                                <HiQrCode style={{ fontSize: '13px', opacity: 0.6 }} />
                            </DialogButton>
                        </Focusable>
                    </div>
                </PanelSectionRow>
            </PanelSection>
        </div>
    );
};
