import type { ChangeEvent, CSSProperties, DragEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { useGT } from "gt-react";
import {
  CheckIcon,
  EyeIcon,
  FolderArchiveIcon,
  ImageIcon,
  ImagePlusIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import {
  type BackdropValidationError,
  clampBlurPx,
  clampVeilOpacity,
  CUSTOM_BACKDROP_STORAGE_KEY,
  CustomBackdropStateSchema,
  DEFAULT_BACKDROP_BLUR_PX,
  DEFAULT_BACKDROP_VEIL_OPACITY,
  DEFAULT_CUSTOM_BACKDROP_STATE,
  deleteBackdropImage,
  type DreamSkinRecord,
  getBackdropImage,
  MAX_BACKDROP_BLUR_PX,
  MAX_BACKDROP_VEIL_OPACITY,
  MIN_BACKDROP_BLUR_PX,
  MIN_BACKDROP_VEIL_OPACITY,
  parseDreamSkinZip,
  planDreamSkinAppearanceTransition,
  putBackdropImage,
  shouldFollowDreamSkinAppearance,
  validateBackdropImageFile,
} from "../../appearanceBackdrop";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { getThemeSnapshot, setAppearanceMode } from "../../hooks/useTheme";
import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function useBackdropImageUrl(imageKey: string | null): string | null {
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly url: string } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the local IndexedDB image blob into an object URL and revokes it on cleanup
  useEffect(() => {
    if (!imageKey) return;
    let cancelled = false;
    let createdUrl: string | null = null;
    void getBackdropImage(imageKey).then((blob) => {
      if (cancelled) return;
      if (!blob) {
        setLoaded(null);
        return;
      }
      createdUrl = URL.createObjectURL(blob);
      setLoaded({ key: imageKey, url: createdUrl });
    });
    return () => {
      cancelled = true;
      if (createdUrl !== null) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [imageKey]);

  return imageKey !== null && loaded?.key === imageKey ? loaded.url : null;
}

function formatBackdropError(gt: ReturnType<typeof useGT>, error: BackdropValidationError): string {
  switch (error.kind) {
    case "unsupported-image-type":
      return gt`Unsupported image format. Choose a PNG, JPG, WebP, AVIF, or GIF image.`;
    case "image-too-large":
      return gt`That image is too large (limit ${{ limit: formatBytes(error.maxBytes) }}).`;
    case "zip-too-large":
      return gt`That archive is too large (limit ${{ limit: formatBytes(error.maxBytes) }}).`;
    case "invalid-zip":
      return gt`Could not read that .zip file. Make sure it is a valid DreamSkin archive.`;
    case "missing-background-image":
      return gt`No background image was found inside that DreamSkin .zip package.`;
    case "storage-unavailable":
      return gt`Local image storage is unavailable in this browser.`;
  }
}

function sliderStyleFor(value: number, min: number, max: number): CSSProperties {
  const ratio = max === min ? 0 : (value - min) / (max - min);
  return {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

function setBackdropPeekActive(active: boolean): void {
  if (typeof document === "undefined") return;
  if (active) {
    document.documentElement.dataset.careBackdropPeek = "true";
  } else {
    delete document.documentElement.dataset.careBackdropPeek;
  }
}

function BackdropTuningControls({
  idPrefix,
  previewUrl,
  previewFocusX,
  previewFocusY,
  canPeekWorkspace,
  veilOpacity,
  blurPx,
  onVeilOpacityChange,
  onBlurPxChange,
  focus,
}: {
  readonly idPrefix: string;
  readonly previewUrl: string | null;
  readonly previewFocusX: number;
  readonly previewFocusY: number;
  readonly canPeekWorkspace: boolean;
  readonly veilOpacity: number;
  readonly blurPx: number;
  readonly onVeilOpacityChange: (value: number) => void;
  readonly onBlurPxChange: (value: number) => void;
  readonly focus?: {
    readonly focusX: number;
    readonly focusY: number;
    readonly onFocusChange: (focusX: number, focusY: number) => void;
  };
}) {
  const gt = useGT();
  const focusXPercent = Math.round((focus?.focusX ?? previewFocusX) * 100);
  const focusYPercent = Math.round((focus?.focusY ?? previewFocusY) * 100);
  const sidebarVeil = Math.min(96, veilOpacity + 6);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the document peek flag if the component unmounts or the window loses focus mid-hold
  useEffect(() => {
    const clear = () => setBackdropPeekActive(false);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("blur", clear);
      setBackdropPeekActive(false);
    };
  }, []);

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border/60 bg-muted/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col">
          <span className="text-xs font-medium text-foreground">{gt`Live preview`}</span>
          <span className="text-3xs text-muted-foreground">
            {gt`You can also drag the Settings top bar to move this window aside.`}
          </span>
        </div>
        {canPeekWorkspace ? (
          <Button
            size="xs"
            type="button"
            variant="outline"
            onPointerDown={() => setBackdropPeekActive(true)}
            onPointerUp={() => setBackdropPeekActive(false)}
            onPointerLeave={() => setBackdropPeekActive(false)}
            onPointerCancel={() => setBackdropPeekActive(false)}
            onKeyDown={(event) => {
              if (event.key === " " || event.key === "Enter") setBackdropPeekActive(true);
            }}
            onKeyUp={() => setBackdropPeekActive(false)}
            onBlur={() => setBackdropPeekActive(false)}
          >
            <EyeIcon />
            {gt`Hold to peek`}
          </Button>
        ) : null}
      </div>

      {previewUrl ? (
        <div
          aria-label={gt`Live workspace backdrop preview`}
          className="relative h-32 w-full overflow-hidden rounded-lg border border-border/70 bg-background select-none"
        >
          <img
            alt=""
            className="pointer-events-none absolute size-full object-cover"
            src={previewUrl}
            style={{
              inset: blurPx > 0 ? `${-Math.min(12, blurPx)}px` : "0px",
              width: blurPx > 0 ? `calc(100% + ${Math.min(24, blurPx * 2)}px)` : "100%",
              height: blurPx > 0 ? `calc(100% + ${Math.min(24, blurPx * 2)}px)` : "100%",
              objectPosition: `${focusXPercent}% ${focusYPercent}%`,
              filter: blurPx > 0 ? `blur(${Math.round(blurPx * 0.6 * 10) / 10}px)` : undefined,
            }}
          />
          <div className="relative z-10 flex size-full">
            <div
              className="flex w-24 shrink-0 flex-col gap-1.5 border-r border-border/60 p-2 backdrop-blur-sm"
              style={{
                backgroundColor: `color-mix(in srgb, var(--sidebar) ${sidebarVeil}%, transparent)`,
              }}
            >
              <div className="h-2 w-12 rounded-full bg-foreground/25" />
              <div className="mt-1 h-1.5 w-16 rounded-full bg-foreground/15" />
              <div className="h-1.5 w-14 rounded-full bg-foreground/25" />
              <div className="h-1.5 w-12 rounded-full bg-foreground/15" />
            </div>
            <div
              className="flex min-w-0 flex-1 flex-col justify-between p-2.5"
              style={{
                backgroundColor: `color-mix(in srgb, var(--background) ${veilOpacity}%, transparent)`,
              }}
            >
              <div className="flex flex-col gap-1.5">
                <div className="ms-auto max-w-[65%] rounded-lg bg-foreground/12 px-2 py-1 text-3xs text-foreground">
                  {gt`How does the background look?`}
                </div>
                <div className="max-w-[75%] space-y-1">
                  <div className="h-1.5 w-32 rounded-full bg-foreground/30" />
                  <div className="h-1.5 w-24 rounded-full bg-foreground/20" />
                </div>
              </div>
              <div className="flex items-center justify-between rounded-lg border border-border/60 bg-background/75 px-2.5 py-1 text-3xs text-muted-foreground backdrop-blur-xs">
                <span>{gt`Message…`}</span>
                <span className="size-3 rounded-full bg-primary/80" />
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              className="text-xs font-medium text-foreground"
              htmlFor={`${idPrefix}-veil-opacity`}
            >
              {gt`Overlay opacity`}
            </label>
            <div className="flex items-center gap-1">
              {veilOpacity !== DEFAULT_BACKDROP_VEIL_OPACITY ? (
                <SettingResetButton
                  ariaLabel={gt`Reset overlay opacity to default`}
                  onClick={() => onVeilOpacityChange(DEFAULT_BACKDROP_VEIL_OPACITY)}
                />
              ) : null}
              <output
                className="min-w-11 rounded-md bg-muted px-1.5 py-0.5 text-center font-mono text-2xs font-medium tabular-nums text-foreground"
                htmlFor={`${idPrefix}-veil-opacity`}
              >
                {veilOpacity}%
              </output>
            </div>
          </div>
          <input
            aria-label={gt`Overlay opacity`}
            className="settings-slider w-full"
            id={`${idPrefix}-veil-opacity`}
            max={MAX_BACKDROP_VEIL_OPACITY}
            min={MIN_BACKDROP_VEIL_OPACITY}
            onChange={(event) =>
              onVeilOpacityChange(clampVeilOpacity(Number(event.currentTarget.value)))
            }
            step={1}
            style={sliderStyleFor(
              veilOpacity,
              MIN_BACKDROP_VEIL_OPACITY,
              MAX_BACKDROP_VEIL_OPACITY,
            )}
            type="range"
            value={veilOpacity}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground" htmlFor={`${idPrefix}-blur`}>
              {gt`Background blur`}
            </label>
            <div className="flex items-center gap-1">
              {blurPx !== DEFAULT_BACKDROP_BLUR_PX ? (
                <SettingResetButton
                  ariaLabel={gt`Reset background blur to default`}
                  onClick={() => onBlurPxChange(DEFAULT_BACKDROP_BLUR_PX)}
                />
              ) : null}
              <output
                className="min-w-11 rounded-md bg-muted px-1.5 py-0.5 text-center font-mono text-2xs font-medium tabular-nums text-foreground"
                htmlFor={`${idPrefix}-blur`}
              >
                {blurPx} px
              </output>
            </div>
          </div>
          <input
            aria-label={gt`Background blur`}
            className="settings-slider w-full"
            id={`${idPrefix}-blur`}
            max={MAX_BACKDROP_BLUR_PX}
            min={MIN_BACKDROP_BLUR_PX}
            onChange={(event) => onBlurPxChange(clampBlurPx(Number(event.currentTarget.value)))}
            step={1}
            style={sliderStyleFor(blurPx, MIN_BACKDROP_BLUR_PX, MAX_BACKDROP_BLUR_PX)}
            type="range"
            value={blurPx}
          />
        </div>

        {focus ? (
          <>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor={`${idPrefix}-focus-x`}
                >
                  {gt`Horizontal focus`}
                </label>
                <div className="flex items-center gap-1">
                  {focusXPercent !== 50 ? (
                    <SettingResetButton
                      ariaLabel={gt`Reset horizontal focus to center`}
                      onClick={() => focus.onFocusChange(0.5, focus.focusY)}
                    />
                  ) : null}
                  <output
                    className="min-w-11 rounded-md bg-muted px-1.5 py-0.5 text-center font-mono text-2xs font-medium tabular-nums text-foreground"
                    htmlFor={`${idPrefix}-focus-x`}
                  >
                    {focusXPercent}%
                  </output>
                </div>
              </div>
              <input
                aria-label={gt`Horizontal focus`}
                className="settings-slider w-full"
                id={`${idPrefix}-focus-x`}
                max={100}
                min={0}
                onChange={(event) =>
                  focus.onFocusChange(Number(event.currentTarget.value) / 100, focus.focusY)
                }
                step={1}
                style={sliderStyleFor(focusXPercent, 0, 100)}
                type="range"
                value={focusXPercent}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor={`${idPrefix}-focus-y`}
                >
                  {gt`Vertical focus`}
                </label>
                <div className="flex items-center gap-1">
                  {focusYPercent !== 50 ? (
                    <SettingResetButton
                      ariaLabel={gt`Reset vertical focus to center`}
                      onClick={() => focus.onFocusChange(focus.focusX, 0.5)}
                    />
                  ) : null}
                  <output
                    className="min-w-11 rounded-md bg-muted px-1.5 py-0.5 text-center font-mono text-2xs font-medium tabular-nums text-foreground"
                    htmlFor={`${idPrefix}-focus-y`}
                  >
                    {focusYPercent}%
                  </output>
                </div>
              </div>
              <input
                aria-label={gt`Vertical focus`}
                className="settings-slider w-full"
                id={`${idPrefix}-focus-y`}
                max={100}
                min={0}
                onChange={(event) =>
                  focus.onFocusChange(focus.focusX, Number(event.currentTarget.value) / 100)
                }
                step={1}
                style={sliderStyleFor(focusYPercent, 0, 100)}
                type="range"
                value={focusYPercent}
              />
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function commitBackdropStateWithAppearance(
  setState: (
    updater: (
      current: typeof DEFAULT_CUSTOM_BACKDROP_STATE,
    ) => typeof DEFAULT_CUSTOM_BACKDROP_STATE,
  ) => void,
  updater: (current: typeof DEFAULT_CUSTOM_BACKDROP_STATE) => typeof DEFAULT_CUSTOM_BACKDROP_STATE,
): void {
  let targetModeToApply: "light" | "dark" | "system" | null = null;
  setState((current) => {
    const next = updater(current);
    const plan = planDreamSkinAppearanceTransition({
      nextState: next,
      currentAppearanceMode: getThemeSnapshot().appearanceMode,
    });
    targetModeToApply = plan.targetAppearanceMode;
    return {
      ...next,
      appearanceBeforeDreamSkin: plan.nextAppearanceBeforeDreamSkin,
    };
  });
  if (targetModeToApply !== null) {
    setAppearanceMode(targetModeToApply);
  }
}

export function CustomBackgroundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [state, setState] = useLocalStorage(
    CUSTOM_BACKDROP_STORAGE_KEY,
    DEFAULT_CUSTOM_BACKDROP_STATE,
    CustomBackdropStateSchema,
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const customBackground = state.customBackground;
  const isCustomActive = state.activeKind === "custom" && customBackground !== null;
  const previewUrl = useBackdropImageUrl(customBackground?.imageKey ?? null);

  const handleImageFile = async (file: File) => {
    setError(null);
    const validation = validateBackdropImageFile(file);
    if (!validation.ok) {
      setError(formatBackdropError(gt, validation.error));
      return;
    }

    setIsSaving(true);
    const previousKey = state.customBackground?.imageKey ?? null;
    const nextImageKey = `custom:${Date.now()}`;
    try {
      const normalizedBlob = new Blob([await file.arrayBuffer()], { type: validation.mimeType });
      await putBackdropImage(nextImageKey, normalizedBlob);
      commitBackdropStateWithAppearance(setState, (current) => ({
        ...current,
        activeKind: "custom",
        activeSkinId: null,
        customBackground: {
          imageKey: nextImageKey,
          fileName: file.name,
          fileSize: normalizedBlob.size,
          focusX: current.customBackground?.focusX ?? 0.5,
          focusY: current.customBackground?.focusY ?? 0.5,
          updatedAt: Date.now(),
        },
      }));
      if (previousKey && previousKey !== nextImageKey) {
        void deleteBackdropImage(previousKey);
      }
    } catch {
      setError(formatBackdropError(gt, { kind: "storage-unavailable" }));
    } finally {
      setIsSaving(false);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) void handleImageFile(file);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDropTarget(false);
    const file = event.dataTransfer.files[0];
    if (file) void handleImageFile(file);
  };

  const handleClear = () => {
    const previousKey = state.customBackground?.imageKey ?? null;
    setError(null);
    setState((current) => ({
      ...current,
      activeKind: current.activeKind === "custom" ? "none" : current.activeKind,
      customBackground: null,
    }));
    if (previousKey) {
      void deleteBackdropImage(previousKey);
    }
  };

  const handleToggleActive = () => {
    if (!customBackground) return;
    commitBackdropStateWithAppearance(setState, (current) =>
      current.activeKind === "custom"
        ? { ...current, activeKind: "none" }
        : { ...current, activeKind: "custom", activeSkinId: null },
    );
  };

  return (
    <SettingsRow
      {...searchableSetting("custom-background")}
      description={gt`Set a local wallpaper image without changing your current theme. Stored only on this device.`}
      control={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <input
            ref={fileInputRef}
            accept="image/png,image/jpeg,image/webp,image/avif,image/gif,.png,.jpg,.jpeg,.webp,.avif,.gif"
            className="sr-only"
            onChange={handleFileChange}
            type="file"
          />
          <Button
            disabled={isSaving}
            size="xs"
            variant="outline"
            onClick={() => fileInputRef.current?.click()}
          >
            <ImagePlusIcon />
            {isSaving ? gt`Saving…` : customBackground ? gt`Replace image` : gt`Choose image`}
          </Button>
          {customBackground ? (
            <>
              <Button size="xs" variant="outline" onClick={handleToggleActive}>
                {isCustomActive ? gt`Disable` : gt`Use background`}
              </Button>
              <Button
                aria-label={gt`Clear custom background`}
                size="xs"
                variant="ghost-destructive"
                onClick={handleClear}
              >
                <Trash2Icon />
                {gt`Clear`}
              </Button>
            </>
          ) : null}
        </div>
      }
    >
      <div className="flex flex-col gap-3 pt-1">
        <div
          className={cn(
            "flex flex-col gap-3 rounded-xl border border-dashed p-3 transition-colors",
            isDropTarget ? "border-ring bg-accent/20" : "border-border/80 bg-muted/15",
          )}
          onDragEnter={(event) => {
            event.preventDefault();
            setIsDropTarget(true);
          }}
          onDragOver={(event) => {
            event.preventDefault();
            setIsDropTarget(true);
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            setIsDropTarget(false);
          }}
          onDrop={handleDrop}
        >
          {customBackground ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-border/70 bg-muted sm:w-44 sm:shrink-0">
                {previewUrl ? (
                  <img
                    alt={customBackground.fileName}
                    className="size-full object-cover"
                    src={previewUrl}
                    style={{
                      objectPosition: `${Math.round(customBackground.focusX * 100)}% ${Math.round(customBackground.focusY * 100)}%`,
                      filter:
                        state.blurPx > 0 ? `blur(${Math.min(8, state.blurPx / 2)}px)` : undefined,
                    }}
                  />
                ) : (
                  <div className="flex size-full items-center justify-center text-muted-foreground">
                    <ImageIcon className="size-5" />
                  </div>
                )}
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-0"
                  style={{
                    backgroundColor: `color-mix(in srgb, var(--background) ${clampVeilOpacity(state.veilOpacity)}%, transparent)`,
                  }}
                />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate text-sm font-medium text-foreground">
                    {customBackground.fileName}
                  </p>
                  <span
                    className={cn(
                      "rounded-full px-2 py-0.5 text-3xs font-medium",
                      isCustomActive
                        ? "bg-primary/15 text-primary"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {isCustomActive ? gt`Active` : gt`Inactive`}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">
                  {formatBytes(customBackground.fileSize)} ·{" "}
                  {gt`Drop another image here to replace it.`}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <ImageIcon className="size-4 shrink-0" />
              <span>{gt`Drop a PNG, JPG, WebP, or AVIF image here, or choose one from your computer.`}</span>
            </div>
          )}
        </div>

        {customBackground ? (
          <BackdropTuningControls
            blurPx={clampBlurPx(state.blurPx)}
            canPeekWorkspace={isCustomActive}
            focus={{
              focusX: customBackground.focusX,
              focusY: customBackground.focusY,
              onFocusChange: (focusX, focusY) =>
                setState((current) =>
                  current.customBackground
                    ? {
                        ...current,
                        customBackground: { ...current.customBackground, focusX, focusY },
                      }
                    : current,
                ),
            }}
            idPrefix="custom-background"
            onBlurPxChange={(blurPx) => setState((current) => ({ ...current, blurPx }))}
            onVeilOpacityChange={(veilOpacity) =>
              setState((current) => ({ ...current, veilOpacity }))
            }
            previewFocusX={customBackground.focusX}
            previewFocusY={customBackground.focusY}
            previewUrl={previewUrl}
            veilOpacity={clampVeilOpacity(state.veilOpacity)}
          />
        ) : null}

        {error ? (
          <Alert aria-live="polite" variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function DreamSkinCard({
  skin,
  isActive,
  veilOpacity,
  blurPx,
  onToggle,
  onRemove,
}: {
  readonly skin: DreamSkinRecord;
  readonly isActive: boolean;
  readonly veilOpacity: number;
  readonly blurPx: number;
  readonly onToggle: () => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const previewUrl = useBackdropImageUrl(skin.imageKey);
  const appearanceLabel =
    skin.appearance === "light" ? gt`Light` : skin.appearance === "dark" ? gt`Dark` : gt`Auto`;

  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border bg-card/60 transition-colors",
        isActive ? "border-ring ring-1 ring-ring/50" : "border-border/70",
      )}
    >
      <div className="relative aspect-video w-full overflow-hidden bg-muted">
        {previewUrl ? (
          <img
            alt={skin.name}
            className="size-full object-cover"
            src={previewUrl}
            style={{
              objectPosition: `${Math.round(skin.focusX * 100)}% ${Math.round(skin.focusY * 100)}%`,
              filter:
                isActive && blurPx > 0
                  ? `blur(${Math.min(8, Math.round(blurPx * 0.45 * 10) / 10)}px)`
                  : undefined,
            }}
          />
        ) : (
          <div className="flex size-full items-center justify-center text-muted-foreground">
            <ImageIcon className="size-5" />
          </div>
        )}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundColor: `color-mix(in srgb, var(--background) ${Math.max(20, veilOpacity - 18)}%, transparent)`,
          }}
        />
        {isActive ? (
          <span className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-background/85 px-2 py-0.5 text-3xs font-medium text-foreground shadow-xs backdrop-blur-sm">
            <CheckIcon className="size-3" />
            {gt`Active`}
          </span>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 p-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            {skin.accent ? (
              <span
                aria-hidden
                className="size-2.5 shrink-0 rounded-full ring-1 ring-foreground/15"
                style={{ backgroundColor: skin.accent }}
              />
            ) : null}
            <p className="truncate text-xs font-medium text-foreground">{skin.name}</p>
          </div>
          <p className="truncate text-3xs text-muted-foreground">
            {[skin.author, appearanceLabel, formatBytes(skin.fileSize)].filter(Boolean).join(" · ")}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant={isActive ? "secondary" : "outline"} onClick={onToggle}>
            {isActive ? gt`Disable` : gt`Apply`}
          </Button>
          <Button
            aria-label={gt`Remove ${{ name: skin.name }}`}
            size="icon-xs"
            variant="ghost-destructive"
            onClick={onRemove}
          >
            <Trash2Icon />
          </Button>
        </div>
      </div>
    </div>
  );
}

export function DreamSkinPackagesRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [state, setState] = useLocalStorage(
    CUSTOM_BACKDROP_STORAGE_KEY,
    DEFAULT_CUSTOM_BACKDROP_STATE,
    CustomBackdropStateSchema,
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [isDropTarget, setIsDropTarget] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeDreamSkin =
    state.activeKind === "dreamskin" && state.activeSkinId !== null
      ? (state.dreamSkins.find((entry) => entry.id === state.activeSkinId) ?? null)
      : null;
  const isDreamSkinActive = activeDreamSkin !== null;
  const followAppearance = shouldFollowDreamSkinAppearance(state);
  const activeDreamSkinPreviewUrl = useBackdropImageUrl(activeDreamSkin?.imageKey ?? null);

  const handleImportFiles = async (files: ReadonlyArray<File>) => {
    if (files.length === 0) return;
    setError(null);
    setIsImporting(true);

    const importedRecords: DreamSkinRecord[] = [];
    const errors: string[] = [];
    const obsoleteImageKeys: string[] = [];

    try {
      for (const file of files) {
        const result = await parseDreamSkinZip(file, file.name);
        if (!result.ok) {
          errors.push(`${file.name}: ${formatBackdropError(gt, result.error)}`);
          continue;
        }
        const { metadata, imageBlob, imageFileName } = result.pkg;
        const imageKey = `dreamskin:${metadata.id}:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        try {
          await putBackdropImage(imageKey, imageBlob);
        } catch {
          errors.push(`${file.name}: ${formatBackdropError(gt, { kind: "storage-unavailable" })}`);
          continue;
        }
        importedRecords.push({
          id: metadata.id,
          name: metadata.name,
          ...(metadata.author ? { author: metadata.author } : {}),
          ...(metadata.version ? { version: metadata.version } : {}),
          appearance: metadata.appearance,
          focusX: metadata.focusX,
          focusY: metadata.focusY,
          ...(metadata.accent ? { accent: metadata.accent } : {}),
          imageKey,
          imageFileName,
          fileSize: imageBlob.size,
          importedAt: Date.now(),
        });
      }

      if (importedRecords.length > 0) {
        const lastImported = importedRecords[importedRecords.length - 1]!;
        commitBackdropStateWithAppearance(setState, (current) => {
          const nextById = new Map(current.dreamSkins.map((skin) => [skin.id, skin]));
          for (const record of importedRecords) {
            const existing = nextById.get(record.id);
            if (existing && existing.imageKey !== record.imageKey) {
              obsoleteImageKeys.push(existing.imageKey);
            }
            nextById.set(record.id, record);
          }
          return {
            ...current,
            activeKind: "dreamskin",
            activeSkinId: lastImported.id,
            dreamSkins: Array.from(nextById.values()),
          };
        });
        for (const key of obsoleteImageKeys) {
          void deleteBackdropImage(key);
        }
      }

      if (errors.length > 0) {
        setError(errors.join(" "));
      }
    } finally {
      setIsImporting(false);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.currentTarget.files ?? [])];
    event.currentTarget.value = "";
    void handleImportFiles(files);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDropTarget(false);
    void handleImportFiles([...event.dataTransfer.files]);
  };

  const handleToggleSkin = (skinId: string) => {
    commitBackdropStateWithAppearance(setState, (current) =>
      current.activeKind === "dreamskin" && current.activeSkinId === skinId
        ? { ...current, activeKind: "none", activeSkinId: null }
        : { ...current, activeKind: "dreamskin", activeSkinId: skinId },
    );
  };

  const handleRemoveSkin = (skin: DreamSkinRecord) => {
    commitBackdropStateWithAppearance(setState, (current) => {
      const nextSkins = current.dreamSkins.filter((entry) => entry.id !== skin.id);
      const removedActive = current.activeKind === "dreamskin" && current.activeSkinId === skin.id;
      return {
        ...current,
        activeKind: removedActive ? "none" : current.activeKind,
        activeSkinId: removedActive ? null : current.activeSkinId,
        dreamSkins: nextSkins,
      };
    });
    void deleteBackdropImage(skin.imageKey);
  };

  const handleFollowAppearanceChange = (checked: boolean) => {
    commitBackdropStateWithAppearance(setState, (current) => ({
      ...current,
      followDreamSkinAppearance: checked,
    }));
  };

  return (
    <SettingsRow
      {...searchableSetting("dreamskin-packages")}
      description={gt`Import DreamSkin .zip packages locally (wallpaper and focus layout) without changing your existing themes.`}
      control={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <input
            ref={fileInputRef}
            accept=".zip,.dreamskin,application/zip"
            className="sr-only"
            multiple
            onChange={handleFileChange}
            type="file"
          />
          <Button
            disabled={isImporting}
            size="xs"
            variant="outline"
            onClick={() => fileInputRef.current?.click()}
          >
            <FolderArchiveIcon />
            {isImporting ? gt`Importing…` : gt`Import .zip`}
          </Button>
          {isDreamSkinActive ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                commitBackdropStateWithAppearance(setState, (current) => ({
                  ...current,
                  activeKind: "none",
                  activeSkinId: null,
                }))
              }
            >
              <XIcon />
              {gt`Disable skin`}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="flex flex-col gap-3 pt-1">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/15 px-3 py-2">
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">{gt`Match skin light/dark mode`}</p>
            <p className="text-3xs text-muted-foreground">
              {gt`Switch to the skin’s recommended light or dark mode automatically, and restore your previous mode when disabled.`}
            </p>
          </div>
          <Switch
            aria-label={gt`Match skin light/dark mode`}
            checked={followAppearance}
            onCheckedChange={(checked) => handleFollowAppearanceChange(Boolean(checked))}
          />
        </div>

        <div
          className={cn(
            "flex items-center gap-3 rounded-xl border border-dashed px-3 py-2.5 text-xs text-muted-foreground transition-colors",
            isDropTarget
              ? "border-ring bg-accent/20 text-foreground"
              : "border-border/80 bg-muted/15",
          )}
          onDragEnter={(event) => {
            event.preventDefault();
            setIsDropTarget(true);
          }}
          onDragOver={(event) => {
            event.preventDefault();
            setIsDropTarget(true);
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
            setIsDropTarget(false);
          }}
          onDrop={handleDrop}
        >
          <FolderArchiveIcon className="size-4 shrink-0" />
          <span>{gt`Drop DreamSkin .zip packages here. Files stay stored locally on your computer.`}</span>
        </div>

        {state.dreamSkins.length > 0 ? (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {state.dreamSkins.map((skin) => (
              <DreamSkinCard
                key={skin.id}
                blurPx={clampBlurPx(state.blurPx)}
                isActive={state.activeKind === "dreamskin" && state.activeSkinId === skin.id}
                onRemove={() => handleRemoveSkin(skin)}
                onToggle={() => handleToggleSkin(skin.id)}
                skin={skin}
                veilOpacity={clampVeilOpacity(state.veilOpacity)}
              />
            ))}
          </div>
        ) : null}

        {activeDreamSkin ? (
          <BackdropTuningControls
            blurPx={clampBlurPx(state.blurPx)}
            canPeekWorkspace={isDreamSkinActive}
            idPrefix="dreamskin-backdrop"
            onBlurPxChange={(blurPx) => setState((current) => ({ ...current, blurPx }))}
            onVeilOpacityChange={(veilOpacity) =>
              setState((current) => ({ ...current, veilOpacity }))
            }
            previewFocusX={activeDreamSkin.focusX}
            previewFocusY={activeDreamSkin.focusY}
            previewUrl={activeDreamSkinPreviewUrl}
            veilOpacity={clampVeilOpacity(state.veilOpacity)}
          />
        ) : null}

        {error ? (
          <Alert aria-live="polite" variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
      </div>
    </SettingsRow>
  );
}
