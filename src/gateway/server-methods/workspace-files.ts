import path from "node:path";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { detectMime } from "@openclaw/media-core/mime";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  SessionFileBrowserEntry,
  SessionFileBrowserResult,
  SessionFileEntry,
  SessionFileRelevance,
} from "../../../packages/gateway-protocol/src/index.js";
import { SANDBOX_STATE_DIR } from "../../agents/sandbox/constants.js";
import { resolveSandboxContainerPathMount } from "../../agents/sandbox/fs-paths.js";
import { resolveSandboxHostPathViaExistingAncestor } from "../../agents/sandbox/host-paths.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { insideGitCheckout } from "../../agents/worktrees/git.js";
import type { WorkspaceObservationRoot } from "../../infra/fs-safe-copy-worker-contract.js";
import {
  assertFsSafeFilesystemSuccess,
  runFsSafeFilesystemTask,
} from "../../infra/fs-safe-filesystem-worker.js";
import { FsSafeError, withTimeout } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { probeWorkspaceFile } from "../../infra/workspace-file-observation.js";
import { BROWSER_IMAGE_MIME_TYPES } from "../../shared/browser-image-mime-types.js";
import { isWorkspaceScratchPath, SCRATCH_EXPIRED_MESSAGE } from "../../shared/scratch-expiry.js";
import type { ReadFileConflict } from "../worker-environments/local-workspace-types.js";
import { WORKSPACE_PREVIEW_MAX_BYTES } from "../workspace-file-limits.js";
import {
  openSessionFileReadCandidate,
  resolveSandboxContainerFilePath,
  resolveSessionFileReadCandidate,
  resolveSessionRootFilePath,
  type SessionFileReadBoundary,
  type SessionSandboxPaths,
} from "./session-file-read.js";
import {
  MAX_SEARCH_ENTRIES,
  SEARCH_IGNORED_DIRS,
  SEARCH_INCOMPLETE_DIRS,
  searchWorkspaceEntries,
} from "./workspace-file-search.js";
import {
  decodeUtf8Strict,
  listWorkspacePath,
  literalHomeRelativePath,
  literalWorkspaceRelativePath,
  normalizeRelativePath,
  normalizeWorkspaceRelativePath,
  openWorkspaceRoot,
  readWorkspaceFile,
  readWorkspaceFilePrefix,
  resolveWorkspacePath,
  sortWorkspaceEntries,
  statWorkspacePath,
  toUpdatedAtMs,
  toWorkspaceBrowserEntry,
  type WorkspaceRoot,
  updateWorkspaceFile,
  type WorkspaceFileUpdateResult,
  workspaceRelativePath,
} from "./workspace-fs.js";

export type TouchedFile = { path: string; kind: "modified" | "read" };
export type LoadedSessionFiles = SessionFileReadBoundary & {
  diffCwd?: string;
  files: TouchedFile[];
};
const MAX_BROWSER_ENTRIES = 250;
const MAX_FILE_NAME_SEARCH_DIRECTORIES = 32;
const MAX_FILE_NAME_SEARCH_MS = 100;
const FILE_NAME_SEARCH_TIMED_OUT = new Error("Workspace filename search timed out");
const MIME_SNIFF_PREFIX_BYTES = 4_100;
const DETECTED_TEXT_MIME_TYPES = new Set([
  "application/rtf",
  "application/xml",
  "application/x-ms-regedit",
  "model/stl",
]);

type ActivityPathResolver = (filePath: string, cwd: string) => string;

function resolveTouchedFilePath(params: {
  root: string | undefined;
  fileRoot: string | undefined;
  filePath: string;
  sandbox?: SessionSandboxPaths;
  resolveActivity?: ActivityPathResolver;
}): string | undefined {
  if (!params.resolveActivity) {
    return resolveSessionRootFilePath(params, params.filePath);
  }
  if (!params.root) {
    return undefined;
  }
  const resolved = params.resolveActivity(params.filePath, params.fileRoot ?? params.root);
  return isPathInside(params.root, resolved) ? resolved : undefined;
}

