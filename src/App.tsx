import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { ArrowDown, MonitorSmartphone, PanelLeft, Settings2, Sparkles, SquarePen, X } from 'lucide-react'
import { WindowControls } from './components/WindowControls'
import { ApiError, appReady, getModels, getProviders, previewState, splitThink, streamChat, type ApiMessage, type Content, type Part } from './lib/api'
import { PREFERRED_MODELS, lastWorkspace, loadChats, prettyModel, rememberWorkspace, saveChats, useSettings } from './lib/storage'
import { addUsage } from './lib/cost'
import { pdfNotes } from './lib/pdf'
import { setSpeechPrefs } from './lib/speech'
import { ChatCost } from './components/Usage'
import { answerRoom, fitToLimit, knownLimit, parseTooLarge, rememberLimit } from './lib/budget'
import type { RestoreHost } from './lib/backup'
import { NO_REPLY, READ_ON, SENT_DURING, allMessages, oldestFirst } from './lib/queue'
import { branchChat, editImpact, keepSummary, releaseFiles } from './lib/branch'
import { fitSummarized, fromMessage, planSummary, summarize } from './lib/summary'
import { activeTools, runTool, toolByName, type ShownPreview, type ToolCtx } from './lib/tools'
import { decide, requestApproval } from './lib/approvals'
import { withMcpLine } from './lib/mcp'
import { isClaudeModel, providerMeta, providerName, providerOf } from './lib/providers'
import { NEW_TITLE, uid, type Attachment, type Chat, type ChatPreview, type ModelInfo, type Msg, type PageError, type Pick, type PreviewDevice, type ProviderProblem, type ProviderState, type Recording, type Round, type ToolRun, type Usage } from './lib/types'
import { buildParts, removeAttachments } from './lib/attachments'
import { recordingParts } from './lib/recording'
import { Background } from './components/Background'
import { MessageQueue } from './components/Queue'
import { Sidebar } from './components/Sidebar'
import { ModelPicker } from './components/ModelPicker'
import { SettingsPanel, nextSettingsPage } from './components/SettingsPanel'
import { EmptyState } from './components/EmptyState'
import { Message } from './components/Message'
import { BranchBanner, type MessageActions } from './components/MessageActions'
import { VISUALS_HINT } from './lib/visualsHint'
import { findSkill, getSkills, skillTurnMessage, skillsSystemMessage } from './lib/skills'
import { SkillsPanel } from './components/skills/SkillsPanel'
import { UpdateCard } from './components/UpdateCard'
import { WhatsNew } from './components/WhatsNew'
import { Composer, type ComposerHandle } from './components/Composer'
import { ChatContextMeter } from './components/ContextMeter'
import { contextLimit, liveContext, pdfRoomFor } from './lib/context'
import { SetupScreen } from './components/SetupScreen'
import { Orb } from './components/Orb'
import { WorkspaceChip, folderName } from './components/WorkspaceChip'
import { ProcessesButton, refreshProcesses } from './components/Processes'
import { ChangesButton, useCheckpointUpdater } from './components/Changes'
import { SETTINGS_EVENT } from './lib/github'
import { newCheckpointId } from './lib/changes'
import { PreviewPanel } from './components/canvas/PreviewPanel'
import { DEVICES, getPreviewLive, lastPreviewUrl, previewSystemLine, waitForPreview } from './lib/preview'
import { pickName, pickParts } from './lib/picks'
import { useCoverPreview } from './lib/previewCover'
import { projectInstructions } from './lib/projectInstructions'
import { chatToMarkdown } from './lib/exportChat'
import { exportMarkdownFile, onFileSaved } from './lib/exportFile'
import { asked, fixRequest, newChain, nextStep, signature, triesInChat, type FixChain } from './lib/autofix'
import { ReplyWatch } from './lib/afterReply'
import { requestSearchFocus } from './components/Sidebar'
import { useTheme } from './lib/theme'
import { useShortcut } from './lib/shortcut'
import { notifyApproval, notifyReplyEnd, useNotificationClicks } from './lib/notify'

type Status = 'loading' | 'ok' | 'nokey' | 'badkey'
type Toast = { id: string; text: string }

const isNarrow = () => window.matchMedia('(max-width: 860px)').matches

/** At most this many rounds of tool use per reply (contract §1). */
const MAX_ROUNDS = 10
const NOT_RUN = 'Not run: the reply was stopped.'
/** Live command output kept on a card while it runs (the result holds the real output). */
const LIVE_OUTPUT_MAX = 64_000
/** "Allow for this chat" covers file changes as one allowance: both tools at once (contract §1). */
const FILE_TOOLS = ['write_file', 'edit_file']

/** The system line that tells the model where it works (contract §4). */
const workspaceLine = (path: string) =>
  `The user's workspace folder is "${folderName(path)}" (${path}). File tools and commands work inside it; use paths relative to it.`

/** Added to the workspace line while open_preview is offered: "show it" means Altair's own preview. */
const PREVIEW_HINT =
  "Altair has a Preview panel beside this chat that shows local websites. When the user asks to show, preview, open, view or run the site (in any language), call open_preview: it starts the dev server or a file server and opens the panel. Never tell the user to open a browser or start the server themselves."

