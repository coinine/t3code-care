const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CONFLICT_LABEL,
  normalizeBaseVersion,
  formatNightlyVersion,
  formatNightlyMeta,
  parseNightlyMeta,
  shouldSkipBuild,
  resolveLatestUpstreamRelease,
  checkSkip,
  planNightlyBuild,
  reportConflict,
  resolveConflictIssue,
  ensureNightlyTag,
  publishNightly,
} = require("./care-nightly.cjs");

const CUSTOM_SHA = "a".repeat(40);
const UPSTREAM_SHA = "b".repeat(40);
const INTEGRATION_SHA = "c".repeat(40);
const OTHER_SHA = "d".repeat(40);
const UPSTREAM_TAG = "v0.1.17";
const CARE_VERSION = "0.1.17-care.4";
const CARE_TAG = `v${CARE_VERSION}`;

test("normalizes SemVer base versions and allocates next vX.Y.Z-care.N pre-release version", async () => {
  assert.equal(normalizeBaseVersion("0.1.17"), "0.1.17");
  assert.equal(normalizeBaseVersion("0.1.17-care.3"), "0.1.17");
  assert.throws(() => normalizeBaseVersion("v0.1.17"));
  assert.throws(() => normalizeBaseVersion(""));

  assert.equal(
    formatNightlyVersion({ baseVersion: "0.1.17", compactDate: "20261222", runNumber: 12 }),
    "0.1.17-nightly.20261222.12",
  );

  const outputs = {};
  const planned = await planNightlyBuild({
    github: {
      rest: {
        repos: {
          listReleases: async () => ({
            data: [{ tag_name: "v0.1.17-care.2" }],
          }),
        },
        git: {
          listMatchingRefs: async ({ ref }) => {
            assert.equal(ref, "tags/v0.1.17-care.");
            return {
              data: [{ ref: "refs/tags/v0.1.17-care.1" }, { ref: "refs/tags/v0.1.17-care.3" }],
            };
          },
        },
      },
    },
    context: { repo: { owner: "coinine", repo: "t3code-care" } },
    core: { setOutput: (k, v) => (outputs[k] = v) },
    conflict: "false",
    skip: "false",
    baseVersion: "0.1.17",
    now: new Date("2026-12-26T08:00:00Z"),
  });

  assert.equal(planned.shouldBuild, true);
  assert.equal(planned.nightlyVersion, CARE_VERSION);
  assert.equal(planned.nightlyTag, CARE_TAG);
  assert.equal(planned.date, "2026-12-26");
  assert.equal(outputs.nightly_version, CARE_VERSION);
  assert.equal(outputs.nightly_tag, CARE_TAG);

  const skippedOutputs = {};
  const skipped = await planNightlyBuild({
    github: {},
    context: { repo: { owner: "coinine", repo: "t3code-care" } },
    core: { setOutput: (k, v) => (skippedOutputs[k] = v) },
    conflict: "false",
    skip: "true",
    baseVersion: "0.1.17",
  });
  assert.equal(skipped.shouldBuild, false);
  assert.equal(skippedOutputs.should_build, "false");
});

test("formats and parses nightly metadata markers", () => {
  const marker = formatNightlyMeta({
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    integrationSha: INTEGRATION_SHA,
    upstreamTag: UPSTREAM_TAG,
    version: CARE_VERSION,
  });
  assert.deepEqual(parseNightlyMeta(`Notes\n\n${marker}\n`), {
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    integrationSha: INTEGRATION_SHA,
    mergedSha: INTEGRATION_SHA,
    upstreamTag: UPSTREAM_TAG,
    version: CARE_VERSION,
  });
  assert.equal(parseNightlyMeta("no marker here"), null);
});