export function resolveFileRoot(params: {
  root: string | undefined;
  spawnedCwd: string | undefined;
}): string | undefined {
  if (!params.root) {
    return undefined;
  }
  if (!params.spawnedCwd) {
    return params.root;
  }
  const resolvedCwd = path.resolve(params.spawnedCwd);
  const resolvedRoot = path.resolve(params.root);
  return isPathInside(resolvedRoot, resolvedCwd) ? params.spawnedCwd : params.root;
}

function buildSessionRelevanceMap(
  files: readonly TouchedFile[],
  root: string | undefined,
  fileRoot: string | undefined,
  sandbox?: SessionSandboxPaths,
  resolveActivity?: ActivityPathResolver,
): Map<string, SessionFileRelevance> {
  const relevance = new Map<string, SessionFileRelevance>();
  if (!root) {
    for (const file of files) {
      relevance.set(normalizeRelativePath(file.path), file.kind);
    }
    return relevance;
  }
  for (const file of files) {
    const resolved = resolveTouchedFilePath({
      root,
      fileRoot,
      filePath: file.path,
      sandbox,
      resolveActivity,
    });
    if (!resolved) {
      continue;
    }
    relevance.set(workspaceRelativePath(root, resolved), file.kind);
  }
  return relevance;
}

function displayNameForPath(filePath: string): string {
  return path.basename(filePath) || filePath;
}

function isDetectedTextMime(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType.endsWith("+xml") ||
    DETECTED_TEXT_MIME_TYPES.has(mimeType)
  );
}

export async function populateSessionFilePreview(
  entry: SessionFileEntry,
  buffer: Buffer,
): Promise<void> {
  const mimeType = await detectMime({ buffer });
  if (mimeType && BROWSER_IMAGE_MIME_TYPES.has(mimeType)) {
    entry.mimeType = mimeType;
    entry.contentEncoding = "base64";
    entry.previewKind = "image";
    entry.content = buffer.toString("base64");
    return;
  }
  const text = decodeUtf8Strict(buffer);
  if ((!mimeType || isDetectedTextMime(mimeType)) && text !== undefined) {
    entry.mimeType = mimeType ?? "text/plain";
    entry.contentEncoding = "utf8";
    entry.previewKind = "text";
    entry.content = text;
    entry.hash = sha256Hex(buffer);
    return;
  }
  entry.previewKind = "unsupported";
  if (mimeType) {
    entry.mimeType = mimeType;
  }
}

