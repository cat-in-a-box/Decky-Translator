// StatusTab.tsx - The tab on the top edge that shows what the plugin is doing, and the buttons for it at the bottom

import { Fragment, ReactNode, VFC, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BsExclamationTriangleFill, BsEyeSlashFill, BsTranslate, BsXLg } from "react-icons/bs";
import { CompositionRequest, UIComposition } from "./UIComposition";
import type { ProgressInfo } from "./Input";
import { t } from "./i18n";

// Button names per action, empty when nothing is bound to it.
export type ControlKeys = { toggle: string[]; retry: string[]; close: string[]; closeNeedsHold: boolean };

export type TabStatus =
    | { kind: 'busy'; text: string; fillMs: number }
    | { kind: 'error'; text: string }
    // frozen: the game stands still under the overlay. failed: a retry brought nothing, these are the old labels.
    | { kind: 'picking'; live: boolean; frozen: boolean }
    | { kind: 'translated'; frozen: boolean; failed: boolean }
    | { kind: 'original'; frozen: boolean }
    | { kind: 'live'; working: boolean }
    | { kind: 'live-starting' | 'live-original' };

// The line around the screen in the colour of the current state.
export type BorderStyle = 'off' | 'square' | 'round';

// Where the tab stands while no text is in its way.
export type TabPlace = 'left' | 'center' | 'right';

export type ScreenRect = { left: number; top: number; right: number; bottom: number };

const LOOKS = {
    blue: { back: '#2479bf', ink: '#ffffff' },
    green: { back: '#23894a', ink: '#ffffff' },
    red: { back: '#cf362c', ink: '#ffffff' },
    grey: { back: '#d4d8e0', ink: '#15181f' },
    dark: { back: '#2b303a', ink: '#ffffff' },
};

const LOOK_OF: Record<TabStatus['kind'], keyof typeof LOOKS> = {
    'busy': 'blue',
    'error': 'red',
    'picking': 'grey',
    'translated': 'blue',
    'original': 'dark',
    'live-starting': 'green',
    'live': 'green',
    'live-original': 'dark',
};

const isLive = (status: TabStatus | null): boolean =>
    status?.kind === 'picking' ? status.live : status?.kind.startsWith('live') ?? false;
const isHidden = (status: TabStatus | null): boolean => status?.kind === 'original' || status?.kind === 'live-original';
const holdLook = (status: TabStatus | null): keyof typeof LOOKS => isLive(status) ? 'green' : 'blue';
// The line around the screenshot and the buttons carries the colour of the tab.
const lineColor = (status: TabStatus | null, held: boolean): string =>
    LOOKS[held ? holdLook(status) : LOOK_OF[status?.kind ?? 'busy']].back;
// A whole number of the display's own pixels, or some sides of the line would come out thicker than others.
const lineWidth = (dpr: number): number => Math.max(1, Math.round(1.33 * dpr)) / dpr;

const MORPH_MS = 230;
// New words wait for this share of the time, until the old ones are nearly gone.
const FRESH_WAIT = 0.3;

const FRAME_ROUND = 12;

// Black behind the round corners blends with the case of the Deck, so the screen itself looks rounded.
export const StatusFrame: VFC<{
    status: TabStatus | null,
    rounded: boolean,
    area: ScreenRect,
    dpr: number,
    subscribeProgress?: (cb: (info: ProgressInfo) => void) => void,
    unsubscribeProgress?: (cb: (info: ProgressInfo) => void) => void,
}> = ({ status, rounded, area, dpr, subscribeProgress, unsubscribeProgress }) => {
    const [held, setHeld] = useState(false);

    useEffect(() => {
        if (!subscribeProgress || !unsubscribeProgress) return;
        const cb = (info: ProgressInfo) => setHeld(info.active);
        subscribeProgress(cb);
        return () => unsubscribeProgress(cb);
    }, [subscribeProgress, unsubscribeProgress]);

    const width = lineWidth(dpr), round = rounded ? FRAME_ROUND : 0;
    return (
        <div
            style={{
                position: 'fixed',
                left: `${area.left}px`,
                top: `${area.top}px`,
                width: `${area.right - area.left}px`,
                height: `${area.bottom - area.top}px`,
                overflow: 'hidden',
                pointerEvents: 'none',
            }}
        >
            {/* The black ends under the middle of the line, or it would show as a dark rim along the curve. */}
            <div style={{ position: 'absolute', inset: `${width / 2}px`, borderRadius: `${round + width / 2}px`, boxShadow: '0 0 0 20px #000' }} />
            <div style={{ position: 'absolute', inset: `${width}px`, borderRadius: `${round}px`, boxShadow: `0 0 0 ${width}px ${lineColor(status, held)}`, transition: `box-shadow ${MORPH_MS}ms ease-out` }} />
        </div>
    );
};

