import { formatAttachmentSize } from "@shared/attachment-size";
import type {
  AttachmentDocumentResult,
  AttachmentDocumentUnavailableReason,
  ReaderKind,
} from "@shared/attachment-reader";
import {
  MAX_READER_PDF_BYTES,
  MAX_READER_TEXT_BYTES,
} from "@shared/constants/attachments";
import { t } from "@shared/l10n";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cls } from "reactutils";
import { useClickOutside } from "../../../../hooks/use-click-outside";
import { useDropdownPosition } from "../../../../hooks/use-dropdown-position";
import { useEscapeKey } from "../../../../hooks/use-escape-key";
import { usePopupLayer } from "../../../../hooks/use-popup-layer";
import { hasOpenPopupLayer } from "../../../../popup-layer";
import { Button } from "../../../button";
import { IconButton } from "../../../icon-button";
import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconFile,
  IconFolder,
  IconX,
} from "../../../icons";
import { Markdown } from "../../../markdown";
import { prefersReducedMotion } from "../thread-scroll";
import "./index.css";

/**
 * Master switch for the in-app attachment reader (Markdown / HTML / PDF / plain
 * text). Same idea as `IMAGE_PREVIEW_ENABLED`: setting it `false` returns every
 * previewable chip to its previous click behaviour (reveal in the OS file
 * manager).
 */
export const ATTACHMENT_READER_ENABLED = true;

/**
 * One-key fallback for the FLIP open/close animation: `false` switches both the
 * open and the close to the plain `scale(.96) + translateY(8px)` / `scale(.98)`
 * fade, leaving every other behaviour unchanged.
 */
export const ATTACHMENT_READER_FLIP = true;

export type { ReaderKind };

export interface ReaderDocument {
  /** Attachment index within its owner — what reveal / the read channels take. */
  index: number;
  name: string;
  kind: ReaderKind;
  /** Byte size when known (header meta). */
  size?: number;
  /** Human-readable size when only a label exists (session prompt entries). */
  sizeLabel?: string;
}

/** The clicked chip: the FLIP origin, and what focus returns to on close. */
export interface ReaderOrigin {
  el: HTMLElement;
  rect: DOMRect;
}

export interface AttachmentReaderProps {
  /** Documents of one owner, in attachment order (the `n / m` sequence). */
  documents: readonly ReaderDocument[];
  index: number;
  onIndexChange: (next: number) => void;
  /** Called when a close starts (Esc / ✕ / backdrop); the owner unmounts on `onClosed`. */
  onClose?: () => void;
  /** Called once the close animation finished (or instantly under reduced motion). */
  onClosed?: () => void;
  /** Read one document through the owner's channel (message / session / draft). */
  load: (doc: ReaderDocument) => Promise<AttachmentDocumentResult>;
  /** Omitted ⇒ the header renders no "Show in folder" button. */
  onReveal?: (doc: ReaderDocument) => void | Promise<void>;
  /** FLIP origin; absent or unusable ⇒ the plain fallback open animation. */
  origin?: ReaderOrigin | null;
}

const OPEN_MS = 240;
const CLOSE_MS = 200;
const FADE_MS = 240;
const LOADING_DELAY_MS = 120;
const PDF_READY_BEAT_MS = 120;
const FRAME_READY_FALLBACK_MS = 8000;
const MIN_FLIP_SCALE = 0.02;
const MAX_CACHED_DOCS = 5;

/**
 * HTML renders with full browser capability (scripts, network, sibling
 * resources) inside an opaque origin: `allow-same-origin` is deliberately
 * absent, so the page can never reach `window.imb`, the app DOM or local
 * interfaces. Links leave through the injected bridge → `window.open` → the
 * shell's `setWindowOpenHandler` (safe schemes open in the OS browser).
 */
const HTML_FRAME_SANDBOX =
  "allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock";

type Phase = "opening" | "open" | "closing";

