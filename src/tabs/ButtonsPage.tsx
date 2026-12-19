// src/tabs/ButtonsPage.tsx - Shortcuts and how long to hold them

import { VFC, useEffect, useState } from "react";
import { call } from "@decky/api";
import { useSettings } from "../SettingsContext";
import { actionButtons, shortcutButtons } from "../Input";
import { Group, KeyCaps, KeyRow, ModePart, StepRow, ToggleRow, keyName } from "./Rows";
import { useBindings } from "./bindings";

// What the backend says about the controllers it listens to.
export const useControllerStatus = (): any => {
    const [status, setStatus] = useState<any>(null);
    useEffect(() => {
        let alive = true;
        const refresh = async () => {
            try {
                const res = await call<[], any>('get_hidraw_status');
                if (alive && res?.success) setStatus(res.status);
            } catch {
                // backend not up yet, the next tick retries
            }
        };
        refresh();
        const id = setInterval(refresh, 2000);
        return () => { alive = false; clearInterval(id); };
    }, []);
    return status;
};

const seconds = (value: number) => `${value.toFixed(1)} s`;

export const ButtonsPage: VFC = () => {
    const { settings, updateSetting } = useSettings();
    const { askMain, askSlot, clearSlot, usesPads, quick, quickClash, gated, setQuick } = useBindings();
    const status = useControllerStatus();
    // Paddles and pads only come through the Deck's own controller or a Steam Controller. Off stops the monitors, so their state says nothing then.
    const paddlesUnavailable = settings.enabled && status !== null && !status.hidraw?.device_path && !status.triton?.device_paths?.length;
    const stray = (slot: 'pause' | 'toggle' | 'retry', hint: string) => usesPads(slot) ? `${hint}. A stray touch can set it off` : hint;

    return (
        <>
            <Group>
                <KeyRow
                    label="Translate"
                    hint={paddlesUnavailable
                        ? 'No Steam Deck or Steam Controller found, so paddles and touchpads do not work here. Hold any other button or key'
                        : 'Hold to translate, hold again to close'}
                    tone={paddlesUnavailable ? 'warn' : undefined}
                    names={shortcutButtons(settings.inputMode, settings.customBinding)}
                    onActivate={askMain}
                />
                {quick !== null && (
                    <ToggleRow
                        label="Show original"
                        hint={quickClash ? `${keyName(quick)} is already used for "${quickClash}"` : `Hides the translation. ${quick === 'RIGHT_PAD_TOUCH' ? 'Touch' : 'Press'} again to bring it back`}
                        icon={<KeyCaps names={[quick]} off={!gated} />}
                        checked={gated}
                        disabled={quickClash !== undefined}
                        onChange={setQuick}
                    />
                )}
                {!gated && (
                    <KeyRow
                        label={quick === null ? 'Show original' : 'Show original with another button'}
                        hint={stray('toggle', 'Press to hide the translation, press again to bring it back')}
                        names={actionButtons(settings.toggleLabelsButton, settings.toggleCustomBinding)}
                        onActivate={() => askSlot('toggle')}
                        onClear={() => clearSlot('toggle')}
                    />
                )}
                {settings.dictionaryEnabled && (
                    <KeyRow
                        label="Pick words"
                        hint={stray('pause', 'Freezes the game, the d-pad moves over the words')}
                        names={actionButtons(settings.pauseButton, settings.pauseCustomBinding)}
                        onActivate={() => askSlot('pause')}
                        onClear={() => clearSlot('pause')}
                    />
                )}
            </Group>
            <Group title="Timing">
                <StepRow
                    label="Hold time to translate"
                    value={settings.holdTimeTranslate / 1000}
                    min={0}
                    max={3}
                    step={0.1}
                    show={seconds}
                    onChange={(value) => updateSetting('holdTimeTranslate', Math.round(value * 1000), 'Hold time')}
                />
                <StepRow
                    label="Hold time to close"
                    value={settings.holdTimeDismiss / 1000}
                    min={0}
                    max={3}
                    step={0.1}
                    show={seconds}
                    onChange={(value) => updateSetting('holdTimeDismiss', Math.round(value * 1000), 'Hold time for dismissal')}
                />
            </Group>
            <ModePart>
                <KeyRow
                    label="Retry without cache"
                    hint={stray('retry', 'Translates the same screenshot again, without saved translations')}
                    names={actionButtons(settings.retryButton, settings.retryCustomBinding)}
                    onActivate={() => askSlot('retry')}
                    onClear={() => clearSlot('retry')}
                />
            </ModePart>
        </>
    );
};
