// src/tabs/Rows.tsx - The look of the settings and the rows they are made of

import { Focusable, GamepadButton, GamepadEvent, Menu, MenuGroup, MenuItem, showContextMenu } from "@decky/ui";
import { CSSProperties, ReactNode, RefObject, VFC, useRef, useState } from "react";
import { BsCaretLeftFill, BsCaretRightFill, BsChevronDown, BsChevronRight, BsXLg } from "react-icons/bs";
import { Settings, useSettings } from "../SettingsContext";
import { KEY_TEXT } from "../StatusTab";
import { t } from "../i18n";

// The typings of Focusable leave these two out. The first takes the focus without a press of A doing anything.
export const FOCUSABLE: {} = { focusable: true };
export const AUTO_FOCUS: {} = { autoFocus: true };

// Steam has CSS variables with short names on the same page (--r, --x, --scale), hence the prefix.
const CSS = `
    .dt-ui { --dt-mode: #2479bf; --dt-tint: #62aee8; --dt-on: #2479bf; --dt-card: #1b222b; --dt-focus: #3d4450; --dt-ink: #23262e; --dt-btn: rgba(255, 255, 255, 0.15); color: #dcdedf; font-size: 16px; line-height: 20px; }
    .dt-ui.dt-live { --dt-mode: #23894a; --dt-tint: #5fc487; --dt-on: #23894a; }
    .dt-ui.dt-off { --dt-mode: #59616d; --dt-tint: #a9b0ba; }
    .dt-ui, .dt-ui div, .dt-ui span { box-sizing: border-box; min-width: 0; }
    .dt-ui svg { display: block; flex: none; }
    .dt-home { padding: 0 16px 16px; }
    .dt-group { margin-bottom: 12px; }
    .dt-group:has(> .dt-card:empty):not(:has(> .dt-tile)) { display: none; }
    .dt-title { display: flex; align-items: center; gap: 6px; padding: 3px 12px 4px; font-size: 13px; line-height: 16px; font-weight: 600; color: rgba(255, 255, 255, 0.62); }
    .dt-card { border-radius: 8px; overflow: hidden; background: var(--dt-card); }
    .dt-card > * + * { position: relative; }
    .dt-card > * + *::before { content: ""; position: absolute; top: 0; left: 12px; right: 0; height: 1px; background: rgba(255, 255, 255, 0.07); }
    .dt-row { position: relative; display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 8px 12px; scroll-margin: 40px; }
    .dt-label { flex: 1 1 auto; overflow-wrap: break-word; }
    .dt-hint { margin-top: 2px; font-size: 12px; line-height: 16px; color: #aab0b6; }
    .dt-hint.dt-warn, .dt-value.dt-warn { color: #ffb02e; }
    .dt-hint.dt-bad { color: #ff8a80; }
    .dt-value { flex: 0 0 auto; max-width: 66%; display: flex; align-items: center; gap: 6px; font-size: 14px; color: #929aa3; white-space: nowrap; overflow: hidden; }
    .dt-value > span { overflow: hidden; text-overflow: ellipsis; }
    .dt-disabled { opacity: 0.5; }
    .dt-locked { margin-bottom: 10px; border: 1px solid rgba(255, 255, 255, 0.13); border-radius: 8px; overflow: hidden; }
    .dt-locked > .dt-row { color: #ffffff; }
    .dt-locked > .dt-row > * { opacity: 0.5; }
    .dt-row.dt-focus { background: var(--dt-focus); color: #ffffff; }
    .dt-focus > .dt-label .dt-hint:not(.dt-warn):not(.dt-bad), .dt-focus > .dt-hint, .dt-focus > .dt-value:not(.dt-warn) { color: #dcdedf; }
    .dt-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: #4caf50; }
    .dt-dot.dt-warn { background: #ffb02e; }
    .dt-dot.dt-dim { background: #5c636b; }
    .dt-dot.dt-news { width: 8px; height: 8px; background: #4db5ff; }
    .dt-engine { display: flex; align-items: center; gap: 5px; font-size: 10px; line-height: 13px; color: #7d858e; }
    .dt-focus .dt-engine { color: #aab0b6; }
    .dt-toggle { flex: none; position: relative; width: 38px; height: 22px; border-radius: 11px; background: rgba(255, 255, 255, 0.17); transition: background 0.15s ease; }
    .dt-toggle::after { content: ""; position: absolute; top: 0; left: 0; width: 22px; height: 22px; border-radius: 50%; background: #ffffff; transition: transform 0.15s ease; }
    .dt-toggle.dt-on { background: var(--dt-on); }
    .dt-toggle.dt-on::after { transform: translateX(16px); }
    .dt-slide { padding-bottom: 24px; }
    .dt-track { position: absolute; left: 0; right: 0; bottom: 5px; height: 20px; padding: 12px 12px 0; touch-action: pan-y; cursor: pointer; }
    .dt-track > div { height: 4px; border-radius: 2px; background: rgba(255, 255, 255, 0.15); }
    .dt-track > div > div { position: relative; height: 100%; border-radius: 2px; background: var(--dt-on); }
    .dt-knob { position: absolute; top: 2px; left: 100%; display: flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 50%; transform: translate(-50%, -50%); background: #ffffff; color: transparent; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.5); transition: width 0.12s ease-out, height 0.12s ease-out; }
    .dt-edit .dt-knob { width: 22px; height: 22px; color: var(--dt-ink); }
    .dt-choice { flex-wrap: wrap; gap: 4px 6px; }
    .dt-choice > .dt-hint { flex: 1 0 100%; margin: 0; }
    .dt-seg { flex: none; display: flex; gap: 2px; padding: 2px; border-radius: 4px; background: rgba(255, 255, 255, 0.08); }
    .dt-seg > span { display: grid; place-items: center; height: 24px; padding: 0 8px; border-radius: 3px; font-size: 13px; color: #b8bcbf; cursor: pointer; }
    .dt-seg > .dt-on { background: var(--dt-mode); color: #ffffff; }
    .dt-edit .dt-seg > .dt-on { background: #ffffff; color: var(--dt-ink); }
    .dt-key { flex: none; max-width: 100%; height: 20px; min-width: 20px; padding: 0 6px; border-radius: 5px; background: rgba(255, 255, 255, 0.18); color: #ffffff; font-size: 12px; line-height: 20px; font-weight: 700; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .dt-key i { margin: 0 3px; font-style: normal; font-weight: 400; opacity: 0.65; }
    .dt-key em { font-style: normal; font-weight: 400; opacity: 0.8; }
    .dt-pair { display: flex; }
    .dt-pair > .dt-row { flex: 1; }
    .dt-clear { flex: none; display: grid; place-items: center; width: 40px; color: #8b929a; cursor: pointer; }
    .dt-clear.dt-focus { background: #ffffff; color: var(--dt-ink); }
    .dt-note.dt-focus { background: var(--dt-focus); }
    .dt-note { padding: 8px 12px 10px; font-size: 12px; line-height: 16px; color: #8b929a; }
    .dt-note i { display: block; }
    .dt-act { position: relative; flex: 1; display: flex; align-items: center; justify-content: center; gap: 10px; height: 44px; padding: 0 12px; border-radius: 6px; background: var(--dt-mode); color: #ffffff; white-space: nowrap; overflow: hidden; cursor: pointer; }
    .dt-act > span { overflow: hidden; text-overflow: ellipsis; }
    .dt-act.dt-quiet { background: var(--dt-btn); }
    .dt-act.dt-amber { background: #ffb02e; color: #221500; }
    .dt-act.dt-square { flex: 0 0 46px; padding: 0; background: var(--dt-btn); }
    .dt-act.dt-focus { background: #ffffff; color: var(--dt-ink); }
    .dt-act .dt-dot { position: absolute; top: 7px; right: 7px; }
    .dt-badge { position: absolute; top: 3px; right: 3px; min-width: 15px; height: 15px; padding: 0 3px; border-radius: 8px; background: #f2c94c; color: #0a0a0a; font-size: 9px; line-height: 15px; font-weight: 700; text-align: center; }
    .dt-chip { display: inline-flex; align-items: center; height: 18px; padding: 0 7px 1px; border-radius: 0 0 7px 7px; background: #2479bf; color: #ffffff; font-size: 9.5px; line-height: 14px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; white-space: nowrap; }
    .dt-chip.dt-live-chip { background: #23894a; }
    .dt-part { --dt-mode: #2479bf; --dt-on: #2479bf; border: 1.5px solid color-mix(in srgb, var(--dt-mode) 60%, transparent); border-radius: 8px; background: var(--dt-card); }
    .dt-part.dt-part-live { --dt-mode: #23894a; --dt-on: #23894a; }
    .dt-part.dt-part-best { --dt-mode: #ffcf5c; }
    .dt-part > .dt-card { border-radius: 6.5px; background: none; }
    .dt-part > .dt-card > .dt-row:first-child, .dt-part > .dt-card > .dt-pair:first-child > .dt-row { padding-top: 19.5px; }
    .dt-part > .dt-card > .dt-pair:first-child > .dt-clear { padding-top: 11.5px; }
    .dt-part-tab { position: relative; z-index: 1; width: fit-content; height: 18px; margin: -1.5px 0 -16.5px 10px; padding: 0 9px 1px; border-radius: 0 0 9px 9px; background: var(--dt-mode); color: #ffffff; font-size: 9.5px; line-height: 17px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; }
    .dt-menu-head { flex: none; box-sizing: border-box; height: 30px; padding: 8px 14px 0; background: #23262e; font-size: 12px; line-height: 16px; font-weight: 600; color: #8b929a; }
    .contextMenuItem + .dt-menu-head { border-top: 1px solid rgba(255, 255, 255, 0.07); }
    .dt-menu-head + .contextMenuItem { scroll-margin-top: 44px; }
    .contextMenuItem > .dt-menu-mark { flex: none; width: 14px; height: 14px; margin: 0 0 0 auto; color: #ffcf5c; }
    .contextMenuItem.gpfocus > .dt-menu-mark { color: #9a6b00; }
    .dt-part-best > .dt-part-tab { display: flex; align-items: center; gap: 4px; color: #2a1d00; }
    .dt-tile { margin-bottom: 8px; }
    .dt-tile:has(+ .dt-card:empty) { margin-bottom: 0; }
    .dt-tile > .dt-card { background: linear-gradient(100deg, #1d4468, #1a2530 70%); }
    .dt-tile > .dt-card > .dt-row:first-child { padding-top: 7px; padding-bottom: 7px; }
    .dt-tile > .dt-card > .dt-row.dt-focus { background: linear-gradient(100deg, #34709f, #465260 70%); }
    .dt-old { color: #98a1ab; }
    .dt-focus .dt-old { color: #c3c9cf; }
    .dt-to { display: inline-block; margin: 0 7px; color: #4db5ff; vertical-align: -1px; }
    .dt-bytes { margin-left: 7px; font-size: 12px; color: #aab0b6; }
    .dt-focus .dt-bytes { color: #dcdedf; }
    .dt-go { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 11px 0 7px; border-radius: 6px; background: var(--dt-mode); color: #ffffff; font-size: 13px; }
    .dt-focus .dt-go { background: #ffffff; color: var(--dt-ink); }
    .dt-ring { color: #7cc9ff; }
    .dt-ring circle { stroke: #4db5ff; }
    .dt-go .dt-ring, .dt-amber .dt-ring, .dt-act.dt-focus .dt-ring { color: inherit; }
    .dt-go .dt-ring circle, .dt-amber .dt-ring circle, .dt-act.dt-focus .dt-ring circle { stroke: currentColor; }
`;

