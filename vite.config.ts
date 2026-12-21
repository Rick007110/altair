import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Only feeds the Tauri window (`npm run app:dev`); Altair has no web version.
export default defineConfig({
  plugins: [react()],
  // ALTAIR_PORT: a second checkout runs its own test app beside this one.
  server: { port: Number(process.env.ALTAIR_PORT) || 5199, strictPort: true },
  clearScreen: false,
})
