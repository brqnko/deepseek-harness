/**
 * Recorded reads highlight Python stubs, PowerShell, and CSV. The CodeMirror file preview highlights the first two and
 * shows CSV, which defaults to Spreadsheet, as plain text.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser } from 'playwright'
import { expect, it } from 'vitest'
import {
  captureStableAria, compareOrRefreshGolden, fixtureUserPrompts, launchWebScaffold,
  recordFixture, watchConsole, webSnapshotMode,
} from './scaffold.ts'
import { connectFreshWorkspace, expandTurnProcesses, newEnglishPage } from './support.ts'

const DIR = fileURLToPath(new URL('../../../snapshots/web/code-language', import.meta.url))
const FIXTURE = join(DIR, 'session.v4.jsonl')
const MODE = webSnapshotMode()
const FILES = [
  { name: 'sample.pyi', lang: 'py', previewLang: 'python', text: 'from typing import Protocol\n\nclass Greeter(Protocol):\n    def greet(self, name: str) -> str: ...\n' },
  { name: 'deploy.ps1', lang: 'ps1', previewLang: 'powershell', text: 'param([string]$Name = "World")\nWrite-Host "Hello, $Name"\n' },
  { name: 'table.csv', lang: 'csv', previewLang: 'csv', text: 'name,count\napples,12\npears,7\n' },
] as const

it('replays highlighted Python stubs, PowerShell and CSV reads with their document previews', async () => {
  const prompt = MODE === 'record'
    ? 'Use the read tool exactly once per file to read sample.pyi, deploy.ps1 and table.csv in the current directory. Use these relative paths. Do not run commands or change files. Then reply exactly: Read all three files.'
    : fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))[0]!
  const scaffold = await launchWebScaffold({
    ...(MODE === 'record' ? {} : { replayFixture: FIXTURE }),
    compareReplaySession: true,
  })
  let browser: Browser | undefined
  try {
    const cwd = join(scaffold.workspaceCwd, 'workspace')
    await mkdir(cwd, { recursive: true })
    await Promise.all(FILES.map(file => writeFile(join(cwd, file.name), file.text)))
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const settled = scaffold.whenTurnSettled()
    const input = page.locator('[data-composer-input]').first()
    await input.fill(prompt)
    await input.press('Enter')
    const sessionId = await settled
    const session = scaffold.ctx.agents.get(sessionId)?.session
    if (session === undefined) throw new Error('read turn has no Session')
    const reads = session.snapshotEvents().flatMap(event => event.type === 'tool/result' ? [event.data.meta] : [])
    expect(reads).toHaveLength(FILES.length)
    for (const file of FILES) {
      expect(reads).toContainEqual(expect.objectContaining({ path: join(cwd, file.name), lang: file.lang }))
      expect(await readFile(join(cwd, file.name), 'utf8')).toBe(file.text)
    }
    if (MODE === 'record') await recordFixture(scaffold, sessionId, FIXTURE)

    const folderPath = join(cwd, 'keep-folder')
    await mkdir(folderPath)
    await writeFile(join(folderPath, 'keep.txt'), 'keep\n')
    await expandTurnProcesses(page)
    await page.locator('[data-sidebar-right-expand]').click()
    await page.locator('[data-sidebar-right-guide-entry="files"]').click()
    await page.getByRole('button', { name: 'Workspace file actions', exact: true }).click()
    await page.getByRole('menuitem', { name: 'New file', exact: true }).click()
    const create = page.getByRole('dialog', { name: 'New file', exact: true })
    await create.getByRole('textbox', { name: 'File name' }).fill('unsaved.txt')
    await create.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(readFile(join(cwd, 'unsaved.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    const sample = page.locator('[data-files-navigator]:visible').getByRole('button', { name: 'sample.pyi', exact: true })
    await sample.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete file', exact: true }).click()
    const confirmation = page.getByRole('dialog', { name: 'Delete this file?' })
    await confirmation.getByText(join(cwd, 'sample.pyi'), { exact: true }).waitFor()
    await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await readFile(join(cwd, 'sample.pyi'), 'utf8')).toBe(FILES[0].text)
    await page.getByRole('button', { name: 'More actions for keep-folder', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Delete folder', exact: true }).click()
    const folderDelete = page.getByRole('dialog', { name: 'Delete this folder?', exact: true })
    await folderDelete.getByText(folderPath, { exact: true }).waitFor()
    await folderDelete.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await readFile(join(folderPath, 'keep.txt'), 'utf8')).toBe('keep\n')
    const toggle = page.locator('[data-files-navigator-toggle]:visible')
    const preview = page.locator('[data-textpreview-url]')
    const snapshots: string[] = []
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin })
    for (const file of FILES) {
      const readSelector = `[data-tool="read"]:has-text("${file.name}")`
      const read = page.locator(readSelector)
      await read.locator('[data-disclosure-row]').click()
      await read.locator('[data-read]').scrollIntoViewIfNeeded()
      await expect.poll(() => read.locator('[data-read] span[style*="color:"]').count()).toBeGreaterThan(0)
      expect(await read.getByText(file.lang, { exact: true }).count()).toBe(1)
      snapshots.push(`## Read ${file.name}\n\n${await captureStableAria(page, readSelector, scaffold.workspaceCwd)}`)
      // The first file replaces the files page; later ones open from the pane's navigator.
      // The files page always shows its tree and draws no toggle.
      if (await toggle.count() > 0 && await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
      await page.locator('[data-files-navigator]:visible [data-files-entry="file"]').getByRole('button', { name: file.name, exact: true }).click()
      const viewer = preview.locator('[data-document-viewer-menu]')
      if (file.name === 'table.csv') {
        await expect.poll(() => viewer.innerText()).toBe('Spreadsheet')
        await preview.locator('[data-excel-preview] canvas').first().waitFor()
        await viewer.click()
        await page.getByRole('menuitem', { name: 'Code', exact: true }).click()
      }
      const code = preview.locator('[data-code-viewer]')
      await expect.poll(() => code.locator('.cm-line').allTextContents()).toEqual(file.text.trimEnd().split('\n'))
      // CodeMirror has no CSV grammar.
      const tokens = code.locator('.cm-line span:not([data-diff-marker])')
      if (file.name === 'table.csv') expect(await tokens.count()).toBe(0)
      else await expect.poll(() => tokens.count()).toBeGreaterThan(0)
      expect(await preview.getByText(file.previewLang, { exact: true }).count()).toBe(1)
      snapshots.push(`## Preview ${file.name}\n\n${await captureStableAria(page, '[data-code-viewer]', scaffold.workspaceCwd)}`)
      const source = code.getByRole('textbox', { name: 'Code', exact: true })
      await source.press('ControlOrMeta+a')
      await source.press('ControlOrMeta+c')
      await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll('\r\n', '\n')))
        .toBe(file.text.replace(/\n$/u, ''))
      await read.locator('[data-disclosure-row]').click()
    }
    if (MODE !== 'record') await compareOrRefreshGolden(join(DIR, 'ui.expected.md'), snapshots.join('\n\n'), MODE)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await scaffold.close()
    }
  }
})
