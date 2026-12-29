/** Menu actions remain installed only with their app-wide dialogs. */
import type { Context } from '@deepseek-ai/cordis'
import { IconPlusOutlineRegular, IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { FileCreateDialog } from './FileCreateDialog.tsx'
import { FileDeleteDialog } from './FileDeleteDialog.tsx'
import { createFileCreation } from './file-creation.ts'
import { createFileDeletion } from './file-deletion.ts'

/**
 * Register file creation and workspace entry deletion in the navigator menus.
 * @param ctx - Client Context with menus, slots and file Remotes.
 * @param t - localized Files copy.
 * @param refresh - refresh visible navigators of the affected workspace.
 */
export function registerFileMutations(ctx: Context, t: TranslateNS<'sidebarFiles'>, refresh: (root: string) => void): void {
  ctx.slots.inject('contextMenu.icon', function* () {
    yield ctx.slots.register({ name: 'contextMenu.icon', key: 'sidebar-files.create' }, IconPlusOutlineRegular)
    yield ctx.slots.register({ name: 'contextMenu.icon', key: 'sidebar-files.delete' }, IconTrashOutlineRegular)
  })
  ctx.slots.inject('shell.overlay', function* () {
    const committed = (root: string, message: string): void => {
      ctx.contextMenus.notify(message, true)
      refresh(root)
    }
    const deletion = createFileDeletion(ctx.remote.workspaceFiles, (target) => {
      committed(target.workspaceRoot, t(target.kind === 'directory' ? 'deleteFolder.success' : 'delete.success'))
    })
    const creation = createFileCreation(ctx.remote.workspaceFiles, (target, name) => { committed(target.workspaceRoot, t('create.success', { name })) })
    yield deletion.dispose
    yield creation.dispose
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'sidebar-files.delete', locale: 'sidebarFiles',
      inject: () => ({ hooks: { deletion: deletion.deletion }, cancel: deletion.cancel, confirm: deletion.confirm }),
    }, FileDeleteDialog)
    yield ctx.slots.register({
      name: 'shell.overlay', id: 'sidebar-files.create', locale: 'sidebarFiles',
      inject: () => ({ hooks: { creation: creation.creation }, cancel: creation.cancel, confirm: creation.confirm }),
    }, FileCreateDialog)
    yield ctx.contextMenus.register({
      id: 'sidebar-files.create', target: 'directory', order: 100,
      resolve: (target) => {
        const { workspaceRoot } = target
        if (workspaceRoot === undefined || target.hostId !== undefined) return []
        return [{ id: 'create', label: t('create.action'), icon: { key: 'sidebar-files.create' },
          run: () => { if (deletion.deletion.getSnapshot() === null) creation.request({ ...target, workspaceRoot }) } }]
      },
    })
    yield ctx.contextMenus.register({
      id: 'sidebar-files.delete', target: 'file', order: 900,
      resolve: (target) => {
        const { workspaceRoot } = target
        if (workspaceRoot === undefined || target.hostId !== undefined) return []
        return [{ id: 'delete', label: t('delete.action'), icon: { key: 'sidebar-files.delete' }, danger: true,
          separatorBefore: true,
          run: () => { if (creation.creation.getSnapshot() === null) deletion.request({ ...target, kind: 'file', workspaceRoot }) } }]
      },
    })
    yield ctx.contextMenus.register({
      id: 'sidebar-files.delete-directory', target: 'directory', order: 900,
      resolve: ({ sessionId, path, hostId, directoryDeletionRoot }) => {
        if (directoryDeletionRoot === undefined || hostId !== undefined) return []
        return [{ id: 'delete', label: t('deleteFolder.action'), icon: { key: 'sidebar-files.delete' }, danger: true,
          separatorBefore: true,
          run: () => {
            if (creation.creation.getSnapshot() === null) {
              deletion.request({ kind: 'directory', sessionId, path, workspaceRoot: directoryDeletionRoot })
            }
          } }]
      },
    })
  })
}
