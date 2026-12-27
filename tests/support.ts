import type { On, ProcessRunResult, RenderElement } from 'claude-code'

export function ok(stdout: string): ProcessRunResult {
  return { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
}

export function failed(stderr: string): ProcessRunResult {
  return { ...ok(''), exitCode: 1, stderr }
}

/**
 * Stands for a mod beneath the plugin that draws an AssistantMessage as a
 * tree of its own. Returns each text the plugin passed on, in order.
 */
export function captureTexts(on: On): string[] {
  const texts: string[] = []
  on('ui.render', { component: 'AssistantMessage' }, async (_$, e) => {
    texts.push(e.props.text)
    return { type: 'Text', props: {}, children: [e.props.text] } as unknown as RenderElement
  })
  return texts
}

/** Stands for the notification bar. Returns each toast's text, in order. */
export function recordToasts(on: On): string[] {
  const toasts: string[] = []
  on('ui.toast', async (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  return toasts
}
