import type { On, RenderElement } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { expect, test } from 'claude-code/testing'
import { captureTexts, failed, ok, recordToasts } from './support'

const KEY = 'file-links:reply-1:0'
const REPLY = 'Look at `src/a.ts:12` and /repo/b.md, and https://example.com/x.'
const LINKED_REPLY = 'Look at [`src/a.ts:12`](file:///repo/src/a.ts#L12) and [/repo/b.md](file:///repo/b.md), and https://example.com/x.'
const DISK = new Map([
  ['/repo/src/a.ts', 'const a = 1\n'],
  ['/repo/b.md', '# B\n'],
  ['/repo/image.png', 'PNG\0data'],
])

type Machine = { env?: Record<string, string>; tmux?: (argv: readonly string[]) => ReturnType<typeof ok> }

/** Stands for the machine: environment, working directory, disk, and tmux. Returns each command run. */
function machine(on: On, { env = { TMUX_PANE: '%3', HOME: '/home/me' }, tmux }: Machine = {}): string[][] {
  const runs: string[][] = []
  on('env.get', async (_$, e) => ({ value: env[e.name] }))
  on('session.cwd', async () => ({ value: '/repo' }))
  on('fs.stat', async (_$, e) => {
    const text = DISK.get(e.path)
    return text === undefined ? { deny: 'ENOENT' } : { value: { kind: 'file', size: text.length, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', async (_$, e) => {
    const text = DISK.get(e.path)
    return text === undefined ? { deny: 'ENOENT' } : { value: { base64: btoa(text) } }
  })
  on('process.run', async (_$, e) => {
    runs.push([...e.argv])
    if (tmux) return { value: tmux(e.argv) }
    return { value: e.argv[1] === 'display-message' ? ok('@7\n') : ok('') }
  })
  return runs
}

const mountReply = ($: Engine, text: string, extra: { surface?: 'terminal' | 'desktop'; isSummary?: true; isFirstOfReply?: boolean } = {}) =>
  $.ui.mount({
    plugin: 'agent-to-nvim',
    surface: extra.surface ?? 'terminal',
    component: 'AssistantMessage',
    requestId: 'reply-1',
    viewport: { columns: 104, rows: 40 },
    props: { text, isFirstOfReply: extra.isFirstOfReply ?? true, ...(extra.isSummary ? { isSummary: true } : {}) },
  })

test('a reply with a file path draws a Markdown whose file links alone are pressable', async ($, on) => {
  machine(on)
  const reply = await mountReply($, REPLY)
  const markdown = await reply.find({ key: KEY })
  expect(markdown?.props).toMatchObject({ text: LINKED_REPLY, pressableLinks: ['file:///repo/src/a.ts#L12', 'file:///repo/b.md'] })
  expect((await reply.findAll({ type: 'Text' })).map(text => text.text)).toContain('⏺ ')
})

test('a reply a mod beneath rewrote is linked as that mod rewrote it', async ($, on) => {
  machine(on)
  on('ui.render', { component: 'AssistantMessage' }, async (_$, e, next) => next({ ...e, props: { ...e.props, text: `${e.props.text}\n\nSee also b.md.` } }))
  const reply = await mountReply($, REPLY)
  expect((await reply.find({ key: KEY }))?.props.text).toBe(`${LINKED_REPLY}\n\nSee also [b.md](file:///repo/b.md).`)
})

test('the engine\'s drawing inside a tree a mod beneath drew has its paths linked', async ($, on) => {
  machine(on)
  on(
    'ui.render',
    { component: 'AssistantMessage' },
    async (_$, e, next) => ({ type: 'Box', props: {}, children: [await next(e), { type: 'Text', props: {}, children: ['under the reply'] }] }) as unknown as RenderElement,
  )
  const reply = await mountReply($, REPLY)
  expect((await reply.find({ key: KEY }))?.props.text).toBe(LINKED_REPLY)
  expect((await reply.findAll({ type: 'Text' })).map(text => text.text)).toEqual(['⏺ ', 'under the reply'])
})

test('a later block of a reply is indented by two spaces', async ($, on) => {
  machine(on)
  const reply = await mountReply($, REPLY, { isFirstOfReply: false })
  expect((await reply.findAll({ type: 'Text' })).map(text => text.text)).toContain('  ')
})

const passesThrough = async (reply: Awaited<ReturnType<typeof mountReply>>) => expect(await reply.find({ key: KEY })).toBeUndefined()

test('off the terminal the reply is drawn as before', async ($, on) => {
  machine(on)
  await passesThrough(await mountReply($, REPLY, { surface: 'desktop' }))
})

test('outside tmux the reply is drawn as before', async ($, on) => {
  machine(on, { env: { HOME: '/home/me' } })
  await passesThrough(await mountReply($, REPLY))
})

test('a summary is drawn as before', async ($, on) => {
  machine(on)
  await passesThrough(await mountReply($, REPLY, { isSummary: true }))
})

test('a reply with no text file path is drawn as before', async ($, on) => {
  machine(on)
  await passesThrough(await mountReply($, 'See /repo/missing.ts and /repo/image.png.'))
})

test('a tree a hook beneath drew is kept', async ($, on) => {
  machine(on)
  const texts = captureTexts(on)
  const reply = await mountReply($, REPLY)
  await passesThrough(reply)
  expect(texts).toContain(REPLY)
})

test('a plain Markdown block in a tree a hook beneath drew has its paths linked', async ($, on) => {
  machine(on)
  on('ui.render', { component: 'AssistantMessage' }, async (_$, e) =>
    ({
      type: 'Box',
      props: {},
      children: [
        { type: 'Text', props: {}, children: ['stretch'] },
        { type: 'Markdown', props: { text: e.props.text } },
        { type: 'Markdown', props: { text: 'No paths here.' } },
      ],
    }) as unknown as RenderElement,
  )
  const reply = await mountReply($, REPLY)
  const markdowns = await reply.findAll({ type: 'Markdown' })
  expect(markdowns.map(markdown => markdown.props)).toMatchObject([
    { text: LINKED_REPLY, pressableLinks: ['file:///repo/src/a.ts#L12', 'file:///repo/b.md'] },
    { text: 'No paths here.' },
  ])
  expect((await reply.findAll({ type: 'Text' })).map(text => text.text)).toContain('stretch')
})

test('a press opens the file at its line in a new tmux window', async ($, on) => {
  const runs = machine(on, { env: { TMUX_PANE: '%3', HOME: '/home/me', EDITOR: 'vim -p' } })
  const reply = await mountReply($, REPLY)
  await reply.press({ key: KEY, link: { href: 'file:///repo/src/a.ts#L12' } })
  expect(runs).toEqual([
    ['tmux', 'display-message', '-p', '-t', '%3', '#{window_id}'],
    ['tmux', 'new-window', '-a', '-t', '@7', '-c', '/repo/src', 'sh', '-c', 'exec vim -p "+$2" "$1"', 'sh', '/repo/src/a.ts', '12'],
  ])
})

test('a press on a path without a line opens the file in nvim by default', async ($, on) => {
  const runs = machine(on)
  const reply = await mountReply($, REPLY)
  await reply.press({ key: KEY, link: { href: 'file:///repo/b.md' } })
  expect(runs[1]).toEqual(['tmux', 'new-window', '-a', '-t', '@7', '-c', '/repo', 'sh', '-c', 'exec nvim "$1"', 'sh', '/repo/b.md'])
})

test('a tmux failure shows a toast with the reason', async ($, on) => {
  machine(on, { tmux: argv => (argv[1] === 'display-message' ? ok('@7\n') : failed('create window failed: index in use')) })
  const toasts = recordToasts(on)
  const reply = await mountReply($, REPLY)
  await reply.press({ key: KEY, link: { href: 'file:///repo/b.md' } })
  expect(toasts).toEqual(['Could not open /repo/b.md: tmux said "create window failed: index in use"'])
})

const ROW_KEY = 'file-links:row:call-1'
// A result counts the empty line after the file's last line break.
const READ_B = { type: 'text', file: { filePath: '/repo/b.md', content: '# B\n', numLines: 2, startLine: 1, totalLines: 2 } }

type RowState = { output?: unknown; isErrored?: boolean; isInterrupted?: boolean; isExpanded?: boolean; surface?: 'terminal' | 'desktop' }

/** A tool call's row; without `output` the call has not ended. */
const mountRow = ($: Engine, tool: string, input: Record<string, unknown>, state: RowState = {}) =>
  $.ui.mount({
    plugin: 'agent-to-nvim',
    surface: state.surface ?? 'terminal',
    component: 'ToolUse',
    requestId: 'call-1',
    props: {
      tool_use_id: 'call-1',
      tool,
      input,
      isRunning: false,
      isErrored: state.isErrored ?? false,
      isInterrupted: state.isInterrupted ?? false,
      isExpanded: state.isExpanded ?? true,
      ...('output' in state ? { output: state.output } : {}),
    },
  })

const mountResult = ($: Engine, tool: string, output: unknown, isErrored = false) =>
  $.ui.mount({
    plugin: 'agent-to-nvim',
    surface: 'terminal',
    component: 'ToolResult',
    requestId: 'call-1',
    props: { tool_use_id: 'call-1', tool, output, isErrored, isExpanded: true },
  })

const EDIT_A = { file_path: '/repo/src/a.ts', old_string: 'a', new_string: 'b' }
const EDITED_A = { filePath: '/repo/src/a.ts' }
/** Checks the drawing is the engine's own, then unmounts it so the test can mount the call again. */
const isEngines = async (row: { drawn: () => Promise<RenderElement>; unmount: () => Promise<void> }) => {
  expect(await row.drawn()).toMatchObject({ type: 'engine' })
  await row.unmount()
}

test('the row of an edit that succeeded draws its path as a pressable link', async ($, on) => {
  machine(on)
  const row = await mountRow($, 'Edit', EDIT_A, { output: EDITED_A })
  expect((await row.find({ key: ROW_KEY }))?.props).toMatchObject({
    text: '**Update**([/repo/src/a\\.ts](file:///repo/src/a.ts))',
    pressableLinks: ['file:///repo/src/a.ts'],
  })
  expect(await row.find({ type: 'Text', text: '⏺ ' })).toMatchObject({ props: { color: 'success' } })
  expect(await row.find({ type: 'Text', text: 'Read ' })).toBeUndefined()
})

test('a row not shown in full draws the path without the working directory', async ($, on) => {
  machine(on)
  const row = await mountRow($, 'Write', { file_path: '/repo/b.md', content: '# B\n' }, { output: { filePath: '/repo/b.md' }, isExpanded: false })
  expect((await row.find({ key: ROW_KEY }))?.props.text).toBe('**Write**([b\\.md](file:///repo/b.md))')
})

test('a press on the path of a row opens the file in a new tmux window', async ($, on) => {
  const runs = machine(on)
  const row = await mountRow($, 'Edit', EDIT_A, { output: EDITED_A })
  await row.press({ key: ROW_KEY, link: { href: 'file:///repo/src/a.ts' } })
  expect(runs[1]).toEqual(['tmux', 'new-window', '-a', '-t', '@7', '-c', '/repo/src', 'sh', '-c', 'exec nvim "$1"', 'sh', '/repo/src/a.ts'])
})

test('the row of a read holds its line count, and its result block is not drawn', async ($, on) => {
  machine(on)
  const row = await mountRow($, 'Read', { file_path: '/repo/b.md', offset: 1, limit: 1 }, { output: READ_B })
  expect((await row.find({ key: ROW_KEY }))?.props.text).toBe('**Read**([/repo/b\\.md](file:///repo/b.md) · lines 1-1)')
  expect((await row.findAll({ type: 'Text' })).map(text => text.text)).toEqual(['⏺ ', '  ⎿  ', 'Read ', '1', ' line'])
  const result = await mountResult($, 'Read', READ_B)
  expect(await result.drawn()).toMatchObject({ type: 'Box' })
  expect(await result.findAll({ type: 'Text' })).toEqual([])
})

test('a read that ends inside the file counts every line it returned, in the plural', async ($, on) => {
  machine(on)
  const row = await mountRow($, 'Read', { file_path: '/repo/b.md', limit: 3 }, { output: { ...READ_B, file: { ...READ_B.file, content: 'a\nb\nc', numLines: 3 } } })
  expect((await row.findAll({ type: 'Text' })).map(text => text.text)).toEqual(['⏺ ', '  ⎿  ', 'Read ', '3', ' lines'])
})

test('the row of a file tool has one empty line above it', async ($, on) => {
  machine(on)
  const row = await mountRow($, 'Edit', EDIT_A, { output: EDITED_A })
  expect(await row.drawn()).toMatchObject({ type: 'Box', props: { marginTop: 1 } })
})

test('a row whose call has not ended, failed or was interrupted is the engine\'s', async ($, on) => {
  machine(on)
  await isEngines(await mountRow($, 'Edit', EDIT_A))
  await isEngines(await mountRow($, 'Edit', EDIT_A, { output: 'String to replace not found in file.', isErrored: true }))
  await isEngines(await mountRow($, 'Edit', EDIT_A, { output: 'Interrupted', isInterrupted: true }))
})

test('a read whose result is not plain text keeps the engine\'s row and result block', async ($, on) => {
  machine(on)
  const picture = { type: 'image', file: { base64: 'AA==', type: 'image/png', originalSize: 1 } }
  const cut = { ...READ_B, file: { ...READ_B.file, truncatedByTokenCap: true } }
  for (const output of [picture, cut]) {
    await isEngines(await mountRow($, 'Read', { file_path: '/repo/b.md' }, { output }))
    await isEngines(await mountResult($, 'Read', output))
  }
  await isEngines(await mountResult($, 'Read', 'File does not exist.', true))
})

test('the result block of an edit and the row of another tool are the engine\'s', async ($, on) => {
  machine(on)
  await isEngines(await mountResult($, 'Edit', EDITED_A))
  await isEngines(await mountRow($, 'Bash', { command: 'ls' }, { output: { stdout: '', stderr: '' } }))
})

test('off the terminal the rows are the engine\'s', async ($, on) => {
  machine(on)
  await isEngines(await mountRow($, 'Edit', EDIT_A, { output: EDITED_A, surface: 'desktop' }))
})

test('outside tmux the rows and a read\'s result block are the engine\'s', async ($, on) => {
  machine(on, { env: { HOME: '/home/me' } })
  await isEngines(await mountRow($, 'Edit', EDIT_A, { output: EDITED_A }))
  await isEngines(await mountResult($, 'Read', READ_B))
})

test('a row a hook beneath drew is kept', async ($, on) => {
  machine(on)
  on('ui.render', { component: 'ToolUse' }, async () => ({ type: 'Text', props: {}, children: ['another mod'] }) as unknown as RenderElement)
  const row = await mountRow($, 'Edit', EDIT_A, { output: EDITED_A })
  expect(await row.find({ key: ROW_KEY })).toBeUndefined()
  expect(await row.find({ type: 'Text', text: 'another mod' })).toBeDefined()
})
