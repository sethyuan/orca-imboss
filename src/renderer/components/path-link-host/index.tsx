import { toImbFileUrl } from "@shared/imb-file";
import { t } from "@shared/l10n";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  clearPathLink,
  getPathLinkRequest,
  subscribePathLinks,
  type PathLinkRequest,
} from "../../path-link";
import {
  AttachmentReader,
  type ReaderDocument,
  type ReaderOrigin,
} from "../modules/chat/attachment-reader";
import { ImageLightbox } from "../modules/chat/image-lightbox";
import { ModuleNotice } from "../module-notice";

/**
 * The single owner of "a path link in a message was clicked".
 *
 * Mounted once in `App` (like `PathBrowserModal`), so every `<Markdown>` in the
 * app — chat bubbles, ask cards, agent sessions, the work-status board — only
 * has to call `openPathLink`. Dispatch follows the boss's rule:
 * - folder → open it in the OS file manager;
 * - md / txt / html / pdf → the in-app document reader;
 * - previewable image → the image viewer;
 * - any other file → reveal (select) it in its folder;
 * - missing / failure → a dismissible error notice.
 */

interface OpenReader {
  key: number;
  path: string;
  doc: ReaderDocument;
  origin: ReaderOrigin | null;
}

interface OpenImage {
  key: number;
  path: string;
  name: string;
  origin: DOMRect | null;
}

async function dispatchPathLink(
  request: PathLinkRequest,
  open: {
    reader: (reader: OpenReader) => void;
    image: (image: OpenImage) => void;
  },
): Promise<void> {
  const { path } = request;
  const info = await imb.files.pathTarget(path);
  if (info.status === "missing") {
    throw new Error(`${t("Path not found")}: ${path}`);
  }
  if (info.status === "folder") {
    await imb.files.openFolderPath(path);
    return;
  }
  if (info.readerKind !== null) {
    const origin = request.origin;
    open.reader({
      key: request.id,
      path,
      doc: {
        index: 0,
        name: info.name,
        kind: info.readerKind,
        ...(info.size !== null ? { size: info.size } : {}),
      },
      origin: origin === null ? null : { el: origin.el, rect: origin.rect },
    });
    return;
  }
  if (info.image) {
    open.image({
      key: request.id,
      path,
      name: info.name,
      origin: request.origin?.rect ?? null,
    });
    return;
  }
  await imb.files.revealPath(path);
}

export function PathLinkHost(): React.JSX.Element | null {
  const request = useSyncExternalStore(subscribePathLinks, getPathLinkRequest);
  const [reader, setReader] = useState<OpenReader | null>(null);
  const [image, setImage] = useState<OpenImage | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const handledRef = useRef(0);

  useEffect(() => {
    if (request === null || request.id <= handledRef.current) return;
    handledRef.current = request.id;
    setNotice(null);
    clearPathLink(request.id);
    void dispatchPathLink(request, {
      reader: setReader,
      image: setImage,
    }).catch((error: unknown) => {
      setNotice(error instanceof Error ? error.message : String(error));
    });
  }, [request]);

  return (
    <>
      {reader !== null && (
        <AttachmentReader
          key={reader.key}
          documents={[reader.doc]}
          index={0}
          onIndexChange={() => {
            /* single document: no navigation */
          }}
          onClosed={() =>
            setReader((current) =>
              current?.key === reader.key ? null : current,
            )
          }
          load={() => imb.files.readPathDocument(reader.path)}
          onReveal={() => imb.files.revealPath(reader.path)}
          origin={reader.origin}
        />
      )}
      {image !== null && (
        <ImageLightbox
          key={image.key}
          images={[{ name: image.name, src: toImbFileUrl(image.path) }]}
          index={0}
          origin={image.origin}
          onIndexChange={() => {
            /* single image: no navigation */
          }}
          onClose={() =>
            setImage((current) => (current?.key === image.key ? null : current))
          }
          onReveal={() => imb.files.revealPath(image.path)}
        />
      )}
      {notice !== null && (
        <ModuleNotice
          tone="error"
          message={notice}
          onDismiss={() => setNotice(null)}
        />
      )}
    </>
  );
}