async function toSessionFileEntry(
  touched: TouchedFile,
  root: string | undefined,
  fileRoot: string | undefined,
  opts: {
    includeContent?: boolean;
    admitRead?: boolean;
    workspaceRoot?: WorkspaceRoot;
    readRoot?: string;
    readFileConflict?: ReadFileConflict;
    assertCurrent?: () => void;
    authorizeHostRead?: () => Promise<boolean>;
    onOutsideBoundary?: () => void;
    sandbox?: SessionSandboxPaths;
    resolvedPath?: string;
  } = {},
): Promise<SessionFileEntry | undefined> {
  const candidate = await resolveSessionFileReadCandidate(
    {
      root,
      fileRoot,
      readRoot: opts.readRoot,
      authorizeHostRead: opts.authorizeHostRead,
      sandbox: opts.sandbox,
    },
    opts.resolvedPath ?? touched.path,
  );
  const base = {
    path: touched.path,
    name: displayNameForPath(touched.path),
    kind: touched.kind,
  } satisfies Pick<SessionFileEntry, "path" | "name" | "kind">;
  if (!candidate || candidate === "outside_session_boundary") {
    if (candidate === "outside_session_boundary") {
      opts.onOutsideBoundary?.();
    }
    return { ...base, missing: true };
  }
  if (opts.admitRead && (candidate.outside || !getAgentWorkspaceAccess(candidate.root))) {
    opts.assertCurrent?.();
    const probe = {
      ...(candidate.outside ? {} : { rootDir: candidate.root }),
      path: candidate.outside ? candidate.absolutePath : candidate.path,
    };
    let probeStat;
    if (candidate.outside || process.platform === "win32") {
      const reply = await runFsSafeFilesystemTask({
        type: "probe-workspace-file",
        nativeMode: getFsSafeNativeConfig().mode,
        ...probe,
      });
      assertFsSafeFilesystemSuccess(reply);
      probeStat = reply.stat;
    } else {
      probeStat = await probeWorkspaceFile(probe);
    }
    opts.assertCurrent?.();
    return probeStat
      ? {
          ...base,
          ...(candidate.outside ? { path: candidate.absolutePath } : {}),
          workspacePath: candidate.outside
            ? candidate.absolutePath
            : literalWorkspaceRelativePath(normalizeWorkspaceRelativePath(candidate.path)),
          missing: false,
          size: probeStat.size,
          updatedAtMs: toUpdatedAtMs(probeStat.mtimeMs),
        }
      : { ...base, missing: true };
  }
  const target = await openSessionFileReadCandidate(candidate);
  if (!target) {
    return { ...base, missing: true };
  }
  const browserPath = target.path;
  const readRoot = target.outside ? target.root : (opts.workspaceRoot ?? target.root);
  const stat = await statWorkspacePath(readRoot, browserPath, opts.assertCurrent);
  if (stat?.isDirectory && !opts.includeContent) {
    return undefined;
  }
  if (!stat?.isFile) {
    return {
      ...base,
      name:
        !stat && isWorkspaceScratchPath(target.absolutePath)
          ? `${SCRATCH_EXPIRED_MESSAGE}: ${base.name}`
          : base.name,
      missing: true,
    };
  }
  const entry: SessionFileEntry = {
    ...base,
    ...(target.outside ? { path: target.absolutePath } : {}),
    workspacePath: target.outside
      ? target.absolutePath
      : literalWorkspaceRelativePath(normalizeWorkspaceRelativePath(browserPath)),
    missing: false,
    size: stat.size,
    updatedAtMs: toUpdatedAtMs(stat.mtimeMs),
  };
  if (!opts.includeContent) {
    if (opts.admitRead && !(await readWorkspaceFilePrefix(readRoot, browserPath, 1))) {
      return { ...base, missing: true };
    }
    return entry;
  }
  const inline = stat.size <= WORKSPACE_PREVIEW_MAX_BYTES;
  const read = inline
    ? await readWorkspaceFile(readRoot, browserPath, { assertCurrent: opts.assertCurrent })
    : await readWorkspaceFilePrefix(readRoot, browserPath, MIME_SNIFF_PREFIX_BYTES);
  if (!read) {
    return { ...base, missing: true };
  }
  if (read === "too-large" || read === "unsupported") {
    return entry;
  }
  entry.workspacePath = target.outside
    ? target.absolutePath
    : literalWorkspaceRelativePath(read.canonicalPath);
  entry.size = read.stat.size;
  entry.updatedAtMs = toUpdatedAtMs(read.stat.mtimeMs);
  if (inline) {
    await populateSessionFilePreview(entry, read.buffer);
    if (read.readOnly || target.outside) {
      delete entry.hash;
    } else if (
      entry.hash &&
      root &&
      opts.readFileConflict &&
      opts.readRoot &&
      opts.readRoot !== root
    ) {
      const pending = await opts.readFileConflict();
      if (!pending) {
        return entry;
      }
      const { managedFileVersion } = await import("./sessions-file-managed-write.js");
      const version =
        read.stat.mode !== undefined && pending.paths.includes(read.canonicalPath)
          ? await managedFileVersion(
              root,
              read.canonicalPath,
              pending.ref,
              entry.hash,
              read.stat.mode,
              opts.assertCurrent,
            )
          : undefined;
      if (version) {
        entry.hash = version.hash;
      } else {
        delete entry.hash;
      }
    }
  } else {
    const mimeType = await detectMime({ buffer: read.buffer });
    const prefixIsText = decodeUtf8Strict(read.buffer) !== undefined;
    if (!prefixIsText || (mimeType && !isDetectedTextMime(mimeType))) {
      entry.previewKind = "unsupported";
      if (mimeType) {
        entry.mimeType = mimeType;
      }
    }
  }
  return entry;
}

