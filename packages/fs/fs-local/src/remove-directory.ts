/** Guarded directory removal using only non-recursive, no-follow leaf mutations. */
import type { BigIntStats } from 'node:fs'
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { FsError, fsErrorFromErrno, type FileSystem, type FsTarget, type FsVersion } from '@deepseek-ai/dsh-fs'
import { localFileOperation } from './fsio.ts'

function sameEntry(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

/**
 * Permanently remove one directory under the caller's target lock. Verify the
 * selected and canonical paths before the first mutation. Recheck directory
 * identity at path-based operations; it cannot lock out external processes.
 * @param target - the exact directory selected by the caller.
 * @param expected - the selected entry's version from metadata.
 * @param signal - cancels only before the first removal.
 * @param policy - omit for unconfined local deletion; workspace-write requires a strict descendant of a physical root.
 * @throws FsError; after the first removal is attempted, errors mark the result unknown.
 */
export async function removeDirectory(
  target: FsTarget,
  expected: { version: FsVersion },
  signal?: AbortSignal,
  policy?: Parameters<FileSystem['deleteDirectory']>[3],
): Promise<void> {
  const path = target.targetKey
  // A trailing separator makes lstat follow a final POSIX directory symlink.
  const trailingSeparators = sep === '\\' ? /[\\/]+$/u : /\/+$/u
  const selectedPath = target.displayPath.replace(trailingSeparators, '')
  const display = `cannot delete "${target.displayPath}"`
  const stale = () => new FsError(`${display}: directory changed since it was selected`, 'FS_STALE_VERSION')
  const denied = () => new FsError(`${display}: directory deletion is outside the allowed workspace`, 'FS_SANDBOX_DENIED')
  const mounted = () => new FsError(`${display}: cannot remove a mounted filesystem`, 'FS_PERMISSION_DENIED')
  const checkCancellation = (): void => {
    if (signal?.aborted) throw new FsError(`${display}: operation aborted`, 'FS_ABORTED')
  }
  checkCancellation()
  if (policy?.mode === 'read-only') {
    throw new FsError(`${display}: file access denied under read-only mode`, 'FS_SANDBOX_DENIED')
  }
  if (dirname(path) === path) throw new FsError(`${display}: cannot remove a filesystem root`, 'FS_PERMISSION_DENIED')

  const verifySelection = async (): Promise<void> => {
    if (policy?.mode === 'workspace-write') {
      const root = policy.workspaceRoot
      // The caller supplies a physical root; canonicalizing a replacement there must not grant access.
      let prefix = root
      if (!root.endsWith(sep)) prefix += sep
      if (path === root || !path.startsWith(prefix)
        || await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw denied()
    }
    const selected = await localFileOperation({ op: 'lstat', path: selectedPath, cwd: undefined }, signal)
    if (selected === null) throw stale()
    if (selected.type !== 'directory') throw new FsError(`${display}: not a real directory`, 'FS_NOT_DIRECTORY')
    if (await realpath(selectedPath) !== path || selected.version !== expected.version) throw stale()
    const current = await localFileOperation({ op: 'lstat', path, cwd: undefined }, signal)
    if (current?.type !== 'directory' || current.version !== expected.version) throw stale()
  }

  const state = { started: false }
  const verifyDirectory = async (directory: string, identity: BigIntStats): Promise<void> => {
    if (!state.started) checkCancellation()
    if (await realpath(directory) !== directory) throw stale()
    const current = await lstat(directory, { bigint: true })
    if (!current.isDirectory() || !sameEntry(current, identity)) throw stale()
  }
  const remove = async (entry: string, parent: string, identity: BigIntStats, directory: boolean): Promise<void> => {
    if (!state.started) await verifySelection()
    await verifyDirectory(parent, identity)
    if (!state.started) checkCancellation()
    state.started = true
    if (directory) await rmdir(entry)
    else await unlink(entry)
  }
  const walk = async (directory: string, identity: BigIntStats, device: bigint): Promise<void> => {
    await verifyDirectory(directory, identity)
    for (const bytes of await readdir(directory, { encoding: 'buffer' })) {
      const name = bytes.toString('utf8')
      if (!Buffer.from(name).equals(bytes)) {
        throw new FsError(`${display}: directory contains a name that cannot be read as UTF-8`, 'FS_IO_ERROR')
      }
      const entry = join(directory, name)
      const child = await lstat(entry, { bigint: true })
      if (child.dev !== device) throw mounted()
      // A directory symlink or junction is a leaf, never a directory to enumerate.
      if (child.isDirectory() && !child.isSymbolicLink()) await walk(entry, child, device)
      else await remove(entry, directory, identity, false)
    }
    await remove(directory, directory, identity, true)
  }

  try {
    await verifySelection()
    const root = await lstat(path, { bigint: true })
    const parent = await lstat(dirname(path), { bigint: true })
    // Do not empty a mounted filesystem before discovering that its root cannot be removed.
    if (root.dev !== parent.dev) throw mounted()
    await walk(path, root, root.dev)
  } catch (error) {
    if (state.started) {
      throw new FsError(`${display}: some or all entries may have been removed; inspect the directory before retrying`, 'FS_DELETE_OUTCOME_UNKNOWN', { cause: error })
    }
    const failure = fsErrorFromErrno('delete', target.displayPath, error)
    if (failure instanceof FsError && failure.code === 'FS_NOT_FOUND') throw stale()
    throw failure
  }
}
