import type { EngineInterface, On, PressedLink, RenderElement, RenderNode, RenderSurface } from 'claude-code'
import { candidatePaths, fileRow, fileRowMarkdown, linkFilePaths, parseFileHref, takesOneFile, type LinkedFile } from './file-links'

// A text file holds no NUL byte in its first SAMPLE_BYTES.
const SAMPLE_BYTES = 8192
// Enough for every path of a long session; replies redraw often.
const MAX_CHECKED_PATHS = 500

/** Whether each path is a text file, checked or under way; past MAX_CHECKED_PATHS the oldest goes. */
const checkedPaths = new Map<string, Promise<boolean>>()

async function checkTextFile($: EngineInterface, path: string): Promise<boolean> {
  try {
    const stat = await $.fs.stat(path)
    if (stat.kind !== 'file') return false
    if (stat.size === 0) return true
    const { base64 } = (await $.fs.read(path, { as: 'bytes', length: SAMPLE_BYTES })) as { base64: string }
    return !atob(base64).includes("\0")
  } catch {
    return false
  }
}

function isTextFile($: EngineInterface, path: string): Promise<boolean> {
  const known = checkedPaths.get(path)
  if (known) return known
  const check = checkTextFile($, path)
  checkedPaths.set(path, check)
  if (checkedPaths.size > MAX_CHECKED_PATHS) {
    // A Map iterates in insertion order, so its first key is the oldest.
    const [oldest] = checkedPaths.keys()
    if (oldest !== undefined) checkedPaths.delete(oldest)
  }
  return check
}

type EngineDrawing = Extract<RenderElement, { type: 'engine' }>

/** Whether the node is the engine's own drawing, not a tree a hook drew. */
const isEngineDrawing = (node: RenderNode | undefined): node is EngineDrawing => typeof node === 'object' && node !== null && node.type === 'engine'

/** A Markdown leaf whose links the surface opens: one no plugin answers presses for. */
const isPlainMarkdown = (node: RenderElement): node is Extract<RenderElement, { type: 'Markdown' }> =>
  node.type === 'Markdown' && !('press' in node)

/**
 * The tree with each node `redraw` answers for replaced by that answer. A
 * node it answers undefined for stays, its children walked the same way.
 */
function redrawTree(node: RenderElement, redraw: (node: RenderElement) => RenderElement | undefined): RenderElement {
  const redrawn = redraw(node)
  if (redrawn !== undefined) return redrawn
  const children = (node as { children?: RenderNode[] }).children
  if (!Array.isArray(children)) return node
  return { ...node, children: children.map(child => (typeof child === 'string' ? child : redrawTree(child, redraw))) } as RenderElement
}

const lastLine = (text: string) => text.trim().split('\n').pop() || 'no reason given'

/** The theme colour of the dot on the row of a call that succeeded. */
const DONE_COLOR = 'success'
/** The theme colour of the mark before a row's result line. */
const RESULT_MARK_COLOR = 'inactive'

/** The tmux pane Claude Code runs in, on the terminal; undefined where a click cannot open an editor window. */
async function editorPane($: EngineInterface, surface: RenderSurface): Promise<string | undefined> {
  if (surface !== 'terminal') return undefined
  // A host that does not answer the lookup is treated as outside tmux.
  return (await $.env.get('TMUX_PANE').catch(() => undefined)) || undefined
}

/** What a press on a `file:` link runs: the file opens in the editor, in a window after the window of `pane`. */
const opensInEditor = ($: EngineInterface, pane: string) => (link: PressedLink) => {
  const file = parseFileHref(link.href)
  return file ? openInEditor($, file, pane) : undefined
}

/**
 * The count in the `Read <count> lines` line of a Read result's row;
 * undefined for a picture, a notebook, a PDF, and a text result the row
 * says more about. The result counts the empty line after a last line
 * break; the row does not.
 */
function plainReadLines(output: unknown): number | undefined {
  if (typeof output !== 'object' || output === null) return undefined
  const { type, file, artifactRead } = output as { type?: unknown; file?: { content?: unknown; numLines?: unknown; truncatedByTokenCap?: unknown; notText?: unknown }; artifactRead?: unknown }
  if (type !== 'text' || typeof file?.content !== 'string' || typeof file.numLines !== 'number' || artifactRead !== undefined) return undefined
  if (file.truncatedByTokenCap === true || file.notText !== undefined) return undefined
  return file.content.endsWith('\n') ? file.numLines - 1 : file.numLines
}

/**
 * Opens the file in the terminal editor ($VISUAL, $EDITOR, else nvim) in a new
 * tmux window after the window of `pane`, on the file's line when it has one.
 */
export async function openInEditor($: EngineInterface, file: LinkedFile, pane: string) {
  const editor = (await $.env.get('VISUAL')) || (await $.env.get('EDITOR')) || 'nvim'
  // `sh -c` splits an editor setting that carries flags; the path stays one argument.
  const command = file.line
    ? ['sh', '-c', `exec ${editor} "+$2" "$1"`, 'sh', file.path, file.line]
    : ['sh', '-c', `exec ${editor} "$1"`, 'sh', file.path]
  const dir = file.path.slice(0, file.path.lastIndexOf('/')) || '/'

  let reason: string
  try {
    // `new-window -t` takes a window, so the pane's window is looked up first.
    const lookup = await $.process.run(['tmux', 'display-message', '-p', '-t', pane, '#{window_id}'])
    const window = lookup.stdout.trim()
    if (lookup.exitCode === 0 && window) {
      const opened = await $.process.run(['tmux', 'new-window', '-a', '-t', window, '-c', dir, ...command])
      if (opened.exitCode === 0) return
      reason = lastLine(opened.stderr)
    } else {
      reason = lookup.exitCode === 0 ? 'tmux did not name the window' : lastLine(lookup.stderr)
    }
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
  }
  $.ui.toast(`Could not open ${file.path}: tmux said "${reason}"`)
}

