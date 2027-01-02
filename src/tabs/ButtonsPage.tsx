// src/tabs/ButtonsPage.tsx - Shortcuts and how long to hold them

import { VFC, useEffect, useState } from "react";
import { call } from "@decky/api";
import { useSettings } from "../SettingsContext";
import { actionButtons, shortcutButtons } from "../Input";
import { Group, KeyCaps, KeyRow, ModePart, StepRow, ToggleRow, keyName } from "./Rows";
import { useBindings } from "./bindings";
import { t } from "../i18n";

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

const seconds = (value: number) => t('buttons.seconds', { val: value.toFixed(1) });

export const ButtonsPage: VFC = () => {
    const { settings, updateSetting } = useSettings();
    const { askMain, askSlot, clearSlot, usesPads, quick, quickClash, gated, setQuick } = useBindings();
    const status = useControllerStatus();
    // Paddles and pads only come through the Deck's own controller or a Steam Controller. Off stops the monitors, so their state says nothing then.
    const paddlesUnavailable = settings.enabled && status !== null && !status.hidraw?.device_path && !status.triton?.device_paths?.length;
    const stray = (slot: 'pause' | 'toggle' | 'retry', hint: string) => usesPads(slot) ? t('buttons.strayTouch', { hint }) : hint;

    return (
        <>
            <Group>
                <KeyRow
                    label={t('buttons.translate')}
                    hint={paddlesUnavailable
                        ? t('buttons.paddlesUnavailable')
                        : t('buttons.holdToTranslate')}
                    tone={paddlesUnavailable ? 'warn' : undefined}
                    names={shortcutButtons(settings.inputMode, settings.customBinding)}
                    onActivate={askMain}
                />
                {quick !== null && (
                    <ToggleRow
                        label={t('buttons.showOriginal')}
                        hint={quickClash ? t('buttons.alreadyUsed', { key: keyName(quick), action: quickClash }) : (quick === 'RIGHT_PAD_TOUCH' ? t('buttons.quickHintTouch') : t('buttons.quickHintPress'))}
                        icon={<KeyCaps names={[quick]} off={!gated} />}
                        checked={gated}
                        disabled={quickClash !== undefined}
                        onChange={setQuick}
                    />
                )}
                {!gated && (
                    <KeyRow
                        label={quick === null ? t('buttons.showOriginal') : t('buttons.showOriginalOther')}
                        hint={stray('toggle', t('buttons.toggleHint'))}
                        names={actionButtons(settings.toggleLabelsButton, settings.toggleCustomBinding)}
                        onActivate={() => askSlot('toggle')}
                        onClear={() => clearSlot('toggle')}
                    />
                )}
                {settings.dictionaryEnabled && (
                    <KeyRow
                        label={t('buttons.pickWords')}
                        hint={stray('pause', t('buttons.pickWordsHint'))}
                        names={actionButtons(settings.pauseButton, settings.pauseCustomBinding)}
                        onActivate={() => askSlot('pause')}
                        onClear={() => clearSlot('pause')}
                    />
                )}
            </Group>
            <Group title={t('buttons.timing')}>
                <StepRow
                    label={t('buttons.holdTranslate')}
                    value={settings.holdTimeTranslate / 1000}
                    min={0}
                    max={3}
                    step={0.1}
                    show={seconds}
                    onChange={(value) => updateSetting('holdTimeTranslate', Math.round(value * 1000), 'Hold time')}
                />
                <StepRow
                    label={t('buttons.holdClose')}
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
                    label={t('buttons.retryNoCache')}
                    hint={stray('retry', t('buttons.retryHint'))}
                    names={actionButtons(settings.retryButton, settings.retryCustomBinding)}
                    onActivate={() => askSlot('retry')}
                    onClear={() => clearSlot('retry')}
                />
            </ModePart>
        </>
    );
};
