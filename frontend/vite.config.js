import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In dev, the React app runs on Vite (5173) and forwards API calls to the
// backend (4000), so the code can always use relative URLs like /api/...
// In production both are served by the backend from one origin.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // The SAME validation file the backend uses, for live hints in the form.
      // The backend re-runs it on every save; the browser's result is advisory.
      '@po-checks': path.resolve(import.meta.dirname, '../backend/src/validation/poChecks.js'),
    },
  },
  server: {
    fs: { allow: ['..'] }, // let the dev server read ../backend/src/validation
    proxy: {
      '/api': 'http://localhost:4000',
      '/health': 'http://localhost:4000',
    },
  },
})
