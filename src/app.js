// Zalo personal connector: holds one zca-js session per channel account, in memory only.
//
// hub → here (Bearer CONNECTOR_TOKEN):
//   POST   /accounts/:id/login  { proxy }                       start a QR login
//   DELETE /accounts/:id                                        log out, forget the session
//   POST   /send  { message_id, channel_id, thread_id, text, attachments, quote }  send a reply (to the message `quote`)
//   POST   /recall  { channel_id, thread_id, msg_id, cli_msg_id }  take back a reply we sent
//   POST   /react  { channel_id, thread_id, msg_id, cli_msg_id, emoji }  react to a message ('' takes it back)
//   POST   /seen  { channel_id, thread_id }                     staff read the chat: the customer sees "Đã xem"
//   POST   /typing  { channel_id, thread_id }                   staff are writing: the customer sees "typing…"
//   POST   /accounts/:id/sync  { from_ms }                      send 1:1 chat history since then to the hub, in batches
//                                                               (the phone must be online and confirm)
//   POST   /accounts/:id/actions/:name  { ... }                 find { phone }, friends, add_friend { user_id, message, alias } (skipped for friends),
//                                                               accept_friend { user_id }, remove_friend { user_id },
//                                                               friend_status { user_id } → { status: friend|pending|none|null },
//                                                               group_members { thread_id: 'group:<id>' } → { members: [{ id, name, avatar }] }
// here → hub: /internal/zalo-personal/... (see README.md)

import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { GROUP_PREFIX, USER_THREAD, findMentions, isFriendNotice, outgoingText, reactionCode, stickerOf, toInbound, toQuote, toReaction, undoneId } from './map.js'

const MANUAL_CLOSURE = 1000
const KICKED = 3003
const RECONNECT_MS = 5 * 60_000
/** Wait this long before logging in again after Zalo closed the connection. */
const REOPEN_MS = 15_000
/** Zalo restricts accounts that send friend requests in bursts. */
export const FRIEND_REQUEST_GAP_MS = 30_000
const HISTORY_BATCH = 200
const MAX_FRIENDS = 5000
const MAX_LABELS = 200
const MAX_ALIAS = 60
/** Our own messages that arrive this soon after a send from the hub to the same chat are its echo, already stored. */
export const ECHO_MS = 5_000
/** How long a customer's Zalo name and picture are reused before asking Zalo again. */
/** How long to wait for Zalo's echo of a sent reply, which carries the client id needed to recall it. */
const SENT_WAIT_MS = 10_000
/** Zalo marks at most 50 messages seen at once. */
const MAX_SEEN = 50
const PROFILE_TTL_MS = 6 * 60 * 60_000
/**
 * Zalo sometimes stops pushing messages on a socket that stays open, without closing it. So the socket is replaced
 * this often, and on each new one the latest messages are asked for (Zalo answers that once per socket): any not
 * seen yet are stored, and no answer means the account logs in again.
 */
export const REFRESH_MS = 5 * 60_000
/** Wait this long after a socket connects before asking for the latest messages. */
const CATCH_UP_DELAY_MS = 3_000
/** A caught-up message newer than this goes in as new mail (unread, alerts, AI); an older one as history. */
const FRESH_MS = 10 * 60_000
/** A 1:1 customer still waiting (their message is the thread's latest) counts as new mail this long after writing. */
const WAITING_MS = 24 * 60 * 60_000
/** Message ids remembered per account, so caught-up messages are not sent to the hub again. */
const MAX_HANDLED = 5_000
/** Pushed messages used to tell how far our clock is from Zalo's. */
const CLOCK_SAMPLES = 20
/** How long a group's member list is reused for tags. */
const MEMBERS_TTL_MS = 10 * 60_000
/** Waits between tries to store a message the hub did not take (restarting, say), before leaving it to the next check. */
const RETRY_MS = [1_000, 3_000, 10_000, 30_000, 60_000]
/** A hub that does not answer by then is tried again: a call without end would hold up every later message. */
const HUB_TIMEOUT_MS = 60_000
const PROFILE_BATCH = 50
const PROFILE_WAIT_MS = 5_000

/** Where Zalo keeps the photos and files of chats. Only these are downloaded: a link may point anywhere. */
const ZALO_FILES = /\.(zdn\.vn|zadn\.vn|dlfl\.vn|dlfl\.me)$/
const FILE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'application/pdf': 'pdf' }
/** Larger ones stay a link, and so do slow ones: the hub waits 30 s for a send. */
const MAX_FILE_BYTES = 20 * 1024 * 1024
const FILE_TIMEOUT_MS = 10_000

