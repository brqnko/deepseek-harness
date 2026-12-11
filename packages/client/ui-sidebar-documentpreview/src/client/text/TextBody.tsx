/** Plain source display for files without a more specific document renderer. */
import type { ReactNode } from 'react'
import type { DocumentPreviewProps } from '../document/contract.ts'
import { selectAllPreviewText } from '../select-all.ts'
import { linesOf } from './lines.ts'
import css from '../TextPreview.module.css'

/**
 * Show loaded source lines with navigation targets. Select All stays within the focused preview.
 * @param props - document contents and standard tab information.
 * @returns the focusable plain-text document, or nothing for non-text content.
 */
export function TextBody({ content, useTabInfo }: DocumentPreviewProps): ReactNode {
  const { tab } = useTabInfo()
  const params = tab.navigation.params
  const target = params !== undefined && 'line' in params ? params.line : undefined
  if (content.kind !== 'text') return null
  return (
    <div className={css.textDocument} data-textpreview-plain data-text-interaction-source="" tabIndex={0}
      onKeyDown={(event) => { selectAllPreviewText(event, event.currentTarget) }}>
      {content.pages.map(page => (
        <pre key={page.offset} className={css.page} data-textpreview-page={page.offset}>
          {linesOf(page).map((text, index) => {
            const number = page.offset + index
            return (
              <div
                key={number}
                className={css.line}
                data-textpreview-line={number}
                {...number === target ? { 'data-textpreview-target': number } : {}}
              >
                {text}{'\n'}
              </div>
            )
          })}
        </pre>
      ))}
    </div>
  )
}
