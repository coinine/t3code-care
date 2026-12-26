const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const NIGHTLY_TAG_PATTERN = /^v(\d+\.\d+\.\d+)-nightly\.(\d{8})\.(\d+)$/u;
const CARE_TAG_PATTERN = /^v(\d+\.\d+\.\d+)-care\.(\d+)$/u;
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const TAG_PATTERN = /^[0-9A-Za-z._-]+$/u;
const NIGHTLY_META_PATTERN =
  /<!--\s*care-nightly-meta\s+custom=([a-f0-9]{40})\s+upstream=([a-f0-9]{40})\s+(?:integration|merged)=([a-f0-9]{40})(?:\s+release=([0-9A-Za-z._-]+))?(?:\s+version=([0-9A-Za-z._-]+))?\s*-->/u;
const NIGHTLY_BANNER_PATTERN = /^>\s*\*\*夜间(?:预发布)?构建（Nightly[^\n]*\n*/mu;

const digest = (data) => createHash("sha256").update(data).digest("hex");

function assertSha(value, label) {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new Error(`Invalid ${label} SHA: ${String(value)}`);
  }
  return value;
}

function assertTag(value, label = "release tag") {
  if (typeof value !== "string" || !TAG_PATTERN.test(value.trim())) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value.trim();
}

function verifyChecksum(name, data, checksum) {
  const hash = digest(data);
  // Git Bash uses the binary marker (*) for EXEs. macOS shasum uses a space.
  if (!data.length || ![hash + "  " + name, hash + " *" + name].includes(checksum.trimEnd())) {
    throw new Error("Invalid checksum for " + name);
  }
}

function parseChecksumLine(checksum, expectedName) {
  if (typeof checksum !== "string") {
    throw new Error(`Missing checksum content for ${expectedName}`);
  }
  const trimmed = checksum.trim();
  const match = /^([a-f0-9]{64}) [ *](.+)$/u.exec(trimmed);
  if (!match || match[2] !== expectedName) {
    throw new Error(`Invalid checksum format for ${expectedName}: ${trimmed}`);
  }
  return { hash: match[1], line: trimmed };
}

function parseCareTag(tag) {
  if (typeof tag !== "string") return null;
  const match = CARE_TAG_PATTERN.exec(tag.trim());
  if (!match) return null;
  return {
    tag: match[0],
    version: match[1],
    careVersion: `${match[1]}-care.${Number(match[2])}`,
    revision: Number(match[2]),
  };
}

function parseNightlyTag(tag) {
  if (typeof tag !== "string") return null;
  const match = NIGHTLY_TAG_PATTERN.exec(tag.trim());
  if (!match) return null;
  return {
    tag: match[0],
    version: match[1],
    date: Number(match[2]),
    build: Number(match[3]),
  };
}

function compareBaseSemverStrings(leftVersion, rightVersion) {
  const lv = leftVersion.split(".").map(Number);
  const rv = rightVersion.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (lv[i] !== rv[i]) return lv[i] - rv[i];
  }
  return 0;
}

function compareNightlyTags(left, right) {
  const lp = parseNightlyTag(left);
  const rp = parseNightlyTag(right);
  if (!lp || !rp) return 0;
  const baseDiff = compareBaseSemverStrings(lp.version, rp.version);
  if (baseDiff !== 0) return baseDiff;
  if (lp.date !== rp.date) return lp.date - rp.date;
  return lp.build - rp.build;
}

// Orders unified Care build tags (`vX.Y.Z-care.N`) and legacy Nightly tags (`vX.Y.Z-nightly.YYYYMMDD.B`).
function compareCareBuildTags(left, right) {
  const lc = parseCareTag(left);
  const rc = parseCareTag(right);
  const ln = lc ? null : parseNightlyTag(left);
  const rn = rc ? null : parseNightlyTag(right);
  const leftBase = lc?.version ?? ln?.version;
  const rightBase = rc?.version ?? rn?.version;
  if (!leftBase || !rightBase) return 0;

  const baseDiff = compareBaseSemverStrings(leftBase, rightBase);
  if (baseDiff !== 0) return baseDiff;

  if (lc && rc) return lc.revision - rc.revision;
  if (lc && rn) return 1;
  if (ln && rc) return -1;
  return compareNightlyTags(left, right);
}

