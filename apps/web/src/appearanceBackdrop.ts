import * as Schema from "effect/Schema";

import { readLocalStorageValue, subscribeLocalStorageKey } from "./hooks/useLocalStorage";

export const CUSTOM_BACKDROP_STORAGE_KEY = "t3code:custom-backdrop:v1";

export const MIN_BACKDROP_VEIL_OPACITY = 20;
export const MAX_BACKDROP_VEIL_OPACITY = 95;
export const DEFAULT_BACKDROP_VEIL_OPACITY = 78;

export const MIN_BACKDROP_BLUR_PX = 0;
export const MAX_BACKDROP_BLUR_PX = 24;
export const DEFAULT_BACKDROP_BLUR_PX = 0;

export const MAX_BACKDROP_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_DREAMSKIN_ZIP_BYTES = 50 * 1024 * 1024;

const IDB_DATABASE_NAME = "t3code-care-backdrop-v1";
const IDB_STORE_NAME = "images";

const SAFE_CSS_COLOR_PATTERN =
  /^\s*(?:#[0-9a-fA-F]{3,4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|(?:rgb|rgba|hsl|hsla|oklch|oklab)\(\s*[0-9.%+\-,\s/a-zA-Z]+\s*\))\s*$/;

const SUPPORTED_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".avif": "image/avif",
  ".gif": "image/gif",
};

const SUPPORTED_IMAGE_MIME_TYPES = new Set(Object.values(SUPPORTED_IMAGE_MIME_BY_EXT));

export const BackdropActiveKindSchema = Schema.Literals(["none", "custom", "dreamskin"]);
export type BackdropActiveKind = typeof BackdropActiveKindSchema.Type;

export const DreamSkinAppearanceSchema = Schema.Literals(["auto", "light", "dark"]);
export type DreamSkinAppearance = typeof DreamSkinAppearanceSchema.Type;

export const CustomBackgroundRecordSchema = Schema.Struct({
  imageKey: Schema.String,
  fileName: Schema.String,
  fileSize: Schema.Number,
  focusX: Schema.Number,
  focusY: Schema.Number,
  updatedAt: Schema.Number,
});
export type CustomBackgroundRecord = typeof CustomBackgroundRecordSchema.Type;

export const DreamSkinRecordSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  author: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  appearance: DreamSkinAppearanceSchema,
  focusX: Schema.Number,
  focusY: Schema.Number,
  accent: Schema.optionalKey(Schema.String),
  imageKey: Schema.String,
  imageFileName: Schema.String,
  fileSize: Schema.Number,
  importedAt: Schema.Number,
});
export type DreamSkinRecord = typeof DreamSkinRecordSchema.Type;

export const AppearanceModeSnapshotSchema = Schema.Literals(["light", "dark", "system"]);
export type AppearanceModeSnapshot = typeof AppearanceModeSnapshotSchema.Type;

export const CustomBackdropStateSchema = Schema.Struct({
  activeKind: BackdropActiveKindSchema,
  activeSkinId: Schema.NullOr(Schema.String),
  veilOpacity: Schema.Number,
  blurPx: Schema.Number,
  customBackground: Schema.NullOr(CustomBackgroundRecordSchema),
  dreamSkins: Schema.Array(DreamSkinRecordSchema),
  followDreamSkinAppearance: Schema.optionalKey(Schema.Boolean),
  appearanceBeforeDreamSkin: Schema.optionalKey(Schema.NullOr(AppearanceModeSnapshotSchema)),
});
export type CustomBackdropState = typeof CustomBackdropStateSchema.Type;

export const DEFAULT_CUSTOM_BACKDROP_STATE: CustomBackdropState = {
  activeKind: "none",
  activeSkinId: null,
  veilOpacity: DEFAULT_BACKDROP_VEIL_OPACITY,
  blurPx: DEFAULT_BACKDROP_BLUR_PX,
  customBackground: null,
  dreamSkins: [],
  followDreamSkinAppearance: true,
  appearanceBeforeDreamSkin: null,
};

export function shouldFollowDreamSkinAppearance(state: CustomBackdropState): boolean {
  return state.followDreamSkinAppearance !== false;
}

