import { N_, type MessageKey } from "../../shared/i18n";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export type ProxyDraftFields = {
  address: string;
  username: string;
  password: string;
  hasAuth: boolean;
};

export type ComposedProxyDraft =
  | { ok: true; url: string }
  | { ok: false; errorKey: MessageKey };

function safeDecode(value: string): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Split a saved or pasted proxy URL into address, username, and password fields
 * while keeping invalid/partial drafts untouched for backend validation.
 */
export function parseProxyDraft(raw: string): ProxyDraftFields {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { address: "", username: "", password: "", hasAuth: false };
  }
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const candidate = hasExplicitScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const hasAuth = parsed.username.length > 0 || parsed.password.length > 0;
    const cleanPath = parsed.pathname === "" || parsed.pathname === "/";
    if (!parsed.host || !cleanPath || parsed.search || parsed.hash) {
      return { address: trimmed, username: "", password: "", hasAuth };
    }
    const cleanAddress = hasExplicitScheme
      ? `${parsed.protocol}//${parsed.host}`
      : hasAuth
        ? `http://${parsed.host}`
        : trimmed;
    return {
      address: cleanAddress,
      username: safeDecode(parsed.username),
      password: safeDecode(parsed.password),
      hasAuth,
    };
  } catch {
    return { address: trimmed, username: "", password: "", hasAuth: false };
  }
}

/**
 * Combine the proxy address and optional username/password inputs into a single
 * canonical proxy URL with percent-encoded credentials.
 */
export function composeProxyDraft(
  address: string,
  username: string,
  password: string,
): ComposedProxyDraft {
  const trimmedAddress = address.trim();
  if (!trimmedAddress) {
    return { ok: false, errorKey: N_("network.pleaseEnterAProxyUrl") };
  }
  if (CONTROL_CHAR_RE.test(trimmedAddress)) {
    return { ok: false, errorKey: N_("error.proxyAddressControlChar") };
  }
  if (CONTROL_CHAR_RE.test(username) || CONTROL_CHAR_RE.test(password)) {
    return { ok: false, errorKey: N_("error.proxyAuthControlChar") };
  }

  const hasSeparateAuth = username.length > 0 || password.length > 0;
  if (!hasSeparateAuth) {
    const parsed = parseProxyDraft(trimmedAddress);
    if (parsed.hasAuth) {
      const scheme = (trimmedAddress.includes("://")
        ? trimmedAddress.slice(0, trimmedAddress.indexOf("://"))
        : "http"
      ).toLowerCase();
      if (scheme === "socks4" || scheme === "socks4a") {
        return { ok: false, errorKey: N_("error.proxySocks4AuthUnsupported") };
      }
    }
    return { ok: true, url: trimmedAddress };
  }

  const withScheme = trimmedAddress.includes("://")
    ? trimmedAddress
    : `http://${trimmedAddress}`;
  const sepIdx = withScheme.indexOf("://");
  const scheme = withScheme.slice(0, sepIdx).toLowerCase();
  if (scheme === "socks4" || scheme === "socks4a") {
    return { ok: false, errorKey: N_("error.proxySocks4AuthUnsupported") };
  }
  if (username.length === 0) {
    return { ok: false, errorKey: N_("error.proxyAuthMissingUsername") };
  }

  const rest = withScheme.slice(sepIdx + 3);
  const delimIdx = rest.search(/[/?#]/);
  const authority = delimIdx === -1 ? rest : rest.slice(0, delimIdx);
  const tail = delimIdx === -1 ? "" : rest.slice(delimIdx);
  const atIdx = authority.lastIndexOf("@");
  const hostPart = atIdx === -1 ? authority : authority.slice(atIdx + 1);
  if (!hostPart) {
    return { ok: false, errorKey: N_("error.proxyAddressMissingHost") };
  }

  const encodedUser = encodeURIComponent(username);
  const authPrefix =
    password.length > 0
      ? `${encodedUser}:${encodeURIComponent(password)}@`
      : `${encodedUser}@`;
  return { ok: true, url: `${scheme}://${authPrefix}${hostPart}${tail}` };
}
