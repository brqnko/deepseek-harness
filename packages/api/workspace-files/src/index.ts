/**
 * Exposes workspace previews, listings, searches and changes over local or remote execution hosts.
 * Every RPC resolves the Session's authorized `(host, rootDir)` bindings through `workspaceFileScope`.
 * Reads use `WorkspaceLocation`. Mutations require a live Session's writable local workspace.
 * Single-file operations require an authorized host and absolute path (except `readBytes` with an
 * absolute `baseFile`); directory operations also confine `location.path` to the authorized roots on
 * that host.
 * @see [Addressing and paths](../README.md#addressing-and-paths)
 */

import { posix, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ExecHostHandle, ExecHostRegistry } from '@deepseek-ai/dsh-exec-host'
import type {} from '@deepseek-ai/dsh-fs'
import type { FileSystem, FsDirEntry, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import { ExecHostFiles, type ExecHostFileOperations } from '@deepseek-ai/dsh-fs-exec-host'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Remote, RemoteError, TypertRemoteService, type TypertLookup } from '@deepseek-ai/dsh-typert-protocol'
import { WorkspaceChangeFeed } from './changes.ts'
import { DesktopFiles } from './desktop-files.ts'
import { workspaceDescent } from './descent.ts'
import {
  authorizeLocation, NUL, resolveWorkspaceFileScope,
  type WorkspaceFileHost, type WorkspaceFileScope,
} from './scope-auth.ts'
import {
  execHostSearchResultSchema, execHostWorkspaceSearch, searchWorkspace, searchWorkspaceRemote,
  type ExecHostWorkspaceSearchRunner, type RunRemoteListing, type SearchLimits,
} from './search.ts'
import type {
  WorkspaceByteRange,
  WorkspaceByteReadOptions,
  WorkspaceDirectoryEntry,
  WorkspaceDirectoryListing,
  WorkspaceFileBytes,
  WorkspaceFileRange,
  WorkspaceFileSearchRequest,
  WorkspaceFileSearchResult,
  WorkspaceFileStat,
  WorkspaceFileText,
  WorkspaceFileWatchFrame,
  WorkspaceLocation,
} from './types.ts'

export type * from './types.ts'
export type { WorkspaceFileScope } from './scope-auth.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `workspaceFiles` Remote namespace. */
    workspaceFiles: WorkspaceFiles
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertLookupMap {
    /** Authorize a Session's workspace host and directory roots without activating an Agent. */
    workspaceFileScope: TypertLookup<WorkspaceFileScope, SessionId>
  }
}

/** Desktop-opener override and deployment caps on one page, one listing, or one search. */
export interface Config {
  /** Override platform desktop-opener detection for `desktopFiles`. */
  readonly nativeOpen?: boolean
  /**
   * Inclusive byte cap on one page's text and on one byte window.
   *
   * A page above this fails; it is not shortened, because a silently cut page
   * reads as the whole page. A byte window asking for more is refused the same
   * way. The file itself has no size cap: a caller pages through it.
   */
  readonly maxBytes: number
  /** Inclusive byte cap on a complete-file read; larger files are refused, never truncated. */
  readonly maxFileBytes: number
  /** Default and largest page size in lines; a request asking for more is refused. */
  readonly maxLines: number
  /** Cap on returned directory entries; the rest is dropped and reported cut. */
  readonly maxEntries: number
  /** Budgets on one search's matches, listed files, deadline and ripgrep process. */
  readonly search: SearchLimits
}

/** Narrow read-only file operations shared by local `ctx.fs` and `ExecHostFiles.files(handle)`. */
type ReadOnlyFileOperations = Pick<
  FileSystem,
  'resolve' | 'processPath' | 'stat' | 'lstat' | 'streamText' | 'readBytes' | 'readByteRange' | 'listDir'
>

/** Resolved filesystem access for one authorized host: local `ctx.fs` or a remote execution host. */
interface HostAccess {
  readonly fs: ReadOnlyFileOperations
  /** The execution host's file operations, message limit, and listing runner; absent for the local filesystem. */
  readonly remote?: {
    readonly files: ExecHostFileOperations
    readonly maxMessageBytes: number
    readonly search: RunRemoteListing
  }
}

/** One page cut from a decoded text stream. */
interface Page {
  readonly text: string
  /** Lines in `text`; `0` for a page past the last line. */
  readonly lines: number
  readonly eof: boolean
}

/** Refuse anything the wire schema admits as a number but a window cannot use: only safe integers index a file. */
function integerAtLeast(value: number, min: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RemoteError('gateway/bad-request', `${name} must be a safe integer of at least ${min}`, {})
  }
  return value
}

/**
 * Cut lines `offset` through `offset + limit - 1` from decoded chunks, stopping
 * at the first character past the page so the rest of the file is never read.
 * Lines before the page are counted, not kept, and the page is refused the
 * moment its bytes exceed `maxBytes`, so one giant line cannot grow memory past
 * the cap either.
 */