export const modeClass = (settings: Settings): string =>
    !settings.enabled ? 'dt-off' : settings.translationMode === 'live' ? 'dt-live' : '';

// Modals live outside of the settings provider, so they get the colour of the mode from whoever opens them.
export const SettingsLook: VFC<{ mode: string; className?: string; style?: CSSProperties; children: ReactNode }> = ({ mode, className = '', style, children }) => (
    <div className={`dt-ui ${mode} ${className}`} style={style}>
        <style>{CSS}</style>
        {children}
    </div>
);

export const useModeClass = (): string => modeClass(useSettings().settings);

// A mask is looked up by its id, and one that sits in a hidden part of the page hides the logo everywhere.
let maskCount = 0;

export const PluginMark: VFC<{ size: number }> = ({ size }) => {
    const id = useRef('');
    if (!id.current) id.current = `dt-mark-${++maskCount}`;
    return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="none">
            <mask id={id.current}>
                <circle cx="8" cy="8" r="4.19" fill="#fff" />
                <path d="M3 7.8H13M8 3.48C6.92 3.48 6.04 5.51 6.04 8C6.04 10.49 6.92 12.52 8 12.52M8 3.48C9.08 3.48 9.96 5.51 9.96 8C9.96 10.49 9.08 12.52 8 12.52" stroke="#000" strokeWidth="0.82" />
            </mask>
            <circle cx="8" cy="8" r="6.63" pathLength="360" stroke="currentColor" strokeWidth="2.73" strokeDasharray="0 89.5 181 89.5" />
            <rect width="16" height="16" fill="currentColor" mask={`url(#${id.current})`} />
        </svg>
    );
};

