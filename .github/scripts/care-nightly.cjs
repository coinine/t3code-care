const fs = require("node:fs");
const path = require("node:path");
const {
  assertSha,
  assertTag,
  parseCareTag,
  parseNightlyTag,
  compareCareBuildTags,
  formatNightlyMeta,
  parseNightlyMeta,
  hasRequiredMacAsset,
  hasRequiredWindowsAsset,
  hasRequiredReleaseAssets,
  listExistingCareTags,
  nextCareReleaseTag,
  replaceAssets,
  verifyChecksum,
} = require("./care-release.cjs");

const INTEGRATION_BRANCH = "integration";
const CONFLICT_LABEL = "nightly-conflict";
const CONFLICT_TITLE = "Nightly 自动合并上游 Release 冲突（pingdotgg/t3code）";
const UPSTREAM_OWNER = "pingdotgg";
const UPSTREAM_NAME = "t3code";
const UPSTREAM_REPO = `${UPSTREAM_OWNER}/${UPSTREAM_NAME}`;

const SEMVER_PATTERN = /^(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.-]+)?$/u;
const UPSTREAM_STABLE_TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const CONFLICT_META_PATTERN =
  /<!--\s*care-conflict-meta\s+custom=([a-f0-9]{40})\s+upstream=([a-f0-9]{40})(?:\s+release=([0-9A-Za-z._-]+))?\s*-->/u;

function normalizeBaseVersion(raw) {
  const match = typeof raw === "string" ? SEMVER_PATTERN.exec(raw.trim()) : null;
  if (!match) throw new Error(`Invalid base version: ${String(raw)}`);
  return match[1];
}

function formatNightlyVersion({ baseVersion, compactDate, runNumber }) {
  const base = normalizeBaseVersion(baseVersion);
  if (!/^\d{8}$/u.test(String(compactDate))) {
    throw new Error(`Invalid compact date: ${String(compactDate)}`);
  }
  const num = Number(runNumber);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid run number: ${String(runNumber)}`);
  }
  return `${base}-nightly.${compactDate}.${num}`;
}

function formatConflictMeta({ customSha, upstreamSha, upstreamTag }) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const releasePart = upstreamTag
    ? ` release=${assertTag(upstreamTag, "upstream release tag")}`
    : "";
  return `<!-- care-conflict-meta custom=${customSha} upstream=${upstreamSha}${releasePart} -->`;
}

function parseConflictMeta(body) {
  if (typeof body !== "string") return null;
  const match = CONFLICT_META_PATTERN.exec(body);
  if (!match) return null;
  return {
    customSha: match[1],
    upstreamSha: match[2],
    ...(match[3] ? { upstreamTag: match[3] } : {}),
  };
}

function hasRequiredNightlyAssets(release, { requireWindows = true } = {}) {
  return hasRequiredReleaseAssets(release, { requireWindows });
}

function resolveBuildWindows({ eventName, rawInput } = {}) {
  if (eventName && eventName !== "workflow_dispatch") return true;
  if (rawInput === false || rawInput === "false") return false;
  return true;
}

function shouldSkipBuild({
  force,
  customSha,
  upstreamSha,
  integrationSha,
  upstreamTag,
  previousMeta,
  previousAssetsComplete = true,
}) {
  if (force === true || force === "true") return false;
  if (!previousMeta || !previousAssetsComplete) return false;
  if (previousMeta.customSha !== customSha || previousMeta.upstreamSha !== upstreamSha) {
    return false;
  }
  if (integrationSha && previousMeta.integrationSha !== integrationSha) {
    return false;
  }
  if (upstreamTag && previousMeta.upstreamTag && previousMeta.upstreamTag !== upstreamTag) {
    return false;
  }
  return true;
}

async function resolveLatestUpstreamRelease({ github, core }) {
  const { data } = await github.rest.repos.getLatestRelease({
    owner: UPSTREAM_OWNER,
    repo: UPSTREAM_NAME,
  });
  if (data.draft || data.prerelease) {
    throw new Error(
      `Upstream latest release ${String(data.tag_name)} is draft/prerelease; refusing to sync.`,
    );
  }
  const tag = assertTag(data.tag_name, "upstream latest release tag");
  const match = UPSTREAM_STABLE_TAG_PATTERN.exec(tag);
  if (!match) {
    throw new Error(`Upstream latest release tag ${tag} is not a stable vX.Y.Z release.`);
  }
  const version = match[1];
  const htmlUrl = data.html_url || `https://github.com/${UPSTREAM_REPO}/releases/tag/${tag}`;
  core.setOutput("upstream_tag", tag);
  core.setOutput("upstream_version", version);
  core.setOutput("upstream_release_url", htmlUrl);
  return {
    tag,
    version,
    name: data.name || tag,
    htmlUrl,
  };
}