function resolveSessionFileCandidates(params: {
  root: string;
  fileRoot: string | undefined;
  filePath: string;
  sandbox?: SessionSandboxPaths;
}): string[] {
  const homeReference = (path.sep === "\\" ? /^~(?:$|[\\/])/ : /^~(?:$|\/)/).test(params.filePath);
  return [
    resolveTouchedFilePath(params),
    homeReference ? undefined : resolveWorkspacePath(params.root, params.filePath),
  ].filter((candidate, index, all): candidate is string => {
    return candidate !== undefined && all.indexOf(candidate) === index;
  });
}

type WorkspaceFileSearchBudget = { directories: number; entries: number; deadline?: number };

export function createWorkspaceFileSearchBudget(): WorkspaceFileSearchBudget {
  return { directories: MAX_FILE_NAME_SEARCH_DIRECTORIES, entries: MAX_SEARCH_ENTRIES };
}

export async function searchWorkspaceFileNames(params: {
  rootDir: string;
  names: ReadonlySet<string>;
  budget: WorkspaceFileSearchBudget;
  assertCurrent: () => void;
}): Promise<Map<string, string | null> | undefined> {
  const { rootDir, names, budget, assertCurrent } = params;
  const deadline = (budget.deadline ??=
    performance.timeOrigin + performance.now() + MAX_FILE_NAME_SEARCH_MS);
  const matches = new Map<string, string | null>();
  let rootIdentity: WorkspaceObservationRoot | undefined;
  const pending = [""];
  for (const directory of pending) {
    const remaining = Math.ceil(deadline - (performance.timeOrigin + performance.now()));
    if (budget.directories <= 0 || budget.entries <= 0 || remaining <= 0) {
      return undefined;
    }
    budget.directories--;
    assertCurrent();
    const reply = await withTimeout(
      runFsSafeFilesystemTask({
        type: "inspect-workspace-directory",
        nativeMode: getFsSafeNativeConfig().mode,
        rootDir,
        rootIdentity,
        path: literalHomeRelativePath(directory) || ".",
        maxEntries: budget.entries,
        deadline,
      }),
      remaining,
      { createError: () => FILE_NAME_SEARCH_TIMED_OUT },
    ).catch((error: unknown) => {
      if (error !== FILE_NAME_SEARCH_TIMED_OUT) {
        throw error;
      }
      return undefined;
    });
    assertCurrent();
    if (!reply) {
      return undefined;
    }
    assertFsSafeFilesystemSuccess(reply);
    const { listing } = reply;
    if (!listing || performance.timeOrigin + performance.now() >= deadline) {
      budget.entries = 0;
      return undefined;
    }
    rootIdentity = listing.rootIdentity;
    budget.entries -= listing.entries.length;
    for (const { name, isDirectory, isFile } of listing.entries) {
      const relative = directory ? `${directory}/${name}` : name;
      if (isDirectory) {
        if (SEARCH_INCOMPLETE_DIRS.has(name)) {
          return undefined;
        }
        if (!SEARCH_IGNORED_DIRS.has(name)) {
          pending.push(relative);
        }
      } else if (isFile && names.has(name)) {
        matches.set(name, matches.has(name) ? null : relative);
      }
    }
  }
  return matches;
}

/** Reveal-in-workspace hands browsing the same path a file link carried. */
function toBrowserRequestPath(params: {
  root: string;
  path?: string;
  sandbox?: SessionSandboxPaths;
}): string {
  const requested = params.path ?? "";
  if (params.sandbox && path.posix.isAbsolute(requested.replaceAll("\\", "/"))) {
    const resolved = resolveSandboxContainerFilePath({
      root: params.root,
      filePath: requested,
      sandbox: params.sandbox,
    });
    if (resolved) {
      return workspaceRelativePath(params.root, resolved);
    }
  }
  return normalizeWorkspaceRelativePath(requested);
}

