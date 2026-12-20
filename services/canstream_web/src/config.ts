// The sign-in server's addresses, from /config.json: the image's nginx writes it from its
// environment (nginx/default.conf.template), so one image serves prod and the test stack.

export interface Config {
  authorizeUrl: string
  tokenUrl: string
  revokeUrl: string
  clientId: string
}

let loaded: Config | null = null

export async function loadConfig(): Promise<Config> {
  const res = await fetch('/config.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`/config.json answered ${res.status}`)
  const c = (await res.json()) as Partial<Config>
  if (!c.authorizeUrl || !c.tokenUrl || !c.revokeUrl || !c.clientId) throw new Error('/config.json is incomplete')
  loaded = c as Config
  return loaded
}

export function config(): Config {
  if (!loaded) throw new Error('config not loaded')
  return loaded
}
