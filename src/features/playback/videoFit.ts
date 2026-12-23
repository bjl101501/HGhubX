import { useLayoutEffect, useState } from "react";
import { tr } from "../../shared/i18n";

export const VIDEO_FITS = ["contain", "cover", "fill"] as const;
export type VideoFit = typeof VIDEO_FITS[number];

export function videoFitLabel(fit: VideoFit): string {
  if (fit === "cover") return tr("feed.fill");
  if (fit === "fill") return tr("feed.stretch");
  return tr("feed.fit");
}

// The viewing mode belongs to the title, not a particular stream or episode.
export function useVideoFit(scope: string | number) {
  const [fit, setFit] = useState<VideoFit>("contain");
  useLayoutEffect(() => { setFit("contain"); }, [scope]);
  return [fit, setFit] as const;
}
