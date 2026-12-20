import { AnimatePresence, motion } from 'motion/react'
import { Download, X } from 'lucide-react'
import { dismissUpdate, installUpdate, useUpdates } from '../lib/updates'
import { openUpcoming } from '../lib/changelog'
import { Orb } from './Orb'

/** "A new Altair is here": slides in when a release is out, shows the download, then restarts. */
export function UpdateCard() {
  const { state, version, dismissed } = useUpdates()

  const busy = state.kind === 'downloading' || state.kind === 'installing'
  const show = (state.kind === 'available' && dismissed !== state.version) || busy
  const next = 'version' in state ? state.version : ''
  const progress = state.kind === 'downloading' ? state.progress : state.kind === 'installing' ? 1 : null

  return (
    <AnimatePresence>
      {show && (
        <motion.div
          className="update-card"
          role="status"
          initial={{ opacity: 0, y: -24, scale: 0.94, filter: 'blur(8px)' }}
          animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
          exit={{ opacity: 0, y: -16, scale: 0.96, filter: 'blur(6px)' }}
          transition={{ type: 'spring', stiffness: 360, damping: 28 }}
        >
          <Orb size={30} state={busy ? 'thinking' : 'idle'} />
          <div className="update-card__text">
            <b>{state.kind === 'installing' ? 'Installing…' : `Altair ${next} is here`}</b>
            <span>
              {state.kind === 'downloading'
                ? progress === null
                  ? 'Downloading…'
                  : `Downloading… ${Math.round(progress * 100)}%`
                : state.kind === 'installing'
                  ? 'Altair restarts in a moment.'
                  : `You have ${version || 'an older version'}. Your chats and keys stay.`}
            </span>
            {state.kind === 'available' && state.notes?.includes("## What's new") && (
              <button type="button" className="update-card__notes" onClick={() => openUpcoming(state.version, state.notes)}>
                What's new?
              </button>
            )}
            {busy && (
              <span className="update-card__bar">
                <motion.i
                  initial={{ scaleX: 0 }}
                  animate={{ scaleX: progress ?? 0.35 }}
                  transition={{ type: 'spring', stiffness: 120, damping: 24 }}
                  className={progress === null ? 'is-unknown' : ''}
                />
              </span>
            )}
          </div>
          {!busy && (
            <>
              <motion.button type="button" className="update-card__go" onClick={() => void installUpdate()} whileTap={{ scale: 0.95 }}>
                <Download size={14} /> Update
              </motion.button>
              <button type="button" className="update-card__close" onClick={dismissUpdate} aria-label="Later" title="Later">
                <X size={14} />
              </button>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  )
}
