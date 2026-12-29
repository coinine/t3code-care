import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  VCS_WORKING_TREE_COUNTS_MAX_CWDS,
  type VcsWorkingTreeCountEntry,
} from "@t3tools/contracts/git";
import type { SidebarProjectDirtyIndicator } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect, useRef, useState } from "react";

import { subscribeDocumentReturn } from "../lib/documentActivity";
import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { useAtomCommand } from "../state/use-atom-command";
import { vcsEnvironment } from "../state/vcs";
import { subscribeWorkingTreeCountsDirty } from "../state/vcsDirtySignal";
import { useStableCallback } from "./useStableCallback";

const EMPTY_COUNTS_MAP: ReadonlyMap<string, number> = new Map();
const TARGET_CHANGE_DEBOUNCE_MS = 150;
const FOCUS_REFRESH_DEBOUNCE_MS = 250;
const FOCUS_REFRESH_COOLDOWN_MS = 10_000;

export function checkoutCountKey(environmentId: EnvironmentId, cwd: string): string {
  return `${environmentId}\0${cwd}`;
}

export function collectProjectDirtyTargets(
  groups: ReadonlyArray<SidebarProjectSnapshot>,
  connectedEnvironmentIds?: ReadonlySet<EnvironmentId>,
): ReadonlyMap<EnvironmentId, readonly string[]> {
  const cwdsByEnvironment = new Map<EnvironmentId, Set<string>>();
  for (const group of groups) {
    for (const member of group.memberProjects) {
      if (member.archivedAt || member.isScratch) continue;
      const cwd = member.workspaceRoot.trim();
      if (cwd.length === 0) continue;
      if (connectedEnvironmentIds && !connectedEnvironmentIds.has(member.environmentId)) continue;
      let set = cwdsByEnvironment.get(member.environmentId);
      if (!set) {
        set = new Set();
        cwdsByEnvironment.set(member.environmentId, set);
      }
      set.add(cwd);
    }
  }
  const result = new Map<EnvironmentId, readonly string[]>();
  for (const [environmentId, cwds] of cwdsByEnvironment) {
    result.set(environmentId, [...cwds]);
  }
  return result;
}

export function chunkWorkingTreeCwds(
  cwds: readonly string[],
  maxChunkSize = VCS_WORKING_TREE_COUNTS_MAX_CWDS,
): ReadonlyArray<readonly string[]> {
  if (cwds.length === 0) return [];
  const size = Math.max(1, maxChunkSize);
  const chunks: Array<readonly string[]> = [];
  for (let index = 0; index < cwds.length; index += size) {
    chunks.push(cwds.slice(index, index + size));
  }
  return chunks;
}

export function mergeWorkingTreeCounts(
  previous: ReadonlyMap<string, number>,
  environmentId: EnvironmentId,
  entries: ReadonlyArray<VcsWorkingTreeCountEntry>,
): ReadonlyMap<string, number> {
  let next: Map<string, number> | null = null;
  for (const entry of entries) {
    const key = checkoutCountKey(environmentId, entry.cwd);
    const count = entry.isRepo ? entry.changedFileCount : 0;
    const existing = previous.get(key);
    if (count === 0) {
      if (existing !== undefined) {
        next ??= new Map(previous);
        next.delete(key);
      }
    } else if (existing !== count) {
      next ??= new Map(previous);
      next.set(key, count);
    }
  }
  return next ?? previous;
}