// An arrow in a ring that fills up while something is downloading.
export const DownloadRing: VFC<{ size: number; progress?: number }> = ({ size, progress }) => (
    <svg className="dt-ring" width={size} height={size} viewBox="0 0 26 26" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="13" cy="13" r="11.6" strokeOpacity="0.34" strokeWidth="2" />
        {!!progress && <circle cx="13" cy="13" r="11.6" pathLength="100" strokeWidth="2.4" strokeDasharray={`${progress * 100} 100`} transform="rotate(-90 13 13)" />}
        <path d="M13 7.6v10.2M8.6 13.6l4.4 4.4 4.4-4.4" stroke="currentColor" strokeWidth="2.1" />
    </svg>
);

// The tab of a mode in that mode's colour, whatever mode is on.
export const ModeChip: VFC<{ live?: boolean }> = ({ live }) => (
    <span className={`dt-chip ${live ? 'dt-live-chip' : ''}`}>{live ? t('mode.live') : t('mode.screenshot')}</span>
);

export const Group: VFC<{ title?: ReactNode; top?: ReactNode; children: ReactNode }> = ({ title, top, children }) => (
    <div className="dt-group">
        {title && <div className="dt-title">{title}</div>}
        {top}
        <div className="dt-card">{children}</div>
    </div>
);