test("resolves latest stable upstream release tag and rejects prereleases", async () => {
  const outputs = {};
  const result = await resolveLatestUpstreamRelease({
    github: {
      rest: {
        repos: {
          getLatestRelease: async ({ owner, repo }) => {
            assert.equal(owner, "pingdotgg");
            assert.equal(repo, "t3code");
            return {
              data: {
                tag_name: UPSTREAM_TAG,
                draft: false,
                prerelease: false,
                name: "T3 Code v0.1.17",
                html_url: "https://github.com/pingdotgg/t3code/releases/tag/v0.1.17",
              },
            };
          },
        },
      },
    },
    core: { setOutput: (k, v) => (outputs[k] = v) },
  });
  assert.equal(result.tag, UPSTREAM_TAG);
  assert.equal(result.version, "0.1.17");
  assert.equal(outputs.upstream_tag, UPSTREAM_TAG);
  assert.equal(outputs.upstream_version, "0.1.17");

  await assert.rejects(
    resolveLatestUpstreamRelease({
      github: {
        rest: {
          repos: {
            getLatestRelease: async () => ({
              data: { tag_name: "v0.1.18-nightly.20261222.1", draft: false, prerelease: true },
            }),
          },
        },
      },
      core: { setOutput: () => {} },
    }),
    /prerelease/i,
  );
});

test("skips build idempotently both before and after in-place promotion to formal release", async () => {
  const prev = {
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    integrationSha: INTEGRATION_SHA,
    upstreamTag: UPSTREAM_TAG,
  };
  assert.equal(
    shouldSkipBuild({
      force: false,
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      integrationSha: INTEGRATION_SHA,
      upstreamTag: UPSTREAM_TAG,
      previousMeta: prev,
      previousAssetsComplete: true,
    }),
    true,
  );
  assert.equal(
    shouldSkipBuild({
      force: false,
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      integrationSha: INTEGRATION_SHA,
      upstreamTag: UPSTREAM_TAG,
      previousMeta: prev,
      previousAssetsComplete: false,
    }),
    false,
  );

  const macOnlyGithub = {
    rest: {
      repos: {
        listReleases: async () => ({
          data: [
            {
              tag_name: CARE_TAG,
              draft: false,
              prerelease: true,
              body: formatNightlyMeta(prev),
              assets: [
                { name: `T3-Code-Care-${CARE_VERSION}-arm64.dmg` },
                { name: `T3-Code-Care-${CARE_VERSION}-arm64.dmg.sha256` },
              ],
            },
          ],
        }),
      },
    },
  };

  // Default requireWindows=true must rebuild if previous pre-release lacked Windows assets.
  const missingWinOutputs = {};
  await checkSkip({
    github: macOnlyGithub,
    context: { repo: { owner: "coinine", repo: "t3code-care" } },
    core: {
      setOutput: (k, v) => (missingWinOutputs[k] = v),
      notice: () => {},
    },
    force: "false",
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    integrationSha: INTEGRATION_SHA,
    upstreamTag: UPSTREAM_TAG,
  });
  assert.equal(missingWinOutputs.skip, "false");

  // Push / schedule events have empty BUILD_WINDOWS_INPUT ("") and must still enable build_windows="true".
  const pushOutputs = {};
  await checkSkip({
    github: macOnlyGithub,
    context: { repo: { owner: "coinine", repo: "t3code-care" } },
    core: {
      setOutput: (k, v) => (pushOutputs[k] = v),
      notice: () => {},
    },
    eventName: "push",
    force: "false",
    requireWindows: "",
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    integrationSha: INTEGRATION_SHA,
    upstreamTag: UPSTREAM_TAG,
  });
  assert.equal(pushOutputs.build_windows, "true");
  assert.equal(pushOutputs.skip, "false");

  // Once v0.1.17-care.4 is promoted in-place (`prerelease: false`), hourly crons must STILL skip rebuilding!
  const promotedOutputs = {};
  const notices = [];
  const promotedGithub = {
    rest: {
      repos: {
        listReleases: async () => ({
          data: [
            {
              tag_name: CARE_TAG,
              draft: false,
              prerelease: false,
              body: `Promoted release notes\n\n${formatNightlyMeta(prev)}`,
              assets: [
                { name: `T3-Code-Care-${CARE_VERSION}-arm64.dmg` },
                { name: `T3-Code-Care-${CARE_VERSION}-arm64.dmg.sha256` },
                { name: `T3-Code-Care-${CARE_VERSION}-x64.exe` },
                { name: `T3-Code-Care-${CARE_VERSION}-x64.exe.sha256` },
              ],
            },
          ],
        }),
      },
    },
  };
  await checkSkip({
    github: promotedGithub,
    context: { repo: { owner: "coinine", repo: "t3code-care" } },
    core: {
      setOutput: (k, v) => (promotedOutputs[k] = v),
      notice: (msg) => notices.push(msg),
    },
    force: "false",
    requireWindows: "true",
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    integrationSha: INTEGRATION_SHA,
    upstreamTag: UPSTREAM_TAG,
  });
  assert.equal(promotedOutputs.skip, "true");
  assert.equal(notices.length, 1);
});