const LEAVE_MS = 160;
// Far enough from the side to keep the tab and the buttons off the round corners.
const EDGE = FRAME_ROUND + 12;
// How long a step may take cannot be known, so its fill slows down on the way and waits for the next step.
const STEP_MS = 5000;
const DONE_MS = 260;
export const RECOGNIZING = t('status.recognizing');
export const TRANSLATING = t('status.translating');
const HEIGHT = 20;
// Width of the concave corner on each side, where the tab grows out of the screen edge.
const WING = 7;
const ROUND = 10;

export const KEY_TEXT: Record<string, string> = {
    LEFT_PAD_TOUCH: 'L',
    RIGHT_PAD_TOUCH: 'R',
    DPAD_UP: '↑',
    DPAD_DOWN: '↓',
    DPAD_LEFT: '←',
    DPAD_RIGHT: '→',
};

const hint = (names: string[], verb: string, { hold = false, lit = false } = {}): ReactNode =>
    names.length > 0 && (
        <span key={verb} className={lit ? 'dt-tab-hint dt-tab-lit' : 'dt-tab-hint'}>
            {hold && <span className="dt-tab-hold">{t('status.hold')}</span>}
            <span className="dt-tab-key">
                {names.map((name, i) => <Fragment key={name}>{i > 0 && <span className="dt-tab-plus">+</span>}{KEY_TEXT[name] ?? name}</Fragment>)}
            </span>
            {verb}
        </span>
    );

// The plugin logo, 16 units high, with fewer lines than the original, whose thin ones blur at this size.
const LOGO = 13;
const GLOBE_R = 4.19;
const LINE = 0.82;
const EQUATOR = 7.8;
// A touch over half: an end exactly at the top of a circle is drawn with a notch.
const ARC_HALF = 181;
const ARC_SHORT = 65;
// How far the arc runs past its place before it settles there, in degrees.
const ARC_OVER = 14;
const BACK_MS = 220;
const TURN_MS = 1090;
const BREATH_MS = 1300;
// The time a line of the globe needs from one rim to the other.
const CROSS_MS = 1640;
// Live can run for hours, and an animation at the full frame rate all that time would cost most of a CPU core.
const LIVE_STEP_MS = 125;
const LIVE_STEP = 5;
const LAP_STEP_MS = 33;
const CHECK_MS = 1000;
const SINE = 'cubic-bezier(0.37, 0, 0.63, 1)';
const SMOOTH = 'cubic-bezier(0.333, 0, 0.667, 1)';

// What the logo shows: the sign inside the arc, what moves, and whether the end of a spin earns a check mark.
type Logo = { sign: 'globe' | 'pause' | 'eye'; motion?: 'spin' | 'turn' | 'lap'; check?: boolean };

// Dashes of a circle 360 long: an arc of this many degrees with its middle on the left.
const arcDash = (degrees: number): string => `0 ${180 - degrees / 2} ${degrees} ${180 - degrees / 2}`;

// A line from pole to pole, turned this many degrees away from the viewer. At the rim it thins out to nothing.
const meridian = (degrees: number): { d: string; strokeWidth: number } => {
    const turn = degrees * Math.PI / 180;
    const x = 3.92 * Math.sin(turn);
    return {
        d: `M8 3.48C${8 + 0.55 * x} 3.48 ${8 + x} 5.51 ${8 + x} 8C${8 + x} 10.49 ${8 + 0.55 * x} 12.52 8 12.52`,
        strokeWidth: LINE * Math.min(1, Math.max(0, 2 * Math.cos(turn))),
    };
};
const meridianFrame = (degrees: number): Keyframe => {
    const { d, strokeWidth } = meridian(degrees);
    return { d: `path("${d}")`, strokeWidth };
};
// Where the lines stand in the logo, with the first one waiting behind the rim for its turn.
const MERIDIANS = [-90, -30, 30];

const turnGlobe = (lines: Element[], degrees: number): void => lines.forEach((line, i) => {
    const { d, strokeWidth } = meridian(MERIDIANS[i] + degrees);
    line.setAttribute('d', d);
    line.setAttribute('stroke-width', String(strokeWidth));
});

// The arc turns by shifting its dashes: a transform would put it on a layer of its own, and that blurs the globe.
const turnedBy = (degrees: number): Keyframe => ({ strokeDashoffset: -degrees });
const FULL_TURN = [turnedBy(0), turnedBy(360)];

const spinLogo = (arc: Element, lines: Element[]): Animation[] => [
    arc.animate(FULL_TURN, { duration: TURN_MS, iterations: Infinity }),
    arc.animate([
        { strokeDasharray: arcDash(ARC_HALF), easing: SINE },
        { strokeDasharray: arcDash(ARC_SHORT), easing: SINE },
        { strokeDasharray: arcDash(ARC_HALF) },
    ], { duration: BREATH_MS, iterations: Infinity }),
    ...lines.map((line, i) => line.animate(
        [-90, -60, -30, 0, 30, 60, 90].map(meridianFrame),
        { duration: CROSS_MS, iterations: Infinity, iterationStart: i / MERIDIANS.length },
    )),
];

