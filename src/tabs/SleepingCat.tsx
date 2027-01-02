// src/tabs/SleepingCat.tsx - What the menu shows while the plugin is off

import { VFC } from "react";
import cat from "../../assets/sleeping-cat.png";
import { t } from "../i18n";

const WORD = t('main.sleeping');
// Steam does not pass the fonts loaded for labels on to this menu, so it asks for the letters of the word itself.
const FONT_URL = `https://fonts.googleapis.com/css2?family=Shantell+Sans:wght@700&text=${encodeURIComponent(WORD)}&display=swap`;

const CSS = `
    /* As tall as the languages with the buttons under them, so Ko-fi stays in place when the mode changes. */
    .dt-asleep { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 18px; box-sizing: border-box; height: 170px; padding-bottom: 38px; color: #dcdedf; font: 700 12.1px/16px 'Shantell Sans', 'Motiva Sans', sans-serif; }
    .dt-asleep > div { position: relative; opacity: 0.15; }
    .dt-asleep img { display: block; height: 80px; }
    .dt-asleep-z { position: absolute; animation: 5.5s ease-out infinite; }
    @keyframes dt-z1 { 0%, 4% { opacity: 0; transform: scale(0.5); } 14%, 84% { opacity: 1; transform: none; } 94%, 100% { opacity: 0; transform: none; } }
    @keyframes dt-z2 { 0%, 22% { opacity: 0; transform: scale(0.5); } 32%, 84% { opacity: 1; transform: none; } 94%, 100% { opacity: 0; transform: none; } }
    @keyframes dt-z3 { 0%, 40% { opacity: 0; transform: scale(0.5); } 50%, 84% { opacity: 1; transform: none; } 94%, 100% { opacity: 0; transform: none; } }
`;

// Where each letter stands over the cat, smallest first.
const LETTERS = [{ left: 46, top: 8, width: 4 }, { left: 39, top: 0, width: 5.2 }, { left: 47, top: -9, width: 6.4 }];

export const SleepingCat: VFC = () => (
    <div className="dt-asleep">
        <link rel="stylesheet" href={FONT_URL} />
        <style>{CSS}</style>
        <div>
            <img src={cat} />
            {LETTERS.map(({ left, top, width }, i) => (
                <svg key={i} className="dt-asleep-z" style={{ left, top, animationName: `dt-z${i + 1}` }} width={width} height={width * 37.2 / 33} viewBox="0 0 33 37.2" fill="none" stroke="currentColor" strokeWidth={7.8} strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3.8 6L26.8 3.8L5.3 33.3L29.3 31" />
                </svg>
            ))}
        </div>
        <div>{WORD}</div>
    </div>
);