type Loaded =
  | { status: "ready"; kind: "markdown"; text: string }
  | { status: "ready"; kind: "text"; text: string }
  | { status: "ready"; kind: "html"; url: string }
  | { status: "ready"; kind: "pdf"; blobUrl: string }
  | {
      status: "unavailable";
      reason: AttachmentDocumentUnavailableReason;
      detail?: string;
    };

interface ContentLayer {
  id: number;
  docKey: string;
  doc: ReaderDocument;
  loaded: Loaded;
  ready: boolean;
  failed: boolean;
}

interface FlipMetrics {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function revokeBlob(entry: Loaded | undefined): void {
  if (entry !== undefined && entry.status === "ready" && entry.kind === "pdf") {
    URL.revokeObjectURL(entry.blobUrl);
  }
}

function toLoaded(result: AttachmentDocumentResult): Loaded {
  if (result.status === "unavailable") {
    return { status: "unavailable", reason: result.reason };
  }
  if (result.kind === "html") {
    return { status: "ready", kind: "html", url: result.url };
  }
  if (result.kind === "pdf") {
    try {
      const blob = new Blob([decodeBase64(result.base64)], {
        type: "application/pdf",
      });
      return {
        status: "ready",
        kind: "pdf",
        blobUrl: URL.createObjectURL(blob),
      };
    } catch {
      return { status: "unavailable", reason: "unreadable" };
    }
  }
  return result.kind === "markdown"
    ? { status: "ready", kind: "markdown", text: result.text }
    : { status: "ready", kind: "text", text: result.text };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extensionLabel(doc: ReaderDocument): string {
  const ext = /\.([a-z0-9]+)$/i.exec(doc.name)?.[1];
  return (ext ?? doc.kind).toUpperCase();
}

function metaLabel(doc: ReaderDocument): string {
  const size =
    doc.size !== undefined
      ? formatAttachmentSize(doc.size)
      : (doc.sizeLabel ?? "");
  return size.length > 0
    ? `${extensionLabel(doc)} · ${size}`
    : extensionLabel(doc);
}

function writeFlipVars(dialog: HTMLElement, metrics: FlipMetrics): void {
  dialog.style.setProperty("--imb-reader-flip-sx", String(metrics.sx));
  dialog.style.setProperty("--imb-reader-flip-sy", String(metrics.sy));
  dialog.style.setProperty("--imb-reader-flip-tx", `${metrics.tx}px`);
  dialog.style.setProperty("--imb-reader-flip-ty", `${metrics.ty}px`);
}

function clearFlipInline(dialog: HTMLElement): void {
  dialog.style.removeProperty("--imb-reader-flip-sx");
  dialog.style.removeProperty("--imb-reader-flip-sy");
  dialog.style.removeProperty("--imb-reader-flip-tx");
  dialog.style.removeProperty("--imb-reader-flip-ty");
  dialog.style.removeProperty("transform");
}

function flipStartTransform(metrics: FlipMetrics): string {
  return `translate(${metrics.tx}px, ${metrics.ty}px) scale(${metrics.sx}, ${metrics.sy})`;
}

function measureOpenFlip(
  dialog: HTMLElement,
  origin: ReaderOrigin | null,
): FlipMetrics | null {
  if (!ATTACHMENT_READER_FLIP || origin === null || !origin.el.isConnected) {
    return null;
  }
  const rect = origin.rect;
  if (rect.width <= 0 || rect.height <= 0) return null;
  return metricsForRect(dialog, rect);
}

function metricsForRect(
  dialog: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
): FlipMetrics | null {
  const box = dialog.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  return {
    sx: rect.width / box.width,
    sy: rect.height / box.height,
    tx: rect.left - box.left,
    ty: rect.top - box.top,
  };
}

/** Fresh rect of the origin chip; `null` once it is gone or off-screen. */
function liveOriginRect(origin: ReaderOrigin | null): DOMRect | null {
  if (!ATTACHMENT_READER_FLIP || origin === null || !origin.el.isConnected) {
    return null;
  }
  const rect = origin.el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (
    rect.right <= 0 ||
    rect.bottom <= 0 ||
    rect.left >= window.innerWidth ||
    rect.top >= window.innerHeight
  ) {
    return null;
  }
  return rect;
}

function focusablesIn(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
}

export function AttachmentReader({
  documents,
  index,
  onIndexChange,
  onClose,
  onClosed,
  load,
  onReveal,
  origin = null,
}: AttachmentReaderProps): React.JSX.Element | null {
  const titleId = useId();
  const listboxId = useId();
  const reducedRef = useRef(prefersReducedMotion());
  const [phase, setPhaseState] = useState<Phase>(() =>
    prefersReducedMotion() ? "open" : "opening",
  );
  const phaseRef = useRef<Phase>(phase);
  const updatePhase = useCallback((next: Phase): void => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const dialogRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const countRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [layers, setLayers] = useState<ContentLayer[]>([]);
  const layersRef = useRef(layers);
  layersRef.current = layers;
  const layerIdRef = useRef(0);
  const cacheRef = useRef<Map<string, Loaded>>(new Map());
  const loadSeqRef = useRef(0);
  const [attempt, setAttempt] = useState(0);
  const [, setRevision] = useState(0);
  const bumpRevision = useCallback((): void => {
    setRevision((value) => value + 1);
  }, []);
  const [loadingVisible, setLoadingVisible] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const revealingRef = useRef(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const listOpenRef = useRef(false);
  const [activeListIndex, setActiveListIndex] = useState(0);
  const activeListIndexRef = useRef(0);
  activeListIndexRef.current = activeListIndex;

  const documentsRef = useRef(documents);
  documentsRef.current = documents;
  const indexRef = useRef(index);
  indexRef.current = index;
  const loadRef = useRef(load);
  loadRef.current = load;
  const onIndexChangeRef = useRef(onIndexChange);
  onIndexChangeRef.current = onIndexChange;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const onRevealRef = useRef(onReveal);
  onRevealRef.current = onReveal;
  const originRef = useRef(origin);
  originRef.current = origin;

  const doc = documents[index];
  const docKey =
    doc === undefined ? "" : `${doc.kind}:${doc.index}:${doc.name}`;
  const docKeyRef = useRef(docKey);
  docKeyRef.current = docKey;
  const loaded: Loaded | null =
    docKey.length > 0 ? (cacheRef.current.get(docKey) ?? null) : null;

  const setOpenList = useCallback((open: boolean): void => {
    listOpenRef.current = open;
    setListOpen(open);
  }, []);

  const storeLoaded = useCallback((key: string, entry: Loaded): void => {
    const cache = cacheRef.current;
    if (cache.has(key)) cache.delete(key);
    cache.set(key, entry);
    const protectedKeys = new Set(
      layersRef.current.map((layer) => layer.docKey),
    );
    protectedKeys.add(key);
    for (const oldest of cache.keys()) {
      if (cache.size <= MAX_CACHED_DOCS) break;
      if (protectedKeys.has(oldest)) continue;
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      revokeBlob(evicted);
    }
  }, []);

  const markLayerReady = useCallback((id: number): void => {
    setLayers((prev) => {
      let changed = false;
      const next = prev.map((layer) => {
        if (layer.id !== id || layer.ready) return layer;
        changed = true;
        return { ...layer, ready: true };
      });
      return changed ? next : prev;
    });
  }, []);

  const markLayerFailed = useCallback((id: number): void => {
    setLayers((prev) => {
      let changed = false;
      const next = prev.map((layer) => {
        if (layer.id !== id || (layer.ready && layer.failed)) return layer;
        changed = true;
        return { ...layer, ready: true, failed: true };
      });
      return changed ? next : prev;
    });
  }, []);

  const cancelOpeningRef = useRef<(() => void) | null>(null);
  const closeCleanupRef = useRef<(() => void) | null>(null);
  const closedRef = useRef(false);

  const finishClose = useCallback((): void => {
    if (closedRef.current) return;
    closedRef.current = true;
    closeCleanupRef.current?.();
    closeCleanupRef.current = null;
    onClosedRef.current?.();
  }, []);

  const requestClose = useCallback((): void => {
    if (phaseRef.current === "closing" || closedRef.current) return;
    onCloseRef.current?.();
    const dialog = dialogRef.current;
    if (dialog === null) {
      updatePhase("closing");
      finishClose();
      return;
    }
    cancelOpeningRef.current?.();
    cancelOpeningRef.current = null;
    clearFlipInline(dialog);
    delete dialog.dataset.open;
    if (reducedRef.current) {
      updatePhase("closing");
      finishClose();
      return;
    }
    let mode: "flip" | "plain" = "plain";
    const originRect = liveOriginRect(originRef.current);
    if (originRect !== null) {
      const metrics = metricsForRect(dialog, originRect);
      if (metrics !== null) {
        writeFlipVars(dialog, metrics);
        mode = "flip";
      }
    }
    dialog.dataset.open = mode;
    updatePhase("closing");
    let timer: number | null = window.setTimeout(finishLocal, CLOSE_MS);
    function finishLocal(): void {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      dialog?.removeEventListener("animationend", onEnd);
      if (dialog !== null) clearFlipInline(dialog);
      finishClose();
    }
    function onEnd(event: AnimationEvent): void {
      if (event.target === dialog) finishLocal();
    }
    dialog.addEventListener("animationend", onEnd);
    closeCleanupRef.current = (): void => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      dialog.removeEventListener("animationend", onEnd);
    };
  }, [finishClose, updatePhase]);

  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  const goTo = useCallback((next: number): void => {
    if (phaseRef.current === "closing") return;
    const count = documentsRef.current.length;
    if (count <= 1) return;
    const wrapped = ((next % count) + count) % count;
    if (wrapped === indexRef.current) return;
    onIndexChangeRef.current(wrapped);
  }, []);

  const retry = useCallback((): void => {
    const key = docKeyRef.current;
    if (key.length === 0) return;
    const removed = cacheRef.current.get(key);
    cacheRef.current.delete(key);
    revokeBlob(removed);
    setAttempt((value) => value + 1);
    bumpRevision();
  }, [bumpRevision]);

  const closeList = useCallback(
    (focusTrigger = false): void => {
      if (!listOpenRef.current) return;
      setOpenList(false);
      if (focusTrigger) countRef.current?.focus();
    },
    [setOpenList],
  );

  const focusAfterTrigger = useCallback((backwards: boolean): void => {
    const dialog = dialogRef.current;
    const trigger = countRef.current;
    if (dialog === null || trigger === null) return;
    const focusables = focusablesIn(dialog);
    const at = focusables.indexOf(trigger);
    if (at < 0) return;
    const next =
      focusables[
        (at + (backwards ? -1 : 1) + focusables.length) % focusables.length
      ];
    next?.focus();
  }, []);

  const chooseDoc = useCallback(
    (next: number): void => {
      const count = documentsRef.current.length;
      if (next >= 0 && next < count && next !== indexRef.current) {
        onIndexChangeRef.current(next);
      }
      closeList(false);
      countRef.current?.focus();
    },
    [closeList],
  );

  const { panelStyle, positionPanel } = useDropdownPosition(countRef, 240, 320);
  const outsideRefs = useMemo(() => [countRef, listRef], []);

  const openList = useCallback((): void => {
    if (phaseRef.current === "closing" || listOpenRef.current) return;
    positionPanel();
    setActiveListIndex(indexRef.current);
    setOpenList(true);
  }, [positionPanel, setOpenList]);

  const closeListFromOutside = useCallback((): void => {
    closeList(false);
  }, [closeList]);

  const closeListFromEscape = useCallback((): void => {
    closeList(true);
  }, [closeList]);

  useClickOutside(outsideRefs, closeListFromOutside, listOpen);
  useEscapeKey(closeListFromEscape, listOpen);
  usePopupLayer(listOpen);

  const onListKeyDown = (
    event: React.KeyboardEvent<HTMLUListElement>,
  ): void => {
    const count = documentsRef.current.length;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveListIndex((prev) => Math.min(prev + 1, count - 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveListIndex((prev) => Math.max(prev - 1, 0));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveListIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setActiveListIndex(count - 1);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      chooseDoc(activeListIndexRef.current);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      closeList(false);
      focusAfterTrigger(event.shiftKey);
    }
  };

  // The open animation starts from a measured FLIP (or the plain fallback) in
  // the same layout effect, before the first paint, so the panel never flashes
  // at its final size first.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (phaseRef.current !== "opening") return;
    const metrics = measureOpenFlip(dialog, originRef.current);
    if (metrics === null || metrics.sx < MIN_FLIP_SCALE) {
      dialog.dataset.open = "plain";
    } else {
      writeFlipVars(dialog, metrics);
      dialog.dataset.open = "flip";
      dialog.style.transform = flipStartTransform(metrics);
    }
    let finished = false;
    let timer: number | null = window.setTimeout(finish, OPEN_MS);
    function cleanup(): void {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      dialog?.removeEventListener("animationend", onEnd);
      cancelOpeningRef.current = null;
    }
    function finish(): void {
      if (finished) return;
      finished = true;
      cleanup();
      if (phaseRef.current !== "opening") return;
      if (dialog !== null) {
        clearFlipInline(dialog);
        delete dialog.dataset.open;
      }
      updatePhase("open");
    }
    function onEnd(event: AnimationEvent): void {
      if (event.target === dialog) finish();
    }
    dialog.addEventListener("animationend", onEnd);
    cancelOpeningRef.current = cleanup;
    return cleanup;
  }, [updatePhase]);

  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (docKey.length === 0) return;
    if (cacheRef.current.has(docKey)) return;
    const target = documentsRef.current[indexRef.current];
    if (target === undefined) return;
    const seq = ++loadSeqRef.current;
    let alive = true;
    void Promise.resolve()
      .then(() => loadRef.current(target))
      .then(
        (result) => {
          if (!alive || seq !== loadSeqRef.current) return;
          storeLoaded(docKey, toLoaded(result));
          bumpRevision();
        },
        (error: unknown) => {
          if (!alive || seq !== loadSeqRef.current) return;
          storeLoaded(docKey, {
            status: "unavailable",
            reason: "unreadable",
            detail: errorMessage(error),
          });
          bumpRevision();
        },
      );
    return () => {
      alive = false;
    };
  }, [docKey, attempt, storeLoaded, bumpRevision]);