/** A photo or file a customer sent on Zalo, to forward it as itself; null for any other link. */
async function zaloFile(url) {
  const { protocol, hostname, pathname } = new URL(url)
  if (protocol !== 'https:' || !ZALO_FILES.test(hostname)) return null
  const response = await fetch(url, { signal: AbortSignal.timeout(FILE_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`Zalo file: HTTP ${response.status}`)
  // Zalo says "image/jpg", and names a photo "chat.photo": both need the usual form to go out as a photo.
  const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase().replace('image/jpg', 'image/jpeg')
  const extension = FILE_TYPES[mime] ?? /\.([a-z0-9]{2,4})$/i.exec(pathname)?.[1]
  if (!extension || Number(response.headers.get('content-length')) > MAX_FILE_BYTES) {
    await response.body?.cancel()
    return null
  }
  return { data: Buffer.from(await response.arrayBuffer()), mime, name: `${mime.startsWith('image/') ? 'photo' : 'file'}.${extension}` }
}

/** A small client for the hub's internal routes. */
export function hubClient(baseUrl, token) {
  const call = async (method, path, body) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    })
    if (!response.ok) throw Object.assign(new Error(`hub ${method} ${path}: HTTP ${response.status}`), { status: response.status })
    return response.status === 204 ? null : response.json()
  }
  return {
    accounts: () => call('GET', '/internal/zalo-personal/accounts'),
    status: (id, body) => call('POST', `/internal/zalo-personal/${id}/status`, body),
    message: (id, body) => call('POST', `/internal/zalo-personal/${id}/messages`, body),
    ack: (id, body) => call('POST', `/internal/zalo-personal/${id}/ack`, body),
    sent: (id, body) => call('POST', `/internal/zalo-personal/${id}/sent`, body),
    reaction: (id, body) => call('POST', `/internal/zalo-personal/${id}/reaction`, body),
    revoked: (id, body) => call('POST', `/internal/zalo-personal/${id}/revoked`, body),
    pin: (id, body) => call('POST', `/internal/zalo-personal/${id}/pin`, body),
    phones: (id, body) => call('POST', `/internal/zalo-personal/${id}/phones`, body),
    friend: (id, body) => call('POST', `/internal/zalo-personal/${id}/friend`, body),
    history: (id, body) => call('POST', `/internal/zalo-personal/${id}/history`, body),
    /** The bytes of an attachment the hub stores (`/media/...`), fetched from the hub itself, or of a photo or file on Zalo; null for other links. */
    file: async (url) => {
      const path = new URL(url, baseUrl).pathname
      if (!path.startsWith('/media/')) return zaloFile(url)
      const response = await fetch(new URL(path, baseUrl))
      if (!response.ok) throw new Error(`hub GET /media: HTTP ${response.status}`)
      return { data: Buffer.from(await response.arrayBuffer()), mime: response.headers.get('content-type') ?? '' }
    },
  }
}

/**
 * @param {{ hub: ReturnType<typeof hubClient>, zalo: { loginQR: Function, loginSession: Function },
 *           token: string, log?: (...args: any[]) => void }} deps
 */
