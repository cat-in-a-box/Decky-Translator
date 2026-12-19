// src/tabs/KeyModal.tsx - Asks for an API key and tells whether Google takes it

import { ConfirmModal, Focusable, ModalRoot, TextField, showModal } from "@decky/ui";
import { call } from "@decky/api";
import { VFC, useEffect, useRef, useState } from "react";
import { BsCheckLg, BsExclamationLg, BsEyeFill, BsEyeSlashFill, BsTrash } from "react-icons/bs";
import { QRCodeSVG } from "qrcode.react";
import { Settings, useSettings } from "../SettingsContext";
import { ActButton, SettingsLook, modeClass } from "./Rows";

const README = 'https://github.com/cat-in-a-box/Decky-Translator';
// The guides are folded on the page, and the text part of a link is what can unfold one.
const KEYS = {
    google: { engine: 'googlecloud', setting: 'googleApiKey', name: 'Google Cloud key', hint: 'For recognition and translation', guide: `${README}#how-to-get-google-cloud-api-key:~:text=Step%201` },
    gemini: { engine: 'gemini_vision', setting: 'geminiApiKey', name: 'Gemini key', hint: 'Free at aistudio.google.com', guide: `${README}#how-to-get-gemini-api-key:~:text=separate%20key` },
} as const;
type KeyKind = keyof typeof KEYS;

// Steam's field knows the type of an input, but its typings do not.
const fieldType = (shown: boolean): {} => ({ type: shown ? 'text' : 'password' });
const DONE_MS = 1200;

const CSS = `
    .dt-key-title { padding: 0 12px; font-size: 18px; line-height: 24px; font-weight: 600; color: #ffffff; }
    .dt-key-columns { display: grid; grid-template-columns: minmax(0, 1fr) 150px; gap: 18px; align-items: start; margin-top: 10px; }
    .dt-key-line { display: flex; gap: 8px; }
    .dt-key-line > :first-child { flex: 1; }
    .dt-ui .dt-key-field.DialogInput { height: 44px; padding: 0 14px; border: none; border-radius: 8px; background: var(--dt-card); box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.12); color: #ffffff; font-size: 16px; }
    .dt-ui .dt-key-field.DialogInput:focus { background: var(--dt-focus); box-shadow: inset 0 0 0 2px #ffffff; }
    .dt-ui .dt-key-field.DialogInput::placeholder { color: #8b929a; font-style: normal; }
    .dt-key-full { margin: 10px 12px 0; font-size: 15px; line-height: 20px; color: #ffffff; word-break: break-all; user-select: text; }
    .dt-key-verdict { display: flex; align-items: center; gap: 7px; min-height: 18px; margin: 10px 12px 0; font-size: 13px; line-height: 18px; color: #aab0b6; }
    .dt-key-verdict.dt-good { color: #5fc487; }
    .dt-key-verdict.dt-warn { color: #ffb02e; }
    .dt-key-acts { display: flex; gap: 8px; margin-top: 12px; }
    .dt-key-acts > .dt-square:not(.dt-focus) { color: #ff9d94; }
    .dt-key-guide { display: grid; justify-items: center; gap: 8px; padding: 12px 10px 10px; border-radius: 8px; background: var(--dt-card); font-size: 12px; line-height: 16px; text-align: center; color: #aab0b6; }
    .dt-key-guide b { display: block; font-weight: 600; color: #ffffff; }
    .dt-key-guide svg { border-radius: 4px; }
`;

type Verdict = { tone: '' | 'good' | 'warn'; text: string };

const askGoogle = async (engine: string): Promise<Verdict> => {
    try {
        const reach = await call<[], any>('check_web_reachability');
        const part = [reach?.ocr, reach?.translation].find(r => r?.provider === engine);
        if (part?.ok) return { tone: 'good', text: 'Google accepts this key' };
        if (part) return { tone: 'warn', text: part.reason || 'No answer from Google' };
    } catch {
        // said below
    }
    return { tone: 'warn', text: 'Could not check the key' };
};

