import { isPostCard } from "../api/cardKind";
import type { VideoCard } from "../api/types";
import type { PageInput } from "./store";

export function buildCardOpenPage(card: VideoCard, visible: readonly VideoCard[], title: string): PageInput {
  if (isPostCard(card)) {
    return { kind: "post", id: card.id };
  }
  const videos = visible.filter((item) => !isPostCard(item));
  const videoIds = videos.map((item) => item.id);
  const index = videos.findIndex((item) => item.id === card.id);
  return {
    kind: "feed",
    videoIds: videoIds.length ? videoIds : [card.id],
    index: index >= 0 ? index : 0,
    title,
  };
}