// Brings the arc from where it was to its place in the logo and returns how long that takes.
const landArc = (arc: Element, ranMs: number, length: number, over: number, longest: number): number => {
    const speed = 360 / TURN_MS;
    const left = (360 - (ranMs * speed) % 360) % 360;
    const duration = Math.min(longest, Math.max(200, 2.4 * left / speed));
    // This curve starts at the speed the arc already has, and a slope above 3 would carry it past its place.
    const slope = Math.min(3, speed * duration / (left + over));
    const all = duration + (over && BACK_MS);
    arc.animate([
        { ...turnedBy(-left), strokeDasharray: arcDash(length), easing: `cubic-bezier(0.333, ${slope / 3}, 0.667, 1)` },
        { ...turnedBy(over), strokeDasharray: arcDash(ARC_HALF), offset: duration / all, easing: SMOOTH },
        { ...turnedBy(0), strokeDasharray: arcDash(ARC_HALF) },
    ], all);
    return duration;
};

// The logo is also the spinner: its arc runs around the turning globe while there is work.
const LogoMark: VFC<Logo & { className: string }> = ({ sign, motion, check, className }) => {
    const arcRef = useRef<SVGCircleElement>(null);
    const linesRef = useRef<SVGGElement>(null);
    const ranMs = useRef<number | null>(null);
    const turned = useRef(0);
    const landsAt = useRef(0);
    // The sign between the end of a spin and the moment the check mark is gone.
    const [ending, setEnding] = useState<'globe' | 'check' | null>(null);
    const spins = motion === 'spin';
    const turns = motion === 'turn' || motion === 'lap';
    const laps = motion === 'lap';
    const globeLines = () => Array.from(linesRef.current?.children ?? []);

    useLayoutEffect(() => {
        const arc = arcRef.current;
        if (!arc) return;
        if (spins) {
            setEnding('globe');
            const running = spinLogo(arc, globeLines());
            return () => {
                ranMs.current = Number(running[0].currentTime ?? 0);
                running.forEach(a => a.cancel());
            };
        }
        const ran = ranMs.current;
        ranMs.current = null;
        if (ran === null) return;
        const length = ARC_HALF - (ARC_HALF - ARC_SHORT) * (0.5 - 0.5 * Math.cos(2 * Math.PI * ran / BREATH_MS));
        const landing = landArc(arc, ran, length, check ? ARC_OVER : 0, 450);
        landsAt.current = Date.now() + landing;
        turned.current = (ran * 180 / CROSS_MS) % 60;
        if (!turns) {
            globeLines().forEach((line, i) => line.animate(
                [meridianFrame(MERIDIANS[i] + turned.current), meridianFrame(MERIDIANS[i] + 60)],
                { duration: landing, easing: 'ease-out' },
            ));
        }
        if (!check) return;
        const timers = [setTimeout(() => setEnding('check'), landing - 60), setTimeout(() => setEnding(null), landing + CHECK_MS)];
        return () => timers.forEach(clearTimeout);
    }, [spins]);

    useLayoutEffect(() => {
        if (!turns) return;
        const lines = globeLines();
        const timer = setInterval(() => {
            turned.current = (turned.current + LIVE_STEP) % 60;
            turnGlobe(lines, turned.current);
        }, LIVE_STEP_MS);
        turnGlobe(lines, turned.current);
        return () => {
            clearInterval(timer);
            turned.current = 0;
            turnGlobe(lines, 0);
        };
    }, [turns]);

    useLayoutEffect(() => {
        const arc = arcRef.current;
        if (!laps || !arc) return;
        const startsAt = Math.max(Date.now(), landsAt.current);
        const timer = setInterval(() => {
            const ran = Date.now() - startsAt;
            if (ran > 0) arc.style.strokeDashoffset = String(-ran * 360 / TURN_MS);
        }, LAP_STEP_MS);
        return () => {
            clearInterval(timer);
            arc.style.strokeDashoffset = '';
            const ran = Date.now() - startsAt;
            if (ran > 0) landsAt.current = Date.now() + landArc(arc, ran, ARC_HALF, 0, 700);
        };
    }, [laps]);

    const shown = spins ? 'globe' : (check && ending) || sign;
    const on = (visible: boolean) => visible ? 'dt-tab-sign dt-tab-on' : 'dt-tab-sign';
    return (
        <svg className={`dt-tab-logo ${className}`} width={LOGO} height={LOGO} viewBox="0 0 16 16" fill="none">
            <mask id="dt-tab-globe">
                <circle cx="8" cy="8" r={GLOBE_R} fill="#fff" />
                <path d={`M3 ${EQUATOR}H13`} stroke="#000" strokeWidth={LINE} />
                <g ref={linesRef} stroke="#000">{MERIDIANS.map(at => <path key={at} {...meridian(at)} />)}</g>
            </mask>
            <g className={on(shown === 'globe' || shown === 'check')}>
                <circle
                    ref={arcRef}
                    cx="8" cy="8" r="6.63" pathLength="360"
                    stroke="currentColor" strokeWidth="2.73" strokeDasharray={arcDash(ARC_HALF)}
                />
            </g>
            <rect className={on(shown === 'globe')} width="16" height="16" fill="currentColor" mask="url(#dt-tab-globe)" />
            <path
                className={`dt-tab-check ${on(shown === 'check')}`}
                d="M5.74 8.32L7.36 10.04L10.47 6.28" pathLength="1"
                stroke="currentColor" strokeWidth="1.67" strokeLinecap="round" strokeLinejoin="round"
            />
            <g className={on(shown === 'eye')}><BsEyeSlashFill size={16} /></g>
            <path className={`dt-tab-bars ${on(shown === 'pause')}`} d="M4.92 4.6V11M10.67 4.6V11" stroke="currentColor" strokeWidth="3.28" strokeLinecap="round" />
        </svg>
    );
};

