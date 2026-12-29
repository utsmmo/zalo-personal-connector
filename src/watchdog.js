// Keeps an eye on a zca-js listener's WebSocket: logs when it connects, drops and closes, and tells when one went
// quiet without closing (a half-open socket after a network blip or the server sleeping): Zalo then sends us nothing
// and nobody notices.

/** How often the socket is pinged. */
export const PING_EVERY_MS = 60_000
/** No pong or message for this long: the socket is dead. */
export const STALE_MS = 150_000

/**
 * Watches `listener` (a zca-js Listener: an EventEmitter with `ws`) and calls `onStale(why)` at each check that finds
 * its socket dead. The check only starts once Zalo answered a ping, so a server that never answers pings is left alone.
 * @returns {() => void} stops watching
 */
export function watch(listener, { log, onStale, now = Date.now, every = PING_EVERY_MS, stale = STALE_MS, timers = globalThis } = {}) {
  let socket = null
  let seen = 0
  let answered = false

  const alive = () => { seen = now(); answered = true }
  const onConnected = () => {
    socket = listener.ws ?? null
    seen = now()
    answered = false
    socket?.on?.('pong', alive)
    socket?.on?.('message', () => { seen = now() })
    log('connected')
  }
  const onDisconnected = (code, reason) => log(`disconnected (${code}${reason ? ` ${reason}` : ''})`)
  const onError = (error) => log(`socket error: ${error?.message ?? error?.error?.message ?? 'unknown'}`)
  const onClosed = (code) => {
    log(`closed (${code})`)
    stop()
  }

  const timer = timers.setInterval(() => {
    if (!socket || socket !== listener.ws) return
    if (answered && now() - seen > stale) return onStale(`no answer from Zalo for ${Math.round((now() - seen) / 1000)}s`)
    try {
      socket.ping?.()
    } catch (error) {
      log(`ping: ${error.message}`)
    }
  }, every)

  listener.on('connected', onConnected)
  listener.on('disconnected', onDisconnected)
  listener.on('error', onError)
  listener.on('closed', onClosed)

  function stop() {
    timers.clearInterval(timer)
    listener.off?.('connected', onConnected)
    listener.off?.('disconnected', onDisconnected)
    listener.off?.('error', onError)
    listener.off?.('closed', onClosed)
  }
  return stop
}
