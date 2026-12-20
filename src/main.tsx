import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/bricolage-grotesque'
import '@fontsource-variable/manrope'
import '@fontsource-variable/jetbrains-mono'
import './styles.css'
import App from './App'
import { IS_APP } from './lib/api'
import { startUpdateChecks } from './lib/updates'

// Let the Windows 11 Mica backdrop show through.
if (IS_APP) {
  document.documentElement.classList.add('is-app')
  // Look for new versions from the start, whatever screen is showing.
  startUpdateChecks()
}

/** Altair is a Windows app; the Vite dev server only exists to feed its window. */
function NotInApp() {
  return (
    <div className="not-in-app">
      <h1>Altair is a Windows app</h1>
      <p>
        Open it from the Start menu, or run <code>npm run app:dev</code> while developing.
      </p>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<StrictMode>{IS_APP ? <App /> : <NotInApp />}</StrictMode>)
