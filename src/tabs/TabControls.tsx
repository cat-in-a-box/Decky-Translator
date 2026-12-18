// src/tabs/TabControls.tsx - Input controls, behavior settings, and debug

import {
    PanelSection,
    PanelSectionRow,
    DropdownItem,
    Dropdown,
    ToggleField,
    SliderField,
    Field,
    showModal,
    ModalRoot,
    DialogButton,
    Focusable
} from "@decky/ui";

import { VFC, useState, useEffect, useRef } from "react";
import { FaPlus, FaCheck } from "react-icons/fa";
import { call, toaster } from "@decky/api";
import { useSettings } from "../SettingsContext";
import { InputMode, CustomBinding, inputModeButtons, quickToggleButton, quickToggleLabel } from "../Input";
import { useFontOptions, isRemoteFont, loadRemoteFont } from "../fonts";

// Input mode options for dropdown
const inputModeOptions = [
    { label: "L3 (Left Stick Click)", data: InputMode.L3_BUTTON },
    { label: "L4", data: InputMode.L4_BUTTON },
    { label: "L5", data: InputMode.L5_BUTTON },
    { label: "R3 (Right Stick Click)", data: InputMode.R3_BUTTON },
    { label: "R4", data: InputMode.R4_BUTTON },
    { label: "R5", data: InputMode.R5_BUTTON },
    { label: "L3 + R3 (Both Sticks Click)", data: InputMode.L3_R3_COMBO },
    { label: "L4 + R4", data: InputMode.L4_R4_COMBO },
    { label: "L5 + R5", data: InputMode.L5_R5_COMBO },
    { label: "Both Touchpads Touch", data: InputMode.TOUCHPAD_COMBO }
];

// Buttons and pads offered for the separately-bound pick-words / hide-labels / retry actions.
const secondaryButtonOptions = [
    { label: "None", data: "none" },
    { label: "L4", data: "L4" },
    { label: "R4", data: "R4" },
    { label: "L5", data: "L5" },
    { label: "R5", data: "R5" },
    { label: "L3 (Left Stick Click)", data: "L3" },
    { label: "R3 (Right Stick Click)", data: "R3" },
    { label: "Left Touchpad Touch", data: "LEFT_PAD_TOUCH" },
    { label: "Right Touchpad Touch", data: "RIGHT_PAD_TOUCH" },
    { label: "Both Touchpads Touch", data: "BOTH_PADS" },
];

const translatedTextAlignmentOptions = [
    { label: "Auto", data: 'auto' },
    { label: "Left", data: 'left' },
    { label: "Right", data: 'right' },
    { label: "Center", data: 'center' },
    { label: "Stretch", data: 'justify' }
];

const liveLabelStyleOptions = [
    { label: "Frosted Glass", data: 'glass' },
    { label: "Solid Color", data: 'solid' }
];
// Only a screenshot stands still, so only there the original text can be erased.
const labelStyleOptions = [{ label: "No Background", data: 'none' }, ...liveLabelStyleOptions];

const fontStyleLabels: Record<string, string> = {
    normal: 'Normal',
    bold: 'Bold',
    italic: 'Italic',
    bolditalic: 'Bold Italic'
};

// Picker values that point at the slot's stored custom binding rather than a controller button.
const customSecondaryValues = ['CUSTOM_PAUSE', 'CUSTOM_TOGGLE', 'CUSTOM_RETRY'];

// Settings each separately-bound action writes to.
const secondarySlotKeys = {
    pause: { buttonKey: 'pauseButton', customKey: 'pauseCustomBinding', token: 'CUSTOM_PAUSE', label: 'Pick words button' },
    toggle: { buttonKey: 'toggleLabelsButton', customKey: 'toggleCustomBinding', token: 'CUSTOM_TOGGLE', label: 'Hide/show labels button' },
    retry: { buttonKey: 'retryButton', customKey: 'retryCustomBinding', token: 'CUSTOM_RETRY', label: 'Retry translation button' },
} as const;

// Physical tokens a secondary picker value occupies (BOTH_PADS spans both pads; custom pulls from its binding).
const secondaryTokens = (value: string, custom: CustomBinding | null): string[] => {
    if (value === 'none') return [];
    if (customSecondaryValues.includes(value)) return bindingTokens(custom);
    if (value === 'BOTH_PADS') return ['LEFT_PAD_TOUCH', 'RIGHT_PAD_TOUCH'];
    return [value];
};

// Tokens a custom binding occupies: controller names as-is, keyboard codes namespaced so they never collide with buttons.
const bindingTokens = (b: CustomBinding | null): string[] => {
    if (!b) return [];
    if (b.kind === 'tokens') return b.names ?? [];
    if (b.kind === 'evdev') return (b.codes ?? []).map(c => `kbd:${c}`);
    return [];
};

