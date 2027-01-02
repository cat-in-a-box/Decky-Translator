// src/tabs/bindings.tsx - Which button does what, and how that is changed

import { showModal } from "@decky/ui";
import { Settings, useSettings } from "../SettingsContext";
import { CustomBinding, InputMode, inputModeButtons, quickToggleButton } from "../Input";
import { HoldButtonModal, Refusal } from "./HoldButtonModal";
import { keyName, useModeClass } from "./Rows";
import { t } from "../i18n";

// Settings each separately-bound action writes to.
const SLOTS = {
    pause: { name: t('buttons.pickWords'), buttonKey: 'pauseButton', customKey: 'pauseCustomBinding', token: 'CUSTOM_PAUSE' },
    toggle: { name: t('buttons.showOriginal'), buttonKey: 'toggleLabelsButton', customKey: 'toggleCustomBinding', token: 'CUSTOM_TOGGLE' },
    retry: { name: t('buttons.retryNoCache'), buttonKey: 'retryButton', customKey: 'retryCustomBinding', token: 'CUSTOM_RETRY' },
} as const;
type Slot = keyof typeof SLOTS;
const ALL_SLOTS = Object.keys(SLOTS) as Slot[];

// Ctrl, Alt, Shift and Meta work with either side, so the right one counts as the left one.
const LEFT_SIDE: Record<number, number> = { 97: 29, 100: 56, 54: 42, 126: 125 };

// Tokens a custom binding occupies: controller names as-is, keyboard codes namespaced so they never collide with buttons.
const bindingTokens = (b: CustomBinding | null): string[] => {
    if (!b) return [];
    if (b.kind === 'tokens') return b.names ?? [];
    if (b.kind === 'evdev') return (b.codes ?? []).map(c => `kbd:${LEFT_SIDE[c] ?? c}`);
    return [];
};

// Physical tokens a slot's value occupies (BOTH_PADS spans both pads, custom pulls from its binding).
const slotTokens = (value: string, custom: CustomBinding | null): string[] => {
    if (value === 'none') return [];
    if (value.startsWith('CUSTOM_')) return bindingTokens(custom);
    if (value === 'BOTH_PADS') return ['LEFT_PAD_TOUCH', 'RIGHT_PAD_TOUCH'];
    return [value];
};

// Each half of a combo arrives as its own press event, so any shared button would fire both actions.
const sharesButton = (a: string[], b: string[]) => a.some(t => b.includes(t));

// Key codes mean nothing to a reader, so a keyboard key is only called that.
const sharedName = (mine: string[], theirs: string[]): string => {
    const both = mine.filter(t => theirs.includes(t));
    return both.some(t => t.startsWith('kbd:')) ? t('bindings.thisKey') : both.map(keyName).join(' + ');
};

