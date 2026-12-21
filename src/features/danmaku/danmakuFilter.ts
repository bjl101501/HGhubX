import type { DanmakuItem } from "../../shared/api/types";
import type { DanmakuConfig } from "./danmakuStore";

type CompiledRule = { kind: "text"; value: string } | { kind: "regex"; value: RegExp };

function compileRules(keywords: readonly string[]): CompiledRule[] {
  const out: CompiledRule[] = [];
  for (const raw of keywords) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.length >= 2 && trimmed.startsWith("/") && trimmed.lastIndexOf("/") > 0) {
      const lastSlash = trimmed.lastIndexOf("/");
      const pattern = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1).replace(/[^i]/g, "") || "i";
      if (pattern.length > 0 && pattern.length <= 120) {
        try {
          out.push({ kind: "regex", value: new RegExp(pattern, flags) });
          continue;
        } catch {
          /* fall back to literal match */
        }
      }
    }
    out.push({ kind: "text", value: trimmed.toLowerCase() });
  }
  return out;
}

function normalizeForDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .slice(0, 60);
}

const MERGE_WINDOW_SECS = 5;

export function filterDanmakuItems(
  items: readonly DanmakuItem[],
  config: Pick<DanmakuConfig, "blockScroll" | "blockTop" | "blockBottom" | "blockColor" | "blockedKeywords" | "mergeDuplicates">,
): DanmakuItem[] {
  if (!items.length) return [];
  const rules = compileRules(config.blockedKeywords);
  const out: DanmakuItem[] = [];
  const dedupBuckets = config.mergeDuplicates ? new Map<string, { idx: number; t: number; count: number; baseText: string }>() : null;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.m === 1 && config.blockScroll) continue;
    if (item.m === 5 && config.blockTop) continue;
    if (item.m === 4 && config.blockBottom) continue;

    if (rules.length > 0) {
      const lower = item.text.toLowerCase();
      let blocked = false;
      for (let r = 0; r < rules.length; r += 1) {
        const rule = rules[r];
        if (rule.kind === "text" ? lower.includes(rule.value) : rule.value.test(item.text)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
    }

    const color = config.blockColor ? 0xffffff : item.c;
    if (dedupBuckets) {
      const key = normalizeForDedup(item.text);
      if (key.length > 0) {
        const prev = dedupBuckets.get(key);
        if (prev && item.t - prev.t <= MERGE_WINDOW_SECS) {
          prev.count += 1;
          out[prev.idx] = { ...out[prev.idx], text: `${prev.baseText} ×${prev.count}` };
          continue;
        }
        const idx = out.length;
        dedupBuckets.set(key, { idx, t: item.t, count: 1, baseText: item.text });
        if (dedupBuckets.size > 400) {
          const oldest = dedupBuckets.keys().next().value;
          if (oldest !== undefined) dedupBuckets.delete(oldest);
        }
        out.push(color === item.c ? item : { ...item, c: color });
        continue;
      }
    }

    out.push(color === item.c ? item : { ...item, c: color });
  }
  return out;
}
