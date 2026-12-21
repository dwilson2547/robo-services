// The stack's two people, the driver and the other user, each in their own browser.
import { type APIRequestContext, type Browser, type Page, expect } from '@playwright/test'

import { blankTiles } from '../../e2e/support'

/** The fake sign-in server, with its test controls. */
export const OIDC = 'http://localhost:9400'

/** Who the next sign-in is. */
export const asUser = (request: APIRequestContext, name: 'driver' | 'other') => request.post(`${OIDC}/control/user`, { form: { name } })

/** A second browser signed in as the other user; the next sign-in is the driver's again. */
export async function otherBrowser(browser: Browser, request: APIRequestContext): Promise<Page> {
  await asUser(request, 'other')
  const page = await (await browser.newContext()).newPage()
  await blankTiles(page)
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Other Driver' })).toBeVisible()
  await asUser(request, 'driver')
  return page
}

/** Metres between two nearby points: good to centimetres over the few hundred metres checked here. */
export function metres([lat1, lon1]: [number, number], [lat2, lon2]: [number, number]): number {
  const perDeg = 111_195
  return Math.hypot((lat2 - lat1) * perDeg, (lon2 - lon1) * perDeg * Math.cos((lat1 * Math.PI) / 180))
}

/** The driver's privacy zone (stack/seed/seed.py), round where stack-a starts. */
export const HOME = { at: [10, 20] as [number, number], reach: 200 }