// Rows that belong together, framed under a tab like the one in the menu.
export const Part: VFC<{ look?: 'live' | 'best'; tab: ReactNode; children: ReactNode }> = ({ look, tab, children }) => (
    <div className={`dt-group dt-part ${look ? `dt-part-${look}` : ''}`}>
        <div className="dt-part-tab">{tab}</div>
        <div className="dt-card">{children}</div>
    </div>
);

// The rows of a page that only work in one mode, in the colour of that mode.
export const ModePart: VFC<{ live?: boolean; children: ReactNode }> = ({ live, children }) => (
    <Part look={live ? 'live' : undefined} tab={live ? t('mode.live') : t('mode.screenshot')}>{children}</Part>
);

type Tone = 'warn' | 'bad';

interface RowProps {
    label: ReactNode;
    hint?: ReactNode;
    tone?: Tone;
}

const Label: VFC<RowProps> = ({ label, hint, tone }) => (
    <div className="dt-label">
        {label}
        {hint && <div className={`dt-hint ${tone ? `dt-${tone}` : ''}`}>{hint}</div>}
    </div>
);

// A row that opens or does something. Without onActivate the focus passes it by.
export const ActionRow: VFC<RowProps & {
    icon?: ReactNode;
    value?: ReactNode;
    valueTone?: Tone;
    onActivate?: () => void;
    actionName?: string;
    rowRef?: RefObject<HTMLDivElement>;
}> = ({ icon, value, valueTone, onActivate, actionName, rowRef, ...text }) => (
    <Focusable
        ref={rowRef}
        className="dt-row"
        focusClassName="dt-focus"
        noFocusRing
        onActivate={onActivate}
        onOKActionDescription={actionName}
    >
        {icon}
        <Label {...text} />
        {value !== undefined && <div className={`dt-value ${valueTone ? `dt-${valueTone}` : ''}`}>{value}</div>}
    </Focusable>
);

export const Chevron: VFC = () => <BsChevronRight size={12} style={{ color: '#6b737c' }} />;

export const ToggleRow: VFC<RowProps & { checked: boolean; disabled?: boolean; icon?: ReactNode; onChange: (value: boolean) => void; onFocus?: () => void }> = ({ checked, disabled, icon, onChange, onFocus, ...text }) => (
    <Focusable
        className="dt-row"
        focusClassName="dt-focus"
        noFocusRing
        onActivate={disabled ? undefined : () => onChange(!checked)}
        onGamepadFocus={onFocus}
        role="switch"
        aria-checked={checked}
    >
        <Label {...text} />
        {icon}
        <div className={`dt-toggle ${checked ? 'dt-on' : ''} ${disabled ? 'dt-disabled' : ''}`} />
    </Focusable>
);

// Options open as a menu of their own, a heading only stands above what follows it.
export type Choice = { label: ReactNode; data: any } | { label: string; options: { label: ReactNode; data: any }[] } | { heading: string };

