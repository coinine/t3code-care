import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_CUSTOM_BACKDROP_STATE,
  MAX_BACKDROP_IMAGE_BYTES,
  normalizeZipEntryPaths,
  parseDreamSkinMetadata,
  parseDreamSkinZip,
  planDreamSkinAppearanceTransition,
  resolveActiveBackdrop,
  selectDreamSkinBackgroundEntry,
  validateBackdropImageFile,
} from "./appearanceBackdrop";

describe("appearanceBackdrop", () => {
  it("validates image files by mime type, extension fallback, and size", () => {
    expect(
      validateBackdropImageFile({ name: "wall.webp", size: 1024, type: "image/webp" }),
    ).toEqual({ ok: true, mimeType: "image/webp" });

    expect(validateBackdropImageFile({ name: "photo.JPG", size: 2048, type: "" })).toEqual({
      ok: true,
      mimeType: "image/jpeg",
    });

    expect(validateBackdropImageFile({ name: "notes.txt", size: 64, type: "text/plain" })).toEqual({
      ok: false,
      error: { kind: "unsupported-image-type" },
    });

    expect(
      validateBackdropImageFile({
        name: "huge.png",
        size: MAX_BACKDROP_IMAGE_BYTES + 1,
        type: "image/png",
      }),
    ).toEqual({
      ok: false,
      error: { kind: "image-too-large", maxBytes: MAX_BACKDROP_IMAGE_BYTES },
    });
  });

  it("parses DreamSkin manifest, theme.json art focus, and safe CSS accent", () => {
    const parsed = parseDreamSkinMetadata({
      manifestText: JSON.stringify({
        id: "sunset-tokyo",
        name: "Sunset Tokyo",
        author: "Dreamer",
        version: "1.2.0",
      }),
      themeText: JSON.stringify({
        appearance: "dark",
        art: { focusX: 0.72, focusY: 45 },
      }),
      cssText: ":root { --ds-accent: #ff7a59; }",
      fileName: "sunset-tokyo.zip",
    });

    expect(parsed).toEqual({
      id: "sunset-tokyo",
      name: "Sunset Tokyo",
      author: "Dreamer",
      version: "1.2.0",
      appearance: "dark",
      focusX: 0.72,
      focusY: 0.45,
      accent: "#ff7a59",
    });

    const unsafeAccent = parseDreamSkinMetadata({
      themeText: JSON.stringify({ accent: "url(https://evil.example/x.png)" }),
      fileName: "My_Custom_Skin.zip",
    });
    expect(unsafeAccent.name).toBe("My Custom Skin");
    expect(unsafeAccent.accent).toBeUndefined();
    expect(unsafeAccent.appearance).toBe("auto");
    expect(unsafeAccent.focusX).toBe(0.5);
    expect(unsafeAccent.focusY).toBe(0.5);

    const cjkOne = parseDreamSkinMetadata({ fileName: "初音未来.zip" });
    const cjkTwo = parseDreamSkinMetadata({ fileName: "星穹铁道.zip" });
    expect(cjkOne.id).not.toBe(cjkTwo.id);
    expect(cjkOne.id).toBe(parseDreamSkinMetadata({ fileName: "初音未来.zip" }).id);
  });

  it("strips single top-level zip folders and ignores macOS junk and previews", () => {
    const map = normalizeZipEntryPaths([
      "__MACOSX/sakura/._background.webp",
      "sakura/.DS_Store",
      "sakura/manifest.json",
      "sakura/theme.json",
      "sakura/preview-light.webp",
      "sakura/background.webp",
    ]);

    expect(map.has("manifest.json")).toBe(true);
    expect(map.has("background.webp")).toBe(true);
    expect(map.has(".ds_store")).toBe(false);

    expect(selectDreamSkinBackgroundEntry(map)).toEqual({
      normalizedPath: "background.webp",
      rawPath: "sakura/background.webp",
      mimeType: "image/webp",
    });
  });

  it("parses a real DreamSkin .zip package and rejects invalid archives", async () => {
    const zip = new JSZip();
    zip.file("neon/manifest.json", JSON.stringify({ name: "Neon Rain", author: "Aki" }));
    zip.file(
      "neon/theme.json",
      JSON.stringify({ appearance: "dark", art: { focusX: 0.35, focusY: 0.2 } }),
    );
    zip.file("neon/background.png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
    const archiveBlob = await zip.generateAsync({ type: "blob" });

    const result = await parseDreamSkinZip(archiveBlob, "neon-rain.zip");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pkg.metadata.name).toBe("Neon Rain");
      expect(result.pkg.metadata.author).toBe("Aki");
      expect(result.pkg.metadata.focusX).toBe(0.35);
      expect(result.pkg.metadata.focusY).toBe(0.2);
      expect(result.pkg.imageFileName).toBe("background.png");
      expect(result.pkg.imageBlob.type).toBe("image/png");
      expect(result.pkg.imageBlob.size).toBe(8);
    }

    const emptyZip = new JSZip();
    emptyZip.file("theme.json", JSON.stringify({ name: "No Image" }));
    const emptyBlob = await emptyZip.generateAsync({ type: "blob" });
    expect(await parseDreamSkinZip(emptyBlob, "no-image.zip")).toEqual({
      ok: false,
      error: { kind: "missing-background-image" },
    });

    const corruptBlob = new Blob(["not a zip archive"]);
    expect(await parseDreamSkinZip(corruptBlob, "broken.zip")).toEqual({
      ok: false,
      error: { kind: "invalid-zip" },
    });
  });

  it("resolves active custom or DreamSkin backdrop with clamped metrics", () => {
    expect(resolveActiveBackdrop(DEFAULT_CUSTOM_BACKDROP_STATE)).toBeNull();

    expect(
      resolveActiveBackdrop({
        activeKind: "custom",
        activeSkinId: null,
        veilOpacity: 10,
        blurPx: 99,
        customBackground: {
          imageKey: "custom:1",
          fileName: "sky.webp",
          fileSize: 500,
          focusX: 0.25,
          focusY: 0.8,
          updatedAt: 1,
        },
        dreamSkins: [],
      }),
    ).toEqual({
      kind: "custom",
      imageKey: "custom:1",
      focusX: 0.25,
      focusY: 0.8,
      veilOpacity: 20,
      blurPx: 24,
    });

    expect(
      resolveActiveBackdrop({
        activeKind: "dreamskin",
        activeSkinId: "neon",
        veilOpacity: 72,
        blurPx: 4,
        customBackground: null,
        dreamSkins: [
          {
            id: "neon",
            name: "Neon",
            appearance: "dark",
            focusX: 0.6,
            focusY: 0.4,
            imageKey: "dreamskin:neon:1",
            imageFileName: "background.webp",
            fileSize: 1200,
            importedAt: 1,
          },
        ],
      }),
    ).toEqual({
      kind: "dreamskin",
      imageKey: "dreamskin:neon:1",
      focusX: 0.6,
      focusY: 0.4,
      veilOpacity: 72,
      blurPx: 4,
    });
  });

  it("plans DreamSkin light/dark mode auto-switch and clean restoration", () => {
    const darkSkin = {
      id: "night",
      name: "Night",
      appearance: "dark" as const,
      focusX: 0.5,
      focusY: 0.5,
      imageKey: "dreamskin:night:1",
      imageFileName: "background.webp",
      fileSize: 1000,
      importedAt: 1,
    };

    const onEnable = planDreamSkinAppearanceTransition({
      nextState: {
        ...DEFAULT_CUSTOM_BACKDROP_STATE,
        activeKind: "dreamskin",
        activeSkinId: "night",
        dreamSkins: [darkSkin],
      },
      currentAppearanceMode: "light",
    });
    expect(onEnable).toEqual({
      nextAppearanceBeforeDreamSkin: "light",
      targetAppearanceMode: "dark",
    });

    const onDisable = planDreamSkinAppearanceTransition({
      nextState: {
        ...DEFAULT_CUSTOM_BACKDROP_STATE,
        activeKind: "none",
        activeSkinId: null,
        dreamSkins: [darkSkin],
        appearanceBeforeDreamSkin: "light",
      },
      currentAppearanceMode: "dark",
    });
    expect(onDisable).toEqual({
      nextAppearanceBeforeDreamSkin: null,
      targetAppearanceMode: "light",
    });

    const whenOptedOut = planDreamSkinAppearanceTransition({
      nextState: {
        ...DEFAULT_CUSTOM_BACKDROP_STATE,
        activeKind: "dreamskin",
        activeSkinId: "night",
        dreamSkins: [darkSkin],
        followDreamSkinAppearance: false,
        appearanceBeforeDreamSkin: "system",
      },
      currentAppearanceMode: "dark",
    });
    expect(whenOptedOut).toEqual({
      nextAppearanceBeforeDreamSkin: null,
      targetAppearanceMode: "system",
    });
  });
});
