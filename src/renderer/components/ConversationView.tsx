import React, { useRef, useEffect, useState, useMemo, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import rehypeKatex from 'rehype-katex'
import 'katex/dist/katex.min.css'
import {
  FileText, PencilSimple, FileArrowUp, Terminal, MagnifyingGlass, Globe,
  Robot, Question, Wrench, FolderOpen, Copy, Check, CaretRight, CaretDown,
  SpinnerGap, ArrowCounterClockwise, Square, Trash,
} from '@phosphor-icons/react'
import { useSessionStore } from '../stores/sessionStore'
import { PermissionCard } from './PermissionCard'
import { PermissionDeniedCard } from './PermissionDeniedCard'
import { ThinkingIndicator } from './ThinkingIndicator'
import { persistSettings } from '../settings-sync'
import { HotkeyTip } from './HotkeyTip'
import { FolderRequestCard } from './FolderRequestCard'
import { useColors, useThemeStore } from '../theme'
import { overlaySize } from '../../shared/layout'
import type { Message } from '../../shared/types'
import { looksLikePath } from '../../shared/file-paths'

// ─── Constants ───

const INITIAL_RENDER_CAP = 100
const PAGE_SIZE = 100
const REMARK_PLUGINS = [remarkGfm, remarkMath] // Hoisted — prevents re-parse on every render
const REHYPE_PLUGINS = [rehypeKatex]

// ─── Types ───

type GroupedItem =
  | { kind: 'user'; message: Message }
  | { kind: 'assistant'; message: Message }
  | { kind: 'system'; message: Message }
  | { kind: 'tool-group'; messages: Message[] }

// ─── Helpers ───

function groupMessages(messages: Message[]): GroupedItem[] {
  const result: GroupedItem[] = []
  let toolBuf: Message[] = []

  const flushTools = () => {
    if (toolBuf.length > 0) {
      result.push({ kind: 'tool-group', messages: [...toolBuf] })
      toolBuf = []
    }
  }

  for (const msg of messages) {
    if (msg.role === 'tool') {
      toolBuf.push(msg)
    } else {
      flushTools()
      if (msg.role === 'user') result.push({ kind: 'user', message: msg })
      else if (msg.role === 'assistant') result.push({ kind: 'assistant', message: msg })
      else result.push({ kind: 'system', message: msg })
    }
  }
  flushTools()
  return result
}

// ─── Main Component ───

export function ConversationView() {
  const tabs = useSessionStore((s) => s.tabs)
  const activeTabId = useSessionStore((s) => s.activeTabId)
  const sendMessage = useSessionStore((s) => s.sendMessage)
  const staticInfo = useSessionStore((s) => s.staticInfo)
  const scrollRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const [renderOffset, setRenderOffset] = useState(0) // 0 = show from tail
  const isNearBottomRef = useRef(true)
  const prevTabIdRef = useRef(activeTabId)
  const colors = useColors()
  const expandedUI = useThemeStore((s) => s.expandedUI)
  const overlayWidth = useThemeStore((s) => s.overlayWidth)
  const overlayHeight = useThemeStore((s) => s.overlayHeight)
  const thinkingAnimation = useThemeStore((s) => s.thinkingAnimation)
  const narrowWidth = useThemeStore((s) => s.narrowWidth)
  const wideWidth = useThemeStore((s) => s.wideWidth)
  // Custom (resized) height is fixed so dragging the top edge always shows; presets stay max-heights.
  const convSize = overlaySize(expandedUI, overlayWidth, overlayHeight, { narrowWidth, wideWidth })

  const tab = tabs.find((t) => t.id === activeTabId)

  // Reset render offset and scroll state when switching tabs
  useEffect(() => {
    if (activeTabId !== prevTabIdRef.current) {
      prevTabIdRef.current = activeTabId
      setRenderOffset(0)
      isNearBottomRef.current = true
    }
  }, [activeTabId])

  // Track whether user is scrolled near the bottom
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
  }, [])

  // Auto-scroll when content changes and user is near bottom.
  const msgCount = tab?.messages.length ?? 0
  const lastMsg = tab?.messages[tab.messages.length - 1]
  const permissionQueueLen = tab?.permissionQueue?.length ?? 0
  const queuedCount = tab?.queuedPrompts?.length ?? 0
  const scrollTrigger = `${msgCount}:${lastMsg?.content?.length ?? 0}:${permissionQueueLen}:${queuedCount}`

  useEffect(() => {
    if (isNearBottomRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [scrollTrigger])

  // Group only the visible slice of messages
  const allMessages = tab?.messages ?? []
  const totalCount = allMessages.length
  const startIndex = Math.max(0, totalCount - INITIAL_RENDER_CAP - renderOffset * PAGE_SIZE)
  const visibleMessages = startIndex > 0 ? allMessages.slice(startIndex) : allMessages
  const hasOlder = startIndex > 0

  const grouped = useMemo(
    () => groupMessages(visibleMessages),
    [visibleMessages],
  )

  const hiddenCount = totalCount - visibleMessages.length

  const handleLoadOlder = useCallback(() => {
    setRenderOffset((o) => o + 1)
  }, [])

  if (!tab) return null

  const isRunning = tab.status === 'running' || tab.status === 'connecting'
  const isDead = tab.status === 'dead'
  const isFailed = tab.status === 'failed'
  const showInterrupt = isRunning && tab.messages.some((m) => m.role === 'user')

  if (tab.messages.length === 0) {
    return <EmptyState height={convSize.customHeight ? convSize.conversationHeight : undefined} />
  }

  // Messages from before initial render cap are "historical" — no motion
  const historicalThreshold = Math.max(0, totalCount - 20)

  const handleRetry = () => {
    const lastUserMsg = [...tab.messages].reverse().find((m) => m.role === 'user')
    if (lastUserMsg) {
      sendMessage(lastUserMsg.content)
    }
  }

  return (
    <div
      data-clod-ui
    >
      {/* Scrollable messages area */}
      <div
        ref={scrollRef}
        className="overflow-y-auto overflow-x-hidden px-4 pt-2 conversation-selectable"
        style={{ ...(convSize.customHeight ? { height: convSize.conversationHeight } : { maxHeight: convSize.conversationHeight }), paddingBottom: 28 }}
        onScroll={handleScroll}
      >
        {/* Load older button */}
        {hasOlder && (
          <div className="flex justify-center py-2">
            <button
              onClick={handleLoadOlder}
              className="text-[11px] px-3 py-1 rounded-full transition-colors"
              style={{ color: colors.textTertiary, border: `1px solid ${colors.toolBorder}` }}
            >
              Load {Math.min(PAGE_SIZE, hiddenCount)} older messages ({hiddenCount} hidden)
            </button>
          </div>
        )}

        <div className="space-y-1 relative">
          {grouped.map((item, idx) => {
            const msgIndex = startIndex + idx
            const isHistorical = msgIndex < historicalThreshold

            switch (item.kind) {
              case 'user':
                return <UserMessage key={item.message.id} message={item.message} skipMotion={isHistorical} canEdit={!isRunning && !!item.message.rewind} />
              case 'assistant': {
                // The last answer before the next prompt can delete the whole exchange.
                const next = grouped.slice(idx + 1).find((g) => g.kind !== 'tool-group' && g.kind !== 'system')
                const endsExchange = (!next || next.kind === 'user') && !isRunning
                return <AssistantMessage key={item.message.id} message={item.message} skipMotion={isHistorical} canDelete={endsExchange} />
              }
              case 'tool-group':
                return <ToolGroup key={`tg-${item.messages[0].id}`} tools={item.messages} skipMotion={isHistorical} />
              case 'system':
                return <SystemMessage key={item.message.id} message={item.message} skipMotion={isHistorical} />
              default:
                return null
            }
          })}
        </div>

        {/* Permission card (shows first item from queue) */}
        <AnimatePresence>
          {tab.permissionQueue.length > 0 && (
            <PermissionCard
              tabId={tab.id}
              permission={tab.permissionQueue[0]}
              queueLength={tab.permissionQueue.length}
            />
          )}
        </AnimatePresence>

        <FolderRequestCard tabId={tab.id} />

        {/* Permission denied fallback card */}
        <AnimatePresence>
          {tab.permissionDenied && (
            <PermissionDeniedCard
              tools={tab.permissionDenied.tools}
              sessionId={tab.claudeSessionId}
              projectPath={staticInfo?.projectPath || process.cwd()}
              onDismiss={() => {
                useSessionStore.setState((s) => ({
                  tabs: s.tabs.map((t) =>
                    t.id === tab.id ? { ...t, permissionDenied: null } : t
                  ),
                }))
              }}
            />
          )}
        </AnimatePresence>

        {/* Queued prompts */}
        <AnimatePresence>
          {tab.queuedPrompts.map((prompt, i) => (
            <QueuedMessage key={`queued-${i}`} content={prompt} />
          ))}
        </AnimatePresence>

        <div ref={bottomRef} />
      </div>

      {/* Activity row — overlaps bottom of scroll area as a fade strip */}
      <div
        className="flex items-center justify-between px-4 relative"
        style={{
          height: 28,
          minHeight: 28,
          marginTop: -28,
          background: `linear-gradient(to bottom, transparent, ${colors.containerBg} 70%)`,
          zIndex: 2,
        }}
      >
        {/* Left: status indicator */}
        <div className="flex items-center gap-1.5 text-[11px] min-w-0">
          {isRunning && (
            <span className="flex items-center gap-1.5">
              <ThinkingIndicator animation={thinkingAnimation} color={colors.statusRunning} />
              <span style={{ color: colors.textSecondary }}>{tab.currentActivity || 'Working...'}</span>
            </span>
          )}

          {isDead && (
            <span style={{ color: colors.statusError, fontSize: 11 }}>Session ended unexpectedly</span>
          )}

          {isFailed && (
            <span className="flex items-center gap-1.5">
              <span style={{ color: colors.statusError, fontSize: 11 }}>Failed</span>
              <button
                onClick={handleRetry}
                className="flex items-center gap-1 rounded-full px-2 py-0.5 transition-colors"
                style={{ color: colors.accent, fontSize: 11 }}
              >
                <ArrowCounterClockwise size={10} />
                Retry
              </button>
            </span>
          )}
        </div>

        {/* Right: interrupt button when running */}
        <div className="flex items-center flex-shrink-0">
          <AnimatePresence>
            {showInterrupt && (
              <InterruptButton tabId={tab.id} />
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}

// ─── Empty State (directory picker before first message) ───

/** `height`: the card's resized height, so an empty tab can be any size too. */
function EmptyState({ height }: { height?: number }) {
  const setBaseDirectory = useSessionStore((s) => s.setBaseDirectory)
  const colors = useColors()

  const handleChooseFolder = async () => {
    const dir = await window.clod.selectDirectory()
    if (dir) {
      setBaseDirectory(dir)
    }
  }

  return (
    <div
      className="flex flex-col items-center justify-center px-4 py-3 gap-1.5"
      style={height ? { height } : { minHeight: 80 }}
    >
      <button
        onClick={handleChooseFolder}
        className="flex items-center gap-1.5 text-[12px] px-3 py-1.5 rounded-lg transition-colors"
        style={{
          color: colors.accent,
          background: colors.surfaceHover,
          border: 'none',
          cursor: 'pointer',
        }}
      >
        <FolderOpen size={13} />
        Choose folder
      </button>
      <HotkeyTip />
    </div>
  )
}

// ─── Copy Button ───

/** Deletes this answer and the prompt before it (click twice: the first click asks). */
function DeleteExchangeButton({ messageId }: { messageId: string }) {
  const colors = useColors()
  const deleteExchange = useSessionStore((s) => s.deleteExchange)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    if (!confirming) return
    const t = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(t)
  }, [confirming])
  return (
    <button
      onClick={() => { if (confirming) deleteExchange(messageId); else setConfirming(true) }}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer flex-shrink-0"
      style={{
        background: confirming ? colors.statusErrorBg : 'transparent',
        color: confirming ? colors.statusError : colors.textTertiary,
        border: 'none',
      }}
      title="Delete this answer and your message before it. Claude forgets them too."
    >
      <Trash size={11} />
      <span>{confirming ? 'Delete both?' : 'Delete'}</span>
    </button>
  )
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const colors = useColors()

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {}
  }

  return (
    <motion.button
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.12 }}
      onClick={handleCopy}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer flex-shrink-0"
      style={{
        background: copied ? colors.statusCompleteBg : 'transparent',
        color: copied ? colors.statusComplete : colors.textTertiary,
        border: 'none',
      }}
      title="Copy response"
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </motion.button>
  )
}

