// @vitest-environment jsdom
import { useSyncExternalStore } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { FileCreateDialog } from '../src/client/FileCreateDialog.tsx'
import { createFileCreation } from '../src/client/file-creation.ts'
import { en } from '../src/client/locales.ts'

afterEach(cleanup)

const target = { sessionId: 'file-create-test' as SessionId, path: '/workspace/src', workspaceRoot: '/workspace' }
const messages: Readonly<Partial<Record<string, string>>> = en
type Remote = Parameters<typeof createFileCreation>[0]

it('keeps the captured directory and allows a different name after a conflict', async () => {
  const createFile = vi.fn<Remote['createFile']>()
    .mockResolvedValueOnce({ ok: false, error: new RemoteError('workspace-file/already-exists', 'exists', { path: '/workspace/src/existing.txt' }) })
  const pending = Promise.withResolvers<Awaited<ReturnType<Remote['createFile']>>>()
  createFile.mockReturnValueOnce(pending.promise)
  const created = vi.fn()
  const flow = createFileCreation({ createFile }, created)
  const { creation } = flow
  render(<FileCreateDialog useCreation={selector => selector(useSyncExternalStore(
    listener => creation.subscribe(listener), () => creation.getSnapshot(),
  ))} t={key => messages[key] ?? key} cancel={flow.cancel} confirm={flow.confirm} />)

  act(() => { flow.request(target) })
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: en['create.filename'] })
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: en['create.confirm'] })
  expect(document.activeElement).toBe(input)
  expect(submit.disabled).toBe(true)
  fireEvent.change(input, { target: { value: '../elsewhere.txt' } })
  fireEvent.click(submit)
  expect(screen.getByRole('alert').textContent).toBe(en['create.invalid'])
  expect(createFile).not.toHaveBeenCalled()

  fireEvent.change(input, { target: { value: 'existing.txt' } })
  fireEvent.click(submit)
  expect((await screen.findByRole('alert')).textContent).toBe(en['create.exists'])
  expect(input.value).toBe('existing.txt')
  expect(created).not.toHaveBeenCalled()

  fireEvent.change(input, { target: { value: 'new file.txt' } })
  fireEvent.click(submit)
  expect(input.readOnly).toBe(true)
  expect(screen.getByRole('status').textContent).toBe(en['create.pending'])
  act(() => { flow.request({ ...target, path: '/workspace/other' }); flow.confirm('duplicate.txt') })
  expect(createFile).toHaveBeenCalledTimes(2)
  expect(createFile).toHaveBeenLastCalledWith(target.sessionId, target.path, 'new file.txt', expect.any(AbortSignal))
  await act(async () => {
    pending.resolve({ ok: true, value: undefined })
    await pending.promise
  })
  expect(created).toHaveBeenCalledExactlyOnceWith(target, 'new file.txt')
  expect(screen.queryByRole('dialog')).toBeNull()
})
