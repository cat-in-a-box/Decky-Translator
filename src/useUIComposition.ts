import { type EUIComposition } from "@decky/ui/dist/globals/steam-client/shared";
import { findVar } from "@decky/ui";

// Hook into Decky's UI composition to ensure our indicator renders above the game or overlay
export const useUIComposition: (composition: EUIComposition) => void = findVar(
    (m) =>
        typeof m === "function" &&
        m.toString().includes("AddMinimumCompositionStateRequest") &&
        m.toString().includes("ChangeMinimumCompositionStateRequest") &&
        m.toString().includes("RemoveMinimumCompositionStateRequest") &&
        !m.toString().includes("m_mapCompositionStateRequests"),
);