  useEffect(() => {
    if (doc === undefined || loaded === null) return;
    const readyNow =
      loaded.status === "unavailable" ||
      loaded.kind === "markdown" ||
      loaded.kind === "text";
    setLayers((prev) => {
      const top = prev[prev.length - 1];
      if (top !== undefined && top.docKey === docKey && top.loaded === loaded) {
        return prev;
      }
      layerIdRef.current += 1;
      const layer: ContentLayer = {
        id: layerIdRef.current,
        docKey,
        doc,
        loaded,
        ready: readyNow,
        failed: false,
      };
      return top === undefined ? [layer] : [top, layer];
    });
  }, [doc, docKey, loaded]);

  // Keep the previous layer fully opaque under the incoming one, and drop it
  // only after the new layer's fade-in has finished.
  useEffect(() => {
    if (layers.length < 2) return;
    const top = layers[layers.length - 1];
    if (top === undefined || !top.ready || phase !== "open") return;
    const delay = reducedRef.current ? 0 : FADE_MS;
    const timer = window.setTimeout(() => {
      setLayers((prev) =>
        prev.length > 1 && prev[prev.length - 1]?.id === top.id
          ? [prev[prev.length - 1]]
          : prev,
      );
    }, delay);
    return () => window.clearTimeout(timer);
  }, [layers, phase]);

