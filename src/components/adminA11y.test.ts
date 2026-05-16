import { describe, expect, it } from 'vitest'
import adminPanelSource from './AdminPanel.tsx?raw'
import confirmDialogSource from './ConfirmDialog.tsx?raw'
import inputBarSource from './InputBar.tsx?raw'
import lightboxSource from './Lightbox.tsx?raw'
import taskCardSource from './TaskCard.tsx?raw'
import toastSource from './Toast.tsx?raw'

describe('admin and core control accessibility source contracts', () => {
  it('does not use blocking browser prompts for admin edits', () => {
    expect(adminPanelSource).not.toContain('window.prompt')
    expect(adminPanelSource).toContain('editingGroupId')
    expect(adminPanelSource).toContain('editingQuotaUserId')
  })

  it('keeps safe admin state reflected in query parameters', () => {
    expect(adminPanelSource).toContain("params.set('section', activeSection)")
    expect(adminPanelSource).toContain("params.set('range', statsRange)")
    expect(adminPanelSource).toContain("params.set('providerTab', providerDetailTab)")
    expect(adminPanelSource).not.toContain("params.set('clientSecret'")
    expect(adminPanelSource).not.toContain("params.set('secret'")
  })

  it('keeps the owner first-run checklist visible and linked to admin sections', () => {
    expect(adminPanelSource).toContain('Owner setup checklist')
    expect(adminPanelSource).toContain('Owner first-run checklist')
    expect(adminPanelSource).toContain('No enabled Provider is available yet')
    expect(adminPanelSource).toContain("setActiveSection('providers')")
    expect(adminPanelSource).toContain("setActiveSection('invites')")
    expect(adminPanelSource).toContain("setActiveSection('oidc')")
    expect(adminPanelSource).toContain("setActiveSection('stats')")
    expect(adminPanelSource).toContain("setActiveSection('tasks')")
  })

  it('adds semantic dialog and live-region surfaces', () => {
    expect(confirmDialogSource).toContain('role="dialog"')
    expect(confirmDialogSource).toContain('aria-modal="true"')
    expect(confirmDialogSource).toContain('aria-labelledby')
    expect(toastSource).toContain("role={toast.type === 'error' ? 'alert' : 'status'}")
    expect(toastSource).toContain('aria-live')
    expect(lightboxSource).toContain('role="dialog"')
    expect(lightboxSource).toContain('aria-modal="true"')
  })

  it('adds keyboard and screen-reader affordances to custom controls', () => {
    expect(taskCardSource).toContain('role="button"')
    expect(taskCardSource).toContain('tabIndex={0}')
    expect(taskCardSource).toContain('onKeyDown')
    expect(taskCardSource).toContain('aria-label="删除任务记录"')
    expect(inputBarSource).toContain('role="textbox"')
    expect(inputBarSource).toContain('aria-multiline="true"')
    expect(inputBarSource).toContain('aria-label="提示词输入框"')
    expect(lightboxSource).toContain('aria-label="上一张图片"')
    expect(lightboxSource).toContain('aria-label="下一张图片"')
  })
})
