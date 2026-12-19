import { useEffect, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'

/** Minimize / maximize / close for the frameless desktop window. */
export function WindowControls() {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    const win = getCurrentWindow()
    const sync = () => void win.isMaximized().then(setMaximized).catch(() => {})
    sync()
    const unlisten = win.onResized(sync)
    return () => void unlisten.then((off) => off())
  }, [])

  const win = () => getCurrentWindow()

  return (
    <div className="winctl" role="group" aria-label="Window">
      <button className="winctl__btn" onClick={() => void win().minimize()} aria-label="Minimize" title="Minimize">
        <svg viewBox="0 0 10 10" aria-hidden>
          <path d="M1 5.5h8" />
        </svg>
      </button>
      <button
        className="winctl__btn"
        onClick={() => void win().toggleMaximize()}
        aria-label={maximized ? 'Restore' : 'Maximize'}
        title={maximized ? 'Restore' : 'Maximize'}
      >
        {maximized ? (
          <svg viewBox="0 0 10 10" aria-hidden>
            <rect x="1" y="3" width="6" height="6" rx="1.2" />
            <path d="M3 3V2.2C3 1.5 3.5 1 4.2 1h3.6C8.5 1 9 1.5 9 2.2v3.6C9 6.5 8.5 7 7.8 7H7" />
          </svg>
        ) : (
          <svg viewBox="0 0 10 10" aria-hidden>
            <rect x="1.2" y="1.2" width="7.6" height="7.6" rx="1.6" />
          </svg>
        )}
      </button>
      <button className="winctl__btn winctl__btn--close" onClick={() => void win().close()} aria-label="Close" title="Close">
        <svg viewBox="0 0 10 10" aria-hidden>
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" />
        </svg>
      </button>
    </div>
  )
}
