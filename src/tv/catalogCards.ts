import { resolveCardKind } from "../shared/api/cardKind";
import type { Post, RankItem, VideoCard } from "../shared/api/types";
import type { TvContent } from "./model";
const fallbackField = (list?: string[]) => (list?.length ? { coverFallbacks: list } : {});
export function videoCard(value: VideoCard): TvContent {
  const kind = resolveCardKind(value);
  return {
    kind,
    id: value.id,
    title: value.title,
    cover: value.cover,
    ...fallbackField(value.cover_fallbacks),
    tags: value.tags || [],
    hot: value.hot || 0,
    ...(kind === "video" ? { score: value.score, episodeCount: value.episode_count } : {}),
    description: value.description,
  };
}
export function rankCard(value: RankItem): TvContent { return { kind: "video", id: value.video_id, title: value.title, cover: value.cover, ...fallbackField(value.cover_fallbacks), tags: value.tags || [], hot: value.metric_value || 0, score: value.score, episodeCount: value.episode_count }; }
export function postCard(value: Post): TvContent { return { kind: "post", id: value.id, title: value.title, cover: value.cover, ...fallbackField(value.cover_fallbacks), tags: value.tags || [], hot: value.hot || 0, description: value.desc }; }