const KeyModal: VFC<{ kind: KeyKind; current: string; mode: string; onSave: (key: string) => Promise<unknown>; closeModal?: () => void }> = ({ kind, current, mode, onSave, closeModal }) => {
    const { engine, name, hint, guide } = KEYS[kind];
    const [typed, setTyped] = useState('');
    const [shown, setShown] = useState(false);
    const [verdict, setVerdict] = useState<Verdict | null>(null);
    const open = useRef(true);
    const closeTimer = useRef<ReturnType<typeof setTimeout>>();

    const check = async (): Promise<Verdict> => {
        setVerdict({ tone: '', text: 'Checking...' });
        const answer = await askGoogle(engine);
        if (open.current) setVerdict(answer);
        return answer;
    };

    useEffect(() => {
        if (current) check();
        return () => {
            open.current = false;
            clearTimeout(closeTimer.current);
        };
    }, []);

    const save = async () => {
        const key = typed.trim();
        if (!key) {
            closeModal?.();
            return;
        }
        await onSave(key);
        const { tone } = await check();
        if (tone === 'good' && open.current) closeTimer.current = setTimeout(() => closeModal?.(), DONE_MS);
    };

    const askRemove = () => showModal(
        <ConfirmModal
            strTitle={`Remove the ${name}?`}
            strDescription="To use this engine again, enter the key once more."
            strOKButtonText="Remove"
            bDestructiveWarning={true}
            onOK={() => { onSave(''); closeModal?.(); }}
        />
    );

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <SettingsLook mode={mode}>
                <style>{CSS}</style>
                <div className="dt-key-title">{name}<div className="dt-hint" style={{ margin: 0, fontWeight: 400 }}>{hint}</div></div>
                <div className="dt-key-columns">
                    <div>
                        <Focusable className="dt-key-line" flow-children="horizontal">
                            {/* The saved key stays out of the field, so it is on a stream or a screenshot only after a press on the eye. */}
                            <TextField
                                {...fieldType(shown)}
                                className="dt-key-field"
                                placeholder={current ? `${'\u2022'.repeat(12)} ${current.slice(-4)}` : 'Paste the key here'}
                                value={typed}
                                onChange={(e) => setTyped(e.target.value)}
                            />
                            {(current || typed) && (
                                <ActButton
                                    kind="square"
                                    icon={shown ? <BsEyeSlashFill size={18} /> : <BsEyeFill size={18} />}
                                    onActivate={() => setShown(!shown)}
                                    actionName={shown ? 'Hide API key' : 'Show API key'}
                                />
                            )}
                        </Focusable>
                        {shown && !typed && <div className="dt-key-full">{current}</div>}
                        <div className={`dt-key-verdict ${verdict?.tone ? `dt-${verdict.tone}` : ''}`}>
                            {verdict?.tone === 'good' && <BsCheckLg size={13} />}
                            {verdict?.tone === 'warn' && <BsExclamationLg size={13} />}
                            {verdict?.text}
                        </div>
                        <Focusable className="dt-key-acts" flow-children="horizontal">
                            <ActButton onActivate={save}>Save</ActButton>
                            <ActButton kind="quiet" onActivate={closeModal}>Cancel</ActButton>
                            {current && <ActButton kind="square" icon={<BsTrash size={16} />} onActivate={askRemove} actionName="Remove key" />}
                        </Focusable>
                    </div>
                    <div className="dt-key-guide"><QRCodeSVG value={guide} size={116} includeMargin /><div><b>How to get a key</b>Opens this section of the README</div></div>
                </div>
            </SettingsLook>
        </ModalRoot>
    );
};

type UpdateSetting = ReturnType<typeof useSettings>['updateSetting'];

export const askForKey = (kind: KeyKind, settings: Settings, updateSetting: UpdateSetting): void => {
    const { setting, name } = KEYS[kind];
    showModal(<KeyModal kind={kind} current={settings[setting]} mode={modeClass(settings)} onSave={(key) => updateSetting(setting, key, name)} />);
};