function formatNightlyMeta({
  customSha,
  upstreamSha,
  integrationSha,
  mergedSha,
  upstreamTag,
  version,
}) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const targetSha = assertSha(integrationSha || mergedSha, "integration");
  const releasePart = upstreamTag
    ? ` release=${assertTag(upstreamTag, "upstream release tag")}`
    : "";
  const versionPart = version ? ` version=${assertTag(version, "build version")}` : "";
  return `<!-- care-nightly-meta custom=${customSha} upstream=${upstreamSha} integration=${targetSha}${releasePart}${versionPart} -->`;
}

function parseNightlyMeta(body) {
  if (typeof body !== "string") return null;
  const match = NIGHTLY_META_PATTERN.exec(body);
  if (!match) return null;
  return {
    customSha: match[1],
    upstreamSha: match[2],
    integrationSha: match[3],
    mergedSha: match[3],
    ...(match[4] ? { upstreamTag: match[4] } : {}),
    ...(match[5] ? { version: match[5] } : {}),
  };
}

function hasRequiredMacAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const hasDmg = assets.some((asset) => asset.name.endsWith("-arm64.dmg"));
  const hasSha = assets.some((asset) => asset.name.endsWith("-arm64.dmg.sha256"));
  return hasDmg && hasSha;
}

function hasRequiredWindowsAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const hasExe = assets.some((asset) => asset.name.endsWith("-x64.exe"));
  const hasSha = assets.some((asset) => asset.name.endsWith("-x64.exe.sha256"));
  return hasExe && hasSha;
}

function hasRequiredReleaseAssets(release, { requireWindows = true } = {}) {
  const needWin = requireWindows !== false && requireWindows !== "false";
  return hasRequiredMacAsset(release) && (!needWin || hasRequiredWindowsAsset(release));
}

function nextCareReleaseTag(baseVersion, existingTags) {
  if (!/^\d+\.\d+\.\d+$/u.test(baseVersion)) {
    throw new Error(`Invalid base version: ${String(baseVersion)}`);
  }
  let maxRevision = 0;
  for (const tag of existingTags) {
    const parsed = parseCareTag(tag);
    if (parsed && parsed.version === baseVersion && parsed.revision > maxRevision) {
      maxRevision = parsed.revision;
    }
  }
  return `v${baseVersion}-care.${maxRevision + 1}`;
}

function resolveRequireWindowsInput(inputs = {}) {
  const raw = inputs.require_windows !== undefined ? inputs.require_windows : inputs.build_windows;
  if (raw === false || raw === "false") return false;
  return true;
}

function releasePlan({ eventName, ref, payload }) {
  if (eventName === "push" && ref === "refs/heads/custom") {
    return { mode: "check" };
  }
  if (eventName === "workflow_dispatch") {
    const inputs = payload?.inputs ?? {};
    const mode = inputs.mode || "release";
    if (!["release", "test", "update"].includes(mode)) {
      throw new Error(`Unsupported release mode: ${String(mode)}`);
    }
    const requireWindows = resolveRequireWindowsInput(inputs);
    const rawTag = [inputs.tag, inputs.release_tag, inputs.nightly_tag]
      .find((candidate) => typeof candidate === "string" && candidate.trim().length > 0)
      ?.trim();

    if (rawTag && parseNightlyTag(rawTag)) {
      throw new Error(
        `Legacy Nightly tag ${rawTag} baked Nightly branding/version and cannot be promoted in-place without recompiling. Run Care nightly build to produce a vX.Y.Z-care.N pre-release first.`,
      );
    }
    if (rawTag && !parseCareTag(rawTag)) {
      throw new Error(`Expected a Care tag like v0.1.17-care.4, received: ${rawTag}`);
    }
    if (mode === "update" && !rawTag) {
      throw new Error("Update mode requires an explicit Care tag (for example v0.1.17-care.4).");
    }

    const parsed = rawTag ? parseCareTag(rawTag) : null;
    return {
      mode,
      requireWindows,
      tag: parsed?.tag,
      version: parsed?.version,
      careVersion: parsed?.careVersion,
    };
  }
  throw new Error("Run workflow_dispatch to promote a Care Nightly pre-release.");
}

