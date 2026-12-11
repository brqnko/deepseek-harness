/** Create an empty file in the directory selected from the Files navigator. */
import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ContextMenuTargetMap } from '@deepseek-ai/dsh-client-ui-context-menu/client'

/** The chosen directory and the root whose navigators are refreshed after commit. */
export type FileCreateTarget = ContextMenuTargetMap['directory'] & { readonly workspaceRoot: string }

type FailureKey = 'create.invalid' | 'create.exists' | 'create.denied' | 'create.directory' | 'create.unknown'

/** A draft, pending request, or rejection for the chosen directory. */
export type FileCreateState = { readonly target: FileCreateTarget } & (
  | { readonly kind: 'editing' | 'creating' }
  | { readonly kind: 'failed'; readonly failure: FailureKey }
)

interface FileCreation {
  readonly creation: ReturnType<typeof createSnapshotStore<FileCreateState | null>>
  readonly request: (target: FileCreateTarget) => void
  readonly cancel: () => void
  readonly confirm: (name: string) => void
  readonly dispose: () => Promise<void>
}

function failureKey(code: string): FailureKey {
  switch (code) {
    case 'gateway/bad-request': return 'create.invalid'
    case 'workspace-file/already-exists': return 'create.exists'
    case 'workspace-file/create-denied':
    case 'remote-access/denied': return 'create.denied'
    case 'workspace-file/outside-workspace':
    case 'workspace-file/not-found':
    case 'workspace-file/not-directory': return 'create.directory'
    default: return 'create.unknown'
  }
}

/**
 * Whether changing the name can recover from this request's failure.
 * @param state - result or editing state for the chosen directory.
 * @returns true for initial input and correctable name failures.
 */
export function canNameFile(state: FileCreateState): boolean {
  return state.kind === 'editing' || (state.kind === 'failed' && (state.failure === 'create.invalid' || state.failure === 'create.exists'))
}

/**
 * Own one file creation request without retrying an unknown result.
 * @param remote - Session-scoped file creation Remote.
 * @param created - report a confirmed filename in the captured folder.
 * @returns the dialog's observable state, actions and disposer.
 */
export function createFileCreation(
  remote: Pick<ClientRemote['workspaceFiles'], 'createFile'>,
  created: (target: FileCreateTarget, name: string) => void,
): FileCreation {
  const creation = createSnapshotStore<FileCreateState | null>(null)
  let controller: AbortController | undefined
  let task: Promise<void> | undefined
  const create = async (target: FileCreateTarget, name: string, signal: AbortSignal): Promise<void> => {
    let failure: FailureKey | undefined
    try {
      const result = await remote.createFile(target.sessionId, target.path, name, signal)
      if (!result.ok) failure = failureKey(result.error.code)
    } catch (error) {
      if (!signal.aborted) console.warn('Files: creation outcome not confirmed', error)
      failure = 'create.unknown'
    }
    if (signal.aborted) return
    controller = undefined
    if (failure !== undefined) creation.set({ kind: 'failed', target, failure })
    else {
      creation.set(null)
      created(target, name)
    }
  }
  return {
    creation,
    request(target) { if (creation.getSnapshot() === null) creation.set({ kind: 'editing', target }) },
    cancel: () => { if (creation.getSnapshot()?.kind !== 'creating') creation.set(null) },
    confirm: (name) => {
      const state = creation.getSnapshot()
      if (state === null || !canNameFile(state)) return
      if (name.trim() === '' || name === '.' || name === '..' || /[/\\\0]/u.test(name)) {
        creation.set({ kind: 'failed', target: state.target, failure: 'create.invalid' })
        return
      }
      controller = new AbortController()
      creation.set({ kind: 'creating', target: state.target })
      task = create(state.target, name, controller.signal)
    },
    dispose: async () => {
      controller?.abort()
      creation.set(null)
      await task
    },
  }
}
