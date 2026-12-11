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

const target = { sessionId: 'file-deletion-test' as SessionId, path: '/workspace/src/draft.txt', workspaceRoot: '/workspace' }
const messages: Readonly<Partial<Record<string, string>>> = en
type Remote = Parameters<typeof createFileDeletion>[0]

function mount() {
  const stat = vi.fn<Remote['stat']>().mockResolvedValue({ ok: true, value: { absolutePath: target.path, version: 'version-1' } })
  const deleteFile = vi.fn<Remote['deleteFile']>().mockResolvedValue({ ok: true, value: undefined })
  const deleted = vi.fn()
  const flow = createFileDeletion({ stat, deleteFile }, deleted)
  const { deletion } = flow
  render(<FileDeleteDialog useDeletion={selector => selector(useSyncExternalStore(
    listener => deletion.subscribe(listener), () => deletion.getSnapshot(),
  ))} t={key => messages[key] ?? key} cancel={flow.cancel} confirm={flow.confirm} />)
  return { flow, stat, deleteFile, deleted }
}

function confirmButton(): HTMLButtonElement {
  return screen.getByRole<HTMLButtonElement>('button', { name: en['delete.action'] })
}

it('requires a separate confirmation before deleting the captured file and version', async () => {
  const { flow, deleteFile, deleted } = mount()
  act(() => { flow.request(target) })
  await waitFor(() => { expect(confirmButton().disabled).toBe(false) })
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
