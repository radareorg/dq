declare function b64(text: string): string;

/** Encode UTF-8 text in both the embedded r2 host and standalone script runtimes. */
export function encodeBase64(text: string): string {
  if (typeof b64 === "function") return b64(text);
  return btoa(
    encodeURIComponent(text).replace(
      /%([0-9A-F]{2})/g,
      (_, hex) => String.fromCharCode(parseInt(hex, 16)),
    ),
  );
}
