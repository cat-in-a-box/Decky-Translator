// src/tabs/KeyModal.tsx - Asks for an API key and tells whether Google takes it

import { ConfirmModal, Focusable, ModalRoot, TextField, showModal } from "@decky/ui";
import { call } from "@decky/api";
import { VFC, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BsArrowRepeat, BsCheckLg, BsExclamationLg, BsEyeFill, BsEyeSlashFill, BsTrash } from "react-icons/bs";
import { QRCodeSVG } from "qrcode.react";
import { Settings, useSettings } from "../SettingsContext";
import { ActButton, SettingsLook, modeClass } from "./Rows";
import { t } from "../i18n";

const GUIDES = 'https://github.com/cat-in-a-box/Decky-Translator/blob/main/guides';
const KEYS = {
    google: { engine: 'googlecloud', setting: 'googleApiKey', name: t('key.googleName'), hint: t('engine.forRecAndTr'), guide: `${GUIDES}/google-cloud-key.md` },
    gemini: { engine: 'gemini_vision', setting: 'geminiApiKey', name: t('key.geminiName'), hint: '', guide: `${GUIDES}/gemini-key.md` },
} as const;
type KeyKind = keyof typeof KEYS;

// Steam's field knows the type of an input, but its typings do not.
const fieldType = (shown: boolean): {} => ({ type: shown ? 'text' : 'password' });
const DONE_MS = 1200;
// As high as the field, the gap and the buttons beside it.
const QR_PX = 100;
const KEY_PX = 16;
const SMALLEST_KEY_PX = 9;

const CSS = `
    .dt-key-title { margin-bottom: 10px; padding: 0 12px; font-size: 18px; line-height: 24px; font-weight: 600; color: #ffffff; }
    .dt-key-name { display: flex; justify-content: space-between; align-items: center; gap: 12px; white-space: nowrap; }
    .dt-key-why { display: flex; align-items: center; gap: 7px; overflow: hidden; font-size: 13px; line-height: 18px; font-weight: 400; color: #ffb02e; }
    .dt-key-columns { display: grid; grid-template-columns: minmax(0, 1fr) ${QR_PX}px; gap: 18px; align-items: start; }
    .dt-key-line { display: flex; gap: 8px; }
    .dt-key-in { position: relative; flex: 1; }
    .dt-ui .dt-key-field.DialogInput { height: 44px; padding: 0 14px; border: none; border-radius: 8px; background: var(--dt-card); box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.12); color: #ffffff; font-size: ${KEY_PX}px; }
    .dt-ui .dt-key-field.DialogInput:focus { background: var(--dt-focus); box-shadow: inset 0 0 0 2px #ffffff; }
    .dt-ui .dt-key-field.DialogInput::placeholder { color: #8b929a; font-style: normal; }
    .dt-ui .dt-marked .dt-key-field.DialogInput { padding-right: 40px; }
    .dt-key-mark { position: absolute; top: 14px; right: 14px; pointer-events: none; }
    .dt-key-mark.dt-good { color: #5fc487; }
    .dt-key-mark.dt-warn { color: #ffb02e; }
    .dt-key-mark.dt-wait { color: #aab0b6; animation: dt-key-turn 1s linear infinite; }
    @keyframes dt-key-turn { to { transform: rotate(360deg); } }
    .dt-key-acts { display: flex; gap: 8px; margin-top: 12px; }
    .dt-key-acts > .dt-square:not(.dt-focus) { color: #ff9d94; }
    .dt-key-guide { display: grid; justify-content: center; justify-items: center; gap: 6px; font-size: 12px; line-height: 16px; white-space: nowrap; color: #aab0b6; }
    .dt-key-guide svg { border-radius: 4px; }
`;

type Verdict = { tone: 'wait' | 'good' | 'warn'; text: string; refused?: boolean };
const MARKS = { wait: BsArrowRepeat, good: BsCheckLg, warn: BsExclamationLg };

const askGoogle = async (engine: string): Promise<Verdict> => {
    try {
        const reach = await call<[], any>('check_web_reachability');
        const parts = [{ name: t('engine.recognition'), ...reach?.ocr }, { name: t('engine.pickerTrTitle'), ...reach?.translation }].filter(p => p.provider === engine);
        const failed = parts.filter(p => !p.ok);
        if (failed.length) {
            const reason = failed[0].reason || t('key.noAnswerGoogle');
            const refused = failed.some(p => p.reason === 'Invalid API key');
            return { tone: 'warn', text: failed.length < parts.length ? `${failed[0].name}: ${reason}` : reason, refused };
        }
        if (parts.length) return { tone: 'good', text: '' };
    } catch {
        // said below
    }
    return { tone: 'warn', text: t('key.couldNotCheck') };
};

