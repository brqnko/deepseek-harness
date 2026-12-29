// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, expect, it, vi } from 'vitest'
import { FileDeleteDialog } from '../src/client/FileDeleteDialog.tsx'
import { createFileDeletion } from '../src/client/file-deletion.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const target = { kind: 'file', sessionId: 'file-deletion-test' as SessionId, path: '/workspace/src/draft.txt', workspaceRoot: '/workspace' } as const
const folder = { ...target, kind: 'directory', path: '/workspace/src' } as const
const messages: Readonly<Partial<Record<string, string>>> = en
type Remote = Parameters<typeof createFileDeletion>[0]

function mount() {
  const stat = vi.fn<Remote['stat']>().mockResolvedValue({ ok: true, value: { absolutePath: target.path, version: 'version-1' } })
  const deleteFile = vi.fn<Remote['deleteFile']>().mockResolvedValue({ ok: true, value: undefined })
  const inspectDirectoryForDeletion = vi.fn<Remote['inspectDirectoryForDeletion']>()
    .mockResolvedValue({ ok: true, value: { version: 'folder-1' } })
  const deleteDirectory = vi.fn<Remote['deleteDirectory']>().mockResolvedValue({ ok: true, value: undefined })
  const deleted = vi.fn()
  const flow = createFileDeletion({ stat, deleteFile, inspectDirectoryForDeletion, deleteDirectory }, deleted)
  const { deletion } = flow
  render(<FileDeleteDialog useDeletion={selector => selector(useSyncExternalStore(
    listener => deletion.subscribe(listener), () => deletion.getSnapshot(),
  ))} t={key => messages[key] ?? key} cancel={flow.cancel} confirm={flow.confirm} />)
  return { flow, stat, deleteFile, inspectDirectoryForDeletion, deleteDirectory, deleted }
}

function confirmButton(kind: 'file' | 'directory' = 'file'): HTMLButtonElement {
  return screen.getByRole<HTMLButtonElement>('button', { name: kind === 'directory' ? en['deleteFolder.action'] : en['delete.action'] })
}

it('requires a separate confirmation before deleting the captured file and version', async () => {
  const { flow, stat, deleteFile, deleted } = mount()
  act(() => { flow.request(target) })
  await waitFor(() => { expect(confirmButton().disabled).toBe(false) })
  expect(stat).toHaveBeenCalledExactlyOnceWith(target.sessionId, { path: target.path }, expect.any(AbortSignal))
  expect(screen.getByRole('dialog').textContent).toContain(target.path)
  expect(deleteFile).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: en['delete.cancel'] }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(deleteFile).not.toHaveBeenCalled()

  act(() => { flow.request(target) })
  await waitFor(() => { expect(confirmButton().disabled).toBe(false) })
  fireEvent.click(confirmButton())
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  expect(deleteFile).toHaveBeenCalledExactlyOnceWith(target.sessionId, target.path, 'version-1', expect.any(AbortSignal))
  expect(deleted).toHaveBeenCalledExactlyOnceWith(target)
})

it('ignores late metadata for a cancelled file and does not retarget a pending deletion', async () => {
  const { flow, stat, deleteFile, deleted } = mount()
  const metadata = Promise.withResolvers<Awaited<ReturnType<Remote['stat']>>>()
  stat.mockReturnValueOnce(metadata.promise)
  act(() => { flow.request(target) })
  expect(confirmButton().disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: en['delete.cancel'] }))
  const other = { ...target, path: '/workspace/keep.txt' }
  act(() => { flow.request(other) })
  await waitFor(() => { expect(confirmButton().disabled).toBe(false) })
  await act(async () => {
    metadata.resolve({ ok: true, value: { absolutePath: target.path, version: 'old' } })
    await metadata.promise
  })
  expect(screen.getByRole('dialog').textContent).toContain(other.path)

  const pending = Promise.withResolvers<Awaited<ReturnType<Remote['deleteFile']>>>()
  deleteFile.mockReturnValueOnce(pending.promise)
  fireEvent.click(confirmButton())
  expect(screen.getByRole('status').textContent).toBe(en['delete.pending'])
  expect(confirmButton().disabled).toBe(true)
  act(() => { flow.request(target); flow.cancel(); flow.confirm() })
  expect(deleteFile).toHaveBeenCalledExactlyOnceWith(other.sessionId, other.path, 'version-1', expect.any(AbortSignal))
  expect(deleted).not.toHaveBeenCalled()
  await act(async () => {
    pending.resolve({ ok: true, value: undefined })
    await pending.promise
  })
  expect(deleted).toHaveBeenCalledExactlyOnceWith(other)
})