  useEffect(() => {
    if (docKey.length === 0) return;
    if (loaded !== null) {
      setLoadingVisible(false);
      return;
    }
    if (reducedRef.current) {
      setLoadingVisible(true);
      return;
    }
    const timer = window.setTimeout(
      () => setLoadingVisible(true),
      LOADING_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [docKey, loaded]);

  useEffect(() => {
    setRevealError(null);
  }, [docKey]);

  useEffect(() => {
    if (documents.length <= 1 && listOpenRef.current) closeList(false);
  }, [documents.length, closeList]);

  useEffect(() => {
    if (!listOpen) return;
    const reposition = (): void => positionPanel();
    window.addEventListener("resize", reposition);
    document.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("scroll", reposition, true);
    };
  }, [listOpen, positionPanel]);

  useLayoutEffect(() => {
    if (!listOpen) return;
    const panel = listRef.current;
    if (panel === null) return;
    const row = panel.querySelector<HTMLElement>(
      `[data-doc-index="${activeListIndex}"]`,
    );
    row?.focus();
  }, [listOpen, activeListIndex, panelStyle]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // A portaled popup (the document list, or anything opened from it) owns
      // Escape / Tab / arrows while it is open; capture would otherwise fire
      // before the popup's own bubble-phase Escape handler.
      if (hasOpenPopupLayer()) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        requestCloseRef.current();
        return;
      }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        if (documentsRef.current.length <= 1) return;
        event.stopPropagation();
        goTo(indexRef.current + (event.key === "ArrowLeft" ? -1 : 1));
        return;
      }
      if (event.key === "Tab") {
        const dialog = dialogRef.current;
        if (dialog === null) return;
        const focusables = focusablesIn(dialog);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus({ preventScroll: true });
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const at = active === null ? -1 : focusables.indexOf(active);
        if (event.shiftKey) {
          if (at <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1]?.focus();
          }
        } else if (at === -1 || at === focusables.length - 1) {
          event.preventDefault();
          focusables[0]?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [goTo]);