export function createConnector({ hub, zalo, token, log = console.log, reopenMs = REOPEN_MS, refreshMs = REFRESH_MS, catchUpDelayMs = CATCH_UP_DELAY_MS, retryMs = RETRY_MS }) {
  /** channel id → connected client */
  const clients = new Map()
  /** channel id → generation; a newer login or a logout makes older callbacks no-ops */
  const generations = new Map()
  const timers = new Map()

  const report = (id, body) =>
    hub.status(id, body).catch((error) => log(`status ${id}: ${error.message}`))

  function nextGeneration(id) {
    const generation = (generations.get(id) ?? 0) + 1
    generations.set(id, generation)
    clearTimeout(timers.get(id))
    timers.delete(id)
    clients.get(id)?.stop()
    clients.delete(id)
    return generation
  }

  /** Calls the hub until it answers: only a refusal (4xx), or the last try, is an error. */
  async function persist(call) {
    for (const wait of [...retryMs, null]) {
      try {
        return await call()
      } catch (error) {
        if (wait === null || error.status < 500) throw error
        log(`the hub did not answer, trying again in ${wait / 1000}s: ${error.message}`)
        await new Promise((resolve) => setTimeout(resolve, wait).unref?.())
      }
    }
  }

  /** `promise`, or an error when it takes longer than a profile lookup may. */
  const inTime = (promise) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), PROFILE_WAIT_MS).unref?.()),
  ])

  const current = (id, generation) => generations.get(id) === generation

  /** `channel\nthread` → { name, avatar, at }: the customer's Zalo profile. */
  const profileCache = new Map()

  /** The Zalo profiles of these chats (by thread id), cached; anything Zalo will not tell us is left out. */
  async function profiles(id, client, threadIds) {
    const result = new Map()
    const missing = []
    for (const thread of new Set(threadIds)) {
      const cached = profileCache.get(`${id}\n${thread}`)
      if (cached && Date.now() - cached.at < PROFILE_TTL_MS) result.set(thread, cached)
      else missing.push(thread)
    }
    // Group chats (`group:<id>`) have a group name and picture rather than a user profile.
    const lookups = [
      [missing.filter((thread) => !String(thread).startsWith('group:')), client.profiles],
      [missing.filter((thread) => String(thread).startsWith('group:')), client.groups],
    ]
    for (const [list, lookup] of lookups) {
      if (lookup) await lookupProfiles(id, list, lookup, result)
    }
    return result
  }

  async function lookupProfiles(id, missing, lookup, result) {
    for (let i = 0; i < missing.length; i += PROFILE_BATCH) {
      const ids = missing.slice(i, i + PROFILE_BATCH)
      try {
        const found = await inTime(lookup(ids))
        for (const thread of ids) {
          const profile = found?.[thread]
          if (!profile) continue
          const entry = { name: profile.name || '', avatar: profile.avatar || '', phone: profile.phone || '', at: Date.now() }
          profileCache.set(`${id}\n${thread}`, entry)
          result.set(thread, entry)
        }
      } catch (error) {
        log(`profiles ${id}: ${error.message}`)
      }
    }
  }

  /** The message with the customer's name and picture added, when known. */
  function withProfile(item, profile) {
    if (!profile) return item
    return {
      ...item,
      ...(profile.name ? { contact_name: profile.name } : {}),
      ...(profile.avatar ? { contact_avatar: profile.avatar } : {}),
      ...(profile.phone ? { contact_phone: String(profile.phone) } : {}),
    }
  }

  /** `channel\nmsgId` → hub message id: replies whose client id we still wait for. */
  const awaitingEcho = new Map()
  /** `channel\nmsgId` → client id: echoes that came before the send call returned. */
  const earlyEchoes = new Map()

  /** Tells the hub the Zalo ids of a reply it sent, so staff can recall it. */
  function reportSent(channel, msgId, cliMsgId) {
    const key = `${channel}\n${msgId}`
    const waiting = awaitingEcho.get(key)
    if (!waiting) return
    awaitingEcho.delete(key)
    clearTimeout(waiting.timer)
    // With the person's name and picture: a chat the shop opened (campaign, new chat, API) has none until then.
    const client = clients.get(channel)
    const profile = client && waiting.threadId
      ? profiles(channel, client, [waiting.threadId]).then((found) => found.get(waiting.threadId))
      : Promise.resolve(undefined)
    profile
      .then((found) => hub.sent?.(channel, withProfile({ message_id: waiting.messageId, msg_id: msgId, ...(cliMsgId ? { cli_msg_id: cliMsgId } : {}), ...(waiting.part ? { part: true } : {}) }, found)))
      .catch((error) => log(`sent ${channel}: ${error.message}`))
  }

  function noteEcho(channel, inbound) {
    if (!inbound.from_me || !inbound.cli_msg_id) return
    const key = `${channel}\n${inbound.msg_id}`
    if (awaitingEcho.has(key)) return reportSent(channel, inbound.msg_id, inbound.cli_msg_id)
    earlyEchoes.set(key, inbound.cli_msg_id)
    setTimeout(() => earlyEchoes.delete(key), SENT_WAIT_MS).unref?.()
  }

  /** `part`: one more message of a reply that went out as several. */
  function expectEcho(channel, msgId, messageId, threadId, part = false) {
    if (!msgId || !messageId) return
    const key = `${channel}\n${msgId}`
    const timer = setTimeout(() => reportSent(channel, msgId), SENT_WAIT_MS)
    timer.unref?.()
    awaitingEcho.set(key, { messageId, threadId: threadId && String(threadId), timer, part })
    if (earlyEchoes.has(key)) {
      const cli = earlyEchoes.get(key)
      earlyEchoes.delete(key)
      reportSent(channel, msgId, cli)
    }
  }

  /** `channel\nthread` → { pending sends, end of the echo window, ids Zalo returned, texts and files sent } */
  const sends = new Map()
  const sendState = (key) => {
    let state = sends.get(key)
    if (!state) sends.set(key, (state = { pending: 0, until: 0, ids: new Set(), texts: new Set(), files: false }))
    return state
  }
  /**
   * The echo of a reply the hub sent (and stored) itself, rather than one typed on the phone: its id, or in the
   * echo window the same text (or a file while files went out). Anything else written meanwhile is kept.
   */
  function isEcho(id, inbound) {
    const state = sends.get(`${id}\n${inbound.thread_id}`)
    if (!state) return false
    if (state.ids.has(inbound.msg_id)) return true
    if (state.pending === 0 && Date.now() >= state.until) return false
    const text = String(inbound.text ?? '').trim()
    return state.texts.has(text) || (state.files && inbound.attachments.length > 0)
  }

  /** Our clock minus Zalo's, for the latest pushed messages: the smallest is the one with the least delay. */
  const clockGaps = []
  function noteClock(ts) {
    // Further off than this, it is an old message pushed late.
    if (!(Math.abs(Date.now() - ts) < FRESH_MS)) return
    clockGaps.push(Date.now() - ts)
    if (clockGaps.length > CLOCK_SAMPLES) clockGaps.shift()
  }
  /** When Zalo's `ts` was on our clock, which also times the replies sent from the inbox. */
  const onOurClock = (ts) => Math.min(Date.now(), ts + (clockGaps.length ? Math.min(...clockGaps) : 0))

  function attach(id, generation, client, { session, proxy } = {}) {
    clients.set(id, client)
    let queue = Promise.resolve()
    /** Zalo message ids already passed on (live or caught up), oldest first. */
    const handled = new Set()
    const remember = (msgId) => {
      handled.add(msgId)
      if (handled.size > MAX_HANDLED) handled.delete(handled.values().next().value)
    }
    client.onMessage((message) => {
      // While a connection is being replaced, both may bring the same message.
      const msgId = message?.data?.msgId ? String(message.data.msgId) : ''
      if (handled.has(msgId)) return
      if (msgId) remember(msgId)
      // Zalo's "… đã đồng ý kết bạn" card: the friendship, in case the friend event itself did not come.
      if (message?.type === USER_THREAD && isFriendNotice(message.data?.content) && current(id, generation)) {
        accepted(String(message.threadId))
        return
      }
      const inbound = toInbound(message)
      if (!inbound || !current(id, generation)) return
      noteClock(inbound.ts)
      noteEcho(id, inbound)
      if (!inbound.from_me) unread(id, inbound.thread_id, message.data)
      if (inbound.from_me && isEcho(id, inbound)) return log(`message ${id}: our own reply echoed in ${inbound.thread_id}`)
      log(`message ${id}: ${inbound.from_me ? 'sent from the phone' : 'received'} in ${inbound.thread_id}`)
      // One at a time per account, so a profile lookup cannot reorder messages.
      queue = queue
        .then(async () => {
          const profile = (await profiles(id, client, [inbound.thread_id])).get(inbound.thread_id)
          // Even when the account has logged in again meanwhile: the message is ours to store.
          await persist(() => hub.message(id, withProfile(inbound, profile)))
        })
        .catch((error) => {
          // The hub did not store it: the next message check sends it again.
          handled.delete(inbound.msg_id)
          log(`message ${id}: ${error.message}`)
        })
    })
    const acknowledge = (messages, seen) => {
      if (!current(id, generation)) return
      for (const message of messages) {
        if (message.type !== USER_THREAD || !message.data?.msgId) continue
        Promise.resolve().then(() => hub.ack(id, {
          msg_id: String(message.data.msgId),
          status: seen || message.data.seen ? 'read' : 'delivered',
        })).catch((error) => log(`ack ${id}: ${error.message}`))
      }
    }
    client.onReaction?.((event) => {
      const reaction = toReaction(event)
      if (!reaction || !current(id, generation)) return
      // After the messages before it: it may be about one of them.
      queue = queue
        .then(() => hub.reaction?.(id, reaction))
        .catch((error) => log(`reaction ${id}: ${error.message}`))
    })
    client.onUndo?.((event) => {
      const msgId = undoneId(event)
      if (!msgId || !current(id, generation)) return
      const noticeId = event.data.msgId ? String(event.data.msgId) : ''
      if (handled.has(noticeId)) return
      if (noticeId) remember(noticeId)
      log(`message ${id}: ${event.isSelf ? 'we' : 'they'} took ${msgId} back`)
      // After the messages before it: it may be about one of them.
      queue = queue
        .then(() => persist(async () => hub.revoked?.(id, { msg_id: msgId })))
        .catch((error) => {
          // The next message check passes it on again.
          handled.delete(noticeId)
          log(`revoked ${id}: ${error.message}`)
        })
    })
    client.onPin?.(({ actor_id: actor, ...pin }) => {
      if (!current(id, generation)) return
      log(`pin ${id}: ${pin.pinned ? 'pinned' : 'unpinned'} in ${pin.thread_id}`)
      // After the messages before it: it may be about one of them.
      queue = queue
        .then(async () => {
          let name
          if (actor !== 'me' && pin.thread_id.startsWith(GROUP_PREFIX) && client.members) {
            const members = await inTime(groupMembers(id, client, pin.thread_id)).catch(() => [])
            name = members.find((m) => m.id === actor)?.name
          }
          await hub.pin?.(id, { ...pin, by_us: actor === 'me', ...(name ? { by: name } : {}) })
        })
        .catch((error) => log(`pin ${id}: ${error.message}`))
    })
    client.onDelivered?.((messages) => acknowledge(messages, false))
    client.onSeen?.((messages) => acknowledge(messages, true))
    // A friend request opens the person's conversation (the hub skips one it already has), so staff can accept it.
    const request = (req) => {
      queue = queue
        .then(async () => {
          const inbound = { msg_id: `friend-request-${req.user_id}`, thread_id: req.user_id, from_me: false, text: req.message, attachments: [], ts: req.ts, friend_request: true }
          const profile = (await profiles(id, client, [req.user_id])).get(req.user_id)
          if (current(id, generation)) await hub.message(id, withProfile(inbound, profile))
        })
        .catch((error) => log(`friend request ${id}: ${error.message}`))
    }
    // Became friends (e.g. accepted our request): the hub opens the person's conversation, with name and picture.
    const accepted = (userId) => {
      queue = queue
        .then(async () => {
          const profile = (await profiles(id, client, [userId])).get(userId)
          if (current(id, generation)) await hub.friend?.(id, withProfile({ user_id: userId, pending: false }, profile))
        })
        .catch((error) => log(`friend ${id}: ${error.message}`))
      const alias = pendingAlias.get(`${id}:${userId}`)
      if (alias) setAlias(id, client, userId, alias).then((ok) => ok && pendingAlias.delete(`${id}:${userId}`))
    }
    client.onFriend?.((event) => {
      if (!current(id, generation)) return
      if (event.pending) request(event)
      else accepted(event.user_id)
    })
    // Numbers of customers we have none for, so staff can search by them.
    client.phones?.()
      .then((list) => current(id, generation) && list.length ? hub.phones?.(id, list) : undefined)
      .catch((error) => log(`phones ${id}: ${error.message}`))
    // Requests sent while we were offline.
    client.friendRequests?.()
      .then((list) => list.forEach(request))
      .catch((error) => log(`friend requests ${id}: ${error.message}`))
    /** Logs in again with the stored session (`why` goes to the log); without one, staff must scan again. */
    const reopen = (why) => {
      clearInterval(refresher)
      clients.delete(id)
      if (!session) return report(id, { status: 'needs_login' })
      // A session Zalo no longer accepts ends in needs_login there; network trouble keeps retrying.
      log(`zalo ${id}: ${why}, logging in again`)
      report(id, { status: 'offline' })
      timers.set(id, setTimeout(() => restore({ channel_id: id, session, proxy }), reopenMs))
    }
    client.onClosed((code) => {
      if (!current(id, generation) || code === MANUAL_CLOSURE) return
      // Kicked: the session was ended from the phone or another login; staff must scan again.
      if (code === KICKED) {
        clearInterval(refresher)
        clients.delete(id)
        return report(id, { status: 'needs_login', clear_session: true })
      }
      // Anything else (network drops, zca-js out of retries).
      reopen(`connection closed (${code})`)
    })

    /** Stores the latest messages Zalo has that were never pushed to us. */
    let checked = false
    async function catchUp() {
      if (!current(id, generation)) return clearInterval(refresher)
      let messages
      try {
        messages = await client.recent()
      } catch (error) {
        if (!current(id, generation)) return
        // Only a socket that answered before is dead when it stops: one that never does is left alone.
        if (!checked) return log(`zalo ${id}: message check: ${error.message}`)
        client.stop()
        return reopen(`no answer to the message check (${error.message})`)
      }
      if (!current(id, generation)) return
      const summary = (kind, list) => {
        const newest = Math.max(...list.map((m) => Number(m.data?.ts) || 0))
        const unknown = list.filter((m) => m.data?.msgId && !handled.has(String(m.data.msgId))).length
        return `${list.length} ${kind}, ${list.filter((m) => m.isSelf).length} ours, ${unknown} not pushed${newest > 0 ? `, newest ${Math.round((Date.now() - newest) / 1000)}s old` : ''}`
      }
      log(`zalo ${id}: message check answered (${summary('1:1', messages.filter((m) => m.type === USER_THREAD))}; ${summary('group', messages.filter((m) => m.type !== USER_THREAD))})`)
      checked = true
      const missed = []
      /** [id of the notice, id of the message taken back] */
      const undone = []
      for (const message of messages) {
        const msgId = message?.data?.msgId ? String(message.data.msgId) : ''
        if (!msgId || handled.has(msgId)) continue
        remember(msgId)
        if (isFriendNotice(message.data?.content)) continue
        if (undoneId(message)) {
          undone.push([msgId, undoneId(message)])
          continue
        }
        const inbound = toInbound(message)
        if (!inbound) continue
        if (inbound.from_me && isEcho(id, inbound)) continue
        missed.push(inbound)
      }
      missed.sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0))
      // Whoever wrote last in each thread (of what Zalo returned): a customer who wrote last is still waiting.
      const lastFromMe = new Map()
      for (const message of messages) {
        const inbound = message?.data?.msgId && toInbound(message)
        if (!inbound) continue
        const ts = Number(inbound.ts || 0)
        if (ts >= (lastFromMe.get(inbound.thread_id)?.ts ?? -1)) lastFromMe.set(inbound.thread_id, { ts, fromMe: inbound.from_me })
      }
      const fresh = []
      const old = []
      for (const message of missed) {
        // Placed when it was written, not now: staff may have replied since.
        const inbound = { ...message, ts: message.ts ? onOurClock(message.ts) : Date.now(), caught_up: true }
        const age = message.ts ? Date.now() - inbound.ts : Infinity
        // Missed while the socket was down: a 1:1 customer nobody has answered yet is new mail (unread, reopened,
        // answered by the AI where it is on), so no customer is lost to a dead socket. The rest is history.
        const waiting = !inbound.from_me && !inbound.thread_id.startsWith('group:') && age < WAITING_MS &&
          lastFromMe.get(inbound.thread_id)?.fromMe === false
        if (age < FRESH_MS || waiting) fresh.push(inbound)
        else old.push(inbound)
      }
      if (!fresh.length && !old.length && !undone.length) return
      queue = queue
        .then(async () => {
          const found = await profiles(id, client, [...fresh, ...old].map((m) => m.thread_id))
          // Older ones are history: no unread count, alert or AI reply to something long past. The hub skips any it has.
          const saved = old.length
            ? (await persist(() => hub.history(id, { messages: old.map((m) => withProfile(m, found.get(m.thread_id))), catch_up: true })))?.imported ?? 0
            : 0
          for (const inbound of fresh) await persist(() => hub.message(id, withProfile(inbound, found.get(inbound.thread_id))))
          for (const [, msgId] of undone) await persist(async () => hub.revoked?.(id, { msg_id: msgId }))
          if (saved || fresh.length) log(`zalo ${id}: message check: ${fresh.length} recent and ${saved} older message(s) not pushed live`)
        })
        .catch((error) => {
          for (const inbound of missed) handled.delete(inbound.msg_id)
          for (const [noticeId] of undone) handled.delete(noticeId)
          log(`catch up ${id}: ${error.message}`)
        })
    }
    // Each new socket first asks what came while there was none (or while the old one had gone quiet).
    if (client.recent) client.onConnected?.(() => setTimeout(catchUp, catchUpDelayMs).unref?.())
    const refresher = client.refresh ? setInterval(() => current(id, generation) ? client.refresh() : clearInterval(refresher), refreshMs) : undefined
    refresher?.unref?.()

    client.watch?.((line) => log(`zalo ${id}: ${line}`))
    client.start()
  }

  async function login(id, proxy) {
    const generation = nextGeneration(id)
    try {
      const client = await zalo.loginQR({
        proxy,
        onQr: (qr) => current(id, generation) && report(id, { status: 'qr_required', qr }),
      })
      if (!current(id, generation)) return client.stop?.()
      await report(id, { status: 'connected', session: client.session, display_name: client.displayName, ...(client.ownId ? { account_id: client.ownId } : {}) })
      attach(id, generation, client, { session: client.session, proxy })
    } catch (error) {
      if (!current(id, generation)) return
      log(`QR login ${id}: ${error.message}`)
      report(id, { status: 'needs_login' })
    }
  }

  async function restore({ channel_id: id, session, proxy }) {
    const generation = nextGeneration(id)
    try {
      const client = await zalo.loginSession({ session, proxy })
      if (!current(id, generation)) return client.stop?.()
      await report(id, { status: 'connected', display_name: client.displayName, ...(client.ownId ? { account_id: client.ownId } : {}) })
      attach(id, generation, client, { session, proxy })
    } catch (error) {
      if (!current(id, generation)) return
      log(`session login ${id}: ${error.message}`)
      if (error?.name === 'ZaloApiError') {
        // Zalo refused the session: it is no longer valid.
        report(id, { status: 'needs_login', clear_session: true })
      } else {
        // Network or proxy trouble: keep the session and try again later.
        report(id, { status: proxy ? 'proxy_failed' : 'offline' })
        timers.set(id, setTimeout(() => restore({ channel_id: id, session, proxy }), RECONNECT_MS))
      }
    }
  }

  function logout(id) {
    nextGeneration(id)
  }

  /** `channel\ngroup thread` → { members, at }: who can be tagged there. */
  const memberCache = new Map()
  async function groupMembers(id, client, threadId) {
    const key = `${id}\n${threadId}`
    const cached = memberCache.get(key)
    if (cached && Date.now() - cached.at < MEMBERS_TTL_MS) return cached.members
    const members = await client.members(threadId)
    memberCache.set(key, { members, at: Date.now() })
    return members
  }

  /** Real Zalo tags for the "@Name"s of a group reply; none when the members cannot be read. */
  async function mentionsIn(id, client, threadId, text) {
    if (!threadId.startsWith(GROUP_PREFIX) || !String(text ?? '').includes('@') || !client.members) return []
    try {
      return findMentions(text, await groupMembers(id, client, threadId))
    } catch (error) {
      log(`members ${id}: ${error.message}`)
      return []
    }
  }

  /** Who wrote a message to quote; '' when that is not known (a group message stored before its writer's id was). */
  async function quotedWriter(id, client, threadId, quote) {
    if (quote.uid) return String(quote.uid)
    if (quote.from_me) return String(client.ownId ?? '')
    if (!threadId.startsWith(GROUP_PREFIX)) return threadId
    const members = await inTime(groupMembers(id, client, threadId)).catch(() => [])
    const named = members.filter((m) => m.name === quote.author)
    return named.length === 1 ? named[0].id : ''
  }

  async function send({ message_id, channel_id, thread_id, text, attachments, quote }) {
    const client = clients.get(channel_id)
    if (!client) return [409, { error: 'not_connected' }]
    if (!thread_id || (!text && !attachments?.length)) return [400, { error: 'thread_id and text are required' }]
    const writer = quote ? await quotedWriter(channel_id, client, String(thread_id), quote) : ''
    // Not sent without the quote: "yes" to the wrong question misleads the customer.
    if (quote && !writer) return [400, { error: 'the quoted message has no known writer' }]
    // Files the hub stores, and those on Zalo, go up to Zalo as real photos and files; anything else is sent as a link.
    const files = []
    const links = []
    const stickers = []
    for (const attachment of attachments ?? []) {
      const sticker = client.sendSticker ? stickerOf(attachment) : null
      if (sticker) {
        stickers.push(sticker)
        continue
      }
      const file = await hub.file?.(attachment.url).catch((error) => log(`attachment ${channel_id}: ${error.message}`))
      if (file) files.push({ name: attachment.name, ...file })
      else if (attachment?.url) links.push(attachment)
    }
    const body = outgoingText({ text, attachments: links })
    const key = `${channel_id}\n${thread_id}`
    const state = sendState(key)
    state.pending++
    state.texts.add(String(body ?? '').trim())
    if (files.length || stickers.length) state.files = true
    try {
      const mentions = await mentionsIn(channel_id, client, String(thread_id), body)
      // Zalo makes one message of the text and one of each file and sticker; the first stands for the reply.
      const ids = []
      if (body || files.length) ids.push(...await client.send(String(thread_id), body, files, mentions, quote ? toQuote(quote, writer) : null))
      ids.forEach((id) => state.ids.add(id))
      for (const sticker of stickers) {
        const id = await client.sendSticker(String(thread_id), sticker)
        if (id) state.ids.add(id)
        if (id) ids.push(id)
      }
      ids.forEach((id, index) => expectEcho(channel_id, id, message_id, index ? undefined : thread_id, index > 0))
      return [200, { msg_id: ids[0] ?? '' }]
    } catch (error) {
      log(`send ${channel_id}: ${error.message}`)
      return error?.name === 'ZaloApiError' ? [400, { error: error.message }] : [502, { error: error.message }]
    } finally {
      state.pending--
      state.until = Date.now() + ECHO_MS
      setTimeout(() => {
        if (state.pending === 0 && Date.now() >= state.until) {
          sends.delete(key)
          state.texts.clear()
          state.files = false
        }
      }, ECHO_MS + 1_000).unref?.()
    }
  }

  /** `channel\nthread` → the customer's messages not marked seen yet (zca-js data), newest last. */
  const unseen = new Map()
  function unread(channel, thread, data) {
    const key = `${channel}\n${thread}`
    const list = unseen.get(key) ?? []
    list.push(data)
    unseen.set(key, list.slice(-MAX_SEEN))
  }

  async function seen({ channel_id, thread_id }) {
    const client = clients.get(channel_id)
    if (!client?.seen) return [409, { error: 'not_connected' }]
    const key = `${channel_id}\n${thread_id}`
    const list = unseen.get(key)
    if (!list?.length) return [200, { seen: 0 }]
    unseen.delete(key)
    try {
      await client.seen(String(thread_id), list)
      return [200, { seen: list.length }]
    } catch (error) {
      log(`seen ${channel_id}: ${error.message}`)
      return [502, { error: error.message }]
    }
  }

  async function typing({ channel_id, thread_id }) {
    const client = clients.get(channel_id)
    if (!client?.typing) return [409, { error: 'not_connected' }]
    if (!thread_id) return [400, { error: 'thread_id is required' }]
    try {
      await client.typing(String(thread_id))
      return [200, { ok: true }]
    } catch (error) {
      log(`typing ${channel_id}: ${error.message}`)
      return [502, { error: error.message }]
    }
  }

  async function react({ channel_id, thread_id, msg_id, cli_msg_id, emoji }) {
    const client = clients.get(channel_id)
    if (!client?.react) return [409, { error: 'not_connected' }]
    const code = reactionCode(emoji)
    if (!thread_id || !msg_id || !cli_msg_id || code === undefined) return [400, { error: 'thread_id, msg_id, cli_msg_id and a known emoji are required' }]
    try {
      await client.react(String(thread_id), String(msg_id), String(cli_msg_id), code)
      return [200, { ok: true }]
    } catch (error) {
      log(`react ${channel_id}: ${error.message}`)
      return error?.name === 'ZaloApiError' ? [400, { error: error.message }] : [502, { error: error.message }]
    }
  }

  async function recall({ channel_id, thread_id, msg_id, cli_msg_id }) {
    const client = clients.get(channel_id)
    if (!client?.recall) return [409, { error: 'not_connected' }]
    if (!thread_id || !msg_id || !cli_msg_id) return [400, { error: 'thread_id, msg_id and cli_msg_id are required' }]
    try {
      await client.recall(String(thread_id), String(msg_id), String(cli_msg_id))
      return [200, { ok: true }]
    } catch (error) {
      log(`recall ${channel_id}: ${error.message}`)
      return error?.name === 'ZaloApiError' ? [400, { error: error.message }] : [502, { error: error.message }]
    }
  }

  const lastFriendRequest = new Map()
  /** `${channel}:${user}` → the name to give someone when they accept our friend request (kept in memory only). */
  const pendingAlias = new Map()
  const syncing = new Set()

  async function sync(id, client, from) {
    // The friend list (names) and Zalo's labels come from the server, not the phone: they are saved even when the
    // phone never sends its messages. Either may be refused alone.
    const contacts = async () => ({
      friends: (await (client.friends?.() ?? Promise.resolve([])).catch((error) => { log(`sync ${id} friends: ${error.message}`); return [] })).slice(0, MAX_FRIENDS),
      labels: (await (client.labels?.() ?? Promise.resolve([])).catch((error) => { log(`sync ${id} labels: ${error.message}`); return [] })).slice(0, MAX_LABELS),
    })
    try {
      log(`sync ${id}: from ${new Date(from).toISOString()}`)
      const found = await client.history(from, (message) => log(`sync ${id}: ${message}`))
      const known = await profiles(id, client, found.map((item) => item.thread_id))
      // In a group, who wrote each message: their Zalo name.
      const authors = await profiles(id, client, found.filter((item) => item.sender_id && !item.from_me).map((item) => item.sender_id))
      const items = found.map(({ sender_id: author, ...item }) => {
        const named = author ? { ...item, sender_name: authors.get(author)?.name || undefined } : item
        return withProfile(named, known.get(item.thread_id))
      })
      for (let i = 0; i < items.length; i += HISTORY_BATCH) {
        await hub.history(id, { messages: items.slice(i, i + HISTORY_BATCH) })
      }
      await hub.history(id, { messages: [], done: true, ...await contacts() })
    } catch (error) {
      log(`sync ${id}: ${error.message}`)
      const saved = await contacts().catch(() => ({}))
      // The error must reach the hub, or the sync shows as running for ever: without the contacts if need be.
      await hub.history(id, { error: error.message, ...saved })
        .catch(() => hub.history(id, { error: error.message }))
        .catch((e) => log(`sync ${id}: ${e.message}`))
    } finally {
      syncing.delete(id)
    }
  }

  function startSync(id, params) {
    const client = clients.get(id)
    if (!client) return [409, { error: 'not_connected' }]
    if (syncing.has(id)) return [429, { error: 'sync_running' }]
    const from = Number(params.from_ms)
    if (!Number.isFinite(from) || from <= 0) return [400, { error: 'from_ms is required' }]
    syncing.add(id)
    sync(id, client, from)
    return [202, { ok: true }]
  }

  /** 'friend', 'pending', 'none', or null when Zalo does not say. */
  async function friendStatus(id, client, userId) {
    try {
      return (await client.friendStatus?.(userId)) ?? null
    } catch (error) {
      log(`friend status ${id}: ${error.message}`)
      return null
    }
  }

  /** Sets the name the account sees for this person in Zalo; false when Zalo refuses (often: not friends yet). */
  async function setAlias(id, client, userId, alias) {
    try {
      await client.setAlias(userId, alias)
      return true
    } catch (error) {
      log(`alias ${id}: ${error.message}`)
      return false
    }
  }

  /** `alias: 'set'`, or `'on_accept'` when it is kept to set once the person accepts the friend request. */
  function aliasResult(id, userId, alias, named) {
    if (!alias) return {}
    if (named) {
      pendingAlias.delete(`${id}:${userId}`)
      return { alias: 'set' }
    }
    pendingAlias.set(`${id}:${userId}`, alias)
    return { alias: 'on_accept' }
  }

  async function action(id, name, params) {
    const client = clients.get(id)
    if (!client) return [409, { error: 'not_connected' }]
    const userId = String(params.user_id ?? '').trim()
    try {
      switch (name) {
        case 'find': {
          const phone = String(params.phone ?? '').replace(/[^\d+]/g, '')
          if (phone.replace('+', '').length < 8) return [400, { error: 'phone is required' }]
          try {
            const user = await client.findUser(phone)
            if (user) user.friend = await friendStatus(id, client, user.id)
            return [200, { user }]
          } catch (error) {
            // Zalo answers "not found" (and hidden profiles) with an API error.
            if (error?.name !== 'ZaloApiError') throw error
            log(`find ${id}: ${error.message}`)
            return [200, { user: null }]
          }
        }
        case 'stickers': {
          const keyword = String(params.keyword ?? '').trim().slice(0, 100)
          if (!keyword) return [400, { error: 'keyword is required' }]
          return [200, { stickers: await client.stickers(keyword) }]
        }
        case 'friends':
          return [200, { friends: await client.friends() }]
        case 'add_friend': {
          if (!userId) return [400, { error: 'user_id is required' }]
          // Already friends, or a request is waiting: nothing to send, and no request spent.
          const status = await friendStatus(id, client, userId)
          const alias = String(params.alias ?? '').trim().slice(0, MAX_ALIAS)
          const named = alias ? await setAlias(id, client, userId, alias) : undefined
          if (status === 'friend' || status === 'pending') return [200, { ok: true, status, ...aliasResult(id, userId, alias, named) }]
          const wait = (lastFriendRequest.get(id) ?? 0) + FRIEND_REQUEST_GAP_MS - Date.now()
          if (wait > 0) return [429, { error: 'rate_limited', retry_after_ms: wait }]
          lastFriendRequest.set(id, Date.now())
          await client.addFriend(userId, String(params.message ?? '').slice(0, 150))
          return [200, { ok: true, status: 'sent', ...aliasResult(id, userId, alias, named) }]
        }
        case 'accept_friend':
          if (!userId) return [400, { error: 'user_id is required' }]
          await client.acceptFriend(userId)
          return [200, { ok: true }]
        case 'friend_status':
          if (!userId) return [400, { error: 'user_id is required' }]
          return [200, { status: await friendStatus(id, client, userId) }]
        case 'group_members': {
          const threadId = String(params.thread_id ?? '')
          if (!threadId.startsWith(GROUP_PREFIX)) return [400, { error: 'thread_id must be a group' }]
          const members = await groupMembers(id, client, threadId)
          // Our own account is marked: nobody writes to or befriends themselves.
          return [200, { members: members.map((m) => client.ownId && m.id === String(client.ownId) ? { ...m, self: true } : m) }]
        }
        case 'remove_friend':
          if (!userId) return [400, { error: 'user_id is required' }]
          await client.removeFriend(userId)
          return [200, { ok: true }]
        default:
          return [400, { error: 'not_supported' }]
      }
    } catch (error) {
      log(`${name} ${id}: ${error.message}`)
      return error?.name === 'ZaloApiError' ? [400, { error: error.message }] : [502, { error: error.message }]
    }
  }

  /** Reconnects every account with a stored session. */
  async function boot() {
    const accounts = await hub.accounts()
    for (const account of accounts) restore(account)
    return accounts.length
  }

  function authorized(request) {
    const given = Buffer.from((request.headers.authorization ?? '').replace(/^Bearer /, ''))
    const expected = Buffer.from(token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  const server = createServer(async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(body === undefined ? '' : JSON.stringify(body))
    }
    if (!authorized(request)) return reply(401, { error: 'unauthorized' })
    let body = {}
    try {
      let raw = ''
      for await (const chunk of request) raw += chunk
      body = raw ? JSON.parse(raw) : {}
    } catch {
      return reply(400, { error: 'invalid JSON' })
    }
    const path = new URL(request.url, 'http://local').pathname
    const account = path.match(/^\/accounts\/([0-9a-f-]{36})(\/login)?$/i)
    if (request.method === 'POST' && account?.[2]) {
      login(account[1], body.proxy ?? null)
      return reply(202, { ok: true })
    }
    if (request.method === 'DELETE' && account && !account[2]) {
      logout(account[1])
      return reply(204)
    }
    if (request.method === 'POST' && path === '/send') {
      const [status, result] = await send(body)
      return reply(status, result)
    }
    if (request.method === 'POST' && (path === '/seen' || path === '/typing')) {
      const [status, result] = await (path === '/seen' ? seen : typing)(body)
      return reply(status, result)
    }
    if (request.method === 'POST' && path === '/react') {
      const [status, result] = await react(body)
      return reply(status, result)
    }
    if (request.method === 'POST' && path === '/recall') {
      const [status, result] = await recall(body)
      return reply(status, result)
    }
    const syncPath = path.match(/^\/accounts\/([0-9a-f-]{36})\/sync$/i)
    if (request.method === 'POST' && syncPath) {
      const [status, result] = startSync(syncPath[1], body)
      return reply(status, result)
    }
    const named = path.match(/^\/accounts\/([0-9a-f-]{36})\/actions\/([a-z_]+)$/i)
    if (request.method === 'POST' && named) {
      const [status, result] = await action(named[1], named[2], body)
      return reply(status, result)
    }
    reply(404, { error: 'not found' })
  })

  return {
    server, boot, clients,
    // The same calls as over HTTP, for a program that runs the connector inside itself: `[status, body]` each.
    login, restore, logout, send, seen, typing, react, recall, sync: startSync, action,
  }
}