/**
 * Computes the next appearance-mode transition when backdrop state changes so DreamSkin's
 * recommended light/dark mode applies automatically and restores cleanly once disabled.
 */
export function planDreamSkinAppearanceTransition(input: {
  readonly nextState: CustomBackdropState;
  readonly currentAppearanceMode: AppearanceModeSnapshot;
}): {
  readonly nextAppearanceBeforeDreamSkin: AppearanceModeSnapshot | null;
  readonly targetAppearanceMode: AppearanceModeSnapshot | null;
} {
  const saved = input.nextState.appearanceBeforeDreamSkin ?? null;
  const follow = shouldFollowDreamSkinAppearance(input.nextState);
  const activeSkin =
    input.nextState.activeKind === "dreamskin" && input.nextState.activeSkinId !== null
      ? (input.nextState.dreamSkins.find((skin) => skin.id === input.nextState.activeSkinId) ??
        null)
      : null;

  if (follow && activeSkin && activeSkin.appearance !== "auto") {
    const desired = activeSkin.appearance;
    if (saved !== null) {
      return {
        nextAppearanceBeforeDreamSkin: saved,
        targetAppearanceMode: input.currentAppearanceMode === desired ? null : desired,
      };
    }
    if (input.currentAppearanceMode !== desired) {
      return {
        nextAppearanceBeforeDreamSkin: input.currentAppearanceMode,
        targetAppearanceMode: desired,
      };
    }
    return {
      nextAppearanceBeforeDreamSkin: null,
      targetAppearanceMode: null,
    };
  }

  if (saved !== null) {
    return {
      nextAppearanceBeforeDreamSkin: null,
      targetAppearanceMode: input.currentAppearanceMode === saved ? null : saved,
    };
  }

  return {
    nextAppearanceBeforeDreamSkin: null,
    targetAppearanceMode: null,
  };
}

export function clampVeilOpacity(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BACKDROP_VEIL_OPACITY;
  return Math.round(
    Math.min(MAX_BACKDROP_VEIL_OPACITY, Math.max(MIN_BACKDROP_VEIL_OPACITY, value)),
  );
}

export function clampBlurPx(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_BACKDROP_BLUR_PX;
  return Math.round(Math.min(MAX_BACKDROP_BLUR_PX, Math.max(MIN_BACKDROP_BLUR_PX, value)));
}

function normalizeFocusCoord(value: unknown, fallback = 0.5): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const normalized = value > 1 && value <= 100 ? value / 100 : value;
  return Math.round(Math.min(1, Math.max(0, normalized)) * 1000) / 1000;
}

function inferImageMimeType(fileName: string, providedType?: string): string | null {
  const normalizedType = providedType?.trim().toLowerCase() ?? "";
  if (SUPPORTED_IMAGE_MIME_TYPES.has(normalizedType)) {
    return normalizedType;
  }
  const lowerName = fileName.toLowerCase();
  const dotIndex = lowerName.lastIndexOf(".");
  if (dotIndex < 0) return null;
  return SUPPORTED_IMAGE_MIME_BY_EXT[lowerName.slice(dotIndex)] ?? null;
}

export type BackdropValidationError =
  | { readonly kind: "unsupported-image-type" }
  | { readonly kind: "image-too-large"; readonly maxBytes: number }
  | { readonly kind: "zip-too-large"; readonly maxBytes: number }
  | { readonly kind: "invalid-zip" }
  | { readonly kind: "missing-background-image" }
  | { readonly kind: "storage-unavailable" };