// ─── Code block with its own copy button ───

/** Recursively pull the plain text out of a react-markdown code node. */
function extractCodeText(node: any): string {
  if (node == null) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(extractCodeText).join('')
  if (node.props && node.props.children != null) return extractCodeText(node.props.children)
  return ''
}

/** Replaces the default markdown <pre>; copies ONLY this block's code. */
function CodeBlock({ children }: { children: React.ReactNode }) {
  const colors = useColors()
  const [copied, setCopied] = useState(false)
  const text = extractCodeText(children).replace(/\n$/, '')

  const handleCopy = async () => {
    try { await navigator.clipboard.writeText(text) }
    catch { try { window.clod.copyToClipboard(text) } catch {} }
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="relative group/code">
      <pre>{children}</pre>
      <button
        type="button"
        onClick={handleCopy}
        className="absolute top-2 right-2 flex items-center justify-center w-6 h-6 rounded-full opacity-0 group-hover/code:opacity-100 transition-opacity"
        style={{ background: colors.surfaceHover, color: copied ? colors.statusComplete : colors.textTertiary }}
        title="Copy code"
        aria-label="Copy code"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </div>
  )
}

// ─── Interrupt Button ───

function InterruptButton({ tabId }: { tabId: string }) {
  const colors = useColors()

  const handleStop = () => {
    window.clod.stopTab(tabId)
  }

  return (
    <motion.button
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.12 }}
      onClick={handleStop}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] cursor-pointer flex-shrink-0 transition-colors"
      style={{
        background: 'transparent',
        color: colors.statusError,
        border: 'none',
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = colors.statusErrorBg }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
      title="Stop current task"
    >
      <Square size={9} weight="fill" />
      <span>Interrupt</span>
    </motion.button>
  )
}

