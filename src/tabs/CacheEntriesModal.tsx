// src/tabs/CacheEntriesModal.tsx - The list of translations kept for reuse

import { ConfirmModal, Focusable, GamepadButton, ModalRoot, showModal } from "@decky/ui";
import { VFC, useState, useEffect, useMemo, useRef } from "react";
import { call, toaster } from "@decky/api";
import { BsChevronRight, BsStarFill, BsTrash } from "react-icons/bs";
import { FOCUSABLE, SettingsLook } from "./Rows";
import { cacheProviderLabel, cacheLangFlag, cacheSameText } from "./cacheFormat";
import { isZhTW, t } from "../i18n";

// matches the backend MAX_ROWS eviction cap, so we load every cached entry
const CACHE_ENTRY_LIMIT = 50000;
const CACHE_PAGE_SIZE = 100;

// Motiva Sans has no Cyrillic or Greek, and what Steam puts there on its own is wide and crude.
const CSS = `
    .dt-lines { display: flex; flex-direction: column; height: 378px; margin: -13px 0; }
    .dt-lines-head { flex: none; display: flex; align-items: center; gap: 10px; height: 30px; margin-bottom: 8px; padding: 0 12px; font-size: 12px; color: #929aa3; }
    .dt-lines-title { font-size: 16px; line-height: 22px; font-weight: 500; color: #ffffff; }
    .dt-lines-tools { display: flex; align-items: center; gap: 8px; margin-left: auto; }
    .dt-lines-pages { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
    .dt-lines-pages > .dt-key { height: 18px; min-width: 18px; padding: 0 5px; font-size: 10.5px; line-height: 18px; cursor: pointer; }
    .dt-lines-filter { border-radius: 4px; }
    .dt-lines-filter .dt-seg > span { height: 22px; font-size: 12px; }
    .dt-lines-clear { display: grid; place-items: center; width: 30px; height: 26px; border-radius: 5px; background: rgba(255, 255, 255, 0.08); color: #b8bcbf; cursor: pointer; }
    .dt-lines-clear.dt-focus { background: #ffffff; color: var(--dt-ink); }
    .dt-lines-list { flex: 1; min-height: 0; margin-right: -12px; padding-right: 6px; overflow-x: hidden; overflow-y: auto; }
    /* Steam hides every scrollbar and its track, hence the !important. */
    .dt-lines-list::-webkit-scrollbar { display: block !important; width: 6px; height: 0; }
    .dt-lines-list::-webkit-scrollbar-track { display: block !important; border-radius: 3px; background: rgba(255, 255, 255, 0.12); }
    .dt-lines-list::-webkit-scrollbar-thumb { min-height: 24px; border: 0; border-radius: 3px; background: rgba(255, 255, 255, 0.4); }
    .dt-lines-list .dt-row { min-height: 0; padding: 4px 12px; scroll-margin: 8px; font-family: "Motiva Sans", "Noto Sans", sans-serif; font-size: 11px; line-height: 14px; }
    .dt-lines-pair { flex: none; display: flex; align-items: center; gap: 4px; font-size: 13px; color: #6b737c; }
    .dt-lines-text { flex: 1 1 auto; color: #dcdedf; }
    .dt-lines-text > div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dt-lines-text > div + div { color: #62aee8; }
    .dt-lines-meta { flex: none; font-size: 9.5px; color: #7f8892; text-align: right; white-space: nowrap; }
    .dt-focus > .dt-lines-text { color: #ffffff; }
    .dt-focus > .dt-lines-text > div { white-space: normal; overflow-wrap: anywhere; }
    .dt-focus > .dt-lines-text > div + div { color: #8cc4ef; }
    .dt-focus > .dt-lines-meta { color: #dcdedf; }
`;

const FILTERS = [{ id: 'all', name: t('cache.filter.all') }, { id: 'changed', name: t('cache.filter.changed') }, { id: 'same', name: t('cache.filter.same') }] as const;
type Filter = typeof FILTERS[number]['id'];

