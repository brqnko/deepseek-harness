/** Scoped Select All for the source-text document renderers. */
import type { KeyboardEvent } from 'react'

/**
 * Replace the browser's page-wide Select All with a selection of the loaded source.
 * @param event - keydown delivered by the focused preview.
 * @param source - element containing only loaded source text, not preview controls.
 */
export function selectAllPreviewText(event: KeyboardEvent, source: Element): void {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.shiftKey
    || event.metaKey === event.ctrlKey || event.key.toLowerCase() !== 'a') return
  source.ownerDocument.getSelection()?.selectAllChildren(source)
  event.preventDefault()
}
