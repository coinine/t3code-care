// StartupCommandsSettings (web/desktop): configures and controls host startup commands
// inside Settings -> Maintenance (SRP). Delegates validation/mutations/RPCs to client-runtime.
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EMPTY_STARTUP_COMMAND_DRAFT,
  STARTUP_COMMAND_TEMPLATES,
  createStartupCommandId,
  draftFromStartupCommand,
  removeStartupCommand,
  startupCommandControlAvailability,
  startupCommandStatusMap,
  toggleStartupCommandEnabled,
  upsertStartupCommand,
  validateStartupCommandDraft,
  type StartupCommandDraft,
  type StartupCommandTemplate,
  type StartupCommandValidationError,
} from "@t3tools/client-runtime/state/server";
import {
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MAX_STARTUP_COMMANDS,
  type StartupCommand,
  type StartupCommandAction,
  type StartupCommandId,
  type StartupCommandMode,
  type StartupCommandPhase,
  type StartupCommandRuntimeStatus,
} from "@t3tools/contracts/settings";
import { T, Var, msg, useGT, useMessages, type Msg } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RotateCwIcon,
  SquareIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection, useSettingsControlLock } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const STARTUP_COMMAND_SETTING_KEYS = ["startupCommands"] as const;

const PHASE_LABELS: Record<StartupCommandPhase, string | Msg> = {
  idle: msg("Idle"),
  starting: msg("Starting"),
  running: msg("Running"),
  restarting: msg("Restarting"),
  succeeded: msg("Completed"),
  stopped: msg("Stopped"),
  failed: msg("Failed"),
};

const MODE_LABELS: Record<StartupCommandMode, string | Msg> = {
  daemon: msg("Background service"),
  oneshot: msg("Run once on startup"),
};

const MODE_BADGE_LABELS: Record<StartupCommandMode, string | Msg> = {
  daemon: msg({ context: "badge, long-running startup command" })`service`,
  oneshot: msg({ context: "badge, one-time startup script" })`run once`,
};

const TEMPLATE_LABELS: Record<StartupCommandTemplate["id"], string | Msg> = {
  "cloudflare-named-tunnel": msg("Cloudflare Tunnel (token file)"),
  "cloudflare-quick-tunnel": msg("Cloudflare Quick Tunnel"),
  "custom-script": msg("Custom script"),
};

const VALIDATION_MESSAGES: Record<StartupCommandValidationError, string | Msg> = {
  name_required: msg("Enter a name for this startup command."),
  name_too_long: msg("Name is too long."),
  command_required: msg("Enter a command to run."),
  command_too_long: msg("Command is too long."),
  cwd_too_long: msg("Working directory path is too long."),
  limit_reached: msg`You can configure up to ${{ max: MAX_STARTUP_COMMANDS }} startup commands per environment.`,
};

function phaseBadgeVariant(phase: StartupCommandPhase) {
  switch (phase) {
    case "running":
    case "succeeded":
      return "success" as const;
    case "starting":
    case "restarting":
      return "warning" as const;
    case "failed":
      return "error" as const;
    case "idle":
    case "stopped":
      return "secondary" as const;
  }
}

interface EditorState {
  readonly commandId: StartupCommandId | null;
  readonly draft: StartupCommandDraft;
  readonly error: string | null;
}

export function StartupCommandsSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const isSingleEnvironment =
    scope.kind !== "project" &&
    scope.kind !== "checkout" &&
    scope.environmentIds.length === 1 &&
    environmentId !== null;

  return (
    <SettingsSection
      id={setting("startup-commands").id}
      title={gt`Startup commands`}
      description={gt`Run host commands automatically when this T3 Code server starts, such as a Cloudflare Tunnel or setup script. Commands stop automatically when the server exits.`}
    >
      {!isSingleEnvironment || environmentId === null ? (
        <SettingsRow
          title={gt`Select one environment`}
          description={gt`Startup commands run on a specific host. Narrow the scope above to one connected environment to configure and monitor its startup commands.`}
        />
      ) : (
        <EnvironmentStartupCommands
          environmentId={environmentId}
          commands={environment?.serverConfig?.settings.startupCommands ?? []}
          connected={
            environment?.connection.phase === "connected" && environment.serverConfig !== null
          }
        />
      )}
    </SettingsSection>
  );
}

