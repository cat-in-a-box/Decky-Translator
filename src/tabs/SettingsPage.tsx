// src/tabs/SettingsPage.tsx - All settings, on a page of its own

import { Focusable, GamepadButton, Navigation } from "@decky/ui";
import { ReactNode, VFC, useEffect, useRef, useState } from "react";
import { BsController, BsCpu, BsFonts, BsThreeDots } from "react-icons/bs";
import { useSettings } from "../SettingsContext";
import { GameTranslatorLogic } from "../Translator";
import { AUTO_FOCUS, PluginMark, SettingsLook, useModeClass } from "./Rows";
import { useEngineStatus } from "./engines";
import { useLanguageRules } from "./LanguageRows";
import { EnginesPage } from "./EnginesPage";
import { ButtonsPage } from "./ButtonsPage";
import { LookPage } from "./LookPage";
import { LookPreview, PreviewSpot, ZOOMS } from "./LookPreview";
import { MorePage } from "./MorePage";
import { t } from "../i18n";

export const SETTINGS_ROUTE = '/decky-translator';

// What the page should put the focus on, because a route cannot carry it along.
let wantsFiles = false;

export const openSettings = (files = false): void => {
    wantsFiles = files;
    Navigation.CloseSideMenus();
    Navigation.Navigate(SETTINGS_ROUTE);
};

const CSS = `
    .dt-page { position: absolute; left: 0; right: 0; top: var(--basicui-header-height, 40px); bottom: var(--gamepadui-current-footer-height, 42px); background: #0d141c; }
    .dt-columns { display: grid; grid-template-columns: 204px minmax(0, 1fr) 312px; height: 100%; }
    .dt-columns.dt-two { grid-template-columns: 204px minmax(0, 1fr); }
    .dt-nav { display: flex; flex-direction: column; gap: 2px; height: 100%; padding: 14px 10px; border-right: 1px solid rgba(255, 255, 255, 0.1); }
    .dt-nav-title { display: flex; align-items: center; gap: 8px; padding: 4px 8px 12px; font-size: 17px; line-height: 28px; font-weight: 700; color: #ffffff; white-space: nowrap; }
    .dt-nav-item { display: flex; align-items: center; gap: 12px; height: 42px; padding: 0 12px; border-radius: 6px; color: #b8bcbf; cursor: pointer; }
    .dt-nav-item.dt-on { background: var(--dt-mode); color: #ffffff; }
    .dt-nav-item.dt-focus { background: #ffffff; color: var(--dt-ink); }
    .dt-scroll { height: 100%; overflow-x: hidden; overflow-y: auto; padding: 14px 20px 30px; }
    .dt-two .dt-group { max-width: 520px; }
    .dt-side { padding: 16px 18px 0; border-left: 1px solid rgba(255, 255, 255, 0.1); }
`;

const PAGES: { id: string; name: string; icon: ReactNode }[] = [
    { id: 'engines', name: t('nav.engines'), icon: <BsCpu size={16} /> },
    { id: 'buttons', name: t('nav.buttons'), icon: <BsController size={16} /> },
    { id: 'look', name: t('nav.look'), icon: <BsFonts size={16} /> },
    { id: 'more', name: t('nav.other'), icon: <BsThreeDots size={16} /> },
];

export const SettingsPage: VFC<{ logic: GameTranslatorLogic }> = ({ logic }) => {
    const { settings, initialized } = useSettings();
    const mode = useModeClass();
    const [page, setPage] = useState('engines');
    const [focusFiles, setFocusFiles] = useState(() => wantsFiles);
    useEffect(() => { wantsFiles = false; }, []);
    // The preview shows the mode whose rows had the focus last.
    const [liveLook, setLiveLook] = useState(settings.translationMode === 'live');
    const [zoom, setZoom] = useState(ZOOMS[0]);
    const [spot, setSpot] = useState<PreviewSpot>('quest');
    // On a row of one mode the preview cannot leave that mode.
    const [oneMode, setOneMode] = useState(false);
    const look = (at: PreviewSpot, live?: boolean) => {
        if (at !== spot) setZoom(ZOOMS[0]);
        setSpot(at);
        setOneMode(live !== undefined || at === 'shorter');
        if (live !== undefined) setLiveLook(live);
    };
    const changeMode = oneMode ? undefined : () => setLiveLook(shown => !shown);
    const content = useRef<HTMLDivElement>(null);
    // A on a section goes into it, the same as Right. It is counted, so a second A on the same section works too.
    const [entered, setEntered] = useState(0);
    useEffect(() => {
        if (entered) content.current?.querySelector<HTMLElement>('.dt-row')?.focus();
    }, [entered]);
    const { status, refresh } = useEngineStatus(settings, page === 'engines');
    useLanguageRules();

    if (!initialized) return null;

    return (
        <SettingsLook mode={mode} className="dt-page">
            <style>{CSS}</style>
            <Focusable
                className={`dt-columns ${page === 'look' ? '' : 'dt-two'}`}
                flow-children="horizontal"
                onButtonDown={(e) => {
                    const { button } = e.detail;
                    if (page === 'look' && button === GamepadButton.SECONDARY) changeMode?.();
                    if (page !== 'look' || spot === 'shorter' || (button !== GamepadButton.BUMPER_LEFT && button !== GamepadButton.BUMPER_RIGHT)) return;
                    const at = ZOOMS.indexOf(zoom) + (button === GamepadButton.BUMPER_RIGHT ? 1 : -1);
                    if (ZOOMS[at]) setZoom(ZOOMS[at]);
                }}
            >
                <Focusable className="dt-nav" flow-children="vertical">
                    <div className="dt-nav-title"><PluginMark size={18} />Decky Translator</div>
                    {PAGES.map(p => (
                        <Focusable
                            key={p.id}
                            className={`dt-nav-item ${p.id === page ? 'dt-on' : ''}`}
                            focusClassName="dt-focus"
                            noFocusRing
                            {...(p.id === page ? AUTO_FOCUS : {})}
                            onActivate={() => { setPage(p.id); setEntered(n => n + 1); }}
                            onGamepadFocus={() => setPage(p.id)}
                        >
                            {p.icon}{p.name}
                        </Focusable>
                    ))}
                </Focusable>
                <Focusable key={page} ref={content} className="dt-scroll" flow-children="vertical">
                    {page === 'engines' && <EnginesPage status={status} focusFiles={focusFiles} onFilesFocused={() => setFocusFiles(false)} onFilesChanged={refresh} />}
                    {page === 'buttons' && <ButtonsPage />}
                    {page === 'look' && <LookPage onLook={look} />}
                    {page === 'more' && <MorePage logic={logic} />}
                </Focusable>
                {page === 'look' && <div className="dt-side"><LookPreview settings={settings} live={liveLook} spot={spot} zoom={zoom} onZoom={setZoom} onMode={changeMode} /></div>}
            </Focusable>
        </SettingsLook>
    );
};
