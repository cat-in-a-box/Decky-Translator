// src/tabs/FirstRun.tsx - Three steps in place of the main view while nothing is set up yet

import { Focusable } from "@decky/ui";
import { ReactNode, VFC, useEffect, useState } from "react";
import { BsCheckLg } from "react-icons/bs";
import { Settings, useSettings } from "../SettingsContext";
import { shortcutButtons } from "../Input";
import { ActButton, KeyRow } from "./Rows";
import { FromLanguageRow, ToLanguageRow } from "./LanguageRows";
import { cacheLangName } from "./cacheFormat";
import { ocrEngine, useModelDownload } from "./engines";
import { useBindings } from "./bindings";

// Kept outside of React: the menu may be closed and opened again while the engine downloads.
let step: number | null = null;

// The step to start with, or null when the plugin has been set up before.
export const firstRunStep = (settings: Settings): number | null => step ?? (settings.targetLanguage === '' ? 0 : null);

const CSS = `
    .dt-first-title { padding: 2px 0 10px; font-size: 17px; line-height: 24px; font-weight: 600; color: #ffffff; }
    .dt-first { display: flex; align-items: center; gap: 12px; min-height: 44px; color: #8b929a; }
    .dt-first.dt-open, .dt-first.dt-done { color: #ffffff; }
    .dt-first-sign { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: rgba(255, 255, 255, 0.12); font-size: 13px; font-weight: 700; color: #b8bcbf; }
    .dt-open .dt-first-sign { background: var(--dt-mode); color: #ffffff; }
    .dt-done .dt-first-sign { color: #8fd6a8; }
    .dt-first-body { padding: 0 0 10px 38px; }
    .dt-first-body > .dt-card { margin-bottom: 8px; }
    .dt-first-body .dt-row .dt-hint { display: none; }
    .dt-first-text { margin-bottom: 10px; font-size: 12px; line-height: 17px; color: #aab0b6; }
    .dt-first-acts { display: flex; gap: 8px; }
`;

const Step: VFC<{ at: number; now: number; title: string; result: string; putOff?: boolean; children: ReactNode }> = ({ at, now, title, result, putOff, children }) => (
    <>
        <div className={`dt-first ${at === now ? 'dt-open' : at < now && !putOff ? 'dt-done' : ''}`}>
            <div className="dt-first-sign">{at < now && !putOff ? <BsCheckLg size={13} /> : at + 1}</div>
            <div>{title}{at < now && <div className="dt-hint" style={{ margin: 0 }}>{result}</div>}</div>
        </div>
        {at === now && <div className="dt-first-body">{children}</div>}
    </>
);

export const FirstRun: VFC<{ onDone: () => void }> = ({ onDone }) => {
    const { settings } = useSettings();
    const { askMain } = useBindings();
    const [now, setNow] = useState(step ?? 0);
    const engine = ocrEngine(settings);
    const files = useModelDownload('chromescreenai');
    const chosen = settings.inputLanguage !== '' && settings.targetLanguage !== '';
    const ready = engine.id !== 'chromescreenai' || !!files?.downloaded;

    const go = (to: number) => {
        step = to;
        setNow(to);
    };
    useEffect(() => { step = now; }, []);
    useEffect(() => { if (now === 1 && ready) go(2); }, [now, ready]);

    const finish = () => {
        step = null;
        onDone();
    };

    return (
        <div>
            <style>{CSS}</style>
            <div className="dt-first-title">Three steps and it works</div>
            <Step at={0} now={now} title="Languages" result={`${cacheLangName(settings.inputLanguage)} to ${cacheLangName(settings.targetLanguage)}`}>
                <div className="dt-card"><FromLanguageRow /><ToLanguageRow /></div>
                <div className="dt-first-acts"><ActButton kind={chosen ? undefined : 'quiet'} onActivate={chosen ? () => go(1) : undefined}>{chosen ? 'Next' : 'Choose both first'}</ActButton></div>
            </Step>
            <Step at={1} now={now} title="Engine" result={ready ? engine.name : files?.downloading ? `Downloading ${Math.round(files.progress * 100)}%` : 'Not downloaded yet'} putOff={!ready}>
                <div className="dt-first-text">
                    {`${engine.name} reads the text on the screen. Works offline, ${files?.size ?? '120 MB'} once.`}
                    <i style={{ display: 'block', marginTop: '4px', color: '#8b929a' }}>Downloaded on demand from Google's public server. This plugin is not affiliated with or endorsed by Google</i>
                    {files?.error && <div style={{ marginTop: '4px', color: '#ff8a80' }}>{files.error}</div>}
                </div>
                <Focusable className="dt-first-acts" flow-children="horizontal">
                    {files?.downloading
                        ? <ActButton kind="quiet" progress={files.progress} onActivate={files.cancel} actionName="Cancel">{`Downloading ${Math.round(files.progress * 100)}%`}</ActButton>
                        : <ActButton autoFocus onActivate={files?.start}>Download</ActButton>}
                    <Focusable className="dt-act dt-quiet" style={{ flex: '0 0 auto' }} focusClassName="dt-focus" noFocusRing onActivate={() => go(2)}>Later</Focusable>
                </Focusable>
            </Step>
            <Step at={2} now={now} title="Shortcut" result="">
                <div className="dt-card"><KeyRow label="Translate" names={shortcutButtons(settings.inputMode, settings.customBinding)} onActivate={askMain} /></div>
                <div className="dt-first-text">Hold it in the game to translate, hold it again to close.</div>
                <div className="dt-first-acts"><ActButton autoFocus onActivate={finish}>Done</ActButton></div>
            </Step>
        </div>
    );
};
