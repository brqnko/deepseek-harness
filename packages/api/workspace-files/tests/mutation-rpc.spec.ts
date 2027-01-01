/** File and directory mutations cross the Session lookup and Gateway over an isolated workspace. */
import { lstat, mkdir, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises'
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
  await ctx.use(SessionStore)
  await ctx.use(MemorySessionDataService)
  await ctx.use(TypertRegistry)
  await ctx.use(RemoteAccessService)
  await ctx.use(TypertGateway)
  await ctx.use((scope) => { new ConnectionAuthentication(scope); new HostConnectionService(scope, []) })
  await ctx.use(WorkspaceFiles)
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

function inspectDirectory(path: string, sessionId = harness.scope.sessionId, client = rpc) {
  return client.call('/api', 'workspaceFiles/inspectDirectoryForDeletion', { args: { workspaceFileScopeId: sessionId, path } }, signal())
}

function removeDirectory(path: string, expectedVersion: string, sessionId = harness.scope.sessionId, client = rpc) {
  return client.call('/api', 'workspaceFiles/deleteDirectory', request(path, expectedVersion, sessionId), signal())
}

async function inspectedDirectoryVersion(path: string): Promise<string> {
  const result = await inspectDirectory(path)
  if (!result.ok) throw new Error(`directory inspection failed: ${result.error.code} ${result.error.message}`)
  const { value } = result
  if (typeof value !== 'object' || value === null || !('version' in value) || typeof value.version !== 'string') {
    throw new Error('directory inspection returned no version')
  }
  return value.version
}

function create(directory: string, name: string, sessionId = harness.scope.sessionId, client = rpc) {
  return client.call('/api', 'workspaceFiles/createFile', { args: { workspaceFileScopeId: sessionId, directory, name } }, signal())
}

function stat(path: string) {
  return harness.ctx.workspaceFiles.stat(harness.scope, { path }, signal())
}

it('rejects local mutations when the Session authorizes only a remote host with the same path', async () => {
  const { ctx, workspace } = harness
  ctx.provide('workingDirectory', { host: () => ({ id: 'remote', cwd: workspace }) } as never)
  const denied = { ok: false, error: { code: 'workspace-file/host-not-authorized' } }
  expect(await create('.', 'note.txt')).toMatchObject(denied)
  expect(await remove('note.txt', 'v')).toMatchObject(denied)
  expect(await inspectDirectory('folder')).toMatchObject(denied)
  expect(await removeDirectory('folder', 'v')).toMatchObject(denied)
  await expect(lstat(join(workspace, 'note.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
})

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
  vi.spyOn(fs, 'writeText').mockImplementationOnce(async (target, content, options, signal, policy) => {
    await writeFile(path, 'another writer')
    return writeText(target, content, options, signal, policy)
  })

  expect(await create('.', 'notes.txt')).toMatchObject({ ok: false, error: { code: 'workspace-file/already-exists' } })
  expect(await readFile(path, 'utf8')).toBe('another writer')
})

it.each(['', '.', '..', 'folder/note', 'folder\\note', 'invalid\0name', 'note.', 'note ', 'aux.txt', 'note:stream'])(
  'refuses the invalid leaf name %j', async (name) => {
    expect(await create('.', name)).toMatchObject({ ok: false, error: { code: 'gateway/bad-request' } })
    const dir = await harness.ctx.workspaceFiles.list(harness.scope, { path: harness.workspace }, signal())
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
  await mkdir(join(harness.workspace, 'folder'))
  const { version } = await stat(path)
  const directoryVersion = await inspectedDirectoryVersion('folder')
  const { ctx } = harness
  const session = ctx.sessions.get(harness.scope.sessionId)
  if (session === undefined) throw new Error('the fixture Session is missing')
  const cold = brandString<SessionId>('stored-delete-session')
  ctx.provide('sessionPersistence', {
    stat: async (id: SessionId) => id === cold ? { header: { ...session.header, id: cold }, eventCount: 0 } : undefined,
  } as never)
  expect(await rpc.call('/api', 'workspaceFiles/deleteFile', request(path, version, cold), signal())).toMatchObject({
    ok: false, error: { code: 'workspace-file/delete-denied', details: { reason: 'inactive-session' } },
  })
  expect(await create('.', 'not-created', cold)).toMatchObject({
    ok: false, error: { code: 'workspace-file/create-denied', details: { reason: 'inactive-session' } },
  })
  const inactive = { ok: false, error: { code: 'workspace-file/delete-denied', details: { reason: 'inactive-session' } } }
  expect(await inspectDirectory('folder', cold)).toMatchObject(inactive)
  expect(await removeDirectory('folder', directoryVersion, cold)).toMatchObject(inactive)
  vi.spyOn(ctx.sandboxPolicy, 'resolve').mockReturnValue({ mode: 'read-only', workspaceRoot: harness.workspace })
  expect(await remove(path, version)).toMatchObject({
    ok: false, error: { code: 'workspace-file/delete-denied', details: { reason: 'read-only' } },
  })
  expect(await create('.', 'not-created')).toMatchObject({
    ok: false, error: { code: 'workspace-file/create-denied', details: { reason: 'read-only' } },
  })
  const readOnly = { ok: false, error: { code: 'workspace-file/delete-denied', details: { reason: 'read-only' } } }
  expect(await inspectDirectory('folder')).toMatchObject(readOnly)
  expect(await removeDirectory('folder', directoryVersion)).toMatchObject(readOnly)
  expect(await readFile(path, 'utf8')).toBe('retained')
  expect((await lstat(join(harness.workspace, 'folder'))).isDirectory()).toBe(true)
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
  const folder = join(harness.workspace, 'folder')
  await writeFile(path, 'retained')
  await mkdir(folder)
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
  expect(await reader.call('/api', 'workspaceFiles/stat', { args: { workspaceFileScopeId: scope.sessionId, location: { path } } }, signal()))
    .toMatchObject({ ok: true, value: { version } })
  expect(await reader.call('/api', 'workspaceFiles/deleteFile', request(path, version), signal()))
    .toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
  expect(await create('.', 'not-created', scope.sessionId, reader))
    .toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
  expect(await inspectDirectory(folder, scope.sessionId, reader))
    .toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
  expect(await removeDirectory(folder, version, scope.sessionId, reader))
    .toMatchObject({ ok: false, error: { code: 'remote-access/denied' } })
  expect(await readFile(path, 'utf8')).toBe('retained')
  expect((await lstat(folder)).isDirectory()).toBe(true)
  await expect(lstat(join(harness.workspace, 'not-created'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('deletes a folder with current nested contents without following links inside it', async () => {
  const folder = join(harness.workspace, 'folder')
  const nested = join(folder, 'nested')
  const file = join(nested, 'notes.txt')
  const kept = join(harness.outside, 'retained.txt')
  await mkdir(nested, { recursive: true })
  await writeFile(file, 'original')
  await writeFile(kept, 'retained')
  await symlink(harness.outside, join(nested, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
  const version = await inspectedDirectoryVersion('folder')

  await writeFile(file, 'changed after inspection')
  expect(await removeDirectory('folder', version)).toMatchObject({ ok: true })
  await expect(lstat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(kept, 'utf8')).toBe('retained')
})

it('refuses the workspace root, a final link and ancestors that redirect to another directory', async () => {
  const { workspace, outside } = harness
  const parent = join(workspace, 'parent')
  const child = join(parent, 'child')
  await mkdir(child, { recursive: true })
  await mkdir(join(outside, 'child'))
  await writeFile(join(child, 'keep'), 'workspace content')
  await writeFile(join(outside, 'child', 'keep'), 'outside content')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(parent, join(workspace, 'inside-link'), linkType)
  await symlink(outside, join(workspace, 'outside-link'), linkType)
  const version = await inspectedDirectoryVersion(child)

  for (const path of ['.', workspace, outside, '../outside', 'inside-link/child', 'outside-link/child']) {
    const refusal = { ok: false, error: { code: 'workspace-file/outside-workspace' } }
    expect(await inspectDirectory(path)).toMatchObject(refusal)
    expect(await removeDirectory(path, version)).toMatchObject(refusal)
  }
  const notDirectory = { ok: false, error: { code: 'workspace-file/not-directory', details: { kind: 'symlink' } } }
  expect(await inspectDirectory('inside-link/')).toMatchObject(notDirectory)
  expect(await removeDirectory('inside-link/', version)).toMatchObject(notDirectory)
  expect(await readFile(join(child, 'keep'), 'utf8')).toBe('workspace content')
  expect(await readFile(join(outside, 'child', 'keep'), 'utf8')).toBe('outside content')
})

it('allows the workspace root alias without treating a link below it as a root alias', async () => {
  const { ctx, workspace, outside } = harness
  const alias = join(outside, 'workspace-alias')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(join(workspace, 'parent', 'child'), { recursive: true })
  await symlink(workspace, alias, linkType)
  await symlink(join(workspace, 'parent'), join(workspace, 'link'), linkType)
  vi.spyOn(ctx.sandboxPolicy, 'resolve').mockReturnValue({ mode: 'workspace-write', workspaceRoot: alias })

  const folder = join(alias, 'parent', 'child')
  const version = await inspectedDirectoryVersion(folder)
  expect(await removeDirectory(join(alias, 'link', 'child'), version)).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  expect(await removeDirectory(folder, version)).toMatchObject({ ok: true })
  await expect(lstat(join(workspace, 'parent', 'child'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await lstat(alias)).isSymbolicLink()).toBe(true)
})

it('refuses a workspace alias redirected after the Host checked the selection', async () => {
  const { ctx, workspace, outside } = harness
  const alias = join(outside, 'workspace-alias')
  const alternate = join(outside, 'alternate')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await mkdir(join(workspace, 'folder'))
  await mkdir(join(alternate, 'folder'), { recursive: true })
  await symlink(workspace, alias, linkType)
  vi.spyOn(ctx.sandboxPolicy, 'resolve').mockReturnValue({ mode: 'workspace-write', workspaceRoot: alias })
  const folder = join(alias, 'folder')
  const version = await inspectedDirectoryVersion(folder)
  const deleteDirectory = ctx.fs.deleteDirectory.bind(ctx.fs)
  vi.spyOn(ctx.fs, 'deleteDirectory').mockImplementationOnce(async (...args) => {
    await rename(alias, join(outside, 'parked-alias'))
    await symlink(alternate, alias, linkType)
    return deleteDirectory(...args)
  })

  expect(await removeDirectory(folder, version)).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  expect((await lstat(join(workspace, 'folder'))).isDirectory()).toBe(true)
  expect((await lstat(join(alternate, 'folder'))).isDirectory()).toBe(true)
})

it('keeps a replacement folder at the same path when the inspected version is stale', async () => {
  const folder = join(harness.workspace, 'folder')
  const old = join(harness.workspace, 'old-folder')
  await mkdir(folder)
  await writeFile(join(folder, 'notes.txt'), 'old content')
  const version = await inspectedDirectoryVersion('folder')
  await rename(folder, old)
  await mkdir(folder)
  await writeFile(join(folder, 'notes.txt'), 'replacement content')

  expect(await removeDirectory('folder', version)).toMatchObject({ ok: false, error: { code: 'workspace-file/stale-version' } })
  expect(await readFile(join(folder, 'notes.txt'), 'utf8')).toBe('replacement content')
  expect(await readFile(join(old, 'notes.txt'), 'utf8')).toBe('old content')
})

it('reports a partially removed directory as unconfirmed and hides provider diagnostics', async () => {
  const folder = join(harness.workspace, 'folder')
  const removed = join(folder, 'removed.txt')
  const remaining = join(folder, 'remaining.txt')
  await mkdir(folder)
  await writeFile(removed, 'removed')
  await writeFile(remaining, 'remaining')
  const version = await inspectedDirectoryVersion(folder)
  vi.spyOn(harness.ctx.fs, 'deleteDirectory').mockImplementationOnce(async () => {
    await unlink(removed)
    throw Object.assign(new Error('provider diagnostic'), { code: 'FS_DELETE_OUTCOME_UNKNOWN' })
  })

  const result = await removeDirectory(folder, version)
  expect(result).toMatchObject({ ok: false, error: { code: 'workspace-file/delete-failed', details: { path: folder } } })
  expect(JSON.stringify(result)).not.toContain('provider diagnostic')
  await expect(lstat(removed)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(remaining, 'utf8')).toBe('remaining')
})

it.each([
  ['FS_NOT_DIRECTORY', 'workspace-file/stale-version'],
  ['FS_STALE_VERSION', 'workspace-file/stale-version'],
  ['FS_SANDBOX_DENIED', 'workspace-file/delete-denied'],
  ['FS_OPERATION_UNSUPPORTED', 'workspace-file/delete-unsupported'],
  ['FS_ABORTED', 'gateway/cancelled'],
])('reports rejected directory deletion (%s) as %s', async (code, remoteCode) => {
  const folder = join(harness.workspace, 'folder')
  await mkdir(folder)
  const version = await inspectedDirectoryVersion(folder)
  vi.spyOn(harness.ctx.fs, 'deleteDirectory').mockRejectedValueOnce(Object.assign(new Error('provider diagnostic'), { code }))
  expect(await removeDirectory(folder, version)).toMatchObject({ ok: false, error: { code: remoteCode } })
  expect((await lstat(folder)).isDirectory()).toBe(true)
})

it.each(['workspace-write', 'danger-full-access'] as const)('limits the provider policy to the selected workspace under %s', async (mode) => {
  const { ctx, scope, workspace, outside } = harness
  vi.spyOn(ctx.sandboxPolicy, 'resolve').mockReturnValue({ mode, workspaceRoot: workspace, additionalWritableRoots: [outside] })
  const writes = vi.spyOn(ctx.fs, 'writeText')
  const deletions = vi.spyOn(ctx.fs, 'deleteFile')
  const directoryDeletions = vi.spyOn(ctx.fs, 'deleteDirectory')
  const root = ctx.fs.processPath(await ctx.fs.resolve(workspace))

  expect(await create('.', 'note.txt')).toMatchObject({ ok: true })
  const { version } = await stat(join(workspace, 'note.txt'))
  expect(await remove('note.txt', version)).toMatchObject({ ok: true })
  await mkdir(join(workspace, 'folder'))
  const directoryVersion = await inspectedDirectoryVersion('folder')
  expect(await removeDirectory(outside, directoryVersion)).toMatchObject({ ok: false, error: { code: 'workspace-file/outside-workspace' } })
  expect(await removeDirectory('folder', directoryVersion)).toMatchObject({ ok: true })

  const expected = { mode: 'workspace-write', workspaceRoot: root, sessionId: scope.sessionId }
  expect(writes.mock.calls[0]?.[2]).toEqual({ createMode: 0o600, expected: { kind: 'createIfAbsent' } })
  expect(writes.mock.calls[0]?.[4]).toEqual(expected)
  expect(deletions.mock.calls[0]?.[3]).toEqual(expected)
  expect(directoryDeletions.mock.calls[0]?.[3]).toEqual(expected)
})
