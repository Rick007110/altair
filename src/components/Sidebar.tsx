import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import {
  ChevronRight,
  ClipboardCopy,
  Download,
  Ellipsis,
  Folder,
  FolderTree,
  GitBranch,
  Hourglass,
  MessageSquare,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings2,
  Sparkles,
  SquarePen,
  Trash,
  X,
} from 'lucide-react'
import type { Chat } from '../lib/types'
import { searchChats, type ChatHit, type Snippet } from '../lib/chatSearch'
import { Orb } from './Orb'
import { TypeText } from './bits'
import { folderName } from './WorkspaceChip'
import './sidebar.css'
import './chats.css'

interface Props {
  chats: Chat[]
  activeId: string | null
  streamingChatId: string | null
  /** `msgId`: a search result, scroll to (and flash) that message. */
  onSelect: (id: string, msgId?: string) => void
  onNew: () => void
  /** A new chat in this folder (a project group's "+"). */
  onNewIn: (folder: string) => void
  onDelete: (id: string) => void
  onPin: (id: string) => void
  onExport: (id: string) => void
  onCopy: (id: string) => void
  onClose: () => void
  onSettings: () => void
  onSkills: () => void
}

const GROUP_KEY = 'harness.sidebarGroup'
const COLLAPSED_KEY = 'harness.sidebarCollapsed'
const NO_FOLDER = '\u0000none'
const PINNED = '\u0000pinned'

/* Ctrl+K may come while the sidebar is closed: the request waits for it to mount. */
let focusWanted = false
const FOCUS_EVENT = 'altair:search-focus'
export function requestSearchFocus() {
  focusWanted = true
  window.dispatchEvent(new Event(FOCUS_EVENT))
}

function groupLabel(ts: number) {
  const d = new Date(ts)
  const today = new Date()
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()
  if (ts >= start) return 'Today'
  if (ts >= start - 86_400_000) return 'Yesterday'
  if (ts >= start - 7 * 86_400_000) return 'Past week'
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

/** A path as a group key: Windows paths ignore case and a trailing slash. */
const folderKey = (path?: string) => (path ? path.replace(/[\\/]+$/, '').toLowerCase() : NO_FOLDER)

function readCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]'))
  } catch {
    return new Set()
  }
}

const rowSpring = { type: 'spring', stiffness: 400, damping: 34 } as const

const Marked = ({ s }: { s: Snippet }) => (
  <>
    {s.before}
    {s.match && <mark>{s.match}</mark>}
    {s.after}
  </>
)

/* ---------------------------------------------------------- chat menu --- */

interface MenuProps {
  at: { x: number; y: number }
  pinned: boolean
  onPin: () => void
  onExport: () => void
  onCopy: () => void
  onDelete: () => void
  onClose: () => void
}

/** Pin, export, copy and delete for one chat. Fixed to the window so the list's scroll can't clip it. */
function ChatMenu({ at, pinned, onPin, onExport, onCopy, onDelete, onClose }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [sure, setSure] = useState(false)
  const [pos, setPos] = useState(at)

  // Keep it inside the window.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    setPos({ x: Math.min(at.x, window.innerWidth - r.width - 8), y: at.y + r.height > window.innerHeight - 8 ? at.y - r.height - 36 : at.y })
  }, [at])

  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose()
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('pointerdown', down)
    window.addEventListener('keydown', key, true)
    window.addEventListener('resize', onClose)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('button')?.focus())
    return () => {
      document.removeEventListener('pointerdown', down)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('button') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLElement)
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }

  return (
    <motion.div
      ref={ref}
      className="chat-menu"
      role="menu"
      style={{ left: pos.x, top: pos.y }}
      onKeyDown={onKey}
      initial={{ opacity: 0, scale: 0.94, y: -4, filter: 'blur(4px)' }}
      animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
      exit={{ opacity: 0, scale: 0.96, y: -2, transition: { duration: 0.12 } }}
      transition={{ type: 'spring', stiffness: 520, damping: 32 }}
    >
      <button type="button" role="menuitem" onClick={onPin}>
        {pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />} {pinned ? 'Unpin' : 'Pin to the top'}
      </button>
      <div className="chat-menu__sep" />
      <button type="button" role="menuitem" onClick={onExport}>
        <Download size={14} aria-hidden /> Export as Markdown…
      </button>
      <button type="button" role="menuitem" onClick={onCopy}>
        <ClipboardCopy size={14} aria-hidden /> Copy as Markdown
      </button>
      <div className="chat-menu__sep" />
      <button type="button" role="menuitem" className={`chat-menu__danger ${sure ? 'chat-menu__danger--sure' : ''}`} onClick={() => (sure ? onDelete() : setSure(true))}>
        <Trash size={14} aria-hidden /> {sure ? 'Click again to delete' : 'Delete'}
      </button>
    </motion.div>
  )
}

