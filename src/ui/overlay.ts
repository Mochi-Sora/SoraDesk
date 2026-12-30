// Shared overlay helpers: bottom sheets on mobile, anchored popovers or dialogs on
// desktop. Every overlay shares the same backdrop, Escape handling, and cleanup.

import { el } from "../app";

export interface SheetHandle {
  root: HTMLElement;
  panel: HTMLElement;
  close(): void;
}

export interface SheetOptions {
  title?: string;
  /** Anchor element: on desktop the panel opens below it as a popover. */
  anchor?: HTMLElement | null;
  className?: string;
  onClose?: () => void;
}

const openClosers = new Set<() => void>();

/** Close every open sheet/popover (route changes, profile switches). */
export function closeAllSheets(): void {
  for (const close of [...openClosers]) close();
}

export function openSheet(content: HTMLElement, options: SheetOptions = {}): SheetHandle {
  const root = el("div", "sheet-layer");
  const backdrop = el("div", "sheet-backdrop");
  const panel = el("div", `sheet-panel${options.className ? ` ${options.className}` : ""}`);
  const head = el("div", "sheet-head");
  if (options.title) head.append(el("h3", undefined, options.title));
  const closeBtn = el("button", "btn ghost small sheet-close", "Close");
  closeBtn.type = "button";
  head.append(closeBtn);
  const body = el("div", "sheet-body");
  body.append(content);
  panel.append(head, body);

  if (options.anchor && !document.documentElement.classList.contains("is-mobile")) {
    const rect = options.anchor.getBoundingClientRect();
    panel.classList.add("popover");
    const width = Math.min(380, window.innerWidth - 24);
    panel.style.width = `${width}px`;
    panel.style.left = `${Math.min(Math.max(12, rect.left), window.innerWidth - width - 12)}px`;
    panel.style.top = `${Math.round(rect.bottom + 8)}px`;
  }

  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    document.removeEventListener("keydown", onKey);
    openClosers.delete(close);
    root.remove();
    options.onClose?.();
  };

  openClosers.add(close);
  backdrop.addEventListener("click", close);
  closeBtn.addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  root.append(backdrop, panel);
  document.body.append(root);
  return { root, panel, close };
}

/** A large tappable row for action sheets (mobile long-press menus, attach menu). */
export function sheetActionRow(
  label: string,
  onClick: () => void,
  options: { description?: string; danger?: boolean } = {},
): HTMLButtonElement {
  const row = el("button", `sheet-row${options.danger ? " danger" : ""}`);
  row.type = "button";
  row.append(el("span", "sheet-row-label", label));
  if (options.description) {
    row.append(el("span", "sheet-row-hint", options.description));
  }
  row.addEventListener("click", onClick);
  return row;
}
