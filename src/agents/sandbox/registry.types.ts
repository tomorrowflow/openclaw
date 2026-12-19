import type { SandboxContainerEngineTarget } from "./container-engine.js";

export type SandboxRegistryEntry = {
  containerName: string;
  backendId?: string;
  backendTarget?: SandboxContainerEngineTarget;
  runtimeLabel?: string;
  sessionKey: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  image: string;
  configLabelKind?: string;
  configHash?: string;
  workspaceDir?: string;
  workspaceSource?: "managed-worktree";
  /**
   * Gateway-local container->host mounts this container was created with.
   * Readers outside the container (Control UI file browsing) resolve container
   * paths against these rather than re-deriving them from current config, which
   * can already describe a container that has not been recreated yet.
   */
  mounts?: { hostPath: string; containerPath: string }[];
  /** Last-use stamp whose container was stopped; later admissions invalidate this fact. */
  idleStoppedAtLastUsedMs?: number;
  runtimeState?: "pending" | "ready" | "removing" | "removing-pending";
};

export type SandboxRegistry = {
  entries: SandboxRegistryEntry[];
};

export type SandboxBrowserRegistryEntry = {
  workspaceDir?: string;
  containerName: string;
  sessionKey: string;
  createdAtMs: number;
  lastUsedAtMs: number;
  image: string;
  configHash?: string;
  cdpPort: number;
  noVncPort?: number;
};

export type SandboxBrowserRegistry = {
  entries: SandboxBrowserRegistryEntry[];
};