export function validateBackdropImageFile(
  file: Pick<File, "name" | "size" | "type">,
):
  | { readonly ok: true; readonly mimeType: string }
  | { readonly ok: false; readonly error: BackdropValidationError } {
  const mimeType = inferImageMimeType(file.name, file.type);
  if (!mimeType) {
    return { ok: false, error: { kind: "unsupported-image-type" } };
  }
  if (file.size <= 0 || file.size > MAX_BACKDROP_IMAGE_BYTES) {
    return { ok: false, error: { kind: "image-too-large", maxBytes: MAX_BACKDROP_IMAGE_BYTES } };
  }
  return { ok: true, mimeType };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readSafeCssColor(value: unknown): string | undefined {
  const raw = readTrimmedString(value);
  if (!raw) return undefined;
  return SAFE_CSS_COLOR_PATTERN.test(raw) ? raw : undefined;
}

function humanizeArchiveName(fileName: string): string {
  const stripped = fileName
    .replace(/\.(?:zip|dreamskin)$/i, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return stripped.length > 0 ? stripped : "DreamSkin";
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function slugifySkinId(input: string): string {
  const trimmed = input.trim();
  const normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  // Preserve distinct deterministic IDs when names contain non-ASCII characters (e.g. CJK).
  const hasNonAscii = /[^\x20-\x7e]/.test(trimmed);
  if (normalized.length === 0) {
    return trimmed.length > 0 ? `dreamskin-${fnv1aHex(trimmed)}` : "dreamskin";
  }
  return hasNonAscii ? `${normalized.slice(0, 39)}-${fnv1aHex(trimmed)}` : normalized;
}

export interface ParsedDreamSkinMetadata {
  readonly id: string;
  readonly name: string;
  readonly author?: string;
  readonly version?: string;
  readonly appearance: DreamSkinAppearance;
  readonly focusX: number;
  readonly focusY: number;
  readonly accent?: string;
  readonly declaredBackgroundPath?: string;
}

function extractCssAccent(cssText: string | null | undefined): string | undefined {
  if (!cssText) return undefined;
  const match = cssText.match(/--(?:ds-)?accent(?:-color)?\s*:\s*([^;}\n]+)/i);
  return readSafeCssColor(match?.[1]);
}

function parseJsonObjectLenient(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseDreamSkinMetadata(input: {
  readonly manifestText?: string | null;
  readonly themeText?: string | null;
  readonly cssText?: string | null;
  readonly fileName: string;
}): ParsedDreamSkinMetadata {
  const manifest = parseJsonObjectLenient(input.manifestText);
  const theme = parseJsonObjectLenient(input.themeText);
  const art = theme && isRecord(theme.art) ? theme.art : null;
  const palette = theme && isRecord(theme.palette) ? theme.palette : null;
  const colors = theme && isRecord(theme.colors) ? theme.colors : null;
  const assets = theme && isRecord(theme.assets) ? theme.assets : null;

  const name =
    readTrimmedString(theme?.name) ??
    readTrimmedString(theme?.title) ??
    readTrimmedString(manifest?.name) ??
    readTrimmedString(manifest?.title) ??
    humanizeArchiveName(input.fileName);

  const rawId =
    readTrimmedString(manifest?.id) ?? readTrimmedString(theme?.id) ?? slugifySkinId(name);
  const id = slugifySkinId(rawId);

  const author =
    readTrimmedString(manifest?.author) ??
    readTrimmedString(theme?.author) ??
    (isRecord(manifest?.author) ? readTrimmedString(manifest.author.name) : undefined);

  const version = readTrimmedString(manifest?.version) ?? readTrimmedString(theme?.version);

  const rawAppearance = (
    readTrimmedString(theme?.appearance) ??
    readTrimmedString(theme?.mode) ??
    readTrimmedString(manifest?.appearance) ??
    "auto"
  ).toLowerCase();
  const appearance: DreamSkinAppearance =
    rawAppearance === "light" || rawAppearance === "dark" ? rawAppearance : "auto";

  const focusX = normalizeFocusCoord(art?.focusX ?? theme?.focusX, 0.5);
  const focusY = normalizeFocusCoord(art?.focusY ?? theme?.focusY, 0.5);

  const accent =
    readSafeCssColor(theme?.accent) ??
    readSafeCssColor(palette?.accent) ??
    readSafeCssColor(colors?.accent) ??
    extractCssAccent(input.cssText);

  const declaredBackgroundPath =
    readTrimmedString(theme?.background) ??
    readTrimmedString(theme?.backgroundImage) ??
    readTrimmedString(art?.image) ??
    readTrimmedString(art?.background) ??
    readTrimmedString(assets?.background);

  return {
    id,
    name: name.slice(0, 64),
    ...(author ? { author: author.slice(0, 64) } : {}),
    ...(version ? { version: version.slice(0, 32) } : {}),
    appearance,
    focusX,
    focusY,
    ...(accent ? { accent } : {}),
    ...(declaredBackgroundPath ? { declaredBackgroundPath } : {}),
  };
}

export function normalizeZipEntryPaths(
  rawPaths: ReadonlyArray<string>,
): ReadonlyMap<string, string> {
  const cleaned = rawPaths.filter((path) => {
    const normalized = path.replace(/^\/+/, "");
    if (!normalized || normalized.endsWith("/")) return false;
    const segments = normalized.split("/");
    if (segments.some((segment) => segment === "__MACOSX" || segment === ".DS_Store")) {
      return false;
    }
    return true;
  });

  if (cleaned.length === 0) return new Map();

  const firstSegments = new Set(
    cleaned.map((path) => {
      const normalized = path.replace(/^\/+/, "");
      const slashIndex = normalized.indexOf("/");
      return slashIndex > 0 ? normalized.slice(0, slashIndex) : "";
    }),
  );
  const sharedRootPrefix =
    firstSegments.size === 1 && !firstSegments.has("")
      ? `${firstSegments.values().next().value}/`
      : "";

  const normalizedToRaw = new Map<string, string>();
  for (const raw of cleaned) {
    const stripped = raw.replace(/^\/+/, "");
    const relative =
      sharedRootPrefix && stripped.startsWith(sharedRootPrefix)
        ? stripped.slice(sharedRootPrefix.length)
        : stripped;
    if (relative.length > 0) {
      normalizedToRaw.set(relative.toLowerCase(), raw);
    }
  }
  return normalizedToRaw;
}

const PREFERRED_BACKGROUND_NAMES = [
  "background.webp",
  "background.jpg",
  "background.jpeg",
  "background.png",
  "background.avif",
];

const IGNORED_PREVIEW_IMAGE_PATTERN =
  /(?:^|\/)(?:preview|thumb|thumbnail|icon|logo|avatar|banner-preview)(?:[-_.].*)?\.(?:webp|png|jpe?g|avif|gif)$/i;

export function selectDreamSkinBackgroundEntry(
  normalizedToRaw: ReadonlyMap<string, string>,
  declaredBackgroundPath?: string,
): { readonly normalizedPath: string; readonly rawPath: string; readonly mimeType: string } | null {
  if (declaredBackgroundPath) {
    const candidate = declaredBackgroundPath.replace(/^\.?\//, "").toLowerCase();
    const rawPath = normalizedToRaw.get(candidate);
    const mimeType = inferImageMimeType(candidate);
    if (rawPath && mimeType) {
      return { normalizedPath: candidate, rawPath, mimeType };
    }
  }

  for (const preferred of PREFERRED_BACKGROUND_NAMES) {
    const rawPath = normalizedToRaw.get(preferred);
    const mimeType = inferImageMimeType(preferred);
    if (rawPath && mimeType) {
      return { normalizedPath: preferred, rawPath, mimeType };
    }
  }

  const fallbackCandidates: Array<{ normalizedPath: string; rawPath: string; mimeType: string }> =
    [];
  for (const [normalizedPath, rawPath] of normalizedToRaw.entries()) {
    const mimeType = inferImageMimeType(normalizedPath);
    if (!mimeType || IGNORED_PREVIEW_IMAGE_PATTERN.test(normalizedPath)) continue;
    fallbackCandidates.push({ normalizedPath, rawPath, mimeType });
  }
  fallbackCandidates.sort((a, b) => a.normalizedPath.localeCompare(b.normalizedPath));
  return fallbackCandidates[0] ?? null;
}

export interface ParsedDreamSkinPackage {
  readonly metadata: ParsedDreamSkinMetadata;
  readonly imageBlob: Blob;
  readonly imageFileName: string;
}

export async function parseDreamSkinZip(
  archive: Blob,
  fileName: string,
): Promise<
  | { readonly ok: true; readonly pkg: ParsedDreamSkinPackage }
  | { readonly ok: false; readonly error: BackdropValidationError }
> {
  if (archive.size <= 0 || archive.size > MAX_DREAMSKIN_ZIP_BYTES) {
    return {
      ok: false,
      error: { kind: "zip-too-large", maxBytes: MAX_DREAMSKIN_ZIP_BYTES },
    };
  }

  let zip: import("jszip");
  try {
    const { default: JSZip } = await import("jszip");
    zip = await JSZip.loadAsync(await archive.arrayBuffer());
  } catch {
    return { ok: false, error: { kind: "invalid-zip" } };
  }

  const rawPaths = Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name);
  const normalizedToRaw = normalizeZipEntryPaths(rawPaths);

  const readEntryText = async (lowerPath: string): Promise<string | null> => {
    const rawPath = normalizedToRaw.get(lowerPath);
    if (!rawPath) return null;
    const entry = zip.file(rawPath);
    if (!entry) return null;
    try {
      return await entry.async("string");
    } catch {
      return null;
    }
  };

  const [manifestText, themeText, cssText] = await Promise.all([
    readEntryText("manifest.json"),
    readEntryText("theme.json"),
    readEntryText("theme.css"),
  ]);

  const metadata = parseDreamSkinMetadata({
    manifestText,
    themeText,
    cssText,
    fileName,
  });

  const selected = selectDreamSkinBackgroundEntry(normalizedToRaw, metadata.declaredBackgroundPath);
  if (!selected) {
    return { ok: false, error: { kind: "missing-background-image" } };
  }

  const imageEntry = zip.file(selected.rawPath);
  if (!imageEntry) {
    return { ok: false, error: { kind: "missing-background-image" } };
  }

  let rawBytes: Uint8Array<ArrayBuffer>;
  try {
    rawBytes = (await imageEntry.async("uint8array")) as Uint8Array<ArrayBuffer>;
  } catch {
    return { ok: false, error: { kind: "invalid-zip" } };
  }

  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BACKDROP_IMAGE_BYTES) {
    return {
      ok: false,
      error: { kind: "image-too-large", maxBytes: MAX_BACKDROP_IMAGE_BYTES },
    };
  }

  const imageBlob = new Blob([rawBytes], { type: selected.mimeType });
  const slashIndex = selected.rawPath.lastIndexOf("/");
  const imageFileName = slashIndex >= 0 ? selected.rawPath.slice(slashIndex + 1) : selected.rawPath;

  return {
    ok: true,
    pkg: {
      metadata,
      imageBlob,
      imageFileName,
    },
  };
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openBackdropDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable."));
  }
  if (dbPromise !== null) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(IDB_DATABASE_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE_NAME)) {
        db.createObjectStore(IDB_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error("Failed to open backdrop database."));
    };
  });
  return dbPromise;
}

