// src/SettingsContext.tsx
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { call } from '@decky/api';
import { GameTranslatorLogic } from './Translator';
import { InputMode } from './Input';
import { logger } from './Logger';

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
    rapidocrPersistentMode: boolean; // Keep RapidOCR worker alive between requests
    chromeScreenAiPersistentMode: boolean; // Keep Chrome Screen AI worker alive between requests
    ct2PersistentMode: boolean; // Keep CT2/NLLB worker alive between requests
    pauseGameOnOverlay: boolean; // Setting to control pausing game when overlay is shown
    quickToggleEnabled: boolean; // Quick toggle overlay with right button in combo modes
    useFreeProviders: boolean; // Use free providers (OCR.space + free Google Translate) - deprecated, use ocrProvider
    ocrProvider: 'rapidocr' | 'ocrspace' | 'googlecloud' | 'gemini_vision' | 'chromescreenai'; // OCR provider
    translationProvider: 'freegoogle' | 'googlecloud' | 'ct2'; // Translation provider
    googleApiKey: string; // Google Cloud Vision API key for text recognition
    geminiApiKey: string; // Gemini API key for Gemini Vision (free tier available)
    geminiModel: string; // Gemini model to use
    debugMode: boolean; // Debug mode for verbose console logging
    fontScale: number; // Overlay font scale multiplier for external monitors
    groupingPower: number; // Text grouping aggressiveness (0.25 normal - 1.0 huge)
    translatedTextAlignment: 'left' | 'right' | 'center' | 'justify';
    translatedTextFontFamily: string;
    translatedTextFontStyle: 'normal' | 'bold' | 'italic' | 'bolditalic';
    hideIdenticalTranslations: boolean;
    allowLabelGrowth: boolean;
    customRecognitionSettings: boolean;
    translationCacheEnabled: boolean;
}

// Define the initial state
const initialSettings: Settings = {
    inputLanguage: "",
    targetLanguage: "",
    inputMode: InputMode.L5_BUTTON,  // Default to L5 back button
    enabled: true,
    initialized: false,
    holdTimeTranslate: 1000, // Default to 1 second (1000ms)
    holdTimeDismiss: 500,    // Default to 0.5 seconds (500ms)
    confidenceThreshold: 0.6, // Default confidence threshold
    rapidocrConfidence: 0.5, // Default RapidOCR confidence threshold (0.0-1.0)
    rapidocrBoxThresh: 0.5, // Default RapidOCR box detection threshold (0.0-1.0)
    rapidocrUnclipRatio: 1.6, // Default RapidOCR box expansion ratio (1.0-3.0)
    rapidocrPersistentMode: false,
    chromeScreenAiPersistentMode: false,
    ct2PersistentMode: false,
    pauseGameOnOverlay: false, // Default to not pausing game
    quickToggleEnabled: false, // Default to disabled
    useFreeProviders: true, // Default to free providers (no API key needed) - deprecated
    ocrProvider: "chromescreenai", // Default to chromescreenai (Chrome Screen AI) provider
    translationProvider: "freegoogle", // Default to free Google Translate
    googleApiKey: "", // Empty by default, only needed for Google Cloud
    geminiApiKey: "", // Empty by default, needed for Gemini Vision
    geminiModel: "gemini-2.5-flash", // Default Gemini model
    debugMode: false, // Debug mode off by default
    fontScale: 1.0,
    groupingPower: 0.25,
    translatedTextAlignment: 'center',
    translatedTextFontFamily: '',
    translatedTextFontStyle: 'normal',
    hideIdenticalTranslations: false,
    allowLabelGrowth: false,
    customRecognitionSettings: false,
    translationCacheEnabled: true,
};

