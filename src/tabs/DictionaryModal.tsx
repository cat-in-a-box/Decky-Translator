import {
    ModalRoot,
    DialogButton,
    TextField,
    Focusable,
    showModal,
} from "@decky/ui";
import { VFC, useState, useEffect, useRef } from "react";
import { call } from "@decky/api";
import {
    HiTrash, HiPencilSquare, HiBookOpen, HiMagnifyingGlass,
    HiBarsArrowDown, HiEye, HiEyeSlash, HiXCircle, HiExclamationTriangle,
} from "react-icons/hi2";
import { cacheLangFlag, cacheProviderLabel } from "./cacheFormat";

const DICT_ENTRY_LIMIT = 50000;
const DICT_PAGE_SIZE = 100;

type SortMode = "newest" | "alpha" | "lang";
const SORT_LABEL: Record<SortMode, string> = {
    newest: "newest",
    alpha: "A-Z",
    lang: "by language",
};

const dictKey = (e: any) => `${e.sourceLang}|${e.targetLang}|${e.source}`;

const NoteEditorModal: VFC<{ initial: string; onSave: (note: string) => void; closeModal?: () => void }> = ({ initial, onSave, closeModal }) => {
    const [note, setNote] = useState(initial || "");
    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <div style={{ padding: "20px", minWidth: "400px" }}>
                <h2 style={{ marginBottom: "15px" }}>Note</h2>
                <TextField
                    label="Your note"
                    value={note}
                    bShowClearAction={true}
                    onChange={(e) => setNote(e.target.value)}
                />
                <Focusable style={{ display: "flex", gap: "10px", marginTop: "20px", justifyContent: "flex-end" }}>
                    <DialogButton onClick={closeModal}>Cancel</DialogButton>
                    <DialogButton onClick={() => { onSave(note.trim()); closeModal?.(); }}>Save</DialogButton>
                </Focusable>
            </div>
        </ModalRoot>
    );
};

