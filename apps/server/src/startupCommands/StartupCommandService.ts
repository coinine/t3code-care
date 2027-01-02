// StartupCommandService: manages host-level startup commands configured in ServerSettings (SRP).
// Depends on Effect service abstractions (ServerSettings, ChildProcessSpawner, FileSystem, Path,
// HostProcess, ServerActivation); does not mutate settings, touch SQLite, or handle UI rendering.
import { IsoDateTime, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH,
  MAX_STARTUP_COMMAND_OUTPUT_LINES,
  StartupCommandError,
  type StartupCommand,
  type StartupCommandControlInput,
  type StartupCommandId,
  type StartupCommandOutputLine,
  type StartupCommandOutputStream,
  type StartupCommandRuntimeStatus,
  type StartupCommandsStatusSnapshot,
} from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { loopbackUrlHostForAddress } from "../startupAccess.ts";

const FORCE_KILL_AFTER = Duration.seconds(5);
const OUTPUT_DRAIN_GRACE = Duration.millis(500);
const OUTPUT_NOTIFY_COALESCE = Duration.millis(250);
const STABLE_UPTIME_MS = 30_000;
const RESTART_BACKOFF_BASE_MS = 2_000;
const RESTART_BACKOFF_MAX_MS = 60_000;

export interface StartupCommandServerOrigin {
  readonly host: string;
  readonly port: number;
  readonly origin: string;
}

/** Pure helper: resolves optional user working directory with `~` expansion, falling back to `homeDir`. */
export function resolveStartupCommandCwd(
  rawCwd: string,
  homeDir: string,
  path: Pick<Path.Path, "join" | "resolve">,
): string {
  const trimmed = rawCwd.trim();
  if (trimmed.length === 0) return homeDir;
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return path.resolve(homeDir, trimmed);
}

/** Pure helper: builds cross-platform shell invocation with isolated POSIX process group teardown. */
export function buildStartupShellInvocation(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  commandLine: string,
  cwd: string,
): ChildProcess.Command {
  if (platform === "win32") {
    return ChildProcess.make(commandLine, [], {
      cwd,
      env,
      detached: false,
      shell: windowsSystem32Path(env, "cmd.exe"),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      forceKillAfter: FORCE_KILL_AFTER,
    });
  }
  return ChildProcess.make("/bin/sh", ["-c", commandLine], {
    cwd,
    env,
    // Leading its own process group ensures Scope.close kills child trees (e.g. cloudflared) via -pid.
    detached: true,
    shell: false,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    forceKillAfter: FORCE_KILL_AFTER,
  });
}

/** Pure helper: injects T3 server origin and identity variables into a startup command's environment. */
export function buildStartupCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  context: {
    readonly serverOrigin: StartupCommandServerOrigin;
    readonly baseDir: string;
    readonly command: Pick<StartupCommand, "id" | "name">;
  },
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    T3_SERVER_PORT: String(context.serverOrigin.port),
    T3_SERVER_HOST: context.serverOrigin.host,
    T3_SERVER_ORIGIN: context.serverOrigin.origin,
    T3_BASE_DIR: context.baseDir,
    T3_HOME: context.baseDir,
    T3_STARTUP_COMMAND_ID: context.command.id,
    T3_STARTUP_COMMAND_NAME: context.command.name,
  };
}

/** Pure helper: capped exponential backoff for daemon restarts after repeated failures. */
export function computeRestartBackoffMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(RESTART_BACKOFF_BASE_MS * 2 ** exponent, RESTART_BACKOFF_MAX_MS);
}

/** Pure helper: appends one bounded output line to a command's ring buffer. */
export function appendStartupOutputLine(
  lines: ReadonlyArray<StartupCommandOutputLine>,
  entry: StartupCommandOutputLine,
): ReadonlyArray<StartupCommandOutputLine> {
  const cleaned = entry.text.replace(/\r$/u, "");
  if (cleaned.length === 0) return lines;
  const text =
    cleaned.length > MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH
      ? `${cleaned.slice(0, MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH - 1)}…`
      : cleaned;
  const next = [...lines, { ...entry, text }];
  return next.length > MAX_STARTUP_COMMAND_OUTPUT_LINES
    ? next.slice(next.length - MAX_STARTUP_COMMAND_OUTPUT_LINES)
    : next;
}

