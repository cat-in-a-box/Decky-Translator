// TextTranslator.tsx

import { call } from "@decky/api";
import { TextRegion, NetworkError, ApiKeyError, RateLimitError, ModelNotAvailableError, ErrorResponse } from "./TextRecognizer";
import { logger } from "./Logger";
import type { Ink, LabelLook, Rgb } from "./LabelLook";

// Type guard to check if response is an error
function isErrorResponse(value: unknown): value is ErrorResponse {
    return typeof value === 'object' && value !== null && 'error' in value && 'message' in value;
}

// Include translated text with the original region info
export interface TranslatedRegion extends TextRegion {
    translatedText: string;
    // Live mode: box detected by OCR, translation still in flight -- rendered as a skeleton.
    pending?: boolean;
    // Live mode: id under which the capture helper follows this label's strokes on screen.
    liveId?: number;
    // Live mode: stays the same when the label takes the strokes of a newer read, so the page keeps its element.
    labelKey?: number;
    // Live mode: the helper can follow this label, false leaves it to the coarse block signal.
    tracked?: boolean;
    // Live mode: the text is no longer on screen, so the label is not drawn.
    lost?: boolean;
    // Live mode: when the text's strokes went missing.
    lostAt?: number;
    // Live mode: times the strokes went missing while the text stayed.
    inkFlaps?: number;
    // Live mode: the helper never saw this text, so only reads can vouch for it.
    unseen?: boolean;
    // Live mode: reads in a row that found nothing where this label sits.
    misses?: number;
    // Live mode: the last read found the same words with other numbers on this label's place.
    renumbered?: boolean;
    // Live mode: reads in a row that left out the number at the edge of this label's text.
    numberMisses?: number;
    // Live mode: box of the last read, when it was a little off this label's own.
    reread?: TextRegion['rect'];
    // Live mode: the translation says the same as the screen, so nothing is drawn over it.
    silent?: boolean;
    // Offline translation: the others are shown already, this one is still being translated.
    waiting?: boolean;
    // Live mode: the line grew and its own translation is on the way, so this one is of the shorter read.
    carried?: boolean;
    // Live mode: the text moves on screen, so its strokes cannot be followed and only reads vouch for it.
    adrift?: boolean;
    // The translator gave nothing back for this text, so translatedText is the source.
    failed?: boolean;
    // Live mode: failed requests so far, and when to ask again.
    tries?: number;
    retryAt?: number;
    // Colours sampled where the text stood.
    look?: LabelLook | null;
    // Live mode: the text colour the first look gave after these inks were read. Another one later means the game repainted the text.
    inkedAs?: Rgb;
    // Live mode: other inks the last read found in this text.
    reinked?: Ink[][];
}

export class TextTranslator {
    private targetLanguage: string;
    private inputLanguage: string = "auto"; // Default to auto-detect

    constructor(initialLanguage: string = "en") {
        this.targetLanguage = initialLanguage;
    }

    setTargetLanguage(language: string): void {
        this.targetLanguage = language;
    }

    getTargetLanguage(): string {
        return this.targetLanguage;
    }

    // New methods for input language
    setInputLanguage(language: string): void {
        this.inputLanguage = language;
    }

    getInputLanguage(): string {
        return this.inputLanguage;
    }

    // Cache-only probe: instant answers for cached regions, translatedText stays null on misses.
    async translateCachedOnly(textRegions: TextRegion[]): Promise<TranslatedRegion[] | null> {
        try {
            if (!textRegions.length) return [];
            const response = await call<[TextRegion[], string, string], TranslatedRegion[] | null>(
                'translate_cached_only',
                textRegions,
                this.targetLanguage,
                this.inputLanguage
            );
            return Array.isArray(response) ? response : null;
        } catch (error) {
            logger.warn('TextTranslator', 'Cache-only translate failed', error);
            return null;
        }
    }

    // Drops cached translations the user rejected with a retry, so they can't come back later either.
    async evictCached(texts: string[]): Promise<void> {
        if (!texts.length) return;
        try {
            await call<[string[], string, string], any>('evict_translation_cache', texts, this.targetLanguage, this.inputLanguage);
        } catch (error) {
            logger.warn('TextTranslator', 'Cache eviction failed', error);
        }
    }