it('keeps a failed deletion visible without refreshing the tree or retrying', async () => {
  const { flow, deleteFile, deleted } = mount()
  deleteFile.mockResolvedValueOnce({ ok: false, error: new RemoteError('workspace-file/stale-version', 'changed', { path: target.path }) })
  act(() => { flow.request(target) })
  await waitFor(() => { expect(confirmButton().disabled).toBe(false) })
  fireEvent.click(confirmButton())
  expect((await screen.findByRole('alert')).textContent).toBe(en['delete.changed'])
  expect(confirmButton().disabled).toBe(true)
  expect(deleted).not.toHaveBeenCalled()
})

it('warns that folder deletion includes hidden contents and deletes only after confirmation', async () => {
  const { flow, stat, deleteFile, inspectDirectoryForDeletion, deleteDirectory, deleted } = mount()
  act(() => { flow.request(folder) })
  const dialog = screen.getByRole('dialog', { name: en['deleteFolder.title'] })
  expect(dialog.textContent).toContain(en['deleteFolder.description'])
  expect(dialog.textContent).toContain(folder.path)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: en['delete.cancel'] }))
  expect(stat).not.toHaveBeenCalled()
  expect(inspectDirectoryForDeletion).toHaveBeenCalledExactlyOnceWith(folder.sessionId, folder.path, expect.any(AbortSignal))
  await waitFor(() => { expect(confirmButton('directory').disabled).toBe(false) })
  expect(deleteDirectory).not.toHaveBeenCalled()
  fireEvent.click(confirmButton('directory'))
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  expect(deleteDirectory).toHaveBeenCalledExactlyOnceWith(folder.sessionId, folder.path, 'folder-1', expect.any(AbortSignal))
  expect(deleteFile).not.toHaveBeenCalled()
  expect(deleted).toHaveBeenCalledExactlyOnceWith(folder)
})

it.each([
  [new RemoteError('workspace-file/outside-workspace', 'outside', { path: folder.path }), en['deleteFolder.outside']],
  [new RemoteError('workspace-file/not-directory', 'not a directory', { path: folder.path, kind: 'symlink' }), en['deleteFolder.notDirectory']],
  [new RemoteError('workspace-file/delete-unsupported', 'unsupported', { path: folder.path }), en['deleteFolder.unsupported']],
])('does not let the user confirm a folder refused by the Host', async (error, message) => {
  const { flow, inspectDirectoryForDeletion, deleteDirectory } = mount()
  inspectDirectoryForDeletion.mockResolvedValueOnce({ ok: false, error })
  act(() => { flow.request(folder) })
  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(confirmButton('directory').disabled).toBe(true)
  expect(deleteDirectory).not.toHaveBeenCalled()
})

it('reports a possibly partial removal without allowing another submission', async () => {
  const { flow, deleteDirectory, deleted } = mount()
  deleteDirectory.mockResolvedValueOnce({ ok: false, error: new RemoteError('workspace-file/delete-failed', 'unconfirmed', { path: folder.path }) })
  act(() => { flow.request(folder) })
  await waitFor(() => { expect(confirmButton('directory').disabled).toBe(false) })
  fireEvent.click(confirmButton('directory'))
  expect((await screen.findByRole('alert')).textContent).toBe(en['deleteFolder.unknown'])
  expect(confirmButton('directory').disabled).toBe(true)
  act(() => { flow.confirm() })
  expect(deleteDirectory).toHaveBeenCalledTimes(1)
  expect(deleted).not.toHaveBeenCalled()
})