export async function listSessionWorkspaceFiles(
  params: LoadedSessionFiles & {
    path?: string;
    search?: string;
    assertCurrent?: () => void;
    resolveActivity?: ActivityPathResolver;
  },
) {
  const root = params.root;
  const { resolveActivity } = params;
  const activityPath = (file: TouchedFile) =>
    resolveTouchedFilePath({
      root,
      fileRoot: params.fileRoot,
      filePath: file.path,
      sandbox: params.sandbox,
      resolveActivity,
    });
  const workspaceRoot = root ? await openWorkspaceRoot(params.readRoot ?? root) : undefined;
  const gitCheckout =
    workspaceRoot && "access" in workspaceRoot
      ? undefined
      : params.diffCwd
        ? await insideGitCheckout(params.diffCwd)
        : undefined;
  const allowOutside =
    root &&
    params.files.some((file) => !activityPath(file)) &&
    (await params.authorizeHostRead?.());
  const workspaceFiles =
    root && !allowOutside
      ? params.files.filter((file) => Boolean(activityPath(file)))
      : params.files;
  const files = await Promise.all(
    workspaceFiles.map((file) =>
      toSessionFileEntry(file, params.root, params.fileRoot, {
        workspaceRoot,
        assertCurrent: params.assertCurrent,
        authorizeHostRead: params.authorizeHostRead,
        sandbox: params.sandbox,
        ...(resolveActivity && root ? { resolvedPath: activityPath(file) } : {}),
      }),
    ),
  );
  const { assertCurrent, fileRoot, path: requestedPath, search: requestedSearch } = params;
  const browser = await (async (): Promise<SessionFileBrowserResult | undefined> => {
    if (!root) {
      return undefined;
    }
    const search = normalizeOptionalString(requestedSearch);
    const relevance = buildSessionRelevanceMap(
      workspaceFiles,
      root,
      fileRoot,
      params.sandbox,
      resolveActivity,
    );
    const readRoot = workspaceRoot ?? root;
    if (search) {
      const { entries, truncated } = (
        await searchWorkspaceEntries(readRoot, [search], relevance, assertCurrent)
      )[0]!;
      return {
        path: "",
        search,
        entries: sortWorkspaceEntries(entries),
        ...(truncated ? { truncated } : {}),
      };
    }
    const browserPath = toBrowserRequestPath({
      root,
      path: requestedPath,
      sandbox: params.sandbox,
    });
    const resolved = resolveWorkspacePath(root, browserPath);
    if (!resolved) {
      return undefined;
    }
    if (
      (browserPath || !workspaceRoot || "access" in workspaceRoot) &&
      !(await statWorkspacePath(readRoot, browserPath, assertCurrent))?.isDirectory
    ) {
      return undefined;
    }
    const dirents = await listWorkspacePath(readRoot, browserPath, assertCurrent);
    if (!dirents) {
      return undefined;
    }
    const visibleDirents = dirents
      .filter((dirent) => dirent.isFile || dirent.isDirectory)
      .toSorted((a, b) => {
        const aDir = !a.isFile && a.isDirectory;
        const bDir = !b.isFile && b.isDirectory;
        return aDir !== bDir ? (aDir ? -1 : 1) : a.name.localeCompare(b.name);
      });
    const entries = visibleDirents
      .slice(0, MAX_BROWSER_ENTRIES)
      .map((dirent) => {
        const entryPath = browserPath ? `${browserPath}/${dirent.name}` : dirent.name;
        return toWorkspaceBrowserEntry(entryPath, dirent, relevance);
      })
      .filter((entry): entry is SessionFileBrowserEntry => Boolean(entry));
    const parent = path.dirname(browserPath);
    return {
      path: literalWorkspaceRelativePath(browserPath),
      ...(browserPath
        ? { parentPath: parent === "." ? "" : literalWorkspaceRelativePath(parent) }
        : {}),
      entries,
      ...(visibleDirents.length > MAX_BROWSER_ENTRIES ? { truncated: true } : {}),
    };
  })();
  return {
    ...(root ? { root } : {}),
    ...(gitCheckout === undefined ? {} : { gitCheckout }),
    files: files.filter((file) => file !== undefined),
    ...(browser ? { browser } : {}),
  };
}

