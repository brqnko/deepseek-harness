/** Filename form for the directory captured by the Files menu. */
import { useId, useState, type ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import { canNameFile } from './file-creation.ts'
import type { FileCreateState } from './file-creation.ts'
import css from './FileDeleteDialog.module.css'

type Props = PropsLocale<'sidebarFiles'> & {
  readonly useCreation: SnapshotSelectorHook<FileCreateState | null>
  readonly cancel: () => void
  readonly confirm: (name: string) => void
}

/** Show the filename form while a directory is selected. @param props - current request, actions and copy. @returns the active dialog. */
export function FileCreateDialog({ useCreation, ...props }: Props): ReactNode {
  const state = useCreation(value => value)
  return state === null ? null : <CreateForm {...props} state={state} />
}

function CreateForm({ state, cancel, confirm, t }: Omit<Props, 'useCreation'> & { readonly state: FileCreateState }): ReactNode {
  const formId = useId()
  const folderId = useId()
  const [name, setName] = useState('')
  const busy = state.kind === 'creating'
  const editable = canNameFile(state)
  const blocked = !editable || name.trim() === ''
  return <Modal open title={t('create.action')} closeLabel={t('settings.close')} onClose={cancel} dismissDisabled={busy}
    footer={<>
      <Button variant="outline" disabled={busy} onClick={cancel}>{t('delete.cancel')}</Button>
      <Button variant="primary" type="submit" form={formId} disabled={blocked}>{t('create.confirm')}</Button>
    </>}>
    <form id={formId} className={css.createForm} onSubmit={(event) => {
      event.preventDefault()
      if (!blocked) confirm(name)
    }}>
      <bdi className={css.path} id={folderId}>{state.target.path}</bdi>
      <label className={css.filenameLabel}>
        {t('create.filename')}
        <input className={css.filename} data-modal-autofocus aria-describedby={folderId} value={name} readOnly={!editable}
          autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          onChange={(event) => { setName(event.currentTarget.value) }} />
      </label>
      <div role="status">{busy && t('create.pending')}</div>
      {state.kind === 'failed' && <div className={css.error} role="alert">{t(state.failure)}</div>}
    </form>
  </Modal>
}
