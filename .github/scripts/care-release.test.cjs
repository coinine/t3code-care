const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  compareCareBuildTags,
  formatNightlyMeta,
  parseNightlyMeta,
  plan,
  promote,
  releasePlan,
  nextCareReleaseTag,
  replaceAssets,
  verifyChecksum,
} = require("./care-release.cjs");

const CUSTOM_SHA = "a".repeat(40);
const UPSTREAM_SHA = "b".repeat(40);
const INTEGRATION_SHA = "c".repeat(40);
const CARE_TAG_3 = "v0.1.17-care.3";
const CARE_TAG_4 = "v0.1.17-care.4";
const CARE_TAG_5 = "v0.1.17-care.5";

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

test("verifies macOS and Git Bash checksum formats against the exact installer", () => {
  const data = Buffer.from("installer");
  const hash = sha256Hex(data);
  verifyChecksum("app.dmg", data, hash + "  app.dmg\n");
  verifyChecksum("app.exe", data, hash + " *app.exe\r\n");
  assert.throws(() => verifyChecksum("app.exe", data, hash + " *other.exe"));
  assert.throws(() => verifyChecksum("app.exe", data, "0".repeat(64) + " *app.exe"));
});

test("computes sequential Care tags and orders unified Care tags above legacy Nightly tags", () => {
  assert.equal(nextCareReleaseTag("0.1.17", []), "v0.1.17-care.1");
  assert.equal(
    nextCareReleaseTag("0.1.17", ["v0.1.16-care.5", "v0.1.17-care.1", "v0.1.17-care.3"]),
    "v0.1.17-care.4",
  );
  assert.throws(() => nextCareReleaseTag("v0.1.17", []));

  assert.ok(compareCareBuildTags("v0.1.17-care.10", "v0.1.17-care.4") > 0);
  assert.ok(compareCareBuildTags("v0.1.17-care.1", "v0.1.17-nightly.20261224.19") > 0);
  assert.ok(compareCareBuildTags("v0.1.18-nightly.20261225.1", "v0.1.17-care.9") > 0);
});

test("plans workflow_dispatch zero-rebuild promotions and rejects legacy nightly tags", () => {
  assert.equal(
    releasePlan({ eventName: "push", ref: "refs/heads/custom", payload: {} }).mode,
    "check",
  );
  assert.deepEqual(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "release", tag: "" } },
    }),
    {
      mode: "release",
      requireWindows: true,
      tag: undefined,
      version: undefined,
      careVersion: undefined,
    },
  );
  assert.deepEqual(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "release", tag: CARE_TAG_4, require_windows: "false" } },
    }),
    {
      mode: "release",
      requireWindows: false,
      tag: CARE_TAG_4,
      version: "0.1.17",
      careVersion: "0.1.17-care.4",
    },
  );
  assert.throws(
    () =>
      releasePlan({
        eventName: "workflow_dispatch",
        ref: "refs/heads/custom",
        payload: { inputs: { mode: "release", tag: "v0.1.17-nightly.20261224.19" } },
      }),
    /cannot be promoted in-place without recompiling/i,
  );
  assert.throws(() =>
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "update", tag: "" } },
    }),
  );
});

