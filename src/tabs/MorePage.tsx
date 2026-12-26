// src/tabs/MorePage.tsx - Pause, Live and debug

import { Focusable, showModal } from "@decky/ui";
import { VFC, useEffect, useState } from "react";
import { useSettings } from "../SettingsContext";
import { GameTranslatorLogic } from "../Translator";
import { ActionRow, Chevron, FOCUSABLE, Group, ModePart, ToggleRow, modeClass } from "./Rows";
import { useControllerStatus } from "./ButtonsPage";
import { FeedbackModal, useReportInfo } from "./FeedbackModal";

const BUTTONS_OF_MODE: Record<string, string> = { TOUCHPAD_COMBO: 'Left Pad + Right Pad', CUSTOM: 'Custom' };
const modeButtons = (mode: string): string => BUTTONS_OF_MODE[mode] ?? mode.replace(/_(BUTTON|COMBO)$/, '').replace('_', ' + ');

// Which input sources the backend actually opened.
const deviceRows = (status: any): [string, string][] => {
    const triton = status.triton ?? {};
    const tritonText = triton.device_paths?.length
        ? `${triton.device_paths.join(', ')}, input from ${triton.input_paths?.length ? triton.input_paths.join(', ') : 'none yet'}`
        : 'not found';
    const bindings = Object.entries(status.custom?.bindings ?? {}) as [string, string | null][];
    return [
        ['Deck hidraw', status.hidraw?.device_path ?? 'not found'],
        ['Steam Controller', tritonText],
        ['evdev gamepads', status.evdev?.devices?.length ? status.evdev.devices.join(', ') : 'none'],
        ['Custom bindings', bindings.length ? bindings.map(([t, l]) => `${t.replace('CUSTOM_', '').toLowerCase()}: ${l ?? '?'}`).join(', ') : 'none'],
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
    const state = [input.inCooldown && 'Cooldown', input.waitingForRelease && 'WaitRelease', input.overlayVisible && 'Overlay'].filter(Boolean).join(' ') || 'Ready';
    const rows: [string, string][] = [
        ...(info ? [['Version', info.version] as [string, string]] : []),
        ['Status', input.enabled ? (input.healthy ? 'Healthy' : 'Unhealthy') : 'Disabled'],
        ['Input mode', modeButtons(input.inputMode)],
        ['Shortcut held', input.leftTouchpadTouched ? 'Yes' : 'No'],
        ['Buttons pressed', input.currentButtons?.length ? input.currentButtons.join(', ') : 'None'],
        ...(controllers ? deviceRows(controllers) : []),
        ['Plugin state', state],
        ['Timings', `hold ${input.translateHoldTime} ms, dismiss ${input.dismissHoldTime} ms`],
    ];
    return (
        <Focusable className="dt-note" focusClassName="dt-focus" noFocusRing {...FOCUSABLE} style={{ fontSize: '11px', fontFamily: 'monospace', overflowWrap: 'anywhere' }}>
            {rows.map(([name, value]) => <div key={name}>{name}: <span style={{ color: '#dcdedf' }}>{value}</span></div>)}
            {input.enabled && !input.healthy && <div style={{ color: '#ff8a80', fontWeight: 700 }}>Input system is unhealthy, try turning the plugin off and on</div>}
        </Focusable>
    );
};

export const MorePage: VFC<{ logic: GameTranslatorLogic }> = ({ logic }) => {
    const { settings, updateSetting } = useSettings();
    return (
        <>
            <ModePart>
                <ToggleRow label="Pause the game" hint="Freezes it while you read. Not for streamed games" checked={settings.pauseGameOnOverlay} onChange={(value) => updateSetting('pauseGameOnOverlay', value, 'Pause game while translating')} />
                <ToggleRow label="Skip unchanged text" hint="No label when the translation is the same" checked={settings.hideIdenticalTranslations} onChange={(value) => updateSetting('hideIdenticalTranslations', value, 'Hide identical translations')} />
            </ModePart>
            <ModePart live>
                <ToggleRow label="Steady typed text" hint="The old line stays until the longer one is ready" checked={settings.liveKeepTranslation} onChange={(value) => updateSetting('liveKeepTranslation', value, 'Keep translation while text types out')} />
            </ModePart>
            <Group title="Miscellaneous">
                <ToggleRow label="Hide Ko-fi button" hint="The support button in the Quick Access menu" checked={settings.hideKofi} onChange={(value) => updateSetting('hideKofi', value, 'Hide Ko-fi button')} />
                <ToggleRow label="Debug mode" hint="Useful for bug reports" checked={settings.debugMode} onChange={(value) => updateSetting('debugMode', value, 'Debug mode')} />
                {settings.debugMode && <DebugPanel logic={logic} />}
                <ActionRow
                    label="Send feedback"
                    value={<Chevron />}
                    actionName="Open"
                    onActivate={() => showModal(<FeedbackModal mode={modeClass(settings)} debugMode={settings.debugMode} />)}
                />
            </Group>
        </>
    );
};
