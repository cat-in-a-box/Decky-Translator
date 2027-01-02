// src/tabs/LanguageRows.tsx - From and to which language, and what the engines allow there

import { VFC, useEffect } from "react";
import { HiLockClosed } from "react-icons/hi2";
import { useSettings } from "../SettingsContext";
import { SelectRow } from "./Rows";
import { ocrEngine, translatesItself } from "./engines";
import { languageOptions } from "./cacheFormat";
import { t } from "../i18n";

// Languages RapidOCR able to work with
const rapidocrLanguages = new Set([
    'en', 'zh-CN', 'zh-TW', 'ja', 'ko',
    'de', 'fr', 'es', 'it', 'pt', 'nl', 'no', 'pl', 'tr', 'ro', 'vi', 'fi', 'hr', 'bs',
    'cs', 'hu', 'sv', 'da', 'id',
    'ru', 'uk', 'el', 'th', 'bg'
]);

const isTargetOnly = (code: string) => languageOptions.some(l => l.data === code && l.targetOnly);

const useEngineRules = () => {
    const { settings } = useSettings();
    const offline = !translatesItself(settings) && settings.translationProvider === 'ct2';
    return {
        rapidocr: ocrEngine(settings).id === 'rapidocr',
        sugoi: offline && settings.ct2Model === 'sugoi',
        // The offline model has to be told the language of the game.
        exact: offline && settings.ct2Model !== 'sugoi',
    };
};

// Engines can be changed on the settings page with the menu closed and the other way around, so both call this.
export const useLanguageRules = (): void => {
    const { settings, updateSetting } = useSettings();
    const { rapidocr, sugoi, exact } = useEngineRules();
    const { initialized, enabled, inputLanguage, targetLanguage } = settings;

    useEffect(() => {
        // Off between two Live sessions must not cost a language that only the engine of Live knows.
        if (!initialized || !enabled) return;
        if (sugoi) {
            if (inputLanguage !== 'ja') updateSetting('inputLanguage', 'ja', 'Input language');
            if (targetLanguage !== 'en') updateSetting('targetLanguage', 'en', 'Output language');
        } else if ((exact && inputLanguage === 'auto') || (rapidocr && inputLanguage !== '' && !rapidocrLanguages.has(inputLanguage))) {
            updateSetting('inputLanguage', '', 'Input language');
        }
    }, [initialized, enabled, rapidocr, sugoi, exact, inputLanguage, targetLanguage]);
};

// What X does on the language rows of the menu, undefined when the two cannot trade places.
const useLanguageSwap = (): (() => void) | undefined => {
    const { settings, updateSetting } = useSettings();
    const { rapidocr, sugoi } = useEngineRules();
    const { inputLanguage: from, targetLanguage: to } = settings;
    if (sugoi || !from || from === 'auto' || !to || isTargetOnly(to) || (rapidocr && !rapidocrLanguages.has(to))) return undefined;
    return () => {
        updateSetting('inputLanguage', to, 'Input language');
        updateSetting('targetLanguage', from, 'Output language');
    };
};
const SWAP_NAME = t('lang.swap');

const languageName = (code: string) => languageOptions.find(l => l.data === code)?.label ?? t('common.choose');
const locked = (code: string) => <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}><HiLockClosed size={12} />{languageName(code)}</span>;

export type EngineLine = { name: string; ready: boolean | null; locked?: boolean };

// The engine doing the part a row is about, with a dot that tells whether it can work now.
const Engine: VFC<EngineLine> = ({ name, ready, locked }) => (
    <span className="dt-engine"><i className={`dt-dot ${ready === false ? 'dt-warn' : ready === null ? 'dt-dim' : ''}`} />{name}{locked && <HiLockClosed size={9} />}</span>
);

// The menu shows the engine under the language, the Engines page a hint.
export const FromLanguageRow: VFC<{ plain?: boolean; engine?: EngineLine }> = ({ plain, engine }) => {
    const { settings, updateSetting } = useSettings();
    const { rapidocr, sugoi, exact } = useEngineRules();
    const swap = useLanguageSwap();
    const chosen = settings.inputLanguage !== '';
    return (
        <SelectRow
            label={t('lang.from')}
            hint={plain ? engine && <Engine {...engine} /> : sugoi ? t('lang.fixedBySugoi') : !chosen && exact ? t('lang.noAutoDetect') : t('lang.gameLanguage')}
            value={sugoi ? locked('ja') : languageName(settings.inputLanguage)}
            valueTone={chosen ? undefined : 'warn'}
            choices={languageOptions.filter(l => !l.targetOnly && !(exact && l.data === 'auto') && !(rapidocr && !rapidocrLanguages.has(l.data)))}
            selected={settings.inputLanguage}
            disabled={sugoi}
            onChange={(code) => updateSetting('inputLanguage', code, 'Input language')}
            onSecondary={plain ? swap : undefined}
            secondaryName={SWAP_NAME}
        />
    );
};

export const ToLanguageRow: VFC<{ engine: EngineLine }> = ({ engine }) => {
    const { settings, updateSetting } = useSettings();
    const { sugoi } = useEngineRules();
    const swap = useLanguageSwap();
    return (
        <SelectRow
            label={t('lang.to')}
            hint={<Engine {...engine} />}
            value={sugoi ? locked('en') : languageName(settings.targetLanguage)}
            valueTone={settings.targetLanguage === '' ? 'warn' : undefined}
            choices={languageOptions.filter(l => l.data !== 'auto')}
            selected={settings.targetLanguage}
            disabled={sugoi}
            onChange={(code) => updateSetting('targetLanguage', code, 'Output language')}
            onSecondary={swap}
            secondaryName={SWAP_NAME}
        />
    );
};