  useEffect(() => {
    return () => {
      closeCleanupRef.current?.();
      closeCleanupRef.current = null;
      cancelOpeningRef.current?.();
      cancelOpeningRef.current = null;
      for (const entry of cacheRef.current.values()) revokeBlob(entry);
      cacheRef.current.clear();
    };
  }, []);

  const reveal = useCallback(async (): Promise<void> => {
    const target = documentsRef.current[indexRef.current];
    const handler = onRevealRef.current;
    if (target === undefined || handler === undefined || revealingRef.current) {
      return;
    }
    setRevealError(null);
    revealingRef.current = true;
    setRevealing(true);
    try {
      await handler(target);
    } catch (error) {
      setRevealError(errorMessage(error));
    } finally {
      revealingRef.current = false;
      setRevealing(false);
    }
  }, []);

  const goToRef = useRef(goTo);
  goToRef.current = goTo;

  if (doc === undefined) return null;

  const count = documents.length;
  const currentLabel = t("Document ${n} of ${m}: ${name}", {
    n: String(index + 1),
    m: String(count),
    name: doc.name,
  });

  const layersNodes = layers.map((layer) => {
    const layerLoaded = layer.loaded;
    let body: React.ReactNode;
    if (layer.failed) {
      body = (
        <ReaderStateView
          kind={layer.doc.kind}
          reason="unreadable"
          onRetry={retry}
        />
      );
    } else if (layerLoaded.status === "unavailable") {
      body = (
        <ReaderStateView
          kind={layer.doc.kind}
          reason={layerLoaded.reason}
          detail={layerLoaded.detail}
          onRetry={retry}
        />
      );
    } else if (layerLoaded.kind === "markdown") {
      body = (
        <div className="imb-reader-scroll">
          <div className="imb-reader-sheet">
            <Markdown content={layerLoaded.text} linkifyPaths={false} />
          </div>
        </div>
      );
    } else if (layerLoaded.kind === "text") {
      body = (
        <div className="imb-reader-scroll">
          <pre className="imb-reader-sheet imb-reader-text">
            {layerLoaded.text}
          </pre>
        </div>
      );
    } else if (layerLoaded.kind === "html") {
      body = (
        <ReaderFrame
          kind="html"
          src={layerLoaded.url}
          name={layer.doc.name}
          sandbox={HTML_FRAME_SANDBOX}
          ready={layer.ready}
          onReady={() => markLayerReady(layer.id)}
          onFailed={() => markLayerFailed(layer.id)}
        />
      );
    } else {
      body = (
        <ReaderFrame
          kind="pdf"
          src={layerLoaded.blobUrl}
          name={layer.doc.name}
          ready={layer.ready}
          onReady={() => markLayerReady(layer.id)}
          onFailed={() => markLayerFailed(layer.id)}
        />
      );
    }
    return (
      <div
        key={layer.id}
        className={cls("imb-reader-content", layer.ready && "imb-is-ready")}
      >
        {body}
      </div>
    );
  });