export async function putBackdropImage(key: string, blob: Blob): Promise<void> {
  const db = await openBackdropDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE_NAME, "readwrite");
    tx.objectStore(IDB_STORE_NAME).put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed to store backdrop image."));
    tx.onabort = () => reject(tx.error ?? new Error("Aborted storing backdrop image."));
  });
}

export async function getBackdropImage(key: string): Promise<Blob | null> {
  try {
    const db = await openBackdropDatabase();
    return await new Promise<Blob | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, "readonly");
      const request = tx.objectStore(IDB_STORE_NAME).get(key);
      request.onsuccess = () => {
        const result: unknown = request.result;
        resolve(result instanceof Blob ? result : null);
      };
      request.onerror = () => reject(request.error ?? new Error("Failed to read backdrop image."));
    });
  } catch {
    return null;
  }
}

export async function deleteBackdropImage(key: string): Promise<void> {
  try {
    const db = await openBackdropDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE_NAME, "readwrite");
      tx.objectStore(IDB_STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Failed to delete backdrop image."));
      tx.onabort = () => reject(tx.error ?? new Error("Aborted deleting backdrop image."));
    });
  } catch {
    // Cleanup failure should never block user state changes.
  }
}

export interface ResolvedActiveBackdrop {
  readonly kind: "custom" | "dreamskin";
  readonly imageKey: string;
  readonly focusX: number;
  readonly focusY: number;
  readonly veilOpacity: number;
  readonly blurPx: number;
}

