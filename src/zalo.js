// The real Zalo adapter on top of zca-js (unofficial API: accounts can be restricted by Zalo).
// Every Zalo request of an account, HTTP and WebSocket, goes through that account's sticky proxy.

import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'
import fetch from 'node-fetch'
import { FriendEventType, GroupEventType, LoginQRCallbackEventType, ThreadType, Zalo } from 'zca-js'
import { GROUP_PREFIX, fromSynced, imageSize, phoneIn, toPin, toSticker, uploadName } from './map.js'
import { connection } from './connection.js'

const QR_RETRIES = 2
const STICKERS = 48
const ALIAS_PAGE = 100
const ALIAS_PAGES = 50
const CIPHER_KEY_WAIT_MS = 30_000

/** The ids of the messages a zca-js `sendMessage` made: the text's first, then one per file. */
const sentIds = (result) => [result?.message, ...(result?.attachment ?? [])].filter((sent) => sent?.msgId).map((sent) => String(sent.msgId))

/**
 * node-fetch with the standard `getSetCookie()`, which it lacks. Without it zca-js splits the cookies at every ", ",
 * also inside "Expires=Wed, 18 Mar…; Domain=zalo.me", so they lose their domain, never reach chat.zalo.me and a QR
 * login ends in "Can't login".
 */
export async function proxyFetch(url, init) {
  const response = await fetch(url, init)
  response.headers.getSetCookie ??= () => response.headers.raw()['set-cookie'] ?? []
  return response
}

function options(proxy) {
  // selfListen: replies staff type on the phone show in the inbox too.
  const base = { selfListen: true, checkUpdate: false, logging: false }
  // Native fetch ignores `agent`; zca-js recommends node-fetch when a proxy is used.
  return proxy ? { ...base, agent: agent(proxy), polyfill: proxyFetch } : base
}

/** The agent for an `http(s)://` or `socks5://` proxy URL. SOCKS5 resolves names on the proxy too (socks5h). */
export function agent(proxy) {
  if (proxy.startsWith('socks5://')) return new SocksProxyAgent(proxy.replace('socks5://', 'socks5h://'))
  return new HttpsProxyAgent(proxy)
}

/** `[zalo id, thread type]` of a hub thread id: `group:<id>` is a group chat. */
export function zaloThread(threadId) {
  return threadId.startsWith(GROUP_PREFIX) ? [threadId.slice(GROUP_PREFIX.length), ThreadType.Group] : [threadId, ThreadType.User]
}

/** A Zalo label's conversation id as a hub thread id: `g<id>` is a group, `u<id>` or a bare id a user. */
export function labelThread(id) {
  const value = String(id ?? '').trim()
  if (/^g\d+$/.test(value)) return GROUP_PREFIX + value.slice(1)
  if (/^u\d+$/.test(value)) return value.slice(1)
  return /^\d+$/.test(value) ? value : ''
}