// Room for the logo, which is drawn apart from the words so that it lives on when they change.
const logoRoom = <span style={{ width: `${LOGO}px` }} />;

const logoOf = (status: TabStatus): Logo | undefined => {
    switch (status.kind) {
        case 'busy':
        case 'live-starting':
            return { sign: 'globe', motion: 'spin' };
        case 'translated':
            return { sign: status.frozen ? 'pause' : 'globe', check: !status.failed };
        case 'original':
            return { sign: status.frozen ? 'pause' : 'eye' };
        case 'picking':
            return { sign: status.frozen ? 'pause' : 'globe' };
        case 'live':
            return { sign: 'globe', motion: status.working ? 'lap' : 'turn' };
        case 'live-original':
            return { sign: 'eye' };
    }
    return undefined;
};

// The part of the tab a running step leaves dark, because only a finished translation fills it all.
const darkPart = (status: TabStatus | null): number =>
    status?.kind !== 'busy' ? 0 : status.text === RECOGNIZING ? 0.4 : 0.06;

// These words follow each other within seconds, so they share one width and the tab keeps its size.
const STEADY_WORDS = [RECOGNIZING, TRANSLATING, t('status.translated'), t('status.original')];
const steady = (word: string): ReactNode => (
    <span className="dt-tab-steady">
        {STEADY_WORDS.map(w => <span key={w} style={{ visibility: w === word ? undefined : 'hidden' }}>{w}</span>)}
    </span>
);

const tabContent = (status: TabStatus): ReactNode => {
    switch (status.kind) {
        case 'busy':
            return <>{logoRoom}{STEADY_WORDS.includes(status.text) ? steady(status.text) : status.text}</>;
        case 'picking':
            return <>{logoRoom}{status.live && status.frozen ? t('status.paused') : t('status.pickWords')}</>;
        case 'error':
            return <><BsExclamationTriangleFill size={11} /><span className="dt-tab-text">{status.text}</span></>;
        case 'translated':
            return <>{logoRoom}{steady(t('status.translated'))}</>;
        case 'original':
            return <>{logoRoom}{steady(t('status.original'))}</>;
        case 'live-starting':
            return <>{logoRoom}{t('status.startingLive')}</>;
        case 'live':
        case 'live-original':
            return <>{logoRoom}{t('status.live')}</>;
    }
};

type HeldButton = 'toggle' | 'close' | null;

// The buttons that work in a state.
const hintsOf = (status: TabStatus | null, keys: ControlKeys, held: HeldButton): ReactNode[] => {
    const toggle = (verb: string) => hint(keys.toggle, verb, { lit: held === 'toggle' });
    const close = (verb: string) => hint(keys.close, verb, { hold: keys.closeNeedsHold, lit: held === 'close' });
    const all = (): ReactNode[] => {
        switch (status?.kind) {
            case 'translated':
                return [toggle(t('status.original')), hint(keys.retry, t('status.retry')), close(t('status.close'))];
            case 'original':
                return [toggle(t('status.show')), hint(keys.retry, t('status.retry')), close(t('status.close'))];
            case 'live':
                return [toggle(t('status.original')), close(t('status.stop'))];
            case 'live-original':
                return [toggle(t('status.show')), close(t('status.stop'))];
        }
        return [];
    };
    return all().filter(Boolean);
};

// The two rounded ends. With a plain middle between them the shape fits any width, also while it is changing.
const END = WING + ROUND;
const endMask = (path: string): string =>
    `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${END}" height="${HEIGHT}"><path d="${path}"/></svg>`)}")`;
const LEFT_END = endMask(`M0 0A${WING} ${WING} 0 0 1 ${WING} ${WING}V${HEIGHT - ROUND}A${ROUND} ${ROUND} 0 0 0 ${END} ${HEIGHT}V0Z`);
const RIGHT_END = endMask(`M${END} 0A${WING} ${WING} 0 0 0 ${ROUND} ${WING}V${HEIGHT - ROUND}A${ROUND} ${ROUND} 0 0 1 0 ${HEIGHT}V0Z`);