// Map frontend setting key to backend setting key (hoisted to module scope)
const BACKEND_KEY_MAP: Record<keyof Settings, string> = {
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
    rapidocrPersistentMode: 'rapidocr_persistent_mode',
    chromeScreenAiPersistentMode: 'chromescreenai_persistent_mode',
    ct2PersistentMode: 'ct2_persistent_mode',
    pauseGameOnOverlay: 'pause_game_on_overlay',
    quickToggleEnabled: 'quick_toggle_enabled',
    useFreeProviders: 'use_free_providers',
    ocrProvider: 'ocr_provider',
    translationProvider: 'translation_provider',
    googleApiKey: 'google_api_key',
    geminiApiKey: 'gemini_api_key',
    geminiModel: 'gemini_model',
    debugMode: 'debug_mode',
    fontScale: 'font_scale',
    groupingPower: 'grouping_power',
    translatedTextAlignment: 'translated_text_alignment',
    translatedTextFontFamily: 'translated_text_font_family',
    translatedTextFontStyle: 'translated_text_font_style',
    hideIdenticalTranslations: 'hide_identical_translations',
    allowLabelGrowth: 'allow_label_growth',
    customRecognitionSettings: 'custom_recognition_settings',
    translationCacheEnabled: 'translation_cache_enabled'
};

// Shared module-level store so multiple Decky React roots (QAM + global components) stay in sync
let sharedSettings: Settings = { ...initialSettings };
let settingsLoadPromise: Promise<void> | null = null;
const storeListeners = new Set<(next: Settings) => void>();

function notifyStoreListeners() {
    for (const listener of storeListeners) {
        listener(sharedSettings);
    }
}

export function resetSettingsStore(): void {
    sharedSettings = { ...initialSettings };
    settingsLoadPromise = null;
    storeListeners.clear();
}

