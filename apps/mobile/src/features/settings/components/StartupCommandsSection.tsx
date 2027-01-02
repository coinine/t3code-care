// StartupCommandsSection (apps/mobile): configures and controls host startup commands
// inside Settings -> Maintenance (SRP). Shares validation, templates, and mutations with client-runtime.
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
  type ServerSettingsPatch,
  type StartupCommand,
  type StartupCommandAction,
  type StartupCommandId,
  type StartupCommandPhase,
} from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Alert, View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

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

interface MobileEditorState {
  readonly commandId: StartupCommandId | null;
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
  const gt = useGT();
  const m = useMessages();
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canOperateTerminal = useEnvironmentScope(props.environmentId, AuthTerminalOperateScope);
  const canReadTerminal = useEnvironmentScope(props.environmentId, AuthTerminalReadScope);
  const canManage =
    !props.disabled && canWriteSettings && canOperateTerminal && props.managedReason === undefined;

  const statusQuery = useEnvironmentQuery(
    canReadTerminal
      ? serverEnvironment.startupCommandsLive({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const statusById = startupCommandStatusMap(statusQuery.data);
  const runControl = useAtomCommand(serverEnvironment.controlStartupCommand);

  const [busyId, setBusyId] = useState<StartupCommandId | null>(null);
  const [expandedLogsId, setExpandedLogsId] = useState<StartupCommandId | null>(null);
  const [editor, setEditor] = useState<MobileEditorState | null>(null);

  const handleControl = async (id: StartupCommandId, action: StartupCommandAction) => {
    setBusyId(id);
    const result = await runControl({
      environmentId: props.environmentId,
      input: { id, action },
    });
    setBusyId((current) => (current === id ? null : current));
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      Alert.alert(
        gt`Startup command action failed`,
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
    <SettingsSection title={gt`Startup commands`}>
      <View className="gap-3 px-4 py-3">
        <Text className="text-sm text-foreground-muted">
          {props.managedReason
            ? gt`Run host commands automatically when this T3 Code server starts. ${{ reason: props.managedReason }}`
            : gt`Run host commands automatically when this T3 Code server starts, such as a Cloudflare Tunnel or setup script.`}
        </Text>

        {props.commands.length === 0 ? (
          <Text className="text-sm text-foreground-muted">
            <T>No startup commands configured yet.</T>
          </Text>
        ) : (
          props.commands.map((command) => {
            const status = statusById.get(command.id);
            const phase = status?.phase ?? "idle";
            const controls = startupCommandControlAvailability(status?.phase);
            const logsOpen = expandedLogsId === command.id;
            const outputLines = status?.recentOutput ?? [];
            const isBusy = busyId === command.id;
            const phaseLabel = m(PHASE_LABELS[phase]);
            const subtitleParts = [
              command.mode === "daemon" ? gt`Service` : gt`Run once`,
              ...(canReadTerminal ? [phaseLabel] : []),
              ...(status?.pid !== null && status?.pid !== undefined
                ? [gt`PID ${{ pid: status.pid }}`]
                : []),
            ];

            return (
              <View key={command.id} className="gap-2 rounded-2xl border border-border-subtle p-3">
                <SettingsSwitchRow
                  icon="terminal"
                  label={command.name}
                  subtitle={subtitleParts.join(" · ")}
                  value={command.enabled}
                  disabled={!canManage || isBusy}
                  onValueChange={(value) => {
                    props.onWrite({
                      startupCommands: [
                        ...toggleStartupCommandEnabled(props.commands, command.id, value),
                      ],
                    });
                  }}
                />
                <Text className="font-mono text-xs text-foreground-muted" numberOfLines={2}>
                  {command.command}
                </Text>
                {status?.lastError ? (
                  <Text className="text-xs text-danger">{status.lastError}</Text>
                ) : null}

                <View className="flex-row flex-wrap gap-2">
                  {controls.canStart ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt`Start`}
                      disabled={!canOperateTerminal || isBusy}
                      onPress={() => void handleControl(command.id, "start")}
                    />
                  ) : null}
                  {controls.canRestart ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt`Restart`}
                      disabled={!canOperateTerminal || isBusy}
                      onPress={() => void handleControl(command.id, "restart")}
                    />
                  ) : null}
                  {controls.canStop ? (
                    <Button
                      size="compact"
                      tone="secondary"
                      label={gt`Stop`}
                      disabled={!canOperateTerminal || isBusy}
                      onPress={() => void handleControl(command.id, "stop")}
                    />
                  ) : null}
                  {canReadTerminal ? (
                    <Button
                      size="compact"
                      tone="text"
                      label={
                        logsOpen
                          ? gt`Hide logs`
                          : outputLines.length > 0
                            ? gt`Logs (${{ count: outputLines.length }})`
                            : gt`Logs`
                      }
                      onPress={() => setExpandedLogsId(logsOpen ? null : command.id)}
                    />
                  ) : null}
                  <Button
                    size="compact"
                    tone="text"
                    label={gt`Edit`}
                    disabled={!canManage || isBusy}
                    onPress={() =>
                      setEditor({
                        commandId: command.id,
                        draft: draftFromStartupCommand(command),
                        error: null,
                      })
                    }
                  />
                </View>

                {logsOpen ? (
                  <View className="rounded-xl bg-subtle p-2.5">
                    {outputLines.length === 0 ? (
                      <Text className="font-mono text-xs text-foreground-muted">
                        <T>No output captured yet.</T>
                      </Text>
                    ) : (
                      outputLines.slice(-20).map((line) => (
                        <Text
                          key={line.seq}
                          className={
                            line.stream === "stderr"
                              ? "font-mono text-xs text-danger"
                              : "font-mono text-xs text-foreground"
                          }
                        >
                          {line.text}
                        </Text>
                      ))
                    )}
                  </View>
                ) : null}
              </View>
            );
          })
        )}

        {editor ? (
          <View className="gap-3 rounded-2xl border border-border-subtle p-3">
            <Text className="text-base font-t3-semibold text-foreground">
              {editor.commandId === null ? gt`Add startup command` : gt`Edit startup command`}
            </Text>

            {editor.commandId === null ? (
              <View className="flex-row flex-wrap gap-2">
                {STARTUP_COMMAND_TEMPLATES.map((template) => (
                  <Button
                    key={template.id}
                    size="compact"
                    tone="secondary"
                    label={m(TEMPLATE_LABELS[template.id])}
                    onPress={() => setEditor({ ...editor, draft: template.draft, error: null })}
                  />
                ))}
              </View>
            ) : null}

            <AppTextInput
              accessibilityLabel={gt`Name`}
              placeholder={gt`Cloudflare Tunnel`}
              value={editor.draft.name}
              onChangeText={(name) =>
                setEditor({ ...editor, draft: { ...editor.draft, name }, error: null })
              }
              className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
            />
            <AppTextInput
              accessibilityLabel={gt`Command`}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- example CLI command stays English
              placeholder="cloudflared tunnel --no-autoupdate --protocol http2 run --token-file ~/.cloudflared/t3code.token"
              value={editor.draft.command}
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(command) =>
                setEditor({ ...editor, draft: { ...editor.draft, command }, error: null })
              }
              className="min-h-20 rounded-xl px-3 py-2 font-mono text-sm text-foreground"
            />
            <AppTextInput
              accessibilityLabel={gt`Working directory`}
              placeholder={gt`Working directory (optional, defaults to ~)`}
              value={editor.draft.cwd}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={(cwd) =>
                setEditor({ ...editor, draft: { ...editor.draft, cwd }, error: null })
              }
              className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
            />

            <View className="flex-row flex-wrap gap-2">
              <Button
                size="compact"
                tone={editor.draft.mode === "daemon" ? "primary" : "secondary"}
                label={gt`Background service`}
                onPress={() =>
                  setEditor({
                    ...editor,
                    draft: { ...editor.draft, mode: "daemon", restartOnFailure: true },
                  })
                }
              />
              <Button
                size="compact"
                tone={editor.draft.mode === "oneshot" ? "primary" : "secondary"}
                label={gt`Run once on startup`}
                onPress={() =>
                  setEditor({
                    ...editor,
                    draft: { ...editor.draft, mode: "oneshot", restartOnFailure: false },
                  })
                }
              />
            </View>

            {editor.draft.mode === "daemon" ? (
              <SettingsSwitchRow
                icon="arrow.clockwise"
                label={gt`Auto-restart on exit`}
                value={editor.draft.restartOnFailure}
                onValueChange={(restartOnFailure) =>
                  setEditor({
                    ...editor,
                    draft: { ...editor.draft, restartOnFailure },
                  })
                }
              />
            ) : null}

            {editor.error ? <Text className="text-sm text-danger">{editor.error}</Text> : null}

            <View className="flex-row flex-wrap gap-2">
              <Button size="compact" tone="primary" label={gt`Save`} onPress={handleSave} />
              <Button
                size="compact"
                tone="secondary"
                label={gt`Cancel`}
                onPress={() => setEditor(null)}
              />
              {editor.commandId !== null ? (
                <Button
                  size="compact"
                  tone="danger"
                  label={gt`Delete`}
                  onPress={() => handleDelete(editor.commandId!)}
                />
              ) : null}
            </View>
          </View>
        ) : (
          <Button
            size="compact"
            tone="secondary"
            label={gt`Add startup command`}
            disabled={!canManage || props.commands.length >= MAX_STARTUP_COMMANDS}
            onPress={() =>
              setEditor({
                commandId: null,
                draft: EMPTY_STARTUP_COMMAND_DRAFT,
                error: null,
              })
            }
          />
        )}
      </View>
    </SettingsSection>
  );
}