const KeyModal: VFC<{ kind: KeyKind; current: string; mode: string; onSave: (key: string) => Promise<unknown>; closeModal?: () => void }> = ({ kind, current, mode, onSave, closeModal }) => {
    const { engine, name, hint, guide } = KEYS[kind];
    const [typed, setTyped] = useState('');
    const [shown, setShown] = useState(false);
    const [verdict, setVerdict] = useState<Verdict & { key: string } | null>(null);
    const line = useRef<HTMLDivElement>(null);
    const open = useRef(true);
    const closeTimer = useRef<ReturnType<typeof setTimeout>>();
    const lastSaved = useRef(current);
    const keyToKeep = useRef(current);

    const check = async (key: string): Promise<Verdict> => {
        setVerdict({ tone: 'wait', text: '', key });
        const answer = await askGoogle(engine);
        if (open.current) setVerdict({ ...answer, key });
        return answer;
    };
    // Google answered about one key, so the answer is gone while another one is being typed.
    const answer = verdict?.key === (typed.trim() || current) ? verdict : null;
    const Mark = answer && MARKS[answer.tone];

    useEffect(() => {
        if (current) check(current);
        return () => {
            open.current = false;
            clearTimeout(closeTimer.current);
        };
    }, []);

    // Google's longer keys are wider than the field, and a shown key has to be seen whole.
    useLayoutEffect(() => {
        const input = line.current?.querySelector('input');
        if (!input) return;
        input.style.fontSize = '';
        if (!shown) return;
        for (let px = KEY_PX - 0.5; px >= SMALLEST_KEY_PX && input.scrollWidth > input.clientWidth; px -= 0.5) input.style.fontSize = `${px}px`;
    }, [shown, typed, !Mark]);

    // The saved key is in the field only while the eye is open, so it does not end up on a stream by itself.
    const toggleShown = () => {
        if (!shown && !typed) setTyped(current);
        if (shown && typed === current) setTyped('');
        setShown(!shown);
    };

    const save = async () => {
        const key = typed.trim();
        if (!key) {
            closeModal?.();
            return;
        }
        lastSaved.current = key;
        await onSave(key);
        const { tone, text, refused } = await check(key);
        if (lastSaved.current !== key) return;
        // Google can only be asked about a saved key, and a wrong one must not cost the user the one that works.
        if (!refused) keyToKeep.current = key;
        else if (keyToKeep.current !== key) {
            await onSave(keyToKeep.current);
            if (keyToKeep.current && open.current) setVerdict({ tone, text: t('key.oldKept', { text }), key });
        }
        if (tone === 'good' && open.current) closeTimer.current = setTimeout(() => closeModal?.(), DONE_MS);
    };

    const askRemove = () => showModal(
        <ConfirmModal
            strTitle={t('key.removeTitle', { name })}
            strDescription={t('key.removeDesc')}
            strOKButtonText={t('common.remove')}
            bDestructiveWarning={true}
            onOK={() => { lastSaved.current = ''; onSave(''); closeModal?.(); }}
        />
    );

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <SettingsLook mode={mode}>
                <style>{CSS}</style>
                <div className="dt-key-title">
                    <div className="dt-key-name">{name}{answer?.tone === 'warn' && <div className="dt-key-why"><BsExclamationLg size={13} />{answer.text}</div>}</div>
                    {hint && <div className="dt-hint" style={{ margin: 0, fontWeight: 400 }}>{hint}</div>}
                </div>
                <div className="dt-key-columns">
                    <div>
                        <Focusable ref={line} className="dt-key-line" flow-children="horizontal">
                            <div className={`dt-key-in ${Mark ? 'dt-marked' : ''}`}>
                                <TextField
                                    {...fieldType(shown)}
                                    className="dt-key-field"
                                    placeholder={current ? `${'\u2022'.repeat(12)} ${current.slice(-4)}` : t('key.pasteHere')}
                                    value={typed}
                                    onChange={(e) => setTyped(e.target.value)}
                                />
                                {Mark && <Mark className={`dt-key-mark dt-${answer.tone}`} size={16} />}
                            </div>
                            {(current || typed) && (
                                <ActButton
                                    kind="square"
                                    icon={shown ? <BsEyeSlashFill size={18} /> : <BsEyeFill size={18} />}
                                    onActivate={toggleShown}
                                    actionName={shown ? t('key.hideKey') : t('key.showKey')}
                                />
                            )}
                        </Focusable>
                        <Focusable className="dt-key-acts" flow-children="horizontal">
                            <ActButton onActivate={save}>{t('common.save')}</ActButton>
                            <ActButton kind="quiet" onActivate={closeModal}>{t('common.cancel')}</ActButton>
                            {current && <ActButton kind="square" icon={<BsTrash size={16} />} onActivate={askRemove} actionName={t('key.removeKey')} />}
                        </Focusable>
                    </div>
                    <div className="dt-key-guide"><QRCodeSVG value={guide} size={QR_PX} includeMargin /><div>{t('key.howToGet')}</div></div>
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
