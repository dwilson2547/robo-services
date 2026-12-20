/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// `npm run dev` talks to the local test stack (stack/stack.sh up): the API through its front
// nginx, sign-in through its fake sign-in server, both on localhost.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/api': 'http://localhost:8088' },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