const resultTokens = (matchedMode: number | null, descriptor: any): string[] => {
    if (matchedMode !== null && matchedMode !== undefined) return inputModeButtons(matchedMode);
    if (descriptor?.kind === 'tokens') return descriptor.names ?? [];
    if (descriptor?.kind === 'evdev') return (descriptor.codes ?? []).map((c: number) => `kbd:${c}`);
    return [];
};

// Helper to get button labels for current input mode
const getInputModeButtons = (mode: string): string => {
    switch (mode) {
        case 'L3_BUTTON': return 'L3';
        case 'L4_BUTTON': return 'L4';
        case 'L5_BUTTON': return 'L5';
        case 'R3_BUTTON': return 'R3';
        case 'R4_BUTTON': return 'R4';
        case 'R5_BUTTON': return 'R5';
        case 'L3_R3_COMBO': return 'L3 + R3';
        case 'L4_R4_COMBO': return 'L4 + R4';
        case 'L5_R5_COMBO': return 'L5 + R5';
        case 'TOUCHPAD_COMBO': return 'Left Pad + Right Pad';
        case 'CUSTOM': return 'Custom';
        default: return mode;
    }
};

// Debug panel rows: which input sources the backend actually opened.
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

const AddCustomButtonModal: VFC<{
    closeModal?: () => void;
    onResult: (matchedMode: number | null, descriptor: any) => void;
    purpose?: string;
}> = ({ closeModal, onResult, purpose = 'quick translation' }) => {
    const [phase, setPhase] = useState<string>('WAITING');
    const [pressed, setPressed] = useState<string>('');
    const [progress, setProgress] = useState<number>(0);
    const [detectedLabel, setDetectedLabel] = useState<string | null>(null);
    const [success, setSuccess] = useState(false);
    const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const doneRef = useRef(false);

    const stopPolling = () => {
        if (pollRef.current) {
            clearInterval(pollRef.current);
            pollRef.current = null;
        }
    };

    const beginPolling = () => {
        stopPolling();
        pollRef.current = setInterval(async () => {
            try {
                const res = await call<[], any>('poll_calibration');
                if (!res || !res.success) return;
                setPhase(res.phase);
                setPressed(res.pressed ?? '');
                setProgress(res.progress ?? 0);
                if (res.label) setDetectedLabel(res.label);
                if (res.phase === 'DONE' && !doneRef.current) {
                    doneRef.current = true;
                    stopPolling();
                    setSuccess(true);
                    const mode = res.matched_input_mode ?? null;
                    const desc = res.descriptor ?? null;
                    // hold on the checkmark step so it's clearly visible before the modal closes
                    setTimeout(() => { onResult(mode, desc); closeModal?.(); }, 1000);
                } else if (res.phase === 'TIMEOUT' || res.phase === 'CANCELLED') {
                    stopPolling();
                }
            } catch {
            }
        }, 100);
    };

    const begin = async () => {
        doneRef.current = false;
        setDetectedLabel(null);
        setPressed('');
        setProgress(0);
        setSuccess(false);
        setPhase('WAITING');
        try {
            await call('start_calibration');
        } catch {
            setPhase('ERROR');
            return;
        }
        beginPolling();
    };

    useEffect(() => {
        begin();
        return () => {
            stopPolling();
            call('cancel_calibration').catch(() => {});
        };
    }, []);

    const phaseText = (): string => {
        switch (phase) {
            case 'WAITING': return '';
            case 'DETECTED': return '';
            case 'TIMEOUT': return 'Nothing detected. Try again.';
            case 'ERROR': return 'Calibration could not start.';
            default: return '';
        }
    };

    const finished = phase === 'TIMEOUT' || phase === 'ERROR';
    const showProgress = phase === 'WAITING' || phase === 'DETECTED';

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <div style={{ padding: '20px', minWidth: '420px' }}>
                <h2 style={{ marginTop: 0, marginBottom: '12px' }}>Add Custom Button</h2>
                <p style={{ marginBottom: '16px', color: '#aaa', fontSize: '13px' }}>
                    Hold the button or keyboard key you want to use for {purpose}
                </p>
                {phaseText() && <div style={{ marginBottom: '12px', fontSize: '15px' }}>{phaseText()}</div>}
                <div style={{ marginBottom: '12px', padding: '10px 12px', minHeight: '40px', textAlign: 'center' }}>
                    <div style={{ fontSize: '11px', marginBottom: '4px', color: '#888' }}>{success ? 'Saved' : progress >= 1 ? 'Release to save' : 'Currently pressing'}</div>
                    <div style={{ fontSize: '18px', fontFamily: 'monospace' }}>
                        {success ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '6px' }}>
                                <style>{`@keyframes dt-check-pop { 0% { transform: scale(0.2); opacity: 0 } 60% { transform: scale(1.15) } 100% { transform: scale(1); opacity: 1 } } .dt-check-pop { animation: dt-check-pop 0.3s ease-out both; }`}</style>
                                <FaCheck className="dt-check-pop" style={{ fontSize: '16px', color: '#4caf50' }} />
                                <span>{detectedLabel || ''}</span>
                            </span>
                        ) : (pressed || '-')}
                    </div>
                </div>
                <div style={{
                    height: '8px', borderRadius: '4px', marginBottom: '20px',
                    backgroundColor: 'rgba(255,255,255,0.15)', overflow: 'hidden',
                    opacity: showProgress ? 1 : 0, transition: 'opacity 0.2s ease'
                }}>
                    <div style={{
                        height: '100%', width: `${Math.round(progress * 100)}%`,
                        backgroundColor: progress >= 1 ? '#4caf50' : '#1a9fff',
                        transition: 'width 0.12s linear'
                    }} />
                </div>
                {finished && (
                    <Focusable style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
                        <DialogButton onClick={begin}>Retry</DialogButton>
                    </Focusable>
                )}
            </div>
        </ModalRoot>
    );
};