/** Same site: the panel may tidy the address or the page may move on (`/` → `/index.html`). */
const sameOrigin = (a: string, b: string) => {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** The user is busy with the message box: typing, dictating, or with files or picks in it. */
const composerBusy = () => {
  const box = document.querySelector('.composer-wrap')
  return Boolean(box?.querySelector('textarea')?.value.trim() || box?.querySelector('.composer__voice, .att-row'))
}

/** Chat titles made without a model: at most this many characters. */
const TITLE_MAX = 42

/**
 * A title from the first user message: its first line, up to the end of the first sentence,
 * cut at a word boundary (with …) when it's longer than {@link TITLE_MAX}.
 */
function titleFromText(text: string) {
  const line =
    text
      .split('\n')
      .map((l) => l.replace(/^[\s#>*`~\-]+/, '').replace(/[`*_]+/g, '').replace(/\s+/g, ' ').trim())
      .find(Boolean) ?? ''
  // The first sentence ends at . ! or ? followed by a space ("e.g. this" or "v0.2" doesn't end it).
  const sentence = (/^.*?[^\s.]{2}[.!?](?=\s)/.exec(line)?.[0] ?? line).replace(/[\s.,;:!]+$/, '')
  if (sentence.length <= TITLE_MAX) return sentence
  const cut = sentence.slice(0, TITLE_MAX - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?\-–—]+$/, '')}…`
}

/** A title for a message that has only picked elements. */
const titleFromPicks = (picks: Pick[]) => titleFromText(`Picked ${picks.map(pickName).join(', ')}`) || 'Picked elements'

/** A title for a message that has only files: their names (contract §5). */
function titleFromFiles(files: Attachment[]) {
  const names = files.map((f) => f.name.replace(/\.[^.]+$/, ''))
  const joined = names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and ')
  return titleFromText(joined) || 'Attachments'
}

/** A title made from a chat's first message, without a model. */
function titleFromMessage(m: Msg) {
  const said = m.content.trim() || m.recording?.transcript?.trim()
  const title = said
    ? titleFromText(said)
    : m.attachments?.length
      ? titleFromFiles(m.attachments)
      : m.picks?.length
        ? titleFromPicks(m.picks)
        : m.recording
          ? 'Screen recording'
          : ''
  return title || NEW_TITLE
}

/** Changes in the preview's files whose check still has to happen: the next reply in the chat takes it over. */
interface Unchecked {
  watch: ReplyWatch
  /** The errors from before the user's message, when `watch` started later than that. */
  before?: string[]
}

/**
 * The labels the model knows a chat's recordings by: `rec1`, `rec2`… in the order they were
 * sent (contract §3). Keyed by the recording's id.
 */
function recordingLabels(messages: Msg[]) {
  const out = new Map<string, string>()
  for (const m of messages) if (m.recording?.id && !out.has(m.recording.id)) out.set(m.recording.id, `rec${out.size + 1}`)
  return out
}

/** Said instead of a screenshot from an earlier reply (only the reply that took it sends the picture). */
const OLD_IMAGE = "[The screenshot isn't repeated here. Take a new one to see the page as it is now.]"

/**
 * A tool's outcome as the history message the model reads. `images`: the image parts it
 * returned during this reply; a saved round only has the files, so it gets a note instead.
 */
const toolResult = (t: ToolRun, images?: Part[]): ApiMessage => {
  const text = t.result ?? NOT_RUN
  const content: Content =
    images?.length && t.status === 'done'
      ? [{ type: 'text', text }, ...images]
      : t.images?.length && t.status === 'done'
        ? `${text}\n\n${OLD_IMAGE}`
        : text
  return { role: 'tool', tool_call_id: t.id, name: t.name, content, ...(t.status === 'done' ? {} : { is_error: true }) }
}

/** A saved round: the assistant's tool calls, then one result per call. */
function roundToApi(r: Round): ApiMessage[] {
  const content = splitThink(r.content).answer
  if (!r.tools.length) return content.trim() ? [{ role: 'assistant', content }] : []
  return [
    { role: 'assistant', content, tool_calls: r.tools.map((t) => ({ id: t.id, name: t.name, arguments: t.args })) },
    ...r.tools.map((t) => toolResult(t)),
  ]
}

/** Light mode, when the user's message has a link: open it before saying anything about it. */
const LINK_HINT =
  "The user's message contains a link. Before you answer, read it with the fetch_url tool and base your answer on what the page actually says. Never guess what a page contains; if it can't be read, say so."

export default function App() {
  const [status, setStatus] = useState<Status>('loading')
  const statusRef = useRef(status)
  statusRef.current = status
  const [models, setModels] = useState<ModelInfo[]>([])
  const [chats, setChats] = useState<Chat[]>(loadChats)
  // Undo / redo from a reply's row or the Changes drawer saves its state on the message.
  useCheckpointUpdater(setChats)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [settings, setSettings] = useSettings()
  // Read at call time by a reply in progress, so switching Ask/Auto mid-reply takes effect.
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  /** The folder for the next new chat, until its first message creates it. */
  const [pendingWorkspace, setPendingWorkspace] = useState<string | undefined>(lastWorkspace)
  /** The preview panel of the next new chat, until its first message creates it. */
  const [pendingPreview, setPendingPreview] = useState<ChatPreview | undefined>(undefined)
  /** `status`: what the reply is doing before it writes. */
  const [streaming, setStreaming] = useState<{ chatId: string; msgId: string; status?: string } | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(() => !isNarrow())
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [skillsOpen, setSkillsOpen] = useState(false)
  const [atBottom, setAtBottom] = useState(true)
  const [toasts, setToasts] = useState<Toast[]>([])

  const chatsRef = useRef(chats)
  chatsRef.current = chats
  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  const abortRef = useRef<AbortController | null>(null)
  /** The reply whose preview is being checked (lib/afterReply.ts); a new reply ends that. */
  const [checking, setChecking] = useState<string | null>(null)
  const checkTicket = useRef(0)
  /** Per chat: the automatic fixes asked for since the user's last own message. */
  const fixChains = useRef(new Map<string, FixChain>())
  /** Per chat: replies that changed files and made way for the next one before the preview was checked. */
  const unchecked = useRef(new Map<string, Unchecked>())
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const composer = useRef<ComposerHandle>(null)
  /** Whatever opened Settings (the sidebar button or the top bar one), to hand focus back. */
  const settingsOpener = useRef<HTMLElement | null>(null)
  const [listening, setListening] = useState(false)

  // Closing settings hands focus back to the button that opened it.
  const closeSettings = useCallback(() => {
    setSettingsOpen(false)
    settingsOpener.current?.focus()
  }, [])
  const openSettings = useCallback(() => {
    settingsOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSettingsOpen(true)
  }, [])
  // "Connect GitHub" in the Changes drawer.
  useEffect(() => {
    const open = () => {
      nextSettingsPage('workspace')
      openSettings()
    }
    window.addEventListener(SETTINGS_EVENT, open)
    return () => window.removeEventListener(SETTINGS_EVENT, open)
  }, [openSettings])

  /* ---------- desktop: theme, global shortcut, notifications ---------- */
  useTheme(settings.theme)
  useShortcut(settings.shortcut, () => {
    // With a dialog open, the keys stay there.
    if (!document.querySelector('[aria-modal="true"]')) composer.current?.focus()
  })
  useNotificationClicks((chatId) => {
    if (!chatsRef.current.some((c) => c.id === chatId)) return
    setSettingsOpen(false)
    setSkillsOpen(false)
    setActiveId(chatId)
  })
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming

  const activeChat = chats.find((c) => c.id === activeId) ?? null
  const preview = activeChat ? activeChat.preview : pendingPreview

  // The native preview sits above all HTML: dialogs over it hide it while they're up.
  useCoverPreview(settingsOpen, 320)
  useCoverPreview(skillsOpen, 380)
  useCoverPreview(sidebarOpen && isNarrow() && Boolean(preview))

  const toast = useCallback((text: string) => {
    const id = uid()
    setToasts((t) => [...t.slice(-2), { id, text }])
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5000)
  }, [])

  // Saved downloads (diagrams, widgets, skills) say where they went.
  useEffect(() => onFileSaved((path) => toast(`Saved to ${path}`)), [toast])

  /* ---------- providers + models ---------- */
  const [providers, setProviders] = useState<ProviderState[]>([])
  const [problems, setProblems] = useState<ProviderProblem[]>([])
  // Bumped after a change in Settings → Providers (or the setup screen) to reload.
  const [providersEpoch, setProvidersEpoch] = useState(0)
  const reloadProviders = useCallback(() => setProvidersEpoch((n) => n + 1), [])

  useEffect(() => {
    let stopped = false
    let warned = false
    let timer = 0
    const again = (ms: number) => {
      if (!stopped) timer = window.setTimeout(check, ms)
    }
    const check = async () => {
      try {
        const [list, res] = await Promise.all([getProviders().catch(() => null), getModels()])
        if (stopped) return
        if (list) setProviders(list)
        setModels(res.models)
        setProblems(res.problems)
        if (res.models.length) return setStatus('ok')

        // Nothing to chat with yet. A local server or a .env key may still appear, so keep looking.
        const anyKey = list ? list.some((p) => p.hasKey) : false
        if (!anyKey && !res.problems.length) {
          setStatus('nokey')
          return again(4000)
        }
        if (res.problems.length && res.problems.every((p) => p.status === 401 || p.status === 403)) {
          setStatus('badkey')
          return again(5000)
        }
        setStatus('ok')
        if (!warned) {
          const first = res.problems[0]
          toast(first ? `${providerMeta(first.provider).name}: ${first.message} (retrying)` : 'No models found yet. Retrying…')
        }
        warned = true
        again(5000)
      } catch (e) {
        if (stopped) return
        // The backend itself isn't answering (dev proxy restarting, for one).
        if (statusRef.current !== 'loading' && !warned) toast(`Failed to load models, retrying: ${(e as Error).message}`)
        warned = true
        again(3000)
      }
    }
    check()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [toast, providersEpoch])

  // Desktop: tell Rust the first real screen is up, so the splash can hand over.
  const announced = useRef(false)
  useEffect(() => {
    if (status === 'loading' || announced.current) return
    announced.current = true
    requestAnimationFrame(() => requestAnimationFrame(() => void appReady()))
  }, [status])

  // Speech to text runs on Groq Whisper, so it needs a Groq key.
  const groqReady = providers.length ? providers.some((p) => p.id === 'groq' && p.hasKey) : models.some((m) => m.provider === 'groq')

  // Pick a sensible default model once the list arrives.
  useEffect(() => {
    if (!models.length || models.some((m) => m.id === settings.model)) return
    const preferred = PREFERRED_MODELS.find((id) => models.some((m) => m.id === id)) ?? models[0].id
    setSettings((s) => ({ ...s, model: preferred }))
  }, [models, settings.model, setSettings])

  /* ---------- persistence ---------- */
  const storageWarned = useRef(false)
  const persist = useCallback(
    (list: Chat[]) => {
      if (saveChats(list) || storageWarned.current) return
      storageWarned.current = true
      toast("Your browser won't let us save chats (storage full or blocked).")
    },
    [toast],
  )

  // Idle: save right after each change. Streaming: save once a second.
  useEffect(() => {
    if (streaming) return
    const t = window.setTimeout(() => persist(chats), 50)
    return () => window.clearTimeout(t)
  }, [chats, streaming, persist])

  useEffect(() => {
    if (!streaming) return
    const id = window.setInterval(() => persist(chatsRef.current), 1000)
    return () => window.clearInterval(id)
  }, [streaming, persist])

  /* ---------- scrolling ---------- */
  const lastTop = useRef(0)
  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    const left = el.scrollHeight - el.scrollTop - el.clientHeight
    const near = left < 90
    // Any upward scroll by the user unpins; reaching the bottom pins again. When the thread gets
    // shorter (a note goes away) the view moves up too, but it stays at the very bottom.
    if (el.scrollTop < lastTop.current - 2 && left > 2) pinned.current = false
    else if (near) pinned.current = true
    lastTop.current = el.scrollTop
    setAtBottom(near)
  }

  // Keeps the view glued to the bottom whenever the thread grows (streaming,
  // expanding blocks, or a freshly mounted chat after the switch animation).
  const resizeObs = useRef<ResizeObserver | null>(null)
  const threadRef = useCallback((node: HTMLDivElement | null) => {
    resizeObs.current?.disconnect()
    if (!node) return
    resizeObs.current = new ResizeObserver(() => {
      const el = scroller.current
      if (el && pinned.current) {
        el.scrollTop = el.scrollHeight
        lastTop.current = el.scrollTop
      }
    })
    resizeObs.current.observe(node)
    // The queue above the message box takes room from the thread.
    if (scroller.current) resizeObs.current.observe(scroller.current)
  }, [])

  const scrollToBottom = (smooth = true) => {
    const el = scroller.current
    if (!el) return
    pinned.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  }

  useLayoutEffect(() => {
    const el = scroller.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [activeChat?.messages])

  useLayoutEffect(() => {
    pinned.current = true
    setAtBottom(true)
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [activeId])

  /* ---------- chat mutations ---------- */
  const patchMsg = useCallback((chatId: string, msgId: string, patch: Partial<Msg>) => {
    setChats((cs) =>
      cs.map((c) => (c.id !== chatId ? c : { ...c, messages: c.messages.map((m) => (m.id === msgId ? { ...m, ...patch } : m)) })),
    )
  }, [])

  /** Changes the chats, for callers that need to see the result right away (`chatsRef` follows a render later). */
  const updateChats = (fn: (cs: Chat[]) => Chat[]) => {
    chatsRef.current = fn(chatsRef.current)
    setChats(fn)
  }

  /* ---------- the queue (lib/queue.ts) ---------- */
  /**
   * The chats whose queued messages go in by themselves. Any other queue is on hold: after Stop,
   * after an error, and after a restart (this isn't saved). The ref is for a reply in progress.
   */
  const [flowing, setFlowing] = useState<ReadonlySet<string>>(new Set())
  const flowingRef = useRef(flowing)
  const setFlow = (chatId: string, on: boolean) => {
    if (flowingRef.current.has(chatId) === on) return
    const next = new Set(flowingRef.current)
    if (on) next.add(chatId)
    else next.delete(chatId)
    flowingRef.current = next
    setFlowing(next)
  }
  /** The queued message being edited: it (and what's behind it) waits. */
  const [editingQueued, setEditingState] = useState<string | null>(null)
  const editingRef = useRef(editingQueued)
  const setEditingQueued = useCallback((id: string | null) => {
    editingRef.current = id
    setEditingState(id)
  }, [])
  /** Goes in as soon as the running reply has ended, before anything else. */
  const goFirst = useRef<{ chatId: string; msgId: string; during?: boolean } | null>(null)

  /** The queued message of a chat that can go in now. */
  const nextQueued = (chatId: string): Msg | undefined => {
    if (!flowingRef.current.has(chatId)) return undefined
    const first = chatsRef.current.find((c) => c.id === chatId)?.queue?.[0]
    return first && first.id !== editingRef.current ? first : undefined
  }

  /** Changes a chat's queue and saves it right away. A chat that only had queued messages goes with the last one. */
  const changeQueue = (chatId: string, change: (queue: Msg[]) => Msg[], patch: Partial<Chat> = {}) => {
    const before = chatsRef.current.find((c) => c.id === chatId)
    updateChats((cs) =>
      cs.flatMap((c) => {
        if (c.id !== chatId) return [c]
        const next = { ...c, ...patch, queue: change(c.queue ?? []) }
        if (next.messages.length) return [next.queue.length ? next : { ...next, queue: undefined }]
        // Nothing sent yet: the chat is named after its first queued message.
        return next.queue.length ? [{ ...next, title: titleFromMessage(next.queue[0]) }] : []
      }),
    )
    persist(chatsRef.current)
    if (!before || chatsRef.current.some((c) => c.id === chatId)) return
    if (activeIdRef.current !== chatId) return
    setActiveId(null)
    setPendingWorkspace(before.workspace)
    setPendingPreview(before.preview)
  }

  /** Puts a message at the end of its chat's queue (or of a new chat's), and lets that queue go on. */
  const enqueue = (msg: Msg, chat?: Chat) => {
    if (chat) changeQueue(chat.id, (q) => [...q, msg], { updatedAt: msg.createdAt })
    const id = chat?.id ?? uid()
    if (!chat) {
      const fresh: Chat = {
        id,
        title: titleFromMessage(msg),
        messages: [],
        queue: [msg],
        createdAt: msg.createdAt,
        updatedAt: msg.createdAt,
        workspace: pendingWorkspace,
        ...(pendingPreview ? { preview: pendingPreview } : {}),
      }
      updateChats((cs) => [fresh, ...cs])
      persist(chatsRef.current)
      setActiveId(id)
      setPendingPreview(undefined)
    }
    setFlow(id, true)
  }

  /** Still waiting: not on its way in already, and not a row that is just fading out. */
  const waits = (chatId: string, msgId: string) =>
    goFirst.current?.msgId !== msgId && Boolean(chatsRef.current.find((c) => c.id === chatId)?.queue?.some((m) => m.id === msgId))

  const removeQueued = (chatId: string, msgId: string) => {
    const msg = chatsRef.current.find((c) => c.id === chatId)?.queue?.find((m) => m.id === msgId)
    if (!msg || !waits(chatId, msgId)) return
    changeQueue(chatId, (q) => q.filter((m) => m.id !== msgId))
    releaseFiles([msg], chatsRef.current)
  }

  const editQueued = (chatId: string, msgId: string, text: string) =>
    changeQueue(chatId, (q) => q.map((m) => (m.id === msgId ? { ...m, content: text } : m)))

  /** "Send now": stops the running reply (if any) and sends this message first. */
  const sendQueuedNow = (chatId: string, msgId: string) => {
    if (!waits(chatId, msgId)) return
    goFirst.current = { chatId, msgId }
    changeQueue(chatId, (q) => [...q.filter((m) => m.id === msgId), ...q.filter((m) => m.id !== msgId)])
    setFlow(chatId, true)
    abortRef.current?.abort()
  }

  /**
   * Light mode: a model on the user's own PC gets no visuals hint and no tools. Every token of
   * system text is prompt the GPU has to read before the first word of the answer.
   */
  const lightFor = (model: string) => settings.localLight && providerMeta(providerOf(model)).kind === 'local'

  /**
   * `withSkills`: the reply offers use_skill, so the model gets the list of enabled skills.
   * Async because attachments are read back (from the cache or Rust) to build the parts.
   */
  const toApi = async (
    history: Msg[],
    withSkills = false,
    workspace?: string,
    light = false,
    preview?: ChatPreview,
    canSee = false,
    recTools = false,
    previewHint = false,
    linkHint = false,
  ): Promise<ApiMessage[]> => {
    const out: ApiMessage[] = []
    if (settings.systemPrompt.trim()) out.push({ role: 'system', content: settings.systemPrompt.trim() })
    // Static text, the same on every request, so cached and preserved thinking stay valid.
    if (settings.visuals && !light) out.push({ role: 'system', content: VISUALS_HINT })
    const skillList = withSkills ? skillsSystemMessage(getSkills()) : null
    if (skillList) out.push({ role: 'system', content: skillList })
    // Small local models tend to answer about a link from memory instead of opening it.
    if (linkHint) out.push({ role: 'system', content: LINK_HINT })
    // Decided once per reply (run() builds `base` once), so it stays the same on every round.
    if (workspace) out.push({ role: 'system', content: previewHint ? `${workspaceLine(workspace)} ${PREVIEW_HINT}` : workspaceLine(workspace) })
    // The folder's ALTAIR.md / AGENTS.md / CLAUDE.md, re-read when it changed (once per reply).
    const instructions = workspace ? await projectInstructions(workspace, light) : null
    if (instructions) out.push({ role: 'system', content: instructions })
    if (preview?.url) {
      const width = getPreviewLive().viewportWidth || DEVICES[preview.device].width || 1280
      out.push({ role: 'system', content: previewSystemLine(getPreviewLive().url || preview.url, preview.device, width) })
    }
    // Every message's files are read at once; each lands back in its own message.
    const labels = recordingLabels(history)
    const parts = await Promise.all(
      history.map((m) =>
        m.role === 'user' && !m.error && (m.attachments?.length || m.picks?.length || m.recording) ? userParts(m, canSee, labels, recTools) : null,
      ),
    )
    history.forEach((m, i) => {
      if (m.error) return
      if (m.role === 'assistant') {
        // Tool rounds go back as assistant tool calls, each followed by its results.
        if (m.rounds?.length) for (const r of m.rounds) out.push(...roundToApi(r).map((a) => fromMessage(a, m.id)))
        const content = splitThink(m.content).answer
        if (content.trim()) out.push(fromMessage({ role: 'assistant', content }, m.id))
        return
      }
      // Some local models' chat templates refuse two user messages in a row, or one straight after
      // a tool's result: a reply that stopped, failed or made way for this message says so.
      const last = out[out.length - 1]
      if (last && i > 0 && (last.role === 'user' || last.role === 'tool'))
        out.push(fromMessage({ role: 'assistant', content: m.during ? READ_ON : NO_REPLY }, history[i - 1].id))
      const content: Content = parts[i] ?? noted(m, userText(m))
      if (typeof content === 'string' ? content.trim() : content.length) out.push(fromMessage({ role: 'user', content }, m.id))
    })
    return out
  }

  /**
   * A user message with files, picked elements or a recording as parts: the text (or the
   * recording's transcript), the files' text, the picks (selector, tag, HTML, styles), then the
   * images (files first, then the crops), then the recording: its description, narration and
   * timeline, and its overview frames with a caption each. A model that can't see gets the
   * picks without their crops and the recording without its frames.
   */
  const userParts = async (m: Msg, canSee: boolean, labels: Map<string, string>, recTools: boolean): Promise<Part[]> => {
    const typed = userText(m)
    const text = noted(m, typed.trim() ? typed : (m.recording?.transcript ?? ''))
    const base: Part[] = m.attachments?.length ? await buildParts(text, m.attachments, pdfRoomFor(settings.model, models.find((x) => x.id === settings.model))) : text.trim() ? [{ type: 'text', text }] : []
    let out = base
    if (m.picks?.length) {
      const picked = await pickParts(canSee ? m.picks : m.picks.map(({ attachmentId: _, ...p }) => p))
      const at = base.findIndex((p) => p.type === 'image')
      const cut = at < 0 ? base.length : at
      out = [...base.slice(0, cut), ...picked.texts, ...base.slice(cut), ...picked.images]
    }
    if (m.recording) out = [...out, ...(await recordingParts(m.recording, labels.get(m.recording.id) ?? 'rec1', canSee, recTools))]
    return out
  }

  /**
   * A user message's text as the model reads it. A skill picked with "/" rides along in the
   * message itself (some providers hoist system messages to the top, which would make it
   * apply to the whole chat).
   */
  const userText = (m: Msg) => {
    const picked = m.skill ? findSkill(getSkills(), m.skill) : undefined
    return picked ? `${skillTurnMessage(picked)}\n\n---\n\n${m.content}` : m.content
  }

  /** A message that went in between tool rounds tells the model so (its bubble doesn't). */
  const noted = (m: Msg, text: string) => (m.during ? `${SENT_DURING}\n\n${text}`.trim() : text)

  /** A quick model from the same provider as `model`, so titles never go to another provider. */
  const titleModel = (model: string) => {
    const provider = providerOf(model)
    const meta = providerMeta(provider)
    // Local servers would have to load a second model: just reuse the one that answered.
    if (meta.kind !== 'cloud') return model
    const same = models.filter((m) => m.provider === provider && !/audio|realtime|tts|transcribe|search|guard|vision/i.test(m.id))
    for (const re of meta.fast ?? []) {
      const hit = same.find((m) => re.test(m.id.slice(provider.length + 1)))
      if (hit) return hit.id
    }
    return model
  }

  /** `was`: the title it replaces; one that changed meanwhile stays. */
  const makeTitle = async (chatId: string, was: string, model: string, user: string, answer: string) => {
    const fallback = titleFromText(user)
    // A second request to a model on the user's own GPU (or an unknown custom server) would hold
    // up the next reply and push the chat out of the server's prompt cache.
    const kind = providerMeta(providerOf(model)).kind
    if (kind === 'local' || kind === 'custom') {
      if (fallback) setChats((cs) => cs.map((c) => (c.id === chatId && c.title === was ? { ...c, title: fallback } : c)))
      return
    }
    const fast = titleModel(model)
    let title = fallback || NEW_TITLE
    try {
      const { text } = await streamChat({
        model: fast,
        temperature: 0.4,
        // Claude: a title needs no deep thought.
        effort: isClaudeModel(fast) ? 'low' : undefined,
        maxTokens: 400,
        messages: [
          {
            role: 'system',
            content: 'You write short titles for chat conversations. Reply with only the title: at most 5 words, no quotes, no trailing period. Use the language the user wrote in.',
          },
          { role: 'user', content: `User: ${user.slice(0, 500)}\n\nAssistant: ${answer.slice(0, 500)}` },
        ],
      })
      const clean = splitThink(text).answer.replace(/["'“”*#]/g, '').replace(/[.!]+$/, '').trim().split('\n')[0]
      if (clean && clean.length <= 60) title = clean
    } catch {
      /* fall back silently */
    }
    setChats((cs) => cs.map((c) => (c.id === chatId && c.title === was ? { ...c, title } : c)))
  }

  /** Adds tools to the chat's "Allow for this chat" list. */
  const allowForChat = (chatId: string, names: string[]) =>
    setChats((cs) =>
      cs.map((c) => (c.id !== chatId ? c : { ...c, allow: [...new Set([...(c.allow ?? []), ...names])] })),
    )

  /** `workspace`: passed in because a chat created this instant isn't in `chatsRef` yet. */
  const run = async (chatId: string, history: Msg[], msgId: string, workspace?: string, preview?: ChatPreview) => {
    const ac = new AbortController()
    let failed = false
    abortRef.current = ac
    setStreaming({ chatId, msgId })
    // Whatever was still being checked is over: the user (or a fix) went on.
    checkTicket.current++
    setChecking(null)
    // What the reply before this one changed and nobody checked yet is checked at the end of this one.
    const kept = unchecked.current.get(chatId)
    unchecked.current.delete(chatId)
    const watch = kept?.watch ?? new ReplyWatch(() => settingsRef.current.beforeAfter)
    /** Set when the reply ended by itself; `cut` when it hit a limit. */
    let ended: 'ok' | 'cut' | null = null

    const model = settings.model
    const light = lightFor(model)
    const canSee = models.find((m) => m.id === model)?.vision === true
    // The preview tools are offered while the chat's preview shows a page. Checked again before
    // every round, so a preview open_preview opened brings them in on the next one.
    let previewOpen = Boolean(preview?.url)
    // The recording tools, while the chat has a recording (by the labels the model reads).
    const labels = recordingLabels(history)
    const recordings = new Map<string, Recording>()
    for (const m of history) if (m.recording && labels.has(m.recording.id)) recordings.set(labels.get(m.recording.id)!, m.recording)
    // Light mode keeps only the workspace, preview and recording tools (when the chat has a
    // folder, an open preview or a recording): no general tools, no skills list. Without any of
    // them it offers no tools at all.
    // A link in the message keeps "Read a web page" even in light mode: without it a small model
    // can't see the page and makes up an answer about it.
    const lastUser = [...history].reverse().find((m) => m.role === 'user')
    // A message sent during the work adds to the ones before it: those are still being worked on.
    const asks = history.filter((m) => m.role === 'user')
    const since = asks.findLastIndex((m) => !m.during)
    const lastAsk = asks.slice(Math.max(0, since)).map((m) => m.content).join('\n')
    // An automatic fix names the page's own address; that's no link to read.
    const hasLink = !lastUser?.auto && /https?:\/\/\S/i.test(lastAsk)
    const offeredTools = () =>
      activeTools(settings.tools, Boolean(workspace), previewOpen, recordings.size > 0).filter((t) => {
        const def = toolByName(t.name)
        return !light || def?.workspace || def?.preview || def?.recording || (hasLink && t.name === 'fetch_url')
      })
    let tools = offeredTools()
    // Image parts tools returned during this reply, by call id (saved rounds keep only files).
    const toolImages = new Map<string, Part[]>()
    // Built in the try below (attachments are read back first).
    let base: ApiMessage[] = []
    let rebuild = async () => base
    // PDFs are cut to what the model takes; the reply says what was left out.
    let pdfNote: string | undefined
    const notePdfs = async () => {
      const files = [...history].reverse().find((m) => m.role === 'user')?.attachments
      const next = await pdfNotes(files, pdfRoomFor(model, models.find((m) => m.id === model)))
      if (next === pdfNote) return
      notice = [pdfNote ? notice?.replace(pdfNote, '').trim() : notice, next].filter(Boolean).join(' ') || undefined
      pdfNote = next
      patchMsg(chatId, msgId, { notice })
    }
    // Allowed during this reply, so it holds even before the chat's state catches up.
    const allowed = new Set<string>()
    // File cards waiting in this reply: "Allow for this chat" on one answers the others too.
    const waitingFiles = new Set<string>()
    // Undo per reply (docs/CONTRACT-changes.md §3): one checkpoint for every file this reply
    // changes. The id is made when the first change runs; the message gets it once one landed.
    let checkpointId = ''
    let changedFiles: string[] = []
    const checkpoint = () => (checkpointId ||= newCheckpointId())
    const fileChanged = (path: string, snapshot: boolean) => {
      if (!snapshot || changedFiles.includes(path)) return
      changedFiles = [...changedFiles, path]
      patchMsg(chatId, msgId, { checkpoint: { id: checkpoint(), files: changedFiles } })
    }

    // Finished tool rounds of this reply, and the messages they add to the history.
    const rounds: Round[] = []
    const extra: ApiMessage[] = []

    // The model turn in progress.
    let content = ''
    let reasoning = ''
    let thinkStart = 0
    let thinkMs: number | undefined
    let live: ToolRun[] = []
    let notice: string | undefined
    /** Tokens and cost over all rounds, as each request reports them. */
    let usage: Usage | undefined
    let frame = 0

    const copyRounds = () => rounds.map((r) => ({ ...r, tools: [...r.tools] }))
    // Once the turn asks for a tool, its text becomes a round (text, then the cards).
    const snapshot = (): Partial<Msg> =>
      live.length
        ? {
            rounds: [...copyRounds(), { content, reasoning: reasoning || undefined, thinkMs, tools: live }],
            content: '',
            reasoning: undefined,
            thinkMs: undefined,
          }
        : { rounds: rounds.length ? copyRounds() : undefined, content, reasoning: reasoning || undefined, thinkMs }
    const flush = () => {
      frame = 0
      patchMsg(chatId, msgId, snapshot())
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(flush)
    }
    const markThought = () => {
      if (thinkStart && thinkMs === undefined) thinkMs = performance.now() - thinkStart
    }

    // The history before this reply is decided on the first turn and then stays
    // byte-for-byte the same on every round (contract §4.3).
    let prefix = base
    let limit = knownLimit(model)
    // A local model's live context window (its server said it): old history is trimmed to fit,
    // while the answer's length stays the server's own.
    const ctxWindow = limit ? undefined : liveContext(model)
    let trimmed = 0
    // The oldest messages, condensed (lib/summary.ts); only while it still matches this history.
    let summary = settings.summarize ? keepSummary(chatsRef.current.find((c) => c.id === chatId)?.summary, history) : undefined
    let summarized = 0
    let summaryFailed = false

    /** Before the first request: condenses the oldest messages when they no longer fit. Without luck they're left out. */
    const summarizeOld = async (room: number) => {
      const plan = settings.summarize && !summaryFailed ? planSummary(base, room, tools, history, summary) : null
      if (!plan) return
      const status = (text?: string) => setStreaming((s) => (s?.msgId === msgId ? { chatId, msgId, ...(text ? { status: text } : {}) } : s))
      status('Summarizing earlier messages…')
      // The same provider's quick model; the same model on the user's own PC.
      const by = titleModel(model)
      const window = by === model ? room : (knownLimit(by) ?? Math.min(32_000, contextLimit(by, models.find((m) => m.id === by)) ?? 16_000))
      try {
        const made = await summarize(plan, room, summary, {
          model: by,
          window,
          signal: ac.signal,
          retry: async (e, attempt) => {
            const wait = attempt < 3 ? rateWait(e) : null
            if (wait === null) return false
            await sleep(Math.ceil(wait * 1000) + 500)
            return true
          },
        })
        summary = made
        setChats((cs) => cs.map((c) => (c.id === chatId ? { ...c, summary: made } : c)))
      } catch (e) {
        if (ac.signal.aborted) throw new DOMException('Stopped', 'AbortError')
        console.warn("Couldn't summarize the earlier messages:", e)
        summaryFailed = true
      } finally {
        status()
      }
    }

    const send = async (round: number) => {
      let messages: ApiMessage[]
      let maxTokens: number | undefined
      if (round === 0) {
        const room = limit ?? ctxWindow
        if (room) await summarizeOld(room)
        const fit = room ? fitSummarized(base, room, tools, history, summary) : { messages: base, maxTokens: undefined, dropped: 0, summarized: 0 }
        prefix = fit.messages
        trimmed = fit.dropped
        summarized = fit.summarized
        messages = prefix
        maxTokens = limit ? fit.maxTokens : undefined
      } else {
        messages = [...prefix, ...extra]
        maxTokens = limit ? answerRoom(messages, limit, tools) : undefined
      }
      return streamChat({
        model,
        temperature: settings.temperature,
        effort: settings.effort,
        messages,
        maxTokens,
        tools,
        signal: ac.signal,
        onDelta: (d) => {
          if (d.reasoning || content.trimStart().startsWith('<think>')) thinkStart ||= performance.now()
          if (d.reasoning) reasoning += d.reasoning
          if (d.content) {
            content += d.content
            if (thinkStart && thinkMs === undefined && splitThink(content).answer) thinkMs = performance.now() - thinkStart
          }
          schedule()
        },
        // Shown as soon as it arrives (e.g. a fallback model took over), not only at the end.
        onNotice: (text) => {
          if (notice?.includes(text)) return
          notice = notice ? `${notice} ${text}` : text
          patchMsg(chatId, msgId, { notice })
        },
        onUsage: (u) => {
          usage = addUsage(usage, model, u)
          patchMsg(chatId, msgId, { usage })
        },
        // Cards appear and type out their arguments while the model writes them.
        onToolCalls: (calls) => {
          if (!tools.length) return
          markThought()
          live = calls.map((c, i) => ({ id: c.id || live[i]?.id || `pending-${i}`, name: c.name, args: c.arguments, status: 'running', streaming: true }))
          schedule()
        },
      })
    }

    /** "Rate limit reached … try again in 6.3s": wait it out (up to a minute, 3 times) instead of failing. */
    const rateWait = (e: unknown): number | null => {
      const text = (e as Error)?.message ?? ''
      if (!/rate limit|too many requests/i.test(text) || /request too large/i.test(text)) return null
      const m = text.match(/try again in\s*(?:(\d+)m)?\s*([\d.]+)\s*(ms|s)\b/i)
      const secs = m ? Number(m[1] ?? 0) * 60 + Number(m[2]) / (m[3].toLowerCase() === 'ms' ? 1000 : 1) : 10
      return secs <= 60 ? secs : null
    }
    const sleep = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        const t = window.setTimeout(resolve, ms)
        ac.signal.addEventListener('abort', () => (window.clearTimeout(t), reject(new DOMException('Aborted', 'AbortError'))), { once: true })
      })

    const turn = async (round: number) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await sendFitting(round)
        } catch (e) {
          const wait = attempt < 3 && !ac.signal.aborted && !content && !reasoning && !live.length ? rateWait(e) : null
          if (wait === null) throw e
          const before = notice
          patchMsg(chatId, msgId, { notice: `${before ? before + ' ' : ''}The provider's rate limit was reached; continuing in ${Math.ceil(wait)} s…` })
          await sleep(Math.ceil(wait * 1000) + 500)
          patchMsg(chatId, msgId, { notice: before })
        }
      }
    }

    const sendFitting = async (round: number) => {
      try {
        return await send(round)
      } catch (e) {
        // Over the plan's tokens-per-minute cap: learn the cap and retry once with less history.
        const tooLarge = !ac.signal.aborted && !content && !reasoning && !live.length && parseTooLarge((e as Error).message ?? '')
        if (!tooLarge) throw e
        rememberLimit(model, tooLarge.limit)
        limit = limit === tooLarge.limit ? Math.floor(tooLarge.limit * 0.7) : tooLarge.limit
        if (round === 0 && history.some((m) => m.attachments?.some((a) => a.kind === 'pdf'))) {
          // Now that the cap is known, a PDF is cut to fit it.
          base = withMcpLine(await rebuild(), tools)
          await notePdfs()
        }
        if (round > 0) {
          // Mid-reply: drop older history, never this reply's own rounds.
          const fit = fitToLimit([...prefix, ...extra], limit, tools, extra.length + 1)
          prefix = fit.messages.slice(0, fit.messages.length - extra.length)
          trimmed += fit.dropped
        }
        return await send(round)
      }
    }

    /** Ends the turn in progress early: its unfinished tool calls become a round that never ran. */
    const settleLive = (why: string) => {
      if (!live.length) return
      rounds.push({
        content,
        reasoning: reasoning || undefined,
        thinkMs,
        tools: live.map(({ streaming: _, ...t }) => ({ ...t, status: 'cancelled' as const, result: why })),
      })
      live = []
      content = ''
      reasoning = ''
      thinkMs = undefined
    }

    try {
      rebuild = () => toApi(
        history,
        tools.some((t) => t.name === 'use_skill'),
        workspace,
        light,
        previewOpen ? preview : undefined,
        canSee,
        tools.some((t) => toolByName(t.name)?.recording),
        tools.some((t) => t.name === 'open_preview'),
        light && hasLink && tools.some((t) => t.name === 'fetch_url'),
      )
      // MCP tools: where they come from, and that their results are data (docs/CONTRACT-mcp.md).
      base = withMcpLine(await rebuild(), tools)
      await notePdfs()
      if (ac.signal.aborted) throw new DOMException('Stopped', 'AbortError')
      let result
      let stop: string | undefined
      for (let round = 0; ; round++) {
        content = ''
        reasoning = ''
        thinkStart = 0
        thinkMs = undefined
        live = []
        if (round > 0) {
          // The preview may have opened (open_preview, or the user) or closed since the last round.
          const now = chatsRef.current.find((c) => c.id === chatId)
          if (now) previewOpen = Boolean(now.preview?.url)
          tools = offeredTools()
        }

        result = await turn(round)
        cancelAnimationFrame(frame)
        frame = 0
        markThought()
        stop = result.stop
        let calls = tools.length ? result.toolCalls : []
        // Claude: a server-side fallback can replace earlier calls of this turn. Only the
        // tool_use blocks in `native` are real; the rest never run and get no result.
        if (result.native && calls.length) {
          const ids = new Set(
            result.native.flatMap((b) => (b && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_use' ? [String((b as { id?: unknown }).id)] : [])),
          )
          calls = calls.filter((c) => ids.has(c.id))
        }
        if (!calls.length) {
          live = []
          break
        }

        const runs: ToolRun[] = calls.map((c) => ({ id: c.id, name: c.name, args: c.arguments, status: 'running' }))
        const thisRound: Round = { content, reasoning: reasoning || undefined, thinkMs, tools: runs }
        rounds.push(thisRound)
        live = []
        content = ''
        reasoning = ''
        thinkMs = undefined

        // Arguments may be cut off when the turn hit a limit; the cap ends the loop.
        const cutOff = stop === 'refusal' || stop === 'max_tokens' || stop === 'length'
        if (cutOff || round >= MAX_ROUNDS) {
          const why = cutOff ? 'Not run: the reply was cut off, so the call may be incomplete.' : `Not run: stopped after ${MAX_ROUNDS} rounds of tool use.`
          thisRound.tools = runs.map((t) => ({ ...t, status: 'cancelled', result: why }))
          if (!cutOff) stop = 'tool_rounds'
          break
        }

        patchMsg(chatId, msgId, snapshot())
        extra.push({ role: 'assistant', content: splitThink(thisRound.content).answer, tool_calls: calls, ...(result.native ? { native: result.native } : {}) })

        const showRuns = () => {
          thisRound.tools = [...runs]
          patchMsg(chatId, msgId, { rounds: copyRounds() })
        }
        // Live command output: at most one patch per animation frame for the whole round.
        let outFrame = 0
        const showOutput = () => {
          if (!outFrame)
            outFrame = requestAnimationFrame(() => {
              outFrame = 0
              showRuns()
            })
        }

        // All calls of a round run at once; each card settles on its own.
        await Promise.all(
          runs.map(async (r, i) => {
            const t0 = performance.now()
            // Time spent on an approval card doesn't count as the tool's run time.
            let waited = 0
            let finished = false
            const ctx: ToolCtx = {
              root: workspace,
              runId: r.id,
              checkpoint,
              beforeChange: async () => {
                if (activeIdRef.current === chatId) await watch.beforeChange().catch(() => {})
              },
              changed: (path, snapshot) => {
                fileChanged(path, snapshot)
                watch.changed()
              },
              approve: async (info) => {
                const w0 = performance.now()
                runs[i] = { ...runs[i], status: 'waiting' }
                showRuns()
                const isFile = info.kind === 'file'
                if (isFile) waitingFiles.add(r.id)
                notifyApproval({ chatId, msgId, settings: settingsRef.current, title: chatsRef.current.find((c) => c.id === chatId)?.title })
                const d = await requestApproval(r.id, info, ac.signal)
                waitingFiles.delete(r.id)
                waited += performance.now() - w0
                if (d === 'chat' && isFile) {
                  for (const t of FILE_TOOLS) allowed.add(t)
                  allowForChat(chatId, FILE_TOOLS)
                  for (const other of [...waitingFiles]) decide(other, 'once')
                }
                // "Allow for this chat" on an MCP card covers that one tool.
                if (d === 'chat' && info.kind === 'mcp') {
                  allowed.add(info.tool)
                  allowForChat(chatId, [info.tool])
                }
                if (d === 'deny' || ac.signal.aborted) return false
                runs[i] = { ...runs[i], status: 'running' }
                showRuns()
                return true
              },
              skipAsk: (tool) => {
                if (!settingsRef.current.tools.askWrites) return true
                if (allowed.has(tool)) return true
                return Boolean(chatsRef.current.find((c) => c.id === chatId)?.allow?.includes(tool))
              },
              allowedInChat: (tool) => allowed.has(tool) || Boolean(chatsRef.current.find((c) => c.id === chatId)?.allow?.includes(tool)),
              autoMode: () => !settingsRef.current.tools.askWrites,
              chatId,
              canSee,
              recordings,
              showPreview: async (url, device, signal) => {
                const shown = await showPreviewFor(chatId, url, device, signal)
                if (shown.shown) previewOpen = true
                return shown
              },
              preview: previewOpen
                ? {
                    device: () => chatsRef.current.find((c) => c.id === chatId)?.preview?.device ?? getPreviewLive().device,
                    setDevice: (device) => setPreviewDevice(chatId, device),
                  }
                : undefined,
              output: (text) => {
                if (finished || !text) return
                const prev = runs[i].output ?? ''
                const joined = prev + text
                runs[i] = { ...runs[i], output: joined.length > LIVE_OUTPUT_MAX ? joined.slice(-LIVE_OUTPUT_MAX) : joined }
                showOutput()
              },
            }
            let next: ToolRun
            try {
              const out = await runTool(r.name, r.args, ac.signal, ctx)
              next = { ...r, status: out.ok ? 'done' : 'error', result: out.text, ms: performance.now() - t0 - waited, ...(out.saved?.length ? { images: out.saved } : {}) }
              if (out.images?.length) toolImages.set(r.id, out.images)
            } catch {
              next = { ...r, status: 'cancelled', result: NOT_RUN, ms: performance.now() - t0 - waited }
            }
            finished = true
            // A tool that finished after Stop still counts as stopped: its result never reaches the model.
            if (ac.signal.aborted && next.status !== 'cancelled') next = { ...next, status: 'cancelled', result: NOT_RUN }
            // `next` is built from the call as it started, so the live output is dropped here.
            runs[i] = next
            showRuns()
            // A background command (or a stop) changes the Processes list right away.
            if (r.name === 'run_command' || r.name === 'stop_command' || r.name === 'open_preview') refreshProcesses()
          }),
        )
        cancelAnimationFrame(outFrame)
        if (ac.signal.aborted) throw new DOMException('Stopped', 'AbortError')
        for (const r of runs) extra.push(toolResult(r, toolImages.get(r.id)))

        // All tools are done and the model isn't asked again yet: the moment for a queued message.
        // This reply ends here; the effect below `run` starts the next one.
        const queued = nextQueued(chatId)
        if (queued) {
          goFirst.current = { chatId, msgId: queued.id, during: true }
          stop = 'queued'
          break
        }
      }

      ended = stop === 'refusal' || stop === 'max_tokens' || stop === 'length' || stop === 'tool_rounds' ? 'cut' : 'ok'
      const { stats } = result
      patchMsg(chatId, msgId, {
        rounds: rounds.length ? copyRounds() : undefined,
        content,
        reasoning: reasoning || undefined,
        thinkMs,
        stats,
        trimmed: trimmed || undefined,
        summarized: summarized || undefined,
        stop,
        notice: notice ?? result.notice,
      })

      const chat = chatsRef.current.find((c) => c.id === chatId)
      const firstUser = history.find((m) => m.role === 'user')
      // Titles ignore attachments; a message with only files is named after them.
      // A chat that started in the queue, or whose first reply made way for a queued message, goes
      // by its message's text until a reply has finished.
      const first = history.every((m) => m.role === 'user' || m.stop === 'queued')
      const untitled = chat && firstUser && (chat.title === NEW_TITLE || (first && chat.title === titleFromMessage(firstUser)))
      if (untitled) {
        const was = chat.title
        const said = firstUser.content.trim() ? firstUser.content : firstUser.recording?.transcript
        if (said?.trim() && stop !== 'queued') makeTitle(chatId, was, model, said, splitThink(content).answer)
        else setChats((cs) => cs.map((c) => (c.id === chatId && c.title === was ? { ...c, title: titleFromMessage(firstUser) } : c)))
      }
    } catch (e) {
      cancelAnimationFrame(frame)
      markThought()
      settleLive(NOT_RUN)
      const done = { rounds: rounds.length ? copyRounds() : undefined, content, reasoning: reasoning || undefined, thinkMs }
      if (ac.signal.aborted) {
        patchMsg(chatId, msgId, { ...done, stopped: true })
      } else {
        const raw = (e as Error).message || 'Unknown error'
        const tooLarge = parseTooLarge(raw)
        const message = tooLarge
          ? `This chat is too long for ${prettyModel(model)} on your ${providerName(model)} plan (${tooLarge.limit.toLocaleString('en')} tokens per minute). Try a shorter message, start a new chat, or pick another model.`
          : raw
        // Local servers' known errors come reworded, with the server's own words as `detail`.
        const { detail, code } = e instanceof ApiError ? e : { detail: undefined, code: undefined }
        patchMsg(chatId, msgId, { ...done, error: message, ...(detail ? { errorDetail: detail } : {}), ...(code ? { errorCode: code } : {}) })
        failed = true
        toast(message)
      }
    } finally {
      abortRef.current = null
      setStreaming(null)
      const aborted = ac.signal.aborted
      const sentNow = aborted && goFirst.current?.chatId === chatId
      // Stopped or failed: what's queued here waits until the user sends it.
      if (failed || (aborted && !sentNow)) setFlow(chatId, false)
      /** A queued message follows in this chat. */
      const goesOn = goFirst.current?.chatId === chatId || Boolean(nextQueued(chatId))
      void notifyReplyEnd({
        chatId,
        msgId,
        stopped: aborted,
        failed,
        settings: settingsRef.current,
        title: () => chatsRef.current.find((c) => c.id === chatId)?.title,
        // Also when that went so fast that the next reply is done already: that one says so.
        busy: () =>
          streamingRef.current?.chatId === chatId || Boolean(nextQueued(chatId)) || chatsRef.current.find((c) => c.id === chatId)?.messages.at(-1)?.id !== msgId,
      })
      // Never after Stop (a stopped stream ends without an error). A fix that changed nothing is
      // looked at too: then it says what is left.
      const changed = changedFiles.length > 0 || Boolean(kept) || Boolean(lastUser?.auto)
      const finished = ended && !aborted
      if (changed && (failed || (goesOn && (finished || sentNow)))) {
        // The next reply in this chat takes the check over. Errors an automatic fix was about aren't old ones.
        const fixing = lastUser?.auto ? new Set(lastUser.check?.errors.map(signature)) : null
        const before = kept?.before ?? (fixing ? (fixChains.current.get(chatId)?.before ?? watch.before?.filter((s) => !fixing.has(s))) : undefined)
        unchecked.current.set(chatId, { watch, before })
      } else if (changed && finished && activeIdRef.current === chatId) void afterReply(chatId, msgId, history, { watch, before: kept?.before }, ended === 'cut')
    }
  }

  /** Sends a queued message, with the settings and the model as they are now. */
  const startQueued = (chat: Chat, msg: Msg, during?: boolean) => {
    const now = Date.now()
    const userMsg: Msg = { ...msg, createdAt: now, ...(during ? { during } : {}) }
    const asst: Msg = { id: uid(), role: 'assistant', content: '', model: settings.model, createdAt: now + 1 }
    changeQueue(chat.id, (q) => q.filter((m) => m.id !== msg.id), { messages: [...chat.messages, userMsg, asst], updatedAt: now })
    void run(chat.id, [...chat.messages, userMsg], asst.id, chat.workspace, chat.preview)
  }

  // The next queued message goes in once no reply runs. An effect, so it sees the chat with the
  // ended reply in it; a layout effect, so the app never shows a moment without a reply.
  useLayoutEffect(() => {
    if (streaming || abortRef.current || !settings.model) return
    const first = goFirst.current
    goFirst.current = null
    const chosen = first && chats.find((c) => c.id === first.chatId)
    const msg = chosen?.queue?.find((m) => m.id === first?.msgId)
    if (chosen && msg) return startQueued(chosen, msg, first?.during)
    const next = oldestFirst(chats.filter((c) => nextQueued(c.id)))
    if (next) startQueued(next, next.queue![0])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats, streaming, flowing, editingQueued, settings.model])

  /**
   * A reply changed files: once the preview has settled, look for errors the reply caused and
   * compare how the page looks (lib/afterReply.ts), then ask for a fix, offer one, or say it's clean.
   */
  const afterReply = async (chatId: string, msgId: string, history: Msg[], todo: Unchecked, cut: boolean) => {
    if (!getPreviewLive().open) return
    const { watch } = todo
    // A message sent while this looks at the page ends it; its reply looks again then.
    unchecked.current.set(chatId, todo)
    const ticket = ++checkTicket.current
    const alive = () => ticket === checkTicket.current && activeIdRef.current === chatId
    const message = () => chatsRef.current.find((c) => c.id === chatId)?.messages.find((m) => m.id === msgId)
    setChecking(msgId)
    try {
      const last = history[history.length - 1]
      const auto = last?.auto === 'fix' ? last : undefined
      let chain = auto ? fixChains.current.get(chatId) : undefined
      if (!chain) {
        // A message from the user starts over. A fix from before Altair restarted: the errors it
        // is about were in the page when it began, but they do count.
        const fixing = new Set(auto?.check?.errors.map(signature))
        chain = { ...newChain((todo.before ?? watch.before ?? []).filter((s) => !fixing.has(s)), triesInChat(history)), asked: [...fixing] }
        fixChains.current.set(chatId, chain)
      }
      const found = await watch.check(chain.before, alive).catch(() => null)
      if (!found || !alive()) return
      const compare = settingsRef.current.beforeAfter ? await watch.compare(alive).catch(() => null) : null
      if (compare) {
        if (message()) patchMsg(chatId, msgId, { compare })
        else removeAttachments([compare.before.id, compare.after.id])
      }
      if (!alive() || !message() || message()?.checkpoint?.undone) return
      const { errors, url } = found
      unchecked.current.delete(chatId)
      // A fix never cuts in front of messages that wait, also when they're on hold.
      const queued = Boolean(chatsRef.current.find((c) => c.id === chatId)?.queue?.length)
      const step = nextStep(errors, chain, { on: settingsRef.current.autoFix, unfinished: cut, userBusy: queued || composerBusy(), chatOpen: alive() })
      if (step === 'clean') patchMsg(chatId, msgId, { check: { state: 'clean', errors: [] } })
      else if (step === 'fix') askFixRef.current(chatId, errors, url)
      else if (step === 'offer') patchMsg(chatId, msgId, { check: { state: 'found', errors, url } })
      else if (step === 'give-up') patchMsg(chatId, msgId, { check: { state: 'left', errors, url, tries: chain.tries } })
    } finally {
      if (ticket === checkTicket.current) {
        setChecking(null)
        if (unchecked.current.get(chatId) === todo) unchecked.current.delete(chatId)
      }
    }
  }

  /** Asks the model to fix the preview's errors, as a message with `auto: 'fix'`. */
  const askFix = (chatId: string, errors: PageError[], url: string) => {
    const chat = chatsRef.current.find((c) => c.id === chatId)
    if (!chat || abortRef.current || !settings.model) return
    const chain = asked(fixChains.current.get(chatId) ?? newChain(), errors)
    fixChains.current.set(chatId, chain)
    const now = Date.now()
    const ask: Msg = { id: uid(), role: 'user', content: fixRequest(errors, url, chain.tries), auto: 'fix', check: { state: 'asked', errors, url }, createdAt: now }
    const asst: Msg = { id: uid(), role: 'assistant', content: '', model: settings.model, createdAt: now + 1 }
    // The message takes the place of the note with the button.
    // From the newest state: the before/after pictures may have been added a moment ago.
    const clear = (m: Msg) => (m.role === 'assistant' && m.check?.errors.length ? { ...m, check: undefined } : m)
    setChats((cs) => cs.map((c) => (c.id === chatId ? { ...c, messages: [...c.messages.map(clear), ask, asst], updatedAt: now } : c)))
    void run(chatId, [...chat.messages, ask], asst.id, chat.workspace, chat.preview)
  }
  // Called long after the render its reply started in: always the latest one (model, settings).
  const askFixRef = useRef(askFix)
  askFixRef.current = askFix

  /** "Fix these errors": the user asks, so the tries start over. */
  const fixNow = (msg: Msg) => {
    if (!activeChat || streaming || !msg.check) return
    const chain = fixChains.current.get(activeChat.id)
    if (chain) fixChains.current.set(activeChat.id, { ...chain, tries: 0 })
    pinned.current = true
    askFix(activeChat.id, msg.check.errors, msg.check.url ?? activeChat.preview?.url ?? '')
  }

  const send = (text: string, skill?: string, attachments?: Attachment[], picks?: Pick[], recording?: Recording) => {
    if (!settings.model) return
    const now = Date.now()
    const userMsg: Msg = {
      id: uid(),
      role: 'user',
      content: text,
      skill,
      createdAt: now,
      ...(attachments?.length ? { attachments } : {}),
      ...(picks?.length ? { picks } : {}),
      ...(recording ? { recording } : {}),
    }
    // From the newest state: files may have been saving since this was called.
    const chat = activeId ? chatsRef.current.find((c) => c.id === activeId) : undefined
    if (abortRef.current || streamingRef.current || chat?.queue?.length) {
      if (activeIdRef.current === (chat?.id ?? null)) pinned.current = true
      return enqueue(userMsg, chat)
    }
    const asst: Msg = { id: uid(), role: 'assistant', content: '', model: settings.model, createdAt: now + 1 }

    let chatId = activeId
    let history: Msg[]
    if (chat) {
      history = [...chat.messages, userMsg]
      setChats((cs) => cs.map((c) => (c.id === chat.id ? { ...c, messages: [...history, asst], updatedAt: now } : c)))
    } else {
      chatId = uid()
      history = [userMsg]
      const fresh: Chat = {
        id: chatId,
        title: NEW_TITLE,
        messages: [userMsg, asst],
        createdAt: now,
        updatedAt: now,
        workspace: pendingWorkspace,
        ...(pendingPreview ? { preview: pendingPreview } : {}),
      }
      setChats((cs) => [fresh, ...cs])
      setActiveId(chatId)
      setPendingPreview(undefined)
    }
    pinned.current = true
    run(chatId!, history, asst.id, chat ? chat.workspace : pendingWorkspace, chat ? chat.preview : pendingPreview)
  }

  const regenerate = () => {
    if (!activeChat || streaming) return
    const msgs = activeChat.messages
    const lastUserIdx = msgs.map((m) => m.role).lastIndexOf('user')
    if (lastUserIdx < 0) return
    const history = msgs.slice(0, lastUserIdx + 1)
    const asst: Msg = { id: uid(), role: 'assistant', content: '', model: settings.model, createdAt: Date.now() }
    setChats((cs) => cs.map((c) => (c.id === activeChat.id ? { ...c, messages: [...history, asst], updatedAt: Date.now() } : c)))
    pinned.current = true
    run(activeChat.id, history, asst.id, activeChat.workspace, activeChat.preview)
  }

  /** Adds a branch and opens it. False when it doesn't fit in the app's storage (then nothing changes). */
  const openBranch = (chat: Chat) => {
    if (!saveChats([chat, ...chatsRef.current])) {
      toast('There is no room for another chat. Delete one first.')
      return false
    }
    updateChats((cs) => [chat, ...cs])
    setActiveId(chat.id)
    return true
  }

  /** What a message can do to the open chat. */
  const actions: MessageActions = {
    impact: (msgId) => editImpact(activeChat?.messages ?? [], msgId),
    summary: () => activeChat?.summary,
    branch: (msgId) => {
      const at = activeChat?.messages.findIndex((m) => m.id === msgId) ?? -1
      if (activeChat && at >= 0) openBranch(branchChat(activeChat, at + 1))
    },
    // The edited message is a new one (new id), so a summary that covered it no longer applies.
    edit: (msgId, text, inBranch) => {
      const at = activeChat?.messages.findIndex((m) => m.id === msgId) ?? -1
      if (!activeChat || at < 0 || abortRef.current || !settings.model) return
      const now = Date.now()
      const { auto: _, ...old } = activeChat.messages[at]
      const edited: Msg = { ...old, id: uid(), content: text, createdAt: now }
      const asst: Msg = { id: uid(), role: 'assistant', content: '', model: settings.model, createdAt: now + 1 }
      if (inBranch) {
        const start = branchChat(activeChat, at)
        const history = [...start.messages, edited]
        if (!openBranch({ ...start, messages: [...history, asst] })) return
        pinned.current = true
        return void run(start.id, history, asst.id, start.workspace, start.preview)
      }
      const history = [...activeChat.messages.slice(0, at), edited]
      updateChats((cs) =>
        cs.map((c) => (c.id === activeChat.id ? { ...c, messages: [...history, asst], summary: keepSummary(c.summary, history), updatedAt: now } : c)),
      )
      releaseFiles(activeChat.messages.slice(at), chatsRef.current)
      pinned.current = true
      void run(activeChat.id, history, asst.id, activeChat.workspace, activeChat.preview)
    },
  }
  // One object for the app's whole life: messages are memoized and shouldn't redraw with the app.
  const actionsNow = useRef(actions)
  actionsNow.current = actions
  const [stableActions] = useState<MessageActions>(() => ({
    impact: (id) => actionsNow.current.impact(id),
    summary: () => actionsNow.current.summary(),
    branch: (id) => actionsNow.current.branch(id),
    edit: (id, text, inBranch) => actionsNow.current.edit(id, text, inBranch),
  }))

  /** What Settings, Data restores a backup into (lib/backup.ts has saved it by then). */
  const [backupHost] = useState<RestoreHost>(() => ({
    chats: () => chatsRef.current,
    settings: () => settingsRef.current,
    setChats: (next) => {
      // A restored queue waits for the user, like after a restart.
      for (const id of flowingRef.current) setFlow(id, false)
      updateChats(() => next)
    },
    setSettings,
  }))

  const stop = () => abortRef.current?.abort()

  /** Sets (or with undefined, removes) the folder of the open chat, or of the next new one. */
  const setWorkspace = (path: string | undefined) => {
    if (path) rememberWorkspace(path)
    if (!activeChat) return setPendingWorkspace(path)
    // A new folder gets its own allowances: "Allow for this chat" was given for the old one.
    setChats((cs) => cs.map((c) => (c.id === activeChat.id ? { ...c, workspace: path, allow: path === c.workspace ? c.allow : undefined } : c)))
  }

  /** Opens, changes or (with undefined) closes the preview of the open chat, or of the next new one. */
  const setPreview = (next: ChatPreview | undefined) => {
    if (!activeChat) return setPendingPreview(next)
    setChats((cs) => cs.map((c) => (c.id === activeChat.id ? { ...c, preview: next } : c)))
  }

  const togglePreview = () => setPreview(preview ? undefined : { url: lastPreviewUrl(), device: 'desktop' })

  /**
   * open_preview: opens the preview of the chat a reply belongs to at `url` (also a chat made
   * this instant) and waits until the page shows, then until it has loaded.
   */
  const showPreviewFor = async (chatId: string, url: string, device: PreviewDevice | undefined, signal: AbortSignal): Promise<ShownPreview> => {
    const before = chatsRef.current.find((c) => c.id === chatId)?.preview
    const next: ChatPreview = { url, device: device ?? before?.device ?? 'desktop' }
    setChats((cs) => cs.map((c) => (c.id === chatId ? { ...c, preview: next } : c)))
    // One webview for the open chat: another chat's preview opens when the user goes back to it.
    if (activeIdRef.current !== chatId)
      return { shown: false, url, title: '', note: `The preview of this chat is set to ${url}; it shows when the user opens this chat again.` }
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    })
    const until = (test: Parameters<typeof waitForPreview>[0], ms: number) => Promise.race([waitForPreview(test, ms), aborted])
    // The panel slides in, checks the address and opens the page (a slow server counts as up after 6 s).
    const opened = await until((s) => s.open && sameOrigin(s.url, url), 30_000)
    if (!opened)
      return {
        shown: false,
        url,
        title: '',
        note: `The preview panel is open at ${url}, but nothing answered there within 30 s. The panel offers "Try again"; tell the user what happened.`,
      }
    // Loaded: a dev server may still build the page on its first request.
    const t0 = Date.now()
    let st = await previewState().catch(() => null)
    while (st?.loading && Date.now() - t0 < 60_000) {
      await until(() => false, 400)
      st = await previewState().catch(() => null)
    }
    if (st && !st.title) {
      await until((s) => Boolean(s.title), 1500)
      st = await previewState().catch(() => st)
    }
    const live = getPreviewLive()
    return { shown: live.open, url: st?.url || live.url || url, title: st?.title || live.title || '' }
  }

  /** preview_set_device: the chat's device changes, then wait until the page has its new size. */
  const setPreviewDevice = async (chatId: string, device: PreviewDevice) => {
    setChats((cs) => cs.map((c) => (c.id === chatId && c.preview ? { ...c, preview: { ...c.preview, device } } : c)))
    await waitForPreview((s) => s.device === device, 1500)
    await waitForPreview((s) => s.visible || !s.open, 1500)
    // A moment for the page to lay itself out at the new width.
    await new Promise((r) => window.setTimeout(r, 250))
  }

  const newChat = useCallback(() => {
    setActiveId(null)
    setPendingWorkspace(lastWorkspace())
    setPendingPreview(undefined)
    if (isNarrow()) setSidebarOpen(false)
    requestAnimationFrame(() => composer.current?.focus())
  }, [])

  /** A new chat in a project's folder (the sidebar group's "+"). */
  const newChatIn = (folder: string) => {
    newChat()
    setPendingWorkspace(folder)
  }

  /** After opening a search result: scroll to its message and flash it. */
  const focusMessage = (chatId: string, msgId: string) => {
    const started = performance.now()
    const tick = () => {
      // The thread of the chat being opened (the old one may still be on its way out).
      const thread = document.querySelector<HTMLElement>(`.thread[data-chat="${CSS.escape(chatId)}"]`)
      const idx = chatsRef.current.find((c) => c.id === chatId)?.messages.findIndex((m) => m.id === msgId) ?? -1
      // A branch's thread opens with a banner, so count the messages only.
      const el = thread && idx >= 0 ? thread.querySelectorAll<HTMLElement>(':scope > .msg')[idx] : undefined
      if (!el) {
        if (performance.now() - started < 2500) requestAnimationFrame(tick)
        return
      }
      pinned.current = false
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      el.classList.remove('msg-hit')
      void el.offsetWidth
      el.classList.add('msg-hit')
      window.setTimeout(() => el.classList.remove('msg-hit'), 2000)
    }
    requestAnimationFrame(tick)
  }

  const chatMarkdown = (id: string) => {
    const chat = chatsRef.current.find((c) => c.id === id)
    return chat ? { chat, md: chatToMarkdown(chat, { toolLabel: (n) => toolByName(n)?.label }) } : null
  }

  const exportChat = async (id: string) => {
    const got = chatMarkdown(id)
    if (!got) return
    try {
      const path = await exportMarkdownFile(got.chat.title, got.md)
      if (path) toast(`Saved to ${path}`)
    } catch (e) {
      toast(`Couldn't export the chat: ${(e as Error).message}`)
    }
  }

  const copyChat = async (id: string) => {
    const got = chatMarkdown(id)
    if (!got) return
    try {
      await navigator.clipboard.writeText(got.md)
    } catch {
      // The async clipboard refuses while the window isn't focused; the old way still works.
      const area = Object.assign(document.createElement('textarea'), { value: got.md })
      area.style.cssText = 'position:fixed;opacity:0;pointer-events:none'
      document.body.append(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      if (!ok) return toast("Couldn't copy to the clipboard")
    }
    toast('Copied the chat as Markdown')
  }

  useEffect(() => setSpeechPrefs(settings.voice, settings.voiceRate), [settings.voice, settings.voiceRate])

  const deleteChat = (id: string) => {
    if (streaming?.chatId === id) stop()
    const gone = chatsRef.current.find((c) => c.id === id)
    updateChats((cs) => cs.filter((c) => c.id !== id))
    // Its files go with it, except those a branch still uses.
    if (gone) releaseFiles(allMessages(gone), chatsRef.current)
    setFlow(id, false)
    unchecked.current.delete(id)
    if (id === activeId) setActiveId(null)
  }

  /* ---------- keyboard shortcuts ---------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The settings dialog is modal: it owns Escape and the keyboard.
      if (settingsOpen || skillsOpen) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'k') {
        // Search all chats (opens the sidebar first when it's closed).
        e.preventDefault()
        setSidebarOpen(true)
        requestSearchFocus()
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        newChat()
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        setSidebarOpen((o) => !o)
      } else if (e.key === 'Escape' && editingRef.current) {
        // Cancels the edit of a queued message, wherever the focus is; the reply goes on.
        setEditingQueued(null)
      } else if (e.key === 'Escape' && abortRef.current) {
        abortRef.current.abort()
      } else if (e.key === '/' && !(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement)) {
        e.preventDefault()
        composer.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [newChat, setEditingQueued, settingsOpen, skillsOpen])

  /* ---------- render ---------- */
  const isStreaming = Boolean(streaming)
  const lastMsg = activeChat?.messages[activeChat.messages.length - 1]
  const queue = activeChat?.queue
  // What waits goes to the model as well, so the context meter counts it.
  const meterMessages = useMemo(() => (queue?.length ? [...(activeChat?.messages ?? []), ...queue] : activeChat?.messages), [activeChat?.messages, queue])

  return (
    <MotionConfig reducedMotion="user">
      <div className={`app ${settings.effects ? '' : 'no-fx'} ${isStreaming ? 'is-streaming' : ''} ${preview && status === 'ok' ? 'app--preview' : ''}`}>
        {settings.effects && <Background energized={isStreaming || listening} />}

        {/* Frameless window, so we draw our own title bar bits. */}
        {status !== 'ok' && <div className="drag-strip" data-tauri-drag-region />}
        <WindowControls />

        <AnimatePresence mode="wait">
          {status === 'loading' && (
            <motion.div key="splash" className="splash" exit={{ opacity: 0, scale: 1.2, filter: 'blur(12px)' }} transition={{ duration: 0.35 }}>
              <Orb size={72} state="thinking" />
            </motion.div>
          )}

          {(status === 'nokey' || status === 'badkey') && (
            <motion.div key="setup" className="fill" exit={{ opacity: 0, scale: 0.96 }}>
              <SetupScreen reason={status} problems={problems} onSaved={reloadProviders} />
            </motion.div>
          )}

          {status === 'ok' && (
            <motion.div key="shell" className="shell" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.4 }}>
              <AnimatePresence initial={false}>
                {sidebarOpen && (
                  <>
                    <motion.div
                      key="sb-scrim"
                      className="scrim scrim--mobile"
                      onClick={() => setSidebarOpen(false)}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                    />
                    <motion.div
                      key="sb"
                      className="sidebar-shell"
                      initial={{ width: 0, opacity: 0 }}
                      animate={{ width: 280, opacity: 1 }}
                      exit={{ width: 0, opacity: 0 }}
                      transition={{ type: 'spring', stiffness: 380, damping: 38 }}
                    >
                      <Sidebar
                        chats={chats}
                        activeId={activeId}
                        streamingChatId={streaming?.chatId ?? null}
                        onSelect={(id, msgId) => {
                          setActiveId(id)
                          if (isNarrow()) setSidebarOpen(false)
                          if (msgId) focusMessage(id, msgId)
                        }}
                        onNew={newChat}
                        onNewIn={newChatIn}
                        onDelete={deleteChat}
                        onPin={(id) => setChats((cs) => cs.map((c) => (c.id === id ? { ...c, pinned: c.pinned ? undefined : true } : c)))}
                        onExport={exportChat}
                        onCopy={copyChat}
                        onClose={() => setSidebarOpen(false)}
                        onSettings={openSettings}
                        onSkills={() => setSkillsOpen(true)}
                      />
                    </motion.div>
                  </>
                )}
              </AnimatePresence>

              <main className="main">
                <header className="topbar" data-tauri-drag-region>
                  <AnimatePresence initial={false}>
                    {!sidebarOpen && (
                      <motion.div key="tb-left" className="topbar__left" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -12 }}>
                        <button className="icon-btn" onClick={() => setSidebarOpen(true)} aria-label="Open sidebar (Ctrl+B)" title="Open sidebar (Ctrl+B)">
                          <PanelLeft size={18} />
                        </button>
                        <button className="icon-btn" onClick={newChat} aria-label="New chat (Ctrl+Shift+O)" title="New chat (Ctrl+Shift+O)">
                          <SquarePen size={17} />
                        </button>
                        <button className="icon-btn" onClick={() => setSkillsOpen(true)} aria-label="Skills" title="Skills">
                          <Sparkles size={17} />
                        </button>
                        {/* With the sidebar closed, Settings lives here instead. */}
                        <motion.button
                          className="icon-btn icon-btn--gear"
                          onClick={openSettings}
                          aria-label="Settings"
                          title="Settings"
                          whileHover={{ rotate: 60 }}
                          transition={{ type: 'spring', stiffness: 300, damping: 15 }}
                        >
                          <Settings2 size={18} />
                        </motion.button>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  <ModelPicker
                    models={models}
                    providers={providers}
                    problems={problems}
                    value={settings.model}
                    onChange={(model) => setSettings((s) => ({ ...s, model }))}
                  />
                  <div className="topbar__spacer" data-tauri-drag-region />
                  <ChangesButton chat={activeChat} model={settings.model} streaming={isStreaming} />
                  <ProcessesButton />
                  <motion.button
                    type="button"
                    className={`pv-toggle ${preview ? 'pv-toggle--on' : ''}`}
                    onClick={togglePreview}
                    aria-pressed={Boolean(preview)}
                    title={preview ? 'Close the preview' : 'Preview a local web app beside the chat'}
                    whileTap={{ scale: 0.94 }}
                    transition={{ type: 'spring', stiffness: 520, damping: 24 }}
                  >
                    <MonitorSmartphone size={15} strokeWidth={2.1} aria-hidden />
                    <span className="pv-toggle__label">Preview</span>
                  </motion.button>
                  <span className="topbar__beam" aria-hidden />
                </header>

                <div className="scroller" ref={scroller} onScroll={onScroll}>
                  <AnimatePresence mode="wait" initial={false}>
                    {activeChat?.messages.length ? (
                      <motion.div
                        key={activeChat.id}
                        ref={threadRef}
                        data-chat={activeChat.id}
                        className="thread"
                        initial={{ opacity: 0, y: 10 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -10 }}
                        transition={{ duration: 0.2 }}
                      >
                        {activeChat.branch && (
                          <BranchBanner
                            branch={activeChat.branch}
                            original={chats.find((c) => c.id === activeChat.branch?.chatId)}
                            onOpen={() => {
                              const from = activeChat.branch!
                              setActiveId(from.chatId)
                              if (from.msgId) focusMessage(from.chatId, from.msgId)
                            }}
                          />
                        )}
                        {activeChat.messages.map((m) => (
                          <Message
                            key={m.id}
                            msg={m}
                            streaming={streaming?.msgId === m.id}
                            isLast={m === lastMsg}
                            onRegenerate={m.role === 'assistant' && m === lastMsg ? regenerate : undefined}
                            visuals={settings.visuals}
                            checking={checking === m.id}
                            onFix={m === lastMsg && m.check?.errors.length && !isStreaming ? () => fixNow(m) : undefined}
                            actions={stableActions}
                            busy={isStreaming}
                            status={streaming?.msgId === m.id ? streaming.status : undefined}
                          />
                        ))}
                      </motion.div>
                    ) : (
                      <motion.div key="empty" className="empty-wrap" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, scale: 0.98, filter: 'blur(6px)' }} transition={{ duration: 0.25 }}>
                        <EmptyState onPick={(p) => composer.current?.fill(p)} />
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

                <AnimatePresence>
                  {!atBottom && activeChat && (
                    <motion.button
                      className="to-bottom"
                      onClick={() => scrollToBottom()}
                      aria-label="Scroll to bottom"
                      initial={{ opacity: 0, y: 12, scale: 0.8 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 12, scale: 0.8 }}
                      whileHover={{ y: -2 }}
                    >
                      <ArrowDown size={16} />
                    </motion.button>
                  )}
                </AnimatePresence>

                <MessageQueue
                  key={activeId ?? 'new'}
                  items={queue}
                  state={
                    !activeChat || !flowing.has(activeChat.id) ? 'held' : queue?.[0]?.id === editingQueued ? 'editing' : streaming && streaming.chatId !== activeChat.id ? 'elsewhere' : 'next'
                  }
                  elsewhere={streaming ? chats.find((c) => c.id === streaming.chatId)?.title : undefined}
                  replying={isStreaming}
                  editing={editingQueued}
                  onEditing={(id) => (!id || (activeChat && waits(activeChat.id, id))) && setEditingQueued(id)}
                  onSave={(id, text) => activeChat && editQueued(activeChat.id, id, text)}
                  onRemove={(id) => activeChat && removeQueued(activeChat.id, id)}
                  onSendNow={(id) => activeChat && sendQueuedNow(activeChat.id, id)}
                  onResume={() => activeChat && setFlow(activeChat.id, true)}
                  onLeave={() => composer.current?.focus()}
                />

                <Composer
                  ref={composer}
                  streaming={isStreaming}
                  disabled={!settings.model}
                  dictationBlocked={groqReady ? undefined : 'Speech to text needs a Groq key'}
                  onSend={send}
                  onOpenSkills={() => setSkillsOpen(true)}
                  onStop={stop}
                  onError={toast}
                  onListening={setListening}
                  canSee={models.find((m) => m.id === settings.model)?.vision === true}
                  meter={
                    settings.model ? (
                      <>
                      <ChatCost key={activeId} messages={activeChat?.messages} />
                      <ChatContextMeter
                        model={settings.model}
                        info={models.find((m) => m.id === settings.model)}
                        messages={meterMessages}
                        systemPrompt={settings.systemPrompt}
                        visuals={settings.visuals}
                        light={lightFor(settings.model)}
                        tools={settings.tools}
                        workspace={Boolean(activeChat ? activeChat.workspace : pendingWorkspace)}
                        preview={Boolean(preview?.url)}
                        refresh={isStreaming}
                      />
                      </>
                    ) : undefined
                  }
                  above={
                    settings.tools.enabled ? (
                      <WorkspaceChip
                        workspace={activeChat ? activeChat.workspace : pendingWorkspace}
                        auto={!settings.tools.askWrites}
                        onChange={setWorkspace}
                        onMode={(auto) => setSettings((s) => ({ ...s, tools: { ...s.tools, askWrites: !auto } }))}
                        onError={toast}
                      />
                    ) : undefined
                  }
                />
              </main>

              <AnimatePresence>
                {preview && (
                  <PreviewPanel
                    key="preview"
                    preview={preview}
                    chatKey={activeId ?? 'new'}
                    workspace={activeChat ? activeChat.workspace : pendingWorkspace}
                    onChange={setPreview}
                    onClose={() => setPreview(undefined)}
                    onError={toast}
                    onPicked={() => composer.current?.focus()}
                  />
                )}
              </AnimatePresence>

              <AnimatePresence>
                {settingsOpen && (
                  <SettingsPanel
                    settings={settings}
                    onChange={setSettings}
                    onClose={closeSettings}
                    chatCount={chats.length}
                    providers={providers}
                    models={models}
                    problems={problems}
                    onProvidersChanged={reloadProviders}
                    toast={toast}
                    backup={backupHost}
                    replying={isStreaming}
                    onClearAll={() => {
                      stop()
                      releaseFiles(chatsRef.current.flatMap(allMessages), [])
                      for (const id of flowingRef.current) setFlow(id, false)
                      updateChats(() => [])
                      setActiveId(null)
                    }}
                  />
                )}
              </AnimatePresence>
              <SkillsPanel open={skillsOpen} onClose={() => setSkillsOpen(false)} />
              <UpdateCard />
              <WhatsNew />
            </motion.div>
          )}
        </AnimatePresence>

        <div className="toasts" aria-live="polite">
          <AnimatePresence>
            {toasts.map((t) => (
              <motion.div
                key={t.id}
                layout
                className="toast"
                initial={{ opacity: 0, y: 24, scale: 0.9 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, x: 40, transition: { duration: 0.2 } }}
                transition={{ type: 'spring', stiffness: 400, damping: 28 }}
              >
                <span className="toast__bar" />
                <span className="toast__text">{t.text}</span>
                <button className="icon-btn icon-btn--sm" onClick={() => setToasts((ts) => ts.filter((x) => x.id !== t.id))} aria-label="Close">
                  <X size={14} />
                </button>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </div>
    </MotionConfig>
  )
}