export async function getSessionWorkspaceFile(
  params: LoadedSessionFiles & {
    path: string;
    /** The caller's container spelling when `path` is already the prepared host path. */
    requestedPath?: string;
    assertCurrent?: () => void;
    includeContent?: boolean;
    readFileConflict?: ReadFileConflict;
    admitRead?: boolean;
  },
): Promise<{ root?: string; file?: SessionFileEntry; reason?: "outside_session_boundary" }> {
  const result = await getSessionRootFile(params);
  if (result.file && !result.file.missing) {
    return result;
  }
  const mounted = await getSandboxMountedFile({
    ...params,
    path: params.requestedPath ?? params.path,
  });
  return mounted ? { root: result.root, file: mounted } : result;
}

/**
 * A sandboxed agent also reads files whose mount source lives outside the
 * session root, such as the materialized skills workspace under the sandbox
 * state dir. The session root cannot serve those, so the preview opens the
 * mount's own host root instead; fs-safe containment then applies to what the
 * container was actually given. Only mounts sourced from the Gateway-owned
 * sandbox state dir qualify: custom binds keep daemon-host paths that may name
 * a different Gateway-local file, and widening previews to every operator bind
 * is not this fallback's job. The entry carries no hash, which keeps it
 * read-only: sessions.files.set still only writes inside the session root.
 */
async function getSandboxMountedFile(
  params: LoadedSessionFiles & { path: string; assertCurrent?: () => void },
): Promise<SessionFileEntry | undefined> {
  if (!params.sandbox) {
    return undefined;
  }
  const target = resolveSandboxContainerPathMount({
    containerPath: params.path,
    mounts: params.sandbox.mounts,
  });
  if (
    !target?.relativePath ||
    !isPathInside(
      resolveSandboxHostPathViaExistingAncestor(SANDBOX_STATE_DIR),
      resolveSandboxHostPathViaExistingAncestor(target.hostRoot),
    )
  ) {
    return undefined;
  }
  const touched = params.files.find((file) => file.path === params.path);
  const entry = await toSessionFileEntry(
    { path: target.relativePath, kind: touched?.kind ?? "read" },
    target.hostRoot,
    target.hostRoot,
    { includeContent: true, assertCurrent: params.assertCurrent },
  );
  if (!entry || entry.missing) {
    return undefined;
  }
  const { hash: _hash, workspacePath: _workspacePath, ...readOnly } = entry;
  return { ...readOnly, path: params.path };
}