/* ---------------------------------------------------------- chat row --- */

interface RowProps {
  chat: Chat
  active: boolean
  live: boolean
  hit?: ChatHit
  menuOpen: boolean
  onSelect: (id: string, msgId?: string) => void
  onMenu: (id: string, at: { x: number; y: number }) => void
}

const ChatRow = memo(function ChatRow({ chat, active, live, hit, menuOpen, onSelect, onMenu }: RowProps) {
  return (
    <div className={`chat-item ${active ? 'chat-item--active' : ''} ${hit ? 'chat-item--hit' : ''} ${menuOpen ? 'chat-item--menu' : ''}`}>
      {active && <motion.span layoutId="chat-active" className="chat-item__bg" transition={{ type: 'spring', stiffness: 500, damping: 38 }} />}
      <button className="chat-item__main" onClick={() => onSelect(chat.id, hit?.msgId)} aria-current={active ? 'page' : undefined}>
        {live && <span className="live-dot" aria-label="generating" />}
        <span className="chat-item__text">
          <span className="chat-item__title">
            {chat.branch && (
              <GitBranch size={13} className="chat-item__branch" role="img" aria-label="Branch">
                <title>{`Branched from “${chat.branch.title}”`}</title>
              </GitBranch>
            )}
            {chat.queue?.length ? (
              <Hourglass size={12} className="chat-item__queue" role="img" aria-label={`${chat.queue.length} queued`}>
                <title>{`${chat.queue.length} queued ${chat.queue.length === 1 ? 'message' : 'messages'}`}</title>
              </Hourglass>
            ) : null}
            {hit?.inTitle && !hit.msgId ? <Marked s={hit.snippet} /> : <TypeText text={chat.title} />}
          </span>
          {hit?.msgId && (
            <span className="chat-item__snippet">
              <Marked s={hit.snippet} />
            </span>
          )}
        </span>
      </button>
      <button
        className="chat-item__del chat-item__more"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          onMenu(chat.id, { x: r.left, y: r.bottom + 4 })
        }}
        aria-label="Chat options"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title="Pin, export, copy or delete"
      >
        <Ellipsis size={15} />
      </button>
    </div>
  )
})

/* ----------------------------------------------------------- sidebar --- */