// Includes both unpromoted pre-releases and in-place promoted releases so post-promotion hourly runs stay idempotent.
async function getLatestPublishedNightly({ github, context, requireWindows = true }) {
  const { data: releases } = await github.rest.repos.listReleases({
    ...context.repo,
    per_page: 40,
  });
  const matching = releases
    .filter(
      (release) =>
        !release.draft &&
        (parseCareTag(release.tag_name) !== null || parseNightlyTag(release.tag_name) !== null),
    )
    .sort((left, right) => compareCareBuildTags(right.tag_name, left.tag_name));
  const latest = matching[0];
  if (!latest) return null;
  return {
    release: latest,
    meta: parseNightlyMeta(latest.body),
    assetsComplete: hasRequiredNightlyAssets(latest, { requireWindows }),
  };
}

async function checkSkip({
  github,
  context,
  core,
  eventName,
  force,
  requireWindows = true,
  customSha,
  upstreamSha,
  integrationSha,
  upstreamTag,
}) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  if (integrationSha) assertSha(integrationSha, "integration");
  const buildWindows = resolveBuildWindows({
    eventName: eventName || context?.eventName,
    rawInput: requireWindows,
  });
  core.setOutput("build_windows", buildWindows ? "true" : "false");
  const previous = await getLatestPublishedNightly({
    github,
    context,
    requireWindows: buildWindows,
  });
  const skip = shouldSkipBuild({
    force,
    customSha,
    upstreamSha,
    integrationSha,
    upstreamTag,
    previousMeta: previous?.meta ?? null,
    previousAssetsComplete: previous?.assetsComplete ?? false,
  });
  core.setOutput("skip", skip ? "true" : "false");
  if (skip) {
    core.notice(
      `Care build ${previous.release.tag_name} is already up to date (custom=${customSha.slice(0, 8)}, upstream=${upstreamTag || upstreamSha.slice(0, 8)}, integration=${(integrationSha || previous.meta.integrationSha).slice(0, 8)}). Skipping build.`,
    );
  }
  return {
    skip,
    previousMeta: previous?.meta ?? null,
    previousTag: previous?.release.tag_name ?? null,
  };
}

// Allocates the next monotonic `v<baseVersion>-care.<N>` tag so Nightly builds can promote in-place without recompiling.
async function planNightlyBuild({
  github,
  context,
  core,
  conflict,
  skip,
  baseVersion,
  now = new Date(),
}) {
  if (conflict !== "false" || skip === "true" || skip === true) {
    core.setOutput("should_build", "false");
    return { shouldBuild: false };
  }
  const normalizedBase = normalizeBaseVersion(baseVersion);
  const existingTags = await listExistingCareTags({
    github,
    repo: context.repo,
    baseVersion: normalizedBase,
  });
  const nightlyTag = nextCareReleaseTag(normalizedBase, existingTags);
  const nightlyVersion = nightlyTag.slice(1);
  const buildDate = now.toISOString().slice(0, 10);

  core.setOutput("should_build", "true");
  core.setOutput("date", buildDate);
  core.setOutput("nightly_version", nightlyVersion);
  core.setOutput("nightly_tag", nightlyTag);
  return {
    shouldBuild: true,
    date: buildDate,
    nightlyVersion,
    nightlyTag,
  };
}

