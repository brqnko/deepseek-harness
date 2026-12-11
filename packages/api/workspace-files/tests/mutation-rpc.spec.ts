/** File creation and deletion cross the Session lookup and Gateway over an isolated workspace. */
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { createWebConnectionRpc } from '@deepseek-ai/dsh-client-connection/src/client/rpc.ts'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceFiles from '../src/index.ts'
import { openWorkspace, signal, type Harness } from './harness.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    /** Test-only caller with permission to inspect one Session's files. */
    'workspace-files-test-reader': { readonly kind: 'workspace-files-test-reader' }
  }
}

let harness: Harness
let rpc: ReturnType<typeof createWebConnectionRpc>

beforeEach(async () => {
  harness = await openWorkspace('dsh-workspace-mutation-')
  const ctx = harness.ctx
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccessService)
  await ctx.plugin(TypertGateway)
  await ctx.plugin((scope) => { new ConnectionAuthentication(scope); new HostConnectionService(scope, []) })
  await ctx.plugin(WorkspaceFiles)
  await createLiveSession(ctx, { id: harness.scope.sessionId, meta: { cwd: harness.workspace, origin: 'subagent' } })
  rpc = rpcFor(ctx.connection.browserPeer)
})

afterEach(async () => {
  await harness.ctx.fiber.dispose()
  await harness.dispose()
})

function rpcFor(peer: PeerScope) {
  const handler = harness.ctx.connection.createSharedFetchHandler('/api')
  return createWebConnectionRpc(async (path, init) => handler.fetch(new Request(new URL(path, 'http://host'), init), peer))
}

function request(path: string, expectedVersion: string, sessionId = harness.scope.sessionId) {
  return { args: { workspaceFileScopeId: sessionId, path, expectedVersion } }
}

function remove(path: string, expectedVersion: string) {
  return rpc.call('/api', 'workspaceFiles/deleteFile', request(path, expectedVersion), signal())
}

function create(directory: string, name: string, sessionId = harness.scope.sessionId, client = rpc) {
  return client.call('/api', 'workspaceFiles/createFile', { args: { workspaceFileScopeId: sessionId, directory, name } }, signal())
}

function stat(path: string) {
  return harness.ctx.workspaceFiles.stat(harness.scope, path, signal())
}

it('creates an empty file in the workspace root or an existing directory', async () => {
  const folder = join(harness.workspace, 'nested')
  await mkdir(folder)
  expect(await create('.', '.config')).toMatchObject({ ok: true })
  expect(await create(folder, '作業メモ.md')).toMatchObject({ ok: true })
  expect(await readFile(join(harness.workspace, '.config'), 'utf8')).toBe('')
  expect(await readFile(join(folder, '作業メモ.md'), 'utf8')).toBe('')
})

