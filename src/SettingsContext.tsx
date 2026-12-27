// src/SettingsContext.tsx
import React, { createContext, useContext, useEffect, useReducer } from 'react';
import { call } from '@decky/api';
import { GameTranslatorLogic } from './Translator';
import { InputMode, CustomBinding, actionButtons, shortcutButtons, quickToggleButton } from './Input';
import type { BorderStyle, ControlKeys, TabPlace } from './StatusTab';
import { MIN_LABEL_OPACITY } from './LabelLook';
import type { LabelStyle } from './LabelLook';
import type { FontStyleOption } from './fonts';
import { logger } from './Logger';

// A style this version does not have falls back to the first one.
const knownStyle = (saved: LabelStyle, styles: LabelStyle[]) => (styles.includes(saved) ? saved : styles[0]);
const shotStyle = (saved: LabelStyle) => knownStyle(saved, ['none', 'glass', 'solid']);
const liveStyle = (saved: LabelStyle) => knownStyle(saved, ['glass', 'solid']);

// Define the settings interface
export interface Settings {
    inputLanguage: string;
    targetLanguage: string;
    inputMode: InputMode;
    enabled: boolean;
    initialized: boolean;
    holdTimeTranslate: number;
    holdTimeDismiss: number;
    confidenceThreshold: number; // New setting for confidence threshold
    rapidocrConfidence: number; // RapidOCR-specific confidence threshold (0.0-1.0)
    rapidocrBoxThresh: number; // RapidOCR box detection threshold (0.0-1.0)
    rapidocrUnclipRatio: number; // RapidOCR box expansion ratio (1.0-3.0)
    ct2Model: 'nllb' | 'sugoi';
    pauseGameOnOverlay: boolean; // Setting to control pausing game when overlay is shown
    quickToggleEnabled: boolean; // Quick toggle overlay with right button in combo modes
    pauseButton: string; // Button to pause live translation for word selection ("none", a hidraw name, or "CUSTOM_PAUSE")
    toggleLabelsButton: string; // Button to hide/show translation labels ("none", a hidraw name, or "CUSTOM_TOGGLE")
    pauseCustomBinding: CustomBinding | null; // Custom keyboard/controller binding for the pause action
    toggleCustomBinding: CustomBinding | null; // Custom keyboard/controller binding for the hide-labels action
    retryButton: string; // Button to redo the shown translation ("none", a hidraw name, or "CUSTOM_RETRY")
    retryCustomBinding: CustomBinding | null;
    useFreeProviders: boolean; // Use free providers (OCR.space + free Google Translate) - deprecated, use ocrProvider
    ocrProvider: 'rapidocr' | 'ocrspace' | 'googlecloud' | 'gemini_vision' | 'chromescreenai'; // OCR provider
    translationProvider: 'freegoogle' | 'googlecloud' | 'ct2'; // Translation provider
    googleApiKey: string; // Google Cloud Vision API key for text recognition
    geminiApiKey: string; // Gemini API key for Gemini Vision (free tier available)
    geminiModel: string; // Gemini model to use
    debugMode: boolean; // Debug mode for verbose console logging
    fontScale: number; // Overlay font scale multiplier for external monitors
    borderStyle: BorderStyle; // Line around the screen in the colour of the current state, in both modes
    tabPlace: TabPlace; // Where the status tab stands on the top edge while no text is in its way
    showButtonHints: boolean; // List the buttons that work at the moment at the bottom of the screen
    labelOpacity: number; // How solid the background of a label is, in percent
    labelStyle: LabelStyle; // What is behind a label in screenshot mode
    liveLabelStyle: LabelStyle; // The same in live mode, where the game's own text cannot be erased
    groupingPower: number; // Text grouping aggressiveness (0.25 normal - 1.0 huge)
    translatedTextAlignment: 'auto' | 'left' | 'right' | 'center' | 'justify';
    translatedTextFontFamily: string;
    translatedTextFontStyle: FontStyleOption;
    hideIdenticalTranslations: boolean;
    allowLabelGrowth: boolean;
    shorterTranslations: boolean; // Ask for another translation when one does not fit its place
    liveKeepTranslation: boolean; // Live mode: a line that grows keeps its last translation until the new one arrives
    customRecognitionSettings: boolean;
    translationCacheEnabled: boolean;
    customBinding: CustomBinding | null;
    translationMode: 'screenshot' | 'live';
    dictionaryEnabled: boolean;
    hideKofi: boolean;
    shortcutUses: number; // Translations started with the button, counted up to SHORTCUT_LEARNED
}

