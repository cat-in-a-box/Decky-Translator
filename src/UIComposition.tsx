// UIComposition.tsx - Asks Steam to keep our layer composited over the game

import { VFC } from "react";
import * as DeckyUI from "@decky/ui";
import { findModuleExport } from "@decky/ui";
import { logger } from "./Logger";

export enum UIComposition {
    Hidden = 0,
    Notification = 1,
    Overlay = 2,
    Opaque = 3,
    OverlayKeyboard = 4,
}

type CompositionHook = (composition: UIComposition) => void;

const isCompositionHook = (value: unknown): boolean => {
    if (typeof value !== "function") return false;
    const source = value.toString();
    return source.includes("AddMinimumCompositionStateRequest") &&
        source.includes("ChangeMinimumCompositionStateRequest") &&
        source.includes("RemoveMinimumCompositionStateRequest") &&
        !source.includes("m_mapCompositionStateRequests");
};

const findCompositionHook = (): CompositionHook => {
    // Up to Decky 3 Steam exports this hook, from Decky 4 on it is a private variable that only findVar can reach.
    const hook = findModuleExport(isCompositionHook) ?? (DeckyUI as any).findVar?.(isCompositionHook);
    if (!hook) logger.error("UIComposition", "Steam's composition hook was not found, the overlay may not show over games");
    return hook ?? (() => {});
};

const useUIComposition = findCompositionHook();

// Unmounting releases the request, so Steam's own UI can get input focus again.
export const CompositionRequest: VFC<{ level: UIComposition }> = ({ level }) => {
    useUIComposition(level);
    return null;
};