export function client(api, displayName, session) {
  const link = connection(api)
  return {
    displayName,
    /** Our account's Zalo user id: the hub refuses the same account on two channels. */
    ownId: String(api.getOwnId?.() ?? ''),
    session,
    onMessage: (cb) => link.on('message', cb),
    onReaction: (cb) => link.on('reaction', cb),
    /** Someone took a message back: the customer, or us on the phone. */
    onUndo: (cb) => link.on('undo', cb),
    onDelivered: (cb) => link.on('delivered_messages', cb),
    onSeen: (cb) => link.on('seen_messages', cb),
    /** A message pinned or unpinned in a chat, by the customer, a group member or us on the phone. */
    onPin: (cb) => {
      const ownId = String(api.getOwnId?.() ?? '')
      const pass = (event, change, group) => {
        const pin = change && toPin(event, change, group, ownId)
        if (pin) cb(pin)
      }
      link.on('friend_event', (event) => pass(event,
        { [FriendEventType.PIN_CREATE]: 'pin', [FriendEventType.PIN_UNPIN]: 'unpin' }[event.type], false))
      link.on('group_event', (event) => pass(event, {
        [GroupEventType.NEW_PIN_TOPIC]: 'pin', [GroupEventType.UPDATE_PIN_TOPIC]: 'pin',
        [GroupEventType.UNPIN_TOPIC]: 'unpin', [GroupEventType.REMOVE_TOPIC]: 'unpin',
      }[event.type], true))
    },
    /** Friend requests to us (`pending`), and people who became friends (accepted on the phone too). */
    onFriend: (cb) => link.on('friend_event', (event) => {
      if (event.type === FriendEventType.REQUEST && !event.isSelf) {
        cb({ user_id: String(event.data.fromUid), pending: true, message: event.data.message || '' })
      } else if (event.type === FriendEventType.ADD && typeof event.data === 'string') {
        cb({ user_id: event.data, pending: false })
      }
    }),
    /** Friend requests waiting for an answer: `[{ user_id, message, ts }]`. */
    async friendRequests() {
      const { recommItems } = await api.getFriendRecommendations()
      return (recommItems ?? [])
        .map((item) => item.dataInfo)
        .filter((info) => info?.recommType === 2 && info.userId)
        .map((info) => ({ user_id: String(info.userId), message: info.recommInfo?.message || '', ts: Number(info.recommTime) || undefined }))
    },
    /** The connection is lost for good (zca-js is out of retries), or Zalo ended the session. */
    onClosed: link.onClosed,
    start: link.start,
    /** Logs the connection's ups and downs, and replaces it when it goes quiet without closing. */
    watch: link.watch,
    /** Calls back each time there is a new connection. */
    onConnected: link.onConnected,
    /** Replaces the connection with a fresh one (Zalo sometimes stops pushing on an old one), missing nothing. */
    refresh: () => link.replace('refreshing the connection'),
    stop: link.stop,
    /** Sends a reply and gives the ids of the messages it became, one for the text and one per file; `mentions` (`{ pos, len, uid }`, groups only) tag members for real. */
    async send(threadId, text, files = [], mentions = [], quote = null) {
      const [id, type] = zaloThread(threadId)
      if (!files.length) {
        const result = await api.sendMessage(mentions.length || quote ? { msg: text, ...(mentions.length ? { mentions } : {}), ...(quote ? { quote } : {}) } : text, id, type)
        return sentIds(result)
      }
      const attachments = files.map((file) => ({
        data: file.data,
        filename: uploadName(file.name, file.mime),
        metadata: { totalSize: file.data.length, ...imageSize(file.data) },
      }))
      const result = await api.sendMessage({ msg: text ?? '', attachments, ...(mentions.length ? { mentions } : {}), ...(quote && text ? { quote } : {}) }, id, type)
      return sentIds(result)
    },
    /** Sends a Zalo sticker (`{ id, cateId, type }`). */
    async sendSticker(threadId, sticker) {
      const result = await api.sendSticker(sticker, ...zaloThread(threadId))
      return String(result?.msgId ?? '')
    },
    /** Zalo's stickers for a word ("cảm ơn"), as attachments ready to send. */
    async stickers(keyword) {
      const found = await api.searchSticker(keyword, STICKERS)
      return (found ?? []).map((s) => toSticker(s.sticker_id, s.cate_id, s.type)).filter(Boolean)
    },
    /** The Zalo user with this phone number, or null. */
    async findUser(phone) {
      const user = await api.findUser(phone)
      return user?.uid ? { id: String(user.uid), name: user.display_name || user.zalo_name || '', avatar: user.avatar || '' } : null
    },
    async friends() {
      const friends = await api.getAllFriends()
      return (friends ?? []).map((f) => ({
        id: String(f.userId), name: f.displayName || f.zaloName || '', avatar: f.avatar || '', phone: f.phoneNumber || '',
      }))
    },
    /**
     * The phone numbers this account knows, `[{ user_id, phone }]`: friends', and those written in the names it
     * gave people ("Khách Quen - 0900000001"). Either list may be refused alone.
     */
    async phones() {
      const found = new Map()
      const [friends, aliases] = await Promise.allSettled([api.getAllFriends(), (async () => {
        const all = []
        for (let page = 1; page <= ALIAS_PAGES; page++) {
          const items = (await api.getAliasList(ALIAS_PAGE, page))?.items ?? []
          all.push(...items)
          if (items.length < ALIAS_PAGE) break
        }
        return all
      })()])
      for (const a of aliases.value ?? []) if (phoneIn(a.alias)) found.set(String(a.userId), phoneIn(a.alias))
      for (const f of friends.value ?? []) if (f.phoneNumber) found.set(String(f.userId), String(f.phoneNumber))
      return [...found].map(([user_id, phone]) => ({ user_id, phone }))
    },
    /** 1:1 and group history since `from` (ms) from the phone, which must be online and may ask to confirm. */
    history: (from, report = () => {}) => link.hold(async () => {
      const { listener } = api
      if (!listener.cipherKey) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Zalo listener is not ready')), CIPHER_KEY_WAIT_MS)
          listener.once('cipher_key', () => { clearTimeout(timer); resolve() })
        })
      }
      const ownId = String(api.getOwnId?.() ?? '')
      const { conversations, errors } = await api.syncMessages({
        from, deviceName: 'Chatbot',
        onProgress: (p) => report(p.type === 'device_status' ? `phone ${p.status}` : p.type === 'conversations'
          ? `${p.total} conversations` : `messages ${p.conversations}/${p.totalConversations}: ${p.messages}`),
      })
      const items = conversations
        .filter((c) => c.threadId)
        .flatMap((c) => {
          const group = c.type === ThreadType.Group
          return c.messages.map((m) => fromSynced(group ? GROUP_PREFIX + c.threadId : c.threadId, m, ownId, group))
        })
        .filter(Boolean)
      // Where a sync loses messages: ids Zalo could not resolve, pieces the phone failed to send, unreadable ones.
      const received = conversations.reduce((n, c) => n + c.messages.length, 0)
      const unresolved = conversations.filter((c) => !c.threadId).length
      report(`got ${conversations.length} conversations (${unresolved} without id), ${received} messages, kept ${items.length}, ${errors?.length ?? 0} failed pieces`)
      return items
    }),
    /** The labels set in Zalo ("Gia đình", "Khách VIP"…) with the hub threads each marks. */
    async labels() {
      const { labelData } = await api.getLabels()
      return (labelData ?? []).filter((l) => l?.text).map((l) => ({
        name: l.text,
        color: l.color || undefined,
        threads: (l.conversations ?? []).map(labelThread).filter(Boolean),
      }))
    },
    /** Marks the customer's messages (zca-js message data, one thread) as seen: they see "Đã xem". */
    seen: (threadId, messages) => api.sendSeenEvent(messages.map((m) => ({
      msgId: m.msgId, cliMsgId: m.cliMsgId, uidFrom: m.uidFrom, idTo: m.idTo, msgType: m.msgType, st: m.st, at: m.at, cmd: m.cmd, ts: m.ts,
    })), zaloThread(threadId)[1]),
    /** Shows "typing…" to the customer. */
    typing: (threadId) => api.sendTypingEvent(...zaloThread(threadId)),
    /** Takes back a message we sent. */
    /** Reacts to a message with a Zalo reaction code; '' takes ours back. */
    react(threadId, msgId, cliMsgId, code) {
      const [id, type] = zaloThread(threadId)
      return api.addReaction(code, { data: { msgId, cliMsgId }, threadId: id, type })
    },
    recall: (threadId, msgId, cliMsgId) => api.undo({ msgId, cliMsgId }, ...zaloThread(threadId)),
    /** Name and picture of these groups (hub ids `group:<id>`): `{ [hub id]: { name, avatar } }`. */
    async groups(threadIds) {
      const result = await api.getGroupInfo(threadIds.map((id) => zaloThread(id)[0]))
      const groups = {}
      for (const [id, g] of Object.entries(result?.gridInfoMap ?? {})) {
        if (g?.name || g?.avt) groups[GROUP_PREFIX + id] = { name: g.name || '', avatar: g.fullAvt || g.avt || '' }
      }
      return groups
    },
    /**
     * The latest messages of every 1:1 and group chat, asked over the listener's socket (what Zalo Web loads when it
     * opens). Rejects when Zalo does not answer in `timeout` ms: the socket is no longer working.
     */
    recent(timeout = 20_000) {
      const { listener } = api
      const ask = (type) => new Promise((resolve, reject) => {
        const done = (error, messages) => {
          clearTimeout(timer)
          listener.off('old_messages', answer)
          error ? reject(error) : resolve(messages ?? [])
        }
        const answer = (messages, answered) => answered === type && done(null, messages)
        const timer = setTimeout(() => done(new Error('Zalo did not answer')), timeout)
        listener.on('old_messages', answer)
        try {
          listener.requestOldMessages(type)
        } catch (error) {
          done(error)
        }
      })
      return Promise.all([ask(ThreadType.User), ask(ThreadType.Group)]).then(([users, groups]) => [...users, ...groups])
    },
    /** The members of a group (hub id `group:<id>`) with a name: `[{ id, name, avatar }]`. */
    async members(threadId) {
      const [groupId] = zaloThread(threadId)
      const info = (await api.getGroupInfo(groupId))?.gridInfoMap?.[groupId]
      const known = new Map()
      for (const m of info?.currentMems ?? []) {
        known.set(String(m.id), { id: String(m.id), name: m.dName || m.zaloName || '', avatar: m.avatar || '' })
      }
      // Zalo lists only some members in full (often none), and the rest as ids in memberIds or as "<id>_<version>"
      // in memVerList: ask for their profiles.
      const ids = [...(info?.memberIds ?? []), ...(info?.memVerList ?? [])].map((id) => String(id).split('_')[0])
      const missing = [...new Set(ids)].filter((id) => id && !known.get(id)?.name)
      for (let i = 0; i < missing.length; i += 50) {
        const result = await api.getGroupMembersInfo(missing.slice(i, i + 50))
        for (const [key, p] of Object.entries(result?.profiles ?? {})) {
          const id = String(p?.id || key.split('_')[0])
          known.set(id, { id, name: p?.displayName || p?.zaloName || '', avatar: p?.avatar || '' })
        }
      }
      return [...known.values()].filter((m) => m.name)
    },
    /** Name, profile picture and phone (when Zalo shows it) of these users: `{ [userId]: { name, avatar, phone } }`. */
    async profiles(userIds) {
      const result = await api.getUserInfo(userIds)
      const found = { ...(result?.unchanged_profiles ?? {}), ...(result?.changed_profiles ?? {}) }
      const profiles = {}
      for (const [key, p] of Object.entries(found)) {
        const id = String(p?.userId ?? key.split('_')[0])
        const name = p?.displayName || p?.zaloName || ''
        if (name || p?.avatar) profiles[id] = { name, avatar: p?.avatar || '', phone: p?.phoneNumber || '' }
      }
      return profiles
    },
    addFriend: (userId, message) => api.sendFriendRequest(message, userId),
    /** 'friend', 'pending' (a request either way is waiting) or 'none'. */
    async friendStatus(userId) {
      const s = await api.getFriendRequestStatus(userId)
      return s?.is_friend ? 'friend' : s?.is_requested || s?.is_requesting ? 'pending' : 'none'
    },
    acceptFriend: (userId) => api.acceptFriendRequest(userId),
    removeFriend: (userId) => api.removeFriend(userId),
    /** The name shown for this person in the account's Zalo ("tên gợi nhớ"). */
    setAlias: (userId, alias) => api.changeFriendAlias(alias, userId),
  }
}