  const docList =
    listOpen && panelStyle !== null
      ? createPortal(
          <ul
            id={listboxId}
            ref={listRef}
            className="imb-reader-doclist imb-menu-surface"
            role="listbox"
            aria-label={t("Documents")}
            style={{
              position: "fixed",
              top: panelStyle.top,
              bottom: panelStyle.bottom,
              left: panelStyle.left,
              width: Math.min(420, Math.max(panelStyle.width, 240)),
              maxHeight: panelStyle.maxHeight,
            }}
            onKeyDown={onListKeyDown}
          >
            {documents.map((item, i) => (
              <li
                key={`${item.kind}:${item.index}:${item.name}`}
                role="option"
                data-doc-index={i}
                aria-selected={i === index}
                aria-current={i === index ? "true" : undefined}
                tabIndex={-1}
                className={cls(
                  "imb-menu-row",
                  "imb-reader-doclist-row",
                  i === index && "imb-is-current",
                )}
                title={item.name}
                onClick={() => chooseDoc(i)}
                onMouseEnter={() => setActiveListIndex(i)}
              >
                <IconFile className="imb-icon imb-sm" aria-hidden="true" />
                <span className="imb-reader-doclist-name">{item.name}</span>
                <span className="imb-reader-doclist-ext">
                  {extensionLabel(item)}
                </span>
              </li>
            ))}
          </ul>,
          document.body,
        )
      : null;

