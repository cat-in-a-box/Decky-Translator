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
import { call } from "@decky/api";
import { useSettings } from "../SettingsContext";
import { InputMode } from "../Input";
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

const translatedTextAlignmentOptions = [
    { label: "Left", data: 'left' },
    { label: "Right", data: 'right' },
    { label: "Center", data: 'center' },
    { label: "Stretch", data: 'justify' }
];

const fontStyleLabels: Record<string, string> = {
    normal: 'Normal',
    bold: 'Bold',
    italic: 'Italic',
    bolditalic: 'Bold Italic'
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

const AddCustomButtonModal: VFC<{
    closeModal?: () => void;
    onResult: (matchedMode: number | null, descriptor: any) => void;
}> = ({ closeModal, onResult }) => {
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
                    Hold the button (or a keyboard key/combo) you want to trigger quick translation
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

    const handleAddCustomButton = async (matchedMode: number | null, descriptor: any) => {
        if (matchedMode !== null && matchedMode !== undefined) {
            await updateSetting('customBinding', null, 'Custom binding');
            await updateSetting('inputMode', matchedMode, 'Input method');
        } else {
            const saved = await updateSetting('customBinding', descriptor, 'Custom binding');
            if (saved) await updateSetting('inputMode', InputMode.CUSTOM, 'Input method');
        }
    };

    const openAddCustomButton = () => {
        showModal(<AddCustomButtonModal onResult={handleAddCustomButton} />, window);
    };

    // The custom binding appears as the first option only while it's the active one
    const shortcutOptions = settings.inputMode === InputMode.CUSTOM
        ? [{ label: settings.customBinding?.label ?? 'Custom', data: InputMode.CUSTOM }, ...inputModeOptions]
        : inputModeOptions;

    const renderShortcutValue = () => {
        const opt = shortcutOptions.find(o => o.data === settings.inputMode);
        return (
            <span style={{ display: 'block', maxWidth: '160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {opt ? opt.label : ''}
            </span>
        );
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
                                    rgOptions={shortcutOptions}
                                    selectedOption={settings.inputMode}
                                    renderButtonValue={renderShortcutValue}
                                    onChange={(option) => updateSetting('inputMode', option.data, 'Input method')}
                                />
                            </div>
                            <DialogButton
                                onClick={openAddCustomButton}
                                style={{ minWidth: "40px", width: "40px", padding: "10px 0" }}
                            >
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
                            label="Quick toggle with Right Button"
                            description="If double buttons combination is selected, press right button to toggle overlay visibility"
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
                        description="Let translated labels grow wider if the text doesn't fit the original box"
                        onChange={(value) => {
                            updateSetting('allowLabelGrowth', value, 'Allow label growth');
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
                                        <span style={{ color: '#888' }}>Input active:</span>{' '}
                                        {inputDiagnostics.leftTouchpadTouched ? 'Yes' : 'No'}
                                    </div>

                                    <div>
                                        <span style={{ color: '#888' }}>Buttons pressed:</span>{' '}
                                        {inputDiagnostics.currentButtons && inputDiagnostics.currentButtons.length > 0
                                            ? inputDiagnostics.currentButtons.join(', ')
                                            : 'None'}
                                    </div>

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