const TAB_CSS = `
    .dt-tab, .dt-tab-foot { position: absolute; height: ${HEIGHT}px; font: 700 8.67px/1 "Motiva Sans", system-ui, sans-serif; letter-spacing: 0.06em; text-transform: uppercase; white-space: nowrap; }
    .dt-tab { top: 0; color: var(--dt-tab-ink); transition: color ${MORPH_MS}ms ease-out; animation: dtTabIn 200ms cubic-bezier(0.2, 0.8, 0.3, 1); }
    .dt-tab-out { animation: dtTabOut ${LEAVE_MS}ms ease-in forwards; }
    .dt-tab-moves { transition: left ${MORPH_MS}ms ease-out, width ${MORPH_MS}ms ease-out, color ${MORPH_MS}ms ease-out; }
    .dt-tab-shade { position: absolute; inset: 0; filter: drop-shadow(0 1px 2.5px rgba(0, 0, 0, 0.5)); }
    .dt-tab-shape { position: absolute; inset: 0; background-color: var(--dt-tab-back); transition: background-color ${MORPH_MS}ms ease-out; mask: ${LEFT_END} left / ${END}px 100% no-repeat, linear-gradient(#000, #000) center / calc(100% - ${2 * END - 2}px) 100% no-repeat, ${RIGHT_END} right / ${END}px 100% no-repeat; }
    .dt-tab-slot { position: absolute; inset: 0; display: flex; justify-content: center; }
    .dt-tab-side { justify-content: flex-start; padding-left: ${WING}px; }
    .dt-tab-logo { position: absolute; top: 4px; left: ${WING + 10}px; overflow: visible; will-change: transform; }
    .dt-tab-sign { opacity: 0; transition: opacity 120ms linear; }
    .dt-tab-sign.dt-tab-on { opacity: 1; transition: opacity 270ms ${SMOOTH} 70ms; }
    .dt-tab-check { stroke-dasharray: 1; stroke-dashoffset: 1; transition: opacity 120ms linear, stroke-dashoffset 0s 120ms; }
    .dt-tab-check.dt-tab-on { stroke-dashoffset: 0; transition: opacity 0s 70ms, stroke-dashoffset 270ms ${SMOOTH} 70ms; }
    .dt-tab-bars { transform: scaleY(0.35); transform-origin: 8px 7.8px; }
    .dt-tab-bars.dt-tab-on { transform: none; transition: opacity 270ms ${SMOOTH} 70ms, transform 270ms ${SMOOTH} 70ms; }
    .dt-tab-row { flex: none; display: flex; align-items: center; gap: 6px; box-sizing: border-box; height: 100%; padding: 1px 10px 0; }
    .dt-tab-fresh { animation: dtTabFresh ${MORPH_MS}ms linear; }
    .dt-tab-ghost { animation: dtTabGhost 90ms linear forwards; }
    .dt-tab svg { display: block; flex: none; }
    .dt-tab-foot { bottom: 0; display: flex; align-items: center; gap: 10px; box-sizing: border-box; padding: 0 10px; isolation: isolate; color: #ffffff; font-weight: 400; animation: dtFootIn 320ms cubic-bezier(0.2, 0.8, 0.3, 1); }
    .dt-tab-foot-out { animation: dtFootOut ${LEAVE_MS}ms ease-in forwards; }
    .dt-tab-foot-moves { transition: left ${MORPH_MS}ms ease-out; }
    .dt-tab-foot svg { position: absolute; bottom: 0; z-index: -1; overflow: visible; }
    .dt-tab-foot path { transition: stroke ${MORPH_MS}ms ease-out; }
    .dt-tab-hint { display: flex; align-items: center; gap: 4px; }
    .dt-tab-key { box-sizing: border-box; min-width: 13.33px; max-width: 110px; height: 13.33px; padding: 0 3px; border-radius: 4px; background: rgba(255, 255, 255, 0.24); font-weight: 700; line-height: 13.33px; letter-spacing: 0; text-align: center; overflow: hidden; text-overflow: ellipsis; }
    .dt-tab-plus { margin: 0 1.2px; opacity: 0.75; }
    .dt-tab-hold { opacity: 0.8; }
    .dt-tab-lit .dt-tab-key { background: var(--dt-tab-back); color: var(--dt-tab-ink); }
    .dt-tab-text { max-width: 380px; overflow: hidden; text-overflow: ellipsis; line-height: 1.3; }
    .dt-tab-steady { display: grid; justify-items: center; }
    .dt-tab-steady > * { grid-area: 1 / 1; }
    .dt-tab-dim { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.4); transform: scaleX(var(--dt-tab-dark)); transform-origin: right; }
    .dt-tab-work { transition: transform ${STEP_MS}ms cubic-bezier(0.16, 1, 0.3, 1); }
    .dt-tab-done { transition: transform ${DONE_MS}ms ease-out; }
    @starting-style { .dt-tab-work { transform: scaleX(1); } }
    @keyframes dtTabIn { from { transform: translateY(-${HEIGHT + 4}px); } }
    @keyframes dtTabOut { to { transform: translateY(-${HEIGHT + 4}px); } }
    @keyframes dtFootIn { from { transform: translateY(${HEIGHT + 4}px); } }
    @keyframes dtFootOut { to { transform: translateY(${HEIGHT + 4}px); } }
    @keyframes dtTabFresh { 0%, ${100 * FRESH_WAIT}% { opacity: 0; } 100% { opacity: 1; } }
    @keyframes dtTabGhost { to { opacity: 0; } }
`;