test("plan resolves latest unpromoted Care pre-release, verifies ancestry, and checks SHA-256 asset digests", async () => {
  const dmgName = "T3-Code-Care-0.1.17-care.5-arm64.dmg";
  const exeName = "T3-Code-Care-0.1.17-care.5-x64.exe";
  const dmgHash = sha256Hex("mac-dmg-bytes");
  const exeHash = sha256Hex("win-exe-bytes");

  const sidecars = new Map([
    [102, `${dmgHash}  ${dmgName}\n`],
    [104, `${exeHash} *${exeName}\r\n`],
  ]);

  const outputs = {};
  const github = {
    rest: {
      repos: {
        listReleases: async () => ({
          data: [
            {
              id: 30,
              tag_name: CARE_TAG_3,
              draft: false,
              prerelease: false,
              body: "Already promoted stable release",
            },
            {
              id: 40,
              tag_name: CARE_TAG_4,
              draft: false,
              prerelease: true,
              body: formatNightlyMeta({
                customSha: CUSTOM_SHA,
                upstreamSha: UPSTREAM_SHA,
                integrationSha: INTEGRATION_SHA,
                upstreamTag: "v0.1.17",
                version: "0.1.17-care.4",
              }),
            },
            {
              id: 50,
              tag_name: CARE_TAG_5,
              draft: false,
              prerelease: true,
              body: formatNightlyMeta({
                customSha: CUSTOM_SHA,
                upstreamSha: UPSTREAM_SHA,
                integrationSha: INTEGRATION_SHA,
                upstreamTag: "v0.1.17",
                version: "0.1.17-care.5",
              }),
              assets: [
                {
                  id: 101,
                  name: dmgName,
                  state: "uploaded",
                  size: 120_000_000,
                  digest: `sha256:${dmgHash}`,
                },
                { id: 102, name: `${dmgName}.sha256`, state: "uploaded", size: 96 },
                {
                  id: 103,
                  name: exeName,
                  state: "uploaded",
                  size: 140_000_000,
                  digest: `sha256:${exeHash}`,
                },
                { id: 104, name: `${exeName}.sha256`, state: "uploaded", size: 96 },
              ],
            },
          ],
        }),
        getReleaseAsset: async ({ asset_id }) => ({
          data: sidecars.get(asset_id),
        }),
        getCommit: async ({ ref }) => {
          assert.equal(ref, CARE_TAG_5);
          return { data: { sha: INTEGRATION_SHA } };
        },
        compareCommitsWithBasehead: async () => ({ data: { status: "ahead" } }),
      },
    },
  };

  const result = await plan({
    github,
    context: {
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      sha: CUSTOM_SHA,
      repo: { owner: "coinine", repo: "t3code-care" },
      payload: { inputs: { mode: "release" } },
    },
    core: { setOutput: (k, v) => (outputs[k] = v) },
  });

  assert.equal(result.mode, "release");
  assert.equal(result.tag, CARE_TAG_5);
  assert.equal(result.care_version, "0.1.17-care.5");
  assert.equal(result.commit_sha, INTEGRATION_SHA);
  assert.equal(outputs.tag, CARE_TAG_5);
  assert.equal(result.checksumLines.length, 2);

  // Tampered digest must reject promotion before publishing.
  sidecars.set(104, `${"f".repeat(64)} *${exeName}\r\n`);
  await assert.rejects(
    plan({
      github,
      context: {
        eventName: "workflow_dispatch",
        ref: "refs/heads/custom",
        sha: CUSTOM_SHA,
        repo: { owner: "coinine", repo: "t3code-care" },
        payload: { inputs: { mode: "release" } },
      },
      core: { setOutput: () => {} },
    }),
    /SHA-256 mismatch/,
  );
});

