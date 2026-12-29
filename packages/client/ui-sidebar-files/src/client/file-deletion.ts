/** Workspace entry deletion confirmation, independent of the navigator drawing. */
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** A captured row and the tree to refresh after a confirmed deletion. */
export interface FileDeleteTarget {
  readonly kind: 'file' | 'directory'
  readonly sessionId: SessionId
  readonly path: string
  readonly workspaceRoot: string
}

type FailureKey = 'delete.unavailable' | 'delete.notFile' | 'delete.outside' | 'delete.denied' | 'delete.changed' | 'delete.unknown'
  | 'deleteFolder.notDirectory' | 'deleteFolder.outside' | 'deleteFolder.unsupported' | 'deleteFolder.unknown'

/** State rendered by the app-wide file confirmation dialog. */
export type FileDeleteState = { readonly target: FileDeleteTarget } & (
  | { readonly kind: 'checking' | 'deleting' }
  | { readonly kind: 'ready'; readonly version: string }
  | { readonly kind: 'failed'; readonly failure: FailureKey }
)

interface FileDeletion {
  readonly deletion: ReturnType<typeof createSnapshotStore<FileDeleteState | null>>
  readonly request: (target: FileDeleteTarget) => void
  readonly cancel: () => void
  readonly confirm: () => void
  readonly dispose: () => Promise<void>
}

function failureKey(code: string, kind: FileDeleteTarget['kind'], fallback: FailureKey): FailureKey {
  switch (code) {
    case 'workspace-file/outside-workspace': return kind === 'directory' ? 'deleteFolder.outside' : 'delete.outside'
    case 'workspace-file/not-regular-file': return 'delete.notFile'
    case 'workspace-file/not-directory': return 'deleteFolder.notDirectory'
    case 'workspace-file/delete-unsupported': return 'deleteFolder.unsupported'
    case 'workspace-file/delete-denied':
    case 'remote-access/denied': return 'delete.denied'
    case 'workspace-file/stale-version':
    case 'workspace-file/not-found': return 'delete.changed'
    default: return fallback
  }
}

/**
 * Own one confirmation from metadata capture through settlement. A failed or
 * uncertain deletion is never retried with the same confirmation.
 * @param remote - Session file operations for the current Client.
 * @param deleted - update the tree only after an acknowledged commit.
 * @returns view source, user actions, and a disposer that cancels and drains requests.
 */
export function createFileDeletion(
  remote: Pick<ClientRemote['workspaceFiles'], 'stat' | 'deleteFile' | 'inspectDirectoryForDeletion' | 'deleteDirectory'>,
  deleted: (target: FileDeleteTarget) => void,
): FileDeletion {
  const deletion = createSnapshotStore<FileDeleteState | null>(null)
  let controller: AbortController | undefined
  const tasks = new Set<Promise<void>>()
  const track = (task: Promise<void>): void => {
    tasks.add(task)
    void task.finally(() => { tasks.delete(task) })
  }
  const reset = (): void => {
    controller?.abort()
    controller = undefined
    deletion.set(null)
  }
  const check = async (target: FileDeleteTarget, signal: AbortSignal): Promise<void> => {
    try {
      const { kind, sessionId, path } = target
      const result = kind === 'directory'
        ? await remote.inspectDirectoryForDeletion(sessionId, path, signal)
        : await remote.stat(sessionId, { path }, signal)
      if (signal.aborted) return
      if (result.ok) deletion.set({ kind: 'ready', target, version: result.value.version })
      else deletion.set({ kind: 'failed', target, failure: failureKey(result.error.code, kind, 'delete.unavailable') })
    } catch (error) {
      if (!signal.aborted) {
        console.warn('Files: could not check entry before deletion', error)
        deletion.set({ kind: 'failed', target, failure: 'delete.unavailable' })
      }
    }
  }
  const remove = async (target: FileDeleteTarget, version: string, signal: AbortSignal): Promise<void> => {
    const { kind, sessionId, path } = target
    const unknown = kind === 'directory' ? 'deleteFolder.unknown' : 'delete.unknown'
    try {
      const result = kind === 'directory'
        ? await remote.deleteDirectory(sessionId, path, version, signal)
        : await remote.deleteFile(sessionId, path, version, signal)
      if (signal.aborted) return
      if (!result.ok) {
        deletion.set({ kind: 'failed', target, failure: failureKey(result.error.code, kind, unknown) })
        return
      }
    } catch (error) {
      if (!signal.aborted) {
        console.warn('Files: deletion outcome not confirmed', error)
        deletion.set({ kind: 'failed', target, failure: unknown })
      }
      return
    }
    reset()
    deleted(target)
  }
  return {
    deletion,
    request(target: FileDeleteTarget): void {
      if (deletion.getSnapshot() !== null) return
      controller = new AbortController()
      deletion.set({ kind: 'checking', target })
      track(check(target, controller.signal))
    },
    cancel: (): void => {
      if (deletion.getSnapshot()?.kind !== 'deleting') reset()
    },
    confirm: (): void => {
      const current = deletion.getSnapshot()
      if (current?.kind !== 'ready' || controller === undefined) return
      deletion.set({ kind: 'deleting', target: current.target })
      track(remove(current.target, current.version, controller.signal))
    },
    dispose: async (): Promise<void> => {
      reset()
      await Promise.all(tasks)
    },
  }
}
