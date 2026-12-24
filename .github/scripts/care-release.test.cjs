const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  plan,
  publish,
  releasePlan,
  nextCareReleaseTag,
  replaceAssets,
  verifyChecksum,
} = require("./care-release.cjs");

const CUSTOM_SHA = "a".repeat(40);
const UPSTREAM_SHA = "b".repeat(40);
const INTEGRATION_SHA = "c".repeat(40);
const NIGHTLY_TAG = "v0.1.17-nightly.20261222.5";
const CARE_TAG = "v0.1.17-care.1";

test("verifies macOS and Git Bash checksum formats against the exact installer", () => {
  const data = Buffer.from("installer");
  const hash = createHash("sha256").update(data).digest("hex");
  verifyChecksum("app.dmg", data, hash + "  app.dmg\n");
  verifyChecksum("app.exe", data, hash + " *app.exe\r\n");
  assert.throws(() => verifyChecksum("app.exe", data, hash + " *other.exe"));
  assert.throws(() => verifyChecksum("app.exe", data, "0".repeat(64) + " *app.exe"));
});

test("computes sequential Care release tags per upstream version", () => {
  assert.equal(nextCareReleaseTag("0.1.17", []), "v0.1.17-care.1");
  assert.equal(
    nextCareReleaseTag("0.1.17", ["v0.1.16-care.5", "v0.1.17-care.1", "v0.1.17-care.3"]),
    "v0.1.17-care.4",
  );
  assert.throws(() => nextCareReleaseTag("v0.1.17", []));
});

test("plans tag pushes and Nightly-to-Release manual promotions", () => {
  assert.equal(
    releasePlan({ eventName: "push", ref: "refs/heads/custom", payload: {} }).mode,
    "check",
  );
  assert.deepEqual(
    releasePlan({
      eventName: "push",
      ref: `refs/tags/${CARE_TAG}`,
      payload: { created: true },
    }),
    { mode: "release", tag: CARE_TAG, version: "0.1.17", source: "tag", buildWindows: true },
  );
  assert.deepEqual(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "release", nightly_tag: "", release_tag: "" } },
    }),
    {
      mode: "release",
      source: "nightly",
      buildWindows: true,
      nightlyTag: undefined,
      tag: undefined,
      version: undefined,
    },
  );
  assert.equal(
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "release", build_windows: "false" } },
    }).buildWindows,
    false,
  );
  assert.throws(() =>
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "update", release_tag: "" } },
    }),
  );
  assert.throws(() =>
    releasePlan({
      eventName: "workflow_dispatch",
      ref: "refs/heads/custom",
      payload: { inputs: { mode: "release", nightly_tag: "bad-tag" } },
    }),
  );
});