// ─── User Message ───

function UserMessage({ message, skipMotion, canEdit }: { message: Message; skipMotion?: boolean; canEdit?: boolean }) {
  const colors = useColors()
  const editMessage = useSessionStore((s) => s.editMessage)
  const [editing, setEditing] = useState<string | null>(null)
  const boxRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const box = boxRef.current
    if (editing === null || !box) return
    box.style.height = 'auto'
    box.style.height = `${Math.min(box.scrollHeight, 200)}px`
  }, [editing])
  useEffect(() => {
    if (editing !== null) { boxRef.current?.focus(); boxRef.current?.select() }
  }, [editing !== null]) // eslint-disable-line react-hooks/exhaustive-deps

  const send = () => {
    const text = (editing ?? '').trim()
    if (!text) return
    setEditing(null)
    if (text !== message.content.trim()) editMessage(message.id, text)
  }

  const bubbleStyle = {
    background: colors.userBubble,
    color: colors.userBubbleText,
    border: `1px solid ${colors.userBubbleBorder}`,
    borderRadius: '22px 22px 8px 22px',
  }

  const content = editing !== null ? (
    <div className="flex flex-col items-end gap-1.5 w-[85%]">
      <textarea
        ref={boxRef}
        value={editing}
        onChange={(e) => setEditing(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null) }
        }}
        rows={1}
        className="w-full text-[13px] leading-[1.5] px-3.5 py-2 resize-none outline-none"
        style={{ ...bubbleStyle, borderColor: colors.accent, borderRadius: 16 }}
      />
      <div className="flex items-center gap-1.5 text-[11px]">
        <span style={{ color: colors.textTertiary }}>Claude will answer again from here</span>
        <button onClick={() => setEditing(null)} className="px-2 py-0.5 rounded-md" style={{ color: colors.textSecondary }}>Cancel</button>
        <button onClick={send} className="px-2 py-0.5 rounded-md font-medium" style={{ background: colors.accent, color: '#fff' }}>Send</button>
      </div>
    </div>
  ) : (
    <div className="group/user flex items-end justify-end gap-1 max-w-[85%]">
      {canEdit && (
        <button
          onClick={() => setEditing(message.content)}
          className="opacity-0 group-hover/user:opacity-100 transition-opacity flex-shrink-0 w-6 h-6 flex items-center justify-center rounded-full mb-0.5"
          style={{ color: colors.textTertiary }}
          title="Edit and send again"
          aria-label="Edit and send again"
        >
          <PencilSimple size={12} />
        </button>
      )}
      <div className="text-[13px] leading-[1.5] px-3.5 py-2 selectable-text min-w-0" style={bubbleStyle}>
        {message.content}
      </div>
    </div>
  )

  if (skipMotion) {
    return <div className="flex justify-end py-1.5">{content}</div>
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      className="flex justify-end py-1.5"
    >
      {content}
    </motion.div>
  )
}