interface TabControlsProps {
    inputDiagnostics: any;
}

export const TabControls: VFC<TabControlsProps> = ({ inputDiagnostics }) => {
    const { settings, updateSetting } = useSettings();
    const { fontOptions, fontDescription, preloadWebFonts, unavailableDyslexiaFonts } = useFontOptions(
        settings.translatedTextFontFamily,
        settings.targetLanguage,
        () => updateSetting('translatedTextFontFamily', '', 'Text font'),
    );
    const [fontDropdownKey, setFontDropdownKey] = useState(0);
    const [hidrawStatus, setHidrawStatus] = useState<any>(null);

    useEffect(() => {
        let alive = true;
        const refresh = async () => {
            try {
                const res = await call<[], any>('get_hidraw_status');
                if (alive && res?.success) setHidrawStatus(res.status);
            } catch {
                // backend not up yet, the next tick retries
            }
        };
        refresh();
        const id = setInterval(refresh, 2000);
        return () => { alive = false; clearInterval(id); };
    }, []);
    // Paddles and pads only come through the Deck's own controller or a Steam Controller; Off stops the monitors, so their state says nothing then.
    const paddlesUnavailable = settings.enabled && hidrawStatus !== null && !hidrawStatus.hidraw?.device_path && !hidrawStatus.triton?.device_paths?.length;

    // Every slot's occupied tokens (controller names or kbd:codes), so each picker can hide what the others use.
    const mainTokens = settings.inputMode === InputMode.CUSTOM
        ? bindingTokens(settings.customBinding)
        : inputModeButtons(settings.inputMode);
    // A Pick Words binding left over while the dictionary is hidden must not block buttons the user can see.
    const pauseTokens = settings.dictionaryEnabled ? secondaryTokens(settings.pauseButton, settings.pauseCustomBinding) : [];
    const toggleTokens = secondaryTokens(settings.toggleLabelsButton, settings.toggleCustomBinding);
    const retryTokens = secondaryTokens(settings.retryButton, settings.retryCustomBinding);
    const secondarySlots = [
        { name: 'Pick Words', tokens: pauseTokens },
        { name: 'Hide / Show Labels', tokens: toggleTokens },
        { name: 'Retry Translation', tokens: retryTokens },
    ];

    // Each half of a combo arrives as its own press event, so any shared button would fire both actions.
    const sharesButton = (a: string[], b: string[]) =>
        a.length > 0 && a.some(t => b.includes(t));

    // The right half of a combo can't both toggle the overlay and fire a separately-bound action.
    const quickToggleRight = quickToggleButton(settings.inputMode);
    const quickToggleClash = quickToggleRight === null ? null : ([
        { name: 'Pick Words', value: settings.pauseButton },
        { name: 'Hide / Show Labels', value: settings.toggleLabelsButton },
        { name: 'Retry Translation', value: settings.retryButton },
    ].find(s => secondaryTokens(s.value, null).includes(quickToggleRight)) ?? null);

    const handleAddCustomButton = async (matchedMode: number | null, descriptor: any) => {
        // The dropdown hides conflicts, but calibration bypasses it -- reject a detected button/key already bound elsewhere.
        const rt = resultTokens(matchedMode, descriptor);
        const clash = secondarySlots.find(s => sharesButton(rt, s.tokens));
        if (clash) {
            toaster.toast({ title: 'Button already in use', body: `That button or key is assigned to ${clash.name}. Clear it there first.`, duration: 3000 });
            return;
        }
        if (matchedMode !== null && matchedMode !== undefined) {
            await updateSetting('customBinding', null, 'Custom binding');
            await updateSetting('inputMode', matchedMode, 'Input method');
        } else {
            const saved = await updateSetting('customBinding', descriptor, 'Custom binding');
            if (saved) await updateSetting('inputMode', InputMode.CUSTOM, 'Input method');
        }
    };

    // Secondary actions take a single controller button (stored by name) or a keyboard key (stored as a custom binding).
    const handleAddCustomSecondary = async (slot: keyof typeof secondarySlotKeys, matchedMode: number | null, descriptor: any) => {
        const { buttonKey, customKey, token, label } = secondarySlotKeys[slot];

        let button: string | null = null;
        let custom: any = null;
        if (matchedMode !== null && matchedMode !== undefined) {
            const b = inputModeButtons(matchedMode);
            if (b.length === 1) button = b[0];
        } else if (descriptor?.kind === 'tokens') {
            if ((descriptor.names ?? []).length === 1) button = descriptor.names[0];
        } else if (descriptor?.kind === 'evdev') {
            custom = descriptor;
        }
        if (!button && !custom) {
            toaster.toast({ title: 'Use a single button or key', body: 'Bind one controller button or a keyboard key here. Button combos are for the main shortcut.', duration: 3500 });
            return;
        }
        // Face buttons and the d-pad drive the highlight inside Pick Words, so they can't also open it.
        if (slot === 'pause' && button && /^(A|B|X|Y|DPAD_UP|DPAD_DOWN|DPAD_LEFT|DPAD_RIGHT)$/.test(button)) {
            toaster.toast({ title: 'Pick a different button', body: 'A, B, X, Y and the d-pad are used for navigation while picking words. Use a back paddle or stick click.', duration: 3500 });
            return;
        }

        const mine = button ? [button] : bindingTokens(custom);
        const otherSlots = { pause: [toggleTokens, retryTokens], toggle: [pauseTokens, retryTokens], retry: [pauseTokens, toggleTokens] }[slot];
        if (sharesButton(mine, mainTokens) || otherSlots.some(t => sharesButton(mine, t))) {
            toaster.toast({ title: 'Button already in use', body: 'That button or key is assigned to another action. Clear it there first.', duration: 3000 });
            return;
        }

        if (button) {
            await updateSetting(customKey, null, 'Custom binding');
            await updateSetting(buttonKey, button, label);
        } else {
            // Set the button token only if the binding saved, so a failed write can't leave a dead CUSTOM_* with no descriptor.
            const saved = await updateSetting(customKey, custom, 'Custom binding');
            if (saved) await updateSetting(buttonKey, token, label);
        }
    };

    const openAddCustomButton = () => showModal(<AddCustomButtonModal purpose="quick translation" onResult={handleAddCustomButton} />, window);
    const openAddPauseButton = () => showModal(<AddCustomButtonModal purpose="pick words" onResult={(m, d) => handleAddCustomSecondary('pause', m, d)} />, window);
    const openAddToggleButton = () => showModal(<AddCustomButtonModal purpose="hide / show labels" onResult={(m, d) => handleAddCustomSecondary('toggle', m, d)} />, window);
    const openAddRetryButton = () => showModal(<AddCustomButtonModal purpose="retry translation" onResult={(m, d) => handleAddCustomSecondary('retry', m, d)} />, window);

    // The custom binding appears as the first option only while it's the active one
    const shortcutOptions = settings.inputMode === InputMode.CUSTOM
        ? [{ label: settings.customBinding?.label ?? 'Custom', data: InputMode.CUSTOM }, ...inputModeOptions]
        : inputModeOptions;

    const shortcutOptionsFiltered = shortcutOptions.filter(o =>
        o.data === settings.inputMode ||
        !secondarySlots.some(s => sharesButton(inputModeButtons(o.data), s.tokens))
    );

    // Secondary options: base six + the current value if it's custom or a non-standard button, minus anything sharing a button with the other slots.
    const buildSecondaryOptions = (value: string, custom: CustomBinding | null, others: string[][]) => {
        let opts: Array<{ label: any; data: string }> = [...secondaryButtonOptions];
        if (value !== 'none' && !secondaryButtonOptions.some(o => o.data === value)) {
            const lbl = customSecondaryValues.includes(value) ? (custom?.label ?? 'Custom') : value;
            opts = [{ label: lbl, data: value }, ...opts];
        }
        return opts.filter(o => {
            if (o.data === 'none' || o.data === value) return true;
            const t = secondaryTokens(o.data, null);
            return !others.some(other => sharesButton(t, other));
        });
    };
    const pauseOptions = buildSecondaryOptions(settings.pauseButton, settings.pauseCustomBinding, [mainTokens, toggleTokens, retryTokens]);
    const toggleOptions = buildSecondaryOptions(settings.toggleLabelsButton, settings.toggleCustomBinding, [mainTokens, pauseTokens, retryTokens]);
    const retryOptions = buildSecondaryOptions(settings.retryButton, settings.retryCustomBinding, [mainTokens, pauseTokens, toggleTokens]);

    const renderPickerValue = (label: string) => (
        <span style={{ display: 'block', maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {label}
        </span>
    );
    const renderShortcutValue = () => {
        const opt = shortcutOptions.find(o => o.data === settings.inputMode);
        return renderPickerValue(opt ? String(opt.label) : '');
    };
    const renderSecondaryValue = (value: string, custom: CustomBinding | null) => {
        let label = value;
        if (value === 'none') label = 'None';
        else if (customSecondaryValues.includes(value)) label = custom?.label ?? 'Custom';
        else label = String(secondaryButtonOptions.find(o => o.data === value)?.label ?? value);
        return renderPickerValue(label);
    };

    return (
        <div>
            <PanelSection title="Control">
                <PanelSectionRow>
                    <Field
                        label="Quick Translation Shortcut"
                        description="Buttons to hold for quick translation"
                        childrenLayout="below"
                        focusable={false}
                    >
                        <Focusable style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <Dropdown
                                    rgOptions={shortcutOptionsFiltered}
                                    selectedOption={settings.inputMode}
                                    renderButtonValue={renderShortcutValue}
                                    onChange={(option) => {
                                        updateSetting('inputMode', option.data, 'Input method');
                                        if (option.data !== InputMode.CUSTOM && settings.customBinding) updateSetting('customBinding', null, 'Custom binding');
                                    }}
                                />
                            </div>
                            <DialogButton
                                onClick={openAddCustomButton}
                                style={{ minWidth: "40px", width: "40px", padding: "10px 0" }}
                            >
                                <FaPlus />
                            </DialogButton>
                        </Focusable>
                        {paddlesUnavailable && (
                            <div style={{ marginTop: '6px', fontSize: '11px', color: '#f2c94c' }}>
                                No Steam Deck or Steam Controller detected. L4, L5, R4, R5 and touchpad shortcuts will not work here; use L3, R3 or add a custom button with +.
                            </div>
                        )}
                    </Field>
                </PanelSectionRow>

                {settings.dictionaryEnabled && (
                <PanelSectionRow>
                    <Field
                        label="Pick Words"
                        description="Freezes the game and lets you move a highlight with the d-pad to save words from the translated text. Works in both modes. Use a back paddle, or press + to bind any button or keyboard key. Touchpad touches can misfire if you touch the pads in-game. Buttons used by another action are hidden."
                        childrenLayout="below"
                        focusable={false}
                    >
                        <Focusable style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <Dropdown
                                    rgOptions={pauseOptions}
                                    selectedOption={settings.pauseButton}
                                    renderButtonValue={() => renderSecondaryValue(settings.pauseButton, settings.pauseCustomBinding)}
                                    onChange={(option) => {
                                        updateSetting('pauseButton', option.data, 'Pick words button');
                                        if (option.data !== 'CUSTOM_PAUSE' && settings.pauseCustomBinding) updateSetting('pauseCustomBinding', null, 'Custom binding');
                                    }}
                                />
                            </div>
                            <DialogButton onClick={openAddPauseButton} style={{ minWidth: "40px", width: "40px", padding: "10px 0" }}>
                                <FaPlus />
                            </DialogButton>
                        </Focusable>
                    </Field>
                </PanelSectionRow>
                )}

                <PanelSectionRow>
                    <Field
                        label="Hide / Show Labels"
                        description="Toggles the translation labels on or off while the overlay is up. Hold the button to peek at the original. Press + to bind any button or keyboard key. Touchpad touches can misfire if you touch the pads in-game. Buttons used by another action are hidden."
                        childrenLayout="below"
                        focusable={false}
                    >
                        <Focusable style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <Dropdown
                                    rgOptions={toggleOptions}
                                    selectedOption={settings.toggleLabelsButton}
                                    renderButtonValue={() => renderSecondaryValue(settings.toggleLabelsButton, settings.toggleCustomBinding)}
                                    onChange={(option) => {
                                        updateSetting('toggleLabelsButton', option.data, 'Hide/show labels button');
                                        if (option.data !== 'CUSTOM_TOGGLE' && settings.toggleCustomBinding) updateSetting('toggleCustomBinding', null, 'Custom binding');
                                    }}
                                />
                            </div>
                            <DialogButton onClick={openAddToggleButton} style={{ minWidth: "40px", width: "40px", padding: "10px 0" }}>
                                <FaPlus />
                            </DialogButton>
                        </Focusable>
                    </Field>
                </PanelSectionRow>

                <PanelSectionRow>
                    <Field
                        label="Retry Translation"
                        description="Translates the current screenshot again while the overlay is up, ignoring any cached translation for it. Screenshot mode only. Press + to bind any button or keyboard key. Touchpad touches can misfire if you touch the pads in-game. Buttons used by another action are hidden."
                        childrenLayout="below"
                        focusable={false}
                    >
                        <Focusable style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <Dropdown
                                    rgOptions={retryOptions}
                                    selectedOption={settings.retryButton}
                                    renderButtonValue={() => renderSecondaryValue(settings.retryButton, settings.retryCustomBinding)}
                                    onChange={(option) => {
                                        updateSetting('retryButton', option.data, 'Retry translation button');
                                        if (option.data !== 'CUSTOM_RETRY' && settings.retryCustomBinding) updateSetting('retryCustomBinding', null, 'Custom binding');
                                    }}
                                />
                            </div>
                            <DialogButton onClick={openAddRetryButton} style={{ minWidth: "40px", width: "40px", padding: "10px 0" }}>
                                <FaPlus />
                            </DialogButton>
                        </Focusable>
                    </Field>
                </PanelSectionRow>

                <PanelSectionRow>
                    <SliderField
                        value={settings.holdTimeTranslate / 1000}
                        max={3}
                        min={0}
                        step={0.1}
                        label="Hold Time to Start"
                        description="Seconds to hold button(s) to translate"
                        showValue={true}
                        valueSuffix="s"
                        onChange={(value) => {
                            const milliseconds = Math.round(value * 1000);
                            updateSetting('holdTimeTranslate', milliseconds, 'Hold time');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <SliderField
                        value={settings.holdTimeDismiss / 1000}
                        max={3}
                        min={0}
                        step={0.1}
                        label="Hold Time to Dismiss"
                        description="Seconds to hold button(s) to dismiss overlay"
                        showValue={true}
                        valueSuffix="s"
                        onChange={(value) => {
                            const milliseconds = Math.round(value * 1000);
                            updateSetting('holdTimeDismiss', milliseconds, 'Hold time for dismissal');
                        }}
                    />
                </PanelSectionRow>


                {/* Quick toggle option - only show for combo modes */}
                {(settings.inputMode === InputMode.L4_R4_COMBO ||
                    settings.inputMode === InputMode.L5_R5_COMBO ||
                    settings.inputMode === InputMode.L3_R3_COMBO ||
                    settings.inputMode === InputMode.TOUCHPAD_COMBO) && (
                    <PanelSectionRow>
                        <ToggleField
                            checked={settings.quickToggleEnabled}
                            disabled={quickToggleClash !== null}
                            label="Quick toggle with Right Button"
                            description={quickToggleClash
                                ? `Unavailable: ${quickToggleLabel(settings.inputMode)} is assigned to ${quickToggleClash.name}`
                                : "If double buttons combination is selected, press right button to toggle overlay visibility, or hold it to peek at the original"}
                            onChange={(value) => {
                                updateSetting('quickToggleEnabled', value, 'Quick toggle');
                            }}
                        />
                    </PanelSectionRow>
                )}

            </PanelSection>

            <PanelSection title="Display">
                <PanelSectionRow>
                    <SliderField
                        value={settings.fontScale}
                        max={3}
                        min={1}
                        step={0.1}
                        label="Font Scaling"
                        description="Increase if translated text is too small. Can be useful for large external monitors"
                        showValue={true}
                        valueSuffix="x"
                        onChange={(value) => {
                            const rounded = Math.round(value * 10) / 10;
                            updateSetting('fontScale', rounded, 'Font scale');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <DropdownItem
                        layout="below"
                        label="Label Background in Screenshot Mode"
                        description="What is behind translated text over a picture. On an even background a label always takes the color of that background"
                        rgOptions={labelStyleOptions}
                        selectedOption={settings.labelStyle}
                        onChange={(option) => updateSetting('labelStyle', option.data, 'Label background')}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <DropdownItem
                        layout="below"
                        label="Label Background in Live Mode"
                        description="Frosted glass shows the blurred game behind the text"
                        rgOptions={liveLabelStyleOptions}
                        selectedOption={settings.liveLabelStyle}
                        onChange={(option) => updateSetting('liveLabelStyle', option.data, 'Live label background')}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <SliderField
                        value={settings.labelOpacity}
                        max={100}
                        min={20}
                        step={10}
                        label="Label Background Opacity"
                        description="Lower it to let the game show through behind translated text. The text itself stays solid"
                        showValue={true}
                        valueSuffix="%"
                        onChange={(value) => {
                            updateSetting('labelOpacity', Math.round(value), 'Label opacity');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <SliderField
                        value={settings.groupingPower}
                        min={0.25}
                        max={1.0}
                        step={0.25}
                        notchCount={4}
                        notchTicksVisible={true}
                        label="Text Blocks Grouping"
                        description={
                            settings.groupingPower <= 0.25 ? "Normal - Keeps text blocks separated" :
                            settings.groupingPower <= 0.5 ? "Increased - Merges text blocks" :
                            settings.groupingPower <= 0.75 ? "Large - Merges distant text blocks" :
                            "Huge - Merges very distant text blocks"
                        }
                        onChange={(value) => {
                            updateSetting('groupingPower', value, 'Text grouping');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <DropdownItem
                        layout="below"
                        label="Translated Text Alignment"
                        description="Choose alignment for translated text labels"
                        rgOptions={translatedTextAlignmentOptions}
                        selectedOption={settings.translatedTextAlignment}
                        onChange={(option) => updateSetting('translatedTextAlignment', option.data, 'Text alignment')}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <DropdownItem
                        key={fontDropdownKey}
                        layout="below"
                        label="Translated Text Font"
                        description={fontDescription}
                        rgOptions={fontOptions}
                        selectedOption={settings.translatedTextFontFamily}
                        onMenuWillOpen={(showMenu) => {
                            preloadWebFonts();
                            showMenu();
                        }}
                        onChange={(option) => {
                            const fontName = option.data;
                            if (fontName && unavailableDyslexiaFonts.has(fontName)) {
                                setFontDropdownKey(k => k + 1);
                                return;
                            }
                            if (fontName && isRemoteFont(fontName)) {
                                const previousFont = settings.translatedTextFontFamily;
                                updateSetting('translatedTextFontFamily', fontName, 'Text font');
                                loadRemoteFont(fontName).then((ok) => {
                                    if (!ok) {
                                        updateSetting('translatedTextFontFamily', previousFont, 'Text font');
                                    }
                                });
                            } else {
                                updateSetting('translatedTextFontFamily', fontName, 'Text font');
                            }
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <DropdownItem
                        layout="below"
                        label="Translated Text Style"
                        description="Font weight and style for translated text"
                        rgOptions={[
                            { label: <span>Normal</span>, data: "normal" },
                            { label: <span style={{ fontWeight: 'bold' }}>Bold</span>, data: "bold" },
                            { label: <span style={{ fontStyle: 'italic' }}>Italic</span>, data: "italic" },
                            { label: <span style={{ fontWeight: 'bold', fontStyle: 'italic' }}>Bold Italic</span>, data: "bolditalic" }
                        ]}
                        selectedOption={settings.translatedTextFontStyle}
                        renderButtonValue={() => fontStyleLabels[settings.translatedTextFontStyle] || 'Normal'}
                        onChange={(option) => updateSetting('translatedTextFontStyle', option.data, 'Text style')}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <ToggleField
                        checked={settings.hideIdenticalTranslations}
                        label="Hide Identical Translations"
                        description="Don't display if translation is the same as original word/sentence"
                        onChange={(value) => {
                            updateSetting('hideIdenticalTranslations', value, 'Hide identical translations');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <ToggleField
                        checked={settings.allowLabelGrowth}
                        label="Allow Labels to Expand"
                        description="Off: a label grows only as far as the background under its text goes, so it stays inside its bubble, button or panel. On: it may take any free room around it"
                        onChange={(value) => {
                            updateSetting('allowLabelGrowth', value, 'Allow label growth');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <ToggleField
                        checked={settings.showStatusBorder}
                        label="Show Colored Border"
                        description="Frames the translated screenshot in the color of its current state. When off, only the tab at the top of the screen is colored"
                        onChange={(value) => {
                            updateSetting('showStatusBorder', value, 'Colored border');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <ToggleField
                        checked={settings.showButtonHints}
                        label="Show Button Hints"
                        description="Lists the buttons that work at the moment on the bottom edge of the screen, in both modes"
                        onChange={(value) => {
                            updateSetting('showButtonHints', value, 'Button hints');
                        }}
                    />
                </PanelSectionRow>
            </PanelSection>

            <PanelSection title="Behavior">
                <PanelSectionRow>
                    <ToggleField
                        checked={settings.pauseGameOnOverlay}
                        label="Pause Game While Translating"
                        description={<>Pauses the active game and allows you to read the text more thoughtfully. The game is resumed when overlay is dismissed.<br /><br />Doesn't work well with game streaming (moonlight, geforce now, remote play, etc)</>}
                        onChange={(value) => {
                            updateSetting('pauseGameOnOverlay', value, 'Pause game while translating');
                        }}
                    />
                </PanelSectionRow>

                <PanelSectionRow>
                    <ToggleField
                        checked={settings.liveKeepTranslation}
                        label="Keep Translation While Text Types Out"
                        description="Live mode: a line that is still being typed keeps its last translation until the longer one is ready, instead of showing the placeholder"
                        onChange={(value) => {
                            updateSetting('liveKeepTranslation', value, 'Keep translation while text types out');
                        }}
                    />
                </PanelSectionRow>
            </PanelSection>

            <PanelSection title="Miscellaneous">
                <PanelSectionRow>
                    <ToggleField
                        label="Debug Mode"
                        description="Enable verbose console logging and diagnostics panel"
                        checked={settings.debugMode}
                        onChange={(value) => updateSetting('debugMode', value, 'Debug mode')}
                    />
                </PanelSectionRow>

                {/* Show diagnostics when debug mode is on */}
                {settings.debugMode && inputDiagnostics && (
                    <PanelSectionRow>
                        <Field
                            focusable={true}
                            childrenContainerWidth="max"
                        >
                            <div className="dt-debug-panel" style={{
                                backgroundColor: 'rgba(0,0,0,0.4)',
                                padding: '12px',
                                borderRadius: '6px',
                                fontSize: '11px',
                                fontFamily: 'monospace',
                                border: '1px solid rgba(255,255,255,0.1)'
                            }}>
                                <div style={{ display: 'grid', gap: '3px' }}>
                                    <div>
                                        <span style={{ color: '#888' }}>Status:</span>{' '}
                                        {inputDiagnostics.enabled ?
                                            (inputDiagnostics.healthy ? 'Healthy' : 'Unhealthy') :
                                            'Disabled'
                                        }
                                    </div>

                                    <div>
                                        <span style={{ color: '#888' }}>Input mode:</span>{' '}
                                        {getInputModeButtons(inputDiagnostics.inputMode)}
                                    </div>

                                    <div>
                                        <span style={{ color: '#888' }}>Shortcut held:</span>{' '}
                                        {inputDiagnostics.leftTouchpadTouched ? 'Yes' : 'No'}
                                    </div>

                                    <div>
                                        <span style={{ color: '#888' }}>Buttons pressed:</span>{' '}
                                        {inputDiagnostics.currentButtons && inputDiagnostics.currentButtons.length > 0
                                            ? inputDiagnostics.currentButtons.join(', ')
                                            : 'None'}
                                    </div>

                                    {hidrawStatus && deviceRows(hidrawStatus).map(([name, value]) => (
                                        <div key={name}>
                                            <span style={{ color: '#888' }}>{name}:</span>{' '}
                                            {value}
                                        </div>
                                    ))}

                                    <div>
                                        <span style={{ color: '#888' }}>Plugin State:</span>{' '}
                                        {!inputDiagnostics.inCooldown && !inputDiagnostics.waitingForRelease && !inputDiagnostics.overlayVisible ? 'Ready' : ''}
                                        {inputDiagnostics.inCooldown ? 'Cooldown ' : ''}
                                        {inputDiagnostics.waitingForRelease ? 'WaitRelease ' : ''}
                                        {inputDiagnostics.overlayVisible ? 'Overlay ' : ''}
                                    </div>

                                    <div>
                                        <span style={{ color: '#888' }}>Timings:</span>{' '}
                                        Hold:{inputDiagnostics.translateHoldTime}ms{' '}
                                        Dismiss:{inputDiagnostics.dismissHoldTime}ms
                                    </div>
                                </div>

                                {!inputDiagnostics.healthy && inputDiagnostics.enabled && (
                                    <div style={{
                                        color: '#ff6b6b',
                                        fontWeight: 'bold',
                                        marginTop: '8px',
                                        padding: '6px',
                                        backgroundColor: 'rgba(255, 107, 107, 0.1)',
                                        borderRadius: '4px',
                                        fontSize: '11px'
                                    }}>
                                        Input system is unhealthy - try toggling the plugin off/on
                                    </div>
                                )}
                            </div>
                        </Field>
                    </PanelSectionRow>
                )}
            </PanelSection>
        </div>
    );
};
