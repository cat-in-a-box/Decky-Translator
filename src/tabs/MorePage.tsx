// src/tabs/MorePage.tsx - Pause, Live and debug

import { Focusable, showModal } from "@decky/ui";
import { VFC, useEffect, useState } from "react";
import { useSettings } from "../SettingsContext";
import { GameTranslatorLogic } from "../Translator";
import { ActionRow, Chevron, FOCUSABLE, Group, ModePart, ToggleRow, modeClass } from "./Rows";
import { useControllerStatus } from "./ButtonsPage";
import { FeedbackModal, useReportInfo } from "./FeedbackModal";
import { t } from "../i18n";

const BUTTONS_OF_MODE: Record<string, string> = { TOUCHPAD_COMBO: `${t('pad.leftTouch')} + ${t('pad.rightTouch')}`, CUSTOM: t('more.custom') };
const modeButtons = (mode: string): string => BUTTONS_OF_MODE[mode] ?? mode.replace(/_(BUTTON|COMBO)$/, '').replace('_', ' + ');

// Which input sources the backend actually opened.
const deviceRows = (status: any): [string, string][] => {
    const triton = status.triton ?? {};
    const tritonText = triton.device_paths?.length
        ? t('more.inputFrom', { paths: triton.device_paths.join(', '), inputs: triton.input_paths?.length ? triton.input_paths.join(', ') : t('more.noneYet') })
        : t('more.notFound');
    const bindings = Object.entries(status.custom?.bindings ?? {}) as [string, string | null][];
    return [
        [t('more.deckHidraw'), status.hidraw?.device_path ?? t('more.notFound')],
        [t('more.steamController'), tritonText],
        [t('more.evdevGamepads'), status.evdev?.devices?.length ? status.evdev.devices.join(', ') : t('more.none')],
        [t('more.customBindings'), bindings.length ? bindings.map(([t, l]) => `${t.replace('CUSTOM_', '').toLowerCase()}: ${l ?? '?'}`).join(', ') : t('more.none')],
    ];
};

const DebugPanel: VFC<{ logic: GameTranslatorLogic }> = ({ logic }) => {
    const [input, setInput] = useState<any>(null);
    const controllers = useControllerStatus();
    const info = useReportInfo();

    useEffect(() => {
        const refresh = () => setInput(logic.getInputDiagnostics());
        refresh();
        // 10 times a second, so that a pressed button shows up at once
        const id = setInterval(refresh, 100);
        return () => clearInterval(id);
    }, [logic]);

    if (!input) return null;
    const state = [input.inCooldown && 'Cooldown', input.waitingForRelease && 'WaitRelease', input.overlayVisible && 'Overlay'].filter(Boolean).join(' ') || t('more.dbg.ready');
    const rows: [string, string][] = [
        ...(info ? [[t('more.dbg.version'), info.version] as [string, string]] : []),
        [t('more.dbg.status'), input.enabled ? (input.healthy ? t('more.dbg.healthy') : t('more.dbg.unhealthy')) : t('more.dbg.disabled')],
        [t('more.dbg.inputMode'), modeButtons(input.inputMode)],
        [t('more.dbg.shortcutHeld'), input.leftTouchpadTouched ? t('more.dbg.yes') : t('more.dbg.no')],
        [t('more.dbg.buttonsPressed'), input.currentButtons?.length ? input.currentButtons.join(', ') : t('common.none')],
        ...(controllers ? deviceRows(controllers) : []),
        [t('more.dbg.pluginState'), state],
        [t('more.dbg.timings'), t('more.dbg.timingsVal', { hold: input.translateHoldTime, dismiss: input.dismissHoldTime })],
    ];
    return (
        <Focusable className="dt-note" focusClassName="dt-focus" noFocusRing {...FOCUSABLE} style={{ fontSize: '11px', fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
            {rows.map(([name, value]) => <div key={name}>{name}: <span style={{ color: '#dcdedf' }}>{value}</span></div>)}
            {input.enabled && !input.healthy && <div style={{ color: '#ff8a80', fontWeight: 700 }}>{t('more.dbg.unhealthyMsg')}</div>}
        </Focusable>
    );
};

export const MorePage: VFC<{ logic: GameTranslatorLogic }> = ({ logic }) => {
    const { settings, updateSetting } = useSettings();
    return (
        <>
            <ModePart>
                <ToggleRow label={t('more.pauseGame')} hint={t('more.pauseGameHint')} checked={settings.pauseGameOnOverlay} onChange={(value) => updateSetting('pauseGameOnOverlay', value, 'Pause game while translating')} />
                <ToggleRow label={t('more.skipUnchanged')} hint={t('more.skipUnchangedHint')} checked={settings.hideIdenticalTranslations} onChange={(value) => updateSetting('hideIdenticalTranslations', value, 'Hide identical translations')} />
            </ModePart>
            <ModePart live>
                <ToggleRow label={t('more.steadyTyped')} hint={t('more.steadyTypedHint')} checked={settings.liveKeepTranslation} onChange={(value) => updateSetting('liveKeepTranslation', value, 'Keep translation while text types out')} />
            </ModePart>
            <Group title={t('more.misc')}>
                <ToggleRow label={t('more.hideKofi')} checked={settings.hideKofi} onChange={(value) => updateSetting('hideKofi', value, 'Hide Ko-fi button')} />
                <ToggleRow label={t('more.debugMode')} checked={settings.debugMode} onChange={(value) => updateSetting('debugMode', value, 'Debug mode')} />
                {settings.debugMode && <DebugPanel logic={logic} />}
                <ActionRow
                    label={t('more.sendFeedback')}
                    value={<Chevron />}
                    actionName={t('common.open')}
                    onActivate={() => showModal(<FeedbackModal mode={modeClass(settings)} debugMode={settings.debugMode} />)}
                />
            </Group>
        </>
    );
};
