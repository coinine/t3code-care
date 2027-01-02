// startupCommands (client-runtime): shared non-rendering logic for host startup commands (SRP/DRY).
// Consumed by web, desktop, apps/mobile, and apps/mobile-nitro; contains no React or platform UI code.
import {
  MAX_STARTUP_COMMAND_CWD_LENGTH,
  MAX_STARTUP_COMMAND_LINE_LENGTH,
  MAX_STARTUP_COMMAND_NAME_LENGTH,
  MAX_STARTUP_COMMANDS,
  StartupCommandId,
  type StartupCommand,
  type StartupCommandMode,
  type StartupCommandPhase,
  type StartupCommandRuntimeStatus,
  type StartupCommandsStatusSnapshot,
} from "@t3tools/contracts/settings";

export interface StartupCommandDraft {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly enabled: boolean;
  readonly mode: StartupCommandMode;
  readonly restartOnFailure: boolean;
}

export const EMPTY_STARTUP_COMMAND_DRAFT: StartupCommandDraft = {
  name: "",
  command: "",
  cwd: "",
  enabled: true,
  mode: "daemon",
  restartOnFailure: true,
};

export type StartupCommandValidationError =
  | "name_required"
  | "name_too_long"
  | "command_required"
  | "command_too_long"
  | "cwd_too_long"
  | "limit_reached";

export interface StartupCommandTemplate {
  readonly id: "cloudflare-named-tunnel" | "cloudflare-quick-tunnel" | "custom-script";
  readonly draft: StartupCommandDraft;
}

export const STARTUP_COMMAND_TEMPLATES: ReadonlyArray<StartupCommandTemplate> = [
  {
    id: "cloudflare-named-tunnel",
    draft: {
      name: "Cloudflare Tunnel",
      command:
        "cloudflared tunnel --no-autoupdate --protocol http2 run --token-file ~/.cloudflared/t3code.token",
      cwd: "",
      enabled: true,
      mode: "daemon",
      restartOnFailure: true,
    },
  },
  {
    id: "cloudflare-quick-tunnel",
    draft: {
      name: "Cloudflare Quick Tunnel",
      command: 'cloudflared tunnel --no-autoupdate --protocol http2 --url "$T3_SERVER_ORIGIN"',
      cwd: "",
      enabled: true,
      mode: "daemon",
      restartOnFailure: true,
    },
  },
  {
    id: "custom-script",
    draft: {
      name: "Startup script",
      command: "~/bin/t3-startup.sh",
      cwd: "",
      enabled: true,
      mode: "oneshot",
      restartOnFailure: false,
    },
  },
];

export function draftFromStartupCommand(command: StartupCommand): StartupCommandDraft {
  return {
    name: command.name,
    command: command.command,
    cwd: command.cwd,
    enabled: command.enabled,
    mode: command.mode,
    restartOnFailure: command.restartOnFailure,
  };
}

export function validateStartupCommandDraft(
  draft: StartupCommandDraft,
  options?: { readonly existingCount: number; readonly isNew: boolean },
): StartupCommandValidationError | null {
  if (options?.isNew && options.existingCount >= MAX_STARTUP_COMMANDS) {
    return "limit_reached";
  }
  const name = draft.name.trim();
  if (name.length === 0) return "name_required";
  if (name.length > MAX_STARTUP_COMMAND_NAME_LENGTH) return "name_too_long";
  const command = draft.command.trim();
  if (command.length === 0) return "command_required";
  if (command.length > MAX_STARTUP_COMMAND_LINE_LENGTH) return "command_too_long";
  if (draft.cwd.trim().length > MAX_STARTUP_COMMAND_CWD_LENGTH) return "cwd_too_long";
  return null;
}

function buildStartupCommandFromDraft(
  draft: StartupCommandDraft,
  id: StartupCommandId,
): StartupCommand {
  return {
    id,
    name: draft.name.trim(),
    command: draft.command.trim(),
    cwd: draft.cwd.trim(),
    enabled: draft.enabled,
    mode: draft.mode,
    restartOnFailure: draft.mode === "daemon" ? draft.restartOnFailure : false,
  };
}

export function upsertStartupCommand(
  commands: ReadonlyArray<StartupCommand>,
  draft: StartupCommandDraft,
  existingId: StartupCommandId | null,
  createId: () => string,
): ReadonlyArray<StartupCommand> {
  if (existingId !== null) {
    const updated = buildStartupCommandFromDraft(draft, existingId);
    const exists = commands.some((entry) => entry.id === existingId);
    return exists
      ? commands.map((entry) => (entry.id === existingId ? updated : entry))
      : [...commands, updated];
  }
  const nextId = StartupCommandId.make(createId());
  return [...commands, buildStartupCommandFromDraft(draft, nextId)];
}

export function removeStartupCommand(
  commands: ReadonlyArray<StartupCommand>,
  id: StartupCommandId,
): ReadonlyArray<StartupCommand> {
  return commands.filter((entry) => entry.id !== id);
}

export function toggleStartupCommandEnabled(
  commands: ReadonlyArray<StartupCommand>,
  id: StartupCommandId,
  enabled: boolean,
): ReadonlyArray<StartupCommand> {
  return commands.map((entry) => (entry.id === id ? { ...entry, enabled } : entry));
}

export function sameStartupCommands(
  left: ReadonlyArray<StartupCommand>,
  right: ReadonlyArray<StartupCommand>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.command !== b.command ||
      a.cwd !== b.cwd ||
      a.enabled !== b.enabled ||
      a.mode !== b.mode ||
      a.restartOnFailure !== b.restartOnFailure
    ) {
      return false;
    }
  }
  return true;
}

export function startupCommandStatusMap(
  snapshot: StartupCommandsStatusSnapshot | null | undefined,
): ReadonlyMap<StartupCommandId, StartupCommandRuntimeStatus> {
  const map = new Map<StartupCommandId, StartupCommandRuntimeStatus>();
  if (!snapshot) return map;
  for (const entry of snapshot.commands) {
    map.set(entry.id, entry);
  }
  return map;
}

export function startupCommandControlAvailability(phase: StartupCommandPhase | undefined): {
  readonly canStart: boolean;
  readonly canStop: boolean;
  readonly canRestart: boolean;
} {
  const active = phase === "starting" || phase === "running" || phase === "restarting";
  return {
    canStart: !active,
    canStop: active,
    canRestart: active,
  };
}

export function createStartupCommandId(
  existing: ReadonlyArray<Pick<StartupCommand, "id">>,
  name: string,
): string {
  const taken = new Set(existing.map((entry) => entry.id));
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  const base = slug.length > 0 ? slug : "startup-command";
  if (!taken.has(StartupCommandId.make(base))) return base;
  let suffix = 2;
  while (taken.has(StartupCommandId.make(`${base}-${suffix}`))) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}