  return createPortal(
    <div
      ref={overlayRef}
      className="imb-reader-overlay"
      data-phase={phase}
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (hasOpenPopupLayer()) return;
        requestClose();
      }}
    >
      <div
        ref={dialogRef}
        className="imb-reader-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={loaded === null || undefined}
        tabIndex={-1}
        data-kind={doc.kind}
      >
        <header className="imb-reader-head">
          <IconFile
            className="imb-icon imb-sm imb-reader-kind-icon"
            aria-hidden="true"
          />
          <div className="imb-reader-titles">
            <span id={titleId} className="imb-reader-name" title={doc.name}>
              {doc.name}
            </span>
            <span className="imb-reader-meta imb-num">{metaLabel(doc)}</span>
          </div>
          {onReveal !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              className="imb-reader-reveal"
              icon={
                <IconFolder className="imb-icon imb-sm" aria-hidden="true" />
              }
              aria-label={t("Show in folder")}
              title={t("Show in folder")}
              disabled={revealing}
              onClick={() => void reveal()}
            >
              <span className="imb-reader-reveal-label">
                {t("Show in folder")}
              </span>
            </Button>
          )}
          <IconButton
            label={t("Close")}
            size={16}
            boxSize={28}
            className="imb-reader-close"
            onClick={requestClose}
          >
            <IconX />
          </IconButton>
        </header>
        <div
          className="imb-reader-body"
          aria-busy={loaded === null || undefined}
        >
          {docKey.length > 0 && loaded === null && loadingVisible && (
            <div className="imb-reader-loading" role="status">
              <span
                className="imb-btn-spinner imb-reader-spinner"
                aria-hidden="true"
              />
              <span>{t("Loading…")}</span>
            </div>
          )}
          {layersNodes}
          {revealError !== null && (
            <p className="imb-reader-error" role="alert">
              {revealError}
            </p>
          )}
        </div>
        {count > 1 && (
          <footer className="imb-reader-foot">
            <IconButton
              label={t("Previous document")}
              size={16}
              boxSize={26}
              onClick={() => goTo(index - 1)}
            >
              <IconChevronLeft />
            </IconButton>
            <button
              ref={countRef}
              type="button"
              className="imb-reader-count"
              aria-haspopup="listbox"
              aria-expanded={listOpen}
              aria-controls={listOpen ? listboxId : undefined}
              aria-label={currentLabel}
              onClick={() => {
                if (listOpenRef.current) closeList(true);
                else openList();
              }}
              onKeyDown={(event) => {
                if (
                  !listOpenRef.current &&
                  (event.key === "ArrowDown" || event.key === "ArrowUp")
                ) {
                  event.preventDefault();
                  openList();
                }
              }}
            >
              <span>{`${index + 1} / ${count}`}</span>
              <IconChevronDown
                className="imb-icon imb-2xs"
                aria-hidden="true"
              />
            </button>
            <IconButton
              label={t("Next document")}
              size={16}
              boxSize={26}
              onClick={() => goTo(index + 1)}
            >
              <IconChevronRight />
            </IconButton>
          </footer>
        )}
        <span className="imb-reader-sr" aria-live="polite">
          {currentLabel}
        </span>
      </div>
      {docList}
    </div>,
    document.body,
  );
}

