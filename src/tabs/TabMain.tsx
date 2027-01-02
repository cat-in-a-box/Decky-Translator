// src/tabs/TabMain.tsx - What the Quick Access menu shows: the mode, the languages and the translate button

import { Focusable, NavEntryPositionPreferences, Navigation, Router, showModal } from "@decky/ui";
import { useQuickAccessVisible } from "@decky/api";
import { ReactNode, VFC, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BsArrowRepeat, BsBook, BsBroadcast, BsGearFill, BsKeyFill, BsPower, BsQrCode, BsTranslate, BsXLg } from "react-icons/bs";
import { SiKofi } from "react-icons/si";
import showQrModal from "../showQrModal";
import { SHORTCUT_LEARNED, useSettings } from "../SettingsContext";
import { shortcutButtons } from "../Input";
import { GameTranslatorLogic } from "../Translator";
import { logger } from "../Logger";
import { DictionaryModal, useDictionaryDue } from "./DictionaryModal";
import { ActButton, DownloadRing, KeyCaps, PluginMark, SettingsLook, useModeClass } from "./Rows";
import { FromLanguageRow, ToLanguageRow, useLanguageRules } from "./LanguageRows";
import { engineName, engineReady, hasProblem, missingFiles, missingKey, updateIsOut, useEngineStatus } from "./engines";
import { askForKey } from "./KeyModal";
import { openSettings } from "./SettingsPage";
import { SleepingCat } from "./SleepingCat";
import { t } from "../i18n";

const CORNER = 'transparent 8.6px, var(--dt-mode) 9px';
const CSS = `
    .dt-modes { display: flex; justify-content: space-between; gap: 6px; height: 34px; margin: 0 -16px 12px; padding: 0 16px; background: linear-gradient(var(--dt-mode) 2px, transparent 2px); }
    .dt-mode { position: relative; isolation: isolate; display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 14px 1px; border-radius: 0 0 13px 13px; font-size: 11.5px; line-height: 16px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; white-space: nowrap; color: #97a0aa; cursor: pointer; }
    .dt-mode.dt-on { color: #ffffff; }
    .dt-mode.dt-focus { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
    .dt-mode.dt-on.dt-focus { background: none; color: var(--dt-ink); }
    .dt-mode-tab { position: absolute; inset: 0; z-index: -1; border-radius: inherit; background: var(--dt-mode); }
    .dt-mode-tab::before, .dt-mode-tab::after { content: ""; position: absolute; top: 0; width: 9px; height: 9px; }
    .dt-mode-tab::before { left: -9px; background: radial-gradient(circle at 0 100%, ${CORNER}); }
    .dt-mode-tab::after { right: -9px; background: radial-gradient(circle at 100% 100%, ${CORNER}); }
    .dt-focus > .dt-mode-tab { background: #ffffff; }
    .dt-focus > .dt-mode-tab::before, .dt-focus > .dt-mode-tab::after { display: none; }
    .dt-langs > .dt-row { min-height: 44px; }
    .dt-acts { display: flex; gap: 8px; margin: 12px 0; }
    .dt-tip { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px 5px; min-height: 28px; font-size: 12px; line-height: 20px; color: #aab0b6; }
    .dt-tip > .dt-key { height: 18px; font-size: 11px; line-height: 18px; }
    .dt-kofi { display: flex; align-items: center; width: fit-content; height: 28px; margin: 0 auto; padding: 0 10px; border-radius: 6px; background: var(--dt-btn); font-size: 12px; white-space: nowrap; cursor: pointer; }
    .dt-kofi.dt-focus { background: #ffffff; color: var(--dt-ink); }
    .dt-kofi-more { display: grid; grid-template-columns: 0fr; transition: grid-template-columns 0.2s ease-out; }
    .dt-focus > .dt-kofi-more { grid-template-columns: 1fr; }
    .dt-kofi-more > div { display: flex; align-items: center; gap: 7px; overflow: hidden; }
    .dt-kofi-more span { margin-left: 7px; }
`;