function buildConflictIssueBody({
  repo,
  customSha,
  upstreamSha,
  upstreamTag,
  stage,
  conflicts,
  runUrl,
}) {
  const repoSlug = `${repo.owner}/${repo.repo}`;
  const list = conflicts.filter(Boolean);
  const shown = list.slice(0, 50);
  const extra = list.length - shown.length;
  const tagLabel = upstreamTag
    ? `\`${upstreamTag}\` (\`${upstreamSha.slice(0, 8)}\`)`
    : `\`${upstreamSha.slice(0, 8)}\``;
  const lines = [
    `自动同步任务在将 \`${repoSlug}:custom\` 与上游 [\`${UPSTREAM_REPO}\`](https://github.com/${UPSTREAM_REPO}) 最新正式版（${tagLabel}）合并到长期集成分支 \`${INTEGRATION_BRANCH}\` 时发生冲突（阶段：\`${stage || "merge"}\`）。`,
    "",
    "**本次 Nightly 构建已自动暂停，上一个可用的版本保持不变。** `custom` 分支未被修改，`main` 镜像继续保持同步。",
    "",
    `- **当前仓库 \`custom\`**：[\`${customSha.slice(0, 8)}\`](https://github.com/${repoSlug}/commit/${customSha})`,
    `- **上游官方 Release**：${upstreamTag ? `[\`${upstreamTag}\`](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag}) · ` : ""}[\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha})`,
    ...(runUrl ? [`- **Actions 运行日志**：${runUrl}`] : []),
    "",
    `### 冲突文件（共 ${list.length} 个）`,
    "",
    ...shown.map((file) => `- \`${file}\``),
    ...(extra > 0 ? [`- ... 其余 ${extra} 个文件已省略`] : []),
    "",
    "### 手动解决步骤（保留合并历史，避免重复冲突）",
    "",
    "```bash",
    `git fetch origin ${INTEGRATION_BRANCH} custom main`,
    `git checkout -B fix/integration-${upstreamTag || upstreamSha.slice(0, 8)} origin/${INTEGRATION_BRANCH}`,
    `git merge origin/custom`,
    `git merge ${upstreamSha}`,
    "# 解决冲突并运行测试通过后，提交合并结果到 integration 分支（不要 squash，保留双父提交历史）",
    `git push origin HEAD:${INTEGRATION_BRANCH}`,
    "```",
    "",
    "冲突解决并推送到 `integration` 后，下一次定时任务或手动触发将自动恢复 Nightly 构建并关闭此 Issue。",
    "",
    formatConflictMeta({ customSha, upstreamSha, upstreamTag }),
  ];
  return lines.join("\n");
}

async function ensureConflictLabel({ github, repo }) {
  try {
    await github.rest.issues.createLabel({
      ...repo,
      name: CONFLICT_LABEL,
      color: "d93f0b",
      description: "Nightly upstream release merge conflict",
    });
  } catch (error) {
    if (error.status !== 422) throw error;
  }
}

function isIssuesDisabledError(error) {
  return (
    error && (error.status === 410 || /issues are disabled/iu.test(String(error.message || "")))
  );
}

async function reportConflict({
  github,
  context,
  core,
  customSha,
  upstreamSha,
  upstreamTag,
  stage,
  conflicts,
  runUrl,
}) {
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const repo = context.repo;
  const body = buildConflictIssueBody({
    repo,
    customSha,
    upstreamSha,
    upstreamTag,
    stage,
    conflicts,
    runUrl,
  });
  try {
    await ensureConflictLabel({ github, repo });
    const { data: openIssues } = await github.rest.issues.listForRepo({
      ...repo,
      state: "open",
      labels: CONFLICT_LABEL,
      per_page: 10,
    });
    const existing = openIssues.find((issue) => !issue.pull_request);
    if (existing) {
      const existingMeta = parseConflictMeta(existing.body);
      if (
        existingMeta &&
        existingMeta.customSha === customSha &&
        existingMeta.upstreamSha === upstreamSha
      ) {
        return { action: "unchanged", number: existing.number, body };
      }
      await github.rest.issues.update({
        ...repo,
        issue_number: existing.number,
        title: CONFLICT_TITLE,
        body,
      });
      return { action: "updated", number: existing.number, body };
    }
    const { data: created } = await github.rest.issues.create({
      ...repo,
      title: CONFLICT_TITLE,
      body,
      labels: [CONFLICT_LABEL],
    });
    return { action: "created", number: created.number, body };
  } catch (error) {
    if (!isIssuesDisabledError(error)) throw error;
    if (core && core.notice) {
      core.notice(
        "Issues are disabled on this repository; writing conflict report to job summary instead.",
      );
    }
    return { action: "summary-only", number: null, body };
  }
}

async function resolveConflictIssue({
  github,
  context,
  integrationSha,
  mergedSha,
  customSha,
  upstreamSha,
  upstreamTag,
}) {
  const targetSha = assertSha(integrationSha || mergedSha, "integration");
  assertSha(customSha, "custom");
  assertSha(upstreamSha, "upstream");
  const repo = context.repo;
  let openIssues;
  try {
    ({ data: openIssues } = await github.rest.issues.listForRepo({
      ...repo,
      state: "open",
      labels: CONFLICT_LABEL,
      per_page: 10,
    }));
  } catch (error) {
    if (isIssuesDisabledError(error)) return null;
    throw error;
  }
  const existing = openIssues.find((issue) => !issue.pull_request);
  if (!existing) return null;
  await github.rest.issues.createComment({
    ...repo,
    issue_number: existing.number,
    body: [
      `\`${INTEGRATION_BRANCH}\` 自动合并已恢复正常，自动关闭此 Issue。`,
      "",
      `- **集成提交（\`${INTEGRATION_BRANCH}\`）**：[\`${targetSha.slice(0, 8)}\`](https://github.com/${repo.owner}/${repo.repo}/commit/${targetSha})`,
      `- **Custom 基线**：\`${customSha.slice(0, 8)}\``,
      `- **上游 Release**：${upstreamTag ? `\`${upstreamTag}\` (` : ""}\`${upstreamSha.slice(0, 8)}\`${upstreamTag ? ")" : ""}`,
    ].join("\n"),
  });
  await github.rest.issues.update({
    ...repo,
    issue_number: existing.number,
    state: "closed",
    state_reason: "completed",
  });
  return existing.number;
}