async function cutPage(
  chunks: AsyncIterable<string>,
  offset: number,
  limit: number,
  maxBytes: number,
  path: string,
): Promise<Page> {
  const last = offset + limit - 1
  const lines: string[] = []
  let current = ''
  let bytes = 0
  let lineNumber = 1
  const admit = (size: number): void => {
    bytes += size
    if (bytes > maxBytes) {
      throw new RemoteError(
        'workspace-file/too-large',
        `lines ${offset}-${last} of "${path}" exceed the ${maxBytes} byte cap`,
        { path, limit: maxBytes },
      )
    }
  }
  const complete = (): void => {
    if (lines.length > 0) admit(1)
    lines.push(current)
    current = ''
  }
  for await (const chunk of chunks) {
    let position = 0
    while (position < chunk.length) {
      if (lineNumber > last) return { text: lines.join('\n'), lines: lines.length, eof: false }
      const newline = chunk.indexOf('\n', position)
      const segment = newline === -1 ? chunk.slice(position) : chunk.slice(position, newline)
      if (lineNumber >= offset) {
        admit(Buffer.byteLength(segment, 'utf8'))
        current += segment
      }
      if (newline === -1) break
      if (lineNumber >= offset) complete()
      lineNumber += 1
      position = newline + 1
    }
  }
  // Only an in-page line can be pending here: earlier lines were never kept,
  // and a character past the page returned above.
  if (current.length > 0) complete()
  return { text: lines.join('\n'), lines: lines.length, eof: true }
}

/** Strip the resolved child target: the wire carries names and metadata only. */
function directoryEntry(child: FsDirEntry): WorkspaceDirectoryEntry {
  return {
    name: child.name,
    type: child.type,
    ...child.size === undefined ? {} : { size: child.size },
  }
}

const FILE_MUTATIONS = {
  create: { denied: 'workspace-file/create-denied', failed: 'workspace-file/create-failed', label: 'creation' },
  delete: { denied: 'workspace-file/delete-denied', failed: 'workspace-file/delete-failed', label: 'deletion' },
} as const

type FileMutation = keyof typeof FILE_MUTATIONS

function isWorkspacePath(root: string, path: string, allowRoot: boolean): boolean {
  const descent = workspaceDescent(root, path)
  return descent !== undefined && (allowRoot || descent !== '')
}

function pathsFor(canonicalRoot: string): typeof posix {
  return canonicalRoot.startsWith('/') ? posix : win32
}

function outsideWorkspace(path: string): RemoteError<'workspace-file/outside-workspace'> {
  return new RemoteError('workspace-file/outside-workspace', `"${path}" does not name an allowed workspace path`, { path })
}

function workspaceMutationPath(path: string, workspaceRoot: string, canonicalRoot: string, allowRoot: boolean): string {
  const paths = pathsFor(canonicalRoot)
  if (path.split(paths === posix ? '/' : /[\\/]/u).includes('..')) throw outsideWorkspace(path)
  const root = paths.parse(path).root
  if (root !== '' && !paths.isAbsolute(path)) throw outsideWorkspace(path)
  const absolute = paths.resolve(canonicalRoot, path)
  if (!isWorkspacePath(paths.normalize(workspaceRoot), absolute, allowRoot) && !isWorkspacePath(canonicalRoot, absolute, allowRoot)) {
    throw outsideWorkspace(path)
  }
  return absolute
}

function confinedMutationPath(fs: FileSystem, root: FsTarget, target: FsTarget, path: string, allowRoot: boolean): string {
  const canonical = fs.processPath(target)
  if (!fs.contains(root, target) || !isWorkspacePath(fs.processPath(root), canonical, allowRoot)) throw outsideWorkspace(path)
  return canonical
}

function staleDeletion(path: string, cause?: unknown): RemoteError<'workspace-file/stale-version'> {
  return new RemoteError('workspace-file/stale-version', 'The file changed. Inspect it again before deleting it.', { path }, { cause })
}

function staleDirectoryDeletion(path: string, cause?: unknown): RemoteError<'workspace-file/stale-version'> {
  return new RemoteError('workspace-file/stale-version', 'The folder changed. Inspect it again before deleting it.', { path }, { cause })
}

