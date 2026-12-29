import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it("counts porcelain v1 -z entries including renames, copies, and truncation", () => {
    assert.strictEqual(GitWorkflowService.countPorcelainV1ZEntries(""), 0);
    assert.strictEqual(
      GitWorkflowService.countPorcelainV1ZEntries(" M a.ts\0A  src/中文 文件.ts\0?? new.txt\0"),
      3,
    );
    assert.strictEqual(
      GitWorkflowService.countPorcelainV1ZEntries(
        "R  renamed.ts\0original.ts\0C  copied.ts\0source.ts\0 M dirty.ts\0",
      ),
      3,
    );
    assert.strictEqual(
      GitWorkflowService.countPorcelainV1ZEntries(" M one.ts\0 M two.ts\0\n\n[truncated]", true),
      2,
    );
  });

  it.effect(
    "reads batched working tree counts for clean, dirty, non-git, and missing folders",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workflow = yield* GitWorkflowService.GitWorkflowService;
        const driver = yield* GitVcsDriver.GitVcsDriver;

        const cleanRepo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wt-clean-" });
        const dirtyRepo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wt-dirty-" });
        const nonGitDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-wt-plain-" });
        const missingDir = path.join(nonGitDir, "does-not-exist");

        for (const cwd of [cleanRepo, dirtyRepo]) {
          yield* driver.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
          yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.log\n");
          yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "hello\n");
          yield* fileSystem.writeFileString(path.join(cwd, "rename-me.txt"), "move\n");
          yield* driver.execute({ operation: "test.add", cwd, args: ["add", "."] });
          yield* driver.execute({
            operation: "test.commit",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"],
          });
        }

        // 1 modified + 1 staged rename + 1 untracked; ignored file must not count.
        yield* fileSystem.writeFileString(path.join(dirtyRepo, "tracked.txt"), "changed\n");
        yield* driver.execute({
          operation: "test.mv",
          cwd: dirtyRepo,
          args: ["mv", "rename-me.txt", "renamed.txt"],
        });
        yield* fileSystem.writeFileString(path.join(dirtyRepo, "untracked.txt"), "new\n");
        yield* fileSystem.writeFileString(path.join(dirtyRepo, "ignored.log"), "skip\n");

        const result = yield* workflow.workingTreeCounts({
          cwds: [cleanRepo, dirtyRepo, dirtyRepo, nonGitDir, missingDir],
        });
        assert.deepEqual(result.entries, [
          { cwd: cleanRepo, isRepo: true, changedFileCount: 0 },
          { cwd: dirtyRepo, isRepo: true, changedFileCount: 3 },
          { cwd: nonGitDir, isRepo: false, changedFileCount: 0 },
          { cwd: missingDir, isRepo: false, changedFileCount: 0 },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          GitWorkflowService.layerGitOnly.pipe(
            Layer.provide(VcsDriverRegistry.layer),
            Layer.provideMerge(GitVcsDriver.layer),
            Layer.provideMerge(VcsProcess.layer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-wt-counts-" }).pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