function readNightlyAssets({ dir = "assets", nightlyVersion, requireWindows = false }) {
  const files = new Map();
  const specs = [
    { suffix: "arm64.dmg", required: true },
    { suffix: "x64.exe", required: requireWindows },
  ];
  for (const { suffix, required } of specs) {
    const name = `T3-Code-Care-${nightlyVersion}-${suffix}`;
    const assetPath = path.join(dir, name);
    if (!fs.existsSync(assetPath)) {
      if (required) {
        throw new Error(`Missing required Nightly asset: ${name}`);
      }
      continue;
    }
    const data = fs.readFileSync(assetPath);
    const checksum = fs.readFileSync(assetPath + ".sha256", "utf8");
    verifyChecksum(name, data, checksum);
    files.set(name, data);
    files.set(name + ".sha256", Buffer.from(checksum));
  }
  return files;
}

async function ensureNightlyTag({ github, repo, tag, sha }) {
  assertTag(tag, "nightly tag");
  assertSha(sha, "tag target");
  try {
    const { data } = await github.rest.git.getRef({ ...repo, ref: `tags/${tag}` });
    if (data.object?.sha === sha) return;
    if (parseCareTag(tag)) {
      throw new Error(
        `Care tag ${tag} already exists at ${String(data.object?.sha).slice(0, 8)} (expected ${sha.slice(0, 8)}). Refusing to move immutable Care tag.`,
      );
    }
    await github.rest.git.updateRef({
      ...repo,
      ref: `tags/${tag}`,
      sha,
      force: true,
    });
  } catch (error) {
    if (error.status !== 404 && error.status !== 422) throw error;
    await github.rest.git.createRef({
      ...repo,
      ref: `refs/tags/${tag}`,
      sha,
    });
  }
}

function buildNightlyReleaseBody({
  repo,
  customSha,
  upstreamSha,
  upstreamTag,
  integrationSha,
  baseVersion,
  nightlyVersion,
  date,
  runUrl,
  files,
}) {
  const repoSlug = `${repo.owner}/${repo.repo}`;
  const checksumLines = Array.from(files.keys())
    .filter((name) => name.endsWith(".sha256"))
    .map((name) => "- `" + files.get(name).toString("utf8").trim() + "`");
  const upstreamDisplay = upstreamTag
    ? `[\`${upstreamTag}\`](https://github.com/${UPSTREAM_REPO}/releases/tag/${upstreamTag}) ([\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha}))`
    : `[\`${upstreamSha.slice(0, 8)}\`](https://github.com/${UPSTREAM_REPO}/commit/${upstreamSha})`;
  const hasWindows = Array.from(files.keys()).some((name) => name.endsWith("-x64.exe"));
  return [
    `> **非官方衍生版本（Unofficial Derivative）**：本项目基于 MIT 协议的 [\`${UPSTREAM_REPO}\`](https://github.com/${UPSTREAM_REPO}) 源码构建，与 T3 Tools, Inc. 无关联、未经其官方背书或维护。`,
    "",
    `> **夜间预发布构建（Nightly / Pre-release）**：已按正式版规格（\`T3 Code (Care)\`）将 \`${repoSlug}:custom\` 与上游 [\`${UPSTREAM_REPO}\`](https://github.com/${UPSTREAM_REPO}) 最新官方正式版合并至 \`${INTEGRATION_BRANCH}\` 并通过自动化测试与启动冒烟校验。验证无误后，运行 **Care desktop release** 工作流即可直接原地转正为正式 Release（零重新编译，二进制 SHA-256 完全一致）。`,
    "",
    "<!-- care-build -->",
    `- **构建日期**：${date}`,
    `- **预发布版本**：\`${nightlyVersion}\`（基于上游 \`${baseVersion}\`）`,
    `- **集成提交（\`${INTEGRATION_BRANCH}\`）**：[\`${integrationSha.slice(0, 8)}\`](https://github.com/${repoSlug}/commit/${integrationSha})`,
    `- **Custom 基线（\`custom\`）**：[\`${customSha.slice(0, 8)}\`](https://github.com/${repoSlug}/commit/${customSha})`,
    `- **上游官方 Release（\`${UPSTREAM_REPO}\`）**：${upstreamDisplay}`,
    ...(runUrl ? [`- **构建记录**：${runUrl}`] : []),
    "",
    "### 安装包校验（SHA-256）",
    "",
    hasWindows
      ? "Mac ARM64 版使用本地签名（未公证）。Windows x64 版未签名。"
      : "Mac ARM64 版使用本地签名（未公证）。",
    "",
    ...checksumLines,
    "<!-- /care-build -->",
    "",
    formatNightlyMeta({
      customSha,
      upstreamSha,
      integrationSha,
      upstreamTag,
      version: nightlyVersion,
    }),
  ].join("\n");
}

