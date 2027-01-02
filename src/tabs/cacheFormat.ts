import { t } from "../i18n";

export const languageOptions = [
    { label: t("lang.opt.auto"), data: "auto" },
    { label: t("lang.opt.ar"), data: "ar" },
    { label: t("lang.opt.bs"), data: "bs" },
    { label: t("lang.opt.bg"), data: "bg" },
    { label: t("lang.opt.zh-CN"), data: "zh-CN" },
    { label: t("lang.opt.zh-TW"), data: "zh-TW" },
    { label: t("lang.opt.hr"), data: "hr" },
    { label: t("lang.opt.cs"), data: "cs" },
    { label: t("lang.opt.da"), data: "da" },
    { label: t("lang.opt.nl"), data: "nl" },
    { label: t("lang.opt.en"), data: "en" },
    { label: t("lang.opt.fi"), data: "fi" },
    { label: t("lang.opt.fr"), data: "fr" },
    { label: t("lang.opt.de"), data: "de" },
    { label: t("lang.opt.el"), data: "el" },
    // Not every engine reads it, so it is never the language of the game.
    { label: t("lang.opt.he"), data: "he", targetOnly: true },
    { label: t("lang.opt.hi"), data: "hi" },
    { label: t("lang.opt.hu"), data: "hu" },
    { label: t("lang.opt.id"), data: "id" },
    { label: t("lang.opt.it"), data: "it" },
    { label: t("lang.opt.ja"), data: "ja" },
    { label: t("lang.opt.ko"), data: "ko" },
    { label: t("lang.opt.no"), data: "no" },
    { label: t("lang.opt.pl"), data: "pl" },
    { label: t("lang.opt.pt"), data: "pt" },
    { label: t("lang.opt.ro"), data: "ro" },
    { label: t("lang.opt.ru"), data: "ru" },
    { label: t("lang.opt.es"), data: "es" },
    { label: t("lang.opt.sv"), data: "sv" },
    { label: t("lang.opt.th"), data: "th" },
    { label: t("lang.opt.tr"), data: "tr" },
    { label: t("lang.opt.uk"), data: "uk" },
    { label: t("lang.opt.vi"), data: "vi" }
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