function EnvironmentStartupCommands({
  environmentId,
  commands,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly commands: ReadonlyArray<StartupCommand>;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canReadTerminal = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const lock = useSettingsControlLock({
    serverScoped: true,
    settingKeys: STARTUP_COMMAND_SETTING_KEYS,
  });
  const canManage =
    connected && canWriteSettings && canOperateTerminal && lock.reason === undefined;
  const canControl = connected && canOperateTerminal;

  const statusQuery = useEnvironmentQuery(
    connected && canReadTerminal
      ? serverEnvironment.startupCommandsLive({ environmentId, input: {} })
      : null,
    m,
  );
  const statusById = startupCommandStatusMap(statusQuery.data);

  const updateEnvironmentSettings = useUpdateEnvironmentSettings(environmentId);
  const runControl = useAtomCommand(serverEnvironment.controlStartupCommand, {
    label: "startup command control",
    reportFailure: false,
  });

  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<StartupCommandId | null>(null);
  const [expandedLogsId, setExpandedLogsId] = useState<StartupCommandId | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);

  const persistCommands = async (nextCommands: ReadonlyArray<StartupCommand>): Promise<boolean> => {
    setSaving(true);
    try {
      await updateEnvironmentSettings({ startupCommands: [...nextCommands] });
      setSaving(false);
      return true;
    } catch (error) {
      setSaving(false);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not save startup commands`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`Failed to update settings.`,
        }),
      );
      return false;
    }
  };

  const handleControl = async (id: StartupCommandId, action: StartupCommandAction) => {
    setBusyId(id);
    const result = await runControl({ environmentId, input: { id, action } });
    setBusyId((current) => (current === id ? null : current));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Startup command action failed`,
          description:
            failure instanceof Error
              ? (thrownErrorMessage(failure, m) ?? failure.message)
              : gt`The server rejected this command action.`,
        }),
      );
    }
  };

  const handleSaveEditor = async () => {
    if (!editor) return;
    const validationError = validateStartupCommandDraft(editor.draft, {
      existingCount: commands.length,
      isNew: editor.commandId === null,
    });
    if (validationError !== null) {
      setEditor({ ...editor, error: m(VALIDATION_MESSAGES[validationError]) });
      return;
    }
    const nextCommands = upsertStartupCommand(commands, editor.draft, editor.commandId, () =>
      createStartupCommandId(commands, editor.draft.name),
    );
    const saved = await persistCommands(nextCommands);
    if (saved) {
      setEditor(null);
    }
  };

  const handleDelete = async (id: StartupCommandId) => {
    const nextCommands = removeStartupCommand(commands, id);
    const saved = await persistCommands(nextCommands);
    if (saved) {
      setEditor(null);
      setExpandedLogsId((current) => (current === id ? null : current));
    }
  };

  return (
    <>
      {commands.length === 0 ? (
        <p className="px-3 py-2.5 text-sm text-muted-foreground sm:px-4">
          <T>
            No startup commands configured yet. Add a command to automatically launch a tunnel (such
            as <code>cloudflared</code>) or local script whenever T3 Code starts.
          </T>
        </p>
      ) : (
        commands.map((command) => {
          const status = statusById.get(command.id);
          const phase = status?.phase ?? "idle";
          const controls = startupCommandControlAvailability(status?.phase);
          const logsOpen = expandedLogsId === command.id;
          const outputLines = status?.recentOutput ?? [];
          const isBusy = saving || busyId === command.id;

          return (
            <div key={command.id}>
              <SettingsRow
                className="py-2.5"
                title={
                  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span dir={textDirection(command.name)} className="min-w-0 truncate">
                      {command.name}
                    </span>
                    <Badge size="sm" variant="outline">
                      {m(MODE_BADGE_LABELS[command.mode])}
                    </Badge>
                    {connected && canReadTerminal ? (
                      <Badge size="sm" variant={phaseBadgeVariant(phase)}>
                        {m(PHASE_LABELS[phase])}
                      </Badge>
                    ) : null}
                    {status?.pid !== null && status?.pid !== undefined ? (
                      <span className="font-mono text-xs text-muted-foreground">
                        {gt`PID ${{ pid: status.pid }}`}
                      </span>
                    ) : null}
                    {status && status.restartCount > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {gt`Restarts: ${{ count: status.restartCount }}`}
                      </span>
                    ) : null}
                  </span>
                }
                description={
                  <div className="space-y-1">
                    <code className="block max-w-full truncate font-mono text-xs">
                      {command.command}
                    </code>
                    {command.cwd ? (
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {gt`Working directory: ${{ cwd: command.cwd }}`}
                      </div>
                    ) : null}
                    {status?.lastError ? (
                      <div className="text-xs text-destructive">{status.lastError}</div>
                    ) : null}
                  </div>
                }
                control={
                  <div className="flex shrink-0 items-center gap-1">
                    {canReadTerminal ? (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setExpandedLogsId(logsOpen ? null : command.id)}
                      >
                        {logsOpen ? (
                          <ChevronDownIcon className="size-3.5" />
                        ) : (
                          <ChevronRightIcon className="size-3.5" />
                        )}
                        {outputLines.length > 0
                          ? gt`Logs (${{ count: outputLines.length }})`
                          : gt`Logs`}
                      </Button>
                    ) : null}
                    {controls.canStart ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={!canControl || isBusy}
                              aria-label={gt`Start ${{ name: command.name }}`}
                              onClick={() => void handleControl(command.id, "start")}
                            >
                              <PlayIcon className="size-3.5" />
                            </Button>
                          }
                        />
                        <TooltipPopup>{gt`Start`}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                    {controls.canRestart ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={!canControl || isBusy}
                              aria-label={gt`Restart ${{ name: command.name }}`}
                              onClick={() => void handleControl(command.id, "restart")}
                            >
                              <RotateCwIcon className="size-3.5" />
                            </Button>
                          }
                        />
                        <TooltipPopup>{gt`Restart`}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                    {controls.canStop ? (
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              size="icon-xs"
                              variant="ghost-muted"
                              disabled={!canControl || isBusy}
                              aria-label={gt`Stop ${{ name: command.name }}`}
                              onClick={() => void handleControl(command.id, "stop")}
                            >
                              <SquareIcon className="size-3.5" />
                            </Button>
                          }
                        />
                        <TooltipPopup>{gt`Stop`}</TooltipPopup>
                      </Tooltip>
                    ) : null}
                    <Switch
                      checked={command.enabled}
                      disabled={!canManage || isBusy}
                      aria-label={gt`Run ${{ name: command.name }} on startup`}
                      onCheckedChange={(checked) => {
                        void persistCommands(
                          toggleStartupCommandEnabled(commands, command.id, Boolean(checked)),
                        );
                      }}
                    />
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            disabled={!canManage || isBusy}
                            aria-label={gt`Edit ${{ name: command.name }}`}
                            onClick={() =>
                              setEditor({
                                commandId: command.id,
                                draft: draftFromStartupCommand(command),
                                error: null,
                              })
                            }
                          >
                            <PencilIcon className="size-3.5" />
                          </Button>
                        }
                      />
                      <TooltipPopup>{gt`Edit`}</TooltipPopup>
                    </Tooltip>
                  </div>
                }
              />
              {logsOpen ? <StartupCommandLogsPanel status={status} /> : null}
            </div>
          );
        })
      )}

      <SettingsRow
        serverScoped
        settingKeys={STARTUP_COMMAND_SETTING_KEYS}
        title={
          <span className="inline-flex items-center gap-2">
            <PlusIcon className="size-3.5 text-muted-foreground" />
            {gt`Add startup command`}
          </span>
        }
        description={
          !canOperateTerminal || !canWriteSettings ? (
            gt`Requires settings write and terminal execute permissions on this environment.`
          ) : (
            <T>
              Environment variables <code>T3_SERVER_ORIGIN</code>, <code>T3_SERVER_PORT</code>, and{" "}
              <code>T3_BASE_DIR</code> are injected automatically.
            </T>
          )
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={!canManage || saving || commands.length >= MAX_STARTUP_COMMANDS}
              onClick={() =>
                setEditor({
                  commandId: null,
                  draft: EMPTY_STARTUP_COMMAND_DRAFT,
                  error: null,
                })
              }
            >
              <PlusIcon className="size-3.5" />
              {gt({ context: "verb, adds a startup command" })`Add`}
            </Button>
          </div>
        }
      />

      <StartupCommandEditorDialog
        editor={editor}
        saving={saving}
        onChange={(nextDraft) =>
          setEditor((current) => (current ? { ...current, draft: nextDraft, error: null } : null))
        }
        onClose={() => setEditor(null)}
        onSave={() => void handleSaveEditor()}
        onDelete={(id) => void handleDelete(id)}
      />
    </>
  );
}