    // Where the words in a colour of their own went in each translation, null where no answer came.
    async findInkWords(textRegions: TextRegion[]): Promise<(Record<string, string[]> | null)[] | null> {
        try {
            const answers = await call<[TextRegion[], string, string], (Record<string, string[]> | null)[] | null>('find_ink_words', textRegions, this.targetLanguage, this.inputLanguage);
            return Array.isArray(answers) && answers.length === textRegions.length ? answers : null;
        } catch (error) {
            logger.warn('TextTranslator', 'Looking up coloured words failed', error);
            return null;
        }
    }

    // Shorter ways to say what each [source, translation] pair says, null where no answer came.
    async shorterTranslations(pairs: [string, string][]): Promise<(string[] | null)[]> {
        try {
            const answers = await call<[[string, string][], string, string], (string[] | null)[] | null>('shorter_translations', pairs, this.targetLanguage, this.inputLanguage);
            return Array.isArray(answers) && answers.length === pairs.length ? answers : pairs.map(() => null);
        } catch (error) {
            logger.warn('TextTranslator', 'Shorter translations failed', error);
            return pairs.map(() => null);
        }
    }

    // The labels of the running translation that are ready, from the given one on, each with its place among the regions.
    async translatedSoFar(since: number): Promise<[number, TranslatedRegion][]> {
        try {
            const answer = await call<[number], [number, TranslatedRegion][] | null>('translated_so_far', since);
            return Array.isArray(answer) ? answer : [];
        } catch (error) {
            logger.warn('TextTranslator', 'Asking for finished labels failed', error);
            return [];
        }
    }

    // fresh: retry pass that skips the cache and replaces its entries with the new result
    async translateText(textRegions: TextRegion[], fresh: boolean = false): Promise<TranslatedRegion[]> {
        try {
            // Skip translation if there's nothing to translate
            if (!textRegions.length) {
                return [];
            }

            // Call the Python backend method for translation, now including input language
            const response = await call<[TextRegion[], string, string, boolean], TranslatedRegion[] | ErrorResponse>(
                'translate_text',
                textRegions,
                this.targetLanguage,
                this.inputLanguage,
                fresh
            );

            if (response) {
                // Check for error response (network error, API key error)
                if (isErrorResponse(response)) {
                    const errorResponse = response as ErrorResponse;
                    if (errorResponse.error === 'network_error') {
                        logger.error('TextTranslator', `Network error: ${errorResponse.message}`);
                        throw new NetworkError(errorResponse.message);
                    }
                    if (errorResponse.error === 'api_key_error') {
                        logger.error('TextTranslator', `API key error: ${errorResponse.message}`);
                        throw new ApiKeyError(errorResponse.message);
                    }
                    if (errorResponse.error === 'model_not_available') {
                        logger.error('TextTranslator', `Model not available: ${errorResponse.message}`);
                        throw new ModelNotAvailableError(errorResponse.message);
                    }
                    if (errorResponse.error === 'rate_limit_error') {
                        logger.error('TextTranslator', `Rate limit error: ${errorResponse.message}`);
                        throw new RateLimitError(errorResponse.message);
                    }
                    logger.error('TextTranslator', `Error from backend: ${errorResponse.error} - ${errorResponse.message}`);
                    // Return original text on error
                    return textRegions.map(region => ({
                        ...region,
                        translatedText: region.text,
                        failed: true
                    }));
                }

                return response as TranslatedRegion[];
            }

            logger.error('TextTranslator', 'Failed to translate text');

            // If translation fails, at least return the original text
            return textRegions.map(region => ({
                ...region,
                translatedText: region.text,
                failed: true
            }));
        } catch (error) {
            // Re-throw known errors to be handled by caller
            if (error instanceof NetworkError || error instanceof ApiKeyError || error instanceof RateLimitError || error instanceof ModelNotAvailableError) {
                throw error;
            }
            logger.error('TextTranslator', 'Text translation error', error);
            // Return the original text if translation fails
            return textRegions.map(region => ({
                ...region,
                translatedText: region.text
            }));
        }
    }
}