test("reportConflict deduplicates identical conflict inputs, updates on new inputs, and closes on recovery", async () => {
  const issues = [];
  const comments = [];
  let labelCreated = 0;
  let updateCalls = 0;
  const github = {
    rest: {
      issues: {
        createLabel: async () => {
          labelCreated += 1;
          if (labelCreated > 1) throw Object.assign(new Error("exists"), { status: 422 });
        },
        listForRepo: async () => ({
          data: issues.filter((item) => item.state === "open"),
        }),
        create: async ({ title, body, labels }) => {
          const issue = { number: issues.length + 1, title, body, labels, state: "open" };
          issues.push(issue);
          return { data: issue };
        },
        update: async ({ issue_number, title, body, state }) => {
          updateCalls += 1;
          const target = issues.find((item) => item.number === issue_number);
          if (title) target.title = title;
          if (body) target.body = body;
          if (state) target.state = state;
          return { data: target };
        },
        createComment: async ({ issue_number, body }) => {
          comments.push({ issue_number, body });
        },
      },
    },
  };
  const context = { repo: { owner: "coinine", repo: "t3code-care" } };

  const first = await reportConflict({
    github,
    context,
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    upstreamTag: UPSTREAM_TAG,
    stage: "merge-upstream",
    conflicts: ["apps/web/src/App.tsx", "package.json"],
    runUrl: "https://github.com/coinine/t3code-care/actions/runs/1",
  });
  assert.equal(first.action, "created");
  assert.equal(first.number, 1);
  assert.deepEqual(issues[0].labels, [CONFLICT_LABEL]);

  const repeat = await reportConflict({
    github,
    context,
    customSha: CUSTOM_SHA,
    upstreamSha: UPSTREAM_SHA,
    upstreamTag: UPSTREAM_TAG,
    stage: "merge-upstream",
    conflicts: ["apps/web/src/App.tsx", "package.json"],
    runUrl: "https://github.com/coinine/t3code-care/actions/runs/2",
  });
  assert.equal(repeat.action, "unchanged");
  assert.equal(updateCalls, 0);

  const updated = await reportConflict({
    github,
    context,
    customSha: CUSTOM_SHA,
    upstreamSha: OTHER_SHA,
    upstreamTag: "v0.1.18",
    stage: "merge-upstream",
    conflicts: ["package.json"],
    runUrl: "https://github.com/coinine/t3code-care/actions/runs/3",
  });
  assert.equal(updated.action, "updated");
  assert.equal(updateCalls, 1);
  assert.match(issues[0].body, /v0\.1\.18/);

  const closed = await resolveConflictIssue({
    github,
    context,
    integrationSha: INTEGRATION_SHA,
    customSha: CUSTOM_SHA,
    upstreamSha: OTHER_SHA,
    upstreamTag: "v0.1.18",
  });
  assert.equal(closed, 1);
  assert.equal(issues[0].state, "closed");
  assert.equal(comments.length, 1);
});

test("ensureNightlyTag creates immutable Care tag and refuses moving an existing Care tag to another commit", async () => {
  const calls = [];
  await ensureNightlyTag({
    github: {
      rest: {
        git: {
          getRef: async () => {
            throw Object.assign(new Error("not found"), { status: 404 });
          },
          createRef: async (params) => {
            calls.push(["createRef", params]);
          },
        },
      },
    },
    repo: { owner: "coinine", repo: "t3code-care" },
    tag: CARE_TAG,
    sha: INTEGRATION_SHA,
  });
  assert.equal(calls.length, 1);

  await assert.rejects(
    ensureNightlyTag({
      github: {
        rest: {
          git: {
            getRef: async () => ({ data: { object: { sha: OTHER_SHA } } }),
          },
        },
      },
      repo: { owner: "coinine", repo: "t3code-care" },
      tag: CARE_TAG,
      sha: INTEGRATION_SHA,
    }),
    /Refusing to move immutable Care tag/,
  );
});