const overlapArea = (a: ScreenRect, b: ScreenRect): number =>
    Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));

// The place along an edge of the screen, out of a few, where a strip this wide covers the least text.
const freeCenter = (width: number, from: number, to: number, y: number, obstacles: ScreenRect[], stay: number | null, place: TabPlace = 'center'): number => {
    const room = to - from;
    const middle = from + room / 2, nearLeft = from + room * 0.32, nearRight = from + room * 0.68;
    const left = from + EDGE + width / 2, right = to - EDGE - width / 2;
    const slots = {
        left: [left, nearLeft, middle, nearRight, right],
        center: [middle, nearLeft, nearRight, left, right],
        right: [right, nearRight, middle, nearLeft, left],
    }[place];
    // The strip keeps its place unless something now sits under it.
    if (stay !== null) slots.unshift(stay);
    let center = slots[0];
    let least = Infinity;
    for (const x of slots) {
        const area = { left: x - width / 2, right: x + width / 2, top: y, bottom: y + HEIGHT };
        const covered = obstacles.reduce((sum, o) => sum + overlapArea(area, o), 0);
        if (covered < least) {
            least = covered;
            center = x;
        }
    }
    return center;
};

// The frame comes up from the bottom edge, around the buttons, and goes back down: the shape of the tab, upside down.
const barLine = (width: number): string => {
    const right = width + 2 * WING;
    return `M0 ${HEIGHT}A${WING} ${WING} 0 0 0 ${WING} ${HEIGHT - WING}V${ROUND}A${ROUND} ${ROUND} 0 0 1 ${END} 0H${right - END}A${ROUND} ${ROUND} 0 0 1 ${right - WING} ${ROUND}V${HEIGHT - WING}A${WING} ${WING} 0 0 0 ${right} ${HEIGHT}`;
};

// The buttons that work at the moment, at the bottom edge of the screen, where Steam lists its own.
const ButtonHints: VFC<{
    status: TabStatus | null,
    keys: ControlKeys,
    held: HeldButton,
    look: { back: string; ink: string },
    // The colour of the frame, which then goes around the buttons too, null when there is no frame.
    line: string | null,
    obstacles: ScreenRect[],
    area: ScreenRect,
    dpr: number,
    scale: number,
}> = ({ status, keys, held, look, line, obstacles, area, dpr, scale }) => {
    const hints = hintsOf(status, keys, held);
    const open = hints.length > 0;
    const footRef = useRef<HTMLDivElement>(null);
    const shown = useRef({ hints, line });
    const placed = useRef<{ center: number; width: number; middle: number } | null>(null);
    const [box, setBox] = useState({ left: 0, width: 0, moves: false });
    // Stays for a moment after the last button is gone, to slide out.
    const [drawn, setDrawn] = useState(false);

    useLayoutEffect(() => {
        if (open) shown.current = { hints, line };
    });

    useLayoutEffect(() => {
        if (open) {
            setDrawn(true);
            return;
        }
        const timer = setTimeout(() => setDrawn(false), LEAVE_MS);
        return () => clearTimeout(timer);
    }, [open]);

    useLayoutEffect(() => {
        const foot = footRef.current;
        if (!open || !foot) {
            placed.current = null;
            return;
        }
        // Sides that fall between two pixels of the display would blur, and look wider than the rest of the line.
        const whole = (x: number) => Math.round(x * dpr) / dpr;
        const width = whole(foot.getBoundingClientRect().width / scale);
        const last = placed.current;
        const middle = (area.left + area.right) / 2;
        const center = freeCenter(width, area.left, area.right, area.bottom - HEIGHT, obstacles, last?.middle === middle ? last.center : null);
        placed.current = { center, width, middle };
        // With new words the width jumps, and a place that glides after it would look like a wobble.
        setBox({ left: whole(center - width / 2), width, moves: last?.width === width });
    }, [open, status?.kind, keys, obstacles, area.left, area.right, area.bottom, dpr]);

    if (!open && !drawn) return null;
    const drawnNow = open ? { hints, line } : shown.current;
    const width = lineWidth(dpr);
    const wing = Math.ceil(WING * dpr) / dpr;
    // A line an odd number of pixels wide has its middle in the middle of a pixel.
    const halfPixel = Math.round(width * dpr) % 2 / 2 / dpr;
    return (
        <div style={{ position: 'fixed', top: `${area.bottom}px`, left: 0, width: '100vw', height: 0, zIndex: 8003, pointerEvents: 'none' }}>
            <div
                ref={footRef}
                className={['dt-tab-foot', !open && 'dt-tab-foot-out', box.moves && 'dt-tab-foot-moves'].filter(Boolean).join(' ')}
                style={{ left: `${box.left}px`, ['--dt-tab-back' as any]: look.back, ['--dt-tab-ink' as any]: look.ink }}
            >
                <svg width={box.width + 2 * wing} height={HEIGHT} style={{ left: `${-wing}px` }}>
                    <path d={`${barLine(box.width)}Z`} fill="#0f121b" transform={`translate(${wing - WING} 0)`} />
                    {drawnNow.line && (
                        <path d={barLine(box.width)} fill="none" stroke={drawnNow.line} strokeWidth={width} transform={`translate(${wing - WING + halfPixel} ${-width / 2})`} />
                    )}
                </svg>
                {drawnNow.hints}
            </div>
        </div>
    );
};

