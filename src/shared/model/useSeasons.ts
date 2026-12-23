import { useEffect, useMemo, useState } from "react";
import { api } from "../api/api";
import type { Detail, VideoCard } from "../api/types";
import { readStorage, STORAGE_KEYS } from "../storage/storage";
import { useContentPreferences } from "./contentPreferences";
import { matchSeasons, parseSeason, type SeasonItem } from "./seasonMatch";

type Options = {
  detail?: Detail;
  related?: VideoCard[];
  scope: string;
  sourceKey: string;
  canSearch: boolean;
  enabled: boolean;
  browsing: boolean;
};

function item(card: Detail | VideoCard): SeasonItem | undefined {
  if (!card || typeof card !== "object" || ("kind" in card && card.kind === "post") || !Number.isSafeInteger(card.id)
    || card.id <= 0 || typeof card.title !== "string" || !card.title.trim()) return;
  return {
    id: card.id, title: card.title.trim(), tags: Array.isArray(card.tags) ? card.tags.filter(t => typeof t === "string") : [],
    author: typeof card.author?.name === "string" ? card.author.name.trim() : undefined,
    cover: typeof card.cover === "string" ? card.cover : "",
    series_id: typeof card.series_id === "string" ? card.series_id.trim() : undefined,
    season: card.season && Number.isSafeInteger(card.season) && card.season > 0 ? card.season : undefined,
  };
}

function cards(values?: VideoCard[]): SeasonItem[] {
  return Array.isArray(values) ? values.map(item).filter((v): v is SeasonItem => !!v) : [];
}

type Decision = { scope: string; a: SeasonItem; b: SeasonItem; linked: boolean };
function readDecisions(): Decision[] {
  try {
    const rows = JSON.parse(readStorage(STORAGE_KEYS.seasonLinks) || "[]");
    const valid = (v: SeasonItem) => v && Number.isSafeInteger(v.id) && typeof v.title === "string"
      && Array.isArray(v.tags) && v.tags.every(t => typeof t === "string")
      && (v.author == null || typeof v.author === "string") && (v.series_id == null || typeof v.series_id === "string");
    return Array.isArray(rows) ? rows.filter(r => r && valid(r.a) && valid(r.b) && typeof r.linked === "boolean") : [];
  } catch { return []; }
}

function counterpart(row: Decision, scope: string, id: number) {
  if (row.scope === scope) return row.a.id === id ? row.b : row.b.id === id ? row.a : undefined;
}

// Cache individual pages, not a component's continuation. A stale view cannot issue page two.
const pages = new Map<string, { expires: number; result: ReturnType<typeof api.search> }>();
function lookup(key: string, query: string, page: number, refresh: boolean) {
  const id = JSON.stringify([key, query, page]);
  const old = pages.get(id);
  if (!refresh && old && old.expires > Date.now()) return old.result;
  const result = api.search(query, page, 20, "video");
  pages.set(id, { result, expires: Date.now() + 180_000 });
  if (pages.size > 32) pages.delete(pages.keys().next().value!);
  void result.catch(() => { if (pages.get(id)?.result === result) pages.delete(id); });
  return result;
}

type Discovery = { key: string; found: SeasonItem[]; manual: SeasonItem[]; searching: boolean; failed: boolean };
export function useSeasons({ detail, related, scope, sourceKey, canSearch, enabled, browsing }: Options) {
  const preferences = useContentPreferences();
  const current = useMemo(() => detail && item(detail), [detail]);
  const key = JSON.stringify([scope, sourceKey, current?.id]);
  const [saved, setSaved] = useState<Decision[]>();
  const [request, setRequest] = useState<{ key: string; query: string }>();
  const [data, setData] = useState<Discovery>();
  const active = !!current && enabled;
  useEffect(() => {
    if (active) setSaved(readDecisions());
  }, [active, key]);

  const parsed = active ? parseSeason(current.title) : undefined;
  const override = browsing && request?.key === key ? request : undefined;
  useEffect(() => {
    if (!browsing || request?.key !== key) setRequest(undefined);
  }, [browsing, key, request]);
  const manual = !!override?.query;
  const query = override?.query || parsed?.query || (current?.series_id || current?.season || browsing || override ? current?.title : "");
  const cacheKey = JSON.stringify([scope, sourceKey]);
  useEffect(() => {
    if (!active || !canSearch || !query) return;
    let live = true;
    setData(prev => ({ key, found: prev?.key === key ? prev.found : [], manual: [], searching: true, failed: false }));
    void (async () => {
      const results: SeasonItem[] = [];
      try {
        for (let page = 1; page <= 2; page++) {
          const response = await lookup(cacheKey, query, page, !!override);
          if (!live) return;
          results.push(...cards(response.items));
          if (!(response.pagination?.pages > page)) break;
        }
      } catch {
        if (live) setData(prev => prev && {
          ...prev, searching: false, failed: true,
          found: !manual && results.length ? results : prev.found, manual: manual ? results : [],
        });
        return;
      }
      if (live) setData(prev => prev && {
        ...prev, searching: false, found: manual ? prev.found : results, manual: manual ? results : [],
      });
    })();
    return () => { live = false; };
  }, [active, key, canSearch, cacheKey, query, override, manual]);

  const state = data?.key === key ? data : undefined;
  const matches = useMemo(() => {
    if (!current || !active) return { seasons: [], suggestions: [], next: undefined };
    const linked = new Map<number, SeasonItem>();
    const blocked = new Set<number>();
    for (const row of saved ?? []) {
      const other = counterpart(row, scope, current.id);
      if (!other) continue;
      if (row.linked) linked.set(other.id, other);
      else blocked.add(other.id);
    }
    const explicit = cards(detail?.seasons);
    const available = new Map<number, SeasonItem>();
    for (const entry of [...linked.values(), ...cards(related), ...(state?.found ?? []), ...explicit]) {
      available.set(entry.id, entry);
    }
    const allowed = (v: SeasonItem) => !preferences.blockReason(v.tags);
    const result = matchSeasons(current, [...available.values()].filter(allowed),
      new Set(explicit.map(v => v.id)), new Set(linked.keys()), blocked);
    if (manual) {
      const seen = new Set(result.seasons.map(v => v.id));
      result.suggestions = (state?.manual ?? []).filter(v => {
        if (seen.has(v.id) || !allowed(v)) return false;
        seen.add(v.id);
        return true;
      });
    }
    if (!saved || state?.searching || state?.failed || (canSearch && query && !state)) result.next = undefined;
    return result;
  }, [active, current, scope, saved, related, state, detail, preferences, manual, canSearch, query]);

  function decide(target: SeasonItem, linked: boolean) {
    if (!current || target.id === current.id || !scope) return;
    const rows = readDecisions().filter(row => counterpart(row, scope, current.id)?.id !== target.id);
    // Keep decisions symmetric, scoped and bounded. Never persist image or playback URLs.
    const snapshot = (v: SeasonItem) => ({ ...v, cover: "" });
    rows.unshift({ scope, a: snapshot(current), b: snapshot(target), linked });
    rows.length = Math.min(rows.length, 200);
    setSaved(rows);
    try { localStorage.setItem(STORAGE_KEYS.seasonLinks, JSON.stringify(rows)); } catch { /* session only */ }
  }

  return {
    ...matches, searching: !!state?.searching, failed: !!state?.failed,
    search: (value: string) => setRequest({ key, query: value.trim() }),
    refresh: () => setRequest({ key, query: "" }),
    link: (v: SeasonItem) => decide(v, true),
    unlink: (v: SeasonItem) => decide(v, false),
  };
}
