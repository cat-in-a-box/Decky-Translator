// What the game draws beside a line of text: keys, icons and counts that a label leaves alone.

import type { TextRegion } from "./TextRecognizer";

export interface Beside {
    gap: number;      // free image px between it and the text
    text?: string;    // set when it was read, without it the thing is only a wall for the label
    left?: number;
    right?: number;
    count?: boolean;  // a number, which goes to the translator with its caption
    apart?: boolean;  // a key written out in words, it has a label of its own
}

export type Side = 'before' | 'after';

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
    return {
        ...region,
        text: join(region.text),
        translatedText: region.translatedText ? join(region.translatedText) : region.translatedText,
        rect: {
            ...region.rect,
            left: Math.min(region.rect.left, before?.left ?? region.rect.left),
            right: Math.max(region.rect.right, after?.right ?? region.rect.right),
        },
        before: before ? undefined : region.before,
        after: after ? undefined : region.after,
    };
}