async function getSessionRootFile(
  params: LoadedSessionFiles & {
    path: string;
    assertCurrent?: () => void;
    includeContent?: boolean;
    readFileConflict?: ReadFileConflict;
    admitRead?: boolean;
  },
): Promise<{ root?: string; file?: SessionFileEntry; reason?: "outside_session_boundary" }> {
  let outsideBoundary = false;
  const options = {
    readRoot: params.readRoot,
    readFileConflict: params.readFileConflict,
    includeContent: params.includeContent !== false,
    admitRead: params.admitRead,
    assertCurrent: params.assertCurrent,
    authorizeHostRead: params.authorizeHostRead,
    sandbox: params.sandbox,
    onOutsideBoundary: () => {
      outsideBoundary = true;
    },
  };
  let touched = params.files.find((file) => file.path === params.path);
  if (!touched) {
    if (!params.root) {
      return {};
    }
    const candidates = resolveSessionFileCandidates({
      root: params.root,
      fileRoot: params.fileRoot,
      filePath: params.path,
      sandbox: params.sandbox,
    });
    if (
      candidates.length > 0 &&
      resolveTouchedFilePath({
        root: params.root,
        fileRoot: params.fileRoot,
        filePath: params.path,
        sandbox: params.sandbox,
      })
    ) {
      const relevance = buildSessionRelevanceMap(
        params.files,
        params.root,
        params.fileRoot,
        params.sandbox,
      );
      for (const candidate of candidates) {
        const browserPath = workspaceRelativePath(params.root, candidate);
        const sessionKind = relevance.get(browserPath);
        const file = await toSessionFileEntry(
          {
            path: browserPath,
            kind: sessionKind === "modified" ? "modified" : "read",
          },
          params.root,
          params.root,
          { ...options, resolvedPath: candidate },
        );
        if (file && !file.missing) {
          return { root: params.root, file };
        }
      }
      return { root: params.root };
    }
    touched = { path: params.path, kind: "read" };
  }
  const file = await toSessionFileEntry(touched, params.root, params.fileRoot, options);
  return {
    ...(params.root ? { root: params.root } : {}),
    file,
    ...(outsideBoundary ? { reason: "outside_session_boundary" as const } : {}),
  };
}

export async function setSessionWorkspaceFile(params: {
  root?: string;
  fileRoot?: string;
  path: string;
  content: string;
  expectedHash: string;
  custody?: import("../worker-environments/local-workspace-types.js").LocalWorkspaceCustody;
  assertCurrent?: () => void;
  sandbox?: SessionSandboxPaths;
}) {
  if (params.content.includes("\0")) {
    return { status: "unsafe" as const };
  }
  const size = Buffer.byteLength(params.content, "utf8");
  if (size > WORKSPACE_PREVIEW_MAX_BYTES) {
    return { status: "too-large" as const, size };
  }
  if (Buffer.from(params.content, "utf8").toString("utf8") !== params.content) {
    return { status: "unsafe" as const };
  }
  if (!params.root) {
    return { status: "missing" as const };
  }
  // The preview can open a file by container path, so saving it back must reach
  // the same candidate; containment against the root still gates the write.
  const candidates = resolveSessionFileCandidates({
    root: params.root,
    fileRoot: params.fileRoot,
    filePath: params.path,
    sandbox: params.sandbox,
  });
  let browserPath: string | undefined;
  for (const candidate of candidates) {
    const candidatePath = workspaceRelativePath(params.root, candidate);
    const stat = await statWorkspacePath(params.root, candidatePath);
    if (stat?.isFile) {
      browserPath = candidatePath;
      break;
    }
  }
  if (!browserPath) {
    return { status: "missing" as const };
  }
  let update: WorkspaceFileUpdateResult;
  try {
    if (params.custody?.fileConflict) {
      const { resolveManagedFileConflict } = await import("./sessions-file-managed-write.js");
      update = await resolveManagedFileConflict({
        root: params.root,
        custody: params.custody,
        path: browserPath,
        content: params.content,
        expectedHash: params.expectedHash,
        assertCurrent: params.assertCurrent,
      });
    } else {
      update = await updateWorkspaceFile(
        params.root,
        browserPath,
        params.content,
        params.expectedHash,
        params.assertCurrent,
      );
    }
  } catch (error) {
    if (!(error instanceof FsSafeError)) {
      throw error;
    }
    return { status: "unsafe" as const };
  }
  if (update.status !== "updated") {
    return update;
  }
  return {
    status: "updated" as const,
    root: params.root,
    file: {
      path: params.path,
      workspacePath: literalWorkspaceRelativePath(update.canonicalPath),
      name: displayNameForPath(update.canonicalPath),
      kind: "modified" as const,
      missing: false,
      size: update.stat.size,
      updatedAtMs: toUpdatedAtMs(update.stat.mtimeMs),
      hash: update.hash,
    },
  };
}