export function resolveActiveBackdrop(state: CustomBackdropState): ResolvedActiveBackdrop | null {
  const veilOpacity = clampVeilOpacity(state.veilOpacity);
  const blurPx = clampBlurPx(state.blurPx);
  if (state.activeKind === "custom" && state.customBackground) {
    return {
      kind: "custom",
      imageKey: state.customBackground.imageKey,
      focusX: normalizeFocusCoord(state.customBackground.focusX, 0.5),
      focusY: normalizeFocusCoord(state.customBackground.focusY, 0.5),
      veilOpacity,
      blurPx,
    };
  }
  if (state.activeKind === "dreamskin" && state.activeSkinId) {
    const skin = state.dreamSkins.find((entry) => entry.id === state.activeSkinId);
    if (skin) {
      return {
        kind: "dreamskin",
        imageKey: skin.imageKey,
        focusX: normalizeFocusCoord(skin.focusX, 0.5),
        focusY: normalizeFocusCoord(skin.focusY, 0.5),
        veilOpacity,
        blurPx,
      };
    }
  }
  return null;
}

const CARE_BACKDROP_VARIABLES = [
  "--care-backdrop-image",
  "--care-backdrop-position",
  "--care-backdrop-veil",
  "--care-backdrop-sidebar-veil",
  "--care-backdrop-blur",
] as const;

