import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, animate, motion } from 'motion/react'
import { Check, Copy } from 'lucide-react'

/** Copy-to-clipboard button whose icon pops into a check mark. */
export function CopyButton({ text, label = 'Copy', className = 'icon-btn' }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number>(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1600)
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <button type="button" className={className} onClick={copy} aria-label={copied ? 'Copied' : label} title={copied ? 'Copied!' : label}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={copied ? 'y' : 'n'}
          className="icon-swap"
          initial={{ scale: 0.3, opacity: 0, rotate: -45 }}
          animate={{ scale: 1, opacity: 1, rotate: 0 }}
          exit={{ scale: 0.3, opacity: 0, rotate: 45 }}
          transition={{ type: 'spring', stiffness: 500, damping: 25 }}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </motion.span>
      </AnimatePresence>
    </button>
  )
}

/** Animates a number from 0 to `value` once. */
export function CountUp({ value, decimals = 0 }: { value: number; decimals?: number }) {
  const [shown, setShown] = useState(0)
  useEffect(() => {
    const controls = animate(0, value, {
      duration: 1.1,
      ease: [0.16, 1, 0.3, 1],
      onUpdate: (v) => setShown(v),
    })
    return () => controls.stop()
  }, [value])
  return <>{shown.toFixed(decimals)}</>
}

/** Text that types itself out whenever it changes. */
export function TypeText({ text }: { text: string }) {
  const [shown, setShown] = useState(text)
  const prev = useRef(text)
  useEffect(() => {
    if (prev.current === text) return
    prev.current = text
    let i = 0
    setShown('')
    const id = window.setInterval(() => {
      i++
      setShown(text.slice(0, i))
      if (i >= text.length) window.clearInterval(id)
    }, 28)
    return () => window.clearInterval(id)
  }, [text])
  return <>{shown}</>
}
