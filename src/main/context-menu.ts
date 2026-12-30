import {
  buildNativeContextMenu,
  type NativeContextMenuItem,
} from "@shared/context-menu";
import { isSafeExternalUrl } from "@shared/external-links";
import { t } from "@shared/l10n";
import type { MenuItemConstructorOptions } from "electron";
import { BrowserWindow, clipboard, Menu, shell } from "electron";
import { isE2eHidden } from "./e2e-mode";
import { getResolvedLocale } from "./locale";

/**
 * Native (system) context menu for right-clicks that reach the main process.
 *
 * A renderer `contextmenu` handler that calls `preventDefault()` suppresses the
 * WebContents `context-menu` event, so the app's own HTML menus (context-menu
 * component) and the right-drag gestures of the lightbox and the work-status
 * room keep their behaviour: only right-clicks nothing else claims arrive here.
 *
 * Labels are localized to the app's own locale (not the role's system label),
 * resolved per popup so a live language switch in Settings applies without a
 * restart. Overriding the label keeps the role's accelerator hint.
 */
export function installNativeContextMenu(win: BrowserWindow): void {
  // E2E hidden mode: a native menu would pop up on the machine running the
  // suite. The menu content is asserted through `buildNativeContextMenu`.
  if (isE2eHidden()) return;
  win.webContents.on("context-menu", (_event, params) => {
    const linkURL = params.linkURL;
    const items = buildNativeContextMenu({
      isEditable: params.isEditable,
      selectionText: params.selectionText,
      linkURL,
      editFlags: {
        canCut: params.editFlags.canCut,
        canCopy: params.editFlags.canCopy,
        canPaste: params.editFlags.canPaste,
        canSelectAll: params.editFlags.canSelectAll,
      },
    });
    if (items.length === 0) return;

    const locale = getResolvedLocale();
    const menu = Menu.buildFromTemplate(
      items.map((item) => toTemplateItem(item, linkURL, locale)),
    );
    menu.popup({
      window: win,
      x: params.x,
      y: params.y,
      sourceType: params.menuSourceType,
    });
  });
}

function toTemplateItem(
  item: NativeContextMenuItem,
  linkURL: string,
  locale: string,
): MenuItemConstructorOptions {
  if (item.type === "divider") return { type: "separator" };
  const label = t(item.labelKey, undefined, locale);
  if (item.type === "role") {
    return { role: item.role, label, enabled: item.enabled };
  }
  if (item.action === "open-link") {
    return {
      label,
      enabled: item.enabled,
      click: () => {
        if (isSafeExternalUrl(linkURL)) void shell.openExternal(linkURL);
      },
    };
  }
  return {
    label,
    enabled: item.enabled,
    click: () => {
      clipboard.writeText(linkURL);
    },
  };
}
