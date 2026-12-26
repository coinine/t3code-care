import type {
  DesktopRuntimeArch,
  DesktopUpdateChannel,
  DesktopUpdateReleaseNote,
} from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";

export const DEFAULT_CARE_UPDATE_REPOSITORY = "coinine/t3code-care";

const CARE_VERSION_PATTERN =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-(?:care\.(\d+)|nightly\.(\d{8})\.(\d+)))?$/u;
const MAX_CARE_RELEASE_NOTE_GROUPS = 4;
const MAX_CARE_RELEASE_NOTE_ITEMS = 8;
const MAX_CARE_RELEASE_NOTE_ITEM_LENGTH = 220;

export interface ParsedCareVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** 0 for a plain base or nightly release, positive for `-care.N` revisions. */
  readonly care: number;
  /** Numeric YYYYMMDD for `-nightly.YYYYMMDD.N`, 0 otherwise. */
  readonly nightlyDate: number;
  /** Positive build/run number for `-nightly.YYYYMMDD.N`, 0 otherwise. */
  readonly nightlyBuild: number;
  readonly isCare: boolean;
  readonly isNightly: boolean;
  readonly normalized: string;
}

export const GitHubReleaseAssetSchema = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
});
export type GitHubReleaseAsset = typeof GitHubReleaseAssetSchema.Type;

export const GitHubReleaseSchema = Schema.Struct({
  tag_name: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  html_url: Schema.String,
  body: Schema.optionalKey(Schema.NullOr(Schema.String)),
  draft: Schema.optionalKey(Schema.Boolean),
  prerelease: Schema.optionalKey(Schema.Boolean),
  published_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  assets: Schema.optionalKey(Schema.Array(GitHubReleaseAssetSchema)),
});
export type GitHubRelease = typeof GitHubReleaseSchema.Type;

export const GitHubReleasesResponseSchema = Schema.Array(GitHubReleaseSchema);

export function parseCareVersion(raw: string | null | undefined): ParsedCareVersion | null {
  const trimmed = raw?.trim() ?? "";
  const match = CARE_VERSION_PATTERN.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const hasCare = match[4] !== undefined;
  const hasNightly = match[5] !== undefined && match[6] !== undefined;
  const care = hasCare ? Number(match[4]) : 0;
  const nightlyDate = hasNightly ? Number(match[5]) : 0;
  const nightlyBuild = hasNightly ? Number(match[6]) : 0;
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch) ||
    !Number.isSafeInteger(care) ||
    !Number.isSafeInteger(nightlyDate) ||
    !Number.isSafeInteger(nightlyBuild)
  ) {
    return null;
  }
  const normalized = hasCare
    ? `${major}.${minor}.${patch}-care.${care}`
    : hasNightly
      ? `${major}.${minor}.${patch}-nightly.${match[5]}.${nightlyBuild}`
      : `${major}.${minor}.${patch}`;
  return {
    major,
    minor,
    patch,
    care,
    nightlyDate,
    nightlyBuild,
    isCare: hasCare,
    isNightly: hasNightly,
    normalized,
  };
}

export function normalizeCareVersion(raw: string): string {
  return parseCareVersion(raw)?.normalized ?? raw.trim().replace(/^v/u, "");
}

