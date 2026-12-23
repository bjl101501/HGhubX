import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { VIDEO_FITS, videoFitLabel, type VideoFit } from "./videoFit";

type Props = {
  fit: VideoFit;
  onChange: (value: VideoFit) => void;
  inline?: boolean;
};

export function VideoFitButton({ fit, onChange, inline }: Props) {
  const next = VIDEO_FITS[(VIDEO_FITS.indexOf(fit) + 1) % VIDEO_FITS.length];
  const label = videoFitLabel(fit);
  const hint = tr("feed.cycleVideoFit", label, videoFitLabel(next));
  return (
    <Button
      className={inline ? "pressable player-fit-btn" : `player-control player-fit-btn${fit !== "contain" ? " is-on" : ""}`}
      aria-label={hint}
      title={inline ? hint : undefined}
      data-tooltip={inline ? undefined : hint}
      onClick={() => onChange(next)}
    >
      {label}
    </Button>
  );
}