function loadSettingsOnce(logic: GameTranslatorLogic): Promise<void> {
    if (settingsLoadPromise) return settingsLoadPromise;

    settingsLoadPromise = (async () => {
        try {
            const serverSettings = await call<[], any>('get_all_settings');

            if (serverSettings) {
                const confidenceThreshold = serverSettings.confidence_threshold ?? 0.6;
                const mappedSettings: Partial<Settings> = {
                    inputLanguage: serverSettings.input_language,
                    targetLanguage: serverSettings.target_language,
                    inputMode: serverSettings.input_mode,
                    enabled: serverSettings.enabled,
                    holdTimeTranslate: serverSettings.hold_time_translate,
                    holdTimeDismiss: serverSettings.hold_time_dismiss,
                    confidenceThreshold,
                    rapidocrConfidence: serverSettings.rapidocr_confidence ?? 0.5,
                    rapidocrBoxThresh: serverSettings.rapidocr_box_thresh ?? 0.5,
                    rapidocrUnclipRatio: serverSettings.rapidocr_unclip_ratio ?? 1.6,
                    rapidocrPersistentMode: serverSettings.rapidocr_persistent_mode ?? false,
                    chromeScreenAiPersistentMode: serverSettings.chromescreenai_persistent_mode ?? false,
                    ct2PersistentMode: serverSettings.ct2_persistent_mode ?? false,
                    pauseGameOnOverlay: serverSettings.pause_game_on_overlay ?? false,
                    quickToggleEnabled: serverSettings.quick_toggle_enabled ?? false,
                    useFreeProviders: serverSettings.use_free_providers !== false,
                    ocrProvider: serverSettings.ocr_provider || "chromescreenai",
                    translationProvider: serverSettings.translation_provider || "freegoogle",
                    googleApiKey: serverSettings.google_api_key || "",
                    geminiApiKey: serverSettings.gemini_api_key || "",
                    geminiModel: serverSettings.gemini_model || "gemini-2.5-flash",
                    debugMode: serverSettings.debug_mode ?? false,
                    fontScale: serverSettings.font_scale ?? 1.0,
                    groupingPower: serverSettings.grouping_power ?? 0.25,
                    translatedTextAlignment: serverSettings.translated_text_alignment ?? 'center',
                    translatedTextFontFamily: serverSettings.translated_text_font_family ?? '',
                    translatedTextFontStyle: serverSettings.translated_text_font_style ?? 'normal',
                    hideIdenticalTranslations: serverSettings.hide_identical_translations ?? false,
                    allowLabelGrowth: serverSettings.allow_label_growth ?? false,
                    customRecognitionSettings: serverSettings.custom_recognition_settings ?? false,
                    translationCacheEnabled: serverSettings.translation_cache_enabled ?? true,
                };

                sharedSettings = { ...sharedSettings, ...mappedSettings };

                // Sync logic instance with loaded settings (without redundant backend writes)
                logic.setInputLanguage(serverSettings.input_language);
                logic.setTargetLanguage(serverSettings.target_language);
                logic.setInputMode(serverSettings.input_mode);
                logic.setEnabled(serverSettings.enabled, false);
                logic.setHoldTimeTranslate(serverSettings.hold_time_translate);
                logic.setHoldTimeDismiss(serverSettings.hold_time_dismiss);
                logic.setConfidenceThreshold(confidenceThreshold);
                logic.setPauseGameOnOverlay(serverSettings.pause_game_on_overlay ?? false);
                logic.setQuickToggleEnabled(serverSettings.quick_toggle_enabled ?? false);
                logger.setEnabled(serverSettings.debug_mode ?? false);

                logic.setOcrProvider(serverSettings.ocr_provider || "chromescreenai");
                logic.setTranslationProvider(serverSettings.translation_provider || "freegoogle");
                logic.setHasGoogleApiKey(!!serverSettings.google_api_key);
                logic.setHasGeminiApiKey(!!serverSettings.gemini_api_key);

                logic.setFontScale(serverSettings.font_scale ?? 1.0);
                logic.setGroupingPower(serverSettings.grouping_power ?? 0.25);
                logic.setTranslatedTextAlignment(serverSettings.translated_text_alignment ?? 'center');
                logic.setTranslatedTextFontFamily(serverSettings.translated_text_font_family ?? '');
                logic.setTranslatedTextFontStyle(serverSettings.translated_text_font_style ?? 'normal');
                logic.setHideIdenticalTranslations(serverSettings.hide_identical_translations ?? false);
                logic.setAllowLabelGrowth(serverSettings.allow_label_growth ?? false);

                logger.info('SettingsContext', 'All settings loaded successfully');
                logger.logObject('SettingsContext', 'Settings', mappedSettings);
            } else {
                logger.error('SettingsContext', 'Failed to load settings');
            }
        } catch (error) {
            logger.error('SettingsContext', 'Error loading settings', error);
            settingsLoadPromise = null;
        } finally {
            sharedSettings = { ...sharedSettings, initialized: true };
            notifyStoreListeners();
        }
    })();

    return settingsLoadPromise;
}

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
    const [settings, setSettings] = useState<Settings>(() => sharedSettings);

    useEffect(() => {
        storeListeners.add(setSettings);
        // Sync if store already updated between initial render and effect
        setSettings(sharedSettings);
        loadSettingsOnce(logic);
        return () => {
            storeListeners.delete(setSettings);
        };
    }, [logic]);

    // Update a single setting
    const updateSetting = useCallback(async (key: keyof Settings, value: any, label?: string): Promise<boolean> => {
        try {
            // Update shared store and notify all mounted providers
            sharedSettings = { ...sharedSettings, [key]: value };
            notifyStoreListeners();

            // Skip settings that don't need to be saved to backend
            if (key === 'initialized') return true;

            const backendKey = BACKEND_KEY_MAP[key];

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
                case 'enabled':
                    logic.setEnabled(value, false);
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
                case 'debugMode':
                    logger.setEnabled(value);
                    break;
                case 'fontScale':
                    logic.setFontScale(value);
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
                case 'ocrProvider':
                    logic.setOcrProvider(value);
                    break;
                case 'translationProvider':
                    logic.setTranslationProvider(value);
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
    }, [logic]);

    const contextValue = useMemo<SettingsContextType>(() => ({
        settings,
        updateSetting,
        initialized: settings.initialized
    }), [settings, updateSetting]);

    return (
        <SettingsContext.Provider value={contextValue}>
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