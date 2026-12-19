import { useState, type CSSProperties } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ExternalLink, KeyRound, Server } from 'lucide-react'
import { openExternal } from '../lib/api'
import { CLOUD_PROVIDERS, bareUrl, providerMeta, type ProviderMeta } from '../lib/providers'
import type { ProviderProblem } from '../lib/types'
import { KeyField } from './KeyField'
import { Orb } from './Orb'

interface Props {
  reason: 'nokey' | 'badkey'
  /** Desktop app: the user pastes the key here and it goes to Windows Credential Manager. */
  /** Why the saved keys failed (for `badkey`). */
  problems: ProviderProblem[]
  onSaved: () => void
}

export function SetupScreen({ reason, problems, onSaved }: Props) {
  // Rejected key: start on that provider. Otherwise Groq (free and fast).
  const rejected = problems.find((p) => p.status === 401 || p.status === 403)?.provider
  const [picked, setPicked] = useState(() => (rejected && CLOUD_PROVIDERS.some((p) => p.id === rejected) ? rejected : 'groq'))
  const meta = providerMeta(picked)
  const bad = reason === 'badkey' && picked === rejected

  return (
    <div className="setup">
      <motion.div
        className="setup__card"
        initial={{ opacity: 0, y: 30, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: 'spring', stiffness: 200, damping: 22 }}
      >
        <div className="setup__orb">
          <Orb size={64} state="thinking" />
        </div>

        <AnimatePresence mode="wait" initial={false}>
          <motion.h1
            key={`${picked}-${bad}`}
            initial={{ opacity: 0, y: 8, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -8, filter: 'blur(4px)' }}
            transition={{ duration: 0.18 }}
          >
            {bad ? "That key doesn't work" : `Connect to ${meta.name}`}
          </motion.h1>
        </AnimatePresence>

        <ProviderChips value={picked} onChange={setPicked} />

        <KeyForm key={picked} meta={meta} bad={bad} onSaved={onSaved} />

        <motion.p className="setup__local" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.5 }}>
          <Server size={14} />
          <span>Running LM Studio or Ollama? Start its server and this screen continues by itself.</span>
        </motion.p>
      </motion.div>
    </div>
  )
}

/** Animated segmented control: the highlight slides to the picked provider. */
function ProviderChips({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  return (
    <div className="chips" role="radiogroup" aria-label="Provider">
      {CLOUD_PROVIDERS.map((p, i) => {
        const on = p.id === value
        return (
          <motion.button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={on}
            className={`chip ${on ? 'chip--on' : ''}`}
            style={{ '--dot': p.color } as CSSProperties}
            onClick={() => onChange(p.id)}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.15 + i * 0.05, type: 'spring', stiffness: 420, damping: 26 }}
            whileTap={{ scale: 0.94 }}
          >
            {on && <motion.span layoutId="chip-hl" className="chip__hl" transition={{ type: 'spring', stiffness: 500, damping: 34 }} />}
            <span className="prov-dot" />
            <span className="chip__label">{p.short ?? p.name}</span>
          </motion.button>
        )
      })}
    </div>
  )
}

function KeyLink({ meta }: { meta: ProviderMeta }) {
  if (!meta.keyUrl) return null
  return (
    <p className="setup__fine">
      No key yet? Create one at{' '}
      <button type="button" className="link-btn" onClick={() => void openExternal(meta.keyUrl!)}>
        {bareUrl(meta.keyUrl)} <ExternalLink size={12} />
      </button>
    </p>
  )
}

function KeyForm({ meta, bad, onSaved }: { meta: ProviderMeta; bad: boolean; onSaved: () => void }) {
  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }}>
      <p>Paste your {meta.name} API key. It's checked with {meta.name} and then stored in Windows Credential Manager, never in a file.</p>
      <KeyField
        provider={meta.id}
        name={meta.name}
        placeholder={meta.keyPlaceholder}
        initialError={bad ? `${meta.name} rejected the saved key. Paste a new one.` : ''}
        autoFocus
        onSaved={onSaved}
      />
      <KeyLink meta={meta} />
    </motion.div>
  )
}