function compareBaseSemver(a: ParsedCareVersion, b: ParsedCareVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

export function compareCareVersions(a: ParsedCareVersion, b: ParsedCareVersion): number {
  const baseDiff = compareBaseSemver(a, b);
  if (baseDiff !== 0) return baseDiff;
  if (a.isNightly && b.isNightly) {
    if (a.nightlyDate !== b.nightlyDate) return a.nightlyDate - b.nightlyDate;
    return a.nightlyBuild - b.nightlyBuild;
  }
  const rank = (version: ParsedCareVersion) => (version.isCare ? 2 : version.isNightly ? 1 : 0);
  const rankDiff = rank(a) - rank(b);
  if (rankDiff !== 0) return rankDiff;
  return a.care - b.care;
}

function isSafeHttpsUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function pickPlatformInstallerUrl(
  assets: ReadonlyArray<GitHubReleaseAsset> | undefined,
  target: { readonly platform: NodeJS.Platform; readonly arch: DesktopRuntimeArch },
): string | undefined {
  if (!assets || assets.length === 0) return undefined;
  const suffix =
    target.platform === "darwin" && target.arch === "arm64"
      ? "-arm64.dmg"
      : target.platform === "win32" && target.arch === "x64"
        ? "-x64.exe"
        : null;
  if (!suffix) return undefined;
  const match = assets.find(
    (asset) =>
      asset.name.toLowerCase().endsWith(suffix) &&
      !asset.name.toLowerCase().endsWith(".sha256") &&
      isSafeHttpsUrl(asset.browser_download_url),
  );
  return match?.browser_download_url;
}

function truncateLine(line: string): string {
  if (line.length <= MAX_CARE_RELEASE_NOTE_ITEM_LENGTH) return line;
  return `${line.slice(0, MAX_CARE_RELEASE_NOTE_ITEM_LENGTH - 3).trimEnd()}...`;
}

function stripMarkdownLinks(line: string): string {
  return line.replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1");
}

function isCareBoilerplateLine(line: string): boolean {
  const plain = line.replace(/[*_`#]/gu, "").trim();
  if (!plain) return true;
  if (/^T3 Code \(Care\)\s+v?\d+\.\d+\.\d+/iu.test(plain)) return true;
  if (plain.includes("下载 macOS 安装包") && plain.includes("下载 Windows 安装包")) return true;
  if (/^从\s+v?\d+\.\d+\.\d+-care\.\d+\s+升级后/u.test(plain)) return true;
  return false;
}

export function parseCareReleaseNote(
  release: Pick<GitHubRelease, "body" | "published_at">,
  version: string,
): DesktopUpdateReleaseNote {
  const body = (release.body ?? "")
    .replace(/<!--\s*care-build\s*-->[\s\S]*?<!--\s*\/care-build\s*-->/gu, "")
    .replace(/<!--\s*care-nightly-meta\b[\s\S]*?-->/gu, "");
  const items: string[] = [];
  let totalItems = 0;

  for (const rawLine of body.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^#{1,6}\s+/u.test(trimmed)) continue;
    const isBullet = /^[-*]\s+/u.test(trimmed);
    if (!isBullet) continue;
    const cleaned = stripMarkdownLinks(trimmed.replace(/^[-*]\s+/u, ""))
      .replace(/`([^`]+)`/gu, "$1")
      .replace(/\s+/gu, " ")
      .trim();
    if (!cleaned || isCareBoilerplateLine(cleaned)) continue;
    totalItems += 1;
    if (items.length < MAX_CARE_RELEASE_NOTE_ITEMS) {
      items.push(truncateLine(cleaned));
    }
  }

  return {
    version,
    items,
    totalItems,
    ...(release.published_at ? { releasedAt: release.published_at } : {}),
  };
}

export interface SelectedCareUpdate {
  readonly version: string;
  readonly releaseUrl: string;
  readonly downloadUrl: string | undefined;
  readonly releaseNotes: ReadonlyArray<DesktopUpdateReleaseNote>;
  readonly omittedReleaseCount: number;
}

export function isCurrentCareBuildPrerelease(
  releases: ReadonlyArray<GitHubRelease>,
  currentVersion: string,
): boolean {
  const current = parseCareVersion(currentVersion);
  if (!current) return false;
  if (current.isNightly) return true;
  const matching = releases.find(
    (release) =>
      release.draft !== true &&
      parseCareVersion(release.tag_name)?.normalized === current.normalized,
  );
  return matching?.prerelease === true;
}

export function selectNewerCareUpdate(input: {
  readonly releases: ReadonlyArray<GitHubRelease>;
  readonly currentVersion: string;
  readonly platform: NodeJS.Platform;
  readonly arch: DesktopRuntimeArch;
  readonly channel?: DesktopUpdateChannel | undefined;
}): SelectedCareUpdate | null {
  const current = parseCareVersion(input.currentVersion);
  if (!current) return null;

  // Nightly pre-releases use the same `vX.Y.Z-care.N` binary so promotion is a zero-rebuild
  // metadata flip; installs still on an unpromoted pre-release continue following pre-releases.
  const followPrereleases =
    input.channel === "nightly" ||
    isCurrentCareBuildPrerelease(input.releases, input.currentVersion);

  const candidates = input.releases
    .filter((release) => release.draft !== true && isSafeHttpsUrl(release.html_url))
    .flatMap((release) => {
      const parsed = parseCareVersion(release.tag_name);
      if (!parsed) return [];
      if (followPrereleases) {
        if (parsed.isNightly) {
          if (!current.isNightly || compareCareVersions(parsed, current) <= 0) return [];
          return [{ release, parsed }];
        }
        if (!parsed.isCare || compareCareVersions(parsed, current) <= 0) return [];
        return [{ release, parsed }];
      }
      // Stable Care builds only follow published, non-prerelease `-care.N` releases.
      if (!parsed.isCare || release.prerelease === true) return [];
      if (compareCareVersions(parsed, current) <= 0) return [];
      return [{ release, parsed }];
    })
    .toSorted((left, right) => compareCareVersions(right.parsed, left.parsed));

  const newest = candidates[0];
  if (!newest) return null;

  const shown = candidates.slice(0, MAX_CARE_RELEASE_NOTE_GROUPS);
  const releaseNotes = shown.map(({ release, parsed }) =>
    parseCareReleaseNote(release, parsed.normalized),
  );

  return {
    version: newest.parsed.normalized,
    releaseUrl: newest.release.html_url,
    downloadUrl: pickPlatformInstallerUrl(newest.release.assets, {
      platform: input.platform,
      arch: input.arch,
    }),
    releaseNotes,
    omittedReleaseCount: Math.max(0, candidates.length - shown.length),
  };
}