// Hiding the translation is not a new tab, so it stays where it is.
const tabKind = (status: TabStatus): string =>
    status.kind === 'original' ? 'translated' : status.kind === 'live-original' ? 'live' : status.kind;

// key changes with every change of the words, while kind says what the tab is about.
type TabView = { kind: string; key: string; look: keyof typeof LOOKS; content: ReactNode; logo?: Logo };

export const StatusTab: VFC<{
    status: TabStatus | null,
    keys: ControlKeys,
    // Whether the status frame is on the screen.
    framed: boolean,
    place: TabPlace,
    // Text on the screen to keep clear of.
    obstacles: ScreenRect[],
    // The part of the screen the picture fills, and how many pixels of the display make a CSS pixel.
    area: ScreenRect,
    dpr: number,
    subscribeProgress?: (cb: (info: ProgressInfo) => void) => void,
    unsubscribeProgress?: (cb: (info: ProgressInfo) => void) => void,
    subscribeToggleHeld?: (cb: (held: boolean) => void) => void,
    unsubscribeToggleHeld?: (cb: (held: boolean) => void) => void,
    // Drawn inside the settings as an example, where nothing may go over the game.
    quiet?: boolean,
    // How much that example is shrunk, for sizes measured on the page.
    scale?: number,
}> = ({ status, keys, framed, place, obstacles, area, dpr, subscribeProgress, unsubscribeProgress, subscribeToggleHeld, unsubscribeToggleHeld, quiet, scale = 1 }) => {
    const [hold, setHold] = useState<ProgressInfo | null>(null);
    const [toggleHeld, setToggleHeld] = useState(false);
    const [box, setBox] = useState<{ left: number; width: number; moves: boolean } | null>(null);
    // The words being replaced, and the tab on its way out, kept only for their animation.
    const [ghost, setGhost] = useState<TabView & { opacity: number } | null>(null);
    const [leaving, setLeaving] = useState<TabView | null>(null);
    const rowRef = useRef<HTMLDivElement>(null);
    const placed = useRef<{ kind: string; place: TabPlace; center: number; middle: number } | null>(null);
    const shown = useRef<TabView | null>(null);
    // When the words on the tab began to fade in, null when they were there at once.
    const freshSince = useRef<number | null>(null);

    useEffect(() => {
        if (!subscribeProgress || !unsubscribeProgress) return;
        const cb = (info: ProgressInfo) => setHold(info.active ? info : null);
        subscribeProgress(cb);
        return () => unsubscribeProgress(cb);
    }, [subscribeProgress, unsubscribeProgress]);

    useEffect(() => {
        if (!subscribeToggleHeld || !unsubscribeToggleHeld) return;
        subscribeToggleHeld(setToggleHeld);
        return () => unsubscribeToggleHeld(setToggleHeld);
    }, [subscribeToggleHeld, unsubscribeToggleHeld]);

    const statusKind = status?.kind ?? null;

    // A retry can start while the last fill is still on the tab, so every run gets a fresh one.
    const busy = statusKind === 'busy';
    const [run, setRun] = useState({ busy, id: 0 });
    if (run.busy !== busy) setRun({ busy, id: busy ? run.id + 1 : run.id });

    const starting = statusKind === 'live-starting';
    // The hold that starts Live fills the tab of its own state, or shows nothing when Live could not start.
    const holding = hold !== null && !(hold.forLive && (starting || !status));
    const inLive = isLive(status);
    const view = ((): TabView | null => {
        if (holding && !inLive && !hold.forDismiss) {
            return { kind: 'translate-hold', key: 'translate-hold', look: 'blue', content: <><BsTranslate size={12} />{t('status.holdToTranslate')}</> };
        }
        if (holding) {
            return { kind: 'close-hold', key: 'close-hold', look: holdLook(status), content: <><BsXLg size={9} />{inLive ? t('status.holdToStop') : t('status.holdToClose')}</> };
        }
        if (!status) return null;
        const kind = tabKind(status);
        return {
            kind,
            key: [kind, status.kind === 'original', 'text' in status && status.text, status.kind === 'picking' && status.frozen].join(' '),
            look: LOOK_OF[status.kind],
            content: tabContent(status),
            logo: logoOf(status),
        };
    })();
    const viewKey = view?.key ?? '';

    useLayoutEffect(() => {
        const before = shown.current;
        const since = freshSince.current;
        freshSince.current = before && view ? performance.now() : null;
        if (!before) return;
        // A finished translate hold is followed by a screenshot, and a tab still sliding away would be on it.
        if (!view && before.kind === 'translate-hold') return;
        const keep = view ? setGhost : setLeaving;
        // Words replaced halfway through their fade go out from there, or they would flash.
        const faded = since === null ? 1 : ((performance.now() - since) / MORPH_MS - FRESH_WAIT) / (1 - FRESH_WAIT);
        keep({ ...before, opacity: Math.min(1, Math.max(0, faded)) });
        const timer = setTimeout(() => keep(null), view ? MORPH_MS : LEAVE_MS);
        return () => { clearTimeout(timer); keep(null); };
    }, [viewKey]);

    // The colour and the sign can change under the same words, and the animation above needs the last ones.
    useLayoutEffect(() => {
        shown.current = view;
    });

    useLayoutEffect(() => {
        const row = rowRef.current;
        if (!view || !row) {
            placed.current = null;
            return;
        }
        const width = row.offsetWidth;
        const last = placed.current;
        const middle = (area.left + area.right) / 2;
        const stays = last?.kind === view.kind && last.place === place && last.middle === middle;
        const center = freeCenter(width, area.left, area.right, area.top, obstacles, stays ? last.center : null, place);
        placed.current = { kind: view.kind, place, center, middle };
        setBox({ left: Math.round(center - width / 2) - WING, width: width + 2 * WING, moves: last !== null });
    }, [viewKey, place, obstacles, area.left, area.right, area.top]);

    const drawn = view ?? leaving;
    const look = LOOKS[drawn?.look ?? 'blue'];
    // Before the words being replaced become the ghost, they are still the last ones shown.
    const replaced = ghost ?? (drawn && shown.current?.key !== drawn.key ? shown.current : null);
    const logo = drawn?.logo ?? replaced?.logo;
    const logoClass = !drawn?.logo ? 'dt-tab-ghost' : replaced && !replaced.logo ? 'dt-tab-fresh' : '';
    const slotClass = (view: TabView) => view.logo ? 'dt-tab-slot dt-tab-side' : 'dt-tab-slot';
    const fillMs = status?.kind === 'busy' ? status.fillMs : 0;
    const tabClass = ['dt-tab', !view && 'dt-tab-out', box?.moves && 'dt-tab-moves'].filter(Boolean).join(' ');
    const tab = drawn && (
        <>
            {/* Overlay level makes Steam pop its own in-game menu during a hold, while Notification composites without it */}
            {!quiet && <CompositionRequest level={UIComposition.Notification} />}
            <div style={{ position: 'fixed', top: `${area.top}px`, left: 0, width: '100vw', height: 0, zIndex: 8003, pointerEvents: 'none' }}>
                <div
                    className={tabClass}
                    style={{
                        left: `${box?.left ?? 0}px`,
                        width: `${box?.width ?? 0}px`,
                        ['--dt-tab-back' as any]: look.back,
                        ['--dt-tab-ink' as any]: look.ink,
                    }}
                >
                    <div className="dt-tab-shade">
                        <div className="dt-tab-shape">
                            {hold && <div className="dt-tab-dim" style={{ transform: `scaleX(${1 - hold.progress})` }} />}
                            {(busy || statusKind === 'translated') && (
                                <div
                                    key={run.id}
                                    className={busy ? 'dt-tab-dim dt-tab-work' : 'dt-tab-dim dt-tab-done'}
                                    style={{
                                        ['--dt-tab-dark' as any]: darkPart(status),
                                        transition: fillMs > 0 ? `transform ${fillMs}ms linear` : undefined,
                                        visibility: hold ? 'hidden' : undefined,
                                    }}
                                />
                            )}
                            {ghost && <div key={ghost.key} className={slotClass(ghost)}><div className="dt-tab-row dt-tab-ghost" style={{ opacity: ghost.opacity }}>{ghost.content}</div></div>}
                            <div className={slotClass(drawn)}>
                                <div key={drawn.key} ref={rowRef} className={ghost ? 'dt-tab-row dt-tab-fresh' : 'dt-tab-row'}>{drawn.content}</div>
                            </div>
                        </div>
                    </div>
                    {logo && <LogoMark {...logo} className={logoClass} />}
                </div>
            </div>
        </>
    );
    // The hints stay mounted when the tab is gone for a moment between two renders, or they could not slide out.
    return (
        <>
            <style>{TAB_CSS}</style>
            {tab}
            <ButtonHints
                scale={scale}
                status={status}
                keys={keys}
                held={view?.kind === 'close-hold' ? 'close' : toggleHeld ? 'toggle' : null}
                look={isHidden(status) ? LOOKS[holdLook(status)] : look}
                line={framed ? lineColor(status, holding) : null}
                obstacles={obstacles}
                area={area}
                dpr={dpr}
            />
        </>
    );
};