function runtimeConfigSignature(command: StartupCommand): string {
  return JSON.stringify({
    command: command.command,
    cwd: command.cwd,
    mode: command.mode,
    restartOnFailure: command.restartOnFailure,
  });
}

function idleStatus(id: StartupCommandId): StartupCommandRuntimeStatus {
  return {
    id,
    phase: "idle",
    pid: null,
    exitCode: null,
    restartCount: NonNegativeInt.make(0),
    startedAt: null,
    exitedAt: null,
    lastError: null,
    recentOutput: [],
  };
}

function formatExitError(exitCode: number | null, mode: StartupCommand["mode"]): string {
  if (exitCode !== null && exitCode !== 0) {
    return `Exited with code ${exitCode}.`;
  }
  return mode === "daemon"
    ? "Process exited unexpectedly."
    : "Process exited without a status code.";
}

interface CommandSlot {
  config: StartupCommand;
  generation: number;
  nextOutputSeq: number;
  scope: Scope.Closeable | null;
  status: StartupCommandRuntimeStatus;
  consecutiveFailures: number;
  manualStop: boolean;
}

export class StartupCommandService extends Context.Service<
  StartupCommandService,
  {
    /** Returns the current live status snapshot for every configured startup command. */
    readonly getStatusSnapshot: Effect.Effect<StartupCommandsStatusSnapshot>;
    /** Streams live status and recent output updates, starting with the current snapshot. */
    readonly subscribeStatus: () => Stream.Stream<StartupCommandsStatusSnapshot>;
    /** Starts, stops, or restarts a configured startup command on demand. */
    readonly control: (
      input: StartupCommandControlInput,
    ) => Effect.Effect<StartupCommandRuntimeStatus, StartupCommandError>;
  }