function StartupCommandLogsPanel({
  status,
}: {
  readonly status: StartupCommandRuntimeStatus | undefined;
}) {
  const lines = status?.recentOutput ?? [];
  return (
    <div className="border-t border-border/50 bg-muted/30 px-3 py-2 sm:px-4">
      {lines.length === 0 ? (
        <p className="font-mono text-xs text-muted-foreground">
          <T>No output captured yet.</T>
        </p>
      ) : (
        <pre className="max-h-52 overflow-auto font-mono text-xs leading-5 whitespace-pre-wrap break-all">
          {lines.map((line) => (
            <div
              key={line.seq}
              className={line.stream === "stderr" ? "text-destructive" : "text-foreground/90"}
            >
              {line.text}
            </div>
          ))}
        </pre>
      )}
    </div>
  );
}

function StartupCommandEditorDialog({
  editor,
  saving,
  onChange,
  onClose,
  onSave,
  onDelete,
}: {
  readonly editor: EditorState | null;
  readonly saving: boolean;
  readonly onChange: (draft: StartupCommandDraft) => void;
  readonly onClose: () => void;
  readonly onSave: () => void;
  readonly onDelete: (id: StartupCommandId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const draft = editor?.draft ?? EMPTY_STARTUP_COMMAND_DRAFT;
  const isEditing = editor !== null && editor.commandId !== null;

  return (
    <Dialog
      open={editor !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? gt`Edit startup command` : gt`Add startup command`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Runs on the host machine when T3 Code starts. Prefer token files (such as{" "}
              <code>--token-file</code>) over pasting secrets directly into the command.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {!isEditing ? (
              <div className="space-y-1.5">
                <Label>{gt`Templates`}</Label>
                <div className="flex flex-wrap gap-1.5">
                  {STARTUP_COMMAND_TEMPLATES.map((template) => (
                    <Button
                      key={template.id}
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={saving}
                      onClick={() => onChange(template.draft)}
                    >
                      {m(TEMPLATE_LABELS[template.id])}
                    </Button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="startup-command-name">{gt`Name`}</Label>
              <Input
                id="startup-command-name"
                value={draft.name}
                disabled={saving}
                placeholder={gt`Cloudflare Tunnel`}
                onChange={(event) => onChange({ ...draft, name: event.target.value })}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="startup-command-line">{gt`Command`}</Label>
              <Textarea
                id="startup-command-line"
                rows={3}
                value={draft.command}
                disabled={saving}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- example CLI command stays English
                placeholder="cloudflared tunnel --no-autoupdate --protocol http2 run --token-file ~/.cloudflared/t3code.token"
                onChange={(event) => onChange({ ...draft, command: event.target.value })}
              />
              <p className="text-xs text-muted-foreground">
                <T>
                  Executed with <Var>sh -c</Var> on macOS/Linux and <Var>cmd.exe</Var> on Windows.
                  Available variables: <code>$T3_SERVER_ORIGIN</code>, <code>$T3_SERVER_PORT</code>,{" "}
                  <code>$T3_BASE_DIR</code>.
                </T>
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="startup-command-mode">{gt`Run mode`}</Label>
                <Select
                  value={draft.mode}
                  onValueChange={(value) => {
                    if (value === "daemon" || value === "oneshot") {
                      onChange({
                        ...draft,
                        mode: value,
                        restartOnFailure: value === "daemon" ? draft.restartOnFailure : false,
                      });
                    }
                  }}
                >
                  <SelectTrigger id="startup-command-mode" disabled={saving}>
                    <SelectValue>{m(MODE_LABELS[draft.mode])}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="daemon">{m(MODE_LABELS.daemon)}</SelectItem>
                    <SelectItem value="oneshot">{m(MODE_LABELS.oneshot)}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="startup-command-cwd">{gt`Working directory (optional)`}</Label>
                <Input
                  id="startup-command-cwd"
                  value={draft.cwd}
                  disabled={saving}
                  placeholder={gt`~ (home directory)`}
                  onChange={(event) => onChange({ ...draft, cwd: event.target.value })}
                />
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-sm font-medium">{gt`Run automatically on startup`}</div>
                  <div className="text-xs text-muted-foreground">
                    {draft.mode === "daemon"
                      ? gt`Starts automatically when T3 Code starts and immediately after saving.`
                      : gt`Runs once each time the T3 Code server starts.`}
                  </div>
                </div>
                <Switch
                  checked={draft.enabled}
                  disabled={saving}
                  aria-label={gt`Run automatically on startup`}
                  onCheckedChange={(checked) => onChange({ ...draft, enabled: Boolean(checked) })}
                />
              </div>

              {draft.mode === "daemon" ? (
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{gt`Auto-restart on exit`}</div>
                    <div className="text-xs text-muted-foreground">
                      {gt`Restart with exponential backoff if the service exits unexpectedly.`}
                    </div>
                  </div>
                  <Switch
                    checked={draft.restartOnFailure}
                    disabled={saving}
                    aria-label={gt`Auto-restart on exit`}
                    onCheckedChange={(checked) =>
                      onChange({ ...draft, restartOnFailure: Boolean(checked) })
                    }
                  />
                </div>
              ) : null}
            </div>

            {editor?.error ? <p className="text-sm text-destructive">{editor.error}</p> : null}
          </div>
        </DialogPanel>
        <DialogFooter className="justify-between">
          <div>
            {isEditing && editor?.commandId ? (
              <Button
                type="button"
                variant="destructive-outline"
                size="sm"
                disabled={saving}
                onClick={() => onDelete(editor.commandId!)}
              >
                <Trash2Icon className="size-3.5" />
                {gt`Delete`}
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <DialogClose
              render={
                <Button type="button" variant="outline" size="sm" disabled={saving}>
                  {gt`Cancel`}
                </Button>
              }
            />
            <Button type="button" size="sm" disabled={saving} onClick={onSave}>
              {saving ? gt`Saving…` : gt`Save`}
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
