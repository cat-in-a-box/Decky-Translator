// src/tabs/LookPreview.tsx - The look settings on frames of games, drawn by the overlay itself

import { VFC, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Settings, buildControlKeys } from "../SettingsContext";
import { TranslatedTextOverlay } from "../Overlay";
import { TranslatedRegion } from "../TextTranslator";
import { TextRecognizer } from "../TextRecognizer";
import { ensureFontLoaded } from "../fonts";
import { logger } from "../Logger";
import { MIN_LABEL_OPACITY } from "../LabelLook";
import { ModeChip } from "./Rows";
import { asksShorter } from "./engines";
import { FRAME_URLS, PreviewFrame, frameText } from "./previewText";
import { t } from "../i18n";

// Every frame is a whole 1280 x 800 screen, so the overlay draws it at the size it has in a game.
const FRAME = { width: 1280, height: 800 };
const HEIGHT = 170;
export const ZOOMS = [1, 1.5, 2, 3];

// What the preview looks at: the quest note, or the place where a row of Look shows.
export type PreviewSpot = 'quest' | 'border' | 'tab' | 'hints' | 'grow' | 'join' | 'shorter';
// Per spot: the frame, its point that stays at a share of the window, and its size (as in a game, or window px per frame px),
// magnified: laid out as in a game and then enlarged, or a text too long for its button would fit there.
const SPOTS: Record<PreviewSpot, { frame: PreviewFrame; x: number; y: number; at: [number, number]; size: 'game' | number; magnified?: boolean; window?: { width: number; height: number } }> = {
    quest: { frame: 'witcher', x: 43, y: 420, at: [0.045, 0.5], size: 'game' },
    border: { frame: 'corner', x: 0, y: 0, at: [0, 0], size: 'game', magnified: true },
    // The whole width of the screen, or the preview would not tell the middle from the sides.
    tab: { frame: 'corner', x: 640, y: 0, at: [0.5, 0], size: 0.2156 },
    hints: { frame: 'witcher', x: 640, y: 800, at: [0.5, 1], size: 'game' },
    grow: { frame: 'animalCrossing', x: 1058, y: 592, at: [0.6, 0.5], size: 0.26 },
    join: { frame: 'witcherPl', x: 1145, y: 244, at: [0.5, 0], size: 0.62, window: { width: 220, height: 310 } },
    shorter: { frame: 'takeAll', x: 640, y: 400, at: [0.5, 0.5], size: 1.15, magnified: true },
};

const CSS = `
    .dt-pv-fit { margin: 0 auto; }
    .dt-pv { position: relative; border-radius: 6px; overflow: hidden; background: #000000; isolation: isolate; }
    .dt-pv-page { position: absolute; transform-origin: 0 0; }
    .dt-pv-tab { position: absolute; top: 0; left: 50%; display: flex; transform: translateX(-50%); }
    .dt-pv-zoom { position: absolute; right: 6px; bottom: 6px; padding: 0 6px; border-radius: 4px; background: rgba(0, 0, 0, 0.65); color: #ffffff; font-size: 12px; line-height: 18px; font-weight: 700; }
    .dt-pv-half { position: absolute; left: 0; top: 0; width: 100%; height: 50%; transition: background 0.25s; }
    .dt-pv-half:last-child { top: 50%; }
    .dt-pv-half > span { position: absolute; left: 6px; top: 5px; padding: 0 6px; border-radius: 4px; background: rgba(0, 0, 0, 0.65); color: #ffffff; font-size: 10.5px; line-height: 16px; font-weight: 700; transition: opacity 0.25s; }
    .dt-pv-half.dt-dim { background: rgba(0, 0, 0, 0.62); backdrop-filter: grayscale(0.7); }
    .dt-pv-half.dt-dim > span { opacity: 0.38; }
    .dt-pv-keys { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-top: 8px; font-size: 12px; line-height: 18px; color: #8b929a; }
    .dt-pv-keys > span { display: flex; align-items: center; gap: 6px; cursor: pointer; }
    .dt-pv-keys > .dt-off-key { opacity: 0.4; }
    .dt-pv-keys > .dt-pv-mode { flex: 0 0 100%; }
    .dt-pv-keys b { min-width: 22px; height: 18px; padding: 0 5px; border-radius: 4px; background: rgba(255, 255, 255, 0.18); color: #ffffff; font-size: 10.5px; line-height: 18px; text-align: center; }
`;

