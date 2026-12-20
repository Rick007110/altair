import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Sparkles, X } from 'lucide-react'
import { closeWhatsNew, compareVersions, RELEASES, showWhatsNewAfterUpdate, useWhatsNew } from '../lib/changelog'
import { Markdown } from './Markdown'
import { useCoverPreview } from '../lib/previewCover'
import './whatsnew.css'

/** The changelog: opens once after an update (new versions only) or from Settings (all of them). */
export function WhatsNew() {
  const { open, since, upcoming } = useWhatsNew()
  const [all, setAll] = useState(false)
  // The native preview sits above all HTML: hide it while this is up.
  useCoverPreview(open, 300)

  // Mounted with the chat screen: right after an update, show what changed.
  useEffect(() => {
    void showWhatsNewAfterUpdate()
  }, [])

  useEffect(() => {
    if (!open) return
    setAll(false)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeWhatsNew()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open])

  const isNew = (v: string) => since !== null && compareVersions(v, since) > 0
  const shown = upcoming ? [upcoming] : since && !all ? RELEASES.filter((r) => isNew(r.version)) : RELEASES
  const hidden = RELEASES.length - shown.length

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div className="scrim whatsnew-scrim" onClick={closeWhatsNew} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
          <motion.div
            className="whatsnew"
            role="dialog"
            aria-modal="true"
            aria-label="What's new in Altair"
            initial={{ opacity: 0, y: 24, scale: 0.96, filter: 'blur(8px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 16, scale: 0.97, filter: 'blur(6px)' }}
            transition={{ type: 'spring', stiffness: 340, damping: 30 }}
          >
            <div className="whatsnew__head">
              <h2>
                <Sparkles size={18} /> {upcoming ? `Coming in Altair ${upcoming.version}` : since ? `What's new in Altair ${RELEASES.find((r) => isNew(r.version))?.version ?? ''}` : 'Changelog'}
              </h2>
              <button className="icon-btn" onClick={closeWhatsNew} aria-label="Close" autoFocus>
                <X size={18} />
              </button>
            </div>
            <motion.div
              className="whatsnew__body"
              initial="hidden"
              animate="show"
              key={all ? 'all' : 'new'}
              variants={{ show: { transition: { staggerChildren: 0.05, delayChildren: 0.08 } } }}
            >
              {shown.map((r) => (
                <motion.section
                  key={r.version}
                  className={`whatsnew__release ${isNew(r.version) ? 'is-new' : ''}`}
                  variants={{ hidden: { opacity: 0, y: 12 }, show: { opacity: 1, y: 0, transition: { type: 'spring', stiffness: 320, damping: 30 } } }}
                >
                  <div className="whatsnew__version">
                    <b>{r.version}</b>
                    {(isNew(r.version) || r === upcoming) && <span className="whatsnew__badge">New</span>}
                    {r.date && <time>{r.date}</time>}
                  </div>
                  <Markdown text={r.body} streaming={false} visuals={false} />
                </motion.section>
              ))}
              {hidden > 0 && !upcoming && (
                <motion.button
                  type="button"
                  className="pill-btn whatsnew__more"
                  onClick={() => setAll(true)}
                  whileTap={{ scale: 0.95 }}
                  variants={{ hidden: { opacity: 0 }, show: { opacity: 1 } }}
                >
                  Earlier versions ({hidden})
                </motion.button>
              )}
            </motion.div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  )
}