export const DictionaryModal: VFC<{ closeModal?: () => void }> = ({ closeModal }) => {
    const [entries, setEntries] = useState<any[] | null>(null);
    const [search, setSearch] = useState("");
    const [sort, setSort] = useState<SortMode>("newest");
    const [studyMode, setStudyMode] = useState(false);
    const [revealed, setRevealed] = useState<Set<string>>(new Set());
    const [page, setPage] = useState(0);
    const [confirmClear, setConfirmClear] = useState(false);
    const wrapRef = useRef<HTMLDivElement>(null);
    const trackRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        call<[number], any[]>('get_dictionary_entries', DICT_ENTRY_LIMIT)
            .then((rows) => setEntries(rows || []))
            .catch(() => setEntries([]));
    }, []);

    const all = entries || [];
    const q = search.trim().toLowerCase();
    const filtered = q
        ? all.filter(e => (e.source || "").toLowerCase().includes(q) || (e.translation || "").toLowerCase().includes(q))
        : all;
    const shown = [...filtered].sort((a, b) => {
        if (sort === "alpha") return (a.source || "").localeCompare(b.source || "");
        if (sort === "lang") {
            const pa = `${a.sourceLang}>${a.targetLang}`;
            const pb = `${b.sourceLang}>${b.targetLang}`;
            return pa === pb ? (a.source || "").localeCompare(b.source || "") : pa.localeCompare(pb);
        }
        return (b.createdAt || 0) - (a.createdAt || 0);
    });

    const totalPages = Math.max(1, Math.ceil(shown.length / DICT_PAGE_SIZE));
    const pageItems = shown.slice(page * DICT_PAGE_SIZE, (page + 1) * DICT_PAGE_SIZE);

    useEffect(() => {
        if (page >= totalPages) setPage(totalPages - 1);
    }, [totalPages, page]);

    useEffect(() => { setRevealed(new Set()); }, [page, sort]);

    useEffect(() => { setConfirmClear(false); }, [page, sort, search, studyMode]);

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
    }, [entries, sort, page, search, studyMode]);

    const removeEntry = async (e: any) => {
        await call<[string, string, string], any>('remove_dictionary_entry', e.sourceLang, e.targetLang, e.source);
        setEntries(prev => prev ? prev.filter(x => dictKey(x) !== dictKey(e)) : prev);
    };

    const editNote = (e: any) => {
        showModal(
            <NoteEditorModal
                initial={e.note || ""}
                onSave={async (note) => {
                    await call<[string, string, string, string], any>('set_dictionary_note', e.sourceLang, e.targetLang, e.source, note);
                    setEntries(prev => prev ? prev.map(x => dictKey(x) === dictKey(e) ? { ...x, note } : x) : prev);
                }}
            />
        );
    };

    const cycleSort = () => {
        const order: SortMode[] = ["newest", "alpha", "lang"];
        setSort(s => order[(order.indexOf(s) + 1) % order.length]);
        setPage(0);
    };

    const toggleStudy = () => {
        setStudyMode(s => !s);
        setRevealed(new Set());
    };

    const reveal = (e: any) => {
        if (!studyMode) return;
        setRevealed(prev => new Set(prev).add(dictKey(e)));
    };

    const handleClear = async () => {
        if (!confirmClear) {
            setConfirmClear(true);
            return;
        }
        setConfirmClear(false);
        await call<[], any>('clear_dictionary');
        setEntries([]);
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

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <Focusable style={{ display: "flex", flexDirection: "column", maxHeight: "70vh", boxSizing: "border-box", minWidth: "540px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", marginBottom: "10px", flexShrink: 0 }}>
                    <div style={{ fontSize: "16px", fontWeight: "bold", display: "flex", alignItems: "center", gap: "8px" }}>
                        <HiBookOpen /> My Dictionary{entries !== null && <span style={{ color: "rgba(255,255,255,0.45)" }}> ({shown.length})</span>}
                    </div>
                    {all.length > 0 && (
                        <Focusable style={{ display: "flex", gap: "8px", alignItems: "center", flex: "0 0 auto" }}>
                            <DialogButton onClick={cycleSort} style={headerBtn}>
                                <HiBarsArrowDown style={{ fontSize: "16px" }} /> {SORT_LABEL[sort]}
                            </DialogButton>
                            <DialogButton onClick={toggleStudy} style={{ ...headerBtn, color: studyMode ? "#6fcf97" : undefined }}>
                                {studyMode ? <HiEyeSlash style={{ fontSize: "16px" }} /> : <HiEye style={{ fontSize: "16px" }} />} Study
                            </DialogButton>
                            <DialogButton onClick={handleClear} style={{ ...headerBtn, color: confirmClear ? "#ff4d4d" : undefined }}>
                                {confirmClear ? <HiExclamationTriangle style={{ fontSize: "16px" }} /> : <HiXCircle style={{ fontSize: "16px" }} />}
                                {confirmClear ? "Are you sure?" : "Clear all"}
                            </DialogButton>
                        </Focusable>
                    )}
                </div>
                {all.length > 0 && (
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexShrink: 0 }}>
                        <HiMagnifyingGlass style={{ fontSize: "16px", color: "rgba(255,255,255,0.45)", flexShrink: 0 }} />
                        <div style={{ flex: "1 1 auto" }}>
                            <TextField
                                placeholder="Search saved translations"
                                value={search}
                                bShowClearAction={true}
                                onChange={(e) => { setSearch(e.target.value); setPage(0); }}
                            />
                        </div>
                    </div>
                )}
                <style>{`.dt-dictrowfocus { background: rgba(103,160,255,0.22) !important; }`}</style>
                {entries === null && <p style={{ color: "#aaa" }}>Loading...</p>}
                {entries !== null && shown.length === 0 && (
                    <p style={{ color: "#aaa" }}>{all.length === 0 ? "Nothing saved yet. Add translations from the overlay or the cached list." : "Nothing matches your search."}</p>
                )}
                {shown.length > 0 && (
                    <div ref={wrapRef} style={{ position: "relative", flex: "1 1 auto", minHeight: 0, display: "flex" }}>
                        <Focusable key={`${sort}-${page}`} className="dt-dict-scroll" style={{ flex: 1, overflowY: "scroll", display: "flex", flexDirection: "column", gap: "6px", paddingRight: "12px", paddingTop: "8px", paddingBottom: "8px" }}>
                            {pageItems.map((e) => {
                                const hidden = studyMode && !revealed.has(dictKey(e));
                                return (
                                    <Focusable
                                        key={dictKey(e)}
                                        focusWithinClassName="dt-dictrowfocus"
                                        style={{ display: "flex", gap: "10px", alignItems: "center", paddingRight: "10px", background: "rgba(255,255,255,0.04)", borderRadius: "4px", scrollMargin: "8px" }}
                                    >
                                        <Focusable
                                            onActivate={() => reveal(e)}
                                            noFocusRing
                                            style={{ flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: "2px", padding: "8px 0 8px 10px", scrollMargin: "8px" }}
                                        >
                                            <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", color: "rgba(255,255,255,0.28)", fontSize: "9px" }}>
                                                {e.provider
                                                    ? <span><span style={{ fontWeight: "bold" }}>Translated with:</span> {cacheProviderLabel(e.provider)}</span>
                                                    : <span />}
                                                <span><span style={{ fontWeight: "bold" }}>Saved:</span> {e.createdAt ? new Date(e.createdAt * 1000).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}</span>
                                            </div>
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                                <span style={{ fontSize: "14px", flexShrink: 0, width: "20px", textAlign: "center" }}>{cacheLangFlag(e.sourceLang)}</span>
                                                <span style={{ color: "#dcdedf", fontSize: "11px", flex: "1 1 auto", minWidth: 0 }}>{e.source}</span>
                                            </div>
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                                <span style={{ fontSize: "14px", flexShrink: 0, width: "20px", textAlign: "center" }}>{cacheLangFlag(e.targetLang)}</span>
                                                {hidden
                                                    ? <span style={{ color: "rgba(255,255,255,0.35)", fontStyle: "italic", fontSize: "11px" }}>Tap to reveal</span>
                                                    : <span style={{ color: "#6fcf97", fontStyle: "italic", fontSize: "11px", flex: "1 1 auto", minWidth: 0 }}>{e.translation}</span>}
                                            </div>
                                            {e.note && !hidden && (
                                                <div style={{ color: "#d8c97a", fontSize: "10px", fontStyle: "italic", paddingLeft: "28px" }}>{e.note}</div>
                                            )}
                                        </Focusable>
                                        <Focusable style={{ display: "flex", flexDirection: "column", gap: "4px", flexShrink: 0 }}>
                                            <DialogButton
                                                onClick={() => editNote(e)}
                                                style={{ minWidth: "32px", width: "32px", height: "32px", padding: "0", display: "flex", alignItems: "center", justifyContent: "center" }}
                                            >
                                                <HiPencilSquare />
                                            </DialogButton>
                                            <DialogButton
                                                onClick={() => removeEntry(e)}
                                                style={{ minWidth: "32px", width: "32px", height: "32px", padding: "0", display: "flex", alignItems: "center", justifyContent: "center" }}
                                            >
                                                <HiTrash />
                                            </DialogButton>
                                        </Focusable>
                                    </Focusable>
                                );
                            })}
                        </Focusable>
                        <div ref={trackRef} style={{ position: "absolute", top: 0, right: "2px", width: "8px", height: "100%", borderRadius: "4px", background: "rgba(255,255,255,0.08)", display: "none" }}>
                            <div ref={thumbRef} onMouseDown={onThumbDown} style={{ position: "absolute", left: 0, width: "100%", height: 0, background: "rgba(255,255,255,0.4)", borderRadius: "4px", cursor: "pointer" }} />
                        </div>
                    </div>
                )}
                {totalPages > 1 && (
                    <Focusable style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", marginTop: "8px", flexShrink: 0 }}>
                        {pagerButton("Prev", page > 0, () => setPage(p => Math.max(0, p - 1)))}
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", minWidth: "80px" }}>
                            <span style={{ fontSize: "12px", color: "#8b929a" }}>Page {page + 1} / {totalPages}</span>
                            <span style={{ fontSize: "9px", color: "rgba(255,255,255,0.28)" }}>{pageItems.length} of {shown.length}</span>
                        </div>
                        {pagerButton("Next", page < totalPages - 1, () => setPage(p => Math.min(totalPages - 1, p + 1)))}
                    </Focusable>
                )}
            </Focusable>
        </ModalRoot>
    );
};