>()("t3/startupCommands/StartupCommandService") {}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const baseEnv = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
  const serviceScope = yield* Effect.scope;

  const updates = yield* PubSub.sliding<void>(16);
  const slots = new Map<StartupCommandId, CommandSlot>();
  const commandOrder: Array<StartupCommandId> = [];
  const locks = new Map<StartupCommandId, Semaphore.Semaphore>();
  let shuttingDown = false;
  let outputNotifyPending = false;

  const lockFor = (id: StartupCommandId): Semaphore.Semaphore => {
    let lock = locks.get(id);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(id, lock);
    }
    return lock;
  };

  const nowIso = Effect.map(DateTime.now, (now) => IsoDateTime.make(DateTime.formatIso(now)));

  const resolveServerOrigin = (): StartupCommandServerOrigin => {
    if (Option.isSome(httpServer)) {
      const address = httpServer.value.address;
      if (typeof address !== "string" && "port" in address) {
        const host = loopbackUrlHostForAddress(address);
        return { host, port: address.port, origin: `http://${host}:${address.port}` };
      }
    }
    return {
      host: "127.0.0.1",
      port: serverConfig.port,
      origin: `http://127.0.0.1:${serverConfig.port}`,
    };
  };

  const buildSnapshot = (): StartupCommandsStatusSnapshot => ({
    commands: commandOrder.flatMap((id) => {
      const slot = slots.get(id);
      return slot ? [slot.status] : [];
    }),
  });

  const notifyNow = PubSub.publish(updates, undefined).pipe(Effect.asVoid);

  // Coalesce bursty stdout/stderr lines so chatty scripts cannot flood WebSocket subscribers.
  const scheduleOutputNotify = Effect.fnUntraced(function* () {
    if (outputNotifyPending || shuttingDown) return;
    outputNotifyPending = true;
    yield* Effect.sleep(OUTPUT_NOTIFY_COALESCE).pipe(
      Effect.andThen(
        Effect.sync(() => {
          outputNotifyPending = false;
        }),
      ),
      Effect.andThen(notifyNow),
      Effect.forkIn(serviceScope),
    );
  });

  const getOrCreateSlot = (command: StartupCommand): CommandSlot => {
    let slot = slots.get(command.id);
    if (!slot) {
      slot = {
        config: command,
        generation: 0,
        nextOutputSeq: 0,
        scope: null,
        status: idleStatus(command.id),
        consecutiveFailures: 0,
        manualStop: false,
      };
      slots.set(command.id, slot);
    } else {
      slot.config = command;
    }
    return slot;
  };

  const syncOrder = (commands: ReadonlyArray<StartupCommand>) => {
    commandOrder.length = 0;
    for (const command of commands) {
      commandOrder.push(command.id);
      getOrCreateSlot(command);
    }
  };

  const closeSlotScope = Effect.fnUntraced(function* (
    slot: CommandSlot,
    nextPhase: "idle" | "stopped",
    options?: { readonly manualStop?: boolean; readonly removeAfter?: boolean },
  ) {
    slot.generation += 1;
    if (options?.manualStop !== undefined) {
      slot.manualStop = options.manualStop;
    }
    const previousScope = slot.scope;
    slot.scope = null;
    const wasActive =
      slot.status.phase === "starting" ||
      slot.status.phase === "running" ||
      slot.status.phase === "restarting";
    if (!options?.removeAfter) {
      slot.status = {
        ...slot.status,
        phase: nextPhase,
        pid: null,
        ...(wasActive ? { exitedAt: yield* nowIso } : {}),
        ...(nextPhase === "stopped" ? { lastError: null } : {}),
      };
      yield* notifyNow;
    }
    if (previousScope !== null) {
      yield* Scope.close(previousScope, Exit.void).pipe(Effect.ignore);
    }
    if (options?.removeAfter) {
      slots.delete(slot.config.id);
      locks.delete(slot.config.id);
      yield* notifyNow;
    }
  });

  const observeStream = (
    stream: Stream.Stream<Uint8Array, unknown>,
    streamName: StartupCommandOutputStream,
    slot: CommandSlot,
    generation: number,
  ) =>
    stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.gen(function* () {
          if (shuttingDown || slot.generation !== generation) return;
          const timestamp = yield* nowIso;
          const seq = NonNegativeInt.make(slot.nextOutputSeq);
          slot.nextOutputSeq += 1;
          const nextOutput = appendStartupOutputLine(slot.status.recentOutput, {
            seq,
            timestamp,
            stream: streamName,
            text: line,
          });
          if (nextOutput !== slot.status.recentOutput) {
            slot.status = { ...slot.status, recentOutput: nextOutput };
            yield* scheduleOutputNotify();
          }
        }),
      ),
      Effect.ignore,
    );

  // Declared mutually with scheduleRestart so daemon failures can re-enter launchLocked safely.
  let launchLocked: (
    slot: CommandSlot,
    options: {
      readonly operation: StartupCommandControlInput["action"];
      readonly resetRestarts: boolean;
      readonly clearOutput: boolean;
      readonly failOnError: boolean;
    },
  ) => Effect.Effect<StartupCommandRuntimeStatus, StartupCommandError>;

  const scheduleRestart = Effect.fnUntraced(function* (
    slot: CommandSlot,
    expectedGeneration: number,
    delayMs: number,
  ) {
    const waitScope = yield* Scope.make("sequential");
    slot.scope = waitScope;
    yield* Effect.sleep(Duration.millis(delayMs)).pipe(
      Effect.andThen(
        lockFor(slot.config.id).withPermits(1)(
          Effect.gen(function* () {
            if (
              shuttingDown ||
              slot.generation !== expectedGeneration ||
              slot.manualStop ||
              !slot.config.enabled ||
              slot.config.mode !== "daemon" ||
              !slot.config.restartOnFailure
            ) {
              return;
            }
            yield* launchLocked(slot, {
              operation: "restart",
              resetRestarts: false,
              clearOutput: false,
              failOnError: false,
            }).pipe(Effect.ignore);
          }),
        ),
      ),
      Effect.forkIn(waitScope),
    );
  });

  launchLocked = Effect.fnUntraced(function* (slot, options) {
    if (shuttingDown) return slot.status;

    const previousScope = slot.scope;
    slot.generation += 1;
    const generation = slot.generation;
    slot.scope = null;
    slot.manualStop = false;
    if (options.resetRestarts) {
      slot.consecutiveFailures = 0;
    }

    if (previousScope !== null) {
      yield* Scope.close(previousScope, Exit.void).pipe(Effect.ignore);
    }

    const command = slot.config;
    const resolvedCwd = resolveStartupCommandCwd(command.cwd, homeDir, path);
    const cwdInfo = yield* fileSystem.stat(resolvedCwd).pipe(Effect.option);
    if (Option.isNone(cwdInfo) || cwdInfo.value.type !== "Directory") {
      slot.status = {
        ...slot.status,
        phase: "failed",
        pid: null,
        exitCode: null,
        exitedAt: yield* nowIso,
        lastError: "Working directory does not exist.",
        ...(options.clearOutput ? { recentOutput: [] } : {}),
      };
      yield* notifyNow;
      yield* Effect.logWarning("Startup command working directory does not exist", {
        commandId: command.id,
        commandName: command.name,
      });
      if (options.failOnError) {
        return yield* new StartupCommandError({
          commandId: command.id,
          operation: options.operation,
          reason: "invalid_cwd",
        });
      }
      return slot.status;
    }

    slot.status = {
      ...slot.status,
      phase: "starting",
      pid: null,
      exitCode: null,
      lastError: null,
      ...(options.resetRestarts ? { restartCount: NonNegativeInt.make(0) } : {}),
      ...(options.clearOutput ? { recentOutput: [] } : {}),
    };
    yield* notifyNow;

    const runScope = yield* Scope.make("sequential");
    const serverOrigin = resolveServerOrigin();
    const childEnv = buildStartupCommandEnv(baseEnv, {
      serverOrigin,
      baseDir: serverConfig.baseDir,
      command,
    });
    const invocation = buildStartupShellInvocation(
      platform,
      childEnv,
      command.command,
      resolvedCwd,
    );

    const spawned = yield* spawner
      .spawn(invocation)
      .pipe(Effect.provideService(Scope.Scope, runScope), Effect.result);

    if (Result.isFailure(spawned)) {
      yield* Scope.close(runScope, Exit.void).pipe(Effect.ignore);
      slot.status = {
        ...slot.status,
        phase: "failed",
        pid: null,
        exitCode: null,
        exitedAt: yield* nowIso,
        lastError: "Failed to start command.",
      };
      yield* notifyNow;
      yield* Effect.logWarning("Failed to start startup command", {
        commandId: command.id,
        commandName: command.name,
        mode: command.mode,
        cause: spawned.failure,
      });
      if (options.failOnError) {
        return yield* new StartupCommandError({
          commandId: command.id,
          operation: options.operation,
          reason: "spawn_failed",
          cause: spawned.failure,
        });
      }
      return slot.status;
    }

    const child = spawned.success;
    const startedNow = yield* DateTime.now;
    const startedAtMs = DateTime.toEpochMillis(startedNow);
    slot.scope = runScope;
    slot.status = {
      ...slot.status,
      phase: "running",
      pid: Number(child.pid),
      exitCode: null,
      startedAt: IsoDateTime.make(DateTime.formatIso(startedNow)),
      exitedAt: null,
      lastError: null,
    };
    yield* notifyNow;
    yield* Effect.logInfo("Startup command started", {
      commandId: command.id,
      commandName: command.name,
      mode: command.mode,
      pid: Number(child.pid),
    });

    const stdoutFiber = yield* Effect.forkIn(
      observeStream(child.stdout, "stdout", slot, generation),
      runScope,
    );
    const stderrFiber = yield* Effect.forkIn(
      observeStream(child.stderr, "stderr", slot, generation),
      runScope,
    );

    yield* Effect.forkIn(
      Effect.gen(function* () {
        const exitResult = yield* child.exitCode.pipe(Effect.result);
        // Let final stdout/stderr lines flush before marking the command exited.
        yield* Effect.all([Fiber.join(stdoutFiber), Fiber.join(stderrFiber)], {
          concurrency: 2,
          discard: true,
        }).pipe(Effect.timeoutOption(OUTPUT_DRAIN_GRACE), Effect.ignore);

        if (shuttingDown || slot.generation !== generation) return;

        const exitCode = Result.isSuccess(exitResult) ? Number(exitResult.success) : null;
        const exitedNow = yield* DateTime.now;
        const exitedAtMs = DateTime.toEpochMillis(exitedNow);
        const exitedAt = IsoDateTime.make(DateTime.formatIso(exitedNow));
        const uptimeMs = exitedAtMs - startedAtMs;

        yield* Effect.forkIn(
          lockFor(command.id).withPermits(1)(
            Effect.gen(function* () {
              if (shuttingDown || slot.generation !== generation) return;
              const finishedScope = slot.scope;
              slot.scope = null;

              if (command.mode === "oneshot") {
                const succeeded = exitCode === 0;
                slot.status = {
                  ...slot.status,
                  phase: succeeded ? "succeeded" : "failed",
                  pid: null,
                  exitCode,
                  exitedAt,
                  lastError: succeeded ? null : formatExitError(exitCode, "oneshot"),
                };
                yield* notifyNow;
                if (succeeded) {
                  yield* Effect.logInfo("Startup command completed", {
                    commandId: command.id,
                    commandName: command.name,
                    exitCode,
                  });
                } else {
                  yield* Effect.logWarning("Startup command exited with failure", {
                    commandId: command.id,
                    commandName: command.name,
                    exitCode,
                  });
                }
              } else {
                if (uptimeMs >= STABLE_UPTIME_MS) {
                  slot.consecutiveFailures = 0;
                }
                const shouldRestart =
                  slot.config.enabled &&
                  slot.config.mode === "daemon" &&
                  slot.config.restartOnFailure &&
                  !slot.manualStop &&
                  !shuttingDown;

                if (shouldRestart) {
                  slot.consecutiveFailures += 1;
                  const delayMs = computeRestartBackoffMs(slot.consecutiveFailures);
                  slot.status = {
                    ...slot.status,
                    phase: "restarting",
                    pid: null,
                    exitCode,
                    restartCount: NonNegativeInt.make(slot.status.restartCount + 1),
                    exitedAt,
                    lastError: formatExitError(exitCode, "daemon"),
                  };
                  yield* notifyNow;
                  yield* Effect.logWarning("Startup command exited; scheduling restart", {
                    commandId: command.id,
                    commandName: command.name,
                    exitCode,
                    delayMs,
                    restartCount: slot.status.restartCount,
                  });
                  yield* scheduleRestart(slot, generation, delayMs);
                } else {
                  const cleanExit = exitCode === 0;
                  slot.status = {
                    ...slot.status,
                    phase: cleanExit ? "stopped" : "failed",
                    pid: null,
                    exitCode,
                    exitedAt,
                    lastError: cleanExit ? null : formatExitError(exitCode, "daemon"),
                  };
                  yield* notifyNow;
                  yield* Effect.logWarning("Startup command exited", {
                    commandId: command.id,
                    commandName: command.name,
                    exitCode,
                  });
                }
              }

              if (finishedScope !== null) {
                yield* Scope.close(finishedScope, Exit.void).pipe(Effect.ignore);
              }
            }),
          ),
          serviceScope,
        );
      }),
      runScope,
    );

    return slot.status;
  });

  const reconcileCommands = Effect.fn("StartupCommandService.reconcileCommands")(function* (
    commands: ReadonlyArray<StartupCommand>,
    isInitialStartup: boolean,
  ) {
    if (shuttingDown) return;

    const nextIds = new Set(commands.map((command) => command.id));
    const removedIds = [...slots.keys()].filter((id) => !nextIds.has(id));
    const previousSignatures = new Map<
      StartupCommandId,
      { readonly signature: string; readonly enabled: boolean }
    >();
    for (const [id, slot] of slots) {
      previousSignatures.set(id, {
        signature: runtimeConfigSignature(slot.config),
        enabled: slot.config.enabled,
      });
    }

    syncOrder(commands);

    yield* Effect.forEach(
      removedIds,
      (id) =>
        lockFor(id).withPermits(1)(
          Effect.gen(function* () {
            const slot = slots.get(id);
            if (!slot) return;
            yield* closeSlotScope(slot, "stopped", { manualStop: true, removeAfter: true });
          }),
        ),
      { concurrency: "unbounded", discard: true },
    );

    yield* Effect.forEach(
      commands,
      (command) =>
        lockFor(command.id).withPermits(1)(
          Effect.gen(function* () {
            if (shuttingDown) return;
            const slot = getOrCreateSlot(command);
            const previous = previousSignatures.get(command.id);
            const nextSignature = runtimeConfigSignature(command);

            if (!command.enabled) {
              const shouldStop =
                previous === undefined || previous.enabled || previous.signature !== nextSignature;
              if (shouldStop && slot.scope !== null) {
                yield* closeSlotScope(slot, "stopped", { manualStop: true });
              } else {
                yield* notifyNow;
              }
              return;
            }

            if (isInitialStartup) {
              if (slot.scope === null && !slot.manualStop) {
                yield* launchLocked(slot, {
                  operation: "start",
                  resetRestarts: true,
                  clearOutput: true,
                  failOnError: false,
                }).pipe(Effect.ignore);
              }
              return;
            }

            // Reconciling live edits: daemons start/restart immediately when enabled or changed;
            // oneshot commands avoid unexpected re-runs on edits (use Start to run manually).
            if (command.mode === "daemon") {
              const newlyEnabled = previous === undefined || !previous.enabled;
              const configChanged = previous !== undefined && previous.signature !== nextSignature;
              if (newlyEnabled || configChanged) {
                yield* launchLocked(slot, {
                  operation: configChanged ? "restart" : "start",
                  resetRestarts: true,
                  clearOutput: configChanged,
                  failOnError: false,
                }).pipe(Effect.ignore);
                return;
              }
            } else if (previous !== undefined && previous.signature !== nextSignature) {
              if (slot.scope !== null) {
                yield* closeSlotScope(slot, "stopped", { manualStop: true });
              }
            }

            yield* notifyNow;
          }),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      shuttingDown = true;
      const activeSlots = [...slots.values()];
      yield* Effect.forEach(
        activeSlots,
        (slot) => closeSlotScope(slot, "stopped", { manualStop: true }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.ignore),
  );

  // Start after server activation so the HTTP listener is bound before tunnels/scripts connect.
  yield* forkParked(
    Effect.gen(function* () {
      const changes = yield* serverSettings.subscribeChanges;
      const initial = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (initial !== null) {
        yield* reconcileCommands(initial.startupCommands, true);
      }
      yield* changes.pipe(
        Stream.runForEach((settings) => reconcileCommands(settings.startupCommands, false)),
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Startup command watcher stopped unexpectedly", { cause }),
      ),
    ),
  );

  const getStatusSnapshot = Effect.sync(buildSnapshot);

  const subscribeStatus: StartupCommandService["Service"]["subscribeStatus"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(updates);
        return Stream.concat(
          Stream.fromEffect(getStatusSnapshot),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => getStatusSnapshot)),
        );
      }),
    );

  const control: StartupCommandService["Service"]["control"] = Effect.fn(
    "StartupCommandService.control",
  )(function* ({ id, action }) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new StartupCommandError({
            commandId: id,
            operation: action,
            reason: "unavailable",
            cause,
          }),
      ),
    );
    const configured = settings.startupCommands.find((entry) => entry.id === id);
    if (!configured) {
      return yield* new StartupCommandError({
        commandId: id,
        operation: action,
        reason: "not_found",
      });
    }

    return yield* lockFor(id).withPermits(1)(
      Effect.gen(function* () {
        syncOrder(settings.startupCommands);
        const slot = getOrCreateSlot(configured);

        if (action === "stop") {
          yield* closeSlotScope(slot, "stopped", { manualStop: true });
          return slot.status;
        }

        if (action === "start" && slot.status.phase === "running" && slot.scope !== null) {
          return slot.status;
        }

        return yield* launchLocked(slot, {
          operation: action,
          resetRestarts: true,
          clearOutput: true,
          failOnError: true,
        });
      }),
    );
  });

  return StartupCommandService.of({
    getStatusSnapshot,
    subscribeStatus,
    control,
  });
});

export const layer = Layer.effect(StartupCommandService, make);
