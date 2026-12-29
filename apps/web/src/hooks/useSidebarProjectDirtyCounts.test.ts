import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_SIDEBAR_PROJECT_DIRTY_INDICATOR,
  DEFAULT_UNIFIED_SETTINGS,
} from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import {
  checkoutCountKey,
  chunkWorkingTreeCwds,
  collectProjectDirtyTargets,
  formatProjectDirtyCount,
  mergeWorkingTreeCounts,
  resolveProjectGroupDirtyCount,
} from "./useSidebarProjectDirtyCounts";

const LOCAL_ENV = "env-local" as EnvironmentId;
const REMOTE_ENV = "env-remote" as EnvironmentId;

function makeGroup(
  members: Array<{
    readonly id: string;
    readonly environmentId: EnvironmentId;
    readonly workspaceRoot: string;
    readonly archivedAt?: string | null;
    readonly isScratch?: boolean;
  }>,
): SidebarProjectSnapshot {
  const first = members[0]!;
  return {
    id: first.id as ProjectId,
    environmentId: first.environmentId,
    title: first.id,
    workspaceRoot: first.workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: first.archivedAt ?? null,
    ...(first.isScratch ? { isScratch: true as const } : {}),
    projectKey: `group:${first.id}`,
    displayName: first.id,
    groupedProjectCount: members.length,
    environmentPresence: "local-only",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    memberProjects: members.map((member) => ({
      id: member.id as ProjectId,
      environmentId: member.environmentId,
      title: member.id,
      workspaceRoot: member.workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: member.archivedAt ?? null,
      ...(member.isScratch ? { isScratch: true as const } : {}),
      physicalProjectKey: `${member.environmentId}:${member.id}`,
      environmentLabel: null,
    })),
    memberProjectRefs: members.map((member) => ({
      environmentId: member.environmentId,
      projectId: member.id as ProjectId,
    })),
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

describe("useSidebarProjectDirtyCounts helpers", () => {
  it("defaults sidebarProjectDirtyIndicator to off", () => {
    expect(DEFAULT_SIDEBAR_PROJECT_DIRTY_INDICATOR).toBe("off");
    expect(DEFAULT_UNIFIED_SETTINGS.sidebarProjectDirtyIndicator).toBe("off");
  });

  it("collects unique active non-scratch targets for connected environments only", () => {
    const groups = [
      makeGroup([
        { id: "a", environmentId: LOCAL_ENV, workspaceRoot: "/repo/a" },
        { id: "a-dup", environmentId: LOCAL_ENV, workspaceRoot: "/repo/a" },
        { id: "remote-a", environmentId: REMOTE_ENV, workspaceRoot: "/srv/a" },
      ]),
      makeGroup([
        {
          id: "archived",
          environmentId: LOCAL_ENV,
          workspaceRoot: "/repo/archived",
          archivedAt: "2026-02-01T00:00:00.000Z",
        },
      ]),
      makeGroup([
        {
          id: "scratch",
          environmentId: LOCAL_ENV,
          workspaceRoot: "/repo/scratch",
          isScratch: true,
        },
      ]),
    ];

    const connected = collectProjectDirtyTargets(groups, new Set([LOCAL_ENV]));
    expect([...connected.entries()]).toEqual([[LOCAL_ENV, ["/repo/a"]]]);

    const both = collectProjectDirtyTargets(groups, new Set([LOCAL_ENV, REMOTE_ENV]));
    expect([...both.entries()]).toEqual([
      [LOCAL_ENV, ["/repo/a"]],
      [REMOTE_ENV, ["/srv/a"]],
    ]);
  });

  it("chunks cwds by batch limit", () => {
    expect(chunkWorkingTreeCwds([], 2)).toEqual([]);
    expect(chunkWorkingTreeCwds(["a", "b", "c", "d", "e"], 2)).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e"],
    ]);
  });

  it("merges counts without allocating when unchanged and clears cleaned or non-repo entries", () => {
    const initial = new Map<string, number>();
    const updated = mergeWorkingTreeCounts(initial, LOCAL_ENV, [
      { cwd: "/repo/a", isRepo: true, changedFileCount: 20 },
      { cwd: "/repo/clean", isRepo: true, changedFileCount: 0 },
      { cwd: "/repo/plain", isRepo: false, changedFileCount: 4 },
    ]);
    expect(updated.get(checkoutCountKey(LOCAL_ENV, "/repo/a"))).toBe(20);
    expect(updated.has(checkoutCountKey(LOCAL_ENV, "/repo/clean"))).toBe(false);
    expect(updated.has(checkoutCountKey(LOCAL_ENV, "/repo/plain"))).toBe(false);

    const same = mergeWorkingTreeCounts(updated, LOCAL_ENV, [
      { cwd: "/repo/a", isRepo: true, changedFileCount: 20 },
    ]);
    expect(same).toBe(updated);

    const cleared = mergeWorkingTreeCounts(updated, LOCAL_ENV, [
      { cwd: "/repo/a", isRepo: true, changedFileCount: 0 },
    ]);
    expect(cleared.size).toBe(0);
  });

  it("resolves group totals and formats counts cleanly", () => {
    const group = makeGroup([
      { id: "a", environmentId: LOCAL_ENV, workspaceRoot: "/repo/a" },
      { id: "a-copy", environmentId: LOCAL_ENV, workspaceRoot: "/repo/a" },
      { id: "remote-a", environmentId: REMOTE_ENV, workspaceRoot: "/srv/a" },
    ]);
    const counts = new Map<string, number>([
      [checkoutCountKey(LOCAL_ENV, "/repo/a"), 12],
      [checkoutCountKey(REMOTE_ENV, "/srv/a"), 8],
    ]);
    expect(resolveProjectGroupDirtyCount(group, counts)).toBe(20);
    expect(formatProjectDirtyCount(1)).toBe("1");
    expect(formatProjectDirtyCount(99)).toBe("99");
    expect(formatProjectDirtyCount(100)).toBe("99+");
  });
});
