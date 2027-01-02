// src/tabs/LookPage.tsx - How the translation looks over the game

import { VFC } from "react";
import { useSettings } from "../SettingsContext";
import { isRemoteFont, loadRemoteFont, useFontOptions } from "../fonts";
import { MIN_LABEL_OPACITY } from "../LabelLook";
import { Choice, ChoiceRow, Group, ModePart, SelectRow, StepRow, ToggleRow } from "./Rows";
import { asksShorter, translatesOffline } from "./engines";
import type { PreviewSpot } from "./LookPreview";
import { t } from "../i18n";

const BACKGROUNDS = [{ label: t('look.bg.none'), data: 'none' }, { label: t('look.bg.glass'), data: 'glass' }, { label: t('look.bg.solid'), data: 'solid' }];
// Only a screenshot stands still, so only there the original text can be erased.
const LIVE_BACKGROUNDS = BACKGROUNDS.filter(b => b.data !== 'none');

const BORDERS = [{ label: t('look.border.off'), data: 'off' }, { label: t('look.border.square'), data: 'square' }, { label: t('look.border.round'), data: 'round' }];
const TAB_PLACES = [{ label: t('look.place.left'), data: 'left' }, { label: t('look.place.center'), data: 'center' }, { label: t('look.place.right'), data: 'right' }];

const ALIGNMENTS = [
    { label: t('look.align.auto'), data: 'auto' },
    { label: t('look.align.left'), data: 'left' },
    { label: t('look.align.right'), data: 'right' },
    { label: t('look.align.center'), data: 'center' },
    { label: t('look.align.justify'), data: 'justify' },
];

const STYLES = [
    { label: t('look.style.auto'), data: 'auto' },
    { label: <span>{t('look.style.normal')}</span>, data: 'normal' },
    { label: <span style={{ fontWeight: 'bold' }}>{t('look.style.bold')}</span>, data: 'bold' },
    { label: <span style={{ fontStyle: 'italic' }}>{t('look.style.italic')}</span>, data: 'italic' },
    { label: <span style={{ fontWeight: 'bold', fontStyle: 'italic' }}>{t('look.style.bolditalic')}</span>, data: 'bolditalic' },
];

const GROUPING = [t('look.group.normal'), t('look.group.more'), t('look.group.large'), t('look.group.huge')];
const valueOf = (choices: { label: any; data: any }[], data: any) => choices.find(c => c.data === data)?.label;