export const useBindings = () => {
    const { settings, updateSetting } = useSettings();
    const mode = useModeClass();

    const mainTokens = settings.inputMode === InputMode.CUSTOM ? bindingTokens(settings.customBinding) : inputModeButtons(settings.inputMode);
    // The right half of a combo can't both show the original and fire a separately-bound action.
    const quick = quickToggleButton(settings.inputMode);
    const quickClash = quick === null ? undefined : (['pause', 'retry'] as Slot[]).find(slot => (slot !== 'pause' || settings.dictionaryEnabled) && slotTokens(settings[SLOTS[slot].buttonKey], null).includes(quick));
    // While the right half shows the original, the Original button is out of use and leaves its button free.
    const gated = settings.quickToggleEnabled && quick !== null && quickClash === undefined;
    const originalTokens = slotTokens(settings.toggleLabelsButton, settings.toggleCustomBinding);
    // Leftover bindings of hidden rows must not block buttons the user can see.
    const tokensOf = (slot: Slot): string[] => (slot === 'pause' && !settings.dictionaryEnabled) || (slot === 'toggle' && gated) ? []
        : slotTokens(settings[SLOTS[slot].buttonKey], settings[SLOTS[slot].customKey]);

    // A hidden Original button must not come back on a button that went to another action meanwhile.
    const originalTaken = (translate: string[]) => [translate, tokensOf('pause'), tokensOf('retry')].some(other => sharesButton(originalTokens, other));

    const clearSlot = async (slot: Slot) => {
        await updateSetting(SLOTS[slot].buttonKey, 'none', SLOTS[slot].name);
        if (settings[SLOTS[slot].customKey]) await updateSetting(SLOTS[slot].customKey, null, 'Custom binding');
    };

    // The button goes last, so a failed write can't leave it pointing at a custom binding that is not there.
    const store = async (customKey: keyof Settings, custom: CustomBinding | null, buttonKey: keyof Settings, button: string | InputMode) => {
        if (await updateSetting(customKey, custom, 'Custom binding')) await updateSetting(buttonKey, button, 'Button');
    };

    // Takes the button from the actions that have it now, then saves it here.
    const takeOver = (mine: string[], slots: Slot[], save: () => void): Refusal => ({
        text: t('bindings.usedFor', { key: sharedName(mine, slots.flatMap(tokensOf)) }),
        usedFor: slots.map(slot => SLOTS[slot].name).join(t('bindings.and')),
        hint: t('bindings.willHaveNoBtn', { target: slots.length > 1 ? t('bindings.they') : SLOTS[slots[0]].name }),
        take: async () => {
            for (const slot of slots) await clearSlot(slot);
            save();
        },
    });

    // Both return why the button cannot be used, or null when it is saved.
    const saveMain = (matchedMode: number | null, descriptor: any): Refusal | null => {
        const tokens = matchedMode !== null ? inputModeButtons(matchedMode) : bindingTokens(descriptor);
        const save = () => {
            store('customBinding', matchedMode === null ? descriptor : null, 'inputMode', matchedMode ?? InputMode.CUSTOM);
            if (originalTaken(tokens)) clearSlot('toggle');
        };
        const clashes = ALL_SLOTS.filter(slot => sharesButton(tokens, tokensOf(slot)));
        if (clashes.length > 0) return takeOver(tokens, clashes, save);
        save();
        return null;
    };

    // These actions take a single controller button (stored by name), both pads, or a keyboard key (stored as a custom binding).
    const saveSlot = (slot: Slot, matchedMode: number | null, descriptor: any): Refusal | null => {
        const { buttonKey, customKey, token } = SLOTS[slot];
        const names = matchedMode !== null ? inputModeButtons(matchedMode) : descriptor?.kind === 'tokens' ? descriptor.names ?? [] : [];
        const button = matchedMode === InputMode.TOUCHPAD_COMBO ? 'BOTH_PADS' : names.length === 1 ? names[0] : null;
        const custom = descriptor?.kind === 'evdev' ? descriptor : null;
        if (!button && !custom) return { text: t('bindings.onlyTranslateMulti'), hint: t('bindings.holdSingle') };
        // Face buttons and the d-pad drive the highlight inside Pick words, so they can't also open it.
        if (slot === 'pause' && button && /^(A|B|X|Y|DPAD_UP|DPAD_DOWN|DPAD_LEFT|DPAD_RIGHT)$/.test(button)) {
            return { text: t('bindings.dpadReserved'), hint: t('bindings.usePaddleOrStick') };
        }

        const mine = button ? slotTokens(button, null) : bindingTokens(custom);
        // Translate always needs a button, so nothing can take its one away.
        if (sharesButton(mine, mainTokens)) return { text: t('bindings.usedFor', { key: sharedName(mine, mainTokens) }), usedFor: t('buttons.translate'), hint: t('bindings.changeOrPickOther') };
        const save = () => { store(customKey, button ? null : custom, buttonKey, button ?? token); };
        const clashes = ALL_SLOTS.filter(s => s !== slot && sharesButton(mine, tokensOf(s)));
        if (clashes.length > 0) return takeOver(mine, clashes, save);
        save();
        return null;
    };

    const ask = (action: string, onResult: (matchedMode: number | null, descriptor: any) => Refusal | null) =>
        showModal(<HoldButtonModal action={action} mode={mode} pluginOff={!settings.enabled} onResult={onResult} />, window);

    return {
        askMain: () => ask(t('buttons.translate'), saveMain),
        askSlot: (slot: Slot) => ask(SLOTS[slot].name, (matchedMode, descriptor) => saveSlot(slot, matchedMode, descriptor)),
        clearSlot,
        usesPads: (slot: Slot) => tokensOf(slot).some(t => t.endsWith('_PAD_TOUCH')),
        quick,
        quickClash: quickClash && SLOTS[quickClash].name,
        gated,
        setQuick: async (on: boolean) => {
            await updateSetting('quickToggleEnabled', on, 'Quick toggle');
            if (!on && originalTaken(mainTokens)) await clearSlot('toggle');
        },
    };
};
