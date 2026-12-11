/** Confirmation for one captured Files row; the flow owns all Remote requests. */
import { useId } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { FileDeleteState } from './file-deletion.ts'
import css from './FileDeleteDialog.module.css'

type Props = PropsLocale<'sidebarFiles'> & {
  readonly useDeletion: SnapshotSelectorHook<FileDeleteState | null>
  readonly cancel: () => void
  readonly confirm: () => void
}

/** @param props - the captured request and confirmation actions. @returns the dialog, if a request is active. */
export function FileDeleteDialog({ useDeletion, cancel, confirm, t }: Props) {
  const state = useDeletion(value => value)
  const details = useId()
  if (state === null) return null
  const deleting = state.kind === 'deleting'
  const folder = state.target.kind === 'directory'
  return <Modal open tone="warning" onClose={cancel} closeLabel={t('settings.close')} dismissDisabled={deleting}
    title={t(folder ? 'deleteFolder.title' : 'delete.title')}
    footer={<>
      <Button variant="outline" aria-describedby={details} data-modal-autofocus disabled={deleting} onClick={cancel}>{t('delete.cancel')}</Button>
      <Button variant="outline" aria-describedby={details} className={css.deleteAction}
        disabled={state.kind !== 'ready'} onClick={confirm}>{t(folder ? 'deleteFolder.action' : 'delete.action')}</Button>
    </>}>
    <div id={details} className={css.details}>
      <p>{t(folder ? 'deleteFolder.description' : 'delete.description')}</p>
      <bdi className={css.path}>{state.target.path}</bdi>
    </div>
    <div role="status">
      {state.kind === 'checking' && t('loading')}
      {deleting && t('delete.pending')}
    </div>
    {state.kind === 'failed' && <div className={css.error} role="alert">{t(state.failure)}</div>}
  </Modal>
}