const DAY_MS = 86400000;
const savedAt = (seconds: number): string => {
    if (!seconds) return '';
    const at = new Date(seconds * 1000);
    const now = new Date();
    const days = Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY_MS);
    const loc = isZhTW() ? 'zh-TW' : 'en-GB';
    const day = days === 0 ? t('cache.today') : days === 1 ? t('cache.yesterday')
        : at.toLocaleDateString(loc, { day: 'numeric', month: 'short', year: at.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
    return `${day}, ${at.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit', hour12: false })}`;
};

const dictKey = (e: any) => `${e.sourceLang}|${e.targetLang}|${(e.source || "").trim().replace(/\s+/g, " ").toLowerCase()}`;

export const CacheEntriesModal: VFC<{ closeModal?: () => void; mode: string; dictionaryEnabled: boolean }> = ({ closeModal, mode, dictionaryEnabled }) => {
    const [entries, setEntries] = useState<any[] | null>(null);
    const [filter, setFilter] = useState<Filter>('all');
    const [page, setPage] = useState(0);
    const [savedSet, setSavedSet] = useState<Set<string>>(new Set());
    const list = useRef<HTMLDivElement>(null);
    const arrived = useRef(false);

    useEffect(() => {
        call<[number], any[]>('get_translation_cache_entries', CACHE_ENTRY_LIMIT)
            .then((rows) => setEntries(rows || []))
            .catch(() => setEntries([]));
        if (!dictionaryEnabled) return;
        call<[], any[]>('get_dictionary_keys')
            .then((keys) => setSavedSet(new Set((keys || []).map(k => dictKey(k)))))
            .catch(() => {});
    }, []);

    const all = entries ?? [];
    const shown = useMemo(
        () => filter === 'all' ? all : all.filter(e => cacheSameText(e.source, e.translation) === (filter === 'same')),
        [entries, filter],
    );
    const totalPages = Math.max(1, Math.ceil(shown.length / CACHE_PAGE_SIZE));
    const pageItems = shown.slice(page * CACHE_PAGE_SIZE, (page + 1) * CACHE_PAGE_SIZE);
    // Steam may keep the handler a row was made with, so the handlers look up here what their row shows now.
    const onPage = useRef<any[]>(pageItems);
    onPage.current = pageItems;

    useEffect(() => { if (page >= totalPages) setPage(totalPages - 1); }, [totalPages, page]);

    const rowAt = (index: number) => list.current?.querySelectorAll<HTMLElement>('.dt-row')[index];

    // Left alone, Steam puts the focus on the filter above the list.
    useEffect(() => {
        if (arrived.current || pageItems.length === 0) return;
        arrived.current = true;
        rowAt(0)?.focus();
    }, [pageItems.length]);

    const turn = (by: number) => {
        const next = page + by;
        if (next < 0 || next >= totalPages) return;
        // The next page may be shorter, and a row that goes away takes the focus with it.
        if (list.current?.contains(list.current.ownerDocument.activeElement)) rowAt(0)?.focus();
        if (list.current) list.current.scrollTop = 0;
        setPage(next);
    };

    const show = (next: Filter) => {
        setFilter(next);
        setPage(0);
        if (list.current) list.current.scrollTop = 0;
    };

    const remove = (index: number) => {
        const entry = onPage.current[index];
        if (!entry) return;
        if (index === onPage.current.length - 1) rowAt(index - 1)?.focus();
        call<[string, string, string], any>('delete_translation_cache_entry', entry.sourceLang, entry.targetLang, entry.source).catch(() => {});
        setEntries(prev => prev && prev.filter(e => e !== entry));
    };

    const toggleSaved = async (index: number) => {
        const entry = onPage.current[index];
        if (!entry) return;
        const key = dictKey(entry);
        if (savedSet.has(key)) {
            const res = await call<[string, string, string], any>('remove_dictionary_entry', entry.sourceLang, entry.targetLang, entry.source);
            if (res?.success) setSavedSet(prev => { const next = new Set(prev); next.delete(key); return next; });
        } else {
            const res = await call<[string, string, string, string, string], any>('add_dictionary_entry', entry.sourceLang, entry.targetLang, entry.source, entry.translation, entry.provider || "");
            if (res?.success) {
                setSavedSet(prev => new Set(prev).add(key));
                toaster.toast({ title: t('cache.savedInDict'), body: entry.source, duration: 1500 });
            }
        }
    };

    const askClear = () => showModal(
        <ConfirmModal
            strTitle={t('cache.deleteAllTitle')}
            strDescription={t('cache.deleteAllDesc', { count: all.length.toLocaleString('en-US') })}
            strOKButtonText={t('common.deleteAll')}
            bDestructiveWarning={true}
            onOK={async () => {
                await call<[], any>('clear_translation_cache');
                setEntries([]);
            }}
        />
    );

    const message = entries === null ? t('common.loading') : all.length === 0 ? t('cache.nothingSaved') : t('cache.nothingToShow');

    return (
        <ModalRoot onCancel={closeModal} onEscKeypress={closeModal}>
            <SettingsLook mode={mode}>
                <style>{CSS}</style>
                <Focusable
                    className="dt-lines"
                    flow-children="vertical"
                    onButtonDown={(e) => {
                        const { button } = e.detail;
                        if (button === GamepadButton.BUMPER_LEFT) turn(-1);
                        if (button === GamepadButton.BUMPER_RIGHT) turn(1);
                    }}
                >
                    <div className="dt-lines-head">
                        <div className="dt-lines-title">{t('cache.title')}</div>
                        {entries !== null && shown.length.toLocaleString('en-US')}
                        {all.length > 0 && (
                            <Focusable className="dt-lines-tools" flow-children="horizontal">
                                {totalPages > 1 && (
                                    <div className="dt-lines-pages">
                                        <span className="dt-key" onClick={() => turn(-1)}>L1</span>{t('cache.pageOf', { page: page + 1, total: totalPages })}<span className="dt-key" onClick={() => turn(1)}>R1</span>
                                    </div>
                                )}
                                <Focusable
                                    className="dt-lines-filter"
                                    focusClassName="dt-focus"
                                    noFocusRing
                                    onActivate={() => show(FILTERS[(FILTERS.findIndex(f => f.id === filter) + 1) % FILTERS.length].id)}
                                    onOKActionDescription={t('common.change')}
                                >
                                    <div className="dt-seg">
                                        {FILTERS.map(f => <span key={f.id} className={f.id === filter ? 'dt-on' : ''} onClick={(e) => { e.stopPropagation(); show(f.id); }}>{f.name}</span>)}
                                    </div>
                                </Focusable>
                                <Focusable className="dt-lines-clear" focusClassName="dt-focus" noFocusRing onActivate={askClear} onOKActionDescription={t('common.deleteAll')}><BsTrash size={13} /></Focusable>
                            </Focusable>
                        )}
                    </div>
                    {pageItems.length === 0 ? <div className="dt-note">{message}</div> : (
                        <Focusable ref={list} className="dt-lines-list" flow-children="vertical">
                            <div className="dt-card">
                                {/* Keyed by place, so the focus stays where it is when a line goes or the page turns. */}
                                {pageItems.map((e, i) => (
                                    <Focusable
                                        key={i}
                                        className="dt-row"
                                        focusClassName="dt-focus"
                                        noFocusRing
                                        {...FOCUSABLE}
                                        onSecondaryButton={() => remove(i)}
                                        onSecondaryActionDescription={t('common.delete')}
                                        onOptionsButton={dictionaryEnabled ? () => toggleSaved(i) : undefined}
                                        onOptionsActionDescription={dictionaryEnabled ? (savedSet.has(dictKey(e)) ? t('cache.removeFromDict') : t('cache.saveToDict')) : undefined}
                                    >
                                        <div className="dt-lines-pair"><span>{cacheLangFlag(e.sourceLang)}</span><BsChevronRight size={8} /><span>{cacheLangFlag(e.targetLang)}</span></div>
                                        <div className="dt-lines-text"><div lang={e.sourceLang}>{e.source}</div><div lang={e.targetLang}>{e.translation}</div></div>
                                        {dictionaryEnabled && savedSet.has(dictKey(e)) && <BsStarFill size={11} style={{ color: '#f2c94c' }} />}
                                        <div className="dt-lines-meta">{cacheProviderLabel(e.provider)}<br />{savedAt(e.createdAt)}</div>
                                    </Focusable>
                                ))}
                            </div>
                        </Focusable>
                    )}
                </Focusable>
            </SettingsLook>
        </ModalRoot>
    );
};
