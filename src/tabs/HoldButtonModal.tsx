// src/tabs/HoldButtonModal.tsx - Picks a button for an action by holding it

import { Focusable, ModalRoot } from "@decky/ui";
import { VFC, useState, useEffect, useRef } from "react";
import { call } from "@decky/api";
import { ActButton, SettingsLook } from "./Rows";
import { t } from "../i18n";

const PAD_WORDS: Record<string, string> = {
    'Left Pad Touch': t('pad.leftTouch'),
    'Right Pad Touch': t('pad.rightTouch'),
    LEFT_PAD_CLICK: t('pad.leftClick'),
    RIGHT_PAD_CLICK: t('pad.rightClick'),
};
const shortLabel = (label: string): string => label.split(' + ').map(part => PAD_WORDS[part] ?? part).join(' + ');

// Why a button was not saved. With take, the actions that have it now can give it up.
export interface Refusal {
    text: string;
    usedFor?: string;
    hint?: string;
    take?: () => void;
}

const CSS = `
    @keyframes dt-cap-pop { 0% { transform: scale(0.8) } 60% { transform: scale(1.12) } 100% { transform: scale(1) } }
    .dt-hold { display: grid; justify-items: center; gap: 12px; padding: 14px 0 4px; text-align: center; }
    .dt-cap { display: grid; place-items: center; min-width: 46px; height: 38px; padding: 0 13px; border-radius: 9px; background: rgba(255, 255, 255, 0.18); color: #ffffff; font-size: 20px; font-weight: 700; white-space: nowrap; }
    .dt-cap.dt-empty { background: none; box-shadow: inset 0 0 0 1.5px rgba(255, 255, 255, 0.25); color: #8b929a; font-weight: 400; }
    .dt-cap.dt-taken { box-shadow: inset 0 0 0 2px #ffb02e; }
    .dt-cap.dt-saved { background: #23894a; animation: dt-cap-pop 0.3s ease-out both; }
    .dt-hold-text { font-size: 14px; line-height: 20px; }
    .dt-hold-text b { color: #ffffff; }
    .dt-hold-bar { width: 100%; height: 4px; border-radius: 2px; background: rgba(255, 255, 255, 0.15); overflow: hidden; }
    .dt-hold-bar > div { height: 100%; background: var(--dt-on); transition: width 0.12s linear; }
    .dt-hold-acts { display: flex; gap: 8px; width: 100%; margin-top: 2px; }
`;

export const HoldButtonModal: VFC<{
    closeModal?: () => void;
    action: string;
    mode: string;
    // Nothing listens to the controller while the plugin is off.
    pluginOff: boolean;
    // Why the button cannot be used, or null when it is saved.
    onResult: (matchedMode: number | null, descriptor: any) => Refusal | null;
}> = ({ closeModal, action, mode, pluginOff, onResult }) => {
    const [phase, setPhase] = useState<string>('WAITING');
    const [pressed, setPressed] = useState<string>('');
    const [progress, setProgress] = useState<number>(0);
    const [saved, setSaved] = useState(false);
    const [refusal, setRefusal] = useState<Refusal | null>(null);
    const closeTimer = useRef<ReturnType<typeof setTimeout>>();
    const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const doneRef = useRef(false);
    const closedRef = useRef(false);

    const stopPolling = () => {
        if (pollRef.current) {
            clearInterval(pollRef.current);
            pollRef.current = null;
        }
    };

    const finish = () => {
        setRefusal(null);
        setSaved(true);
        // hold on the green button so it's clearly visible before the modal closes
        closeTimer.current = setTimeout(() => closeModal?.(), 1000);
    };

    const beginPolling = () => {
        stopPolling();
        pollRef.current = setInterval(async () => {
            try {
                const res = await call<[], any>('poll_calibration');
                if (!res || !res.success || doneRef.current) return;
                setPhase(res.phase);
                setPressed(res.label ?? res.pressed ?? '');
                setProgress(res.progress ?? 0);
                if (res.phase === 'DONE') {
                    doneRef.current = true;
                    stopPolling();
                    const reason = onResult(res.matched_input_mode ?? null, res.descriptor ?? null);
                    if (reason) setRefusal(reason);
                    else finish();
                } else if (res.phase === 'TIMEOUT' || res.phase === 'CANCELLED') {
                    stopPolling();
                }
            } catch {
            }
        }, 100);
    };

    const begin = async () => {
        stopPolling();
        setPressed('');
        setProgress(0);
        setSaved(false);
        setRefusal(null);
        setPhase('WAITING');
        try {
            if (pluginOff) await call('start_hidraw_monitor');
            // The window can be closed during a wait, and nothing would stop the listening after that.
            if (closedRef.current) return;
            await call('start_calibration');
        } catch {
            setPhase('ERROR');
            return;
        }
        if (closedRef.current) return;
        doneRef.current = false;
        beginPolling();
    };

    useEffect(() => {
        begin();
        return () => {
            closedRef.current = true;
            stopPolling();
            clearTimeout(closeTimer.current);
            call('cancel_calibration').catch(() => {});
            if (pluginOff) call('stop_hidraw_monitor').catch(() => {});
        };
    }, []);

    const problem: Refusal | null = refusal ?? (phase === 'TIMEOUT' ? { text: t('hold.nothingDetected') } : phase === 'ERROR' ? { text: t('hold.couldNotListen') } : null);
    const take = problem?.take;

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <SettingsLook mode={mode}>
                <style>{CSS}</style>
                <div style={{ padding: '0 12px', fontSize: '18px', lineHeight: '24px', fontWeight: 600, color: '#ffffff' }}>{action}</div>
                <div className="dt-hold">
                    <div className={`dt-cap ${saved ? 'dt-saved' : refusal ? 'dt-taken' : pressed ? '' : 'dt-empty'}`}>{pressed ? shortLabel(pressed) : '...'}</div>
                    {problem ? (
                        <>
                            <div>
                                <div className="dt-hold-text">{problem.text}{problem.usedFor && <> <b>{problem.usedFor}</b></>}</div>
                                {problem.hint && <div className="dt-hint">{problem.hint}</div>}
                            </div>
                            <Focusable className="dt-hold-acts" flow-children="horizontal">
                                {take && <ActButton autoFocus preferred onActivate={() => { take(); finish(); }}>{t('hold.useItHere')}</ActButton>}
                                <ActButton kind="quiet" autoFocus={!take} onActivate={begin}>{refusal ? t('hold.pickAnother') : t('common.tryAgain')}</ActButton>
                            </Focusable>
                        </>
                    ) : (
                        <>
                            <div className="dt-hold-text">{saved ? t('hold.saved') : progress >= 1 ? t('hold.letGo') : progress > 0 ? t('hold.keepHolding') : t('hold.prompt')}</div>
                            <div className="dt-hold-bar"><div style={{ width: `${Math.round(progress * 100)}%`, background: progress >= 1 ? '#4caf50' : undefined }} /></div>
                        </>
                    )}
                </div>
            </SettingsLook>
        </ModalRoot>
    );
};
