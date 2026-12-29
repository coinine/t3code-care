import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

interface WorkingTreeCheckoutRef {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

const listeners = new Set<(checkout: WorkingTreeCheckoutRef) => void>();

export function notifyWorkingTreeCountsDirty(environmentId: EnvironmentId, cwd: string): void {
  if (listeners.size === 0) return;
  const checkout: WorkingTreeCheckoutRef = { environmentId, cwd };
  for (const listener of listeners) {
    listener(checkout);
  }
}

export function subscribeWorkingTreeCountsDirty(
  listener: (checkout: WorkingTreeCheckoutRef) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