const MODES = [t('mode.off'), t('mode.screenshot'), t('mode.live')];
const SLIDE_MS = 230;

// The chosen mode hangs from a line like the tab over the game, and slides along it to the next one.
const ModeSwitch: VFC<{ current: number; onPick: (mode: number) => void }> = ({ current, onPick }) => {
    const tab = useRef<HTMLDivElement>(null);
    const last = useRef<{ left: number; width: number } | null>(null);

    useLayoutEffect(() => {
        const { left, width } = tab.current?.getBoundingClientRect() ?? { left: 0, width: 0 };
        const was = last.current;
        last.current = { left, width };
        if (!was?.width || !width || was.left === left) return;
        tab.current?.animate([
            { transformOrigin: '0 0', transform: `translateX(${was.left - left}px) scaleX(${was.width / width})` },
            { transformOrigin: '0 0', transform: 'none' },
        ], { duration: SLIDE_MS, easing: 'ease-out' });
    }, [current]);

    return (
        <Focusable className="dt-modes" flow-children="horizontal" navEntryPreferPosition={NavEntryPositionPreferences.PREFERRED_CHILD}>
            {MODES.map((name, mode) => (
                <Focusable
                    key={name}
                    className={`dt-mode ${mode === current ? 'dt-on' : ''}`}
                    focusClassName="dt-focus"
                    noFocusRing
                    preferredFocus={mode === current}
                    onActivate={() => onPick(mode)}
                >
                    {mode === current && <div ref={tab} className="dt-mode-tab" />}
                    {mode === current && (mode === 0 ? <BsPower size={13} /> : <PluginMark size={14} />)}
                    {name}
                </Focusable>
            ))}
        </Focusable>
    );
};

const KOFI_URL = 'https://ko-fi.com/alexanderdev';

// Only the cup until the button has the focus, then it opens up with the words and the QR code that X shows.
const KofiButton: VFC = () => (
    <Focusable
        className="dt-kofi"
        focusClassName="dt-focus"
        noFocusRing
        onActivate={() => {
            Navigation.CloseSideMenus();
            Navigation.NavigateToExternalWeb(KOFI_URL);
        }}
        onSecondaryButton={() => showQrModal(KOFI_URL)}
        onSecondaryActionDescription={t('main.showQr')}
    >
        <SiKofi size={17} />
        <div className="dt-kofi-more">
            <div><span>{t('main.supportKofi')}</span><BsQrCode size={14} /></div>
        </div>
    </Focusable>
);