/**
 * Makes file paths clickable in the fullscreen terminal inside tmux: a plain
 * click on one opens the file in the terminal editor in a new tmux window.
 *
 * In Claude's replies, each path that names a text file is a link, and one
 * that ends in `:<line>` opens at that line. The links go into the text the
 * engine drew, so the rewrite of a mod beneath this one stays. A tree a mod
 * beneath drew is kept: each plain Markdown block in it, and the engine's
 * drawing of the reply in it, is drawn again with its paths linked.
 *
 * In the row of a Read, Edit or Write call that succeeded, the path is a
 * link. The row reads as the engine's row does, the path in the colour of a
 * link; any other row is the engine's own. A Read row holds its
 * `Read <count> lines` line, so the engine's result block for that call is
 * not drawn.
 */
export function registerFileLinks(on: On) {
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const { tool, input, output, isExpanded } = e.props
    if (!takesOneFile(tool) || output === undefined || e.props.isErrored || e.props.isInterrupted) return next(e)
    const readLines = tool === 'Read' ? plainReadLines(output) : undefined
    if (tool === 'Read' && readLines === undefined) return next(e)
    const pane = await editorPane($, e.surface)
    if (!pane) return next(e)

    const drawn = await next(e)
    if (!isEngineDrawing(drawn)) return drawn
    const [cwd, home] = await Promise.all([$.session.cwd(), $.env.get('HOME')])
    const row = fileRow(tool, input, { cwd, home: home ?? '' }, isExpanded === true)
    if (!row) return drawn
    const header = fileRowMarkdown(row)
    const { Box, Markdown, Text } = $.ui.resolve(e)
    return (
      // The engine's row has one empty line above it.
      <Box flexDirection="column" marginTop={1}>
        <Box flexDirection="row">
          <Text color={DONE_COLOR}>{'⏺ '}</Text>
          <Box flexDirection="column" flexShrink={1}>
            <Markdown key={`file-links:row:${e.props.tool_use_id}`} text={header.text} pressableLinks={[header.href]} onLinkPress={opensInEditor($, pane)} />
          </Box>
        </Box>
        {readLines === undefined ? null : (
          <Box flexDirection="row">
            <Text color={RESULT_MARK_COLOR}>{'  ⎿  '}</Text>
            <Text>Read </Text>
            <Text weight="bold">{String(readLines)}</Text>
            <Text>{readLines === 1 ? ' line' : ' lines'}</Text>
          </Box>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.props.tool !== 'Read' || e.props.isErrored || plainReadLines(e.props.output) === undefined) return next(e)
    if (!(await editorPane($, e.surface))) return next(e)
    const drawn = await next(e)
    if (!isEngineDrawing(drawn)) return drawn
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (e.props.isSummary) return next(e)
    const pane = await editorPane($, e.surface)
    if (!pane) return next(e)

    const drawn = await next(e)
    // The trace ends at the engine's link when the engine drew the reply.
    const last = next.trace.at(-1)
    const engine = last?.plugin === 'engine' && isEngineDrawing(last.returned) ? { ref: last.returned.ref, props: last.received.props } : undefined

    /** The markdown a node draws as written: a plain Markdown block's, or that of the engine's drawing of the reply. */
    const markdownOf = (node: RenderElement) =>
      isPlainMarkdown(node) ? node.props.text : isEngineDrawing(node) && node.ref === engine?.ref ? engine.props.text : undefined

    const blocks: { node: RenderElement; text: string }[] = []
    redrawTree(drawn, node => {
      const text = markdownOf(node)
      if (text !== undefined) blocks.push({ node, text })
      return undefined
    })
    if (blocks.length === 0) return drawn

    const [cwd, home] = await Promise.all([$.session.cwd(), $.env.get('HOME')])
    const { Box, Markdown, Text } = $.ui.resolve(e)

    /** The markdown drawn with its file paths pressable; undefined when it names no text file. */
    const linkedMarkdown = async (markdown: string, key: string) => {
      const paths = candidatePaths(markdown, cwd, home ?? '')
      const textFiles = new Set<string>()
      await Promise.all(paths.map(async path => (await isTextFile($, path)) && textFiles.add(path)))
      const linked = linkFilePaths(markdown, { cwd, home: home ?? '', isTextFile: path => textFiles.has(path) })
      if (linked.hrefs.length === 0) return undefined
      return (
        <Markdown
          key={key}
          text={linked.text}
          pressableLinks={linked.hrefs}
          onLinkPress={opensInEditor($, pane)}
        />
      )
    }

    /** The engine's row of a reply, around the markdown. */
    const replyRow = (markdown: RenderElement) => (
      <Box flexDirection="row">
        <Text>{engine?.props.isFirstOfReply ? '⏺ ' : '  '}</Text>
        <Box flexDirection="column" flexShrink={1}>
          {markdown}
        </Box>
      </Box>
    )

    const drawnAgain = new Map<RenderElement, RenderElement>()
    await Promise.all(
      blocks.map(async ({ node, text }, i) => {
        const markdown = await linkedMarkdown(text, `file-links:${e.requestId}:${i}`)
        if (markdown) drawnAgain.set(node, isEngineDrawing(node) ? replyRow(markdown) : markdown)
      }),
    )
    return drawnAgain.size === 0 ? drawn : redrawTree(drawn, node => drawnAgain.get(node))
  })
}
