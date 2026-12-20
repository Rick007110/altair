import { useState } from 'react'
import { AnimatePresence, motion, useAnimate } from 'motion/react'
import { ArrowRight, KeyRound, LoaderCircle } from 'lucide-react'
import { setKey } from '../lib/api'

interface Props {
  provider: string
  /** Display name, used in the label. */
  name: string
  placeholder?: string
  initialError?: string
  autoFocus?: boolean
  /** Smaller variant for the Settings cards. */
  compact?: boolean
  onSaved: () => void
  onCancel?: () => void
  /** Stores the key another way than as a provider key (the Brave Search key). */
  save?: (key: string) => Promise<void>
}

/** Password field + Connect button. The backend checks the key with the provider before storing it. */
export function KeyField({ provider, name, placeholder = 'API key', initialError = '', autoFocus, compact, onSaved, onCancel, save }: Props) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(initialError)
  const [scope, animate] = useAnimate<HTMLFormElement>()

  const submit = async () => {
    if (!value.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await (save ? save(value.trim()) : setKey(value.trim(), provider))
      setValue('')
      setBusy(false)
      onSaved()
    } catch (e) {
      setError((e as Error).message || `${name} didn't accept this key.`)
      setBusy(false)
      animate(scope.current, { x: [0, -10, 9, -6, 4, 0] }, { duration: 0.4 })
    }
  }

  return (
    <div className={compact ? 'key-field key-field--compact' : 'key-field'}>
      <form
        ref={scope}
        className="key-form"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <label className="key-input">
          <KeyRound size={compact ? 14 : 16} />
          <input
            type="password"
            autoFocus={autoFocus}
            spellCheck={false}
            autoComplete="off"
            placeholder={placeholder}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && onCancel) {
                e.stopPropagation()
                onCancel()
              }
            }}
            aria-label={`${name} API key`}
            aria-invalid={Boolean(error)}
          />
        </label>
        <motion.button className="key-submit" type="submit" disabled={!value.trim() || busy} whileTap={{ scale: 0.95 }}>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={busy ? 'busy' : 'idle'}
              className="key-submit__inner"
              initial={{ y: 12, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: -12, opacity: 0 }}
            >
              {busy ? (
                <>
                  <LoaderCircle size={compact ? 14 : 16} className="spin" /> Checking
                </>
              ) : (
                <>
                  Connect <ArrowRight size={compact ? 14 : 16} />
                </>
              )}
            </motion.span>
          </AnimatePresence>
        </motion.button>
      </form>
      <AnimatePresence>
        {error && (
          <motion.p className="key-error" role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}>
            {error}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}
