export type SeasonItem = {
  id: number;
  title: string;
  season?: number;
  author?: string;
  tags: string[];
  cover: string;
  series_id?: string;
};

type ParsedSeason = { base: string; season: number; query: string; weak: boolean };

const digits = "一二三四五六七八九";
const marker = /(第\s*)?([一二三四五六七八九十]+|\d+)\s*[季部]|(Season\s*|S\s*)(\d+)/i;
const suffixBoundary = /^(?:$|[\s:：·._/|｜\-–—（(【「\[）)】」\]]|国语|粤语|普通话|原声|重制版|修复版|完整版)/;
const extra = /剪辑|剪輯|混剪|二创|片段|片花|花絮|预告|預告|解说|解說|番外|特辑|特輯|幕后|幕後|剧透|精华版|精彩集锦|速看|\b(?:clips?|trailer|teaser|highlights?|cut)\b/i;

function seasonNumber(value: string): number | undefined {
  if (/^\d{1,2}$/.test(value)) return Number(value) || undefined;
  const digit = (char: string) => digits.indexOf(char) + 1;
  if (value.length === 1 && digit(value)) return digit(value);
  const parts = value.split("十");
  if (parts.length !== 2 || parts.some(part => part.length > 1)) return undefined;
  return (parts[0] ? digit(parts[0]) : 1) * 10 + (parts[1] ? digit(parts[1]) : 0);
}

function stripSeparator(title: string): string {
  return title.replace(/[\s:：·•._/|｜\-–—（(【「\[]+$/, "").trim();
}

/** Keep the original punctuation in the search prefix, not in the comparison key. */
export function parseSeason(title: string): ParsedSeason | undefined {
  const text = title.trim().replace(/[０-９]/g, char => String(char.charCodeAt(0) - 0xff10));
  const match = marker.exec(text);
  if (match) {
    const prefix = text.slice(0, match.index);
    const base = stripSeparator(prefix);
    const season = seasonNumber(match[2] || match[4]);
    const label = match[1] || match[3] || "";
    // The final letter of an English word (e.g. "Cars 2") is not an S marker.
    const wordEnd = /^s\s*$/i.test(label) && /[a-z]$/i.test(prefix)
      && !(label === "S" && (/^[0]/.test(match[4]) || /[a-z]$/.test(prefix)));
    if (!wordEnd) {
      const suffix = text.slice(match.index + match[0].length);
      if (!base || !season || !suffixBoundary.test(suffix)) return;
      return { base, season, query: (prefix + label).trim(), weak: false };
    }
  }

  // A lone trailing digit is a discovery hint, never a year or a multi-digit episode.
  const bare = /\D([1-9])$/.exec(text);
  if (!bare) return;
  const base = stripSeparator(text.slice(0, -1));
  if (!base || /^\d+$/.test(base) || /(?:第|第\s*\d+\s*集)$/.test(base)) return;
  return { base, season: Number(bare[1]), query: base, weak: true };
}

function key(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

function describe(item: SeasonItem) {
  const parsed = parseSeason(item.title);
  const declared = item.season && Number.isSafeInteger(item.season) && item.season > 0
    ? item.season : undefined;
  return {
    item,
    base: key(parsed?.base ?? stripSeparator(item.title)),
    author: key(item.author ?? ""),
    series: item.series_id?.trim() || "",
    season: declared ?? parsed?.season,
    // A caller may already have copied the parsed number into the card.
    weak: parsed?.weak === true || (declared !== undefined && parsed !== undefined && declared !== parsed.season),
  };
}

type Entry = ReturnType<typeof describe>;
type Relation = "current" | "manual" | "official" | "explicit" | "author" | "suggestion";
type Match = Entry & { relation: Relation };
const priority: Record<Relation, number> = {
  current: 0, manual: 1, official: 2, explicit: 3, author: 4, suggestion: 5,
};

function relationFor(
  current: Entry, candidate: Entry, manual: boolean, explicit: boolean,
): Relation | undefined {
  if (manual) return "manual";
  if (current.series && candidate.series) {
    return current.series === candidate.series ? "official" : undefined;
  }
  if (explicit) return "explicit";
  if (!current.base || candidate.base !== current.base) return;
  if (!current.season && !candidate.season) return "suggestion";
  if (current.weak || candidate.weak || !current.author || current.author !== candidate.author) {
    return "suggestion";
  }
  return "author";
}

// A missing series ID on the current card must not bridge two official series.
// Only a unique best-supported ID can be accepted; manual links are pairwise.
function resolveSeries(matches: Match[]): void {
  const linked = matches.filter(m => m.series && m.relation === "explicit");
  const pool = linked.length ? linked : matches.filter(m => m.series && m.relation === "author");
  const ids = new Set(pool.map(m => m.series));
  for (const m of matches) {
    if (m.series && (m.relation === "explicit" || m.relation === "author")
      && (ids.size !== 1 || !ids.has(m.series))) m.relation = "suggestion";
  }
}

function asItem(m: Match): SeasonItem {
  return m.season === m.item.season ? m.item : { ...m.item, season: m.season };
}

/** All items and ID sets must already be scoped to the same source by the caller. */
export function matchSeasons(
  current: SeasonItem,
  candidates: SeasonItem[],
  explicitIds: Set<number>,
  manualIds: Set<number>,
  blockedIds: Set<number>,
): { seasons: SeasonItem[]; suggestions: SeasonItem[]; next?: SeasonItem } {
  const anchor: Match = { ...describe(current), relation: "current" };
  const matches = [anchor];
  const seen = new Set([current.id]);
  for (const item of candidates) {
    if (seen.has(item.id) || blockedIds.has(item.id)) continue;
    if (!manualIds.has(item.id) && (extra.test(item.title) || item.tags.some(tag => extra.test(tag)))) continue;
    const entry = describe(item);
    const relation = relationFor(anchor, entry, manualIds.has(item.id), explicitIds.has(item.id));
    if (!relation) continue;
    seen.add(item.id);
    matches.push({ ...entry, relation });
  }
  if (!anchor.series) resolveSeries(matches);

  // Infer the original only from a confirmed, explicitly numbered sequel of the same title.
  const hasSequel = matches.some(m => m.relation !== "suggestion" && m.base === anchor.base
    && !m.weak && m.season !== undefined && m.season > 1);
  if (anchor.base && hasSequel) {
    for (const m of matches) {
      if (m.base === anchor.base && m.season === undefined && m.relation !== "suggestion") m.season = 1;
    }
  }

  matches.sort((a, b) => (a.season ?? Infinity) - (b.season ?? Infinity)
    || priority[a.relation] - priority[b.relation] || a.item.id - b.item.id);
  const confirmed = matches.filter(m => m.relation !== "suggestion");
  const seasons = confirmed.map(asItem);
  const suggestions = matches.filter(m => m.relation === "suggestion").map(asItem);

  // Membership does not establish order. Never pick a version by rank or skip a gap.
  const n = anchor.season;
  if (n !== undefined && !anchor.weak && !confirmed.some(m => m !== anchor && m.season === n)) {
    const index = confirmed.findIndex(m => m.season === n + 1);
    if (index >= 0 && !confirmed[index].weak && confirmed[index + 1]?.season !== n + 1) {
      return { seasons, suggestions, next: seasons[index] };
    }
  }
  return { seasons, suggestions };
}
