import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, './src') },
  },
  build: {
    rollupOptions: {
      output: {
        // Stable vendor chunks cache across releases; page code is split by route in App.jsx.
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          query: ['@tanstack/react-query'],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      // Keep the browser's Host so the backend's same-origin CSRF check sees a matching Origin.
      '/api': { target: 'http://localhost:3001', changeOrigin: false },
      '/thumbnails': { target: 'http://localhost:3001', changeOrigin: false },
    },
  },
})
