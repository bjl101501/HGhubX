import { tr } from "../shared/i18n";
import { copyText } from "../shared/lib/clipboard";
import { showToast } from "../shared/model/store";

export function unwrapProxiedMediaUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return "";

  try {
    const isLocalProxy =
      trimmed.startsWith("media://") ||
      trimmed.startsWith("hgmedia://") ||
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(trimmed);
    if (isLocalProxy) {
      const parsed = new URL(trimmed);
      const inner = parsed.searchParams.get("u") ?? parsed.searchParams.get("url");
      if (inner && /^https?:\/\//i.test(inner.trim())) {
        return inner.trim();
      }
    }
  } catch {
    // Fall back to trimmed value when URL parsing fails.
  }

  return trimmed;
}

export function resolveCopyableVideoUrl(
  rawUrl?: string | null,
  fallbackUrl?: string | null,
): string {
  const primary = unwrapProxiedMediaUrl(rawUrl);
  if (/^https?:\/\//i.test(primary)) return primary;

  const secondary = unwrapProxiedMediaUrl(fallbackUrl);
  if (/^https?:\/\//i.test(secondary)) return secondary;

  return primary || secondary;
}

export async function copyVideoUrl(
  rawUrl?: string | null,
  fallbackUrl?: string | null,
): Promise<boolean> {
  const resolved = resolveCopyableVideoUrl(rawUrl, fallbackUrl);
  if (!resolved) {
    showToast(tr("ext.videoUrlUnavailable"));
    return false;
  }
  try {
    await copyText(resolved);
    showToast(tr("ext.videoUrlCopied"));
    return true;
  } catch {
    showToast(tr("ext.videoUrlCopyFailed"));
    return false;
  }
}