// After this many the menu stops telling which button to hold.
export const SHORTCUT_LEARNED = 3;

// Define action types
type SettingsAction =
    | { type: 'INITIALIZE_SETTINGS', settings: Partial<Settings> }
    | { type: 'UPDATE_SETTING', key: keyof Settings, value: any }
    | { type: 'SET_INITIALIZED', initialized: boolean };

// Define the initial state
const initialSettings: Settings = {
    inputLanguage: "",
    targetLanguage: "",
    inputMode: InputMode.L4_BUTTON,  // Matches the backend default
    enabled: true,
    initialized: false,
    holdTimeTranslate: 1000, // Default to 1 second (1000ms)
    holdTimeDismiss: 500,    // Default to 0.5 seconds (500ms)
    confidenceThreshold: 0.6, // Default confidence threshold
    rapidocrConfidence: 0.5, // Default RapidOCR confidence threshold (0.0-1.0)
    rapidocrBoxThresh: 0.5, // Default RapidOCR box detection threshold (0.0-1.0)
    rapidocrUnclipRatio: 1.6, // Default RapidOCR box expansion ratio (1.0-3.0)
    ct2Model: "nllb",
    pauseGameOnOverlay: false, // Default to not pausing game
    quickToggleEnabled: false, // Default to disabled
    pauseButton: 'none',
    toggleLabelsButton: 'none',
    pauseCustomBinding: null,
    toggleCustomBinding: null,
    retryButton: 'none',
    retryCustomBinding: null,
    useFreeProviders: true, // Default to free providers (no API key needed) - deprecated
    ocrProvider: "chromescreenai", // Default to chromescreenai (Chrome Screen AI) provider
    translationProvider: "freegoogle", // Default to free Google Translate
    googleApiKey: "", // Empty by default, only needed for Google Cloud
    geminiApiKey: "", // Empty by default, needed for Gemini Vision
    geminiModel: "gemini-3.5-flash-lite", // Default Gemini model
    debugMode: false, // Debug mode off by default
    fontScale: 1.0,
    borderStyle: 'round',
    tabPlace: 'center',
    showButtonHints: true,
    labelOpacity: 100,
    labelStyle: 'none',
    liveLabelStyle: 'glass',
    groupingPower: 0.25,
    translatedTextAlignment: 'auto',
    translatedTextFontFamily: '',
    translatedTextFontStyle: 'auto',
    hideIdenticalTranslations: false,
    allowLabelGrowth: false,
    shorterTranslations: false,
    liveKeepTranslation: false,
    customRecognitionSettings: false,
    translationCacheEnabled: true,
    customBinding: null,
    translationMode: 'screenshot',
    dictionaryEnabled: false,
    hideKofi: false,
    shortcutUses: SHORTCUT_LEARNED,
};

// Buttons the hints at the bottom of the screen show next to each action.
export const buildControlKeys = (s: Settings): ControlKeys => {
    if (!s.showButtonHints) return { toggle: [], retry: [], close: [], closeNeedsHold: false };
    const toggle = actionButtons(s.toggleLabelsButton, s.toggleCustomBinding);
    const retry = actionButtons(s.retryButton, s.retryCustomBinding);
    const quick = s.quickToggleEnabled ? quickToggleButton(s.inputMode) : null;
    // A button bound to another action never reaches the quick toggle.
    const quickWorks = quick !== null && ![...retry, ...actionButtons(s.pauseButton, null)].includes(quick);
    return {
        // The right half of the shortcut stands in for the Original button.
        toggle: quickWorks ? [quick] : toggle,
        retry,
        close: shortcutButtons(s.inputMode, s.customBinding),
        closeNeedsHold: s.holdTimeDismiss > 0,
    };
};

