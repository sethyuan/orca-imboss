import { isSafeExternalUrl } from "./external-links";

/** The subset of Electron's `ContextMenuParams` the menu content depends on. */
export interface NativeContextMenuContext {
  isEditable: boolean;
  selectionText: string;
  linkURL: string;
  editFlags: {
    canCut: boolean;
    canCopy: boolean;
    canPaste: boolean;
    canSelectAll: boolean;
  };
}

export type NativeContextMenuRole = "cut" | "copy" | "paste" | "selectAll";

export type NativeContextMenuItem =
  | { type: "divider" }
  | {
      type: "role";
      role: NativeContextMenuRole;
      /** English translation key; the shell localizes it to the app locale. */
      labelKey: string;
      enabled: boolean;
    }
  | {
      type: "action";
      action: "open-link" | "copy-link";
      /** English translation key; the shell localizes it to the app locale. */
      labelKey: string;
      enabled: boolean;
    };

/**
 * Content of the default native context menu for a right-click the renderer
 * left alone. Empty = show nothing (nothing the click could act on).
 *
 * `Select all` is only offered in editable fields: Chromium reports
 * `canSelectAll` for non-editable regions too, where it would select the whole
 * app UI's text.
 */
export function buildNativeContextMenu(
  ctx: NativeContextMenuContext,
): NativeContextMenuItem[] {
  const linkItems: NativeContextMenuItem[] = [];
  if (ctx.linkURL.length > 0) {
    if (isSafeExternalUrl(ctx.linkURL)) {
      linkItems.push({
        type: "action",
        action: "open-link",
        labelKey: "Open Link",
        enabled: true,
      });
    }
    linkItems.push({
      type: "action",
      action: "copy-link",
      labelKey: "Copy Link Address",
      enabled: true,
    });
  }

  const editItems: NativeContextMenuItem[] = [];
  if (ctx.isEditable) {
    editItems.push(
      {
        type: "role",
        role: "cut",
        labelKey: "Cut",
        enabled: ctx.editFlags.canCut,
      },
      {
        type: "role",
        role: "copy",
        labelKey: "Copy",
        enabled: ctx.editFlags.canCopy,
      },
      {
        type: "role",
        role: "paste",
        labelKey: "Paste",
        enabled: ctx.editFlags.canPaste,
      },
      { type: "divider" },
      {
        type: "role",
        role: "selectAll",
        labelKey: "Select all",
        enabled: ctx.editFlags.canSelectAll,
      },
    );
  } else if (ctx.selectionText.length > 0) {
    editItems.push({
      type: "role",
      role: "copy",
      labelKey: "Copy",
      enabled: ctx.editFlags.canCopy,
    });
  }

  if (linkItems.length > 0 && editItems.length > 0) {
    return [...linkItems, { type: "divider" }, ...editItems];
  }
  return [...linkItems, ...editItems];
}
