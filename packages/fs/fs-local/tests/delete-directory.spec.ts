/** Recursive deletion assertions use isolated real directories and their on-disk state. */
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, parse } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FsVersion } from '@deepseek-ai/dsh-fs'
import { describe, expect, it, onTestFinished } from 'vitest'
import LocalFileSystem from '../src/index.ts'

async function setup() {
  const parent = await realpath(tmpdir())
  const prefix = join(parent, 'dsh-delete-directory-')
  const root = await mkdtemp(prefix)
  if (!isAbsolute(root) || !root.startsWith(prefix)) throw new Error('Unexpected test directory')
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const ctx = new Context()
  const service = await ctx.plugin(LocalFileSystem, { cwd: root })
  onTestFinished(() => service.dispose())
  const selected = async (path: string) => {
    const target = await ctx.fs.resolve(path)
    const info = await ctx.fs.stat(target)
    if (!info) throw new Error('Missing test target')
    return { target, expected: { version: info.version } }
  }
  return { fs: ctx.fs, root, selected }
}

describe('deleteDirectory', () => {
  it('deletes nested files and directory links without touching linked contents', async () => {
    const { fs, root, selected } = await setup()
    const folder = join(root, 'chosen')
    const outside = join(root, 'outside')
    await mkdir(join(folder, 'nested'), { recursive: true })
    await mkdir(outside)
    await writeFile(join(folder, 'nested', 'file'), 'delete')
    await writeFile(join(outside, 'file'), 'keep')
    await symlink(outside, join(folder, 'nested', 'directory-link'), 'junction')
    const { target, expected } = await selected(folder)
    await expect(fs.deleteDirectory(target, expected)).resolves.toBeUndefined()
    await expect(lstat(folder)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(outside, 'file'), 'utf8')).toBe('keep')
  })

  it('checks type and cancellation and refuses a changed or missing version', async () => {
    const { fs, root, selected } = await setup()
    const folder = join(root, 'chosen')
    const file = join(folder, 'file')
    await mkdir(folder)
    const { target, expected } = await selected(folder)
    await expect(fs.deleteDirectory(target, expected, AbortSignal.abort())).rejects.toMatchObject({ code: 'FS_ABORTED' })
    await writeFile(file, 'keep')
    await expect(fs.deleteDirectory(target, expected)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    const fileEntry = await selected(file)
    await expect(fs.deleteDirectory(fileEntry.target, fileEntry.expected)).rejects.toMatchObject({ code: 'FS_NOT_DIRECTORY' })
    const missing = await fs.resolve(join(root, 'missing'))
    await expect(fs.deleteDirectory(missing, expected)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(await readFile(file, 'utf8')).toBe('keep')
  })

  it('refuses the filesystem root without consulting its version', async () => {
    const { fs, root } = await setup()
    const target = await fs.resolve(parse(root).root)
    await expect(fs.deleteDirectory(target, { version: FsVersion('never-a-root-version') }))
      .rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
  })

  it('refuses a selected directory symlink', async () => {
    const { fs, root, selected } = await setup()
    const outside = join(root, 'outside')
    const link = join(root, 'chosen')
    await mkdir(outside)
    await writeFile(join(outside, 'file'), 'keep')
    await symlink(outside, link, 'junction')
    const { target, expected } = await selected(link)
    await expect(fs.deleteDirectory(target, expected)).rejects.toMatchObject({ code: 'FS_NOT_DIRECTORY' })
    await expect(fs.deleteDirectory({ ...target, displayPath: `${link}/` }, expected)).rejects.toMatchObject({ code: 'FS_NOT_DIRECTORY' })
    expect(await readFile(join(outside, 'file'), 'utf8')).toBe('keep')
  })

  it('refuses to redirect a previously selected target even within its workspace', async () => {
    const { fs, root, selected } = await setup()
    const from = join(root, 'parent')
    const alternate = join(root, 'alternate')
    await mkdir(join(from, 'chosen'), { recursive: true })
    await mkdir(join(alternate, 'chosen'), { recursive: true })
    await writeFile(join(alternate, 'chosen', 'file'), 'keep')
    const { target, expected } = await selected(join(from, 'chosen'))
    const parked = join(root, 'parked')
    expect(isAbsolute(from) && isAbsolute(parked) && from.startsWith(root) && parked.startsWith(root)).toBe(true)
    await rename(from, parked)
    await symlink(alternate, from, 'junction')
    await expect(fs.deleteDirectory(target, expected, undefined, { mode: 'workspace-write', workspaceRoot: root }))
      .rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    expect(await readFile(join(alternate, 'chosen', 'file'), 'utf8')).toBe('keep')
    expect((await lstat(join(parked, 'chosen'))).isDirectory()).toBe(true)
  })

  it('serializes two confirmations of the same directory version', async () => {
    const { fs, root, selected } = await setup()
    const folder = join(root, 'chosen')
    await mkdir(folder)
    const { target, expected } = await selected(folder)
    await expect(Promise.allSettled([fs.deleteDirectory(target, expected), fs.deleteDirectory(target, expected)]))
      .resolves.toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { code: 'FS_STALE_VERSION' } }])
  })

  // POSIX directory permissions do not restrict root and cannot pin this outcome on Windows.
  it.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)('reports partial removal when a later rmdir is denied', async () => {
    const { fs, root, selected } = await setup()
    const folder = join(root, 'chosen')
    const child = join(folder, 'child')
    const file = join(child, 'removed-first')
    await mkdir(child, { recursive: true })
    await writeFile(file, 'remove')
    await chmod(folder, 0o555)
    try {
      const { target, expected } = await selected(folder)
      await expect(fs.deleteDirectory(target, expected)).rejects.toMatchObject({ code: 'FS_DELETE_OUTCOME_UNKNOWN' })
      await expect(lstat(file)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await lstat(child)).isDirectory()).toBe(true)
    } finally { await chmod(folder, 0o755) }
  })
})
