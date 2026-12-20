import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { KeyRound } from 'lucide-react'
import { clearSearchKey, openExternal, searchKeyStatus, setSearchKey } from '../lib/api'
import { KeyField } from './KeyField'
import './context.css'

const BRAVE_KEYS = 'https://api-dashboard.search.brave.com/app/keys'

/** The optional Brave Search API key for web_search (kept in Credential Manager, never shown). */
export function SearchKeyRow() {
  /** null until the backend has said. */
  const [has, setHas] = useState<boolean | null>(null)
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    let live = true
    searchKeyStatus().then(
      (v) => live && setHas(v),
      () => live && setHas(false),
    )
    return () => {
      live = false
    }
  }, [])

  const remove = async () => {
    await clearSearchKey().catch(() => {})
    setHas(false)
  }

  return (
    <motion.div className="search-key" layout transition={{ type: 'spring', stiffness: 380, damping: 32 }}>
      <div className="search-key__head">
        <KeyRound size={13} aria-hidden />
        <span className="search-key__name">Brave Search key</span>
        <span className={`search-key__state ${has ? 'search-key__state--on' : ''}`}>{has === null ? '' : has ? 'Connected' : 'Optional'}</span>
        {has ? (
          <button type="button" className="pill-btn" onClick={remove}>
            Remove
          </button>
        ) : (
          has === false &&
          !editing && (
            <button type="button" className="pill-btn" onClick={() => setEditing(true)}>
              Add key
            </button>
          )
        )}
      </div>
      <p className="field-help">
        {has ? (
          'Web searches go to Brave Search with your key.'
        ) : (
          <>
            Without a key, web searches go to DuckDuckGo. A free key from{' '}
            <a
              href={BRAVE_KEYS}
              onClick={(e) => {
                e.preventDefault()
                void openExternal(BRAVE_KEYS)
              }}
            >
              Brave Search
            </a>{' '}
            gives steadier results.
          </>
        )}
      </p>
      <AnimatePresence initial={false}>
        {editing && !has && (
          <motion.div key="field" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
            <KeyField
              provider="brave"
              name="Brave Search"
              placeholder="BSA…"
              compact
              autoFocus
              save={setSearchKey}
              onSaved={() => {
                setHas(true)
                setEditing(false)
              }}
              onCancel={() => setEditing(false)}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
