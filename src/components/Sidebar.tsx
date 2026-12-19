import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { MessageSquare, PanelLeftClose, Settings2, Sparkles, SquarePen, Trash } from 'lucide-react'
import type { Chat } from '../lib/types'
import { Orb } from './Orb'
import { TypeText } from './bits'

interface Props {
  chats: Chat[]
  activeId: string | null
  streamingChatId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
  onClose: () => void
  onSettings: () => void
  onSkills: () => void
  /** Provider of the selected model, shown next to the name. */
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

export function Sidebar({ chats, activeId, streamingChatId, onSelect, onNew, onDelete, onClose, onSettings, onSkills }: Props) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt)

  let lastGroup = ''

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

      <motion.button className="new-chat" onClick={onNew} whileHover={{ y: -1 }} whileTap={{ scale: 0.97 }}>
        <SquarePen size={16} />
        <span>New chat</span>
        <kbd>Ctrl K</kbd>
      </motion.button>

      <nav className="chat-list" aria-label="Conversations">
        {sorted.length === 0 && (
          <motion.div className="chat-list__empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            <MessageSquare size={18} />
            <span>Your conversations will show up here.</span>
          </motion.div>
        )}
        <ul>
          <AnimatePresence initial={false}>
            {sorted.map((chat) => {
              const group = groupLabel(chat.updatedAt)
              const showGroup = group !== lastGroup
              lastGroup = group
              const active = chat.id === activeId
              const confirming = confirmId === chat.id
              return (
                <motion.li
                  key={chat.id}
                  layout
                  initial={{ opacity: 0, x: -16, height: 0 }}
                  animate={{ opacity: 1, x: 0, height: 'auto' }}
                  exit={{ opacity: 0, x: -24, height: 0, transition: { duration: 0.22 } }}
                  transition={{ type: 'spring', stiffness: 400, damping: 34 }}
                >
                  {showGroup && <div className="chat-list__group">{group}</div>}
                  <div className={`chat-item ${active ? 'chat-item--active' : ''}`} onMouseLeave={() => confirming && setConfirmId(null)}>
                    {active && <motion.span layoutId="chat-active" className="chat-item__bg" transition={{ type: 'spring', stiffness: 500, damping: 38 }} />}
                    <button className="chat-item__main" onClick={() => onSelect(chat.id)} aria-current={active ? 'page' : undefined}>
                      {streamingChatId === chat.id && <span className="live-dot" aria-label="generating" />}
                      <span className="chat-item__title">
                        <TypeText text={chat.title} />
                      </span>
                    </button>
                    <button
                      className={`chat-item__del ${confirming ? 'chat-item__del--confirm' : ''}`}
                      onClick={() => (confirming ? (onDelete(chat.id), setConfirmId(null)) : setConfirmId(chat.id))}
                      aria-label={confirming ? 'Click again to delete' : 'Delete'}
                      title={confirming ? 'Click again to delete' : 'Delete'}
                    >
                      {confirming ? <span>Sure?</span> : <Trash size={14} />}
                    </button>
                  </div>
                </motion.li>
              )
            })}
          </AnimatePresence>
        </ul>
      </nav>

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
