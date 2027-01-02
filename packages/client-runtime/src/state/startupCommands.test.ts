import { describe, expect, it } from "vite-plus/test";
import { StartupCommandId } from "@t3tools/contracts/settings";

import {
  EMPTY_STARTUP_COMMAND_DRAFT,
  STARTUP_COMMAND_TEMPLATES,
  createStartupCommandId,
  draftFromStartupCommand,
  removeStartupCommand,
  sameStartupCommands,
  startupCommandControlAvailability,
  toggleStartupCommandEnabled,
  upsertStartupCommand,
  validateStartupCommandDraft,
} from "./startupCommands.ts";

describe("startupCommands client-runtime helpers", () => {
  it("validates drafts cleanly", () => {
    expect(validateStartupCommandDraft(EMPTY_STARTUP_COMMAND_DRAFT)).toBe("name_required");
    expect(
      validateStartupCommandDraft({
        ...EMPTY_STARTUP_COMMAND_DRAFT,
        name: "Tunnel",
        command: "   ",
      }),
    ).toBe("command_required");
    expect(
      validateStartupCommandDraft({
        ...EMPTY_STARTUP_COMMAND_DRAFT,
        name: "Tunnel",
        command: "cloudflared tunnel run",
      }),
    ).toBeNull();
    expect(
      validateStartupCommandDraft(
        {
          ...EMPTY_STARTUP_COMMAND_DRAFT,
          name: "Tunnel",
          command: "cloudflared tunnel run",
        },
        { existingCount: 20, isNew: true },
      ),
    ).toBe("limit_reached");
  });

  it("creates, updates, toggles, and removes startup commands", () => {
    const template = STARTUP_COMMAND_TEMPLATES[0]!;
    const added = upsertStartupCommand([], template.draft, null, () =>
      createStartupCommandId([], template.draft.name),
    );
    expect(added).toHaveLength(1);
    expect(added[0]?.id).toBe(StartupCommandId.make("cloudflare-tunnel"));
    expect(added[0]?.restartOnFailure).toBe(true);
    expect(createStartupCommandId(added, "Cloudflare Tunnel")).toBe("cloudflare-tunnel-2");

    const edited = upsertStartupCommand(
      added,
      { ...draftFromStartupCommand(added[0]!), mode: "oneshot", restartOnFailure: true },
      added[0]!.id,
      () => "unused",
    );
    expect(edited[0]?.mode).toBe("oneshot");
    expect(edited[0]?.restartOnFailure).toBe(false);

    const disabled = toggleStartupCommandEnabled(edited, added[0]!.id, false);
    expect(disabled[0]?.enabled).toBe(false);
    expect(sameStartupCommands(edited, disabled)).toBe(false);

    const removed = removeStartupCommand(disabled, added[0]!.id);
    expect(removed).toEqual([]);
  });

  it("computes control button availability by phase", () => {
    expect(startupCommandControlAvailability(undefined)).toEqual({
      canStart: true,
      canStop: false,
      canRestart: false,
    });
    expect(startupCommandControlAvailability("running")).toEqual({
      canStart: false,
      canStop: true,
      canRestart: true,
    });
    expect(startupCommandControlAvailability("restarting")).toEqual({
      canStart: false,
      canStop: true,
      canRestart: true,
    });
    expect(startupCommandControlAvailability("failed")).toEqual({
      canStart: true,
      canStop: false,
      canRestart: false,
    });
  });
});
