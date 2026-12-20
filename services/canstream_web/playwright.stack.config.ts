import { defineConfig, devices } from '@playwright/test'

// The real-stack browser tests: the site image behind the stack's front, the real registry and
// drive-summary, and the fake sign-in server. Start it first: stack/stack.sh up. The tests change
// the stack (sign-outs, a delete), so they run one at a time, in file order.
export default defineConfig({
  testDir: 'stack/tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  timeout: 90_000,
  use: {
    baseURL: 'http://localhost:8088',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 1000 },
    trace: 'retain-on-failure',
  },
})
