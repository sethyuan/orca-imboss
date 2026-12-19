let lastProbeKey: string | null = null;

/**
 * Ask main to probe the speech service's model/voice catalog once for the
 * current probe inputs (`catalogKey`). Shared by the Employees screens so
 * selecting several employees does not fire a probe per mount; a failure stays
 * silent (the field falls back to the free-text input).
 */
export function requestCatalogProbe(catalogKey: string | null): void {
  if (catalogKey === null || catalogKey === lastProbeKey) return;
  lastProbeKey = catalogKey;
  void imb.tts.refreshCatalog().catch(() => {
    // Background probe: failures are deliberately silent.
  });
}
