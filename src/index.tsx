// index.tsx - Main plugin entry point

import {
    definePlugin,
    routerHook,
    call
} from "@decky/api";

import {
    PanelSection,
    PanelSectionRow,
    Router,
    staticClasses
} from "@decky/ui";

import {
    VFC,
    useState,
    useEffect
} from "react";

import { BsTranslate } from "react-icons/bs";
import { ImageState, ImageOverlay } from "./Overlay";
import { GameTranslatorLogic } from "./Translator";
import { cleanupAllFontDOM } from "./fonts";
import { SettingsProvider, useSettings } from "./SettingsContext";
import { SETTINGS_ROUTE, SettingsPage, TabMain } from "./tabs";
import { t } from "./i18n";

// Main plugin component
const GameTranslator: VFC<{ logic: GameTranslatorLogic }> = ({ logic }) => {
    const { settings, initialized } = useSettings();
    const [overlayVisible, setOverlayVisible] = useState<boolean>(logic.isOverlayVisible());

    useEffect(() => {
        // Don't poll overlay state if plugin is disabled
        if (!settings.enabled) {
            setOverlayVisible(false);
            return;
        }

        const checkOverlayState = () => {
            setOverlayVisible(logic.isOverlayVisible());
        };

        checkOverlayState();
        const intervalId = setInterval(checkOverlayState, 500);

        return () => {
            clearInterval(intervalId);
        };
    }, [logic, settings.enabled]);

    // Show loading state if not initialized
    if (!initialized) {
        return (
            <PanelSection>
                <PanelSectionRow>
                    <div>{t('common.loading')}</div>
                </PanelSectionRow>
            </PanelSection>
        );
    }

    return <TabMain logic={logic} overlayVisible={overlayVisible} />;
};

// Main App wrapped with Settings provider
const TranslatorApp: VFC<{ logic: GameTranslatorLogic }> = ({ logic }) => {
    return (
        <SettingsProvider logic={logic}>
            <GameTranslator logic={logic}/>
        </SettingsProvider>
    );
};

// Export the plugin
export default definePlugin(() => {
    // Create image state to manage the overlay
    const imageState = new ImageState();

    // Create logic instance
    const logic = new GameTranslatorLogic(imageState);

    // Add image overlay as a global component. Its settings provider loads the settings without the menu ever being opened.
    routerHook.addGlobalComponent("ImageOverlay", () => (
        <SettingsProvider logic={logic}>
        <ImageOverlay
            state={imageState}
            onDismiss={logic.dismiss}
            onAddToDictionary={async (region, pick) => {
                try {
                    const app = Router.MainRunningApp;
                    const res: any = await call('add_dictionary_entry',
                        logic.getInputLanguage(), logic.getTargetLanguage(),
                        pick ? pick.word : region.text,
                        pick ? pick.translation : (region.translatedText || region.text),
                        logic.getProviderId(!!pick), "",
                        pick ? region.text : "",
                        Number(app?.appid) || 0, app?.display_name || "");
                    return !!res?.success;
                } catch {
                    return false;
                }
            }}
            onRemoveFromDictionary={async (region, word) => {
                try {
                    const res: any = await call('remove_dictionary_entry', logic.getInputLanguage(), logic.getTargetLanguage(), word ?? region.text);
                    return !!res?.success;
                } catch {
                    return false;
                }
            }}
            onGetSavedFlags={async (regions) => {
                try {
                    return await call('which_in_dictionary', logic.getInputLanguage(), logic.getTargetLanguage(), regions.map(r => r.text)) as boolean[];
                } catch {
                    return regions.map(() => false);
                }
            }}
            onCheckWordsSaved={async (words) => {
                try {
                    return await call('which_in_dictionary', logic.getInputLanguage(), logic.getTargetLanguage(), words) as boolean[];
                } catch {
                    return words.map(() => false);
                }
            }}
            onTranslateWord={async (word) => {
                try {
                    const res: any = await call('translate_text',
                        [{ text: word, rect: { left: 0, top: 0, right: 0, bottom: 0 }, isDialog: false }],
                        logic.getTargetLanguage(), logic.getInputLanguage());
                    const tr = Array.isArray(res) ? res[0]?.translatedText : null;
                    return typeof tr === 'string' && tr.trim() ? tr : null;
                } catch {
                    return null;
                }
            }}
            onTooLong={logic.askShorter}
            subscribeSelectionMode={(cb) => logic.onSelectionModeChanged(cb)}
            unsubscribeSelectionMode={(cb) => logic.offSelectionModeChanged(cb)}
            subscribeNavButton={(cb) => logic.onNavButton(cb)}
            unsubscribeNavButton={(cb) => logic.offNavButton(cb)}
            onExitSelection={() => logic.exitSelectionMode()}
            subscribeProgress={(cb) => logic.onProgress(cb)}
            unsubscribeProgress={(cb) => logic.offProgress(cb)}
            subscribeToggleHeld={(cb) => logic.onToggleHeld(cb)}
            unsubscribeToggleHeld={(cb) => logic.offToggleHeld(cb)}
        />
        </SettingsProvider>
    ));

    routerHook.addRoute(SETTINGS_ROUTE, () => (
        <SettingsProvider logic={logic}>
            <SettingsPage logic={logic} />
        </SettingsProvider>
    ));

    return {
        title: <div className={staticClasses.Title}>Decky Translator</div>,
        content: <TranslatorApp logic={logic}/>,
        icon: <BsTranslate/>,
        onDismount() {
            // Clean up resources
            logic.cleanup();
            cleanupAllFontDOM();
            routerHook.removeGlobalComponent("ImageOverlay");
            routerHook.removeRoute(SETTINGS_ROUTE);
        },
        alwaysRender: true
    };
});