it('does not overwrite an existing name, including a dangling symlink', async () => {
  const file = join(harness.workspace, 'notes.txt')
  const link = join(harness.workspace, 'dangling')
  const referent = join(harness.workspace, 'missing')
  await writeFile(file, 'retained')
  await symlink(referent, link, 'file')

  expect(await create('.', 'notes.txt')).toMatchObject({ ok: false, error: { code: 'workspace-file/already-exists' } })
  expect(await create('.', 'dangling')).toMatchObject({ ok: false, error: { code: 'workspace-file/already-exists' } })
  expect(await readFile(file, 'utf8')).toBe('retained')
  expect((await lstat(link)).isSymbolicLink()).toBe(true)
  await expect(lstat(referent)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('leaves a competing creation in place when the name changes from absent to present', async () => {
  const path = join(harness.workspace, 'notes.txt')
  const { fs } = harness.ctx
  const writeText = fs.writeText.bind(fs)
  vi.spyOn(fs, 'writeText').mockImplementationOnce(async (target, content, guard, signal, policy) => {
    await writeFile(path, 'another writer')
    return writeText(target, content, guard, signal, policy)
  })

  expect(await create('.', 'notes.txt')).toMatchObject({ ok: false, error: { code: 'workspace-file/already-exists' } })
  expect(await readFile(path, 'utf8')).toBe('another writer')
})

it.each(['', '.', '..', 'folder/note', 'folder\\note', 'invalid\0name', 'note.', 'note ', 'aux.txt', 'note:stream'])(
  'refuses the invalid leaf name %j', async (name) => {
    expect(await create('.', name)).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    const dir = await harness.ctx.workspaceFiles.list(harness.scope, '.', signal())
    expect(dir.entries).toEqual([])
  },
)

it('requires an existing directory and refuses a directory link that leaves the workspace', async () => {
  await writeFile(join(harness.workspace, 'existing.txt'), 'retained')
  await symlink(harness.outside, join(harness.workspace, 'out'), process.platform === 'win32' ? 'junction' : 'dir')

  expect(await create('missing', 'note')).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found' } })
  expect(await create('existing.txt', 'note')).toMatchObject({ ok: false, error: { code: 'workspace-file/not-directory' } })
  expect(await create(harness.outside, 'note')).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  expect(await create('out', 'note')).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  await expect(lstat(join(harness.workspace, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(lstat(join(harness.outside, 'note'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['absolute', 'relative'] as const)('deletes just the inspected regular file through an owner call (%s path)', async (kind) => {
  const path = join(harness.workspace, 'sample.bin')
  const kept = join(harness.workspace, 'retained.txt')
  await writeFile(path, Uint8Array.of(0, 255))
  await writeFile(kept, 'retained')
  const { version } = await stat(path)

  expect(await remove(kind === 'absolute' ? path : 'sample.bin', version)).toMatchObject({ ok: true })
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(kept, 'utf8')).toBe('retained')
})

it('keeps a newer version and a file that changes again before the provider checks the guard', async () => {
  const path = join(harness.workspace, 'notes.txt')
  await writeFile(path, 'first version')
  const first = await stat(path)
  await writeFile(path, 'newer')
  expect(await remove(path, first.version)).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  expect(await readFile(path, 'utf8')).toBe('newer')

  const current = await stat(path)
  const { fs } = harness.ctx
  const deleteFile = fs.deleteFile.bind(fs)
  vi.spyOn(fs, 'deleteFile').mockImplementationOnce(async (target, guard, signal, policy) => {
    await writeFile(path, 'written before deletion')
    return deleteFile(target, guard, signal, policy)
  })
  expect(await remove(path, current.version)).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  expect(await readFile(path, 'utf8')).toBe('written before deletion')
})

it('refuses a directory, a final symlink, a missing file and a blank version', async () => {
  const path = join(harness.workspace, 'notes.txt')
  await writeFile(path, 'retained')
  await mkdir(join(harness.workspace, 'folder'))
  await symlink(path, join(harness.workspace, 'link.txt'), 'file')
  const { version } = await stat(path)

  expect(await remove('folder', version)).toMatchObject({ ok: false, error: { code: 'workspace-file/not-regular-file', details: { kind: 'directory' } } })
  expect(await remove('link.txt', version)).toMatchObject({ ok: false, error: { code: 'workspace-file/not-regular-file', details: { kind: 'symlink' } } })
  expect(await remove('missing', version)).toMatchObject({ ok: false, error: { code: 'workspace-file/not-found' } })
  expect(await remove('', version)).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
  expect(await remove('notes.txt\0', version)).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
  expect(await remove(path, '')).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
  expect(await readFile(path, 'utf8')).toBe('retained')
  expect(await readFile(join(harness.workspace, 'link.txt'), 'utf8')).toBe('retained')
})

it('refuses paths that leave the workspace by spelling or by resolving an ancestor', async () => {
  const inside = join(harness.workspace, 'inside.txt')
  const outside = join(harness.outside, 'outside.txt')
  await writeFile(inside, 'inside')
  await writeFile(outside, 'outside')
  const directoryLink = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(harness.outside, join(harness.workspace, 'out'), directoryLink)
  await symlink(harness.workspace, join(harness.outside, 'in'), directoryLink)
  for (const [path, version] of [
    [outside, (await stat(outside)).version],
    ['../outside/outside.txt', (await stat(outside)).version],
    ['out/outside.txt', (await stat(outside)).version],
    [join(harness.outside, 'in', 'inside.txt'), (await stat(inside)).version],
  ] as const) {
    expect(await remove(path, version)).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  }
  expect(await readFile(inside, 'utf8')).toBe('inside')
  expect(await readFile(outside, 'utf8')).toBe('outside')
})

it('refuses writes in a stored Session and a live read-only Session even when the filesystem does not confine', async () => {
  const path = join(harness.workspace, 'notes.txt')
  await writeFile(path, 'retained')
  const { version } = await stat(path)
  const { ctx } = harness
  const session = ctx.sessions.get(harness.scope.sessionId)
  if (session === undefined) throw new Error('the fixture Session is missing')
  const cold = brandString<SessionId>('stored-delete-session')
  ctx.provide('sessionPersistence', {
    stat: async (id: SessionId) => id === cold ? { header: { ...session.header, id: cold } } : undefined,
  } as never)
  expect(await rpc.call('/api', 'workspaceFiles/deleteFile', request(path, version, cold), signal())).toMatchObject({
    ok: false, error: { code: 'workspace-file/delete-denied', details: { reason: 'inactive-session' } },
  })
  expect(await create('.', 'not-created', cold)).toMatchObject({
    ok: false, error: { code: 'workspace-file/create-denied', details: { reason: 'inactive-session' } },
  })
  vi.spyOn(ctx.sandboxPolicy, 'resolve').mockReturnValue({ mode: 'read-only', workspaceRoot: harness.workspace })
  expect(await remove(path, version)).toMatchObject({
    ok: false, error: { code: 'workspace-file/delete-denied', details: { reason: 'read-only' } },
  })
  expect(await create('.', 'not-created')).toMatchObject({
    ok: false, error: { code: 'workspace-file/create-denied', details: { reason: 'read-only' } },
  })
  expect(await readFile(path, 'utf8')).toBe('retained')
  await expect(lstat(join(harness.workspace, 'not-created'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each([
  ['FS_NOT_FOUND', 'workspace-file/not-found'],
  ['FS_NOT_REGULAR_FILE', 'workspace-file/stale-version'],
  ['FS_PERMISSION_DENIED', 'workspace-file/delete-denied'],
  ['FS_SANDBOX_DENIED', 'workspace-file/delete-denied'],
  ['FS_IO_ERROR', 'workspace-file/delete-failed'],
  ['FS_ABORTED', 'gateway/cancelled'],
])('reports the provider failure %s as %s without claiming deletion', async (code, remoteCode) => {
  const path = join(harness.workspace, 'notes.txt')
  await writeFile(path, 'retained')
  const { version } = await stat(path)
  vi.spyOn(harness.ctx.fs, 'deleteFile').mockRejectedValueOnce(Object.assign(new Error('provider diagnostic'), { code }))
  const result = await remove(path, version)
  expect(result).toMatchObject({ ok: false, error: { code: remoteCode } })
  expect(JSON.stringify(result)).not.toContain('provider diagnostic')
  expect(await readFile(path, 'utf8')).toBe('retained')
})

it('denies mutations to a Peer granted inspection for the same Session', async () => {
  const path = join(harness.workspace, 'notes.txt')
  await writeFile(path, 'retained')
  const { version } = await stat(path)
  const { ctx, scope } = harness
  ctx.remoteAccess.registerPolicy('workspace-files-test-reader', {
    bindings: () => [{
      role: { name: 'workspace-files-test:inspect', resource: 'session', actions: ['workspaceFiles/stat'] },
      resource: { kind: 'session', id: scope.sessionId },
    }],
  })
  const peer = ctx.connection.createPeer({ principal: { kind: 'workspace-files-test-reader' }, interactions: 'none' })
  const reader = rpcFor(peer)
  expect(await reader.call('/api', 'workspaceFiles/stat', { args: { workspaceFileScopeId: scope.sessionId, path } }, signal()))
    .toMatchObject({ ok: true, value: { version } })
  expect(await reader.call('/api', 'workspaceFiles/deleteFile', request(path, version), signal()))
    .toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
  expect(await create('.', 'not-created', scope.sessionId, reader))
    .toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
  expect(await readFile(path, 'utf8')).toBe('retained')
  await expect(lstat(join(harness.workspace, 'not-created'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['workspace-write', 'danger-full-access'] as const)('limits the provider policy to the selected workspace under %s', async (mode) => {
  const { ctx, scope, workspace, outside } = harness
  vi.spyOn(ctx.sandboxPolicy, 'resolve').mockReturnValue({ mode, workspaceRoot: workspace, additionalWritableRoots: [outside] })
  const writes = vi.spyOn(ctx.fs, 'writeText')
  const deletions = vi.spyOn(ctx.fs, 'deleteFile')
  const root = ctx.fs.processPath(await ctx.fs.resolve(workspace))

  expect(await create('.', 'note.txt')).toMatchObject({ ok: true })
  const { version } = await stat('note.txt')
  expect(await remove('note.txt', version)).toMatchObject({ ok: true })

  const expected = { mode: 'workspace-write', workspaceRoot: root, sessionId: scope.sessionId }
  expect(writes.mock.calls[0]?.[4]).toEqual(expected)
  expect(deletions.mock.calls[0]?.[3]).toEqual(expected)
})