test("promote converts pre-release to formal release in-place without touching binary assets and preserves nightly meta", async () => {
  const tmpDocs = fs.mkdtempSync(path.join(os.tmpdir(), "care-promote-docs-"));
  try {
    const dmgName = "T3-Code-Care-0.1.17-care.5-arm64.dmg";
    const exeName = "T3-Code-Care-0.1.17-care.5-x64.exe";
    const dmgHash = sha256Hex("mac-dmg");
    const exeHash = sha256Hex("win-exe");

    const nightlyBody = [
      "> **非官方衍生版本（Unofficial Derivative）**：说明",
      "",
      "> **夜间预发布构建（Nightly / Pre-release）**：预发布说明",
      "",
      "<!-- care-build -->",
      `- \`${dmgHash}  ${dmgName}\``,
      `- \`${exeHash} *${exeName}\``,
      "<!-- /care-build -->",
      "",
      formatNightlyMeta({
        customSha: CUSTOM_SHA,
        upstreamSha: UPSTREAM_SHA,
        integrationSha: INTEGRATION_SHA,
        upstreamTag: "v0.1.17",
        version: "0.1.17-care.5",
      }),
    ].join("\n");

    let releaseState = {
      id: 50,
      tag_name: CARE_TAG_5,
      name: `Care Edition (Unofficial) Nightly ${CARE_TAG_5}`,
      draft: false,
      prerelease: true,
      target_commitish: INTEGRATION_SHA,
      body: nightlyBody,
      assets: [
        { id: 101, name: dmgName, state: "uploaded", size: 100, digest: `sha256:${dmgHash}` },
        { id: 102, name: `${dmgName}.sha256`, state: "uploaded", size: 80 },
        { id: 103, name: exeName, state: "uploaded", size: 100, digest: `sha256:${exeHash}` },
        { id: 104, name: `${exeName}.sha256`, state: "uploaded", size: 80 },
      ],
    };
    let generatedNotesCall = null;
    let uploadedBinaryCount = 0;

    const github = {
      rest: {
        git: {
          getRef: async ({ ref }) => {
            assert.equal(ref, `tags/${CARE_TAG_5}`);
            return { data: { object: { sha: INTEGRATION_SHA } } };
          },
        },
        repos: {
          getReleaseByTag: async ({ tag }) => {
            assert.equal(tag, CARE_TAG_5);
            return { data: releaseState };
          },
          listReleases: async () => ({
            data: [
              releaseState,
              {
                id: 40,
                tag_name: CARE_TAG_4,
                draft: false,
                prerelease: true,
              },
              {
                id: 30,
                tag_name: CARE_TAG_3,
                draft: false,
                prerelease: false,
              },
            ],
          }),
          getReleaseAsset: async ({ asset_id }) => ({
            data: asset_id === 102 ? `${dmgHash}  ${dmgName}\n` : `${exeHash} *${exeName}\r\n`,
          }),
          generateReleaseNotes: async (params) => {
            generatedNotesCall = params;
            return { data: { body: "## What's Changed\n* feat: direct nightly promotion" } };
          },
          uploadReleaseAsset: async () => {
            uploadedBinaryCount += 1;
            throw new Error("Should not re-upload binary assets during in-place promotion");
          },
          updateRelease: async (params) => {
            releaseState = { ...releaseState, ...params };
            return { data: releaseState };
          },
        },
      },
    };

    const result = await promote({
      github,
      context: { repo: { owner: "coinine", repo: "t3code-care" }, runId: 99, sha: INTEGRATION_SHA },
      core: { warning: assert.fail, setOutput: () => {} },
      docsDir: tmpDocs,
      meta: {
        mode: "release",
        tag: CARE_TAG_5,
        commitSha: INTEGRATION_SHA,
        requireWindows: "true",
      },
    });

    assert.equal(result.tag, CARE_TAG_5);
    assert.equal(uploadedBinaryCount, 0);
    // Skips unpromoted v0.1.17-care.4 so changelog covers everything since last stable v0.1.17-care.3!
    assert.equal(generatedNotesCall.previous_tag_name, CARE_TAG_3);
    assert.equal(releaseState.prerelease, false);
    assert.equal(releaseState.draft, false);
    assert.equal(releaseState.make_latest, "true");
    assert.equal(releaseState.name, `Care Edition (Unofficial) ${CARE_TAG_5}`);
    assert.match(releaseState.body, /原地转正（零重新编译/);
    assert.match(releaseState.body, /feat: direct nightly promotion/);
    assert.doesNotMatch(releaseState.body, /夜间预发布构建/);
    // Preserves care-nightly-meta so subsequent hourly Nightly crons know this SHA is already built!
    assert.deepEqual(parseNightlyMeta(releaseState.body), {
      customSha: CUSTOM_SHA,
      upstreamSha: UPSTREAM_SHA,
      integrationSha: INTEGRATION_SHA,
      mergedSha: INTEGRATION_SHA,
      upstreamTag: "v0.1.17",
      version: "0.1.17-care.5",
    });

    // Re-running mode=release on an already-promoted release is rejected.
    await assert.rejects(
      promote({
        github,
        context: {
          repo: { owner: "coinine", repo: "t3code-care" },
          runId: 100,
          sha: INTEGRATION_SHA,
        },
        core: { warning: assert.fail, setOutput: () => {} },
        docsDir: tmpDocs,
        meta: {
          mode: "release",
          tag: CARE_TAG_5,
          commitSha: INTEGRATION_SHA,
        },
      }),
      /already a formal release/i,
    );
  } finally {
    fs.rmSync(tmpDocs, { recursive: true, force: true });
  }
});

for (const fail of ["upload", "digest", "rename", "finish", null]) {
  test(
    "asset swap " + (fail ? "restores downloads on " + fail + " failure" : "keeps unrelated files"),
    async () => {
      const original = ["old.dmg", "old.sha256", "other"];
      const assets = new Map(original.map((name, id) => [id, name]));
      let id = 3;
      const api = {
        uploadReleaseAsset: async ({ name, data }) => {
          if (fail === "upload" && id === 4) throw new Error(fail);
          assets.set(id, name);
          return {
            data: {
              id: id++,
              state: "uploaded",
              size: data.length,
              digest:
                fail === "digest"
                  ? "invalid"
                  : "sha256:" + createHash("sha256").update(data).digest("hex"),
            },
          };
        },
        updateReleaseAsset: async ({ asset_id, name }) => {
          if (fail === "rename" && asset_id === 4) throw new Error(fail);
          assert.ok(![...assets.values()].includes(name));
          assets.set(asset_id, name);
        },
        deleteReleaseAsset: async ({ asset_id }) => assets.delete(asset_id),
      };
      const action = replaceAssets({
        api,
        release: { id: 1, assets: original.map((name, id) => ({ name, id })) },
        files: new Map(original.slice(0, 2).map((name) => [name, Buffer.from(name)])),
        run: "run1",
        finish: async () => {
          if (fail === "finish") throw new Error(fail);
        },
        warn: assert.fail,
      });
      if (fail) await assert.rejects(action);
      else await action;
      assert.deepEqual([...assets.values()].sort(), original);
      assert.equal(assets.get(2), "other");
      assert.equal(assets.get(fail ? 0 : 3), original[0]);
    },
  );
}