export function Sidebar({ chats, activeId, streamingChatId, onSelect, onNew, onNewIn, onDelete, onPin, onExport, onCopy, onClose, onSettings, onSkills }: Props) {
  const [menu, setMenu] = useState<{ id: string; at: { x: number; y: number } } | null>(null)
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [grouped, setGrouped] = useState(() => localStorage.getItem(GROUP_KEY) === '1')
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLElement>(null)

  const sorted = useMemo(() => [...chats].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt), [chats])

  // Typing stays instant: the search runs a moment after the last key, on the deferred list.
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query), query ? 140 : 0)
    return () => window.clearTimeout(t)
  }, [query])
  const deferredChats = useDeferredValue(sorted)
  const searching = debounced.trim().length > 0
  const hits = useMemo(() => (searching ? searchChats(deferredChats, debounced) : []), [searching, deferredChats, debounced])
  const hitMap = useMemo(() => new Map(hits.map((h) => [h.chatId, h])), [hits])

  // Ctrl+K (App) focuses the field, also right after the sidebar opened.
  useEffect(() => {
    const focus = () => {
      focusWanted = false
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    if (focusWanted) requestAnimationFrame(focus)
    window.addEventListener(FOCUS_EVENT, focus)
    return () => window.removeEventListener(FOCUS_EVENT, focus)
  }, [])

  useEffect(() => {
    localStorage.setItem(GROUP_KEY, grouped ? '1' : '0')
  }, [grouped])

  const toggleGroup = (key: string) =>
    setCollapsed((c) => {
      const next = new Set(c)
      if (!next.delete(key)) next.add(key)
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]))
      return next
    })

  const openMenu = (id: string, at: { x: number; y: number }) => setMenu((m) => (m?.id === id ? null : { id, at }))
  const closeMenu = useCallback(() => setMenu(null), [])
  // Scrolling the list moves the row away from its menu.
  useEffect(() => {
    if (!menu) return
    const el = listRef.current
    el?.addEventListener('scroll', closeMenu, { passive: true })
    return () => el?.removeEventListener('scroll', closeMenu)
  }, [menu, closeMenu])

  const select = (id: string, msgId?: string) => {
    setMenu(null)
    onSelect(id, searching ? msgId : undefined)
  }

  const row = (chat: Chat) => (
    <ChatRow
      chat={chat}
      active={chat.id === activeId}
      live={streamingChatId === chat.id}
      hit={searching ? hitMap.get(chat.id) : undefined}
      menuOpen={menu?.id === chat.id}
      onSelect={select}
      onMenu={openMenu}
    />
  )

  const item = (chat: Chat, header?: string) => (
    <motion.li
      key={chat.id}
      layout
      // Grouped, a pinned chat moves to another list: the shared id lets it glide there.
      layoutId={grouped && !searching ? `chat-${chat.id}` : undefined}
      initial={{ opacity: 0, x: -16, height: 0 }}
      animate={{ opacity: 1, x: 0, height: 'auto' }}
      exit={{ opacity: 0, x: -24, height: 0, transition: { duration: 0.22 } }}
      transition={rowSpring}
    >
      {header && (
        <div className={`chat-list__group ${header === 'Pinned' ? 'chat-list__group--pinned' : ''}`}>
          {header === 'Pinned' && <Pin size={11} aria-hidden />}
          {header}
        </div>
      )}
      {row(chat)}
    </motion.li>
  )

  // Pinned chats first, then project groups, newest activity first; chats without a folder last.
  const groups = useMemo(() => {
    if (!grouped) return []
    const map = new Map<string, { key: string; path?: string; chats: Chat[] }>()
    for (const c of sorted) {
      const key = c.pinned ? PINNED : folderKey(c.workspace)
      let g = map.get(key)
      if (!g) map.set(key, (g = { key, path: c.pinned ? undefined : c.workspace, chats: [] }))
      g.chats.push(c)
    }
    const list = [...map.values()]
    return [...list.filter((g) => g.key !== NO_FOLDER), ...list.filter((g) => g.key === NO_FOLDER)]
  }, [grouped, sorted])

  let lastGroup = ''
  const menuChat = menu ? chats.find((c) => c.id === menu.id) : undefined

  return (
    <aside className="sidebar">
      <div className="sidebar__head" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <Orb size={26} state={streamingChatId ? 'streaming' : 'idle'} />
          <span className="brand__name">Altair</span>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close sidebar (Ctrl+B)" title="Close sidebar (Ctrl+B)">
          <PanelLeftClose size={18} />
        </button>
      </div>

      <motion.button className="new-chat" onClick={onNew} whileHover={{ y: -1 }} whileTap={{ scale: 0.97 }} title="New chat (Ctrl+Shift+O)">
        <SquarePen size={16} />
        <span>New chat</span>
        <kbd>Ctrl ⇧ O</kbd>
      </motion.button>

      <div className="sb-search-row">
        <label className={`sb-search ${query ? 'sb-search--on' : ''}`}>
          <Search size={14} aria-hidden className="sb-search__icon" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            placeholder="Search chats"
            aria-label="Search all chats (Ctrl+K)"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                // Keep the app's Esc (stop the reply) out of this.
                e.preventDefault()
                e.stopPropagation()
                if (query) setQuery('')
                else e.currentTarget.blur()
              } else if (e.key === 'Enter' && hits[0]) {
                select(hits[0].chatId, hits[0].msgId)
              }
            }}
          />
          <AnimatePresence initial={false} mode="popLayout">
            {query ? (
              <motion.button
                key="x"
                type="button"
                className="sb-search__clear"
                onClick={() => {
                  setQuery('')
                  searchRef.current?.focus()
                }}
                aria-label="Clear search"
                initial={{ opacity: 0, scale: 0.5 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.5 }}
              >
                <X size={13} />
              </motion.button>
            ) : (
              <motion.kbd key="k" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                Ctrl K
              </motion.kbd>
            )}
          </AnimatePresence>
        </label>
        <motion.button
          type="button"
          className={`icon-btn sb-group-btn ${grouped ? 'sb-group-btn--on' : ''}`}
          onClick={() => setGrouped((g) => !g)}
          aria-pressed={grouped}
          aria-label="Group by project"
          title={grouped ? 'Show chats by date' : 'Group by project'}
          whileTap={{ scale: 0.9 }}
        >
          <FolderTree size={16} />
        </motion.button>
      </div>

      <AnimatePresence initial={false}>
        {searching && (
          <motion.div
            key="count"
            className="sb-count"
            aria-live="polite"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
          >
            {hits.length === 0 ? 'No chats match' : `${hits.length} chat${hits.length === 1 ? '' : 's'} match`}
          </motion.div>
        )}
      </AnimatePresence>

      <nav className="chat-list" aria-label="Conversations" ref={listRef}>
        {sorted.length === 0 && (
          <motion.div className="chat-list__empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <MessageSquare size={18} />
            <span>Your conversations will show up here.</span>
          </motion.div>
        )}

        {searching ? (
          <ul>
            <AnimatePresence initial={false}>{hits.map((h) => sorted.find((c) => c.id === h.chatId)).map((c) => c && item(c))}</AnimatePresence>
          </ul>
        ) : grouped ? (
          <ul>
            <AnimatePresence initial={false}>
              {groups.map((g) => {
                const open = !collapsed.has(g.key)
                const name = g.key === PINNED ? 'Pinned' : g.path ? folderName(g.path) : 'No folder'
                return (
                  <motion.li key={`g:${g.key}`} layout="position" className="sb-group" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, height: 0 }} transition={rowSpring}>
                    <div className="sb-group__head">
                      <button type="button" className="sb-group__toggle" onClick={() => toggleGroup(g.key)} aria-expanded={open} title={g.path ?? (g.key === PINNED ? 'Pinned chats' : 'Chats without a folder')}>
                        <motion.span className="sb-group__chev" animate={{ rotate: open ? 90 : 0 }} transition={{ type: 'spring', stiffness: 520, damping: 32 }} aria-hidden>
                          <ChevronRight size={13} />
                        </motion.span>
                        {g.key === PINNED && <Pin size={13} className="sb-group__icon" aria-hidden />}
                        {g.path && <Folder size={13} className="sb-group__icon" aria-hidden />}
                        <span className="sb-group__name">{name}</span>
                        <span className="sb-group__n">{g.chats.length}</span>
                      </button>
                      {g.path && (
                        <button type="button" className="sb-group__add" onClick={() => onNewIn(g.path!)} aria-label={`New chat in ${name}`} title={`New chat in ${name}`}>
                          <Plus size={14} />
                        </button>
                      )}
                    </div>
                    <AnimatePresence initial={false}>
                      {open && (
                        <motion.ul
                          key="list"
                          className="sb-group__list"
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{ type: 'spring', stiffness: 420, damping: 38 }}
                        >
                          <AnimatePresence initial={false}>{g.chats.map((c) => item(c))}</AnimatePresence>
                        </motion.ul>
                      )}
                    </AnimatePresence>
                  </motion.li>
                )
              })}
            </AnimatePresence>
          </ul>
        ) : (
          <ul>
            <AnimatePresence initial={false}>
              {sorted.map((chat) => {
                const group = chat.pinned ? 'Pinned' : groupLabel(chat.updatedAt)
                const showGroup = group !== lastGroup
                lastGroup = group
                return item(chat, showGroup ? group : undefined)
              })}
            </AnimatePresence>
          </ul>
        )}
      </nav>

      {createPortal(
      <AnimatePresence>
        {menu && menuChat && (
          <ChatMenu
            key={menu.id}
            at={menu.at}
            pinned={Boolean(menuChat.pinned)}
            onPin={() => {
              closeMenu()
              onPin(menuChat.id)
            }}
            onClose={closeMenu}
            onExport={() => {
              closeMenu()
              onExport(menuChat.id)
            }}
            onCopy={() => {
              closeMenu()
              onCopy(menuChat.id)
            }}
            onDelete={() => {
              closeMenu()
              onDelete(menuChat.id)
            }}
          />
        )}
      </AnimatePresence>,
      document.body,
      )}

      <div className="sidebar__foot">
        <motion.button
          className="foot-settings foot-settings--skills"
          onClick={onSkills}
          whileTap={{ scale: 0.97 }}
          transition={{ type: 'spring', stiffness: 500, damping: 30 }}
        >
          <span className="foot-settings__icon" aria-hidden>
            <Sparkles size={17} />
          </span>
          Skills
        </motion.button>
        <motion.button
          className="foot-settings"
          onClick={onSettings}
          whileTap={{ scale: 0.97 }}
          transition={{ type: 'spring', stiffness: 500, damping: 30 }}
        >
          <span className="foot-settings__icon" aria-hidden>
            <Settings2 size={17} />
          </span>
          Settings
        </motion.button>
      </div>
    </aside>
  )
}
