import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, FilePlus, FileText, Folder, FolderPlus, FolderSync, FolderX, ShieldCheck, TriangleAlert, Zap } from 'lucide-react'
import { ApiError, pickWorkspace, workspaceInfo } from '../lib/api'
import { cachedInstructionsFile, createInstructions, loadInstructions, onInstructionsChange, openInstructions } from '../lib/projectInstructions'
import './workspace.css'

/** `D:\code\altair\` → `altair` */
export const folderName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

type Health = 'ok' | 'missing' | 'denied'

interface Props {
  /** The chat's folder (or the next new chat's). */
  workspace?: string
  /** Auto mode: file changes run without asking (settings.tools.askWrites off). */
  auto: boolean
  onChange: (path: string | undefined) => void
  onMode: (auto: boolean) => void
  onError: (message: string) => void
}

const spring = { type: 'spring', stiffness: 520, damping: 32 } as const

/** The folder this chat works in, just above the message box. */
export function WorkspaceChip({ workspace, auto, onChange, onMode, onError }: Props) {
  const [health, setHealth] = useState<Health>('ok')
  const [menu, setMenu] = useState(false)
  const [picking, setPicking] = useState(false)
  // The folder's instructions file (ALTAIR.md, AGENTS.md…), null when it has none.
  const [instr, setInstr] = useState<string | null>(null)

  useEffect(() => {
    setInstr(workspace ? cachedInstructionsFile(workspace) : null)
    if (!workspace) return
    let live = true
    const sync = () => live && setInstr(cachedInstructionsFile(workspace))
    const off = onInstructionsChange(sync)
    const check = () => void loadInstructions(workspace).then(sync)
    check()
    window.addEventListener('focus', check)
    return () => {
      live = false
      off()
      window.removeEventListener('focus', check)
    }
  }, [workspace])

  useEffect(() => {
    if (menu && workspace) void loadInstructions(workspace)
  }, [menu, workspace])

  const openInstr = async () => {
    if (!workspace) return
    setMenu(false)
    try {
      await openInstructions(workspace)
    } catch (e) {
      onError(`Couldn't open the instructions file: ${(e as Error).message}`)
    }
  }

  const createInstr = async () => {
    if (!workspace) return
    setMenu(false)
    try {
      await createInstructions(workspace)
    } catch (e) {
      onError(`Couldn't create ALTAIR.md: ${(e as Error).message}`)
    }
  }
  const wrap = useRef<HTMLDivElement>(null)
  const chip = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  // Is the folder still there (and still allowed)? Checked again whenever the window gets focus.
  useEffect(() => {
    setHealth('ok')
    if (!workspace) return
    let live = true
    const check = () =>
      workspaceInfo(workspace)
        .then((i) => live && setHealth(i.exists === false ? 'missing' : 'ok'))
        .catch((e) => live && e instanceof ApiError && e.status === 403 && setHealth('denied'))
    check()
    window.addEventListener('focus', check)
    return () => {
      live = false
      window.removeEventListener('focus', check)
    }
  }, [workspace])

  // Click outside closes the menu.
  useEffect(() => {
    if (!menu) return
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setMenu(false)
    }
    document.addEventListener('pointerdown', onDown)
    // Focus the first item, like a native menu.
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus())
    return () => document.removeEventListener('pointerdown', onDown)
  }, [menu])

  const pick = async () => {
    setMenu(false)
    setPicking(true)
    try {
      const picked = await pickWorkspace()
      if (picked) onChange(picked.path)
    } catch (e) {
      onError(`Couldn't open the folder picker: ${(e as Error).message}`)
    } finally {
      setPicking(false)
    }
  }

  const close = () => {
    setMenu(false)
    chip.current?.focus()
  }

  const onMenuKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Keep the app's Esc (stop the reply) out of this.
      e.preventDefault()
      e.stopPropagation()
      return close()
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
    e.preventDefault()
    const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next =
      e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }

  const warn = health !== 'ok'
  const title = !workspace
    ? 'Pick a folder the AI may read and change files in'
    : health === 'missing'
      ? `This folder no longer exists: ${workspace}`
      : health === 'denied'
        ? `Pick this folder again to use it: ${workspace}`
        : workspace

  return (
    <div className="ws-row" ref={wrap}>
      <AnimatePresence mode="popLayout" initial={false}>
        {!workspace ? (
          <motion.button
            key="pick"
            type="button"
            className="ws-chip ws-chip--empty"
            onClick={pick}
            disabled={picking}
            title={title}
            initial={{ opacity: 0, y: 6, scale: 0.9, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 6, scale: 0.9, filter: 'blur(4px)' }}
            whileHover={{ y: -1 }}
            whileTap={{ scale: 0.95 }}
            transition={spring}
          >
            <FolderPlus size={13} strokeWidth={2.2} aria-hidden />
            <span>{picking ? 'Picking…' : 'Pick a folder'}</span>
          </motion.button>
        ) : (
          <motion.button
            key="chip"
            ref={chip}
            type="button"
            className={`ws-chip ${warn ? 'ws-chip--warn' : ''} ${menu ? 'ws-chip--open' : ''}`}
            onClick={() => setMenu((m) => !m)}
            title={title}
            aria-haspopup="menu"
            aria-expanded={menu}
            aria-label={`Workspace folder: ${folderName(workspace)}${warn ? ' (unavailable)' : ''}${auto ? ', Auto mode' : ''}`}
            initial={{ opacity: 0, y: 6, scale: 0.9, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 6, scale: 0.9, filter: 'blur(4px)' }}
            whileHover={{ y: -1 }}
            whileTap={{ scale: 0.96 }}
            transition={spring}
            layout
          >
            <span className="ws-chip__icon" aria-hidden>
              {warn ? <TriangleAlert size={12.5} strokeWidth={2.4} /> : <Folder size={12.5} strokeWidth={2.4} />}
            </span>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={workspace}
                className="ws-chip__name"
                initial={{ opacity: 0, y: 8, filter: 'blur(4px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -8, filter: 'blur(4px)' }}
                transition={spring}
              >
                {folderName(workspace)}
              </motion.span>
            </AnimatePresence>
            {health === 'missing' && <span className="ws-chip__warn">missing</span>}
            {health === 'denied' && <span className="ws-chip__warn">pick again</span>}
            <AnimatePresence initial={false}>
              {auto && (
                <motion.span
                  key="auto"
                  className="ws-chip__auto"
                  initial={{ opacity: 0, scale: 0.4, width: 0 }}
                  animate={{ opacity: 1, scale: 1, width: 'auto' }}
                  exit={{ opacity: 0, scale: 0.4, width: 0 }}
                  transition={{ type: 'spring', stiffness: 600, damping: 22 }}
                >
                  <Zap size={9.5} strokeWidth={2.8} aria-hidden />
                  Auto
                </motion.span>
              )}
            </AnimatePresence>
            <motion.span className="ws-chip__chev" initial={false} animate={{ rotate: menu ? 180 : 0 }} transition={spring} aria-hidden>
              <ChevronDown size={12} />
            </motion.span>
          </motion.button>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {menu && workspace && (
          <motion.div
            ref={menuRef}
            className="ws-menu"
            role="menu"
            aria-label="Workspace folder"
            onKeyDown={onMenuKey}
            initial={{ opacity: 0, y: 8, scale: 0.94, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 6, scale: 0.96, filter: 'blur(4px)', transition: { duration: 0.14 } }}
            transition={spring}
          >
            <div className="ws-menu__path" title={workspace}>
              {workspace}
            </div>
            {health === 'missing' && <p className="ws-menu__warn">This folder no longer exists. Pick another one.</p>}
            {health === 'denied' && <p className="ws-menu__warn">Altair no longer has this folder on its list. Pick it again.</p>}

            <button type="button" role="menuitem" className="ws-menu__item" onClick={pick}>
              <FolderSync size={14} aria-hidden /> Change folder
            </button>

            {health === 'ok' &&
              (instr ? (
                <div className="ws-menu__mode ws-menu__instr" title="Altair follows this file in every reply in this folder">
                  <span className="ws-menu__label">
                    <FileText size={13} aria-hidden /> Instructions: <b>{instr.split('/').pop()}</b>
                  </span>
                  <button type="button" role="menuitem" className="ws-menu__open" onClick={openInstr}>
                    Open
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="ws-menu__item"
                  onClick={createInstr}
                  title="A file with instructions Altair follows in every reply in this folder"
                >
                  <FilePlus size={14} aria-hidden /> Create ALTAIR.md
                </button>
              ))}

            <div className="ws-menu__mode">
              <span className="ws-menu__label">File changes</span>
              <div className="ws-seg" role="radiogroup" aria-label="File changes">
                {(['ask', 'auto'] as const).map((m) => {
                  const on = (m === 'auto') === auto
                  return (
                    <button
                      key={m}
                      type="button"
                      role="menuitemradio"
                      aria-checked={on}
                      className={`ws-seg__opt ${on ? 'ws-seg__opt--on' : ''} ws-seg__opt--${m}`}
                      onClick={() => onMode(m === 'auto')}
                      title={m === 'auto' ? 'Reads, writes and edits run without asking. Commands still ask.' : 'Writes and edits show a card first.'}
                    >
                      {on && <motion.span layoutId="ws-seg-glow" className="ws-seg__glow" transition={spring} />}
                      {m === 'auto' ? <Zap size={11} aria-hidden /> : <ShieldCheck size={11} aria-hidden />}
                      <span>{m === 'auto' ? 'Auto' : 'Ask'}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            <button
              type="button"
              role="menuitem"
              className="ws-menu__item ws-menu__item--danger"
              onClick={() => {
                onChange(undefined)
                setMenu(false)
              }}
            >
              <FolderX size={14} aria-hidden /> Remove from this chat
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
