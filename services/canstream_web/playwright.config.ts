import { defineConfig, devices } from '@playwright/test'

// The mocked browser tests: the built site (vite preview) with the API and sign-in server
// answered from e2e/fixtures/ (recorded from the real stack by stack/record-fixtures.mjs), for
// the states the real stack can't easily be put in: servers down, refusals, long lists.
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4173',
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 1000 },
    // dates on the page are the viewer's; one zone keeps them the same on every machine
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run build && npm run preview',
    url: 'http://localhost:4173/config.json',
    reuseExistingServer: false,
    timeout: 120_000,
  },
})
