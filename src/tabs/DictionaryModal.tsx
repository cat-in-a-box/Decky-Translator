import {
    ModalRoot,
    ConfirmModal,
    DialogButton,
    TextField,
    Focusable,
    Menu,
    MenuItem,
    showModal,
    showContextMenu,
} from "@decky/ui";
import { VFC, useState, useEffect, useRef, useMemo, ReactNode } from "react";
import { call, toaster } from "@decky/api";
import {
    HiBookOpen, HiMagnifyingGlass, HiBarsArrowDown, HiEllipsisHorizontal, HiPlay, HiChevronDown,
} from "react-icons/hi2";
import { cacheProviderLabel } from "./cacheFormat";
import { isZhTW, t } from "../i18n";

const DICT_ENTRY_LIMIT = 50000;
const DICT_PAGE_SIZE = 100;
// Mirrors LEARNED_BOX in dictionary.py.
const LEARNED_BOX = 6;

type Entry = {
    source: string;
    translation: string;
    sourceLang: string;
    targetLang: string;
    provider: string;
    note: string;
    createdAt: number;
    context: string;
    appId: number;
    appName: string;
    box: number;
    dueAt: number | null;
    reviews: number;
    lapses: number;
};
type Stats = { total: number; due: number; learned: number; games: number; streak: number };
type Filter = "all" | "learning" | "learned" | "due";
type SortMode = "newest" | "alpha" | "game";
type Direction = "fwd" | "rev" | "mixed";
type ReviewScope = "due" | "all" | "game";

const SORT_LABEL: Record<SortMode, string> = { newest: t('dict.sort.newest'), alpha: t('dict.sort.alpha'), game: t('dict.sort.game') };

const dictKey = (e: Entry) => `${e.sourceLang}|${e.targetLang}|${e.source}`;
const flat = (s: string) => (s || "").replace(/\s+/g, " ").trim();
const isLearned = (e: Entry) => e.box >= LEARNED_BOX;
const endOfToday = () => {
    const d = new Date();
    d.setHours(23, 59, 59, 999);
    return Math.floor(d.getTime() / 1000);
};
const isDue = (e: Entry, eod: number) => !isLearned(e) && (e.dueAt ?? 0) <= eod;

const relativeDate = (ts: number) => {
    if (!ts) return "";
    const days = Math.floor((Date.now() / 1000 - ts) / 86400);
    if (days <= 0) return t('dict.today');
    if (days === 1) return t('dict.yesterday');
    if (days < 30) return t('dict.daysAgo', { days });
    return new Date(ts * 1000).toLocaleDateString(isZhTW() ? 'zh-TW' : [], { day: "numeric", month: "short" });
};
const fullDate = (ts: number) => ts
    ? new Date(ts * 1000).toLocaleString(isZhTW() ? 'zh-TW' : [], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })
    : "";

const highlightWord = (context: string, word: string): ReactNode => {
    const text = flat(context);
    const w = flat(word);
    const at = w ? text.toLowerCase().indexOf(w.toLowerCase()) : -1;
    if (at < 0) return text;
    return (
        <>
            {text.slice(0, at)}
            <span style={{ background: "rgba(242,201,76,0.25)", color: "#fff", borderRadius: "2px", padding: "0 2px" }}>{text.slice(at, at + w.length)}</span>
            {text.slice(at + w.length)}
        </>
    );
};

const Chip: VFC<{ label: string; count?: number; active: boolean; gold?: boolean; onActivate: () => void }> = ({ label, count, active, gold, onActivate }) => {
    const [focused, setFocused] = useState(false);
    const bg = active
        ? (focused ? "#ffffff" : "rgba(255,255,255,0.16)")
        : (focused ? "rgba(255,255,255,0.09)" : (gold ? "rgba(242,201,76,0.14)" : "rgba(255,255,255,0.05)"));
    const color = active
        ? (focused ? "#0a0a0a" : "#ffffff")
        : (focused ? "#e5e5e5" : (gold ? "#f2c94c" : "#8b929a"));
    return (
        <Focusable
            noFocusRing
            onActivate={onActivate}
            onClick={onActivate}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            style={{
                display: "inline-flex", alignItems: "center", gap: "5px", height: "26px", padding: "0 10px",
                borderRadius: "13px", fontSize: "12px", background: bg, color, fontWeight: active ? 600 : 400,
                outline: "none", cursor: "pointer", whiteSpace: "nowrap", transition: "background 0.12s ease, color 0.12s ease",
            }}
        >
            {label}
            {count !== undefined && <span style={{ opacity: 0.65 }}>{count}</span>}
        </Focusable>
    );
};