// The share of the width where the tab stands, so that zooming in goes there.
const TAB_AT = { left: 0, center: 0.5, right: 1 };

let grouper: TextRecognizer | null = null;

// The overlay reads colours off its picture, and a canvas only gives them for a picture of its own origin.
const pictures = new Map<string, Promise<string>>();
const loadPicture = (url: string): Promise<string> => {
    let data = pictures.get(url);
    if (!data) {
        data = fetch(url)
            .then(response => response.blob())
            .then(blob => new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result));
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(blob);
            }));
        pictures.set(url, data);
        data.catch(() => pictures.delete(url));
    }
    return data;
};

export const LookPreview: VFC<{ settings: Settings; live: boolean; spot: PreviewSpot; zoom: number; onZoom: (zoom: number) => void; onMode?: () => void }> = ({ settings, live, spot, zoom, onZoom, onMode }) => {
    const column = useRef<HTMLDivElement>(null);
    const [picture, setPicture] = useState<{ frame: PreviewFrame; data: string } | null>(null);
    const [page, setPage] = useState<{ width: number; height: number; boxWidth: number } | null>(null);
    const { translatedTextFontFamily: font, targetLanguage } = settings;
    const { frame } = SPOTS[spot];
    // One button twice: with the full translation and with a shorter one, the one in use bright.
    const both = spot === 'shorter', shorter = asksShorter(settings);
    // Nothing of the preview itself may cover the edge of the screen there.
    const wholeEdge = spot === 'border' || spot === 'tab';

    useEffect(() => { ensureFontLoaded(font); }, [font]);

    useEffect(() => {
        let alive = true;
        loadPicture(FRAME_URLS[frame]).then(data => { if (alive) setPicture({ frame, data }); }, error => logger.error('LookPreview', 'Preview frame did not load', error));
        return () => { alive = false; };
    }, [frame]);

    useLayoutEffect(() => {
        const view = column.current?.ownerDocument.defaultView;
        if (view) setPage({ width: view.innerWidth, height: view.innerHeight, boxWidth: column.current?.clientWidth || 276 });
    }, []);

    const view = SPOTS[spot].window ?? { width: page?.boxWidth ?? 276, height: HEIGHT };

    // The window keeps the point of its spot in place and never shows past the edge of the frame.
    const place = useMemo(() => {
        if (!page) return null;
        const { y, size, magnified } = SPOTS[spot];
        const { x, at } = spot === 'tab' ? { x: TAB_AT[settings.tabPlace] * FRAME.width, at: [TAB_AT[settings.tabPlace], 0] } : SPOTS[spot];
        const inGame = Math.min(page.width / FRAME.width, page.height / FRAME.height);
        const wanted = (size === 'game' ? inGame : size) * zoom;
        // Bigger than in a game, the overlay lays out a bigger screen so text stays sharp. Smaller, the page is shrunk.
        const grow = magnified ? 1 : Math.max(1, wanted / inGame), shrink = wanted / inGame / grow;
        const ox = wanted * (page.width / inGame - FRAME.width) / 2, oy = wanted * (page.height / inGame - FRAME.height) / 2;
        const keep = (want: number, low: number, high: number) => low > high ? (low + high) / 2 : Math.min(high, Math.max(low, want));
        return {
            screen: { width: page.width * grow, height: page.height * grow },
            shrink,
            left: keep(at[0] * view.width - (ox + x * wanted), view.width - (ox + FRAME.width * wanted), -ox),
            top: keep(at[1] * view.height - (oy + y * wanted), view.height - (oy + FRAME.height * wanted), -oy),
        };
    }, [page, zoom, spot, settings.tabPlace, view.width, view.height]);
    const step = (by: number) => onZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom) + by))]);

    // A new list makes the overlay read the picture again, so it changes only with the frame, the language and the grouping.
    const regions = useMemo((): TranslatedRegion[] => {
        grouper ??= new TextRecognizer();
        grouper.setGroupingPower(settings.groupingPower);
        return grouper.applyAutoGlue(frameText(frame, targetLanguage)).map(region => ({ ...region, translatedText: region.translatedText ?? region.text }));
    }, [frame, targetLanguage, settings.groupingPower]);
    const keys = useMemo(() => buildControlKeys(settings), [settings]);

    return (
        <div ref={column}>
            <div className="dt-pv-fit" style={{ width: `${view.width}px` }}>
                {/* Round corners of the window itself would hide how the corner of the border looks. */}
                <div className="dt-pv" style={{ height: `${view.height}px`, borderRadius: wholeEdge ? 0 : undefined }}>
                    <style>{CSS}</style>
                    {picture?.frame === frame && place && (
                        <div className="dt-pv-page" style={{ left: `${place.left}px`, top: `${place.top}px`, transform: `scale(${place.shrink})` }}>
                            <TranslatedTextOverlay
                                key={frame}
                                preview
                                previewScreen={place.screen}
                                previewScale={place.shrink}
                                visible
                                imageData={picture.data}
                                regions={regions}
                                loading={false}
                                processingStep=""
                                processingIsError={false}
                                processingCountdownMs={0}
                                translationsVisible
                                fontScale={both ? 1 : settings.fontScale}
                                allowLabelGrowth={!both && settings.allowLabelGrowth}
                                translatedTextAlignment={settings.translatedTextAlignment}
                                translatedTextFontFamily={font}
                                labelLanguage={targetLanguage}
                                labelOpacity={Math.max(MIN_LABEL_OPACITY, settings.labelOpacity) / 100}
                                labelStyle={live ? settings.liveLabelStyle : settings.labelStyle}
                                liveBackdrop={null}
                                borderStyle={both ? 'off' : settings.borderStyle}
                                tabPlace={settings.tabPlace}
                                translatedTextFontStyle={settings.translatedTextFontStyle}
                                liveMode={false}
                                liveFrameDims={null}
                                labelsStale={false}
                                liveStatus={live ? 'on' : null}
                                liveHint={null}
                                userHidden={false}
                                gameFrozen={false}
                                controlKeys={keys}
                            />
                        </div>
                    )}
                    {!both && !wholeEdge && <div className="dt-pv-tab"><ModeChip live={live} /></div>}
                    {!both && <div className="dt-pv-zoom">{zoom}×</div>}
                    {both && <div className={`dt-pv-half ${shorter ? 'dt-dim' : ''}`}><span>{t('look.pv.fullTr')}</span></div>}
                    {both && <div className={`dt-pv-half ${shorter ? '' : 'dt-dim'}`}><span>{t('look.pv.shorter')}</span></div>}
                </div>
                {/* L1, R1 and X reach the page from any row, and a tap works here too. */}
                {!both && <div className="dt-pv-keys">
                    <span className={zoom === ZOOMS[0] ? 'dt-off-key' : ''} onClick={() => step(-1)}><b>L1</b>{t('look.pv.smaller')}</span>
                    <span className={zoom === ZOOMS[ZOOMS.length - 1] ? 'dt-off-key' : ''} onClick={() => step(1)}><b>R1</b>{t('look.pv.bigger')}</span>
                    {onMode && <span className="dt-pv-mode" onClick={onMode}><b>X</b>{t('look.pv.previewFor', { mode: live ? t('mode.screenshot') : t('mode.live') })}</span>}
                </div>}
            </div>
        </div>
    );
};