// Each row tells the preview which mode and which place of the frame shows what it changes.
export const LookPage: VFC<{ onLook: (spot: PreviewSpot, live?: boolean) => void }> = ({ onLook }) => {
    const at = (spot: PreviewSpot, live?: boolean) => () => onLook(spot, live);
    const { settings, updateSetting } = useSettings();
    const font = settings.translatedTextFontFamily;
    const offline = translatesOffline(settings);
    const { fontOptions, preloadWebFonts, unavailableDyslexiaFonts } = useFontOptions(
        font,
        settings.targetLanguage,
        () => updateSetting('translatedTextFontFamily', '', 'Text font'),
    );

    const pickFont = async (name: string) => {
        if (name && unavailableDyslexiaFonts.has(name)) return;
        updateSetting('translatedTextFontFamily', name, 'Text font');
        if (name && isRemoteFont(name) && !await loadRemoteFont(name)) updateSetting('translatedTextFontFamily', font, 'Text font');
    };

    return (
        <>
            <ModePart>
                <ChoiceRow
                    label={t('look.labelStyle')}
                    choices={BACKGROUNDS}
                    selected={settings.labelStyle}
                    onChange={(value) => { onLook('quest', false); updateSetting('labelStyle', value, 'Label background'); }}
                    onFocus={at('quest', false)}
                />
            </ModePart>
            <ModePart live>
                <ChoiceRow
                    label={t('look.labelStyle')}
                    choices={LIVE_BACKGROUNDS}
                    selected={settings.liveLabelStyle}
                    onChange={(value) => { onLook('quest', true); updateSetting('liveLabelStyle', value, 'Live label background'); }}
                    onFocus={at('quest', true)}
                />
            </ModePart>
            <Group>
                <ChoiceRow
                    label={t('look.border')}
                    hint={t('look.inBothModes')}
                    choices={BORDERS}
                    selected={settings.borderStyle}
                    onChange={(value) => { onLook('border'); updateSetting('borderStyle', value, 'Border'); }}
                    onFocus={at('border')}
                />
                <ChoiceRow
                    label={t('look.statusTab')}
                    hint={t('look.statusTabHint')}
                    choices={TAB_PLACES}
                    selected={settings.tabPlace}
                    onChange={(value) => { onLook('tab'); updateSetting('tabPlace', value, 'Status tab'); }}
                    onFocus={at('tab')}
                />
            </Group>
            <Group title={t('look.label')}>
                <StepRow label={t('look.opacity')} hint={t('look.opacityHint')} value={settings.labelOpacity} min={MIN_LABEL_OPACITY} max={100} step={10} show={v => `${v}%`} onChange={(value) => updateSetting('labelOpacity', value, 'Label opacity')} onFocus={at('quest')} />
            </Group>
            <Group title={t('look.text')}>
                <StepRow label={t('look.textSize')} hint={t('look.textSizeHint')} value={settings.fontScale} min={1} max={3} step={0.1} show={v => `${v.toFixed(1)}x`} onChange={(value) => updateSetting('fontScale', value, 'Font scale')} onFocus={at('quest')} />
                <SelectRow label={t('look.font')} value={font || t('common.auto')} choices={fontOptions as Choice[]} selected={font} onOpen={preloadWebFonts} onChange={pickFont} onFocus={at('quest')} />
                <SelectRow label={t('look.textStyle')} value={valueOf(STYLES, settings.translatedTextFontStyle)} choices={STYLES} selected={settings.translatedTextFontStyle} onChange={(value) => updateSetting('translatedTextFontStyle', value, 'Text style')} onFocus={at('quest')} />
                <SelectRow label={t('look.alignment')} hint={t('look.alignmentHint')} value={valueOf(ALIGNMENTS, settings.translatedTextAlignment)} choices={ALIGNMENTS} selected={settings.translatedTextAlignment} onChange={(value) => updateSetting('translatedTextAlignment', value, 'Text alignment')} onFocus={at('quest')} />
            </Group>
            <Group title={t('look.layout')}>
                <StepRow label={t('look.joinLines')} hint={t('look.joinLinesHint')} value={settings.groupingPower} min={0.25} max={1} step={0.25} show={v => GROUPING[Math.round(v * 4) - 1]} onChange={(value) => updateSetting('groupingPower', value, 'Text grouping')} onFocus={at('join')} />
                <ToggleRow label={t('look.letGrow')} hint={t('look.letGrowHint')} checked={settings.allowLabelGrowth} onChange={(value) => updateSetting('allowLabelGrowth', value, 'Allow label growth')} onFocus={at('grow')} />
                <ToggleRow
                    label={t('look.askShorter')}
                    hint={offline ? t('look.needsOnline') : settings.allowLabelGrowth ? t('look.notNeededGrow') : t('look.onlyGoogleTr')}
                    checked={asksShorter(settings)}
                    disabled={offline || settings.allowLabelGrowth}
                    onChange={(value) => updateSetting('shorterTranslations', value, 'Shorter translations')}
                    onFocus={at('shorter')}
                />
            </Group>
            <Group title={t('look.onScreen')}>
                <ToggleRow label={t('look.buttonHints')} checked={settings.showButtonHints} onChange={(value) => updateSetting('showButtonHints', value, 'Button hints')} onFocus={at('hints')} />
            </Group>
        </>
    );
};
