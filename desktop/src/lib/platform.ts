export const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** Display the primary shortcut modifier used by this desktop. */
export const modKey = isWindows ? "Ctrl+" : "⌘";
