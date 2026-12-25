import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// In dev, the React app runs on Vite (5173) and forwards API calls to the
// backend (4000), so the code can always use relative URLs like /api/...
// In production both are served by the backend from one origin.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://localhost:4000',
      '/health': 'http://localhost:4000',
    },
  },
})
