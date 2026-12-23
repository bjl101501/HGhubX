import { tr } from "../shared/i18n";
import { copyText } from "../shared/lib/clipboard";
import { ACTION_TOAST_SLOT, showToast } from "../shared/model/store";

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
  options?: { silent?: boolean },
): Promise<boolean> {
  const silent = Boolean(options?.silent);
  const resolved = resolveCopyableVideoUrl(rawUrl, fallbackUrl);
  if (!resolved) {
    if (!silent) showToast(tr("ext.videoUrlUnavailable"), "info", ACTION_TOAST_SLOT);
    return false;
  }
  try {
    await copyText(resolved);
    if (!silent) showToast(tr("ext.videoUrlCopied"), "ok", ACTION_TOAST_SLOT);
    return true;
  } catch {
    if (!silent) showToast(tr("ext.videoUrlCopyFailed"), "info", ACTION_TOAST_SLOT);
    return false;
  }
}
