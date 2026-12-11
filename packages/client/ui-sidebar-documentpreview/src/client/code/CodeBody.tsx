/** Incrementally highlighted source; the document owner supplies the accumulated text and wrap preference. */
import type { KeyboardEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { CodeBlock, languageForPath } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { DocumentPreviewProps } from '../document/contract.ts'
import { selectAllPreviewText } from '../select-all.ts'
import type {} from './locales.ts'
import css from './CodeBody.module.css'

/** Document owner props and this renderer's localized controls. */
export type CodeBodyProps = DocumentPreviewProps & PropsLocale<'sidebarCodePreview'>

function selectCodeText(event: KeyboardEvent<HTMLDivElement>): void {
  const preview = event.currentTarget
  const source = preview.querySelector('[data-code-block-content]')
  /* v8 ignore next -- CodeBlock always renders a source viewport separate from its toolbar. */
  if (source === null) return
  if (event.target === preview || event.nativeEvent.composedPath().includes(source)) {
    selectAllPreviewText(event, source)
  }
}

/**
 * Keep Select All within the loaded source when the code display has focus.
 * @param props - accumulated document contents and framework props.
 * @returns one stable CodeBlock, or no body for non-text contents.
 */
export function CodeBody({ resourceAddress, content, wrap, scrollportRef, t }: CodeBodyProps): ReactNode {
  if (content.kind !== 'text') return null
  const file = parseFileAddress(resourceAddress)
  if (file === undefined) throw new Error(`ui-sidebar-documentpreview: not a file address "${resourceAddress}"`)
  const language = languageForPath(file.path)
  return (
    <div className={css.renderer} data-code-preview data-text-interaction-source="" data-wrap={wrap} tabIndex={0} onKeyDown={selectCodeText}>
      <CodeBlock
        className={css.code}
        contentRef={scrollportRef}
        code={content.text}
        lang={language}
        streaming={!content.eof}
        wrap={wrap}
        lineNumbers
        copyLabel={t('copy')}
        copiedLabel={t('copied')}
        toolbarLabels={{ codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') }}
      />
    </div>
  )
}