// ─── Queued Message (waiting at bottom until processed) ───

function QueuedMessage({ content }: { content: string }) {
  const colors = useColors()

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.95 }}
      transition={{ duration: 0.15 }}
      className="flex justify-end py-1.5"
    >
      <div
        className="text-[13px] leading-[1.5] px-3.5 py-2 max-w-[85%] selectable-text"
        style={{
          background: colors.userBubble,
          color: colors.userBubbleText,
          border: `1px dashed ${colors.userBubbleBorder}`,
          borderRadius: '22px 22px 8px 22px',
          opacity: 0.6,
        }}
      >
        {content}
      </div>
    </motion.div>
  )
}

// ─── Table scroll wrapper — fade edges when horizontally scrollable ───

function TableScrollWrapper({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState<string | undefined>(undefined)
  const prevFade = useRef<string | undefined>(undefined)

  const update = useCallback(() => {
    const el = ref.current
    if (!el) return
    const { scrollLeft, scrollWidth, clientWidth } = el
    let next: string | undefined
    if (scrollWidth <= clientWidth + 1) {
      next = undefined
    } else {
      const l = scrollLeft > 1
      const r = scrollLeft + clientWidth < scrollWidth - 1
      next = l && r
        ? 'linear-gradient(to right, transparent, black 24px, black calc(100% - 24px), transparent)'
        : l
          ? 'linear-gradient(to right, transparent, black 24px)'
          : r
            ? 'linear-gradient(to right, black calc(100% - 24px), transparent)'
            : undefined
    }
    if (next !== prevFade.current) {
      prevFade.current = next
      setFade(next)
    }
  }, [])

  useEffect(() => {
    update()
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    const table = el.querySelector('table')
    if (table) ro.observe(table)
    return () => ro.disconnect()
  }, [update])

  return (
    <div
      ref={ref}
      onScroll={update}
      style={{
        overflowX: 'auto',
        scrollbarWidth: 'thin',
        maskImage: fade,
        WebkitMaskImage: fade,
      }}
    >
      <table>{children}</table>
    </div>
  )
}

// ─── Image card — graceful fallback when src returns 404 ───

function ImageCard({ src, alt, colors }: { src?: string; alt?: string; colors: ReturnType<typeof useColors> }) {
  const [failed, setFailed] = useState(false)
  // Reset failed state when src changes (e.g. during streaming)
  useEffect(() => { setFailed(false) }, [src])
  const label = alt || 'Image'
  const open = () => { if (src) window.clod.openExternal(String(src)) }

  if (failed || !src) {
    return (
      <button
        type="button"
        className="inline-flex items-center gap-1.5 my-1 px-2.5 py-1.5 rounded-md text-[12px] cursor-pointer"
        style={{ background: colors.surfacePrimary, color: colors.accent, border: `1px solid ${colors.toolBorder}` }}
        onClick={open}
        title={src}
      >
        <Globe size={12} />
        Image unavailable{alt ? ` — ${alt}` : ''}
      </button>
    )
  }

  return (
    <button
      type="button"
      className="block my-2 rounded-lg overflow-hidden border text-left cursor-pointer"
      style={{ borderColor: colors.toolBorder, background: colors.surfacePrimary }}
      onClick={open}
      title={src}
    >
      <img
        src={src}
        alt={label}
        className="block w-full max-h-[260px] object-cover"
        loading="lazy"
        onError={() => setFailed(true)}
      />
      {alt && (
        <div className="px-2 py-1 text-[11px]" style={{ color: colors.textTertiary }}>
          {alt}
        </div>
      )}
    </button>
  )
}

// ─── File paths in replies: click to show in Finder ───

const pathChecks = new Map<string, Promise<boolean>>()
function pathExists(path: string, cwd: string): Promise<boolean> {
  const key = `${cwd}\0${path}`
  let check = pathChecks.get(key)
  if (!check) {
    check = window.clod.pathExists(path, cwd).catch(() => false)
    pathChecks.set(key, check)
    // A file Claude is about to create may not exist yet: check again later.
    check.then((ok) => { if (!ok) setTimeout(() => pathChecks.delete(key), 3000) })
  }
  return check
}

function useWorkingDirectory(): string {
  return useSessionStore((s) => s.tabs.find((t) => t.id === s.activeTabId)?.workingDirectory || '~')
}

/** Inline code that names a real file or folder becomes a link to it in Finder. */
function InlineCode({ className, children, node: _node, ...rest }: any) {
  const colors = useColors()
  const cwd = useWorkingDirectory()
  const text = typeof children === 'string' ? children : Array.isArray(children) && children.every((c) => typeof c === 'string') ? children.join('') : null
  const candidate = !className && text !== null && !text.includes('\n') && looksLikePath(text) ? text : null
  const [exists, setExists] = useState(false)
  useEffect(() => {
    if (!candidate) { setExists(false); return }
    let live = true
    pathExists(candidate, cwd).then((ok) => { if (live) setExists(ok) })
    return () => { live = false }
  }, [candidate, cwd])
  if (!candidate || !exists) return <code className={className} {...rest}>{children}</code>
  return (
    <code
      {...rest}
      role="link"
      title="Show in Finder"
      className="cursor-pointer underline decoration-dotted underline-offset-2"
      style={{ textDecorationColor: colors.accent }}
      onClick={() => { window.clod.revealPath(candidate, cwd) }}
    >
      {children}
    </code>
  )
}

// ─── Assistant Message (memoized — only re-renders when content changes) ───

const AssistantMessage = React.memo(function AssistantMessage({
  message,
  skipMotion,
  canDelete,
}: {
  message: Message
  skipMotion?: boolean
  canDelete?: boolean
}) {
  const colors = useColors()
  const cwd = useWorkingDirectory()
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd

  const markdownComponents = useMemo(() => ({
    pre: ({ children }: any) => <CodeBlock>{children}</CodeBlock>,
    table: ({ children }: any) => <TableScrollWrapper>{children}</TableScrollWrapper>,
    code: InlineCode,
    a: ({ href, children }: any) => (
      <button
        type="button"
        className="underline decoration-dotted underline-offset-2 cursor-pointer"
        style={{ color: colors.accent }}
        onClick={() => {
          if (!href) return
          const target = String(href)
          // A link to a file ("[app.ts](src/app.ts:12)" or file://...) shows it in Finder.
          const file = target.startsWith('file://') ? decodeURIComponent(target.slice(7))
            : !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('#') ? decodeURIComponent(target) : null
          if (file) window.clod.revealPath(file, cwdRef.current)
          else window.clod.openExternal(target)
        }}
      >
        {children}
      </button>
    ),
    img: ({ src, alt }: any) => <ImageCard src={src} alt={alt} colors={colors} />,
  }), [colors])

  const inner = (
    <div className="group/msg relative">
      <div className="text-[13px] leading-[1.6] prose-cloud min-w-0 max-w-[92%]">
        <Markdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={markdownComponents}>
          {message.content}
        </Markdown>
      </div>
      {/* Copy button — always in DOM, shown via CSS :hover (no React state needed).
          Absolute positioning so it never shifts the text layout. */}
      {message.content.trim() && (
        <div className="absolute bottom-0 right-0 flex items-center gap-0.5 opacity-0 group-hover/msg:opacity-100 transition-opacity duration-100">
          {canDelete && <DeleteExchangeButton messageId={message.id} />}
          <CopyButton text={message.content} />
        </div>
      )}
    </div>
  )

  if (skipMotion) {
    return <div className="py-1">{inner}</div>
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      className="py-1"
    >
      {inner}
    </motion.div>
  )
}, (prev, next) => prev.message.content === next.message.content && prev.skipMotion === next.skipMotion
  && prev.message.id === next.message.id && prev.canDelete === next.canDelete)

// ─── Tool Group (collapsible timeline — Claude Code style) ───

/** Build a short description from tool name + input for the collapsed summary */
function toolSummary(tools: Message[]): string {
  if (tools.length === 0) return ''
  // Use first tool's context for summary
  const first = tools[0]
  const desc = getToolDescription(first.toolName || 'Tool', first.toolInput)
  if (tools.length === 1) return desc
  return `${desc} and ${tools.length - 1} more tool${tools.length > 2 ? 's' : ''}`
}

/** Short human-readable description from tool name + already-parsed input */
function getToolDescriptionFromParsed(name: string, parsed: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === 'string' ? v : '')
  switch (name) {
    case 'Read': return `Read ${s(parsed.file_path) || s(parsed.path) || 'file'}`
    case 'Edit': return `Edit ${s(parsed.file_path) || 'file'}`
    case 'Write': return `Write ${s(parsed.file_path) || 'file'}`
    case 'Glob': return `Search files: ${s(parsed.pattern)}`
    case 'Grep': return `Search: ${s(parsed.pattern)}`
    case 'Bash': {
      const cmd = s(parsed.command)
      return cmd.length > 60 ? `${cmd.substring(0, 57)}...` : cmd || 'Bash'
    }
    case 'WebSearch': return `Search: ${s(parsed.query) || s(parsed.search_query)}`
    case 'WebFetch': return `Fetch: ${s(parsed.url)}`
    case 'Agent': return `Agent: ${(s(parsed.prompt) || s(parsed.description)).substring(0, 50)}`
    default: return name
  }
}