function applyBackdropMetrics(root: HTMLElement, resolved: ResolvedActiveBackdrop): void {
  const positionX = Math.round(resolved.focusX * 1000) / 10;
  const positionY = Math.round(resolved.focusY * 1000) / 10;
  // Keep sidebar slightly more opaque than the chat canvas so dense thread lists stay crisp.
  const sidebarVeil = Math.min(96, resolved.veilOpacity + 6);
  root.style.setProperty("--care-backdrop-position", `${positionX}% ${positionY}%`);
  root.style.setProperty("--care-backdrop-veil", `${resolved.veilOpacity}%`);
  root.style.setProperty("--care-backdrop-sidebar-veil", `${sidebarVeil}%`);
  root.style.setProperty("--care-backdrop-blur", `${resolved.blurPx}px`);
}

function clearBackdropDocument(root: HTMLElement): void {
  delete root.dataset.careBackdrop;
  for (const variable of CARE_BACKDROP_VARIABLES) {
    root.style.removeProperty(variable);
  }
}

export function startCustomBackdrop(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }

  const root = document.documentElement;
  let shownImageKey: string | null = null;
  let activeObjectUrl: string | null = null;
  let loadGeneration = 0;

  const revokeActiveUrl = () => {
    if (activeObjectUrl !== null) {
      URL.revokeObjectURL(activeObjectUrl);
      activeObjectUrl = null;
    }
  };

  const sync = () => {
    const state = readLocalStorageValue(
      CUSTOM_BACKDROP_STORAGE_KEY,
      DEFAULT_CUSTOM_BACKDROP_STATE,
      CustomBackdropStateSchema,
    );
    const resolved = resolveActiveBackdrop(state);

    if (!resolved) {
      loadGeneration += 1;
      shownImageKey = null;
      clearBackdropDocument(root);
      revokeActiveUrl();
      return;
    }

    applyBackdropMetrics(root, resolved);

    if (resolved.imageKey === shownImageKey && activeObjectUrl !== null) {
      root.dataset.careBackdrop = "true";
      return;
    }

    const requestGeneration = ++loadGeneration;
    shownImageKey = resolved.imageKey;
    void getBackdropImage(resolved.imageKey).then((blob) => {
      if (requestGeneration !== loadGeneration) return;
      if (!blob) {
        shownImageKey = null;
        clearBackdropDocument(root);
        revokeActiveUrl();
        return;
      }
      const nextUrl = URL.createObjectURL(blob);
      const previousUrl = activeObjectUrl;
      activeObjectUrl = nextUrl;
      root.style.setProperty("--care-backdrop-image", `url("${nextUrl}")`);
      root.dataset.careBackdrop = "true";
      if (previousUrl !== null) {
        URL.revokeObjectURL(previousUrl);
      }
    });
  };

  const unsubscribe = subscribeLocalStorageKey(CUSTOM_BACKDROP_STORAGE_KEY, sync);
  sync();

  return () => {
    unsubscribe();
    loadGeneration += 1;
    shownImageKey = null;
    clearBackdropDocument(root);
    revokeActiveUrl();
  };
}
