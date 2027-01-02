// StartupCommandsSection (apps/mobile-nitro): configures and controls host startup commands
// inside Settings -> Maintenance (SRP). Shares validation, templates, and mutations with client-runtime.
import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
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
  type ServerSettingsPatch,
  type StartupCommand,
  type StartupCommandAction,
  type StartupCommandId,
  type StartupCommandPhase,
} from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { Note, ToggleRow } from "./controls.tsx";

const PHASE_LABELS: Record<StartupCommandPhase, string | Msg> = {
  idle: msg("Idle"),
  starting: msg("Starting"),
  running: msg("Running"),
  restarting: msg("Restarting"),
  succeeded: msg("Completed"),
  stopped: msg("Stopped"),
  failed: msg("Failed"),
};

const TEMPLATE_LABELS: Record<StartupCommandTemplate["id"], string | Msg> = {
  "cloudflare-named-tunnel": msg("Cloudflare Tunnel"),
  "cloudflare-quick-tunnel": msg("Quick Tunnel"),
  "custom-script": msg("Script"),
};

const VALIDATION_MESSAGES: Record<StartupCommandValidationError, string | Msg> = {
  name_required: msg("Enter a name for this startup command."),
  name_too_long: msg("Name is too long."),
  command_required: msg("Enter a command to run."),
  command_too_long: msg("Command is too long."),
  cwd_too_long: msg("Working directory path is too long."),
  limit_reached: msg`You can configure up to ${{ max: MAX_STARTUP_COMMANDS }} startup commands per environment.`,
};

const statusAtom = (environmentId: EnvironmentId) =>
  serverEnvironment.startupCommandsLive({ environmentId, input: {} });

interface NitroEditorState {
  readonly commandId: StartupCommandId | null;
  readonly revision: number;
  readonly draft: StartupCommandDraft;
  readonly error: string | null;
}

