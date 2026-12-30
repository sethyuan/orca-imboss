/**
 * Only these schemes are ever handed to the OS. Chat content is model- and
 * user-authored, so an arbitrary `shell.openExternal` target (custom protocol,
 * `file:`, …) must never be reachable from a link.
 */
export function isSafeExternalUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl);
    return (
      protocol === "http:" || protocol === "https:" || protocol === "mailto:"
    );
  } catch {
    return false;
  }
}