export const TabMain: VFC<{ logic: GameTranslatorLogic; overlayVisible: boolean }> = ({ logic, overlayVisible }) => {
    const { settings, updateSetting } = useSettings();
    const mode = useModeClass();
    const [liveActive, setLiveActive] = useState<boolean>(logic.isLiveLoopActive());
    const { due: dictDue, refresh: refreshDictDue } = useDictionaryDue(settings.dictionaryEnabled);
    const { status } = useEngineStatus(settings, useQuickAccessVisible());
    useLanguageRules();

    // Words picked in-game are due right away; recount when the overlay goes down.
    useEffect(() => { if (!overlayVisible) refreshDictDue(); }, [overlayVisible]);

    useEffect(() => {
        const cb = (active: boolean) => setLiveActive(active);
        logic.onLiveModeChanged(cb);
        setLiveActive(logic.isLiveLoopActive());
        return () => logic.offLiveModeChanged(cb);
    }, [logic]);

    const live = settings.translationMode === 'live';
    const files = missingFiles(settings, status);
    const key = missingKey(settings);
    const tellsShortcut = settings.enabled && !files && !key && settings.shortcutUses < SHORTCUT_LEARNED;

    // Close menu first, then wait for UI to fully close before acting
    const afterClosing = (act: () => Promise<any>, name: string) => {
        Router.CloseSideMenus();
        setTimeout(() => { act().catch(err => logger.error('TabMain', `${name} failed`, err)); }, 200);
    };

    // The selector sets the mode; sessions start from the action button or the shortcut.
    const pickMode = async (value: number) => {
        if (value === 0) {
            await updateSetting('enabled', false, 'Decky Translator');
            return;
        }
        const translationMode = value === 2 ? 'live' : 'screenshot';
        if (settings.translationMode !== translationMode) {
            await updateSetting('translationMode', translationMode, 'Translation mode');
        }
        // Goes last, or the engine of the old mode would be loaded first.
        if (!settings.enabled) {
            await updateSetting('enabled', true, 'Decky Translator');
        }
    };

    const mainButton = (): ReactNode => {
        if (live && liveActive) {
            return <ActButton preferred icon={<BsXLg size={15} />} onActivate={() => logic.stopLiveLoop()}>{t('main.stopLive')}</ActButton>;
        }
        if (overlayVisible) {
            return <ActButton preferred icon={<BsXLg size={15} />} onActivate={() => { logic.dismiss(); Router.CloseSideMenus(); }}>{t('main.close')}</ActButton>;
        }
        if (files?.downloading) {
            return <ActButton preferred kind="quiet" icon={<DownloadRing size={20} progress={files.progress} />} onActivate={() => openSettings(true)}>{t('main.downloading', { percent: Math.round(files.progress * 100) })}</ActButton>;
        }
        if (files) {
            return <ActButton preferred kind="amber" icon={<DownloadRing size={20} />} onActivate={() => openSettings(true)}>{t('main.downloadEngine')}</ActButton>;
        }
        if (key) {
            return <ActButton preferred kind="amber" icon={<BsKeyFill size={18} />} onActivate={() => askForKey(key, settings, updateSetting)}>{t('main.addApiKey')}</ActButton>;
        }
        if (live) {
            return <ActButton preferred icon={<BsBroadcast size={17} />} onActivate={() => afterClosing(() => logic.startLiveLoop(), 'startLiveLoop')}>{t('main.startLive')}</ActButton>;
        }
        return <ActButton preferred icon={<BsTranslate size={17} />} onActivate={() => afterClosing(() => logic.takeScreenshotAndTranslate(), 'Screenshot')}>{t('main.translate')}</ActButton>;
    };

    return (
        <SettingsLook mode={mode} className="dt-home">
            <style>{CSS}</style>
            <ModeSwitch current={!settings.enabled ? 0 : live ? 2 : 1} onPick={pickMode} />

            {settings.enabled ? (
                <>
                    <div className="dt-card dt-langs">
                        <FromLanguageRow plain engine={{ name: engineName(settings, 'ocr'), ready: engineReady(settings, status, 'ocr'), locked: live }} />
                        <ToLanguageRow engine={{ name: engineName(settings, 'translation'), ready: engineReady(settings, status, 'translation') }} />
                    </div>
                    <Focusable className="dt-acts" flow-children="horizontal" navEntryPreferPosition={NavEntryPositionPreferences.PREFERRED_CHILD}>
                        {mainButton()}
                        {overlayVisible && !live && (
                            <ActButton kind="square" icon={<BsArrowRepeat size={18} />} onActivate={() => logic.retryTranslation()} actionName={t('main.retry')} />
                        )}
                        {settings.dictionaryEnabled && (
                            <ActButton kind="square" icon={<BsBook size={17} />} onActivate={() => showModal(<DictionaryModal />, window, { fnOnClose: refreshDictDue })} actionName={t('main.dictionary')} badge={dictDue} />
                        )}
                        <ActButton kind="square" icon={<BsGearFill size={18} />} onActivate={() => openSettings()} actionName={t('main.allSettings')} warn={hasProblem(settings, status)} news={updateIsOut(settings, status)} />
                    </Focusable>
                </>
            ) : (
                <SleepingCat />
            )}

            {tellsShortcut ? (
                <div className="dt-tip">{t('main.holdPrefix')}<KeyCaps names={shortcutButtons(settings.inputMode, settings.customBinding)} />{t('main.holdSuffix')}</div>
            ) : (
                !settings.hideKofi && <KofiButton />
            )}
        </SettingsLook>
    );
};
