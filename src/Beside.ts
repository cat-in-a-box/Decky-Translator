// What the game draws beside a line of text: keys, icons and counts that a label leaves alone.

import type { RowLetters, TextRegion } from "./TextRecognizer";

export interface Beside {
    gap: number;      // free image px between it and the text
    past?: number | null;  // set when it may be scenery: the room up to the next thing, null for no end
    text?: string;    // set when it was read, without it the thing is only a wall for the label
    left?: number;
    right?: number;
    count?: boolean;  // a number, which goes to the translator with its caption
    icon?: boolean;   // about as big as a letter, so no wall of a panel
    apart?: boolean;  // a key written out in words, it has a label of its own
}

export type Side = 'before' | 'after';

// The measured rows of a region, counted from another box.
export function lettersFrom(region: TextRegion, rect: TextRegion['rect']): RowLetters[] | undefined {
    const dx = region.rect.left - rect.left, dy = region.rect.top - rect.top;
    return dx || dy ? region.letters?.map(l => ({ ...l, left: l.left + dx, right: l.right + dx, top: l.top + dy, foot: l.foot + dy })) : region.letters;
}

// The key, icon or count that was taken off this end of the text.
export function takenOff(region: TextRegion, side: Side): Beside | undefined {
    const thing = region[side];
    return thing?.text && !thing.apart ? thing : undefined;
}

export const hasTakenOff = (region: TextRegion): boolean => !!takenOff(region, 'before') || !!takenOff(region, 'after');

// The region with everything back in it that was taken off, or only with its counts. The same object when there was nothing.
export function wholeRegion<T extends TextRegion>(region: T, only?: 'counts'): T {
    const wanted = (side: Side) => {
        const thing = takenOff(region, side);
        return thing && (!only || thing.count) ? thing : undefined;
    };
    const before = wanted('before'), after = wanted('after');
    if (!before && !after) return region;
    const join = (text: string) => [before?.text, text, after?.text].filter(Boolean).join(' ');
    const rect = {
        ...region.rect,
        left: Math.min(region.rect.left, before?.left ?? region.rect.left),
        right: Math.max(region.rect.right, after?.right ?? region.rect.right),
    };
    const rows = lettersFrom(region, rect);
    return {
        ...region,
        text: join(region.text),
        translatedText: region.translatedText ? join(region.translatedText) : region.translatedText,
        rect,
        letters: rows?.length === 1 ? [{ ...rows[0], text: join(rows[0].text), left: before ? 0 : rows[0].left, right: after ? rect.right - rect.left : rows[0].right, ink: 0 }] : rows,
        before: before ? undefined : region.before,
        after: after ? undefined : region.after,
    };
}
