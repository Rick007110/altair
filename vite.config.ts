import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Only feeds the Tauri window (`npm run app:dev`); Altair has no web version.
export default defineConfig({
  plugins: [react()],
  server: { port: 5199, strictPort: true },
  clearScreen: false,
})