// Create the reducer
function settingsReducer(state: Settings, action: SettingsAction): Settings {
    switch (action.type) {
        case 'INITIALIZE_SETTINGS':
            return { ...state, ...action.settings };
        case 'UPDATE_SETTING':
            return { ...state, [action.key]: action.value };
        case 'SET_INITIALIZED':
            return { ...state, initialized: action.initialized };
        default:
            return state;
    }
}

// The menu, the settings page and the overlay each have a provider of their own, and a change in one has to reach the others.
const providers = new Set<React.Dispatch<SettingsAction>>();
// What the backend has, once it was loaded. A provider that comes later starts from here instead of applying every setting again.
let known: Settings | null = null;

// Create the context
interface SettingsContextType {
    settings: Settings;
    updateSetting: (key: keyof Settings, value: any, label?: string) => Promise<boolean>;
    initialized: boolean;
}

const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

// Create the provider component
interface SettingsProviderProps {
    children: React.ReactNode;
    logic: GameTranslatorLogic;
}

export const SettingsProvider: React.FC<SettingsProviderProps> = ({
                                                                      children,
                                                                      logic
                                                                  }) => {
    const [settings, dispatch] = useReducer(settingsReducer, known ?? initialSettings);

    // Load all settings at once
    const loadAllSettings = async () => {
        try {
            const serverSettings = await call<[], any>('get_all_settings');

            if (serverSettings) {

                // Map backend settings to frontend settings
                const mappedSettings: Partial<Settings> = {
                    inputLanguage: serverSettings.input_language,
                    targetLanguage: serverSettings.target_language,
                    inputMode: serverSettings.input_mode,
                    enabled: serverSettings.enabled,
                    holdTimeTranslate: serverSettings.hold_time_translate,
                    holdTimeDismiss: serverSettings.hold_time_dismiss,
                    confidenceThreshold: serverSettings.confidence_threshold || 0.6, // Add default if not present
                    rapidocrConfidence: serverSettings.rapidocr_confidence ?? 0.5, // RapidOCR confidence (0.0-1.0)
                    rapidocrBoxThresh: serverSettings.rapidocr_box_thresh ?? 0.5, // RapidOCR box threshold (0.0-1.0)
                    rapidocrUnclipRatio: serverSettings.rapidocr_unclip_ratio ?? 1.6, // RapidOCR unclip ratio (1.0-3.0)
                    ct2Model: serverSettings.ct2_model ?? "nllb",
                    pauseGameOnOverlay: serverSettings.pause_game_on_overlay || false, // Add default if not present
                    quickToggleEnabled: serverSettings.quick_toggle_enabled || false, // Add default if not present
                    pauseButton: serverSettings.pause_button ?? 'none',
                    toggleLabelsButton: serverSettings.toggle_labels_button ?? 'none',
                    pauseCustomBinding: serverSettings.pause_custom_binding ?? null,
                    toggleCustomBinding: serverSettings.toggle_custom_binding ?? null,
                    retryButton: serverSettings.retry_button ?? 'none',
                    retryCustomBinding: serverSettings.retry_custom_binding ?? null,
                    useFreeProviders: serverSettings.use_free_providers !== false, // Default to true (deprecated)
                    ocrProvider: serverSettings.ocr_provider || "chromescreenai", // OCR provider setting
                    translationProvider: serverSettings.translation_provider || "freegoogle", // Translation provider setting
                    googleApiKey: serverSettings.google_api_key || "", // Google API key
                    geminiApiKey: serverSettings.gemini_api_key || "", // Gemini API key
                    geminiModel: serverSettings.gemini_model || "gemini-3.5-flash-lite",
                    debugMode: serverSettings.debug_mode || false,
                    fontScale: serverSettings.font_scale ?? 1.0,
                    borderStyle: serverSettings.border_style ?? 'round',
                    tabPlace: serverSettings.tab_place ?? 'center',
                    showButtonHints: serverSettings.show_button_hints ?? true,
                    labelOpacity: Math.max(MIN_LABEL_OPACITY, serverSettings.label_opacity ?? 100),
                    labelStyle: shotStyle(serverSettings.label_style),
                    liveLabelStyle: liveStyle(serverSettings.live_label_style),
                    groupingPower: serverSettings.grouping_power ?? 0.25,
                    translatedTextAlignment: serverSettings.translated_text_alignment ?? 'auto',
                    translatedTextFontFamily: serverSettings.translated_text_font_family ?? '',
                    translatedTextFontStyle: serverSettings.translated_text_font_style ?? 'auto',
                    hideIdenticalTranslations: serverSettings.hide_identical_translations ?? false,
                    allowLabelGrowth: serverSettings.allow_label_growth ?? false,
                    shorterTranslations: serverSettings.shorter_translations ?? false,
                    liveKeepTranslation: serverSettings.live_keep_translation ?? false,
                    customRecognitionSettings: serverSettings.custom_recognition_settings ?? false,
                    translationCacheEnabled: serverSettings.translation_cache_enabled ?? true,
                    customBinding: serverSettings.custom_binding ?? null,
                    translationMode: serverSettings.translation_mode ?? 'screenshot',
                    dictionaryEnabled: serverSettings.dictionary_enabled ?? false,
                    hideKofi: serverSettings.hide_kofi ?? false,
                    shortcutUses: serverSettings.shortcut_uses ?? 0,
                };

                // Update settings in context
                dispatch({ type: 'INITIALIZE_SETTINGS', settings: mappedSettings });
                known = { ...initialSettings, ...mappedSettings, initialized: true };

                // Update logic instance with settings
                logic.setInputLanguage(serverSettings.input_language);
                logic.setTargetLanguage(serverSettings.target_language);
                logic.setInputMode(serverSettings.input_mode);
                logic.setTranslationMode(serverSettings.translation_mode ?? 'screenshot');
                logic.setEnabled(serverSettings.enabled);
                logic.setHoldTimeTranslate(serverSettings.hold_time_translate);
                logic.setHoldTimeDismiss(serverSettings.hold_time_dismiss);
                logic.setConfidenceThreshold(serverSettings.confidence_threshold || 0.6); // Set in logic
                logic.setPauseGameOnOverlay(serverSettings.pause_game_on_overlay || false); // Set pause on overlay setting
                logic.setQuickToggleEnabled(serverSettings.quick_toggle_enabled || false); // Set quick toggle setting
                logic.setPauseButton(serverSettings.pause_button ?? 'none');
                logic.setToggleLabelsButton(serverSettings.toggle_labels_button ?? 'none');
                logic.setRetryButton(serverSettings.retry_button ?? 'none');
                logger.setEnabled(serverSettings.debug_mode || false); // Set debug mode for logger

                // Set provider settings for upfront API key validation
                logic.setOcrProvider(serverSettings.ocr_provider || "chromescreenai");
                logic.setTranslationProvider(serverSettings.translation_provider || "freegoogle");
                logic.setCt2Model(serverSettings.ct2_model ?? "nllb");
                logic.setHasGoogleApiKey(!!serverSettings.google_api_key);
                logic.setHasGeminiApiKey(!!serverSettings.gemini_api_key);

                logic.setFontScale(serverSettings.font_scale ?? 1.0);
                logic.setLabelOpacity(serverSettings.label_opacity ?? 100);
                logic.setLabelStyle('screenshot', shotStyle(serverSettings.label_style));
                logic.setLabelStyle('live', liveStyle(serverSettings.live_label_style));
                logic.setBorderStyle(serverSettings.border_style ?? 'round');
                logic.setTabPlace(serverSettings.tab_place ?? 'center');
                logic.setGroupingPower(serverSettings.grouping_power ?? 0.25);
                logic.setTranslatedTextAlignment(serverSettings.translated_text_alignment ?? 'auto');
                logic.setTranslatedTextFontFamily(serverSettings.translated_text_font_family ?? '');
                logic.setTranslatedTextFontStyle(serverSettings.translated_text_font_style ?? 'auto');
                logic.setHideIdenticalTranslations(serverSettings.hide_identical_translations ?? false);
                logic.setAllowLabelGrowth(serverSettings.allow_label_growth ?? false);
                logic.setShorterTranslations(serverSettings.shorter_translations ?? false);
                logic.setLiveKeepTranslation(serverSettings.live_keep_translation ?? false);
                logic.setDictionaryEnabled(serverSettings.dictionary_enabled ?? false);
                logic.setLiveDebug(serverSettings.debug_mode || false);

                logger.info('SettingsContext', 'All settings loaded successfully');
                logger.logObject('SettingsContext', 'Settings', mappedSettings);
            } else {
                logger.error('SettingsContext', 'Failed to load settings');
            }
        } catch (error) {
            logger.error('SettingsContext', 'Error loading settings', error);
        } finally {
            dispatch({ type: 'SET_INITIALIZED', initialized: true });
        }
    };

    // Update a single setting
    const updateSetting = async (key: keyof Settings, value: any, label?: string): Promise<boolean> => {
        try {
            // Update local state
            providers.forEach(update => update({ type: 'UPDATE_SETTING', key, value }));
            if (known) known = { ...known, [key]: value };

            // Map frontend setting key to backend setting key
            const backendKeyMap: Record<keyof Settings, string> = {
                inputLanguage: 'input_language',
                targetLanguage: 'target_language',
                inputMode: 'input_mode',
                enabled: 'enabled',
                initialized: 'initialized',
                holdTimeTranslate: 'hold_time_translate',
                holdTimeDismiss: 'hold_time_dismiss',
                confidenceThreshold: 'confidence_threshold',
                rapidocrConfidence: 'rapidocr_confidence',
                rapidocrBoxThresh: 'rapidocr_box_thresh',
                rapidocrUnclipRatio: 'rapidocr_unclip_ratio',
                ct2Model: 'ct2_model',
                pauseGameOnOverlay: 'pause_game_on_overlay',
                quickToggleEnabled: 'quick_toggle_enabled',
                pauseButton: 'pause_button',
                toggleLabelsButton: 'toggle_labels_button',
                pauseCustomBinding: 'pause_custom_binding',
                toggleCustomBinding: 'toggle_custom_binding',
                retryButton: 'retry_button',
                retryCustomBinding: 'retry_custom_binding',
                useFreeProviders: 'use_free_providers',
                ocrProvider: 'ocr_provider',
                translationProvider: 'translation_provider',
                googleApiKey: 'google_api_key',
                geminiApiKey: 'gemini_api_key',
                geminiModel: 'gemini_model',
                debugMode: 'debug_mode',
                fontScale: 'font_scale',
                borderStyle: 'border_style',
                tabPlace: 'tab_place',
                showButtonHints: 'show_button_hints',
                labelOpacity: 'label_opacity',
                labelStyle: 'label_style',
                liveLabelStyle: 'live_label_style',
                groupingPower: 'grouping_power',
                translatedTextAlignment: 'translated_text_alignment',
                translatedTextFontFamily: 'translated_text_font_family',
                translatedTextFontStyle: 'translated_text_font_style',
                hideIdenticalTranslations: 'hide_identical_translations',
                allowLabelGrowth: 'allow_label_growth',
                shorterTranslations: 'shorter_translations',
                liveKeepTranslation: 'live_keep_translation',
                customRecognitionSettings: 'custom_recognition_settings',
                translationCacheEnabled: 'translation_cache_enabled',
                customBinding: 'custom_binding',
                translationMode: 'translation_mode',
                dictionaryEnabled: 'dictionary_enabled',
                hideKofi: 'hide_kofi',
                shortcutUses: 'shortcut_uses'
            };

            // Skip settings that don't need to be saved to backend
            if (key === 'initialized') return true;

            const backendKey = backendKeyMap[key];

            // Update logic based on setting type
            switch (key) {
                case 'inputLanguage':
                    logic.setInputLanguage(value);
                    break;
                case 'targetLanguage':
                    logic.setTargetLanguage(value);
                    break;
                case 'inputMode':
                    logic.setInputMode(value);
                    break;
                case 'translationMode':
                    logic.setTranslationMode(value);
                    break;
                case 'enabled':
                    logic.setEnabled(value);
                    break;
                case 'holdTimeTranslate':
                    logic.setHoldTimeTranslate(value);
                    break;
                case 'holdTimeDismiss':
                    logic.setHoldTimeDismiss(value);
                    break;
                case 'confidenceThreshold':
                    logic.setConfidenceThreshold(value);
                    break;
                case 'pauseGameOnOverlay':
                    logic.setPauseGameOnOverlay(value);
                    break;
                case 'quickToggleEnabled':
                    logic.setQuickToggleEnabled(value);
                    break;
                case 'pauseButton':
                    logic.setPauseButton(value);
                    break;
                case 'toggleLabelsButton':
                    logic.setToggleLabelsButton(value);
                    break;
                case 'retryButton':
                    logic.setRetryButton(value);
                    break;
                case 'debugMode':
                    logger.setEnabled(value);
                    logic.setLiveDebug(value);
                    break;
                case 'fontScale':
                    logic.setFontScale(value);
                    break;
                case 'labelOpacity':
                    logic.setLabelOpacity(value);
                    break;
                case 'labelStyle':
                    logic.setLabelStyle('screenshot', value);
                    break;
                case 'liveLabelStyle':
                    logic.setLabelStyle('live', value);
                    break;
                case 'borderStyle':
                    logic.setBorderStyle(value);
                    break;
                case 'tabPlace':
                    logic.setTabPlace(value);
                    break;
                case 'groupingPower':
                    logic.setGroupingPower(value);
                    break;
                case 'translatedTextAlignment':
                    logic.setTranslatedTextAlignment(value);
                    break;
                case 'translatedTextFontFamily':
                    logic.setTranslatedTextFontFamily(value);
                    break;
                case 'translatedTextFontStyle':
                    logic.setTranslatedTextFontStyle(value);
                    break;
                case 'hideIdenticalTranslations':
                    logic.setHideIdenticalTranslations(value);
                    break;
                case 'allowLabelGrowth':
                    logic.setAllowLabelGrowth(value);
                    break;
                case 'shorterTranslations':
                    logic.setShorterTranslations(value);
                    break;
                case 'liveKeepTranslation':
                    logic.setLiveKeepTranslation(value);
                    break;
                case 'dictionaryEnabled':
                    logic.setDictionaryEnabled(value);
                    break;
                case 'ocrProvider':
                    logic.setOcrProvider(value);
                    break;
                case 'translationProvider':
                    logic.setTranslationProvider(value);
                    break;
                case 'ct2Model':
                    logic.setCt2Model(value);
                    break;
                case 'googleApiKey':
                    logic.setHasGoogleApiKey(!!value);
                    break;
                case 'geminiApiKey':
                    logic.setHasGeminiApiKey(!!value);
                    break;
            }

            // Save to backend
            const result = await call<[string, any], boolean>('set_setting', backendKey, value);

            if (result) {
                // if (label) logic.notify(`${label} updated successfully`);
                return true;
            } else {
                logic.notify(`Failed to update ${label || key}`, 2000);
                return false;
            }
        } catch (error) {
            logger.error('SettingsContext', `Failed to update ${key}`, error);
            logic.notify(`Failed to update ${label || key}`, 2000);
            return false;
        }
    };

    // Initialize settings on mount
    useEffect(() => {
        providers.add(dispatch);
        if (!known) loadAllSettings();
        // There is room for one listener, so several providers still count a translation once.
        logic.setOnShortcutUsed(() => {
            if (known && known.shortcutUses < SHORTCUT_LEARNED) updateSetting('shortcutUses', known.shortcutUses + 1);
        });
        return () => { providers.delete(dispatch); };
    }, []);

    useEffect(() => {
        logic.setControlKeys(buildControlKeys(settings));
    }, [settings.inputMode, settings.customBinding, settings.quickToggleEnabled, settings.holdTimeDismiss,
        settings.toggleLabelsButton, settings.toggleCustomBinding, settings.retryButton, settings.retryCustomBinding, settings.pauseButton, settings.showButtonHints]);

    return (
        <SettingsContext.Provider value={{
            settings,
            updateSetting,
            initialized: settings.initialized
        }}>
            {children}
        </SettingsContext.Provider>
    );
};

// Create a hook for using the settings
export const useSettings = () => {
    const context = useContext(SettingsContext);
    if (!context) {
        throw new Error('useSettings must be used within a SettingsProvider');
    }
    return context;
};