const menuItems = (choices: Choice[], selected: any, onChange: (data: any) => void): ReactNode =>
    choices.map(choice => 'heading' in choice ? (
        <div key={choice.heading} className="dt-menu-head">{choice.heading}</div>
    ) : 'options' in choice ? (
        <MenuGroup key={choice.label} label={choice.label}>{menuItems(choice.options, selected, onChange)}</MenuGroup>
    ) : (
        <MenuItem key={String(choice.data)} selected={choice.data === selected} onSelected={() => onChange(choice.data)}>{choice.label}</MenuItem>
    ));

export const SelectRow: VFC<RowProps & {
    value: ReactNode;
    valueTone?: Tone;
    choices: Choice[];
    selected: any;
    disabled?: boolean;
    onOpen?: () => void;
    onChange: (data: any) => void;
    onFocus?: () => void;
    // What X does on this row, and its name in the footer.
    onSecondary?: () => void;
    secondaryName?: string;
}> = ({ value, valueTone, choices, selected, disabled, onOpen, onChange, onFocus, onSecondary, secondaryName, ...text }) => {
    const row = useRef<HTMLDivElement>(null);
    const open = () => {
        onOpen?.();
        showContextMenu(
            <Menu label={String(text.label)}>{menuItems(choices, selected, onChange)}</Menu>,
            row.current ?? window,
            { bOverlapHorizontal: true, bFitToWindow: true },
        );
    };
    return (
        <Focusable
            ref={row}
            className="dt-row"
            focusClassName="dt-focus"
            noFocusRing
            onActivate={disabled ? undefined : open}
            onSecondaryButton={onSecondary}
            onSecondaryActionDescription={onSecondary && secondaryName}
            onGamepadFocus={onFocus}
        >
            <Label {...text} />
            <div className={`dt-value ${valueTone ? `dt-${valueTone}` : ''}`}>
                <span>{value}</span>
                {!disabled && <BsChevronDown size={10} />}
            </div>
        </Focusable>
    );
};

// The arrows change the value only after A, so Left always reaches the menu.
const useEditing = <T,>(value: T, onChange: (value: T) => void, move: (by: 1 | -1) => void) => {
    // The value from before the change, while one is being made.
    const [before, setBefore] = useState<T | null>(null);
    const editing = before !== null;
    const handlers = {
        onActivate: () => setBefore(editing ? null : value),
        onOKActionDescription: editing ? t('common.done') : t('common.change'),
        onCancelButton: () => {
            if (!editing) return false;
            if (before !== value) onChange(before);
            setBefore(null);
            return true;
        },
        onCancelActionDescription: editing ? t('common.cancel') : undefined,
        onGamepadBlur: () => setBefore(null),
        onGamepadDirection: (e: GamepadEvent) => {
            const { button } = e.detail;
            if (!editing || (button !== GamepadButton.DIR_LEFT && button !== GamepadButton.DIR_RIGHT)) return false;
            move(button === GamepadButton.DIR_RIGHT ? 1 : -1);
            return true;
        },
    };
    return { editing, handlers };
};

export const StepRow: VFC<RowProps & {
    value: number;
    min: number;
    max: number;
    step: number;
    show: (value: number) => string;
    onChange: (value: number) => void;
    onFocus?: () => void;
}> = ({ value, min, max, step, show, onChange, onFocus, ...text }) => {
    const track = useRef<HTMLDivElement>(null);
    const set = (wanted: number) => {
        const steps = Math.round((Math.min(max, Math.max(min, wanted)) - min) / step);
        const next = Math.round((min + steps * step) * 1000) / 1000;
        if (next !== value) onChange(next);
    };
    const { editing, handlers } = useEditing(value, onChange, by => set(value + by * step));
    const setFromTouch = (x: number) => {
        const r = track.current?.getBoundingClientRect();
        if (r?.width) set(min + (x - r.left) / r.width * (max - min));
    };
    return (
        <Focusable
            className={`dt-row dt-slide ${editing ? 'dt-edit' : ''}`}
            focusClassName="dt-focus"
            noFocusRing
            {...handlers}
            onGamepadFocus={onFocus}
        >
            <Label {...text} />
            <div className="dt-value">{show(value)}</div>
            <div
                className="dt-track"
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setFromTouch(e.clientX);
                }}
                onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) setFromTouch(e.clientX); }}
            >
                <div ref={track}>
                    <div style={{ width: `${(value - min) / (max - min) * 100}%` }}>
                        <div className="dt-knob">
                            <BsCaretLeftFill size={8} opacity={value <= min ? 0.25 : 1} />
                            <BsCaretRightFill size={8} opacity={value >= max ? 0.25 : 1} />
                        </div>
                    </div>
                </div>
            </div>
        </Focusable>
    );
};

