/** The shared, area-local outlet for text actions in one Session. */
import { useCallback, useRef } from 'react'
import type { FactoryComponentPropsOf } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TextInteractionGesture } from '../contract/text-interaction.ts'
import { useTextInteraction } from './interaction.ts'
import { readDocumentText } from './document-text.ts'
import css from './InteractionSurface.module.css'

/**
 * Attach text gestures to the nearest positioned interaction area.
 * @param props - area policy and framework-injected Session dispatch and renderer.
 * @returns An out-of-flow surface inside the owner’s content, empty until an action is selected.
 */
export function InteractionSurface({ area, readSourceText, dispatchInteraction, useInteractionIds, renderSlot }:
FactoryComponentPropsOf<'conversation.text-interaction'>) {
  const root = useRef<HTMLElement | null>(null)
  const surface = useRef<HTMLDivElement | null>(null)
  const bindSurface = useCallback((element: HTMLDivElement | null) => {
    surface.current = element
    root.current = element?.closest<HTMLElement>('[data-text-interaction-area]') ?? null
  }, [])
  const dispatch = useCallback((gesture: TextInteractionGesture) => dispatchInteraction(gesture, area), [area, dispatchInteraction])
  const readSource = useCallback((source: HTMLElement, range: Range) => {
    const text = readSourceText?.(source, range)
    return text === undefined ? readDocumentText(source, range) : text
  }, [readSourceText])
  const interaction = useTextInteraction(root, surface, dispatch, useInteractionIds(ids => ids), area, readSource)
  return (
    <div ref={bindSurface} className={css.surface} data-text-interaction-surface="" aria-hidden={interaction.active === null}>
      {interaction.active !== null && renderSlot('conversation.chat.text-interaction', {
        trigger: interaction.active.trigger, readText: interaction.readText,
        dismiss: interaction.dismiss, clearSelection: interaction.clearSelection,
      }, { entryKey: interaction.active.id })}
    </div>
  )
}
