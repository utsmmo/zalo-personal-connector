// The account's connection to Zalo: one zca-js Listener at a time, replaced without a moment in between. The new one
// opens and gets its key while the old one still receives; only then does the old one close, and it keeps its key
// until it is gone, so what arrives on it meanwhile is still read. Closing first lost every message sent in that gap.

import { watch } from './watchdog.js'

const MANUAL_CLOSURE = 1000
const ABNORMAL_CLOSURE = 1006
const KICKED = 3003
/** A new connection not ready by then is given up. */
const READY_MS = 20_000
/** The old connection still receives this long next to the new one. */
const OVERLAP_MS = 3_000

export function connection(api, { readyMs = READY_MS, overlapMs = OVERLAP_MS } = {}) {
  /** `[event, callback]` of everything asked for with `on`, for the next listeners too. */
  const subscriptions = []
  const connected = []
  const closed = []
  let log = null
  let unwatch = () => {}
  /** Gives up the connection being opened. */
  let cancel = null
  let holds = 0
  let stopped = false

  // zca-js emits a frame it cannot read as 'error': with no handler, Node ends the process.
  api.listener.on?.('error', () => {})
  const onConnected = () => connected.forEach((cb) => cb())
  const onClosed = (code) => {
    if (stopped) return
    // 1000 means we closed it; from Zalo's side it is a lost connection like any other.
    closed.forEach((cb) => cb(!code || code === MANUAL_CLOSURE ? ABNORMAL_CLOSURE : code))
  }
  const watching = (listener) => (log ? watch(listener, { log, onStale: replace }) : () => {})

  /** Opens a new connection next to the present one, then closes that one. */
  function replace(why) {
    if (stopped || cancel || holds) return
    const old = api.listener
    log?.(`${why}: opening a new connection`)
    const fresh = new old.constructor(old.ctx, old.urls)
    const freshWatch = watching(fresh)
    fresh.on('error', () => {})
    for (const [event, cb] of subscriptions) fresh.on(event, cb)

    // Zalo closes the old one for the new one: it must not reconnect on its own then, nor count as lost.
    let lost
    const onOldClosed = (code) => { lost = code ?? ABNORMAL_CLOSURE }
    old.canRetry = () => false
    old.start = () => {}
    old.off('closed', onClosed)
    old.on('closed', onOldClosed)

    const settle = () => {
      clearTimeout(timer)
      cancel = null
      fresh.off('cipher_key', ready)
      fresh.off('closed', fail)
      old.off('closed', onOldClosed)
    }
    const ready = () => {
      settle()
      unwatch()
      unwatch = freshWatch
      old.off('connected', onConnected)
      api.listener = fresh
      fresh.on('connected', onConnected)
      fresh.on('closed', onClosed)
      // Not `old.stop()`: that forgets the key at once, and frames still on their way could not be read.
      setTimeout(() => old.ws?.close(MANUAL_CLOSURE), overlapMs).unref?.()
      onConnected()
    }
    const fail = (code) => {
      settle()
      freshWatch()
      fresh.canRetry = () => false
      fresh.start = () => {}
      fresh.ws?.close(MANUAL_CLOSURE)
      delete old.canRetry
      delete old.start
      old.on('closed', onClosed)
      if (stopped) return
      if (lost === undefined && old.ws) return log?.('the new connection failed: keeping the old one')
      onClosed(code === KICKED ? code : lost)
    }
    const timer = setTimeout(fail, readyMs)
    timer.unref?.()
    cancel = fail
    fresh.once('cipher_key', ready)
    fresh.once('closed', fail)
    try {
      fresh.start({ retryOnClose: true })
    } catch (error) {
      log?.(`new connection: ${error.message}`)
      fail()
    }
  }

  return {
    on(event, cb) {
      subscriptions.push([event, cb])
      api.listener.on(event, cb)
    },
    onConnected: (cb) => { connected.push(cb) },
    onClosed: (cb) => { closed.push(cb) },
    start() {
      api.listener.on('connected', onConnected)
      api.listener.on('closed', onClosed)
      api.listener.start({ retryOnClose: true })
    },
    watch(logger) {
      unwatch()
      log = logger
      unwatch = watching(api.listener)
    },
    replace,
    /** Runs `work` on the present connection, which is not replaced meanwhile. */
    async hold(work) {
      holds++
      try {
        return await work()
      } finally {
        holds--
      }
    },
    stop() {
      stopped = true
      unwatch()
      cancel?.()
      api.listener.stop()
    },
  }
}
