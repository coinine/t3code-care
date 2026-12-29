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
  readonly opening: boolean;
}>(() => ({ popout: null, opening: false }));

export function useSettingsPopout(): SettingsPopout | null {
  return useSettingsPopoutStore((state) => state.popout);
}

export function useSettingsPopoutOpening(): boolean {
  return useSettingsPopoutStore((state) => state.opening);
}

export function useSettingsPopoutActive(): boolean {
  return useSettingsPopoutStore((state) => state.popout !== null || state.opening);
}

export function revealSettingsPopout(): boolean {
  const existing = useSettingsPopoutStore.getState().popout;
  if (!existing) return false;
  if (existing.window.closed) {
    useSettingsPopoutStore.setState({ popout: null });
    existing.stopMirroringStyles();
    return false;
  }
  void window.desktopBridge?.revealThreadPopout(existing.name);
  existing.window.focus();
  return true;
}

let openedSettingsPopouts = 0;
let closingInternally = false;
let pendingCancel: (() => void) | null = null;

export async function openSettingsPopout(
  title: string,
  onExternalClose: () => void,
): Promise<boolean> {
  if (!settingsPopoutSupported) return false;
  if (revealSettingsPopout()) return true;
  if (useSettingsPopoutStore.getState().opening) return true;
  useSettingsPopoutStore.setState({ opening: true });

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

    useSettingsPopoutStore.setState({ popout, opening: false });
    pending = null;
    return true;
  } finally {
    pending?.stopMirroringStyles();
    pending?.window.close();
    pendingCancel = null;
    if (useSettingsPopoutStore.getState().opening) {
      useSettingsPopoutStore.setState({ opening: false });
    }
  }
}

export function closeSettingsPopout(): void {
  pendingCancel?.();
  const current = useSettingsPopoutStore.getState().popout;
  if (!current) {
    if (useSettingsPopoutStore.getState().opening) {
      useSettingsPopoutStore.setState({ opening: false });
    }
    return;
  }
  closingInternally = true;
  try {
    useSettingsPopoutStore.setState({ popout: null, opening: false });
    current.stopMirroringStyles();
    current.window.close();
  } finally {
    closingInternally = false;
  }
}
