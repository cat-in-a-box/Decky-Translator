// src/tabs/LookPage.tsx - How the translation looks over the game

import { VFC } from "react";
import { useSettings } from "../SettingsContext";
import { isRemoteFont, loadRemoteFont, useFontOptions } from "../fonts";
import { MIN_LABEL_OPACITY } from "../LabelLook";
import { Choice, ChoiceRow, Group, ModePart, SelectRow, StepRow, ToggleRow } from "./Rows";
import { asksShorter, translatesOffline } from "./engines";
import type { PreviewSpot } from "./LookPreview";

const BACKGROUNDS = [{ label: 'None', data: 'none' }, { label: 'Glass', data: 'glass' }, { label: 'Solid', data: 'solid' }];
// Only a screenshot stands still, so only there the original text can be erased.
const LIVE_BACKGROUNDS = BACKGROUNDS.filter(b => b.data !== 'none');

const BORDERS = [{ label: 'Off', data: 'off' }, { label: 'Square', data: 'square' }, { label: 'Round', data: 'round' }];
const TAB_PLACES = [{ label: 'Left', data: 'left' }, { label: 'Center', data: 'center' }, { label: 'Right', data: 'right' }];

const ALIGNMENTS = [
    { label: 'Auto', data: 'auto' },
    { label: 'Left', data: 'left' },
    { label: 'Right', data: 'right' },
    { label: 'Center', data: 'center' },
    { label: 'Stretch', data: 'justify' },
];

const STYLES = [
    { label: 'As in the game', data: 'auto' },
    { label: <span>Normal</span>, data: 'normal' },
    { label: <span style={{ fontWeight: 'bold' }}>Bold</span>, data: 'bold' },
    { label: <span style={{ fontStyle: 'italic' }}>Italic</span>, data: 'italic' },
    { label: <span style={{ fontWeight: 'bold', fontStyle: 'italic' }}>Bold Italic</span>, data: 'bolditalic' },
];

const GROUPING = ['Normal', 'More', 'Large', 'Huge'];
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
                    label="Label style"
                    choices={BACKGROUNDS}
                    selected={settings.labelStyle}
                    onChange={(value) => { onLook('quest', false); updateSetting('labelStyle', value, 'Label background'); }}
                    onFocus={at('quest', false)}
                />
            </ModePart>
            <ModePart live>
                <ChoiceRow
                    label="Label style"
                    choices={LIVE_BACKGROUNDS}
                    selected={settings.liveLabelStyle}
                    onChange={(value) => { onLook('quest', true); updateSetting('liveLabelStyle', value, 'Live label background'); }}
                    onFocus={at('quest', true)}
                />
            </ModePart>
            <Group>
                <ChoiceRow
                    label="Border"
                    hint="Around the screen, in both modes"
                    choices={BORDERS}
                    selected={settings.borderStyle}
                    onChange={(value) => { onLook('border'); updateSetting('borderStyle', value, 'Border'); }}
                    onFocus={at('border')}
                />
                <ChoiceRow
                    label="Status tab"
                    hint="At the top of the screen, moves aside for text"
                    choices={TAB_PLACES}
                    selected={settings.tabPlace}
                    onChange={(value) => { onLook('tab'); updateSetting('tabPlace', value, 'Status tab'); }}
                    onFocus={at('tab')}
                />
            </Group>
            <Group title="Label">
                <StepRow label="Opacity" hint="Lower lets the game show through" value={settings.labelOpacity} min={MIN_LABEL_OPACITY} max={100} step={10} show={v => `${v}%`} onChange={(value) => updateSetting('labelOpacity', value, 'Label opacity')} onFocus={at('quest')} />
            </Group>
            <Group title="Text">
                <StepRow label="Text size" hint="Bigger helps on a TV or a monitor" value={settings.fontScale} min={1} max={3} step={0.1} show={v => `${v.toFixed(1)}x`} onChange={(value) => updateSetting('fontScale', value, 'Font scale')} onFocus={at('quest')} />
                <SelectRow label="Font" value={font || 'Auto'} choices={fontOptions as Choice[]} selected={font} onOpen={preloadWebFonts} onChange={pickFont} onFocus={at('quest')} />
                <SelectRow label="Text style" value={valueOf(STYLES, settings.translatedTextFontStyle)} choices={STYLES} selected={settings.translatedTextFontStyle} onChange={(value) => updateSetting('translatedTextFontStyle', value, 'Text style')} onFocus={at('quest')} />
                <SelectRow label="Alignment" hint="Where the text sits inside its label" value={valueOf(ALIGNMENTS, settings.translatedTextAlignment)} choices={ALIGNMENTS} selected={settings.translatedTextAlignment} onChange={(value) => updateSetting('translatedTextAlignment', value, 'Text alignment')} onFocus={at('quest')} />
            </Group>
            <Group title="Layout">
                <StepRow label="Join lines" hint="How far apart lines can be to share a label" value={settings.groupingPower} min={0.25} max={1} step={0.25} show={v => GROUPING[Math.round(v * 4) - 1]} onChange={(value) => updateSetting('groupingPower', value, 'Text grouping')} onFocus={at('join')} />
                <ToggleRow label="Let labels grow" hint="When there is not enough space for them" checked={settings.allowLabelGrowth} onChange={(value) => updateSetting('allowLabelGrowth', value, 'Allow label growth')} onFocus={at('grow')} />
                <ToggleRow
                    label="Ask for shorter translations"
                    hint={offline ? 'Needs an online translator' : settings.allowLabelGrowth ? 'Not needed while labels may grow' : <>
                        When a text does not fit its bubble or button. Only through Google Translate
                        <br />+ More labels keep a readable size
                        <br />{'\u2212'} The wording can be less exact and change a moment later
                    </>}
                    checked={asksShorter(settings)}
                    disabled={offline || settings.allowLabelGrowth}
                    onChange={(value) => updateSetting('shorterTranslations', value, 'Shorter translations')}
                    onFocus={at('shorter')}
                />
            </Group>
            <Group title="On the screen">
                <ToggleRow label="Button hints" hint="At the bottom of the overlay, showing which buttons do what" checked={settings.showButtonHints} onChange={(value) => updateSetting('showButtonHints', value, 'Button hints')} onFocus={at('hints')} />
            </Group>
        </>
    );
};