/** Short human-readable description from tool name + input */
function getToolDescription(name: string, input?: string): string {
  if (!input) return name

  try {
    return getToolDescriptionFromParsed(name, JSON.parse(input))
  } catch {
    // Input is not JSON or is partial — show truncated raw
    const trimmed = input.trim()
    if (trimmed.length > 60) return `${name}: ${trimmed.substring(0, 57)}...`
    return trimmed ? `${name}: ${trimmed}` : name
  }
}

function ToolGroup({ tools, skipMotion }: { tools: Message[]; skipMotion?: boolean }) {
  const hasRunning = tools.some((t) => t.toolStatus === 'running')
  const [expanded, setExpanded] = useState(false)
  const colors = useColors()

  const isOpen = expanded || hasRunning

  if (isOpen) {
    const inner = (
      <div className="py-1">
        {/* Collapse header — click to close */}
        {!hasRunning && (
          <div
            className="flex items-center gap-1 cursor-pointer mb-1.5"
            onClick={() => setExpanded(false)}
          >
            <CaretDown size={10} style={{ color: colors.textMuted }} />
            <span className="text-[11px]" style={{ color: colors.textMuted }}>
              Used {tools.length} tool{tools.length !== 1 ? 's' : ''}
            </span>
          </div>
        )}

        {/* Timeline */}
        <div className="relative pl-6">
          {/* Vertical line */}
          <div
            className="absolute left-[10px] top-1 bottom-1 w-px"
            style={{ background: colors.timelineLine }}
          />

          <div className="space-y-3">
            {tools.map((tool) => {
              const isRunning = tool.toolStatus === 'running'
              const toolName = tool.toolName || 'Tool'
              // Parse tool input once for both description and detail content
              let parsedInput: Record<string, unknown> | null = null
              if (tool.toolInput) {
                try { parsedInput = JSON.parse(tool.toolInput) } catch { /* partial JSON */ }
              }
              const desc = parsedInput
                ? getToolDescriptionFromParsed(toolName, parsedInput)
                : getToolDescription(toolName, tool.toolInput)

              return (
                <div key={tool.id} className="relative">
                  {/* Timeline node */}
                  <div
                    className="absolute -left-6 top-[1px] w-[20px] h-[20px] rounded-full flex items-center justify-center"
                    style={{
                      background: isRunning ? colors.toolRunningBg : colors.toolBg,
                      border: `1px solid ${isRunning ? colors.toolRunningBorder : colors.toolBorder}`,
                    }}
                  >
                    {isRunning
                      ? <SpinnerGap size={10} className="animate-spin" style={{ color: colors.statusRunning }} />
                      : <ToolIcon name={toolName} size={10} />
                    }
                  </div>

                  {/* Tool description */}
                  <div className="min-w-0">
                    <span
                      className="text-[12px] leading-[1.4] block truncate"
                      style={{ color: isRunning ? colors.textSecondary : colors.textTertiary }}
                    >
                      {desc}
                    </span>

                    {/* Tool detail content for Edit/Write */}
                    {!isRunning && parsedInput && (() => {
                      const monoFont = 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace'
                      if (toolName === 'Edit' && ('old_string' in parsedInput || 'new_string' in parsedInput)) {
                        const oldStr = typeof parsedInput.old_string === 'string' ? parsedInput.old_string : null
                        const newStr = typeof parsedInput.new_string === 'string' ? parsedInput.new_string : null
                        if (oldStr === null && newStr === null) return null
                        return (
                          <div
                            className="mt-1 text-[11px] leading-[1.5] rounded overflow-hidden"
                            style={{ border: `1px solid ${colors.toolBorder}` }}
                            role="group"
                            aria-label="Edit diff"
                          >
                            {oldStr !== null && (
                              <pre
                                className="px-2 py-1 whitespace-pre-wrap break-all overflow-y-auto"
                                aria-label="Removed"
                                style={{
                                  background: colors.diffRemovedBg,
                                  color: colors.textSecondary,
                                  maxHeight: 120,
                                  margin: 0,
                                  fontFamily: monoFont,
                                  fontSize: 10,
                                }}
                              ><span style={{ color: colors.textMuted, userSelect: 'none' }}>- </span>{oldStr.length > 300 ? oldStr.slice(0, 297) + '...' : oldStr}</pre>
                            )}
                            {newStr !== null && (
                              <pre
                                className="px-2 py-1 whitespace-pre-wrap break-all overflow-y-auto"
                                aria-label="Added"
                                style={{
                                  background: colors.diffAddedBg,
                                  color: colors.textSecondary,
                                  maxHeight: 120,
                                  margin: 0,
                                  fontFamily: monoFont,
                                  fontSize: 10,
                                }}
                              ><span style={{ color: colors.textMuted, userSelect: 'none' }}>+ </span>{newStr.length > 300 ? newStr.slice(0, 297) + '...' : newStr}</pre>
                            )}
                          </div>
                        )
                      }
                      if (toolName === 'Write' && typeof parsedInput.content === 'string') {
                        const content = parsedInput.content
                        const snippet = content.length > 200 ? content.slice(0, 197) + '...' : content
                        return (
                          <pre
                            className="mt-1 px-2 py-1 text-[10px] leading-[1.5] rounded whitespace-pre-wrap break-all overflow-y-auto"
                            aria-label="File content"
                            style={{
                              background: colors.surfaceHover,
                              color: colors.textSecondary,
                              maxHeight: 120,
                              margin: 0,
                              marginTop: 4,
                              fontFamily: monoFont,
                              border: `1px solid ${colors.toolBorder}`,
                            }}
                          >{snippet}</pre>
                        )
                      }
                      return null
                    })()}

                    {/* Result badge */}
                    {!isRunning && (
                      <span
                        className="inline-block text-[10px] mt-0.5 px-1.5 py-[1px] rounded"
                        style={{
                          background: tool.toolStatus === 'error' ? colors.statusErrorBg : colors.surfaceHover,
                          color: tool.toolStatus === 'error' ? colors.statusError : colors.textMuted,
                        }}
                      >
                        Result
                      </span>
                    )}

                    {isRunning && (
                      <span className="text-[10px] mt-0.5 block" style={{ color: colors.textMuted }}>
                        running...
                      </span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    )

    if (skipMotion) return inner

    return (
      <motion.div
        initial={{ opacity: 0, height: 0 }}
        animate={{ opacity: 1, height: 'auto' }}
        exit={{ opacity: 0, height: 0 }}
        transition={{ duration: 0.15 }}
      >
        {inner}
      </motion.div>
    )
  }

  // Collapsed state — summary text + chevron, no container
  const summary = toolSummary(tools)

  const inner = (
    <div
      className="flex items-start gap-1 cursor-pointer py-[2px]"
      onClick={() => setExpanded(true)}
    >
      <CaretRight size={10} className="flex-shrink-0 mt-[2px]" style={{ color: colors.textTertiary }} />
      <span className="text-[11px] leading-[1.4]" style={{ color: colors.textTertiary }}>
        {summary}
      </span>
    </div>
  )

  if (skipMotion) return <div className="py-0.5">{inner}</div>

  return (
    <motion.div
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.12 }}
      className="py-0.5"
    >
      {inner}
    </motion.div>
  )
}

// ─── System Message ───

function SystemMessage({ message, skipMotion }: { message: Message; skipMotion?: boolean }) {
  const isError = message.content.startsWith('Error:') || message.content.includes('unexpectedly')
  const colors = useColors()

  const inner = message.shell ? (
    // Output of a `!` command: monospaced, scrollable, full width.
    <div
      className="text-[11px] leading-[1.45] px-2.5 py-1.5 rounded-lg whitespace-pre-wrap font-mono overflow-y-auto selectable-text"
      style={{ background: colors.surfaceHover, color: colors.textSecondary, maxHeight: 220 }}
    >
      {message.content}
    </div>
  ) : (
    <div
      className="text-[11px] leading-[1.5] px-2.5 py-1 rounded-lg inline-block whitespace-pre-wrap selectable-text"
      style={{
        background: isError ? colors.statusErrorBg : colors.surfaceHover,
        color: isError ? colors.statusError : colors.textTertiary,
      }}
    >
      {message.content}
      {(message.action === 'setup' || message.action === 'account') && (
        <button
          onClick={() => window.clod.openSetup(message.action as 'setup' | 'account')}
          className="block mt-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium"
          style={{ background: colors.accent, color: '#fff' }}
        >
          {message.action === 'setup' ? 'Open setup' : 'Sign in'}
        </button>
      )}
      {message.action === 'report' && (
        <span className="flex items-center gap-3 mt-1.5">
          <button
            onClick={() => window.clod.reportProblem(message.detail)}
            className="px-2.5 py-0.5 rounded-full text-[11px] font-medium"
            style={{ background: colors.accent, color: '#fff' }}
          >
            Report problem…
          </button>
          <DontOfferAgain />
        </span>
      )}
    </div>
  )

  if (skipMotion) return <div className="py-0.5">{inner}</div>

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.15 }}
      className="py-0.5"
    >
      {inner}
    </motion.div>
  )
}

/** Turns off Clod's offers to report problems (Settings → Help still has the button). */
function DontOfferAgain() {
  const colors = useColors()
  const [done, setDone] = useState(false)
  if (done) return <span className="text-[11px]" style={{ color: colors.textTertiary }}>Won't offer again. Report from Settings → Help any time.</span>
  return (
    <button
      onClick={() => { persistSettings({ reportPrompts: false }); setDone(true) }}
      className="text-[11px] underline"
      style={{ color: colors.textTertiary }}
    >
      Don't offer again
    </button>
  )
}

// ─── Tool Icon mapping ───

function ToolIcon({ name, size = 12 }: { name: string; size?: number }) {
  const colors = useColors()
  const ICONS: Record<string, React.ReactNode> = {
    Read: <FileText size={size} />,
    Edit: <PencilSimple size={size} />,
    Write: <FileArrowUp size={size} />,
    Bash: <Terminal size={size} />,
    Glob: <FolderOpen size={size} />,
    Grep: <MagnifyingGlass size={size} />,
    WebSearch: <Globe size={size} />,
    WebFetch: <Globe size={size} />,
    Agent: <Robot size={size} />,
    AskUserQuestion: <Question size={size} />,
  }

  return (
    <span className="flex items-center" style={{ color: colors.textTertiary }}>
      {ICONS[name] || <Wrench size={size} />}
    </span>
  )
}