const EntryEditorModal: VFC<{ entry: Entry; onSave: (translation: string, note: string) => void; closeModal?: () => void }> = ({ entry, onSave, closeModal }) => {
    const [translation, setTranslation] = useState(entry.translation || "");
    const [note, setNote] = useState(entry.note || "");
    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <div style={{ padding: "20px", minWidth: "420px" }}>
                <h2 style={{ marginBottom: "12px" }}>{t('dict.editEntry')}</h2>
                <div style={{ fontSize: "11px", color: "rgba(255,255,255,0.45)", marginBottom: "2px" }}>{t('dict.original')}</div>
                <div style={{ fontSize: "15px", color: "#fff", marginBottom: "12px" }}>{entry.source}</div>
                <TextField label={t('dict.translation')} value={translation} bShowClearAction={true} onChange={(e) => setTranslation(e.target.value)} />
                <TextField label={t('dict.note')} value={note} bShowClearAction={true} onChange={(e) => setNote(e.target.value)} />
                <Focusable style={{ display: "flex", gap: "10px", marginTop: "20px", justifyContent: "flex-end" }}>
                    <DialogButton onClick={closeModal}>{t('common.cancel')}</DialogButton>
                    <DialogButton onClick={() => { onSave(translation.trim(), note.trim()); closeModal?.(); }}>{t('common.save')}</DialogButton>
                </Focusable>
            </div>
        </ModalRoot>
    );
};

const ExportModal: VFC<{ gameId: number; gameName: string; closeModal?: () => void }> = ({ gameId, gameName, closeModal }) => {
    const [onlyGame, setOnlyGame] = useState(gameId > 0);
    const [busy, setBusy] = useState(false);
    const run = async (fmt: "anki" | "csv") => {
        if (busy) return;
        setBusy(true);
        try {
            const res: any = await call<[string, number], any>('export_dictionary', fmt, onlyGame ? gameId : 0);
            if (res?.success) {
                toaster.toast({ title: t('dict.exportedTitle', { count: res.count }), body: res.path, duration: 6000 });
                closeModal?.();
            } else {
                toaster.toast({ title: t('dict.exportFailed'), body: res?.error || t('common.unknownError'), duration: 4000 });
            }
        } finally {
            setBusy(false);
        }
    };
    const rowStyle = { display: "flex", flexDirection: "column" as const, alignItems: "flex-start", gap: "2px", padding: "10px 12px", height: "auto", width: "100%" };
    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <div style={{ padding: "20px", minWidth: "420px" }}>
                <h2 style={{ marginBottom: "12px" }}>{t('dict.exportTitle')}</h2>
                <Focusable style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    <DialogButton onClick={() => run("anki")} style={rowStyle}>
                        <span style={{ fontSize: "14px" }}>Anki (TSV)</span>
                        <span style={{ fontSize: "11px", opacity: 0.6 }}>{t('dict.ankiDesc')}</span>
                    </DialogButton>
                    <DialogButton onClick={() => run("csv")} style={rowStyle}>
                        <span style={{ fontSize: "14px" }}>CSV</span>
                        <span style={{ fontSize: "11px", opacity: 0.6 }}>{t('dict.csvDesc')}</span>
                    </DialogButton>
                </Focusable>
                {gameId > 0 && (
                    <Focusable style={{ display: "flex", gap: "6px", marginTop: "12px", alignItems: "center" }}>
                        <span style={{ fontSize: "11px", color: "rgba(255,255,255,0.45)", marginRight: "4px" }}>{t('dict.scope')}</span>
                        <Chip label={t('dict.allWords')} active={!onlyGame} onActivate={() => setOnlyGame(false)} />
                        <Chip label={t('dict.onlyGame', { name: gameName })} active={onlyGame} onActivate={() => setOnlyGame(true)} />
                    </Focusable>
                )}
                <div style={{ fontSize: "11px", color: "rgba(255,255,255,0.45)", marginTop: "12px" }}>{t('dict.savedPath')}</div>
            </div>
        </ModalRoot>
    );
};

type ReviewState = {
    queue: Entry[];
    idx: number;
    flipped: boolean;
    direction: Direction;
    cardDir: "fwd" | "rev";
    knew: number;
    missed: number;
    requeued: Set<string>;
};

