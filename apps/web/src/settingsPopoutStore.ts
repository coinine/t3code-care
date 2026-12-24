import { create } from "zustand";

import { isElectron } from "./env";
import { trackPenPresses } from "./lib/pressPointer";
import {
  createPopoutContainer,
  makeNodesWithThisDocument,
  mirrorDocumentStyles,
  stylesLoaded,
  trackWindowButtons,
} from "./threadPopoutStore";

export interface SettingsPopout {
  readonly name: string;
  readonly window: Window;
  readonly content: HTMLElement;
  readonly popups: HTMLElement;
  readonly stopMirroringStyles: () => void;
}

export const settingsPopoutSupported = isElectron;

export const useSettingsPopoutStore = create<{
  readonly popout: SettingsPopout | null;
}>(() => ({ popout: null }));

export function useSettingsPopout(): SettingsPopout | null {
  return useSettingsPopoutStore((state) => state.popout);
}

export function useSettingsPopoutActive(): boolean {
  return useSettingsPopoutStore((state) => state.popout !== null);
}

let openedSettingsPopouts = 0;
let isOpening = false;
let closingInternally = false;
let pendingCancel: (() => void) | null = null;

export async function openSettingsPopout(
  title: string,
  onExternalClose: () => void,
): Promise<boolean> {
  if (!settingsPopoutSupported) return false;
  const existing = useSettingsPopoutStore.getState().popout;
  if (existing) {
    void window.desktopBridge?.revealThreadPopout(existing.name);
    return true;
  }
  if (isOpening) return true;
  isOpening = true;

  let cancelled = false;
  let pending: { readonly window: Window; readonly stopMirroringStyles: () => void } | null = null;
  pendingCancel = () => {
    cancelled = true;
    pending?.window.close();
  };

  try {
    openedSettingsPopouts += 1;
    const name = `t3-settings-popout:${openedSettingsPopouts}`;
    await window.desktopBridge?.allowThreadPopout(name);
    if (cancelled) return true;
    const child = window.open("about:blank", name, "popup");
    if (child === null) return false;

    child.document.title = title;
    child.document.body.dataset.settingsPopout = "true";
    makeNodesWithThisDocument(child.document);
    trackPenPresses(child.document);
    const stopMirroringDocument = mirrorDocumentStyles(child.document);
    const stopTrackingWindowButtons = trackWindowButtons(child.document, name);
    const stopMirroringStyles = () => {
      stopMirroringDocument();
      stopTrackingWindowButtons();
    };
    pending = { window: child, stopMirroringStyles };

    const closed = new Promise<"closed">((resolve) => {
      child.addEventListener("pagehide", () => resolve("closed"), { once: true });
    });
    const ready = await Promise.race([stylesLoaded(child.document), closed]);
    if (ready === "closed" || cancelled || child.closed) return true;

    const popout: SettingsPopout = {
      name,
      window: child,
      content: createPopoutContainer(child.document),
      popups: createPopoutContainer(child.document),
      stopMirroringStyles,
    };

    child.addEventListener("pagehide", () => {
      const wasInternal = closingInternally;
      if (useSettingsPopoutStore.getState().popout?.name === name) {
        useSettingsPopoutStore.setState({ popout: null });
        stopMirroringStyles();
      }
      if (!wasInternal) {
        onExternalClose();
      }
    });

    useSettingsPopoutStore.setState({ popout });
    pending = null;
    return true;
  } finally {
    pending?.stopMirroringStyles();
    pending?.window.close();
    pendingCancel = null;
    isOpening = false;
  }
}

export function closeSettingsPopout(): void {
  pendingCancel?.();
  const current = useSettingsPopoutStore.getState().popout;
  if (!current) return;
  closingInternally = true;
  try {
    useSettingsPopoutStore.setState({ popout: null });
    current.stopMirroringStyles();
    current.window.close();
  } finally {
    closingInternally = false;
  }
}