async function resolvePromotableRelease({ github, repo, tag, mode = "release" }) {
  const api = github.rest.repos;
  if (tag) {
    const { data: release } = await api.getReleaseByTag({ ...repo, tag });
    if (release.draft) {
      throw new Error(`Release ${tag} is still a draft and cannot be promoted.`);
    }
    const parsed = parseCareTag(release.tag_name);
    if (!parsed) {
      throw new Error(`Tag ${release.tag_name} is not a valid Care vX.Y.Z-care.N tag.`);
    }
    if (mode === "release" && !release.prerelease) {
      throw new Error(
        `Release ${tag} is already a formal release (prerelease=false). Use mode=update to refresh release notes.`,
      );
    }
    if (mode === "update" && (release.prerelease || release.immutable)) {
      throw new Error(
        `Update mode requires an existing, already-promoted, editable formal Care release (${tag}).`,
      );
    }
    return { release, parsed, meta: parseNightlyMeta(release.body) };
  }

  const { data: releases } = await api.listReleases({ ...repo, per_page: 50 });
  const candidates = releases
    .filter((release) => !release.draft && release.prerelease && parseCareTag(release.tag_name))
    .sort((left, right) => compareCareBuildTags(right.tag_name, left.tag_name));

  const newest = candidates[0];
  if (!newest) {
    throw new Error(
      "No unpromoted Care Nightly pre-release (vX.Y.Z-care.N) found to promote. Run Care nightly build first.",
    );
  }
  return {
    release: newest,
    parsed: parseCareTag(newest.tag_name),
    meta: parseNightlyMeta(newest.body),
  };
}

async function assertAncestor({ github, repo, ancestorSha, descendantSha, label }) {
  if (!SHA_PATTERN.test(ancestorSha) || !SHA_PATTERN.test(descendantSha)) {
    throw new Error(`Invalid SHA while checking ${label} ancestry.`);
  }
  if (ancestorSha === descendantSha) return;
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo,
    basehead: `${ancestorSha}...${descendantSha}`,
    per_page: 1,
  });
  if (!["ahead", "identical"].includes(data.status)) {
    throw new Error(
      `Promoted commit ${descendantSha.slice(0, 8)} does not contain ${label} ${ancestorSha.slice(0, 8)} (status=${data.status}).`,
    );
  }
}

async function resolveTagCommitSha({ github, repo, tag, fallbackSha }) {
  try {
    const { data } = await github.rest.repos.getCommit({ ...repo, ref: tag });
    if (SHA_PATTERN.test(data.sha)) return data.sha;
  } catch (error) {
    if (error.status !== 404 && error.status !== 422) throw error;
  }
  if (fallbackSha && SHA_PATTERN.test(fallbackSha)) return fallbackSha;
  throw new Error(`Could not resolve commit SHA for tag ${tag}.`);
}

