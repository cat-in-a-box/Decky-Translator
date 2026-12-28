import { FC, useEffect, useRef } from "react";
import { findModuleExport } from "@decky/ui";
import { logger } from "./Logger";

// UI Composition layers provided by Steam GamepadUI / Gamescope
export enum UIComposition {
    Hidden = 0,
    Notification = 1,
    Overlay = 2,
    Opaque = 3,
    OverlayKeyboard = 4,
}

interface CompositionStateStore {
    AddMinimumCompositionStateRequest(composition: UIComposition, name?: string): void;
    ChangeMinimumCompositionStateRequest(prev: UIComposition, next: UIComposition, name?: string): void;
    RemoveMinimumCompositionStateRequest(composition: UIComposition, name?: string): void;
}

type UseUICompositionFn = (composition: UIComposition) => void;

const REQUEST_NAME = "DeckyTranslator";

function getMainWindowCompositionStore(): CompositionStateStore | null {
    const store = (globalThis as any)
        .SteamUIStore?.WindowStore?.GamepadUIMainWindowInstance?.CompositionStateStore;
    if (
        store &&
        typeof store.AddMinimumCompositionStateRequest === "function" &&
        typeof store.ChangeMinimumCompositionStateRequest === "function" &&
        typeof store.RemoveMinimumCompositionStateRequest === "function"
    ) {
        return store as CompositionStateStore;
    }
    return null;
}

let cachedFallbackHook: UseUICompositionFn | null | undefined;

function getFallbackModuleHook(): UseUICompositionFn | null {
    if (cachedFallbackHook !== undefined) return cachedFallbackHook;
    try {
        const fn = findModuleExport((e) => {
            if (typeof e !== "function") return false;
            const src = e.toString();
            return (
                src.includes("AddMinimumCompositionStateRequest") &&
                src.includes("ChangeMinimumCompositionStateRequest") &&
                src.includes("RemoveMinimumCompositionStateRequest") &&
                !src.includes("m_mapCompositionStateRequests")
            );
        });
        cachedFallbackHook = typeof fn === "function" ? (fn as UseUICompositionFn) : null;
    } catch {
        cachedFallbackHook = null;
    }
    return cachedFallbackHook;
}

const StoreCompositionRequest: FC<{ store: CompositionStateStore; level: UIComposition }> = ({ store, level }) => {
    const currentRef = useRef<UIComposition | null>(null);

    useEffect(() => {
        if (currentRef.current === null) {
            store.AddMinimumCompositionStateRequest(level, REQUEST_NAME);
        } else if (currentRef.current !== level) {
            store.ChangeMinimumCompositionStateRequest(currentRef.current, level, REQUEST_NAME);
        }
        currentRef.current = level;
    }, [store, level]);

    useEffect(() => {
        return () => {
            if (currentRef.current !== null) {
                store.RemoveMinimumCompositionStateRequest(currentRef.current, REQUEST_NAME);
                currentRef.current = null;
            }
        };
    }, [store]);

    return null;
};

const ModuleCompositionRequest: FC<{ hook: UseUICompositionFn; level: UIComposition }> = ({ hook, level }) => {
    hook(level);
    return null;
};

// Mountable component that holds a Gamescope composition state request.
// Uses SteamUIStore's CompositionStateStore directly (works on Steam Beta Vite & Stable),
// with fallback to the webpack module hook if needed.
export const CompositionRequest: FC<{ level: UIComposition }> = ({ level }) => {
    const store = getMainWindowCompositionStore();
    if (store) {
        return <StoreCompositionRequest store={store} level={level} />;
    }

    const fallbackHook = getFallbackModuleHook();
    if (fallbackHook) {
        return <ModuleCompositionRequest hook={fallbackHook} level={level} />;
    }

    logger.warn("uiComposition", "Neither CompositionStateStore nor useUIComposition hook is available");
    return null;
};