function fileAlreadyExists(path: string, cause?: unknown): RemoteError<'workspace-file/already-exists'> {
  return new RemoteError('workspace-file/already-exists', 'An entry already has that name. Choose a different name.', { path }, { cause })
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function portableFileName(value: unknown): value is string {
  return nonBlank(value)
    && !/[<>:"/\\|?*\u0000-\u001f]/u.test(value)
    && !/[. ]$/u.test(value)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu.test(value)
}

function throwMutationError(operation: FileMutation, path: string, signal: AbortSignal, error: unknown): never {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  const { denied, failed, label } = FILE_MUTATIONS[operation]
  if ((signal.aborted && error === signal.reason) || code === 'FS_ABORTED') {
    throw new RemoteError('gateway/cancelled', `File ${label} was cancelled. Refresh the files before trying again.`, {}, { cause: error })
  }
  if (operation === 'create' && (code === 'FS_NOT_OBSERVED' || code === 'FS_NOT_REGULAR_FILE')) {
    throw fileAlreadyExists(path, error)
  }
  if (operation === 'delete' && (code === 'FS_STALE_VERSION' || code === 'FS_NOT_REGULAR_FILE')) {
    throw staleDeletion(path, error)
  }
  switch (code) {
    case 'FS_NOT_FOUND':
      throw new RemoteError('workspace-file/not-found', `no entry at "${path}"`, { path }, { cause: error })
    case 'FS_PERMISSION_DENIED':
    case 'FS_SANDBOX_DENIED':
      throw new RemoteError(denied, `The filesystem refused file ${label}.`, { path, reason: 'filesystem-permission' }, { cause: error })
    case 'FS_IO_ERROR':
      throw new RemoteError(failed, `File ${label} could not be confirmed. Refresh the files before trying again.`, { path }, { cause: error })
    default:
      throw error
  }
}

function throwDirectoryDeletionError(path: string, signal: AbortSignal, error: unknown, phase: 'inspect' | 'delete'): never {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  if ((signal.aborted && error === signal.reason) || code === 'FS_ABORTED') {
    throw new RemoteError('gateway/cancelled', 'The folder operation was cancelled. Refresh before trying again.', {}, { cause: error })
  }
  switch (code) {
    case 'FS_STALE_VERSION':
    case 'FS_NOT_DIRECTORY':
      throw staleDirectoryDeletion(path, error)
    case 'FS_NOT_FOUND':
      throw new RemoteError('workspace-file/not-found', `no entry at "${path}"`, { path }, { cause: error })
    case 'FS_PERMISSION_DENIED':
    case 'FS_SANDBOX_DENIED':
      throw new RemoteError('workspace-file/delete-denied', 'The filesystem refused folder deletion.', { path, reason: 'filesystem-permission' }, { cause: error })
    case 'FS_OPERATION_UNSUPPORTED':
      throw new RemoteError('workspace-file/delete-unsupported', 'This filesystem does not support deleting folders.', { path }, { cause: error })
    default:
      if (phase === 'inspect') {
        throw new RemoteError('workspace-file/delete-failed', 'The folder could not be inspected. Refresh before trying again.', { path }, { cause: error })
      }
      throw new RemoteError('workspace-file/delete-failed', 'Folder deletion could not be confirmed. Some contents may have been removed. Refresh and review what remains before trying again.', { path }, { cause: error })
  }
}

/** Host file reads, directory observations, and workspace mutations over the composed filesystem. */
export class WorkspaceFiles extends TypertRemoteService {
  static inject = ['fs', 'sandboxPolicy', 'sessions', 'typert']

  static Config: z<Config> = z.object({
    nativeOpen: z.boolean(),
    maxBytes: z.number().step(1).min(1).default(2 * 1024 * 1024),
    maxFileBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER - 1).default(32 * 1024 * 1024),
    maxLines: z.number().step(1).min(1).default(5000),
    maxEntries: z.number().step(1).min(1).default(2000),
    search: z.object({
      maxResults: z.number().step(1).min(1).default(512),
      maxEntries: z.number().step(1).min(1).default(100000),
      graceMs: z.number().step(1).min(1).max(2147483647).default(3000),
      timeoutMs: z.number().step(1).min(1).max(2147483647).default(30000),
      stderrMaxBytes: z.number().step(1).min(1).default(65536),
    }),
  })

  private readonly feed: WorkspaceChangeFeed
  private execHost: {
    readonly execHosts: ExecHostRegistry
    readonly files: ExecHostFiles
    readonly search: ExecHostWorkspaceSearchRunner
  } | undefined

  /**
   * @param ctx - Host context carrying the filesystem, Session store, and Typert registry.
   * @param config - deployment caps on one page, one listing, or one search, and the desktop-opener override.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'workspaceFiles')
    ctx.use(DesktopFiles, config)
    this.feed = new WorkspaceChangeFeed(ctx)
    ctx.inject(['execHosts'], (scope) => {
      this.execHost = {
        execHosts: scope.execHosts,
        files: new ExecHostFiles(scope.execHosts),
        search: scope.execHosts.define(execHostWorkspaceSearch, { result: execHostSearchResultSchema }),
      }
      scope.effect(() => () => { this.execHost = undefined }, 'workspace-files: exec-host files')
    })
    ctx.inject(['sessions', 'typert'], (scope) => {
      scope.typert.lookups.register('workspaceFileScope', {
        parameter: 'workspaceFileScope',
        wire: 'workspaceFileScopeId',
        resource: 'session',
        hostTypeSymbol: '@deepseek-ai/dsh-api-workspace-files#WorkspaceFileScope',
        wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
        resolve: sessionId => resolveWorkspaceFileScope(scope, sessionId),
      })
    })
  }

  /**
   * Resolve the authorized scope other Host services use to open files of one Session.
   * @param sessionId - Session identity.
   * @param signal - cancellation for cold-Session reads.
   * @returns the authorized scope, or undefined when no live or stored Session has that identity.
   */
  scopeOf(sessionId: SessionId, signal?: AbortSignal): Promise<WorkspaceFileScope | undefined> {
    return resolveWorkspaceFileScope(this.ctx, sessionId, signal)
  }

  /**
   * Read one page of lines from a UTF-8 file readable by the authorized host's filesystem.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute file path.
   * @param range - the line window; omitted fields take the page defaults.
   * @param signal - caller cancellation.
   * @returns the page, the file's version at the stat before it, and whether it reaches the last line.
   */
  @Remote
  async read(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    range: WorkspaceFileRange,
    signal: AbortSignal,
  ): Promise<WorkspaceFileText> {
    const { offset, limit } = this.resolvePage(range)
    return this.withAuthorizedFile(workspaceFileScope, location, async (access) => {
      const { target, info } = await this.locateFile(access, location.path, signal)
      const page = await this.cutPage(access, target, offset, limit, signal, location.path)
      if (page.text.includes(NUL)) {
        throw new RemoteError('workspace-file/not-text', `"${location.path}" contains NUL bytes`, { path: location.path })
      }
      return { ...this.statOf(access, target, info), offset, text: page.text, lines: page.lines, eof: page.eof }
    })
  }

  /**
   * Read a complete regular file or one byte range without text decoding.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute file path, or path relative to `options.baseFile`'s directory.
   * @param options - optional absolute `baseFile` and byte range; without a range the complete-file cap applies.
   * @param signal - caller cancellation.
   * @returns native bytes with the file's version and size at the preceding stat, byte offset, and EOF marker.
   */
  @Remote
  async readBytes(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    options: WorkspaceByteReadOptions,
    signal: AbortSignal,
  ): Promise<WorkspaceFileBytes> {
    const window = options.range === undefined ? undefined : this.resolveWindow(options.range, location.path)
    const targetLocation = options.baseFile === undefined ? location : { ...location, path: options.baseFile }
    const pathField = options.baseFile === undefined ? 'path' : 'baseFile'
    return this.withAuthorizedFile(workspaceFileScope, targetLocation, async (access) => {
      const resolved = options.baseFile === undefined
        ? location.path
        : await this.relativePath(access, options.baseFile, location.path, signal)
      const { target, info } = await this.locateFile(access, resolved, signal)
      if (window !== undefined) {
        const { offset, length } = window
        const data = await access.fs.readByteRange(target, window, signal).catch((cause: unknown) => {
          if (hasErrorCode(cause, 'FS_TOO_LARGE')) {
            const limit = effectiveCap(this.config.maxBytes, access)
            throw new RemoteError(
              'workspace-file/too-large',
              `${length} bytes of "${location.path}" exceed the ${limit} byte cap`,
              { path: location.path, limit },
              { cause },
            )
          }
          throw cause
        })
        const eof = info.size === undefined ? data.length < length : offset + data.length >= info.size
        return { ...this.statOf(access, target, info), offset, data, eof }
      }
      const limit = this.config.maxFileBytes
      const data = await access.fs.readBytes(target, signal, limit).catch((cause: unknown) => {
        if (hasErrorCode(cause, 'FS_TOO_LARGE')) {
          const reported = effectiveCap(limit, access)
          throw new RemoteError(
            'workspace-file/too-large',
            `"${location.path}" exceeds the ${reported} byte full-file cap`,
            { path: location.path, limit: reported },
            { cause },
          )
        }
        throw cause
      })
      return { ...this.statOf(access, target, info), offset: 0, data, eof: true }
    }, pathField)
  }

  /**
   * Read one regular file's complete bytes on the host authorized for `location.hostId`, chunking
   * remote reads to fit the exec-host message limit and rejecting mid-read changes with
   * `workspace-file/changed`. Host services such as Office conversion use this instead of the
   * Remote methods, whose wire caps bound a single response.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute file path.
   * @param maxBytes - inclusive byte cap; exceeding it rejects with `workspace-file/too-large`.
   * @param signal - cancels the active read and prevents subsequent range requests.
   * @returns the file's absolute path, version at the preceding stat, and complete bytes.
   */
  async readFileBytes(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<{ readonly absolutePath: string; readonly version: string; readonly data: Uint8Array }> {
    return this.withAuthorizedFile(workspaceFileScope, location, async (access) => {
      const { target, info } = await this.locateFile(access, location.path, signal)
      const absolutePath = access.fs.processPath(target)
      const tooLarge = (cause?: unknown): RemoteError => new RemoteError(
        'workspace-file/too-large', `"${location.path}" exceeds the ${maxBytes} byte cap`, { path: location.path, limit: maxBytes }, { cause },
      )
      if (info.size !== undefined && info.size > maxBytes) throw tooLarge()
      const refuseTooLarge = (cause: unknown): never => { throw hasErrorCode(cause, 'FS_TOO_LARGE') ? tooLarge(cause) : cause }
      const { remote } = access
      if (remote === undefined) {
        const data = await access.fs.readBytes(target, signal, maxBytes).catch(refuseTooLarge)
        return { absolutePath, version: info.version, data }
      }
      const chunks: Uint8Array[] = []
      let offset = 0
      let ended = false
      while (!ended) {
        // Reading one byte past the cap detects an oversized file whose stat omits its size.
        const length = effectiveCap(maxBytes - offset + 1, access)
        const part = await remote.files.readByteRange(target, { offset, length }, signal).catch(refuseTooLarge)
        signal.throwIfAborted()
        offset += part.length
        if (offset > maxBytes) throw tooLarge()
        chunks.push(part)
        ended = part.length < length
      }
      const changed = (cause?: unknown): RemoteError => new RemoteError(
        'workspace-file/changed', `"${location.path}" changed while reading`, { path: location.path }, { cause },
      )
      let after: { target: FsTarget; info: FsInfo }
      try {
        after = await this.locateFile(access, location.path, signal)
      } catch (cause: unknown) {
        if (cause instanceof RemoteError && (cause.code === 'workspace-file/not-found' || cause.code === 'workspace-file/not-regular-file')) {
          throw changed(cause)
        }
        throw cause
      }
      if (access.fs.processPath(after.target) !== absolutePath
        || after.info.version !== info.version
        || (info.size !== undefined && offset !== info.size)) {
        throw changed()
      }
      const [first] = chunks
      const data = first !== undefined && chunks.length === 1 ? first : Buffer.concat(chunks, offset)
      return { absolutePath, version: info.version, data }
    })
  }

  /**
   * Report one regular file's identity, version, and size without its content.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute file path.
   * @param signal - caller cancellation.
   * @returns the file's absolute path, current version, and byte size.
   */
  @Remote
  async stat(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    signal: AbortSignal,
  ): Promise<WorkspaceFileStat> {
    return this.withAuthorizedFile(workspaceFileScope, location, async (access) => {
      const { target, info } = await this.locateFile(access, location.path, signal)
      return this.statOf(access, target, info)
    })
  }

  /**
   * Create an empty UTF-8 file in an existing directory of the live Session's
   * workspace. Refuse an existing entry, including a symlink, without replacing it.
   * @param workspaceFileScope - Session identity resolved by the Gateway.
   * @param directory - absolute or workspace-relative destination without parent traversal; `.` selects the root.
   * @param name - one portable file name without directory separators.
   * @param signal - caller cancellation; refresh the directory to verify the outcome if confirmation is lost.
   * @throws RemoteError when the Session is inactive or read-only, the name is invalid or already in use,
   *   the destination does not name a directory inside the workspace, or the provider cannot confirm creation.
   */
  @Remote
  async createFile(workspaceFileScope: WorkspaceFileScope, directory: string, name: string, signal: AbortSignal): Promise<void> {
    if (!nonBlank(directory) || directory.includes(NUL) || !portableFileName(name)) {
      throw new RemoteError('gateway/bad-request', 'Choose a directory and enter one valid file name', {})
    }
    const policy = this.mutationPolicy(workspaceFileScope, directory, 'create')
    const { fs } = this.ctx
    let path = directory
    try {
      signal.throwIfAborted()
      const root = await fs.resolve(policy.workspaceRoot, { signal })
      const canonicalRoot = fs.processPath(root)
      const requested = workspaceMutationPath(directory, policy.workspaceRoot, canonicalRoot, true)
      const parent = await fs.resolve(requested, { signal })
      const canonicalParent = confinedMutationPath(fs, root, parent, directory, true)
      const info = await fs.stat(parent, signal)
      if (info === undefined) {
        throw new RemoteError('workspace-file/not-found', `no entry at "${directory}"`, { path: directory })
      }
      if (info.type !== 'directory') {
        throw new RemoteError('workspace-file/not-directory', `"${directory}" is a ${info.type}`, { path: directory, kind: info.type })
      }
      path = pathsFor(canonicalRoot).join(canonicalParent, name)
      if (await fs.lstat(path, undefined, signal) !== undefined) throw fileAlreadyExists(path)
      const target = await fs.resolve(path, { signal })
      const canonical = confinedMutationPath(fs, root, target, path, false)
      // A redirected name must not become a create at its referent.
      if (canonical !== path) throw fileAlreadyExists(path)
      await fs.writeText(
        { ...target, displayPath: canonical }, '', { createMode: 0o600, expected: { kind: 'createIfAbsent' } },
        signal, { ...policy, workspaceRoot: canonicalRoot },
      )
    } catch (error: unknown) {
      throwMutationError('create', path, signal, error)
    }
  }

  /**
   * Permanently remove the inspected version of one regular file. The path as
   * named and its resolved target must both be inside the live Session's current
   * workspace. A final symlink is not a regular file, even if its referent is.
   * @param workspaceFileScope - Session identity resolved by the Gateway.
   * @param path - the original absolute row path or a path relative to the workspace, without parent traversal.
   * @param expectedVersion - freshness token obtained from {@link stat} for the file to remove.
   * @param signal - caller cancellation; refresh the directory to verify the outcome if confirmation is lost.
   * @throws RemoteError when the Session is inactive or read-only, the path is invalid, outside, absent or not a regular file,
   *   the version is stale, or the provider cannot confirm the removal.
   */
  @Remote
  async deleteFile(workspaceFileScope: WorkspaceFileScope, path: string, expectedVersion: string, signal: AbortSignal): Promise<void> {
    if (!nonBlank(path) || path.includes(NUL) || !nonBlank(expectedVersion)) {
      throw new RemoteError('gateway/bad-request', 'A file path and its inspected version are required', {})
    }
    const policy = this.mutationPolicy(workspaceFileScope, path, 'delete')
    const { fs } = this.ctx
    try {
      signal.throwIfAborted()
      const root = await fs.resolve(policy.workspaceRoot, { signal })
      const canonicalRoot = fs.processPath(root)
      const absolute = workspaceMutationPath(path, policy.workspaceRoot, canonicalRoot, false)
      const entry = await fs.lstat(absolute, undefined, signal)
      if (entry === undefined) {
        throw new RemoteError('workspace-file/not-found', `no entry at "${path}"`, { path })
      }
      if (entry.type !== 'file') {
        throw new RemoteError('workspace-file/not-regular-file', `"${path}" is a ${entry.type}`, { path, kind: entry.type })
      }
      const target = await fs.resolve(absolute, { signal })
      const canonicalPath = confinedMutationPath(fs, root, target, path, false)
      if (entry.version !== expectedVersion) throw staleDeletion(path)
      // Sandboxing providers may re-resolve displayPath. Keep the checked spelling for that recheck.
      await fs.deleteFile({ ...target, displayPath: canonicalPath }, { version: entry.version }, signal, {
        ...policy, workspaceRoot: canonicalRoot,
      })
    } catch (error: unknown) {
      throwMutationError('delete', path, signal, error)
    }
  }

  /**
   * Inspect a directory that the live Session may select for deletion, without reading its contents.
   * @param workspaceFileScope - Session identity authorized by the Gateway.
   * @param path - original absolute or workspace-relative directory path without parent traversal.
   * @param signal - caller cancellation.
   * @returns the selected directory's freshness token, not a revision of its descendants.
   * @throws RemoteError when the Session is inactive or read-only, or the path is invalid, absent,
   *   not a directory, is the workspace root, or redirects below that root.
   */
  @Remote
  async inspectDirectoryForDeletion(
    workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal,
  ): Promise<{ version: string }> {
    const { version } = await this.locateDirectoryForDeletion(workspaceFileScope, path, signal)
    return { version }
  }

  /**
   * Permanently remove a selected directory and its current contents, without following links inside it.
   * The workspace root and any selection redirected below the root are refused.
   * @param workspaceFileScope - Session identity authorized by the Gateway.
   * @param path - the same path passed to {@link inspectDirectoryForDeletion}.
   * @param expectedVersion - the selected directory's token from that inspection.
   * @param signal - caller cancellation; if the outcome is not confirmed, reload and review what remains.
   * @throws RemoteError on denied, missing, stale, unsupported or unconfirmed deletion. An unconfirmed
   *   operation may have removed part of the directory's contents and does not roll back.
   */
  @Remote
  async deleteDirectory(workspaceFileScope: WorkspaceFileScope, path: string, expectedVersion: string, signal: AbortSignal): Promise<void> {
    if (!nonBlank(expectedVersion)) throw new RemoteError('gateway/bad-request', 'An inspected folder version is required', {})
    const { target, version, policy } = await this.locateDirectoryForDeletion(workspaceFileScope, path, signal)
    if (version !== expectedVersion) throw staleDirectoryDeletion(path)
    try {
      await this.ctx.fs.deleteDirectory(target, { version }, signal, policy)
    } catch (error: unknown) {
      throwDirectoryDeletionError(path, signal, error, 'delete')
    }
  }

  /**
   * Watch one file or a directory's direct entries on an authorized host.
   * Files use the backend's read authority; a directory passes the same workspace containment check as `list`.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute path; Host metadata determines whether it is a file or directory.
   * @param signal - generation cancellation.
   * @returns `ready` once the target watch is active, then current metadata for queued and live invalidations.
   * @throws RemoteError when watching is unavailable, the host is not authorized, the path is not absolute,
   *   or a directory neither resolves inside an authorized root nor descends from one.
   */
  @Remote({ mode: 'stream' })
  async *changes(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    signal: AbortSignal,
  ): AsyncIterable<WorkspaceFileWatchFrame> {
    const host = authorizeLocation(workspaceFileScope, location)
    if (host.kind === 'exec-host') {
      throw new RemoteError(
        'workspace-file/watch-unsupported',
        'Watching files or directories on a remote execution host is not supported',
        { path: location.path },
      )
    }
    yield* this.feed.follow(workspaceFileScope, location, signal)
  }

  /**
   * List the direct children of one directory confined to the Session's authorized roots on
   * `location.hostId`: one that resolves inside an authorized root, or one whose path, as the
   * backend spells it before following links, descends from a root by child names through a link
   * that resolves outside it.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute directory path.
   * @param signal - caller cancellation.
   * @returns the directory's children in the backend's stable name order, bounded by the entry cap.
   */
  @Remote
  async list(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    signal: AbortSignal,
  ): Promise<WorkspaceDirectoryListing> {
    return this.withAuthorizedDirectory(workspaceFileScope, location, signal, async ({ access, target, workspacePath }) => {
      const entry = await access.fs.lstat(location.path, undefined, signal)
      if (entry === undefined) {
        throw new RemoteError('workspace-file/not-found', `no entry at "${location.path}"`, { path: location.path })
      }
      // A final link — a Windows junction or a symlink — is listed through the
      // directory it resolves to, matching the child type `listDir` reports for
      // that entry; `read` keeps its own no-follow gate on the final component.
      if (entry.type !== 'directory' && entry.type !== 'symlink') {
        throw new RemoteError(
          'workspace-file/not-directory',
          `"${location.path}" is a ${entry.type}`,
          { path: location.path, kind: entry.type },
        )
      }
      if (entry.type === 'symlink') {
        const info = await access.fs.stat(target, signal)
        if (info?.type !== 'directory') {
          throw new RemoteError(
            'workspace-file/not-directory',
            `"${location.path}" does not resolve to a directory`,
            { path: location.path, kind: 'symlink' },
          )
        }
      }
      const children = await access.fs.listDir(target, signal)
      return {
        path: workspacePath,
        entries: children.slice(0, this.config.maxEntries).map(directoryEntry),
        truncated: children.length > this.config.maxEntries,
      }
    })
  }

  /**
   * Search files and their inferred ancestor directories inside an authorized directory
   * with ripgrep, locally or on the authorized execution host.
   * @param workspaceFileScope - authorized Session roots resolved at the lookup gate.
   * @param location - target host and absolute directory path confined to an authorized root.
   * @param request - the query, literal exclusions, and hidden/ignore switches.
   * @param signal - caller cancellation, forwarded to the subprocess or exec host; rejection preserves its reason.
   * @returns matches capped by search.maxResults; incomplete marks excess rg files or exit 2.
   */
  @Remote
  async search(
    workspaceFileScope: WorkspaceFileScope,
    location: WorkspaceLocation,
    request: WorkspaceFileSearchRequest,
    signal: AbortSignal,
  ): Promise<WorkspaceFileSearchResult> {
    const query = request.query.trim()
    if (query.length === 0) throw new RemoteError('gateway/bad-request', 'query must not be blank', {})
    signal.throwIfAborted()
    return this.withAuthorizedDirectory(workspaceFileScope, location, signal, async ({ access, target }) => {
      const info = await access.fs.stat(target, signal)
      if (info === undefined) {
        throw new RemoteError('workspace-file/not-found', `no entry at "${location.path}"`, { path: location.path })
      }
      if (info.type !== 'directory') {
        throw new RemoteError(
          'workspace-file/not-directory',
          `"${location.path}" is a ${info.type}`,
          { path: location.path, kind: info.type },
        )
      }
      const spec = {
        cwd: access.fs.processPath(target),
        query,
        excludedPaths: request.excludedPaths,
        includeHidden: request.includeHidden,
        respectGitignore: request.respectGitignore,
        ...this.config.search,
      }
      if (access.remote !== undefined) return searchWorkspaceRemote(access.remote.search, spec, signal)
      const subprocess = this.ctx.get('subprocess')
      if (subprocess === undefined) {
        throw new RemoteError('workspace-file/search-failed', 'Workspace file search requires a subprocess provider', {})
      }
      return searchWorkspace(subprocess, spec, signal)
    })
  }

  /** Authorize a file location's host and absolute path, then open read-only access on that host. */
  private withAuthorizedFile<T>(
    scope: WorkspaceFileScope,
    location: WorkspaceLocation,
    run: (access: HostAccess) => Promise<T>,
    pathField = 'path',
  ): Promise<T> {
    return this.withHostAccess(authorizeLocation(scope, location, pathField), run)
  }

  private mutationPolicy(scope: WorkspaceFileScope, path: string, operation: FileMutation) {
    const { denied } = FILE_MUTATIONS[operation]
    const session = this.ctx.sessions.get(scope.sessionId)
    if (session === undefined) {
      throw new RemoteError(denied, `Resume the Session to ${operation} workspace files.`, { path, reason: 'inactive-session' })
    }
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    if (!scope.roots.some(({ host, rootDir }) => host.kind === 'local' && rootDir === policy.workspaceRoot)) {
      throw new RemoteError('workspace-file/host-not-authorized', 'The local workspace is not authorized for this Session.', {})
    }
    if (policy.mode === 'read-only') {
      throw new RemoteError(denied, 'This Session is read-only.', { path, reason: 'read-only' })
    }
    // The browser operation never inherits a wider mode or additional directory grants.
    return { mode: 'workspace-write' as const, workspaceRoot: policy.workspaceRoot, sessionId: session.id }
  }

  private async locateDirectoryForDeletion(scope: WorkspaceFileScope, path: string, signal: AbortSignal) {
    if (!nonBlank(path) || path.includes(NUL)) throw new RemoteError('gateway/bad-request', 'A folder path is required', {})
    const policy = this.mutationPolicy(scope, path, 'delete')
    const { fs } = this.ctx
    const onFailure = (error: unknown): never => throwDirectoryDeletionError(path, signal, error, 'inspect')
    if (signal.aborted) onFailure(signal.reason)
    const root = await fs.resolve(policy.workspaceRoot, { signal }).catch(onFailure)
    const canonicalRoot = fs.processPath(root)
    const namedRoot = pathsFor(canonicalRoot).normalize(root.displayPath)
    const absolute = workspaceMutationPath(path, namedRoot, canonicalRoot, false)
    const entry = await fs.lstat(absolute, undefined, signal).catch(onFailure)
    if (entry === undefined) throw new RemoteError('workspace-file/not-found', `no entry at "${path}"`, { path })
    if (entry.type !== 'directory') {
      throw new RemoteError('workspace-file/not-directory', `"${path}" is a ${entry.type}`, { path, kind: entry.type })
    }
    const target = await fs.resolve(absolute, { signal }).catch(onFailure)
    const canonical = confinedMutationPath(fs, root, target, path, false)
    // A root alias outside the canonical root may change the prefix, not the child names.
    if (canonical !== absolute && (
      isWorkspacePath(canonicalRoot, absolute, true)
      || workspaceDescent(namedRoot, absolute) !== workspaceDescent(canonicalRoot, canonical)
    )) throw outsideWorkspace(path)
    // The provider rechecks the selected spelling against the resolved identity before deletion.
    return { target: { ...target, displayPath: absolute }, version: entry.version, policy: { ...policy, workspaceRoot: canonicalRoot } }
  }

  /** Authorize a directory location on its host and confine it to the Session's authorized roots. */
  private withAuthorizedDirectory<T>(
    scope: WorkspaceFileScope,
    location: WorkspaceLocation,
    signal: AbortSignal,
    run: (authorized: {
      readonly access: HostAccess
      readonly target: FsTarget
      readonly workspacePath: string
    }) => Promise<T>,
  ): Promise<T> {
    return this.withAuthorizedFile(scope, location, async (access) => {
      const { target, workspacePath } = await authorizeLocation(scope, location, { fs: access.fs, signal })
      return run({ access, target, workspacePath })
    })
  }

  private async withHostAccess<T>(host: WorkspaceFileHost, run: (access: HostAccess) => Promise<T>): Promise<T> {
    if (host.kind === 'local') return run({ fs: this.ctx.fs })
    const execHost = this.execHost
    if (execHost === undefined) {
      throw new RemoteError(
        'workspace-file/host-unavailable',
        `Execution host "${host.id}" is unavailable: no exec-host registry is loaded`,
        { host: host.id },
      )
    }
    const handle = host.id as ExecHostHandle
    try {
      const files = execHost.files.files(handle)
      return await run({
        fs: files,
        remote: {
          files,
          maxMessageBytes: execHost.execHosts.limits.maxMessageBytes,
          search: (request, runSignal) => execHost.search(handle, request, { signal: runSignal }),
        },
      })
    } catch (error: unknown) {
      if (error instanceof RemoteError) throw error
      const unavailable = ExecHostFiles.unavailableMessage(error)
      if (unavailable === undefined) throw error
      throw new RemoteError('workspace-file/host-unavailable', unavailable, { host: host.id }, { cause: error })
    }
  }

  private async relativePath(
    access: HostAccess,
    baseFile: string,
    path: string,
    signal: AbortSignal,
  ): Promise<string> {
    const relative = path.replace(/\\/g, '/')
    if (relative.length === 0 || relative.startsWith('/') || /^[a-z][a-z\d+.-]*:/iu.test(relative) || relative.includes(NUL)) {
      throw new RemoteError('gateway/bad-request', 'path must be relative when baseFile is provided', {})
    }
    const { target } = await this.locateFile(access, baseFile, signal)
    const absolute = access.fs.processPath(target)
    const paths = absolute.startsWith('/') ? posix : win32
    return paths.resolve(paths.dirname(absolute), relative)
  }

  /** Apply the page defaults and caps here, so the request never carries them implicitly. */
  private resolvePage(range: WorkspaceFileRange): { offset: number; limit: number } {
    const offset = range.offset === undefined ? 1 : integerAtLeast(range.offset, 1, 'offset')
    const limit = range.limit === undefined ? this.config.maxLines : integerAtLeast(range.limit, 1, 'limit')
    if (limit > this.config.maxLines) {
      throw new RemoteError('gateway/bad-request', `limit must be at most ${this.config.maxLines}`, {})
    }
    return { offset, limit }
  }

  /** Apply the byte-window defaults and cap; a window above the cap is refused, not shortened. */
  private resolveWindow(range: WorkspaceByteRange, path: string): { offset: number; length: number } {
    const offset = range.offset === undefined ? 0 : integerAtLeast(range.offset, 0, 'offset')
    const length = range.length === undefined ? this.config.maxBytes : integerAtLeast(range.length, 1, 'length')
    if (offset + length > Number.MAX_SAFE_INTEGER) {
      throw new RemoteError('gateway/bad-request', 'offset plus length must stay a safe integer', {})
    }
    if (length > this.config.maxBytes) {
      throw new RemoteError(
        'workspace-file/too-large',
        `${length} bytes of "${path}" exceed the ${this.config.maxBytes} byte cap`,
        { path, limit: this.config.maxBytes },
      )
    }
    return { offset, length }
  }

  /**
   * All gates for a regular file at an absolute path, ending in the one stat that names its
   * version and size. The stat re-checks what `lstat` saw: the file may have gone or changed kind.
   */
  private async locateFile(
    access: HostAccess,
    path: string,
    signal: AbortSignal,
  ): Promise<{ target: FsTarget; info: FsInfo }> {
    const entry = await access.fs.lstat(path, undefined, signal)
    if (entry === undefined) {
      throw new RemoteError('workspace-file/not-found', `no entry at "${path}"`, { path })
    }
    if (entry.type !== 'file') {
      throw new RemoteError('workspace-file/not-regular-file', `"${path}" is a ${entry.type}`, { path, kind: entry.type })
    }
    const target = await access.fs.resolve(path, { signal })
    const info = await access.fs.stat(target, signal)
    if (info === undefined) {
      throw new RemoteError('workspace-file/not-found', `no entry at "${path}"`, { path })
    }
    if (info.type !== 'file') {
      throw new RemoteError('workspace-file/not-regular-file', `"${path}" is a ${info.type}`, { path, kind: info.type })
    }
    return { target, info }
  }

  private statOf(access: HostAccess, target: FsTarget, info: FsInfo): WorkspaceFileStat {
    return {
      absolutePath: access.fs.processPath(target),
      version: info.version,
      ...info.size === undefined ? {} : { bytes: info.size },
    }
  }

  /** Stream the file as text and cut the page, classifying the backend's non-text and size refusals. */
  private async cutPage(
    access: HostAccess,
    target: FsTarget,
    offset: number,
    limit: number,
    signal: AbortSignal,
    path: string,
  ): Promise<Page> {
    try {
      return await cutPage(await access.fs.streamText(target, signal), offset, limit, this.config.maxBytes, path)
    } catch (error: unknown) {
      if (hasErrorCode(error, 'FS_NOT_TEXT')) {
        throw new RemoteError('workspace-file/not-text', `"${path}" is not UTF-8 text`, { path }, { cause: error })
      }
      if (hasErrorCode(error, 'FS_TOO_LARGE')) {
        const cap = effectiveCap(this.config.maxBytes, access)
        throw new RemoteError('workspace-file/too-large', `"${path}" exceeds the ${cap} byte cap`, { path, limit: cap }, { cause: error })
      }
      throw error
    }
  }
}

/** Effective byte cap for one read, bounded by the exec-host connection's message limit when remote. */
function effectiveCap(configured: number, { remote }: HostAccess): number {
  if (remote === undefined) return configured
  const messageCap = Math.max(1, remote.maxMessageBytes - 4096)
  return Math.min(configured, messageCap)
}

/**
 * Match a backend error by its code alone: the error class belongs to whichever
 * `dsh-fs` instance the provider loaded, so no class identity is shared across
 * the package boundary.
 */
function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code
}

export default WorkspaceFiles

export { DesktopFiles } from './desktop-files.ts'