async function publishNightly({ github, context, core, meta, assetsDir = "assets" }) {
  const customSha = assertSha(meta.customSha, "custom");
  const upstreamSha = assertSha(meta.upstreamSha, "upstream");
  const integrationSha = assertSha(meta.integrationSha || meta.mergedSha, "integration");
  const upstreamTag = meta.upstreamTag
    ? assertTag(meta.upstreamTag, "upstream release tag")
    : undefined;
  const baseVersion = normalizeBaseVersion(meta.baseVersion);
  const date = typeof meta.date === "string" && DATE_PATTERN.test(meta.date) ? meta.date : null;
  if (!date) throw new Error(`Invalid build date: ${String(meta.date)}`);

  const nightlyVersion = assertTag(meta.nightlyVersion, "nightly version");
  const nightlyTag = assertTag(meta.nightlyTag || `v${nightlyVersion}`, "nightly tag");
  if (!parseCareTag(nightlyTag) && !parseNightlyTag(nightlyTag)) {
    throw new Error(`Invalid Care pre-release tag format: ${nightlyTag}`);
  }

  const repo = context.repo;
  const api = github.rest.repos;
  const requireWindows = meta.requireWindows === true || meta.requireWindows === "true";
  const files = readNightlyAssets({
    dir: assetsDir,
    nightlyVersion,
    requireWindows,
  });

  let existing;
  try {
    existing = (await api.getReleaseByTag({ ...repo, tag: nightlyTag })).data;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (existing && existing.prerelease === false) {
    throw new Error(
      `Refusing to overwrite already-promoted formal release ${nightlyTag} from Nightly workflow.`,
    );
  }

  await ensureNightlyTag({ github, repo, tag: nightlyTag, sha: integrationSha });

  const releaseName = `Care Edition (Unofficial) Nightly ${nightlyTag}`;
  const body = buildNightlyReleaseBody({
    repo,
    customSha,
    upstreamSha,
    upstreamTag,
    integrationSha,
    baseVersion,
    nightlyVersion,
    date,
    runUrl: meta.runUrl,
    files,
  });

  const release =
    existing ??
    (
      await api.createRelease({
        ...repo,
        tag_name: nightlyTag,
        target_commitish: integrationSha,
        name: releaseName,
        prerelease: true,
        draft: true,
        make_latest: "false",
        body,
      })
    ).data;

  await replaceAssets({
    api,
    repo,
    release,
    files,
    run: `care-nightly-${context.runId}-${process.env.GITHUB_RUN_ATTEMPT || "1"}`,
    warn: core.warning,
    finish: async () => {
      await api.updateRelease({
        ...repo,
        release_id: release.id,
        name: releaseName,
        target_commitish: integrationSha,
        prerelease: true,
        draft: false,
        make_latest: "false",
        body,
      });
    },
  });

  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${nightlyTag}`;
  if (core.setOutput) core.setOutput("release_url", releaseUrl);
  return { releaseId: release.id, tag: nightlyTag, nightlyVersion, releaseUrl };
}

module.exports = {
  INTEGRATION_BRANCH,
  CONFLICT_LABEL,
  UPSTREAM_REPO,
  normalizeBaseVersion,
  formatNightlyVersion,
  formatNightlyMeta,
  parseNightlyMeta,
  formatConflictMeta,
  parseConflictMeta,
  hasRequiredMacAsset,
  hasRequiredWindowsAsset,
  hasRequiredNightlyAssets,
  resolveBuildWindows,
  shouldSkipBuild,
  resolveLatestUpstreamRelease,
  getLatestPublishedNightly,
  checkSkip,
  planNightlyBuild,
  buildConflictIssueBody,
  reportConflict,
  resolveConflictIssue,
  readNightlyAssets,
  ensureNightlyTag,
  buildNightlyReleaseBody,
  publishNightly,
};