export const DictionaryModal: VFC<{ closeModal?: () => void }> = ({ closeModal }) => {
    const [entries, setEntries] = useState<Entry[] | null>(null);
    const [stats, setStats] = useState<Stats | null>(null);
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState<Filter>("all");
    const [gameId, setGameId] = useState<number>(0);
    const [sort, setSort] = useState<SortMode>("newest");
    const [expanded, setExpanded] = useState<string | null>(null);
    const [page, setPage] = useState(0);
    const [reviewSetup, setReviewSetup] = useState(false);
    const [direction, setDirection] = useState<Direction>("fwd");
    const [scope, setScope] = useState<ReviewScope>("due");
    const [review, setReview] = useState<ReviewState | null>(null);
    const answeringRef = useRef(false);
    const pendingWrite = useRef<Promise<unknown> | null>(null);
    const wrapRef = useRef<HTMLDivElement>(null);
    const trackRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);

    const refreshStats = () => {
        call<[], Stats | null>('get_dictionary_stats').then((s) => setStats(s || null)).catch(() => {});
    };

    useEffect(() => {
        call<[number], Entry[]>('get_dictionary_entries', DICT_ENTRY_LIMIT)
            .then((rows) => setEntries(rows || []))
            .catch(() => setEntries([]));
        refreshStats();
    }, []);

    const all = entries || [];
    const eod = endOfToday();

    const games = useMemo(() => {
        const byId = new Map<number, { id: number; name: string; count: number }>();
        for (const e of all) {
            if (!e.appId || !e.appName) continue;
            const g = byId.get(e.appId) || { id: e.appId, name: e.appName, count: 0 };
            g.count++;
            byId.set(e.appId, g);
        }
        return [...byId.values()].sort((a, b) => b.count - a.count);
    }, [entries]);
    const gameName = games.find(g => g.id === gameId)?.name || "";
    const multiPair = useMemo(() => new Set(all.map(e => `${e.sourceLang}>${e.targetLang}`)).size > 1, [entries]);

    const q = search.trim().toLowerCase();
    const { inGame, counts, shown } = useMemo(() => {
        const inGame = gameId ? all.filter(e => e.appId === gameId) : all;
        const counts = {
            all: inGame.length,
            learning: inGame.filter(e => !isLearned(e)).length,
            learned: inGame.filter(isLearned).length,
            due: inGame.filter(e => isDue(e, eod)).length,
        };
        const filtered = inGame
            .filter(e => filter === "all" ? true : filter === "learned" ? isLearned(e) : filter === "due" ? isDue(e, eod) : !isLearned(e))
            .filter(e => !q || (e.source || "").toLowerCase().includes(q) || (e.translation || "").toLowerCase().includes(q) || (e.note || "").toLowerCase().includes(q));
        const shown = [...filtered].sort((a, b) => {
            if (sort === "alpha") return (a.source || "").localeCompare(b.source || "");
            if (sort === "game" && a.appName !== b.appName) {
                if (!a.appName) return 1;
                if (!b.appName) return -1;
                return a.appName.localeCompare(b.appName);
            }
            return (b.createdAt || 0) - (a.createdAt || 0);
        });
        return { inGame, counts, shown };
    }, [entries, gameId, filter, q, sort, eod]);

    const totalPages = Math.max(1, Math.ceil(shown.length / DICT_PAGE_SIZE));
    const pageItems = shown.slice(page * DICT_PAGE_SIZE, (page + 1) * DICT_PAGE_SIZE);

    useEffect(() => {
        if (page >= totalPages) setPage(totalPages - 1);
    }, [totalPages, page]);

    useEffect(() => { setPage(0); setExpanded(null); }, [filter, gameId, sort, search]);

    useEffect(() => { if (!gameId && scope === "game") setScope("due"); }, [gameId]);

    useEffect(() => {
        const sc = wrapRef.current?.querySelector(".dt-dict-scroll") as HTMLElement | null;
        const track = trackRef.current;
        const thumbEl = thumbRef.current;
        if (!sc || !track || !thumbEl) return;
        const update = () => {
            const h = sc.clientHeight;
            if (!sc.scrollHeight || sc.scrollHeight <= h) {
                track.style.display = "none";
                return;
            }
            track.style.display = "block";
            const height = Math.max(24, h * h / sc.scrollHeight);
            const range = sc.scrollHeight - h;
            const top = range > 0 ? (sc.scrollTop / range) * (h - height) : 0;
            thumbEl.style.height = `${height}px`;
            thumbEl.style.transform = `translateY(${top}px)`;
        };
        update();
        sc.addEventListener("scroll", update);
        return () => sc.removeEventListener("scroll", update);
    }, [entries, stats, sort, page, search, filter, gameId, expanded, review, reviewSetup]);

    const patchEntry = (key: string, patch: Partial<Entry>) => {
        setEntries(prev => prev ? prev.map(x => dictKey(x) === key ? { ...x, ...patch } : x) : prev);
    };

    const failed = (what: string): void => {
        toaster.toast({ title: t('dict.couldnt', { what }), body: t('dict.didntRespond'), duration: 3000 });
    };

    const removeEntry = async (e: Entry) => {
        const res: any = await call<[string, string, string], any>('remove_dictionary_entry', e.sourceLang, e.targetLang, e.source).catch(() => null);
        if (!res?.success) {
            failed(t('dict.act.delete'));
            return;
        }
        setEntries(prev => prev ? prev.filter(x => dictKey(x) !== dictKey(e)) : prev);
        refreshStats();
    };

    const editEntry = (e: Entry) => {
        showModal(
            <EntryEditorModal
                entry={e}
                onSave={async (translation, note) => {
                    const res: any = await call<[string, string, string, string, string], any>('update_dictionary_entry', e.sourceLang, e.targetLang, e.source, translation, note).catch(() => null);
                    if (!res?.success) {
                        failed(t('dict.act.saveEdit'));
                        return;
                    }
                    patchEntry(dictKey(e), { translation: translation || e.translation, note });
                }}
            />
        );
    };

    const toggleLearned = async (e: Entry) => {
        const learned = !isLearned(e);
        const res: any = await call<[string, string, string, boolean], any>('set_dictionary_learned', e.sourceLang, e.targetLang, e.source, learned).catch(() => null);
        if (!res?.success) {
            failed(learned ? t('dict.act.markLearned') : t('dict.act.moveBack'));
            return;
        }
        patchEntry(dictKey(e), { box: learned ? LEARNED_BOX : 0, dueAt: learned ? null : Math.floor(Date.now() / 1000) });
        refreshStats();
    };

    const openRowMenu = (e: Entry, ev: any) => {
        showContextMenu(
            <Menu label={flat(e.source)}>
                <MenuItem onSelected={() => editEntry(e)}>{t('common.edit')}</MenuItem>
                <MenuItem onSelected={() => toggleLearned(e)}>{isLearned(e) ? t('dict.moveToLearning') : t('dict.markAsLearned')}</MenuItem>
                <MenuItem onSelected={() => removeEntry(e)} tone="destructive">{t('common.delete')}</MenuItem>
            </Menu>,
            ev?.currentTarget ?? ev?.target ?? window
        );
    };

    const openGameMenu = (ev: any) => {
        showContextMenu(
            <Menu label={t('dict.game')}>
                <MenuItem onSelected={() => setGameId(0)} selected={gameId === 0}>{t('dict.allGames')}</MenuItem>
                {games.map(g => (
                    <MenuItem key={g.id} onSelected={() => setGameId(g.id)} selected={gameId === g.id}>{g.name} ({g.count})</MenuItem>
                ))}
            </Menu>,
            ev?.currentTarget ?? ev?.target ?? window
        );
    };

    const clearAll = () => {
        showModal(
            <ConfirmModal
                strTitle={t('dict.clearTitle')}
                strDescription={t('dict.clearDesc')}
                strOKButtonText={t('common.clear')}
                bDestructiveWarning={true}
                onOK={async () => {
                    await call<[], any>('clear_dictionary');
                    setEntries([]);
                    refreshStats();
                }}
            />
        );
    };

    const openMoreMenu = (ev: any) => {
        showContextMenu(
            <Menu label={t('main.dictionary')}>
                <MenuItem onSelected={() => showModal(<ExportModal gameId={gameId} gameName={gameName} />)}>{t('dict.exportMenu')}</MenuItem>
                <MenuItem onSelected={clearAll} tone="destructive">{t('dict.clearAll')}</MenuItem>
            </Menu>,
            ev?.currentTarget ?? ev?.target ?? window
        );
    };

    const cycleSort = () => {
        const order: SortMode[] = ["newest", "alpha", "game"];
        setSort(s => order[(order.indexOf(s) + 1) % order.length]);
    };

    const scopeEntries = (s: ReviewScope): Entry[] => {
        if (s === "game") return inGame.filter(e => !isLearned(e));
        if (s === "all") return all.filter(e => !isLearned(e));
        return all.filter(e => isDue(e, eod));
    };

    const pickDir = (d: Direction): "fwd" | "rev" => d === "mixed" ? (Math.random() < 0.5 ? "fwd" : "rev") : d;

    const startReview = () => {
        const pool = scopeEntries(scope);
        if (!pool.length) return;
        const queue = [...pool];
        for (let i = queue.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [queue[i], queue[j]] = [queue[j], queue[i]];
        }
        setReviewSetup(false);
        setReview({ queue, idx: 0, flipped: false, direction, cardDir: pickDir(direction), knew: 0, missed: 0, requeued: new Set() });
    };

    const answer = async (knew: boolean) => {
        if (!review || !review.flipped || answeringRef.current) return;
        answeringRef.current = true;
        const e = review.queue[review.idx];
        // A word missed earlier this session only gets a second look; its box was already set by the first answer.
        const repeat = review.requeued.has(dictKey(e));
        if (!repeat) {
            const write = call<[string, string, string, boolean], any>('record_dictionary_review', e.sourceLang, e.targetLang, e.source, knew).catch(() => null);
            pendingWrite.current = write;
            const res: any = await write;
            if (res?.success) patchEntry(dictKey(e), { box: res.box, dueAt: res.dueAt ?? null, reviews: e.reviews + 1, lapses: e.lapses + (knew ? 0 : 1) });
            else failed(t('dict.act.saveAnswer'));
        }
        answeringRef.current = false;
        setReview(r => {
            if (!r) return r;
            const queue = [...r.queue];
            const requeued = new Set(r.requeued);
            // A missed word comes around once more at the end of this session.
            if (!knew && !requeued.has(dictKey(e))) {
                requeued.add(dictKey(e));
                queue.push(e);
            }
            return { ...r, queue, requeued, idx: r.idx + 1, flipped: false, cardDir: pickDir(r.direction), knew: r.knew + (knew ? 1 : 0), missed: r.missed + (knew ? 0 : 1) };
        });
    };

    const endReview = () => {
        setReview(null);
        // Stats must count the answer that may still be in flight.
        Promise.resolve(pendingWrite.current).finally(refreshStats);
    };

    const pairLabel = (e: Entry, dir: "fwd" | "rev") => {
        const a = (e.sourceLang || "?").toUpperCase(), b = (e.targetLang || "?").toUpperCase();
        return dir === "fwd" ? `${a} → ${b}` : `${b} → ${a}`;
    };
    const sample = all[0];
    const dirLabel = (d: Direction) => {
        if (d === "mixed") return t('dict.mixed');
        if (!sample || multiPair) return d === "fwd" ? t('dict.wordToMeaning') : t('dict.meaningToWord');
        return pairLabel(sample, d);
    };

    const onThumbDown = (e: any) => {
        e.preventDefault();
        const sc = wrapRef.current?.querySelector(".dt-dict-scroll") as HTMLElement | null;
        if (!sc) return;
        const startY = e.clientY;
        const startScroll = sc.scrollTop;
        const track = sc.clientHeight;
        const thumbH = Math.max(24, track * track / sc.scrollHeight);
        const travel = track - thumbH;
        const scrollRange = sc.scrollHeight - track;
        const onMove = (ev: MouseEvent) => {
            if (travel > 0) sc.scrollTop = startScroll + (ev.clientY - startY) * (scrollRange / travel);
        };
        const onUp = () => {
            document.removeEventListener("mousemove", onMove);
            document.removeEventListener("mouseup", onUp);
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
    };

    const pagerButton = (label: string, enabled: boolean, onClick: () => void) => {
        const base = { minWidth: "auto", width: "auto", padding: "4px 14px", fontSize: "12px" };
        return enabled
            ? <DialogButton onClick={onClick} style={base}>{label}</DialogButton>
            : <div style={{ ...base, opacity: 0.3, color: "#8b929a", display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(255,255,255,0.05)", borderRadius: "2px" }}>{label}</div>;
    };

    const headerBtn = { width: "auto", minWidth: "auto", height: "32px", padding: "0 12px", whiteSpace: "nowrap" as const, display: "flex", alignItems: "center", justifyContent: "center", gap: "6px", fontSize: "13px" };
    const squareBtn = { minWidth: "32px", width: "32px", height: "32px", padding: "0", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 };
    const dueCount = stats?.due ?? counts.due;

    const renderReviewSetup = () => {
        const dueN = scopeEntries("due").length, allN = scopeEntries("all").length, gameN = scopeEntries("game").length;
        const canStart = scopeEntries(scope).length > 0;
        return (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px", padding: "4px 0" }}>
                <div>
                    <div style={{ fontSize: "11px", color: "rgba(255,255,255,0.45)", marginBottom: "6px" }}>{t('dict.direction')}</div>
                    <Focusable style={{ display: "flex", gap: "6px" }}>
                        {(["fwd", "rev", "mixed"] as Direction[]).map(d => (
                            <Chip key={d} label={dirLabel(d)} active={direction === d} onActivate={() => setDirection(d)} />
                        ))}
                    </Focusable>
                </div>
                <div>
                    <div style={{ fontSize: "11px", color: "rgba(255,255,255,0.45)", marginBottom: "6px" }}>{t('dict.words')}</div>
                    <Focusable style={{ display: "flex", gap: "6px" }}>
                        <Chip label={t('dict.due')} count={dueN} active={scope === "due"} gold onActivate={() => setScope("due")} />
                        <Chip label={t('dict.allLearning')} count={allN} active={scope === "all"} onActivate={() => setScope("all")} />
                        {gameId > 0 && <Chip label={gameName} count={gameN} active={scope === "game"} onActivate={() => setScope("game")} />}
                    </Focusable>
                </div>
                <Focusable style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                    <DialogButton onClick={() => setReviewSetup(false)} style={headerBtn}>{t('common.back')}</DialogButton>
                    {canStart
                        ? <DialogButton onClick={startReview} style={{ ...headerBtn, color: "#6fcf97" }}><HiPlay style={{ fontSize: "16px" }} /> {t('dict.start')}</DialogButton>
                        : <div style={{ ...headerBtn, opacity: 0.4, background: "rgba(255,255,255,0.05)", borderRadius: "2px" }}>{t('dict.nothingToReview')}</div>}
                </Focusable>
            </div>
        );
    };

    const renderReview = (r: ReviewState) => {
        const done = r.idx >= r.queue.length;
        const cardStyle = {
            background: "rgba(0,0,0,0.35)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: "8px", minHeight: "190px",
            display: "flex", flexDirection: "column" as const, alignItems: "center", justifyContent: "center", textAlign: "center" as const,
            padding: "22px", gap: "8px", outline: "none",
        };
        // B anywhere on the review screen goes back to the list instead of closing the modal.
        const onBack = (ev: any) => { ev?.preventDefault?.(); ev?.stopPropagation?.(); endReview(); };
        const screenStyle = { display: "flex", flexDirection: "column" as const, gap: "12px", overflowY: "auto" as const, minHeight: 0, paddingRight: "4px" };
        if (done) {
            return (
                <Focusable onCancel={onBack} style={screenStyle}>
                    <div style={cardStyle}>
                        <div style={{ fontSize: "24px", fontWeight: 700, color: "#fff" }}>{t('dict.sessionDone')}</div>
                        <div style={{ fontSize: "14px", color: "rgba(255,255,255,0.7)" }}>
                            <span style={{ color: "#6fcf97" }}>{t('dict.knewCount', { count: r.knew })}</span> · <span style={{ color: "#ff8a80" }}>{t('dict.missedCount', { count: r.missed })}</span>
                        </div>
                    </div>
                    <Focusable style={{ display: "flex", justifyContent: "center" }}>
                        <DialogButton onClick={endReview} style={headerBtn}>{t('dict.backToList')}</DialogButton>
                    </Focusable>
                </Focusable>
            );
        }
        const queued = r.queue[r.idx];
        // The queue holds copies from session start; the list entry carries the box updated by earlier answers.
        const e = all.find(x => dictKey(x) === dictKey(queued)) ?? queued;
        const front = r.cardDir === "fwd" ? e.source : e.translation;
        const back = r.cardDir === "fwd" ? e.translation : e.source;
        const progress = r.idx / r.queue.length;
        // Whole OCR lines can be saved as words, so long text steps down instead of overflowing the card.
        const bigSize = (s: string) => s.length > 80 ? "18px" : s.length > 36 ? "24px" : "32px";
        const answerSize = (s: string) => s.length > 80 ? "15px" : s.length > 36 ? "18px" : "22px";
        return (
            <Focusable onCancel={onBack} style={screenStyle}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "12px", color: "rgba(255,255,255,0.55)" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                        <span>{r.idx + 1} / {r.queue.length}</span>
                        <div style={{ width: "120px", height: "4px", borderRadius: "2px", background: "rgba(255,255,255,0.12)", overflow: "hidden" }}>
                            <div style={{ height: "100%", width: `${Math.round(progress * 100)}%`, background: "#f2c94c" }} />
                        </div>
                    </div>
                    <span>{pairLabel(e, r.cardDir)} · {isLearned(e) ? t('dict.learned') : t('dict.box', { n: e.box })}</span>
                </div>
                <Focusable
                    focusClassName="dt-dictcardfocus"
                    onActivate={() => setReview(x => x ? { ...x, flipped: true } : x)}
                    onSecondaryButton={r.flipped ? () => answer(false) : undefined}
                    onSecondaryActionDescription={r.flipped ? t('dict.didntKnow') : undefined}
                    onOptionsButton={r.flipped ? () => answer(true) : undefined}
                    onOptionsActionDescription={r.flipped ? t('dict.knewIt') : undefined}
                    onCancelActionDescription={t('dict.backToList')}
                    style={cardStyle}
                >
                    <div style={{ fontSize: bigSize(front), fontWeight: 700, color: "#fff", lineHeight: 1.15, wordBreak: "break-word" }}>{front}</div>
                    {r.flipped ? (
                        <>
                            <div style={{ fontSize: answerSize(back), color: "#6fcf97", wordBreak: "break-word" }}>{back}</div>
                            {e.note && <div style={{ fontSize: "12px", color: "#d8c97a", fontStyle: "italic" }}>{e.note}</div>}
                            {e.context && flat(e.context) !== flat(e.source) && (
                                <div style={{ fontSize: "13px", color: "rgba(255,255,255,0.6)", maxWidth: "440px" }}>{highlightWord(e.context, e.source)}</div>
                            )}
                        </>
                    ) : (
                        <div style={{ fontSize: "12px", color: "rgba(255,255,255,0.4)", fontStyle: "italic" }}>{t('dict.pressAToShow')}</div>
                    )}
                </Focusable>
                <Focusable style={{ display: "flex", gap: "8px", justifyContent: "center" }}>
                    {r.flipped ? (
                        <>
                            <DialogButton onClick={() => answer(false)} style={{ ...headerBtn, height: "38px", color: "#ff8a80" }}>{t('dict.xDidntKnow')}</DialogButton>
                            <DialogButton onClick={() => answer(true)} style={{ ...headerBtn, height: "38px", color: "#6fcf97" }}>{t('dict.yKnewIt')}</DialogButton>
                        </>
                    ) : (
                        <DialogButton onClick={() => setReview(x => x ? { ...x, flipped: true } : x)} style={{ ...headerBtn, height: "38px" }}>{t('dict.showAnswer')}</DialogButton>
                    )}
                    <DialogButton onClick={endReview} style={{ ...headerBtn, height: "38px", opacity: 0.7 }}>{t('common.back')}</DialogButton>
                </Focusable>
            </Focusable>
        );
    };

    const renderRow = (e: Entry) => {
        const key = dictKey(e);
        const learned = isLearned(e);
        const due = isDue(e, eod);
        const open = expanded === key;
        const meta = [
            e.provider ? t('dict.translatedWith', { provider: cacheProviderLabel(e.provider) }) : "",
            t('dict.savedAt', { date: fullDate(e.createdAt) }),
            e.reviews ? t('dict.reviewedTimes', { count: e.reviews }) : "",
            learned ? t('dict.learnedCap') : t('dict.boxCap', { n: e.box }),
        ].filter(Boolean).join(" · ");
        return (
            <Focusable
                key={key}
                focusWithinClassName="dt-dictrowfocus"
                style={{
                    display: "flex", gap: "8px", alignItems: "center", paddingRight: "8px", background: "rgba(255,255,255,0.04)",
                    borderRadius: "4px", scrollMargin: "8px", borderLeft: `3px solid ${due ? "#f2c94c" : "transparent"}`, opacity: learned ? 0.6 : 1,
                }}
            >
                <Focusable
                    onActivate={() => setExpanded(open ? null : key)}
                    onSecondaryButton={() => toggleLearned(e)}
                    onSecondaryActionDescription={learned ? t('dict.backToLearning') : t('dict.markLearned')}
                    onOptionsButton={() => editEntry(e)}
                    onOptionsActionDescription={t('common.edit')}
                    noFocusRing
                    style={{ flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: "2px", padding: "8px 0 8px 10px", scrollMargin: "8px" }}
                >
                    <div style={{ fontSize: "16px", fontWeight: 600, color: "#ffffff", lineHeight: 1.2 }}>{e.source}</div>
                    <div style={{ fontSize: "13px", color: "#6fcf97", lineHeight: 1.25 }}>{e.translation}</div>
                    {e.note && <div style={{ fontSize: "12px", color: "#d8c97a", fontStyle: "italic" }}>{e.note}</div>}
                    {open && (
                        <div style={{ marginTop: "4px", display: "flex", flexDirection: "column", gap: "3px" }}>
                            {e.context && flat(e.context) !== flat(e.source) && (
                                <div style={{ fontSize: "12px", color: "rgba(255,255,255,0.55)" }}>{highlightWord(e.context, e.source)}</div>
                            )}
                            <div style={{ fontSize: "10px", color: "rgba(255,255,255,0.35)" }}>{meta}</div>
                        </div>
                    )}
                </Focusable>
                <div style={{ textAlign: "right", fontSize: "11px", color: "rgba(255,255,255,0.45)", display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "2px", flexShrink: 0 }}>
                    {e.appName && <span style={{ color: "rgba(255,255,255,0.7)", fontWeight: 600, maxWidth: "140px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.appName}</span>}
                    <span>{learned ? t('dict.learned') : due ? t('dict.due').toLowerCase() : relativeDate(e.createdAt)}{multiPair ? ` · ${pairLabel(e, "fwd")}` : ""}</span>
                </div>
                <DialogButton onClick={(ev) => openRowMenu(e, ev)} style={squareBtn}>
                    <HiEllipsisHorizontal />
                </DialogButton>
            </Focusable>
        );
    };

    const renderList = () => {
        let lastGame: string | null = null;
        const items: ReactNode[] = [];
        for (const e of pageItems) {
            if (sort === "game") {
                const g = e.appName || t('dict.other');
                if (g !== lastGame) {
                    lastGame = g;
                    items.push(
                        <div key={`h-${e.appName || "\u0000"}`} style={{ fontSize: "11px", letterSpacing: "0.06em", textTransform: "uppercase", color: "rgba(255,255,255,0.4)", fontWeight: 600, padding: "6px 0 0 2px" }}>{g}</div>
                    );
                }
            }
            items.push(renderRow(e));
        }
        return items;
    };

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <Focusable style={{ display: "flex", flexDirection: "column", maxHeight: "70vh", boxSizing: "border-box", minWidth: "560px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "8px", flexShrink: 0 }}>
                    <div style={{ fontSize: "16px", fontWeight: "bold", display: "flex", alignItems: "center", gap: "8px" }}>
                        <HiBookOpen /> {t('main.dictionary')}{entries !== null && <span style={{ color: "rgba(255,255,255,0.45)", fontWeight: 400 }}> {all.length}</span>}
                    </div>
                    {all.length > 0 && !review && !reviewSetup && (
                        <Focusable style={{ display: "flex", gap: "8px", alignItems: "center", flex: "0 0 auto" }}>
                            {games.length > 0 && (
                                <DialogButton onClick={openGameMenu} style={headerBtn}>
                                    <span style={{ maxWidth: "140px", overflow: "hidden", textOverflow: "ellipsis" }}>{gameId ? gameName : t('dict.allGames')}</span>
                                    <HiChevronDown style={{ fontSize: "12px" }} />
                                </DialogButton>
                            )}
                            <DialogButton onClick={() => setReviewSetup(true)} style={{ ...headerBtn, color: dueCount > 0 ? "#6fcf97" : undefined }}>
                                <HiPlay style={{ fontSize: "16px" }} /> {t('dict.review')}{dueCount > 0 ? ` ${dueCount}` : ""}
                            </DialogButton>
                            <DialogButton onClick={openMoreMenu} style={squareBtn}>
                                <HiEllipsisHorizontal />
                            </DialogButton>
                        </Focusable>
                    )}
                </div>
                <style>{`
                    .dt-dictrowfocus { background: rgba(103,160,255,0.22) !important; }
                    .dt-dictcardfocus { border-color: rgba(255,255,255,0.45) !important; }
                `}</style>
                {entries === null && <p style={{ color: "#aaa" }}>{t('common.loading')}</p>}
                {entries !== null && all.length === 0 && (
                    <p style={{ color: "#aaa" }}>{t('dict.emptyHint')}</p>
                )}
                {all.length > 0 && review && renderReview(review)}
                {all.length > 0 && !review && reviewSetup && renderReviewSetup()}
                {all.length > 0 && !review && !reviewSetup && (
                    <>
                        {stats && (
                            <div style={{ display: "flex", gap: "14px", flexWrap: "wrap", fontSize: "12px", color: "rgba(255,255,255,0.55)", marginBottom: "8px", flexShrink: 0 }}>
                                <span><b style={{ color: "#fff" }}>{stats.total}</b> {t('dict.statsWords')}</span>
                                <span><b style={{ color: stats.due > 0 ? "#f2c94c" : "#fff" }}>{stats.due}</b> {t('dict.statsDueToday')}</span>
                                <span><b style={{ color: "#fff" }}>{stats.learned}</b> {t('dict.statsLearned')}</span>
                                {stats.games > 0 && <span><b style={{ color: "#fff" }}>{stats.games}</b> {stats.games === 1 ? t('dict.statsGame') : t('dict.statsGames')}</span>}
                                {stats.streak > 0 && <span><b style={{ color: "#fff" }}>{stats.streak}</b> {stats.streak === 1 ? t('dict.statsDayStreak') : t('dict.statsDaysStreak')}</span>}
                            </div>
                        )}
                        <Focusable style={{ display: "flex", gap: "6px", alignItems: "center", marginBottom: "8px", flexShrink: 0 }}>
                            <Chip label={t('dict.filter.all')} count={counts.all} active={filter === "all"} onActivate={() => setFilter("all")} />
                            <Chip label={t('dict.filter.learning')} count={counts.learning} active={filter === "learning"} onActivate={() => setFilter("learning")} />
                            <Chip label={t('dict.filter.learned')} count={counts.learned} active={filter === "learned"} onActivate={() => setFilter("learned")} />
                            <Chip label={t('dict.filter.due')} count={counts.due} active={filter === "due"} gold onActivate={() => setFilter("due")} />
                            <span style={{ flex: 1 }} />
                            <DialogButton onClick={cycleSort} style={{ ...headerBtn, height: "26px", fontSize: "12px", padding: "0 10px" }}>
                                <HiBarsArrowDown style={{ fontSize: "14px" }} /> {SORT_LABEL[sort]}
                            </DialogButton>
                        </Focusable>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px", flexShrink: 0 }}>
                            <HiMagnifyingGlass style={{ fontSize: "16px", color: "rgba(255,255,255,0.45)", flexShrink: 0 }} />
                            <div style={{ flex: "1 1 auto" }}>
                                <TextField
                                    placeholder={t('dict.searchPlaceholder')}
                                    value={search}
                                    bShowClearAction={true}
                                    onChange={(e) => setSearch(e.target.value)}
                                />
                            </div>
                        </div>
                        {shown.length === 0 && (
                            <p style={{ color: "#aaa" }}>{q ? t('dict.noSearchMatches') : filter === "due" ? t('dict.nothingDueToday') : t('dict.nothingHereYet')}</p>
                        )}
                        {shown.length > 0 && (
                            <div ref={wrapRef} style={{ position: "relative", flex: "1 1 auto", minHeight: 0, display: "flex" }}>
                                <Focusable key={`${sort}-${page}-${filter}-${gameId}`} className="dt-dict-scroll" style={{ flex: 1, overflowY: "scroll", display: "flex", flexDirection: "column", gap: "6px", paddingRight: "12px", paddingTop: "4px", paddingBottom: "8px" }}>
                                    {renderList()}
                                </Focusable>
                                <div ref={trackRef} style={{ position: "absolute", top: 0, right: "2px", width: "8px", height: "100%", borderRadius: "4px", background: "rgba(255,255,255,0.08)", display: "none" }}>
                                    <div ref={thumbRef} onMouseDown={onThumbDown} style={{ position: "absolute", left: 0, width: "100%", height: 0, background: "rgba(255,255,255,0.4)", borderRadius: "4px", cursor: "pointer" }} />
                                </div>
                            </div>
                        )}
                        {totalPages > 1 && (
                            <Focusable style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", marginTop: "8px", flexShrink: 0 }}>
                                {pagerButton(t('dict.prev'), page > 0, () => setPage(p => Math.max(0, p - 1)))}
                                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", minWidth: "80px" }}>
                                    <span style={{ fontSize: "12px", color: "#8b929a" }}>{t('dict.pageOf', { page: page + 1, total: totalPages })}</span>
                                    <span style={{ fontSize: "9px", color: "rgba(255,255,255,0.28)" }}>{t('dict.itemsOf', { shown: pageItems.length, total: shown.length })}</span>
                                </div>
                                {pagerButton(t('dict.next'), page < totalPages - 1, () => setPage(p => Math.min(totalPages - 1, p + 1)))}
                            </Focusable>
                        )}
                    </>
                )}
            </Focusable>
        </ModalRoot>
    );
};

export const useDictionaryDue = (enabled: boolean) => {
    const [due, setDue] = useState(0);
    const mounted = useRef(true);
    const refresh = () => {
        if (!enabled) return;
        call<[], Stats | null>('get_dictionary_stats').then((s) => { if (mounted.current) setDue(s?.due ?? 0); }).catch(() => {});
    };
    useEffect(() => {
        mounted.current = true;
        refresh();
        return () => { mounted.current = false; };
    }, [enabled]);
    return { due, refresh };
};
