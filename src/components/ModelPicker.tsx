import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronDown, Cpu, Eye, Search, TriangleAlert } from 'lucide-react'
import type { ModelInfo, ProviderProblem, ProviderState } from '../lib/types'
import { prettyModel } from '../lib/storage'
import { useCoverPreview } from '../lib/previewCover'
import { providerMeta, providerOf, providerOrder, isLocalKeyMissing } from '../lib/providers'

interface Props {
  models: ModelInfo[]
  providers: ProviderState[]
  problems: ProviderProblem[]
  value: string
  onChange: (id: string) => void
}

function ctx(n?: number) {
  if (!n) return ''
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n)
}

interface Group {
  id: string
  name: string
  color: string
  items: { model: ModelInfo; index: number }[]
}

export function ModelPicker({ models, providers, problems, value, onChange }: Props) {
  const [open, setOpen] = useState(false)
  // The list can reach over the preview panel when the chat column is narrow.
  useCoverPreview(open, 180)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const root = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const byKeyboard = useRef(false)

  // The user's own name for `custom`, the registry's for the rest.
  const nameOf = (id: string) => providers.find((p) => p.id === id)?.name || providerMeta(id).name

  /** Registry order, then the backend's order within a provider. */
  const sorted = useMemo(
    () => models.map((m, i) => ({ m, i })).sort((a, b) => providerOrder(a.m.provider) - providerOrder(b.m.provider) || a.i - b.i).map((x) => x.m),
    [models],
  )

  const filtered = useMemo(() => {
    const q = query.toLowerCase().trim()
    if (!q) return sorted
    return sorted.filter(
      (m) => m.id.toLowerCase().includes(q) || prettyModel(m.id).toLowerCase().includes(q) || m.owner?.toLowerCase().includes(q) || nameOf(m.provider).toLowerCase().includes(q),
    )
  }, [sorted, query, providers]) // eslint-disable-line react-hooks/exhaustive-deps

  // One flat list for the keyboard, drawn as groups.
  const groups = useMemo(() => {
    const out: Group[] = []
    filtered.forEach((model, index) => {
      let g = out[out.length - 1]
      if (!g || g.id !== model.provider) {
        g = { id: model.provider, name: nameOf(model.provider), color: providerMeta(model.provider).color, items: [] }
        out.push(g)
      }
      g.items.push({ model, index })
    })
    return out
  }, [filtered, providers]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return
    setQuery('')
    setCursor(Math.max(0, sorted.findIndex((m) => m.id === value)))
    const t = window.setTimeout(() => {
      input.current?.focus()
      list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'center' })
    }, 30)
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', onDown)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('pointerdown', onDown)
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => setCursor(0), [query])

  // Keep the keyboard cursor in view (the sticky group header has scroll-margin room).
  useEffect(() => {
    if (!open || !byKeyboard.current) return
    byKeyboard.current = false
    list.current?.querySelector(`[data-index="${cursor}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [cursor, open])

  const pick = (id: string) => {
    onChange(id)
    setOpen(false)
  }

  const onKey = (e: KeyboardEvent) => {
    if (!open) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setOpen(true)
      }
      return
    }
    if (e.key === 'Escape') {
      e.stopPropagation()
      setOpen(false)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      byKeyboard.current = true
      setCursor((c) => Math.min(c + 1, filtered.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      byKeyboard.current = true
      setCursor((c) => Math.max(c - 1, 0))
    } else if (e.key === 'Enter' && filtered[cursor]) {
      e.preventDefault()
      pick(filtered[cursor].id)
    }
  }

  const currentProvider = value ? providerOf(value) : ''
  const currentColor = currentProvider ? providerMeta(currentProvider).color : undefined

  return (
    <div className="picker" ref={root} onKeyDown={onKey}>
      <motion.button
        className="picker__btn"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={value ? `${nameOf(currentProvider)} · ${prettyModel(value)}` : undefined}
        whileTap={{ scale: 0.97 }}
      >
        <span className="picker__icon-wrap">
          <Cpu size={15} className="picker__icon" />
          <AnimatePresence initial={false}>
            {currentColor && (
              <motion.span
                key={currentProvider}
                className="picker__btn-dot"
                style={{ '--dot': currentColor } as CSSProperties}
                initial={{ scale: 0 }}
                animate={{ scale: 1 }}
                exit={{ scale: 0 }}
                transition={{ type: 'spring', stiffness: 600, damping: 20 }}
              />
            )}
          </AnimatePresence>
        </span>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={value}
            className="picker__name"
            initial={{ y: 10, opacity: 0, filter: 'blur(4px)' }}
            animate={{ y: 0, opacity: 1, filter: 'blur(0px)' }}
            exit={{ y: -10, opacity: 0, filter: 'blur(4px)' }}
            transition={{ duration: 0.2 }}
          >
            {value ? prettyModel(value) : models.length ? 'Pick a model' : 'Loading models…'}
          </motion.span>
        </AnimatePresence>
        <motion.span animate={{ rotate: open ? 180 : 0 }} transition={{ type: 'spring', stiffness: 400, damping: 25 }}>
          <ChevronDown size={15} />
        </motion.span>
      </motion.button>

      <AnimatePresence>
        {open && (
          <motion.div
            className="picker__pop"
            initial={{ opacity: 0, scale: 0.92, y: -8, filter: 'blur(6px)' }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.95, y: -6, filter: 'blur(4px)', transition: { duration: 0.15 } }}
            transition={{ type: 'spring', stiffness: 420, damping: 30 }}
          >
            <label className="picker__search">
              <Search size={15} />
              <input ref={input} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search models…" aria-label="Search models" />
            </label>
            <div className="picker__list" ref={list} role="listbox" aria-label="Models">
              {filtered.length === 0 && <div className="picker__empty">{models.length ? `Nothing found for “${query}”` : 'No models yet'}</div>}
              {groups.map((g, gi) => (
                <div key={g.id} role="group" aria-label={g.name} className="picker__group">
                  <motion.div
                    className="picker__group-head"
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: gi * 0.06, type: 'spring', stiffness: 500, damping: 32 }}
                  >
                    <motion.span
                      className="prov-dot"
                      style={{ '--dot': g.color } as CSSProperties}
                      initial={{ scale: 0 }}
                      animate={{ scale: 1 }}
                      transition={{ delay: gi * 0.06 + 0.05, type: 'spring', stiffness: 600, damping: 18 }}
                    />
                    <span className="picker__group-name">{g.name}</span>
                    <span className="picker__group-count">{g.items.length}</span>
                  </motion.div>
                  {g.items.map(({ model: m, index: i }, k) => (
                    <motion.div
                      key={m.id}
                      role="option"
                      data-index={i}
                      aria-selected={m.id === value}
                      className={`picker__item ${i === cursor ? 'picker__item--cursor' : ''}`}
                      onClick={() => pick(m.id)}
                      onMouseEnter={() => setCursor(i)}
                      initial={{ opacity: 0, x: -8 }}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: Math.min(gi * 0.06 + k * 0.018, 0.4) }}
                    >
                      {i === cursor && <motion.span layoutId="picker-cursor" className="picker__hl" transition={{ type: 'spring', stiffness: 600, damping: 40 }} />}
                      <span className="picker__item-title">
                        <span className="picker__item-name">{prettyModel(m.id)}</span>
                        {m.vision && (
                          <span className="picker__eye" title="Can see images" aria-label="Can see images">
                            <Eye size={12.5} strokeWidth={2.3} />
                          </span>
                        )}
                      </span>
                      <span className="picker__item-meta">
                        {m.owner}
                        {m.context ? ` · ${ctx(m.context)}` : ''}
                      </span>
                      {m.id === value && <Check size={15} className="picker__check" />}
                    </motion.div>
                  ))}
                </div>
              ))}
            </div>
            {problems.length > 0 && (
              <motion.div className="picker__problems" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }}>
                {problems.map((p) => {
                  const text = isLocalKeyMissing(p.provider, p.status)
                    ? `${nameOf(p.provider)} is running but needs its API key (Settings → Providers)`
                    : `${nameOf(p.provider)}: ${p.message}`
                  return (
                    <p key={p.provider} className="picker__problem" title={text}>
                      <TriangleAlert size={13} />
                      <span>{text}</span>
                    </p>
                  )
                })}
              </motion.div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
