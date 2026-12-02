const handlePattern = /^[A-Za-z0-9_.-]{3,64}$/;
const dnsLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const friendOrigin = new RegExp(`^https://${dnsLabel}\\.${dnsLabel}\\.ts\\.net$`);

export function contactFromHash(hash: string): string | null {
  if (!hash.startsWith("#contact=")) return null;
  const handle = hash.slice("#contact=".length);
  return handlePattern.test(handle) ? handle.toLowerCase() : null;
}

export function parseContactFragment(hash: string): {kind: "contact"; handle: string} | {kind: "invalid"} | null {
  if (hash !== "#contact" && !hash.startsWith("#contact=")) return null;
  const handle = contactFromHash(hash);
  return handle ? {kind: "contact", handle} : {kind: "invalid"};
}

// Only publish the web entry point. Native webview and loopback addresses lead
// back to the recipient's own device. The fragment contains a public handle only.
export function shareableContactUrl(username: string, configuredOrigin?: string | null): string | null {
  const { protocol, hostname, origin } = window.location;
  if (!handlePattern.test(username)) return null;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const loopback = host === "localhost" || host.endsWith(".localhost") || /^127(?:\.\d{1,3}){3}$/.test(host)
    || host === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(host);
  const native = "__TAURI_INTERNALS__" in window;
  const fragment = "/#contact=" + username.toLowerCase();
  if (loopback && (protocol === "http:" || protocol === "https:" || (native && protocol === "tauri:"))) {
    return typeof configuredOrigin === "string" && friendOrigin.test(configuredOrigin)
      ? configuredOrigin + fragment : null;
  }
  if (native || protocol !== "https:" || host.endsWith(".invalid") || host === "0.0.0.0"
      || host === "[::]" || host === "[::ffff:0:0]") return null;
  return origin + fragment;
}