export function StartupCommandsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly commands: ReadonlyArray<StartupCommand>;
  readonly disabled: boolean;
  readonly managedReason?: string | undefined;
  readonly onWrite: (patch: ServerSettingsPatch) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canOperateTerminal = useEnvironmentScope(props.environmentId, AuthTerminalOperateScope);
  const canReadTerminal = useEnvironmentScope(props.environmentId, AuthTerminalReadScope);
  const canManage =
    !props.disabled && canWriteSettings && canOperateTerminal && props.managedReason === undefined;

  const statusResult = useAtomValue(statusAtom(props.environmentId));
  const snapshot = canReadTerminal ? AsyncResult.getOrElse(statusResult, () => null) : null;
  const statusById = startupCommandStatusMap(snapshot);

  const [busyId, setBusyId] = useState<StartupCommandId | null>(null);
  const [expandedLogsId, setExpandedLogsId] = useState<StartupCommandId | null>(null);
  const [editor, setEditor] = useState<NitroEditorState | null>(null);

  const handleControl = async (id: StartupCommandId, action: StartupCommandAction) => {
    setBusyId(id);
    const outcome = await runAtomCommand(appAtomRegistry, serverEnvironment.controlStartupCommand, {
      environmentId: props.environmentId,
      input: { id, action },
    });
    setBusyId((current) => (current === id ? null : current));
    if (outcome._tag === "Failure" && !isAtomCommandInterrupted(outcome)) {
      const failure = squashAtomCommandFailure(outcome);
      void showAlert(
        m(msg("Startup command action failed")),
        failure instanceof Error ? failure.message : String(failure),
      );
    }
  };

  const handleSave = () => {
    if (!editor) return;
    const validation = validateStartupCommandDraft(editor.draft, {
      existingCount: props.commands.length,
      isNew: editor.commandId === null,
    });
    if (validation !== null) {
      setEditor({ ...editor, error: m(VALIDATION_MESSAGES[validation]) });
      return;
    }
    const next = upsertStartupCommand(props.commands, editor.draft, editor.commandId, () =>
      createStartupCommandId(props.commands, editor.draft.name),
    );
    props.onWrite({ startupCommands: [...next] });
    setEditor(null);
  };

  const handleDelete = (id: StartupCommandId) => {
    const next = removeStartupCommand(props.commands, id);
    props.onWrite({ startupCommands: [...next] });
    setEditor(null);
    setExpandedLogsId((current) => (current === id ? null : current));
  };

  return (
    <GroupedSection
      title={m(msg("Startup commands"))}
      footer={
        props.managedReason ??
        m(
          msg(
            "Run host commands automatically when this T3 Code server starts, such as a Cloudflare Tunnel or setup script.",
          ),
        )
      }
    >
      {props.commands.length === 0 ? (
        <GroupedRow
          title={m(msg("No startup commands configured yet."))}
          subtitle={m(msg("Add a command to start it automatically with this server."))}
        />
      ) : (
        props.commands.map((command) => {
          const status = statusById.get(command.id);
          const phase = status?.phase ?? "idle";
          const controls = startupCommandControlAvailability(status?.phase);
          const logsOpen = expandedLogsId === command.id;
          const outputLines = status?.recentOutput ?? [];
          const isBusy = busyId === command.id;
          const summaryParts = [
            command.mode === "daemon" ? m(msg("Service")) : m(msg("Run once")),
            ...(canReadTerminal ? [m(PHASE_LABELS[phase])] : []),
            ...(status?.pid !== null && status?.pid !== undefined
              ? [m(msg`PID ${{ pid: status.pid }}`)]
              : []),
          ];

          return (
            <View key={command.id} layout={{ paddingBottom: 10 }}>
              <ToggleRow
                title={command.name}
                description={summaryParts.join(" · ")}
                value={command.enabled}
                disabled={!canManage || isBusy}
                onChange={(value) => {
                  props.onWrite({
                    startupCommands: [
                      ...toggleStartupCommandEnabled(props.commands, command.id, value),
                    ],
                  });
                }}
              />
              <View layout={{ paddingLeft: 18, paddingRight: 18, gap: 8 }}>
                <Text fontSize={13} color={theme.muted} numberOfLines={2}>
                  {command.command}
                </Text>
                {status?.lastError ? (
                  <Text fontSize={13} color={theme.danger} numberOfLines={0}>
                    {status.lastError}
                  </Text>
                ) : null}
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {controls.canStart ? (
                    <Button
                      compact
                      tone="secondary"
                      label={m(msg("Start"))}
                      disabled={!canOperateTerminal || isBusy}
                      onPress={() => void handleControl(command.id, "start")}
                    />
                  ) : null}
                  {controls.canRestart ? (
                    <Button
                      compact
                      tone="secondary"
                      label={m(msg("Restart"))}
                      disabled={!canOperateTerminal || isBusy}
                      onPress={() => void handleControl(command.id, "restart")}
                    />
                  ) : null}
                  {controls.canStop ? (
                    <Button
                      compact
                      tone="secondary"
                      label={m(msg("Stop"))}
                      disabled={!canOperateTerminal || isBusy}
                      onPress={() => void handleControl(command.id, "stop")}
                    />
                  ) : null}
                  {canReadTerminal ? (
                    <Button
                      compact
                      tone="text"
                      label={
                        logsOpen
                          ? m(msg("Hide logs"))
                          : outputLines.length > 0
                            ? m(msg`Logs (${{ count: outputLines.length }})`)
                            : m(msg("Logs"))
                      }
                      onPress={() => setExpandedLogsId(logsOpen ? null : command.id)}
                    />
                  ) : null}
                  <Button
                    compact
                    tone="text"
                    label={m(msg("Edit"))}
                    disabled={!canManage || isBusy}
                    onPress={() =>
                      setEditor({
                        commandId: command.id,
                        revision: 0,
                        draft: draftFromStartupCommand(command),
                        error: null,
                      })
                    }
                  />
                </View>

                {logsOpen ? (
                  <View
                    layout={{ padding: 10, gap: 2 }}
                    style={{ background: theme.subtle, cornerRadius: 10 }}
                  >
                    {outputLines.length === 0 ? (
                      <Text fontSize={12} color={theme.muted}>
                        {m(msg("No output captured yet."))}
                      </Text>
                    ) : (
                      outputLines.slice(-20).map((line) => (
                        <Text
                          key={line.seq}
                          fontSize={12}
                          color={line.stream === "stderr" ? theme.danger : theme.foreground}
                          numberOfLines={0}
                        >
                          {line.text}
                        </Text>
                      ))
                    )}
                  </View>
                ) : null}
              </View>
            </View>
          );
        })
      )}

      {editor ? (
        <View layout={{ padding: 16, gap: 10 }}>
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
            {editor.commandId === null
              ? m(msg("Add startup command"))
              : m(msg("Edit startup command"))}
          </Text>

          {editor.commandId === null ? (
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {STARTUP_COMMAND_TEMPLATES.map((template) => (
                <Button
                  key={template.id}
                  compact
                  tone="secondary"
                  label={m(TEMPLATE_LABELS[template.id])}
                  onPress={() =>
                    setEditor({
                      ...editor,
                      revision: editor.revision + 1,
                      draft: template.draft,
                      error: null,
                    })
                  }
                />
              ))}
            </View>
          ) : null}

          <TextInput
            key={`name-${editor.commandId ?? "new"}-${editor.revision}`}
            defaultValue={editor.draft.name}
            placeholder={m(msg("Cloudflare Tunnel"))}
            onTextChanged={(change) =>
              setEditor({ ...editor, draft: { ...editor.draft, name: change.text }, error: null })
            }
            layout={{ minHeight: 40, paddingLeft: 12, paddingRight: 12 }}
            style={{ background: theme.subtle, cornerRadius: 10 }}
          />
          <TextInput
            key={`command-${editor.commandId ?? "new"}-${editor.revision}`}
            defaultValue={editor.draft.command}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example CLI command stays English
            placeholder="cloudflared tunnel --no-autoupdate --protocol http2 run --token-file ~/.cloudflared/t3code.token"
            multiline
            onTextChanged={(change) =>
              setEditor({
                ...editor,
                draft: { ...editor.draft, command: change.text },
                error: null,
              })
            }
            layout={{ minHeight: 72, paddingLeft: 12, paddingRight: 12, paddingTop: 8 }}
            style={{ background: theme.subtle, cornerRadius: 10 }}
          />
          <TextInput
            key={`cwd-${editor.commandId ?? "new"}-${editor.revision}`}
            defaultValue={editor.draft.cwd}
            placeholder={m(msg("Working directory (optional, defaults to ~)"))}
            onTextChanged={(change) =>
              setEditor({ ...editor, draft: { ...editor.draft, cwd: change.text }, error: null })
            }
            layout={{ minHeight: 40, paddingLeft: 12, paddingRight: 12 }}
            style={{ background: theme.subtle, cornerRadius: 10 }}
          />

          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button
              compact
              tone={editor.draft.mode === "daemon" ? "primary" : "secondary"}
              label={m(msg("Background service"))}
              onPress={() =>
                setEditor({
                  ...editor,
                  draft: { ...editor.draft, mode: "daemon", restartOnFailure: true },
                })
              }
            />
            <Button
              compact
              tone={editor.draft.mode === "oneshot" ? "primary" : "secondary"}
              label={m(msg("Run once on startup"))}
              onPress={() =>
                setEditor({
                  ...editor,
                  draft: { ...editor.draft, mode: "oneshot", restartOnFailure: false },
                })
              }
            />
          </View>

          {editor.draft.mode === "daemon" ? (
            <ToggleRow
              title={m(msg("Auto-restart on exit"))}
              value={editor.draft.restartOnFailure}
              disabled={false}
              onChange={(restartOnFailure) =>
                setEditor({ ...editor, draft: { ...editor.draft, restartOnFailure } })
              }
            />
          ) : null}

          {editor.error ? <Note tone="danger">{editor.error}</Note> : null}

          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button compact tone="primary" label={m(msg("Save"))} onPress={handleSave} />
            <Button
              compact
              tone="secondary"
              label={m(msg("Cancel"))}
              onPress={() => setEditor(null)}
            />
            {editor.commandId !== null ? (
              <Button
                compact
                tone="danger"
                label={m(msg("Delete"))}
                onPress={() => handleDelete(editor.commandId!)}
              />
            ) : null}
          </View>
        </View>
      ) : (
        <View layout={{ padding: 14 }}>
          <Button
            compact
            tone="secondary"
            label={m(msg("Add startup command"))}
            disabled={!canManage || props.commands.length >= MAX_STARTUP_COMMANDS}
            onPress={() =>
              setEditor({
                commandId: null,
                revision: 0,
                draft: EMPTY_STARTUP_COMMAND_DRAFT,
                error: null,
              })
            }
          />
        </View>
      )}
    </GroupedSection>
  );
}