async function listExistingCareTags({ github, repo, baseVersion }) {
  const tags = new Set();
  const { data: releases } = await github.rest.repos.listReleases({ ...repo, per_page: 100 });
  for (const release of releases) {
    if (parseCareTag(release.tag_name)) tags.add(release.tag_name);
  }
  if (github.rest?.git?.listMatchingRefs) {
    try {
      const prefix = baseVersion ? `tags/v${baseVersion}-care.` : "tags/v";
      const { data: refs } = await github.rest.git.listMatchingRefs({ ...repo, ref: prefix });
      for (const entry of refs) {
        const refName =
          typeof entry.ref === "string" ? entry.ref.replace(/^refs\/tags\//u, "") : "";
        if (parseCareTag(refName)) tags.add(refName);
      }
      return [...tags];
    } catch {
      // Fall back to repos.listTags below when git.listMatchingRefs is unavailable.
    }
  }
  try {
    const { data: gitTags } = await github.rest.repos.listTags({ ...repo, per_page: 100 });
    for (const tag of gitTags) {
      if (parseCareTag(tag.name)) tags.add(tag.name);
    }
  } catch {
    // Non-fatal if listTags fails; releases list already covers published tags.
  }
  return [...tags];
}

function extractBodyChecksumMap(body) {
  const map = new Map();
  if (typeof body !== "string") return map;
  const pattern = /`([a-f0-9]{64}) [ *](T3-Code-Care-[^`\r\n]+)`/gu;
  let match;
  while ((match = pattern.exec(body)) !== null) {
    map.set(match[2], `${match[1]}  ${match[2]}`);
  }
  return map;
}

async function readSidecarChecksumText({
  github,
  repo,
  sidecarAsset,
  expectedName,
  bodyChecksums,
}) {
  if (github.rest?.repos?.getReleaseAsset) {
    const response = await github.rest.repos.getReleaseAsset({
      ...repo,
      asset_id: sidecarAsset.id,
      headers: { accept: "application/octet-stream" },
    });
    const raw = response?.data;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    if (typeof raw === "string") return raw;
  }
  if (bodyChecksums.has(expectedName)) {
    return bodyChecksums.get(expectedName);
  }
  return null;
}

// Verifies existing pre-release installer assets and SHA-256 digests in-place without rebuilding.
async function verifyReleaseAssetIntegrity({ github, repo, release, tag, requireWindows = true }) {
  const parsed = parseCareTag(tag);
  if (!parsed) throw new Error(`Invalid Care tag: ${String(tag)}`);
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const bodyChecksums = extractBodyChecksumMap(release?.body);
  const needWin = requireWindows !== false && requireWindows !== "false";

  const specs = [
    { suffix: "arm64.dmg", required: true },
    { suffix: "x64.exe", required: needWin },
  ];

  const checksumLines = [];
  let hasWindows = false;

  for (const { suffix, required } of specs) {
    const installerName = `T3-Code-Care-${parsed.careVersion}-${suffix}`;
    const sidecarName = `${installerName}.sha256`;
    const installer = assets.find((asset) => asset.name === installerName);
    const sidecar = assets.find((asset) => asset.name === sidecarName);

    if (!installer || !sidecar) {
      if (required || installer || sidecar) {
        throw new Error(
          `Release ${tag} is missing required prebuilt asset(s): ${!installer ? installerName : sidecarName}`,
        );
      }
      continue;
    }

    if (installer.state && installer.state !== "uploaded") {
      throw new Error(
        `Asset ${installerName} is in state '${installer.state}', expected 'uploaded'.`,
      );
    }
    if (typeof installer.size === "number" && installer.size <= 0) {
      throw new Error(`Asset ${installerName} is empty (size=${installer.size}).`);
    }

    const sidecarText = await readSidecarChecksumText({
      github,
      repo,
      sidecarAsset: sidecar,
      expectedName: installerName,
      bodyChecksums,
    });

    const digestHash =
      typeof installer.digest === "string" && installer.digest.startsWith("sha256:")
        ? installer.digest.slice("sha256:".length).toLowerCase()
        : null;

    if (sidecarText !== null) {
      const { hash, line } = parseChecksumLine(sidecarText, installerName);
      if (digestHash && digestHash !== hash) {
        throw new Error(
          `SHA-256 mismatch for ${installerName}: .sha256 sidecar has ${hash}, GitHub asset digest has ${digestHash}.`,
        );
      }
      checksumLines.push(line);
    } else if (digestHash && /^[a-f0-9]{64}$/u.test(digestHash)) {
      checksumLines.push(`${digestHash}  ${installerName}`);
    } else {
      throw new Error(`Could not verify SHA-256 digest for ${installerName} on release ${tag}.`);
    }

    if (suffix === "x64.exe") hasWindows = true;
  }

  return { checksumLines, hasWindows };
}

async function plan({ github, context, core }) {
  const repo = context.repo;
  const base = releasePlan(context);
  if (base.mode === "check") {
    core.setOutput("mode", "check");
    return base;
  }

  const candidate = await resolvePromotableRelease({
    github,
    repo,
    tag: base.tag,
    mode: base.mode,
  });
  const tag = candidate.parsed.tag;
  const version = candidate.parsed.version;
  const careVersion = candidate.parsed.careVersion;
  const commitSha = await resolveTagCommitSha({
    github,
    repo,
    tag,
    fallbackSha: candidate.meta?.integrationSha || candidate.release.target_commitish,
  });

  let upstreamTag = "";
  let upstreamSha = "";
  let customSha = "";

  if (candidate.meta) {
    if (candidate.meta.integrationSha && candidate.meta.integrationSha !== commitSha) {
      throw new Error(
        `Pre-release ${tag} tag commit (${commitSha.slice(0, 8)}) disagrees with recorded integration SHA (${candidate.meta.integrationSha.slice(0, 8)}).`,
      );
    }
    await assertAncestor({
      github,
      repo,
      ancestorSha: candidate.meta.customSha,
      descendantSha: commitSha,
      label: "custom",
    });
    await assertAncestor({
      github,
      repo,
      ancestorSha: candidate.meta.upstreamSha,
      descendantSha: commitSha,
      label: "upstream",
    });
    upstreamTag = candidate.meta.upstreamTag || "";
    upstreamSha = candidate.meta.upstreamSha || "";
    customSha = candidate.meta.customSha || "";
  }

  const integrity = await verifyReleaseAssetIntegrity({
    github,
    repo,
    release: candidate.release,
    tag,
    requireWindows: base.requireWindows,
  });

  const resolved = {
    mode: base.mode,
    require_windows: base.requireWindows !== false ? "true" : "false",
    build_windows: base.requireWindows !== false ? "true" : "false",
    tag,
    version,
    care_version: careVersion,
    commit_sha: commitSha,
    promoted_from: tag,
    upstream_tag: upstreamTag,
    upstream_sha: upstreamSha,
    custom_sha: customSha,
    release_id: String(candidate.release.id ?? ""),
    has_windows: integrity.hasWindows ? "true" : "false",
  };
  for (const [key, value] of Object.entries(resolved)) {
    core.setOutput(key, value);
  }
  return { ...resolved, checksumLines: integrity.checksumLines };
}

// Upload and verify every byte before moving any public names. Keep previous IDs until commit.
async function replaceAssets({ api, repo, release, files, run, finish, warn }) {
  const staged = [],
    backups = [];
  const rename = (id, name) => api.updateReleaseAsset({ ...repo, asset_id: id, name });
  const remove = (id) => api.deleteReleaseAsset({ ...repo, asset_id: id });
  const attempt = async (operation) => {
    try {
      await operation();
    } catch (error) {
      warn("Check release assets: " + error.message);
    }
  };
  try {
    for (const [name, data] of files) {
      const { data: asset } = await api.uploadReleaseAsset({
        ...repo,
        release_id: release.id,
        name: run + "-new-" + name,
        data,
      });
      staged.push({ name, id: asset.id });
      if (
        asset.state !== "uploaded" ||
        asset.size !== data.length ||
        asset.digest !== "sha256:" + digest(data)
      ) {
        throw new Error("GitHub verification failed for " + name);
      }
    }
    for (const { name, id } of staged) {
      const old = release.assets.find((asset) => asset.name === name);
      if (old) {
        await rename(old.id, run + "-old-" + name);
        backups.push({ id: old.id, name });
      }
      await rename(id, name);
    }
    await finish();
  } catch (error) {
    for (const { id } of staged) await attempt(() => remove(id));
    for (const { id, name } of backups) await attempt(() => rename(id, name));
    throw error;
  }
  for (const { id } of backups) await attempt(() => remove(id));
}

async function ensureReleaseTag({ github, repo, tag, sha }) {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error(`Invalid commit SHA for release tag ${tag}: ${String(sha)}`);
  }
  try {
    const { data } = await github.rest.git.getRef({ ...repo, ref: `tags/${tag}` });
    const existingSha = data.object?.sha;
    if (existingSha && existingSha !== sha) {
      const resolved = await resolveTagCommitSha({ github, repo, tag });
      if (resolved !== sha) {
        throw new Error(
          `Tag ${tag} already exists and points to ${resolved.slice(0, 8)}, not ${sha.slice(0, 8)}.`,
        );
      }
    }
    return;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  await github.rest.git.createRef({
    ...repo,
    ref: `refs/tags/${tag}`,
    sha,
  });
}

async function findPreviousStableCareTag({ api, repo, currentTag }) {
  if (!api.listReleases) return undefined;
  const { data: releases } = await api.listReleases({ ...repo, per_page: 50 });
  const previous = releases
    .filter(
      (release) =>
        !release.draft &&
        !release.prerelease &&
        parseCareTag(release.tag_name) &&
        compareCareBuildTags(release.tag_name, currentTag) < 0,
    )
    .sort((left, right) => compareCareBuildTags(right.tag_name, left.tag_name));
  return previous[0]?.tag_name;
}

function stripReleaseMetadataAndNightlyBanner(rawBody) {
  return (rawBody || "")
    .replace(/<!--\s*care-build\s*-->[\s\S]*?<!--\s*\/care-build\s*-->/gu, "")
    .replace(/<!--\s*care-nightly-meta\b[\s\S]*?-->/gu, "")
    .replace(/^>\s*\*\*非官方衍生版本（Unofficial Derivative）\*\*[^\n]*\n*/mu, "")
    .replace(NIGHTLY_BANNER_PATTERN, "")
    .trim();
}

async function resolvePromotedReleaseNotes({
  api,
  repo,
  tag,
  commitSha,
  mode,
  existingBody,
  docsDir = "docs/releases",
}) {
  const notesPath = path.join(docsDir, `${tag}.md`);
  if (fs.existsSync(notesPath)) {
    return fs.readFileSync(notesPath, "utf8").trim();
  }
  const strippedExisting = stripReleaseMetadataAndNightlyBanner(existingBody);
  if (mode === "release" && api.generateReleaseNotes) {
    try {
      const previousTag = await findPreviousStableCareTag({ api, repo, currentTag: tag });
      const { data } = await api.generateReleaseNotes({
        ...repo,
        tag_name: tag,
        target_commitish: commitSha,
        ...(previousTag ? { previous_tag_name: previousTag } : {}),
      });
      if (typeof data?.body === "string" && data.body.trim().length > 0) {
        return data.body.trim();
      }
    } catch {
      // Fall back to existing release notes if GitHub release-notes generation is unavailable.
    }
  }
  return strippedExisting;
}

// Promotes a verified Nightly pre-release (`prerelease: true`) to a formal Care release (`prerelease: false`) in-place without recompiling.
async function publish({ github, context, core, meta = {}, docsDir = "docs/releases" }) {
  const mode = meta.mode;
  const tag = meta.tag;
  if (!["release", "update"].includes(mode)) throw new Error("No publication requested");
  const parsed = parseCareTag(tag);
  if (!parsed) throw new Error(`Invalid Care release tag: ${String(tag)}`);

  const api = github.rest.repos;
  const repo = context.repo;
  const candidate = await resolvePromotableRelease({ github, repo, tag, mode });
  const release = candidate.release;

  const commitSha =
    meta.commitSha ||
    (await resolveTagCommitSha({
      github,
      repo,
      tag,
      fallbackSha: candidate.meta?.integrationSha || release.target_commitish,
    }));
  if (!SHA_PATTERN.test(commitSha)) throw new Error(`Invalid commit SHA: ${String(commitSha)}`);

  const requireWindows =
    meta.requireWindows !== undefined
      ? meta.requireWindows === true || meta.requireWindows === "true"
      : true;
  const integrity = await verifyReleaseAssetIntegrity({
    github,
    repo,
    release,
    tag,
    requireWindows,
  });

  await ensureReleaseTag({ github, repo, tag, sha: commitSha });

  const nightlyMeta = candidate.meta;
  const upstreamTag = meta.upstreamTag || nightlyMeta?.upstreamTag || "";
  const upstreamSha = meta.upstreamSha || nightlyMeta?.upstreamSha || "";
  const customSha = meta.customSha || nightlyMeta?.customSha || "";

  const provenanceLines = [
    `- **发布方式**：由夜间预发布版 \`${tag}\` 原地转正（零重新编译，二进制与 SHA-256 完全一致）`,
    `- **构建提交**：[\`${commitSha.slice(0, 8)}\`](https://github.com/${repo.owner}/${repo.repo}/commit/${commitSha})`,
    ...(upstreamTag
      ? [
          `- **上游官方 Release**：[\`pingdotgg/t3code@${upstreamTag}\`](https://github.com/pingdotgg/t3code/releases/tag/${upstreamTag})${
            upstreamSha ? ` (\`${upstreamSha.slice(0, 8)}\`)` : ""
          }`,
        ]
      : []),
    ...(customSha
      ? [
          `- **Custom 基线**：[\`${customSha.slice(0, 8)}\`](https://github.com/${repo.owner}/${repo.repo}/commit/${customSha})`,
        ]
      : []),
  ];

  const block = [
    "<!-- care-build -->",
    "### Care 桌面安装包（非官方衍生版 / Unofficial Derivative）",
    "> 本安装包基于 MIT 协议的 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) 源码构建，与 T3 Tools, Inc. 无关联、未经其官方背书或维护。",
    ...provenanceLines,
    integrity.hasWindows
      ? "Mac ARM64 版使用本地签名（未经 Apple 公证）。Windows x64 版未签名。"
      : "Mac ARM64 版使用本地签名（未经 Apple 公证）。",
    ...integrity.checksumLines.map((line) => `- \`${line}\``),
    "<!-- /care-build -->",
  ].join("\n\n");

  const preservedNightlyMeta =
    nightlyMeta || (SHA_PATTERN.test(customSha) && SHA_PATTERN.test(upstreamSha))
      ? formatNightlyMeta({
          customSha: nightlyMeta?.customSha || customSha,
          upstreamSha: nightlyMeta?.upstreamSha || upstreamSha,
          integrationSha: nightlyMeta?.integrationSha || commitSha,
          upstreamTag: upstreamTag || undefined,
          version: nightlyMeta?.version || parsed.careVersion,
        })
      : "";

  const notesBody = await resolvePromotedReleaseNotes({
    api,
    repo,
    tag,
    commitSha,
    mode,
    existingBody: release.body,
    docsDir,
  });

  const nextBody = [notesBody, block, preservedNightlyMeta].filter(Boolean).join("\n\n");
  const releaseName = `Care Edition (Unofficial) ${tag}`;

  const guidePath = path.join(docsDir, `${tag}-quickstart.txt`);
  if (fs.existsSync(guidePath)) {
    const files = new Map([[`${tag}-quickstart.txt`, fs.readFileSync(guidePath)]]);
    await replaceAssets({
      api,
      repo,
      release,
      files,
      run: "care-" + context.runId + "-" + (process.env.GITHUB_RUN_ATTEMPT || "1"),
      warn: core.warning,
      finish: async () => {
        await api.updateRelease({
          ...repo,
          release_id: release.id,
          name: releaseName,
          target_commitish: commitSha,
          prerelease: false,
          draft: false,
          make_latest: "true",
          body: nextBody,
        });
      },
    });
  } else {
    await api.updateRelease({
      ...repo,
      release_id: release.id,
      name: releaseName,
      target_commitish: commitSha,
      prerelease: false,
      draft: false,
      make_latest: "true",
      body: nextBody,
    });
  }

  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${tag}`;
  if (core.setOutput) core.setOutput("release_url", releaseUrl);
  return {
    releaseId: release.id,
    tag,
    commitSha,
    releaseUrl,
    checksumLines: integrity.checksumLines,
  };
}

module.exports = {
  NIGHTLY_TAG_PATTERN,
  CARE_TAG_PATTERN,
  assertSha,
  assertTag,
  parseCareTag,
  parseNightlyTag,
  compareNightlyTags,
  compareCareBuildTags,
  formatNightlyMeta,
  parseNightlyMeta,
  hasRequiredMacAsset,
  hasRequiredWindowsAsset,
  hasRequiredReleaseAssets,
  listExistingCareTags,
  nextCareReleaseTag,
  plan,
  publish,
  promote: publish,
  releasePlan,
  resolvePromotableRelease,
  verifyReleaseAssetIntegrity,
  replaceAssets,
  verifyChecksum,
  ensureReleaseTag,
};
