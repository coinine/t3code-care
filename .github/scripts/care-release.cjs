const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const NIGHTLY_TAG_PATTERN = /^v(\d+\.\d+\.\d+)-nightly\.(\d{8})\.(\d+)$/u;
const CARE_TAG_PATTERN = /^v(\d+\.\d+\.\d+)-care\.(\d+)$/u;
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const NIGHTLY_META_PATTERN =
  /<!--\s*care-nightly-meta\s+custom=([a-f0-9]{40})\s+upstream=([a-f0-9]{40})\s+(?:integration|merged)=([a-f0-9]{40})(?:\s+release=([0-9A-Za-z._-]+))?(?:\s+version=([0-9A-Za-z._-]+))?\s*-->/u;

const digest = (data) => createHash("sha256").update(data).digest("hex");

function verifyChecksum(name, data, checksum) {
  const hash = digest(data);
  // Git Bash uses the binary marker (*) for EXEs. macOS shasum uses a space.
  if (!data.length || ![hash + "  " + name, hash + " *" + name].includes(checksum.trimEnd())) {
    throw new Error("Invalid checksum for " + name);
  }
}

function parseCareTag(tag) {
  if (typeof tag !== "string") return null;
  const match = CARE_TAG_PATTERN.exec(tag.trim());
  if (!match) return null;
  return { tag: match[0], version: match[1], revision: Number(match[2]) };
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

function compareNightlyTags(left, right) {
  const lp = parseNightlyTag(left);
  const rp = parseNightlyTag(right);
  if (!lp || !rp) return 0;
  const lv = lp.version.split(".").map(Number);
  const rv = rp.version.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (lv[i] !== rv[i]) return lv[i] - rv[i];
  }
  if (lp.date !== rp.date) return lp.date - rp.date;
  return lp.build - rp.build;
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

function releasePlan({ eventName, ref, payload }) {
  if (eventName === "push" && ref === "refs/heads/custom") {
    return { mode: "check" };
  }
  if (eventName === "push" && ref.startsWith("refs/tags/")) {
    if (!payload?.created || payload?.deleted) {
      throw new Error("Only newly created Care tags publish automatically.");
    }
    const tag = ref.slice("refs/tags/".length);
    const parsed = parseCareTag(tag);
    if (!parsed) throw new Error("Expected a tag like v0.1.17-care.1");
    return {
      mode: "release",
      tag: parsed.tag,
      version: parsed.version,
      source: "tag",
      buildWindows: true,
    };
  }
  if (eventName === "workflow_dispatch") {
    const inputs = payload?.inputs ?? {};
    const mode = inputs.mode || "release";
    if (!["release", "test", "update"].includes(mode)) {
      throw new Error(`Unsupported release mode: ${String(mode)}`);
    }
    const buildWindows = inputs.build_windows !== false && inputs.build_windows !== "false";
    const nightlyTag = typeof inputs.nightly_tag === "string" ? inputs.nightly_tag.trim() : "";
    const releaseTag = typeof inputs.release_tag === "string" ? inputs.release_tag.trim() : "";
    if (nightlyTag && !parseNightlyTag(nightlyTag)) {
      throw new Error("Expected nightly_tag like v0.1.17-nightly.20261222.1");
    }
    if (releaseTag && !parseCareTag(releaseTag)) {
      throw new Error("Expected release_tag like v0.1.17-care.1");
    }
    if (mode === "update" && !releaseTag) {
      throw new Error("Update mode requires an explicit release_tag (for example v0.1.17-care.1).");
    }
    return {
      mode,
      source: "nightly",
      buildWindows,
      nightlyTag: nightlyTag || undefined,
      tag: releaseTag || undefined,
      version: releaseTag ? parseCareTag(releaseTag).version : undefined,
    };
  }
  throw new Error("Run workflow_dispatch to promote a Nightly or push a new Care tag.");
}

async function resolveNightlyRelease({ github, repo, nightlyTag }) {
  const api = github.rest.repos;
  if (nightlyTag) {
    const { data: release } = await api.getReleaseByTag({ ...repo, tag: nightlyTag });
    if (release.draft) {
      throw new Error(`Nightly release ${nightlyTag} is still a draft.`);
    }
    const parsed = parseNightlyTag(release.tag_name);
    if (!parsed) {
      throw new Error(`Tag ${release.tag_name} is not a valid Nightly tag.`);
    }
    const meta = parseNightlyMeta(release.body);
    return { release, parsed, meta };
  }

  const { data: releases } = await api.listReleases({ ...repo, per_page: 40 });
  const nightlies = releases
    .filter((release) => !release.draft && release.prerelease && parseNightlyTag(release.tag_name))
    .sort((left, right) => compareNightlyTags(right.tag_name, left.tag_name));

  const newest = nightlies[0];
  if (!newest) {
    throw new Error(
      "No published Nightly prerelease found to promote. Run the Nightly workflow first.",
    );
  }
  return {
    release: newest,
    parsed: parseNightlyTag(newest.tag_name),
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

async function listExistingCareTags({ github, repo }) {
  const tags = new Set();
  const { data: releases } = await github.rest.repos.listReleases({ ...repo, per_page: 100 });
  for (const release of releases) {
    if (parseCareTag(release.tag_name)) tags.add(release.tag_name);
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

async function checkExistingRelease({ github, repo, mode, tag, draftId }) {
  let existing;
  try {
    existing = (await github.rest.repos.getReleaseByTag({ ...repo, tag })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (mode === "release" && existing && !(draftId && existing.id === draftId && existing.draft)) {
    throw new Error(`Release ${tag} already exists. Use mode=update or choose a new tag.`);
  }
  if (
    mode === "update" &&
    (!existing || existing.draft || existing.immutable || existing.tag_name !== tag)
  ) {
    throw new Error("Update requires an existing, published, editable Care release.");
  }
  return existing;
}

async function plan({ github, context, core }) {
  const repo = context.repo;
  const base = releasePlan(context);
  if (base.mode === "check") {
    core.setOutput("mode", "check");
    return base;
  }

  let commitSha = context.sha;
  let tag = base.tag;
  let version = base.version;
  let promotedFrom = "";
  let upstreamTag = "";
  let upstreamSha = "";
  let customSha = "";

  if (base.source === "tag") {
    const tagSha = await resolveTagCommitSha({ github, repo, tag });
    if (tagSha !== context.sha) {
      throw new Error(`Tag ${tag} moved (${tagSha} !== ${context.sha}).`);
    }
    await checkExistingRelease({ github, repo, mode: base.mode, tag });
  } else if (base.mode === "update") {
    await checkExistingRelease({ github, repo, mode: "update", tag });
    if (base.nightlyTag) {
      const nightly = await resolveNightlyRelease({ github, repo, nightlyTag: base.nightlyTag });
      promotedFrom = nightly.release.tag_name;
      commitSha = await resolveTagCommitSha({
        github,
        repo,
        tag: nightly.release.tag_name,
        fallbackSha: nightly.meta?.integrationSha || nightly.release.target_commitish,
      });
      upstreamTag = nightly.meta?.upstreamTag || "";
      upstreamSha = nightly.meta?.upstreamSha || "";
      customSha = nightly.meta?.customSha || "";
    } else {
      commitSha = await resolveTagCommitSha({ github, repo, tag });
    }
  } else {
    // Promote Nightly -> Stable Release (or test build of Nightly promotion).
    const nightly = await resolveNightlyRelease({ github, repo, nightlyTag: base.nightlyTag });
    promotedFrom = nightly.release.tag_name;
    version = base.version || nightly.parsed.version;
    if (base.tag) {
      const parsedRelease = parseCareTag(base.tag);
      if (parsedRelease.version !== nightly.parsed.version) {
        throw new Error(
          `Release tag ${base.tag} base version (${parsedRelease.version}) does not match Nightly ${promotedFrom} (${nightly.parsed.version}).`,
        );
      }
      tag = base.tag;
    } else {
      const existingTags = await listExistingCareTags({ github, repo });
      tag = nextCareReleaseTag(version, existingTags);
    }

    commitSha = await resolveTagCommitSha({
      github,
      repo,
      tag: promotedFrom,
      fallbackSha: nightly.meta?.integrationSha || nightly.release.target_commitish,
    });
    if (nightly.meta) {
      if (nightly.meta.integrationSha && nightly.meta.integrationSha !== commitSha) {
        throw new Error(
          `Nightly ${promotedFrom} tag commit (${commitSha.slice(0, 8)}) disagrees with recorded integration SHA (${nightly.meta.integrationSha.slice(0, 8)}).`,
        );
      }
      await assertAncestor({
        github,
        repo,
        ancestorSha: nightly.meta.customSha,
        descendantSha: commitSha,
        label: "custom",
      });
      await assertAncestor({
        github,
        repo,
        ancestorSha: nightly.meta.upstreamSha,
        descendantSha: commitSha,
        label: "upstream",
      });
      upstreamTag = nightly.meta.upstreamTag || "";
      upstreamSha = nightly.meta.upstreamSha || "";
      customSha = nightly.meta.customSha || "";
    }
    if (base.mode === "release") {
      await checkExistingRelease({ github, repo, mode: "release", tag });
    }
  }

  const resolved = {
    mode: base.mode,
    build_windows: base.buildWindows !== false ? "true" : "false",
    tag,
    version,
    commit_sha: commitSha,
    promoted_from: promotedFrom,
    upstream_tag: upstreamTag,
    upstream_sha: upstreamSha,
    custom_sha: customSha,
  };
  for (const [key, value] of Object.entries(resolved)) {
    core.setOutput(key, value);
  }
  return resolved;
}

function readAssets(tag, assetsDir = "assets", options = {}) {
  const requireMac = options.requireMac !== false;
  const requireWindows = options.requireWindows === true;
  const files = new Map();
  const specs = [
    { suffix: "arm64.dmg", required: requireMac },
    { suffix: "x64.exe", required: requireWindows },
  ];

  for (const { suffix, required } of specs) {
    const name = "T3-Code-Care-" + tag.slice(1) + "-" + suffix;
    const assetPath = path.join(assetsDir, name);
    if (!fs.existsSync(assetPath)) {
      if (required) {
        throw new Error(`Missing required release asset: ${name}`);
      }
      continue;
    }
    const data = fs.readFileSync(assetPath);
    const checksum = fs.readFileSync(assetPath + ".sha256", "utf8");
    verifyChecksum(name, data, checksum);
    files.set(name, data);
    files.set(name + ".sha256", Buffer.from(checksum));
  }

  if (files.size === 0) {
    throw new Error(`No release assets found in ${assetsDir} for ${tag}.`);
  }

  const guide = "docs/releases/" + tag + "-quickstart.txt";
  if (fs.existsSync(guide)) files.set(tag + "-quickstart.txt", fs.readFileSync(guide));
  return files;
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
      // Tag could be an annotated tag; resolve its commit via getCommit.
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

async function publish({ github, context, core, meta = {}, assetsDir = "assets" }) {
  const mode = meta.mode;
  const tag = meta.tag;
  const commitSha = meta.commitSha || context.sha;
  const promotedFrom = meta.promotedFrom || "";
  const upstreamTag = meta.upstreamTag || "";
  const upstreamSha = meta.upstreamSha || "";
  const customSha = meta.customSha || "";

  if (!["release", "update"].includes(mode)) throw new Error("No publication requested");
  if (!parseCareTag(tag)) throw new Error(`Invalid Care release tag: ${String(tag)}`);
  if (!SHA_PATTERN.test(commitSha)) throw new Error(`Invalid commit SHA: ${String(commitSha)}`);

  const api = github.rest.repos;
  const repo = context.repo;
  const requireWindows = meta.requireWindows === true || meta.requireWindows === "true";
  const files = readAssets(tag, assetsDir, { requireMac: true, requireWindows });
  const existing = await checkExistingRelease({ github, repo, mode, tag });

  if (mode === "release") {
    await ensureReleaseTag({ github, repo, tag, sha: commitSha });
  }

  const notesPath = "docs/releases/" + tag + ".md";
  const release =
    existing ??
    (
      await api.createRelease({
        ...repo,
        tag_name: tag,
        target_commitish: commitSha,
        name: "Care Edition (Unofficial) " + tag,
        prerelease: false,
        draft: true,
        make_latest: "true",
        ...(fs.existsSync(notesPath)
          ? { body: fs.readFileSync(notesPath, "utf8") }
          : { generate_release_notes: true }),
      })
    ).data;

  const provenanceLines = [
    `- **构建提交**：[\`${commitSha.slice(0, 8)}\`](https://github.com/${repo.owner}/${repo.repo}/commit/${commitSha})`,
    ...(promotedFrom
      ? [
          `- **晋升来源 Nightly**：[\`${promotedFrom}\`](https://github.com/${repo.owner}/${repo.repo}/releases/tag/${promotedFrom})`,
        ]
      : []),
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

  const hasWindows = Array.from(files.keys()).some((name) => name.endsWith("-x64.exe"));
  const marker = "<!-- care-build -->";
  const block = [
    marker,
    "### Care 桌面安装包（非官方衍生版 / Unofficial Derivative）",
    "> 本安装包基于 MIT 协议的 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) 源码构建，与 T3 Tools, Inc. 无关联、未经其官方背书或维护。",
    ...provenanceLines,
    hasWindows
      ? "Mac ARM64 版使用本地签名（未经 Apple 公证）。Windows x64 版未签名。"
      : "Mac ARM64 版使用本地签名（未经 Apple 公证）。",
    ...Array.from(files.keys())
      .filter((name) => name.endsWith(".sha256"))
      .map((name) => "- `" + files.get(name).toString("utf8").trim() + "`"),
    "<!-- /care-build -->",
  ].join("\n\n");

  const body = (release.body || "")
    .replace(/<!-- care-build -->[\s\S]*?<!-- \/care-build -->/g, "")
    .trim();

  await replaceAssets({
    api,
    repo,
    release,
    files,
    run: "care-" + context.runId + "-" + (process.env.GITHUB_RUN_ATTEMPT || "1"),
    warn: core.warning,
    finish: async () => {
      await checkExistingRelease({ github, repo, mode, tag, draftId: release.id });
      const { data: fresh } = await api.getRelease({ ...repo, release_id: release.id });
      if (fresh.body !== release.body || fresh.tag_name !== tag || fresh.draft !== release.draft) {
        throw new Error("Release changed during upload.");
      }
      await api.updateRelease({
        ...repo,
        release_id: release.id,
        body: (body ? body + "\n\n" : "") + block,
        ...(existing ? {} : { draft: false, prerelease: false, make_latest: "true" }),
      });
    },
  });

  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${tag}`;
  if (core.setOutput) core.setOutput("release_url", releaseUrl);
  return { releaseId: release.id, tag, commitSha, releaseUrl };
}

module.exports = {
  NIGHTLY_TAG_PATTERN,
  CARE_TAG_PATTERN,
  parseCareTag,
  parseNightlyTag,
  compareNightlyTags,
  parseNightlyMeta,
  nextCareReleaseTag,
  plan,
  publish,
  releasePlan,
  resolveNightlyRelease,
  readAssets,
  replaceAssets,
  verifyChecksum,
  ensureReleaseTag,
};