function ReaderFrame({
  kind,
  src,
  name,
  sandbox,
  ready,
  onReady,
  onFailed,
}: {
  kind: "html" | "pdf";
  src: string;
  name: string;
  sandbox?: string;
  ready: boolean;
  onReady: () => void;
  onFailed: () => void;
}): React.JSX.Element {
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    if (ready) return;
    const timers: number[] = [];
    if (kind === "pdf") {
      timers.push(
        window.setTimeout(() => onReadyRef.current(), PDF_READY_BEAT_MS),
      );
    }
    timers.push(
      window.setTimeout(() => onReadyRef.current(), FRAME_READY_FALLBACK_MS),
    );
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [kind, ready]);
  return (
    <iframe
      className="imb-reader-frame"
      src={src}
      title={name}
      tabIndex={-1}
      {...(sandbox === undefined ? {} : { sandbox })}
      onLoad={onReady}
      onError={onFailed}
    />
  );
}

function ReaderStateView({
  kind,
  reason,
  detail,
  onRetry,
}: {
  kind: ReaderKind;
  reason: AttachmentDocumentUnavailableReason;
  detail?: string;
  onRetry?: () => void;
}): React.JSX.Element {
  let title: string;
  let desc: string | null = null;
  let retryable = false;
  switch (reason) {
    case "missing":
      title = t("The file no longer exists.");
      desc = t("It may have been moved or deleted.");
      retryable = true;
      break;
    case "too-large":
      title = t("This file is too large to preview.");
      desc = t("The preview limit is ${size}.", {
        size: formatAttachmentSize(
          kind === "pdf" ? MAX_READER_PDF_BYTES : MAX_READER_TEXT_BYTES,
        ),
      });
      break;
    case "unreadable":
      title = t("Could not read this file.");
      desc = detail !== undefined && detail.length > 0 ? detail : null;
      retryable = true;
      break;
    default:
      title = t("This file cannot be previewed.");
      break;
  }
  return (
    <div className="imb-reader-state" role="status">
      <div className="imb-reader-state-box">
        <IconFile className="imb-reader-state-icon" aria-hidden="true" />
        <div className="imb-reader-state-title">{title}</div>
        {desc !== null && (
          <div className="imb-reader-state-desc" title={desc}>
            {desc}
          </div>
        )}
        {retryable && onRetry !== undefined && (
          <div className="imb-reader-state-actions">
            <Button variant="ghost" size="sm" onClick={onRetry}>
              {t("Retry")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