test("plan resolves latest published Nightly, checks ancestry, and picks next stable Care tag", async () => {
  const outputs = {};
  const github = {
    rest: {
      repos: {
        listReleases: async () => ({
          data: [
            {
              tag_name: "v0.1.17-nightly.20261221.3",
              draft: false,
              prerelease: true,
              body: `<!-- care-nightly-meta custom=${CUSTOM_SHA} upstream=${UPSTREAM_SHA} integration=${INTEGRATION_SHA} release=v0.1.17 -->`,
            },
            {
              tag_name: NIGHTLY_TAG,
              draft: false,
              prerelease: true,
              body: `<!-- care-nightly-meta custom=${CUSTOM_SHA} upstream=${UPSTREAM_SHA} integration=${INTEGRATION_SHA} release=v0.1.17 -->`,
            },
          ],
        }),
        listTags: async () => ({ data: [{ name: "v0.1.16-care.5" }] }),
        getCommit: async ({ ref }) => {
          assert.equal(ref, NIGHTLY_TAG);
          return { data: { sha: INTEGRATION_SHA } };
        },
        compareCommitsWithBasehead: async () => ({ data: { status: "ahead" } }),
        getReleaseByTag: async () => {
          throw Object.assign(new Error("not found"), { status: 404 });
        },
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
  assert.equal(result.tag, CARE_TAG);
  assert.equal(result.version, "0.1.17");
  assert.equal(result.commit_sha, INTEGRATION_SHA);
  assert.equal(result.promoted_from, NIGHTLY_TAG);
  assert.equal(outputs.tag, CARE_TAG);
  assert.equal(outputs.commit_sha, INTEGRATION_SHA);
});

test("publish creates stable release tag and publishes macOS ARM64 release from promoted Nightly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "care-release-test-"));
  try {
    const dmgName = "T3-Code-Care-0.1.17-care.1-arm64.dmg";
    const dmg = Buffer.from("stable-mac-dmg");
    const dmgHash = createHash("sha256").update(dmg).digest("hex");
    fs.writeFileSync(path.join(tmpDir, dmgName), dmg);
    fs.writeFileSync(path.join(tmpDir, `${dmgName}.sha256`), `${dmgHash}  ${dmgName}\n`);

    const createdRefs = [];
    const assets = new Map();
    let nextId = 100;
    let publishedRelease = null;
    let releaseObj = null;

    const github = {
      rest: {
        git: {
          getRef: async () => {
            throw Object.assign(new Error("not found"), { status: 404 });
          },
          createRef: async (params) => {
            createdRefs.push(params);
          },
        },
        repos: {
          getReleaseByTag: async () => {
            if (!releaseObj) throw Object.assign(new Error("not found"), { status: 404 });
            return {
              data: {
                ...releaseObj,
                assets: [...assets.entries()].map(([id, name]) => ({ id, name })),
              },
            };
          },
          getRelease: async () => ({
            data: {
              ...releaseObj,
              assets: [...assets.entries()].map(([id, name]) => ({ id, name })),
            },
          }),
          createRelease: async (params) => {
            releaseObj = { id: 55, assets: [], body: "Auto notes", ...params };
            return { data: releaseObj };
          },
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
            Object.assign(releaseObj, params);
            publishedRelease = params;
            return { data: releaseObj };
          },
        },
      },
    };

    const result = await publish({
      github,
      context: { repo: { owner: "coinine", repo: "t3code-care" }, runId: 99, sha: INTEGRATION_SHA },
      core: { warning: assert.fail, setOutput: () => {} },
      assetsDir: tmpDir,
      meta: {
        mode: "release",
        tag: CARE_TAG,
        commitSha: INTEGRATION_SHA,
        promotedFrom: NIGHTLY_TAG,
        upstreamTag: "v0.1.17",
        upstreamSha: UPSTREAM_SHA,
        customSha: CUSTOM_SHA,
      },
    });

    assert.equal(result.tag, CARE_TAG);
    assert.equal(createdRefs.length, 1);
    assert.equal(createdRefs[0].ref, `refs/tags/${CARE_TAG}`);
    assert.equal(createdRefs[0].sha, INTEGRATION_SHA);
    assert.equal(publishedRelease.draft, false);
    assert.equal(publishedRelease.prerelease, false);
    assert.equal(publishedRelease.make_latest, "true");
    assert.match(publishedRelease.body, new RegExp(NIGHTLY_TAG));
    assert.deepEqual([...assets.values()].sort(), [dmgName, `${dmgName}.sha256`]);

    await assert.rejects(
      publish({
        github,
        context: {
          repo: { owner: "coinine", repo: "t3code-care" },
          runId: 100,
          sha: INTEGRATION_SHA,
        },
        core: { warning: assert.fail, setOutput: () => {} },
        assetsDir: tmpDir,
        meta: {
          mode: "update",
          tag: CARE_TAG,
          commitSha: INTEGRATION_SHA,
          requireWindows: "true",
        },
      }),
      /Missing required release asset: .*x64\.exe/,
    );

    const exeName = "T3-Code-Care-0.1.17-care.1-x64.exe";
    const exe = Buffer.from("stable-win-exe");
    const exeHash = createHash("sha256").update(exe).digest("hex");
    fs.writeFileSync(path.join(tmpDir, exeName), exe);
    fs.writeFileSync(path.join(tmpDir, `${exeName}.sha256`), `${exeHash} *${exeName}\r\n`);

    await publish({
      github,
      context: {
        repo: { owner: "coinine", repo: "t3code-care" },
        runId: 101,
        sha: INTEGRATION_SHA,
      },
      core: { warning: assert.fail, setOutput: () => {} },
      assetsDir: tmpDir,
      meta: {
        mode: "update",
        tag: CARE_TAG,
        commitSha: INTEGRATION_SHA,
        promotedFrom: NIGHTLY_TAG,
        upstreamTag: "v0.1.17",
        upstreamSha: UPSTREAM_SHA,
        customSha: CUSTOM_SHA,
        requireWindows: "true",
      },
    });
    assert.match(publishedRelease.body, /Windows x64 版未签名/);
    assert.deepEqual(
      [...assets.values()].sort(),
      [dmgName, `${dmgName}.sha256`, exeName, `${exeName}.sha256`].sort(),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