export function resolveProjectGroupDirtyCount(
  group: SidebarProjectSnapshot,
  countsByCheckout: ReadonlyMap<string, number>,
): number {
  if (countsByCheckout.size === 0) return 0;
  const seen = new Set<string>();
  let total = 0;
  for (const member of group.memberProjects) {
    if (member.archivedAt || member.isScratch) continue;
    const cwd = member.workspaceRoot.trim();
    if (cwd.length === 0) continue;
    const key = checkoutCountKey(member.environmentId, cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    total += countsByCheckout.get(key) ?? 0;
  }
  return total;
}

export function formatProjectDirtyCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

function serializeTargets(targets: ReadonlyMap<EnvironmentId, readonly string[]>): string {
  const keys: Array<string> = [];
  for (const [environmentId, cwds] of targets) {
    for (const cwd of cwds) {
      keys.push(checkoutCountKey(environmentId, cwd));
    }
  }
  keys.sort();
  return keys.join("\n");
}

function parseTargetsSignature(signature: string): ReadonlyMap<EnvironmentId, readonly string[]> {
  if (signature.length === 0) return new Map();
  const byEnvironment = new Map<EnvironmentId, Array<string>>();
  for (const line of signature.split("\n")) {
    const sep = line.indexOf("\0");
    if (sep <= 0 || sep >= line.length - 1) continue;
    const environmentId = line.slice(0, sep) as EnvironmentId;
    const cwd = line.slice(sep + 1);
    let list = byEnvironment.get(environmentId);
    if (!list) {
      list = [];
      byEnvironment.set(environmentId, list);
    }
    list.push(cwd);
  }
  return byEnvironment;
}

export function useSidebarProjectDirtyCounts(input: {
  readonly mode: SidebarProjectDirtyIndicator;
  readonly groups: ReadonlyArray<SidebarProjectSnapshot> | null;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly workingCheckoutKeys: ReadonlySet<string>;
}): ReadonlyMap<string, number> {
  const enabled = input.mode !== "off" && input.groups !== null && input.groups.length > 0;
  const connectedSet = enabled ? new Set(input.connectedEnvironmentIds) : undefined;
  const targets =
    enabled && input.groups !== null
      ? collectProjectDirtyTargets(input.groups, connectedSet)
      : new Map<EnvironmentId, readonly string[]>();
  const targetsSignature = enabled ? serializeTargets(targets) : "";
  const workingSignature = enabled ? [...input.workingCheckoutKeys].sort().join("\n") : "";

  const [countsByCheckout, setCountsByCheckout] =
    useState<ReadonlyMap<string, number>>(EMPTY_COUNTS_MAP);
  const readWorkingTreeCounts = useAtomCommand(vcsEnvironment.workingTreeCounts, {
    reportFailure: false,
  });
  const lastFullRefreshAtRef = useRef(0);
  const enabledGenerationRef = useRef(0);
  const previousWorkingKeysRef = useRef<ReadonlySet<string>>(new Set());
  const activeTargetKeysRef = useRef<ReadonlySet<string>>(new Set());

  const fetchTargets = useStableCallback(
    async (
      targetsToFetch: ReadonlyMap<EnvironmentId, readonly string[]>,
      generation: number,
      markFullRefresh: boolean,
    ) => {
      if (targetsToFetch.size === 0) return;
      if (markFullRefresh) {
        lastFullRefreshAtRef.current = Date.now();
      }
      const requests: Array<Promise<void>> = [];
      for (const [environmentId, cwds] of targetsToFetch) {
        for (const chunk of chunkWorkingTreeCwds(cwds)) {
          requests.push(
            readWorkingTreeCounts({
              environmentId,
              input: { cwds: [...chunk] },
            })
              .then((result) => {
                if (enabledGenerationRef.current !== generation) return;
                if (!AsyncResult.isSuccess(result)) return;
                const entries = result.value.entries;
                setCountsByCheckout((previous) =>
                  mergeWorkingTreeCounts(previous, environmentId, entries),
                );
              })
              .catch(() => undefined),
          );
        }
      }
      await Promise.allSettled(requests);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window return and VCS mutation listeners to passively refresh external git working tree counts while enabled
  useEffect(() => {
    enabledGenerationRef.current += 1;
    const generation = enabledGenerationRef.current;

    if (!enabled || targetsSignature.length === 0) {
      activeTargetKeysRef.current = new Set();
      return;
    }

    const parsedTargets = parseTargetsSignature(targetsSignature);
    const keySet = new Set<string>();
    for (const [environmentId, cwds] of parsedTargets) {
      for (const cwd of cwds) {
        keySet.add(checkoutCountKey(environmentId, cwd));
      }
    }
    activeTargetKeysRef.current = keySet;

    let focusTimer: number | null = null;
    const initialTimer = window.setTimeout(() => {
      void fetchTargets(parsedTargets, generation, true);
    }, TARGET_CHANGE_DEBOUNCE_MS);

    const stopDocumentReturn = subscribeDocumentReturn(() => {
      if (focusTimer !== null) {
        window.clearTimeout(focusTimer);
      }
      focusTimer = window.setTimeout(() => {
        focusTimer = null;
        if (Date.now() - lastFullRefreshAtRef.current < FOCUS_REFRESH_COOLDOWN_MS) return;
        void fetchTargets(parsedTargets, generation, true);
      }, FOCUS_REFRESH_DEBOUNCE_MS);
    });

    const stopVcsDirty = subscribeWorkingTreeCountsDirty(({ environmentId, cwd }) => {
      const key = checkoutCountKey(environmentId, cwd);
      if (!activeTargetKeysRef.current.has(key)) return;
      void fetchTargets(new Map([[environmentId, [cwd]]]), generation, false);
    });

    return () => {
      window.clearTimeout(initialTimer);
      if (focusTimer !== null) {
        window.clearTimeout(focusTimer);
      }
      stopDocumentReturn();
      stopVcsDirty();
    };
  }, [enabled, targetsSignature, fetchTargets]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers a targeted external git working tree count refresh when a project finishes an active turn
  useEffect(() => {
    if (!enabled) {
      previousWorkingKeysRef.current = new Set();
      return;
    }
    const currentWorkingKeys =
      workingSignature.length === 0 ? new Set<string>() : new Set(workingSignature.split("\n"));
    const previous = previousWorkingKeysRef.current;
    const finishedByEnvironment = new Map<EnvironmentId, Array<string>>();
    for (const key of previous) {
      if (currentWorkingKeys.has(key)) continue;
      if (!activeTargetKeysRef.current.has(key)) continue;
      const sep = key.indexOf("\0");
      if (sep <= 0 || sep >= key.length - 1) continue;
      const environmentId = key.slice(0, sep) as EnvironmentId;
      const cwd = key.slice(sep + 1);
      let list = finishedByEnvironment.get(environmentId);
      if (!list) {
        list = [];
        finishedByEnvironment.set(environmentId, list);
      }
      list.push(cwd);
    }
    previousWorkingKeysRef.current = currentWorkingKeys;
    if (finishedByEnvironment.size > 0) {
      void fetchTargets(finishedByEnvironment, enabledGenerationRef.current, false);
    }
  }, [enabled, workingSignature, fetchTargets]);

  return enabled ? countsByCheckout : EMPTY_COUNTS_MAP;
}
