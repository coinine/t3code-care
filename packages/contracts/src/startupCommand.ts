import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

export const MAX_STARTUP_COMMANDS = 20;
export const MAX_STARTUP_COMMAND_NAME_LENGTH = 120;
export const MAX_STARTUP_COMMAND_LINE_LENGTH = 4096;
export const MAX_STARTUP_COMMAND_CWD_LENGTH = 1024;
export const MAX_STARTUP_COMMAND_OUTPUT_LINES = 60;
export const MAX_STARTUP_COMMAND_OUTPUT_LINE_LENGTH = 500;

export const StartupCommandId = TrimmedNonEmptyString.check(Schema.isMaxLength(128)).pipe(
  Schema.brand("StartupCommandId"),
);
export type StartupCommandId = typeof StartupCommandId.Type;

export const StartupCommandMode = Schema.Literals(["daemon", "oneshot"]);
export type StartupCommandMode = typeof StartupCommandMode.Type;

/**
 * Host-level shell command managed alongside the T3 Code server lifecycle.
 * `daemon` commands stay running and can auto-restart; `oneshot` commands run once per startup.
 */
export const StartupCommand = Schema.Struct({
  id: StartupCommandId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_STARTUP_COMMAND_NAME_LENGTH)),
  command: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_STARTUP_COMMAND_LINE_LENGTH)),
  cwd: TrimmedString.check(Schema.isMaxLength(MAX_STARTUP_COMMAND_CWD_LENGTH)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  mode: StartupCommandMode.pipe(Schema.withDecodingDefault(Effect.succeed("daemon" as const))),
  restartOnFailure: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type StartupCommand = typeof StartupCommand.Type;

export const StartupCommands = Schema.Array(StartupCommand).check(
  Schema.isMaxLength(MAX_STARTUP_COMMANDS),
);
export type StartupCommands = typeof StartupCommands.Type;

export const StartupCommandPhase = Schema.Literals([
  "idle",
  "starting",
  "running",
  "restarting",
  "succeeded",
  "stopped",
  "failed",
]);
export type StartupCommandPhase = typeof StartupCommandPhase.Type;

export const StartupCommandOutputStream = Schema.Literals(["stdout", "stderr"]);
export type StartupCommandOutputStream = typeof StartupCommandOutputStream.Type;

export const StartupCommandOutputLine = Schema.Struct({
  seq: NonNegativeInt,
  timestamp: IsoDateTime,
  stream: StartupCommandOutputStream,
  text: Schema.String,
});
export type StartupCommandOutputLine = typeof StartupCommandOutputLine.Type;

export const StartupCommandRuntimeStatus = Schema.Struct({
  id: StartupCommandId,
  phase: StartupCommandPhase,
  pid: Schema.NullOr(Schema.Int),
  exitCode: Schema.NullOr(Schema.Int),
  restartCount: NonNegativeInt,
  startedAt: Schema.NullOr(IsoDateTime),
  exitedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  recentOutput: Schema.Array(StartupCommandOutputLine),
});
export type StartupCommandRuntimeStatus = typeof StartupCommandRuntimeStatus.Type;

export const StartupCommandsStatusSnapshot = Schema.Struct({
  commands: Schema.Array(StartupCommandRuntimeStatus),
});
export type StartupCommandsStatusSnapshot = typeof StartupCommandsStatusSnapshot.Type;

export const StartupCommandAction = Schema.Literals(["start", "stop", "restart"]);
export type StartupCommandAction = typeof StartupCommandAction.Type;

export const StartupCommandControlInput = Schema.Struct({
  id: StartupCommandId,
  action: StartupCommandAction,
});
export type StartupCommandControlInput = typeof StartupCommandControlInput.Type;

export const StartupCommandErrorReason = Schema.Literals([
  "not_found",
  "invalid_cwd",
  "spawn_failed",
  "unavailable",
]);
export type StartupCommandErrorReason = typeof StartupCommandErrorReason.Type;

export class StartupCommandError extends Schema.TaggedError<StartupCommandError>()(
  "StartupCommandError",
  {
    commandId: Schema.String,
    operation: StartupCommandAction,
    reason: StartupCommandErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not_found":
        return `Startup command '${this.commandId}' was not found.`;
      case "invalid_cwd":
        return `Startup command '${this.commandId}' has an invalid working directory.`;
      case "unavailable":
        return "Startup command service is unavailable on this server.";
      case "spawn_failed":
        return `Startup command '${this.commandId}' failed during ${this.operation}.`;
    }
  }
}
