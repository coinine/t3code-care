import { it, describe, expect } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthSettingsWriteScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SERVER_SETTINGS,
  MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH,
  MAX_STARTUP_COMMAND_OUTPUT_LINES,
  StartupCommandId,
  requiredScopesForServerSettingsPatch,
  type ServerSettings,
  type StartupCommand,
  type StartupCommandOutputLine,
  type StartupCommandRuntimeStatus,
} from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "../config.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as StartupCommandService from "./StartupCommandService.ts";

const makeCommand = (
  overrides: Partial<StartupCommand> & {
    readonly id: string;
    readonly name: string;
    readonly command: string;
  },
): StartupCommand => ({
  id: StartupCommandId.make(overrides.id),
  name: overrides.name,
  command: overrides.command,
  cwd: overrides.cwd ?? "",
  enabled: overrides.enabled ?? true,
  mode: overrides.mode ?? "daemon",
  restartOnFailure: overrides.restartOnFailure ?? true,
});

const makeSettingsStub = (initialCommands: ReadonlyArray<StartupCommand>) =>
  Effect.gen(function* () {
    const ref = yield* Ref.make<ServerSettings>({
      ...DEFAULT_SERVER_SETTINGS,
      startupCommands: [...initialCommands],
    });
    const changes = yield* PubSub.unbounded<ServerSettings>();

    const setCommands = (nextCommands: ReadonlyArray<StartupCommand>) =>
      Effect.gen(function* () {
        const updated = yield* Ref.updateAndGet(ref, (current) => ({
          ...current,
          startupCommands: [...nextCommands],
        }));
        yield* PubSub.publish(changes, updated);
      });

    const service: ServerSettingsService.ServerSettingsService["Service"] = {
      start: Effect.void,
      getSettings: Ref.get(ref),
      updateSettings: () => Effect.die("unused in test"),
      updateProviderInstance: () => Effect.die("unused in test"),
      resolveSecret: () => Effect.undefined,
      subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
      streamChanges: Stream.fromPubSub(changes),
    } as unknown as ServerSettingsService.ServerSettingsService["Service"];

    return {
      layer: Layer.succeed(ServerSettingsService.ServerSettingsService, service),
      setCommands,
    };
  });

const waitForStatus = (
  service: StartupCommandService.StartupCommandService["Service"],
  id: StartupCommandId,
  predicate: (status: StartupCommandRuntimeStatus | undefined) => boolean,
) =>
  service.subscribeStatus().pipe(
    Stream.map((snapshot) => snapshot.commands.find((entry) => entry.id === id)),
    Stream.filter(predicate),
    Stream.runHead,
    Effect.timeoutOption("10 seconds"),
    Effect.map(Option.flatten),
  );

