import { useEffect, useRef, useState } from 'react'

import { SignedOut } from '../auth/session'
import { type EndReason, type Live, type LiveMessage, eventReader, received } from '../lib/live'
import { ApiError, openLive } from './client'

/** connecting: nothing has come yet; live: messages are coming; lost: they stopped, or never came,
 *  and it is trying again; over: the drive ended; gone: it can't be watched any more. */
export type LiveStatus = 'connecting' | 'live' | 'lost' | 'over' | 'gone'

/** A stream this quiet is broken even if the browser hasn't noticed: the server says something every 10 s. */
const SILENCE_MS = 25_000
/** The wait before connecting again, longer after each try that brought nothing. */
const RETRY_MS = [1_000, 2_000, 5_000, 10_000]

type DriveMessage = Exclude<LiveMessage, { event: 'end' }>

/** Reads one connection to its end; returns why it ended, or null when it just stopped. */
async function follow(id: string, page: AbortSignal, onMessage: (m: DriveMessage) => void): Promise<EndReason | null> {
  const connection = new AbortController()
  const stop = () => connection.abort()
  page.addEventListener('abort', stop)
  let silence = window.setTimeout(stop, SILENCE_MS)
  try {
    const res = await openLive(id, connection.signal)
    const body = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    const read = eventReader()
    for (;;) {
      const { done, value } = await body.read()
      if (done) return null
      window.clearTimeout(silence)
      silence = window.setTimeout(stop, SILENCE_MS)
      for (const m of read(value)) {
        if (m.event === 'end') return m.reason
        onMessage(m)
      }
    }
  } finally {
    window.clearTimeout(silence)
    page.removeEventListener('abort', stop)
    stop()  // done with it, also when a message couldn't be read
  }
}

/**
 * A drive as it is recorded, kept connected while the page shows it: again after a lost connection,
 * and with a fresh sign-in when that runs out. What came before stays meanwhile. `onOver` is called
 * when the drive has ended; a page that still shows it live after that (the drive went on, or the
 * page couldn't find out) is connected again.
 */
export function useLive(id: string, onOver: () => void): { status: LiveStatus; live: Live | null } {
  const [status, setStatus] = useState<LiveStatus>('connecting')
  const [live, setLive] = useState<Live | null>(null)
  const over = useRef(onOver)
  over.current = onOver

  useEffect(() => {
    const page = new AbortController()
    let held: Live | null = null
    let tries = 0
    setStatus('connecting')
    setLive(null)
    const onMessage = (m: DriveMessage) => {
      held = received(held, m, Date.now())
      tries = 0
      setLive(held)
      setStatus('live')
    }
    const watch = async () => {
      for (;;) {
        let end: EndReason | null = null
        try {
          end = await follow(id, page.signal, onMessage)
        } catch (e) {
          if (e instanceof SignedOut) return  // on the way to the sign-in page
          if (e instanceof ApiError && e.status === 404) end = 'gone'
          // anything else is a lost connection: the server away, the network down, a message cut off
        }
        if (page.signal.aborted) return
        if (end === 'gone') {
          setLive(null)
          setStatus('gone')
          return
        }
        if (end === 'over') {
          setStatus('over')
          over.current()
        } else if (end === null) {
          setStatus('lost')
        }
        await wait(RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)], page.signal)
        if (page.signal.aborted) return
      }
    }
    void watch()
    return () => page.abort()
  }, [id])

  return { status, live }
}

/** Waits, or returns early once `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = window.setTimeout(done, ms)
    signal.addEventListener('abort', done)
    function done() {
      window.clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}
