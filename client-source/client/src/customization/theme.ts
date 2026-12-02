/**
 * The supported community customization surface. Keep this file declarative:
 * no URLs, storage, network, HTML, crypto, protocol, or executable hooks.
 */
export const communityTheme = {
  displayName: "AKFES Secure Messenger",
  colors: {
    background: "#0e171b",
    surface: "#142125",
    surfaceRaised: "#203036",
    text: "#edf4f2",
    muted: "#a3b5b6",
    accent: "#91bbc9",
    accentAlt: "#a9dccb",
    line: "#3e5559",
    success: "#a2d6bd",
    warning: "#ffcc68",
    danger: "#ff7f8d",
  },
  radiusPx: 14,
} as const;