describe("StartupCommandService pure helpers", () => {
  it("resolves working directory with ~ expansion and home fallback", () => {
    const fakePath = {
      join: (...parts: string[]) => parts.join("/"),
      resolve: (...parts: string[]) => parts.join("/"),
    };
    expect(StartupCommandService.resolveStartupCommandCwd("", "/Users/alice", fakePath)).toBe(
      "/Users/alice",
    );
    expect(StartupCommandService.resolveStartupCommandCwd("~", "/Users/alice", fakePath)).toBe(
      "/Users/alice",
    );
    expect(
      StartupCommandService.resolveStartupCommandCwd("~/projects/t3", "/Users/alice", fakePath),
    ).toBe("/Users/alice/projects/t3");
  });

  it("builds isolated POSIX process-group and Windows cmd.exe invocations", () => {
    const posix = StartupCommandService.buildStartupShellInvocation(
      "darwin",
      { PATH: "/usr/bin" },
      "echo hi",
      "/Users/alice",
    );
    expect(posix._tag).toBe("StandardCommand");
    if (posix._tag === "StandardCommand") {
      expect(posix.command).toBe("/bin/sh");
      expect(posix.args).toEqual(["-c", "echo hi"]);
      expect(posix.options.detached).toBe(true);
      expect(posix.options.shell).toBe(false);
    }

    const win = StartupCommandService.buildStartupShellInvocation(
      "win32",
      { SystemRoot: "C:\\Windows" },
      "echo hi",
      "C:\\Users\\alice",
    );
    expect(win._tag).toBe("StandardCommand");
    if (win._tag === "StandardCommand") {
      expect(win.command).toBe("echo hi");
      expect(win.args).toEqual([]);
      expect(win.options.detached).toBe(false);
      expect(String(win.options.shell).toLowerCase()).toContain("cmd.exe");
    }
  });

  it("injects T3 server origin and command metadata into environment", () => {
    const env = StartupCommandService.buildStartupCommandEnv(
      { PATH: "/usr/bin" },
      {
        serverOrigin: { host: "127.0.0.1", port: 3773, origin: "http://127.0.0.1:3773" },
        baseDir: "/Users/alice/.t3",
        command: { id: StartupCommandId.make("cf-tunnel"), name: "Cloudflare Tunnel" },
      },
    );
    expect(env.T3_SERVER_PORT).toBe("3773");
    expect(env.T3_SERVER_HOST).toBe("127.0.0.1");
    expect(env.T3_SERVER_ORIGIN).toBe("http://127.0.0.1:3773");
    expect(env.T3_BASE_DIR).toBe("/Users/alice/.t3");
    expect(env.T3_STARTUP_COMMAND_ID).toBe("cf-tunnel");
    expect(env.T3_STARTUP_COMMAND_NAME).toBe("Cloudflare Tunnel");
  });

  it("caps daemon restart backoff and bounds output ring buffer", () => {
    expect(StartupCommandService.computeRestartBackoffMs(1)).toBe(2_000);
    expect(StartupCommandService.computeRestartBackoffMs(2)).toBe(4_000);
    expect(StartupCommandService.computeRestartBackoffMs(3)).toBe(8_000);
    expect(StartupCommandService.computeRestartBackoffMs(10)).toBe(60_000);

    let lines: ReadonlyArray<StartupCommandOutputLine> = [];
    const ts = IsoDateTime.make("2027-01-01T00:00:00.000Z");
    for (let i = 0; i < MAX_STARTUP_COMMAND_OUTPUT_LINES + 10; i += 1) {
      lines = StartupCommandService.appendStartupOutputLine(lines, {
        seq: NonNegativeInt.make(i),
        timestamp: ts,
        stream: "stdout",
        text: `line-${i}\r`,
      });
    }
    expect(lines.length).toBe(MAX_STARTUP_COMMAND_OUTPUT_LINES);
    expect(lines[0]?.text).toBe("line-10");
    expect(lines.at(-1)?.text).toBe(`line-${MAX_STARTUP_COMMAND_OUTPUT_LINES + 9}`);

    const longLines = StartupCommandService.appendStartupOutputLine([], {
      seq: NonNegativeInt.make(0),
      timestamp: ts,
      stream: "stderr",
      text: "x".repeat(MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH + 50),
    });
    expect(longLines[0]?.text.length).toBe(MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH);
    expect(longLines[0]?.text.endsWith("…")).toBe(true);
  });

  it("requires settings:write and terminal:operate scopes to modify startupCommands", () => {
    const scopes = requiredScopesForServerSettingsPatch({
      startupCommands: [],
    });
    expect(scopes).toContain(AuthSettingsWriteScope);
    expect(scopes).toContain(AuthTerminalOperateScope);
  });
});