export const ChoiceRow: VFC<RowProps & { choices: { label: string; data: any }[]; selected: any; onChange: (data: any) => void; onFocus?: () => void }> = ({ choices, selected, onChange, onFocus, label, hint }) => {
    const at = choices.findIndex(c => c.data === selected);
    const pick = (index: number) => { if (choices[index] && index !== at) onChange(choices[index].data); };
    const { editing, handlers } = useEditing(selected, onChange, by => pick(at + by));
    return (
        <Focusable
            className={`dt-row dt-choice ${editing ? 'dt-edit' : ''}`}
            focusClassName="dt-focus"
            noFocusRing
            {...handlers}
            onGamepadFocus={onFocus}
        >
            <div className="dt-label">{label}</div>
            <div className="dt-seg">
                {choices.map((c, i) => (
                    <span key={c.data} className={i === at ? 'dt-on' : ''} onClick={(e) => { e.stopPropagation(); pick(i); }}>{c.label}</span>
                ))}
            </div>
            {hint && <div className="dt-hint">{hint}</div>}
        </Focusable>
    );
};

// A pad can be touched or pressed down, and the two are different buttons.
const PAD_TEXT: Record<string, string> = {
    LEFT_PAD_TOUCH: t('pad.leftTouch'),
    RIGHT_PAD_TOUCH: t('pad.rightTouch'),
    LEFT_PAD_CLICK: t('pad.leftClick'),
    RIGHT_PAD_CLICK: t('pad.rightClick'),
};
export const keyName = (name: string): string => PAD_TEXT[name] ?? KEY_TEXT[name] ?? name;

const PadWord: VFC<{ text: string }> = ({ text }) => {
    const how = text.match(/^(.*) (touch|click)$/);
    return how ? <>{how[1]} <em>{how[2]}</em></> : <>{text}</>;
};

export const KeyCaps: VFC<{ names: string[]; off?: boolean }> = ({ names, off }) => names.length === 0 ? <span>{t('common.none')}</span> : (
    <div className={`dt-key ${off ? 'dt-disabled' : ''}`}>
        {names.map((name, i) => <span key={name}>{i > 0 && <i>+</i>}<PadWord text={keyName(name)} /></span>)}
    </div>
);

export const KeyRow: VFC<RowProps & { names: string[]; onActivate: () => void; onClear?: () => void }> = ({ names, onActivate, onClear, ...text }) => {
    const row = useRef<HTMLDivElement>(null);
    return (
        <Focusable className="dt-pair" flow-children="horizontal">
            <Focusable ref={row} className="dt-row" focusClassName="dt-focus" noFocusRing onActivate={onActivate} onOKActionDescription={t('common.change')}>
                <Label {...text} />
                <div className="dt-value"><KeyCaps names={names} /></div>
            </Focusable>
            {onClear && names.length > 0 && (
                // The cross goes away with the button, so the focus moves off it first.
                <Focusable className="dt-clear" focusClassName="dt-focus" noFocusRing onActivate={() => { row.current?.focus(); onClear(); }} onOKActionDescription={t('common.clear')}>
                    <BsXLg size={11} />
                </Focusable>
            )}
        </Focusable>
    );
};

export const ActButton: VFC<{ kind?: 'quiet' | 'amber' | 'square'; icon?: ReactNode; children?: ReactNode; onActivate?: () => void; actionName?: string; preferred?: boolean; autoFocus?: boolean; badge?: number; warn?: boolean; news?: boolean }> = ({ kind, icon, children, onActivate, actionName, preferred, autoFocus, badge, warn, news }) => (
    <Focusable
        className={`dt-act ${kind ? `dt-${kind}` : ''}`}
        focusClassName="dt-focus"
        noFocusRing
        preferredFocus={preferred}
        {...(autoFocus ? AUTO_FOCUS : {})}
        onActivate={onActivate}
        onOKActionDescription={actionName}
    >
        {icon}
        {children !== undefined && <span>{children}</span>}
        {(warn || news) && <div className={`dt-dot ${warn ? 'dt-warn' : 'dt-news'}`} />}
        {!!badge && <div className="dt-badge">{badge > 99 ? '99+' : badge}</div>}
    </Focusable>
);