test("publishNightly publishes vX.Y.Z-care.N pre-release and refuses overwriting an already-promoted release", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "care-nightly-test-"));
  try {
    const dmgName = `T3-Code-Care-${CARE_VERSION}-arm64.dmg`;
    const dmg = Buffer.from("fake-arm64-dmg");
    const dmgHash = createHash("sha256").update(dmg).digest("hex");
    fs.writeFileSync(path.join(tmpDir, dmgName), dmg);
    fs.writeFileSync(path.join(tmpDir, `${dmgName}.sha256`), `${dmgHash}  ${dmgName}\n`);

    const assets = new Map();
    const outputs = {};
    let nextId = 10;
    let updatedRelease = null;
    let existingRelease = null;

    const github = {
      rest: {
        git: {
          getRef: async () => {
            throw Object.assign(new Error("not found"), { status: 404 });
          },
          createRef: async () => {},
        },
        repos: {
          getReleaseByTag: async () => {
            if (!existingRelease) throw Object.assign(new Error("not found"), { status: 404 });
            return { data: existingRelease };
          },
          createRelease: async (params) => ({
            data: { id: 99, assets: [], ...params },
          }),
          uploadReleaseAsset: async ({ name, data }) => {
            const id = nextId++;
            assets.set(id, name);
            return {
              data: {
                id,
                state: "uploaded",
                size: data.length,
                digest: "sha256:" + createHash("sha256").update(data).digest("hex"),
              },
            };
          },
          updateReleaseAsset: async ({ asset_id, name }) => {
            assets.set(asset_id, name);
          },
          deleteReleaseAsset: async ({ asset_id }) => {
            assets.delete(asset_id);
          },
          updateRelease: async (params) => {
            updatedRelease = params;
            return { data: params };
          },
        },
      },
    };

    const result = await publishNightly({
      github,
      context: { repo: { owner: "coinine", repo: "t3code-care" }, runId: 12 },
      core: { warning: assert.fail, setOutput: (k, v) => (outputs[k] = v) },
      assetsDir: tmpDir,
      meta: {
        customSha: CUSTOM_SHA,
        upstreamSha: UPSTREAM_SHA,
        upstreamTag: UPSTREAM_TAG,
        integrationSha: INTEGRATION_SHA,
        baseVersion: "0.1.17",
        nightlyVersion: CARE_VERSION,
        nightlyTag: CARE_TAG,
        date: "2026-12-26",
      },
    });

    assert.equal(result.tag, CARE_TAG);
    assert.equal(
      outputs.release_url,
      `https://github.com/coinine/t3code-care/releases/tag/${CARE_TAG}`,
    );
    assert.equal(updatedRelease.prerelease, true);
    assert.equal(updatedRelease.draft, false);
    assert.equal(updatedRelease.make_latest, "false");
    assert.deepEqual(parseNightlyMeta(updatedRelease.body), {
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      integrationSha: INTEGRATION_SHA,
      mergedSha: INTEGRATION_SHA,
      upstreamTag: UPSTREAM_TAG,
      version: CARE_VERSION,
    });
    assert.deepEqual([...assets.values()].sort(), [dmgName, `${dmgName}.sha256`]);

    // Refuses overwriting an already-promoted release (`prerelease: false`).
    existingRelease = { id: 99, tag_name: CARE_TAG, prerelease: false, draft: false };
    await assert.rejects(
      publishNightly({
        github,
        context: { repo: { owner: "coinine", repo: "t3code-care" }, runId: 15 },
        core: { warning: assert.fail, setOutput: () => {} },
        assetsDir: tmpDir,
        meta: {
          customSha: CUSTOM_SHA,
          upstreamSha: UPSTREAM_SHA,
          upstreamTag: UPSTREAM_TAG,
          integrationSha: INTEGRATION_SHA,
          baseVersion: "0.1.17",
          nightlyVersion: CARE_VERSION,
          nightlyTag: CARE_TAG,
          date: "2026-12-26",
        },
      }),
      /Refusing to overwrite already-promoted formal release/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