describe("StartupCommandService lifecycle", () => {
  it.live("runs enabled oneshot commands after activation and captures env + output", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-oneshot-" });
      const activation = yield* Deferred.make<void>();
      const cmdId = StartupCommandId.make("oneshot-env");
      const stub = yield* makeSettingsStub([
        makeCommand({
          id: cmdId,
          name: "Print Origin",
          command: 'echo "origin=$T3_SERVER_ORIGIN port=$T3_SERVER_PORT" && echo "errline" >&2',
          cwd: tempDir,
          mode: "oneshot",
          restartOnFailure: false,
        }),
      ]);

      const serviceScope = yield* Scope.make();
      const env = yield* Layer.buildWithScope(
        StartupCommandService.layer.pipe(
          Layer.provide(stub.layer),
          Layer.provide(ServerConfig.layerTest(tempDir, tempDir)),
          Layer.provide(
            Layer.succeed(HttpServer.HttpServer, {
              address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 4321),
            } as unknown as HttpServer.HttpServer["Service"]),
          ),
          Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activation))),
          Layer.provide(NodeServices.layer),
        ),
        serviceScope,
      );
      const service = env.mapUnsafe.get(
        StartupCommandService.StartupCommandService.key,
      ) as StartupCommandService.StartupCommandService["Service"];

      // Before activation, nothing has started yet.
      expect((yield* service.getStatusSnapshot).commands).toEqual([]);

      yield* Deferred.succeed(activation, undefined);

      const finalStatus = yield* waitForStatus(
        service,
        cmdId,
        (status) => status?.phase === "succeeded",
      );
      expect(finalStatus._tag).toBe("Some");
      if (finalStatus._tag === "Some" && finalStatus.value) {
        expect(finalStatus.value.exitCode).toBe(0);
        const lines = finalStatus.value.recentOutput.map((line) => `${line.stream}:${line.text}`);
        expect(lines).toContain("stdout:origin=http://127.0.0.1:4321 port=4321");
        expect(lines).toContain("stderr:errline");
      }

      yield* Scope.close(serviceScope, Exit.void);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "manages daemon start/stop/reconcile/rename without spurious restart and kills process group",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-daemon-" });
        const pidFile = path.join(tempDir, "child.pid");
        const cmdId = StartupCommandId.make("daemon-sleep");
        const initialCommand = makeCommand({
          id: cmdId,
          name: "Tunnel Mock",
          command: `sleep 60 & echo $! > "${pidFile}"; echo "ready"; wait`,
          cwd: tempDir,
          mode: "daemon",
          restartOnFailure: false,
        });
        const stub = yield* makeSettingsStub([initialCommand]);

        const serviceScope = yield* Scope.make();
        const env = yield* Layer.buildWithScope(
          StartupCommandService.layer.pipe(
            Layer.provide(stub.layer),
            Layer.provide(ServerConfig.layerTest(tempDir, tempDir)),
            Layer.provide(Layer.succeed(ServerActivation, Effect.void)),
            Layer.provide(NodeServices.layer),
          ),
          serviceScope,
        );
        const service = env.mapUnsafe.get(
          StartupCommandService.StartupCommandService.key,
        ) as StartupCommandService.StartupCommandService["Service"];

        const running = yield* waitForStatus(
          service,
          cmdId,
          (status) =>
            status?.phase === "running" &&
            status.recentOutput.some((line) => line.text.includes("ready")),
        );
        expect(running._tag).toBe("Some");
        const firstPid = running._tag === "Some" ? running.value?.pid : null;
        expect(typeof firstPid).toBe("number");

        // Renaming the command should NOT restart the running daemon; wait for subscription to attach before updating settings.
        const subscribed = yield* Deferred.make<void>();
        const nextUpdate = yield* Effect.forkChild(
          service.subscribeStatus().pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.drop(1),
            Stream.runHead,
          ),
        );
        yield* Deferred.await(subscribed);
        yield* stub.setCommands([{ ...initialCommand, name: "Tunnel Mock Renamed" }]);
        yield* Fiber.await(nextUpdate).pipe(Effect.timeoutOption("5 seconds"));
        const afterRename = (yield* service.getStatusSnapshot).commands.find(
          (entry) => entry.id === cmdId,
        );
        expect(afterRename?.pid).toBe(firstPid);

        // Read grandchild PID written by the shell script.
        const childPidRaw = (yield* fs.readFileString(pidFile)).trim();
        const childPid = Number.parseInt(childPidRaw, 10);
        expect(Number.isInteger(childPid)).toBe(true);

        // Manual stop awaits Scope.close, which tears down the entire POSIX process group.
        const stopped = yield* service.control({ id: cmdId, action: "stop" });
        expect(stopped.phase).toBe("stopped");
        expect(stopped.pid).toBeNull();

        const grandchildAlive = yield* Effect.sync(() => {
          try {
            process.kill(childPid, 0);
            return true;
          } catch {
            return false;
          }
        });
        expect(grandchildAlive).toBe(false);

        // Disabling / re-enabling starts the daemon again, and closing serviceScope stops it.
        yield* stub.setCommands([{ ...initialCommand, enabled: false }]);
        yield* stub.setCommands([{ ...initialCommand, enabled: true }]);
        const restarted = yield* waitForStatus(
          service,
          cmdId,
          (status) => status?.phase === "running" && status.pid !== null,
        );
        expect(restarted._tag).toBe("Some");

        yield* Scope.close(serviceScope, Exit.void);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("reports invalid_cwd error on manual control and not_found for unknown id", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-errors-" });
      const badId = StartupCommandId.make("bad-cwd");
      const stub = yield* makeSettingsStub([
        makeCommand({
          id: badId,
          name: "Bad Cwd",
          command: "echo hi",
          cwd: `${tempDir}/definitely-missing-dir`,
          enabled: false,
          mode: "oneshot",
          restartOnFailure: false,
        }),
      ]);

      const serviceScope = yield* Scope.make();
      const env = yield* Layer.buildWithScope(
        StartupCommandService.layer.pipe(
          Layer.provide(stub.layer),
          Layer.provide(ServerConfig.layerTest(tempDir, tempDir)),
          Layer.provide(Layer.succeed(ServerActivation, Effect.void)),
          Layer.provide(NodeServices.layer),
        ),
        serviceScope,
      );
      const service = env.mapUnsafe.get(
        StartupCommandService.StartupCommandService.key,
      ) as StartupCommandService.StartupCommandService["Service"];

      const missingErr = yield* service
        .control({ id: StartupCommandId.make("nope"), action: "start" })
        .pipe(Effect.flip);
      expect(missingErr.reason).toBe("not_found");

      const cwdErr = yield* service.control({ id: badId, action: "start" }).pipe(Effect.flip);
      expect(cwdErr.reason).toBe("invalid_cwd");

      yield* Scope.close(serviceScope, Exit.void);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("auto-restarts a daemon with restartOnFailure enabled after an unexpected exit", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-restart-" });
      const markerFile = path.join(tempDir, "started-once");
      const cmdId = StartupCommandId.make("flaky-daemon");
      const stub = yield* makeSettingsStub([
        makeCommand({
          id: cmdId,
          name: "Flaky Tunnel",
          command: `if [ ! -f "${markerFile}" ]; then touch "${markerFile}"; echo "boom" >&2; exit 1; fi; echo "recovered"; sleep 30`,
          cwd: tempDir,
          mode: "daemon",
          restartOnFailure: true,
        }),
      ]);

      const serviceScope = yield* Scope.make();
      const env = yield* Layer.buildWithScope(
        StartupCommandService.layer.pipe(
          Layer.provide(stub.layer),
          Layer.provide(ServerConfig.layerTest(tempDir, tempDir)),
          Layer.provide(Layer.succeed(ServerActivation, Effect.void)),
          Layer.provide(NodeServices.layer),
        ),
        serviceScope,
      );
      const service = env.mapUnsafe.get(
        StartupCommandService.StartupCommandService.key,
      ) as StartupCommandService.StartupCommandService["Service"];

      const recovered = yield* waitForStatus(
        service,
        cmdId,
        (status) =>
          status?.phase === "running" &&
          status.restartCount >= 1 &&
          status.recentOutput.some((line) => line.text.includes("recovered")),
      );
      expect(recovered._tag).toBe("Some");
      if (recovered._tag === "Some" && recovered.value) {
        expect(recovered.value.restartCount).toBe(1);
      }

      yield* Scope.close(serviceScope, Exit.void);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
