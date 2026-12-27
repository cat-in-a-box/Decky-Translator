export const languageOptions = [
    { label: "🌐 Auto-detect", data: "auto" },
    { label: "🇸🇦 Arabic", data: "ar" },
    { label: "🇧🇦 Bosnian", data: "bs" },
    { label: "🇧🇬 Bulgarian", data: "bg" },
    { label: "🇨🇳 Chinese (Simplified)", data: "zh-CN" },
    { label: "🇹🇼 Chinese (Traditional)", data: "zh-TW" },
    { label: "🇭🇷 Croatian", data: "hr" },
    { label: "🇨🇿 Czech", data: "cs" },
    { label: "🇩🇰 Danish", data: "da" },
    { label: "🇳🇱 Dutch", data: "nl" },
    { label: "🇬🇧 English", data: "en" },
    { label: "🇫🇮 Finnish", data: "fi" },
    { label: "🇫🇷 French", data: "fr" },
    { label: "🇩🇪 German", data: "de" },
    { label: "🇬🇷 Greek", data: "el" },
    // Not every engine reads it, so it is never the language of the game.
    { label: "🇮🇱 Hebrew", data: "he", targetOnly: true },
    { label: "🇮🇳 Hindi", data: "hi" },
    { label: "🇭🇺 Hungarian", data: "hu" },
    { label: "🇮🇩 Indonesian", data: "id" },
    { label: "🇮🇹 Italian", data: "it" },
    { label: "🇯🇵 Japanese", data: "ja" },
    { label: "🇰🇷 Korean", data: "ko" },
    { label: "🇳🇴 Norwegian", data: "no" },
    { label: "🇵🇱 Polish", data: "pl" },
    { label: "🇵🇹 Portuguese", data: "pt" },
    { label: "🇷🇴 Romanian", data: "ro" },
    { label: "🇷🇺 Russian", data: "ru" },
    { label: "🇪🇸 Spanish", data: "es" },
    { label: "🇸🇪 Swedish", data: "sv" },
    { label: "🇹🇭 Thai", data: "th" },
    { label: "🇹🇷 Turkish", data: "tr" },
    { label: "🇺🇦 Ukrainian", data: "uk" },
    { label: "🇻🇳 Vietnamese", data: "vi" }
];

export const cacheProviderLabel = (p: string) => ({
    ct2: "NLLB-200",
    ct2_sugoi: "Sugoi V4",
    freegoogle: "Google Translate",
    googlecloud: "Google Cloud",
    gemini_vision: "Gemini Vision",
} as Record<string, string>)[p] || p || "?";

export const cacheLangFlag = (code: string) => {
    const opt = languageOptions.find(o => o.data === code);
    return opt ? opt.label.split(" ")[0] : code;
};

// compare by word content only, ignoring spacing, punctuation and case
const cacheWordContent = (s: string) => (s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
export const cacheSameText = (a: string, b: string) => cacheWordContent(a) === cacheWordContent(b);

export const cacheLangName = (code: string) => languageOptions.find(o => o.data === code)?.label.split(" ").slice(1).join(" ") ?? code;
