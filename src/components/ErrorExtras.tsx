import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Download, LoaderCircle, RotateCcw } from 'lucide-react'
import type { Msg } from '../lib/types'
import { loadLocalModel } from '../lib/api'
import { providerOf, splitModelId } from '../lib/providers'
import './context.css'

/** Servers that load a model when asked (the fix button for "no model loaded"). */
const LOADS_ON_REQUEST = ['lmstudio', 'ollama']

/**
 * The error card's lower half: the server's own words behind a "Details" toggle (when the
 * message rewords them), a "Load model" fix for LM Studio and Ollama, and "Try again".
 */
export function ErrorExtras({ msg, onRegenerate }: { msg: Msg; onRegenerate?: () => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loadError, setLoadError] = useState('')
  const model = msg.model
  const canLoad = Boolean(onRegenerate && model && msg.errorCode === 'not_loaded' && LOADS_ON_REQUEST.includes(providerOf(model)))

  const load = async () => {
    if (!model || busy) return
    setBusy(true)
    setLoadError('')
    try {
      await loadLocalModel(model)
      onRegenerate?.()
    } catch (e) {
      setLoadError((e as Error).message || "The model couldn't be loaded.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {msg.errorDetail && (
        <div className="err-details">
          <button type="button" className="err-details__toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            Details
            <motion.span animate={{ rotate: open ? 180 : 0 }} transition={{ type: 'spring', stiffness: 500, damping: 30 }} aria-hidden>
              <ChevronDown size={13} />
            </motion.span>
          </button>
          <AnimatePresence initial={false}>
            {open && (
              <motion.pre
                key="raw"
                className="err-details__raw"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              >
                {msg.errorDetail}
              </motion.pre>
            )}
          </AnimatePresence>
        </div>
      )}
      {(canLoad || onRegenerate) && (
        <div className="err-actions">
          {canLoad && (
            <button type="button" className="pill-btn pill-btn--on" onClick={load} disabled={busy}>
              {busy ? <LoaderCircle size={14} className="spin" /> : <Download size={14} />}
              {busy ? 'Loading…' : `Load ${splitModelId(model!).model}`}
            </button>
          )}
          {onRegenerate && (
            <button type="button" className="pill-btn" onClick={onRegenerate} disabled={busy}>
              <RotateCcw size={14} /> Try again
            </button>
          )}
        </div>
      )}
      {loadError && <span className="err-load">{loadError}</span>}
    </>
  )
}