async function nameOf(api) {
  try {
    const info = await api.fetchAccountInfo()
    return info?.profile?.displayName || info?.displayName || undefined
  } catch {
    return undefined
  }
}

export const zaloAdapter = {
  /** QR login. `onQr(dataUrl)` is called for each new QR; resolves once the phone confirms. */
  async loginQR({ proxy, onQr }) {
    let session
    let displayName
    let retries = 0
    const api = await new Zalo(options(proxy)).loginQR({}, (event) => {
      switch (event.type) {
        case LoginQRCallbackEventType.QRCodeGenerated:
          onQr(`data:image/png;base64,${event.data.image}`)
          break
        case LoginQRCallbackEventType.QRCodeExpired:
          if (retries++ < QR_RETRIES) event.actions.retry()
          else event.actions.abort()
          break
        case LoginQRCallbackEventType.QRCodeScanned:
          displayName = event.data.display_name
          break
        case LoginQRCallbackEventType.QRCodeDeclined:
          event.actions.abort()
          break
        case LoginQRCallbackEventType.GotLoginInfo:
          session = { cookie: event.data.cookie, imei: event.data.imei, userAgent: event.data.userAgent }
          break
      }
    })
    if (!api || !session) throw new Error('QR login was not completed')
    return client(api, displayName ?? (await nameOf(api)), session)
  },

  /** Login with a stored session. */
  async loginSession({ session, proxy }) {
    const api = await new Zalo(options(proxy)).login(session)
    return client(api, await nameOf(api), undefined)
  },
}
