// Maps zca-js listener messages to the hub's inbound message shape.

/** zca-js ThreadType.User and ThreadType.Group */
export const USER_THREAD = 0
export const GROUP_THREAD = 1
/** Group chats go to the hub as `group:<group id>`, so they never collide with a user id. */
export const GROUP_PREFIX = 'group:'

const PLACEHOLDERS = { 'chat.sticker': '[Sticker]', 'chat.gif': '[GIF]', 'chat.location.new': '[Location]', 'chat.recommended': '[Contact card]', 'chat.doodle': '[Drawing]' }

/** Text for a message with nothing readable (a card, a wave from a stranger…), so it is never dropped. */
function placeholder(msgType, content) {
  if (PLACEHOLDERS[msgType]) return PLACEHOLDERS[msgType]
  return '[Message]'
}

/** Zalo's picture of a sticker by its id; anyone may load it. */
const STICKER_PICTURE = 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc'

/** A sticker as an attachment: its picture, with what sending it takes after the `#`; null when it has no id. */
export function toSticker(id, cateId, type) {
  if (!(Number(id) > 0)) return null
  return { name: 'sticker', url: `${STICKER_PICTURE}?eid=${Number(id)}&size=130#cate=${Number(cateId) || 0}&type=${Number(type) || 0}`, mime: 'image/png' }
}

/** The sticker (as zca-js sends it) behind an attachment made by `toSticker`, or null for any other. */
export function stickerOf(attachment) {
  const [, id, cateId, type] = /^(?:.+)\?eid=(\d+)&size=130#cate=(\d+)&type=(\d+)$/.exec(attachment?.url ?? '') ?? []
  if (!attachment?.url?.startsWith(STICKER_PICTURE + '?') || !Number(type)) return null
  return { id: Number(id), cateId: Number(cateId), type: Number(type) }
}

const isSticker = (content) => Boolean(content) && typeof content === 'object' && 'catId' in content

const PHONE = /(?:\+?84|0)(?:[\s.-]?\d){8,10}/

/** Zalo's reaction codes as emoji; the first six are the ones Zalo offers first, and staff can send. */
const REACTIONS = {
  '/-heart': '❤️', '/-strong': '👍', ':>': '😆', ':o': '😮', ':-((': '😭', ':-h': '😡',
  ':-*': '😘', ":')": '😂', '/-shit': '💩', '/-rose': '🌹', '/-break': '💔', '/-weak': '👎', ';xx': '😍', ';-/': '😕',
  ';-)': '😉', '/-li': '☀️', '/-bd': '🎂', '/-bome': '💣', '/-ok': '👌', '/-v': '✌️', '/-thanks': '🙏', '/-punch': '👊',
  '_()_': '🙏', '/-no': '🙅', '/-loveu': '🤟', '--b': '😢', ':((': '😢', 'x-)': '😎', '8-)': '🤓', ';-d': '😁', 'b-)': '😎',
  ':--|': '😐', 'p-(': '😞', ':-bye': '👋', '|-)': '😴', ':handclap': '👏', '>-|': '😠', ':-o': '😲', ';-s': '😳', ';-a': '😨',
  ':-<': '😢', ':))': '😂', '$-)': '🤑', '/-beer': '🍺',
}
/** The Zalo code of an emoji staff can send ('' takes the reaction back), or undefined. */
export const reactionCode = (emoji) => emoji === '' ? '' : Object.keys(REACTIONS).find((code) => REACTIONS[code] === emoji)

/** A zca-js reaction event as `{ msg_id, user_id, emoji }`, or null. An emoji we have no picture for shows as 👍. */
export function toReaction(event) {
  const target = event?.data?.content?.rMsg?.[0]?.gMsgID
  if (!target) return null
  const code = String(event.data.content.rIcon ?? '')
  return { msg_id: String(target), user_id: event.isSelf ? 'me' : String(event.data.uidFrom), emoji: code === '' ? '' : REACTIONS[code] ?? '👍' }
}

/** The Zalo id of the message a zca-js "undo" event (or the same notice among older messages) takes back, or ''. */
export const undoneId = (event) => {
  const content = event?.data?.content
  return content && typeof content === 'object' && 'deleteMsg' in content && content.globalMsgId ? String(content.globalMsgId) : ''
}

/**
 * A zca-js friend or group event that pins or unpins a message (or a note or poll of a group), or null.
 * `actor_id` is who did it, 'me' for our own account.
 * @param {{ data: Record<string, any>, threadId: string, isSelf: boolean }} event
 * @param {'pin' | 'unpin'} change
 */
export function toPin(event, change, group, ownId) {
  const data = event?.data ?? {}
  const topic = data.topic ?? data.groupTopic
  const topicId = topic?.id ?? topic?.topicId
  if (!topicId || !event.threadId) return null
  const actor = String(data.actorId ?? data.sourceId ?? '')
  // In a 1:1 chat the thread is the other person, never ourselves.
  const thread = !group && ownId && String(event.threadId) === ownId ? actor : String(event.threadId)
  const pin = {
    thread_id: group ? GROUP_PREFIX + thread : thread,
    topic_id: String(topicId),
    pinned: change === 'pin',
    actor_id: event.isSelf ? 'me' : actor,
  }
  if (change !== 'pin') return pin
  let params = topic.params
  if (typeof params === 'string') {
    try { params = JSON.parse(params) } catch { params = {} }
  }
  params ??= {}
  const id = (value) => (value && String(value) !== '0' ? String(value) : undefined)
  const text = (value) => (typeof value === 'string' && value ? value : undefined)
  return {
    ...pin,
    ...(data.oldTopic?.topicId ? { replaces: String(data.oldTopic.topicId) } : {}),
    message: {
      msg_id: id(params.global_msg_id), cli_msg_id: id(params.client_msg_id),
      name: text(params.senderName), text: text(params.title), image: /^https?:\/\//.test(params.thumb) ? params.thumb : undefined,
    },
  }
}

/** The phone number written in a name ("Khách Quen - 0900000001"), or ''. */
export const phoneIn = (name) => String(name ?? '').match(PHONE)?.[0].replace(/\D/g, '') ?? ''

/** A shared contact card (Zalo turns a typed phone number into one): its name and phone, never its QR or avatar link. */
function contactCard(content) {
  let params = content.params
  if (typeof params === 'string') {
    try { params = JSON.parse(params) } catch { params = {} }
  }
  const phone = [params?.phone, params?.phoneNumber, content.description, content.title]
    .map(value => (typeof value === 'string' ? value.match(PHONE)?.[0] : undefined)).find(Boolean)
  const name = typeof content.title === 'string' && content.title !== phone ? content.title : undefined
  return ['[Contact card]', name, phone].filter(Boolean).join(' ')
}

/** Zalo's own card when someone accepts a friend request ("Minh - 0387… đã đồng ý kết bạn"): nobody wrote it. */
const FRIEND_ACCEPTED = /đồng ý kết bạn|đã trở thành bạn|accepted (?:your|the) friend request|are now friends/i
export const isFriendNotice = (content) => Boolean(content) && typeof content === 'object' &&
  [content.title, content.description].some((text) => typeof text === 'string' && FRIEND_ACCEPTED.test(text))

/**
 * Zalo's call log, which comes as a `chat.recommended` card like a contact card: '[Missed call]', or '[Call m:ss]'
 * for one that was answered; null for anything else.
 */
export function callLog(content) {
  if (!content || typeof content !== 'object') return null
  const action = String(content.action ?? '')
  let params = content.params
  if (typeof params === 'string') {
    try { params = JSON.parse(params) } catch { params = {} }
  }
  params = params && typeof params === 'object' ? params : {}
  const call = /call/i.test(action) || 'calltype' in params || 'callType' in params || content.title === 'sendBubbleMessage'
  if (!call) return null
  const seconds = Math.floor(Number(params.duration))
  if (/miss/i.test(action) || !(seconds > 0)) return '[Missed call]'
  return `[Call ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}]`
}

/** The message a reply quotes, as the phone shows it above the reply: who wrote it, its text or picture; or null. */
function quoted(quote) {
  if (!quote || typeof quote !== 'object') return null
  const parse = (value) => {
    try { return JSON.parse(value) ?? {} } catch { return {} }
  }
  const msg = typeof quote.msg === 'string' ? quote.msg.trim() : ''
  // What is not plain text (a photo, a file, a card) comes as JSON, in `attach` or in the text itself.
  const attach = { ...parse(quote.attach), ...(msg.startsWith('{') ? parse(msg) : {}) }
  const image = isSticker(attach) ? toSticker(attach.id, attach.catId, attach.type)?.url : [attach.thumb, attach.thumbUrl, attach.normalUrl, attach.oriUrl].find((url) => /^https?:\/\//.test(url))
  const text = isSticker(attach) ? undefined : [attach.title && msg.startsWith('{') ? attach.title : msg, attach.title, attach.description].find((t) => typeof t === 'string' && t)
  const id = (value) => (value && String(value) !== '0' ? String(value) : undefined)
  return { msg_id: id(quote.globalMsgId), cli_msg_id: id(quote.cliMsgId), name: quote.fromD || undefined, text, image }
}

/**
 * A message the hub wants quoted, as zca-js takes it.
 * @param {{ msg_id: string, cli_msg_id: string, ts: number, text?: string, attachment?: { name: string, url: string, mime?: string } }} quote
 * @param {string} uid who wrote it
 */
export function toQuote(quote, uid) {
  const { attachment } = quote
  const base = { uidFrom: uid, msgId: String(quote.msg_id), cliMsgId: String(quote.cli_msg_id), ts: String(quote.ts), ttl: 0 }
  if (!attachment) return { ...base, content: quote.text ?? '', msgType: 'webchat' }
  const sticker = stickerOf(attachment)
  if (sticker) return { ...base, content: { id: sticker.id, catId: sticker.cateId, type: sticker.type }, msgType: 'chat.sticker' }
  // What came from Zalo is named by its type; our own uploads have a file name and a link only the hub knows.
  const type = /^(chat|share)\.[a-z.]+$/.test(attachment.name) ? attachment.name : attachment.mime?.startsWith('image/') ? 'chat.photo' : 'share.file'
  const href = /^https?:\/\//.test(attachment.url) ? attachment.url : ''
  return { ...base, content: { title: quote.text ?? '', description: '', href, thumb: href }, msgType: type }
}

const isCard = (msgType, content) => msgType === 'chat.recommended' || /^recomm?end?ed\.user$/.test(String(content?.action ?? ''))

/**
 * @param {{ type: number, isSelf: boolean, threadId: string, data: Record<string, any> }} message
 * @returns {null | { msg_id: string, thread_id: string, from_me: boolean, sender_name?: string, text?: string, attachments: {name: string, url: string}[], ts?: number }}
 */
export function toInbound(message) {
  // 1:1 and group chats. Our own messages (`isSelf`: sent from the phone, Zalo PC or this connector) come as `from_me`.
  if (message.type !== USER_THREAD && message.type !== GROUP_THREAD) return null
  const group = message.type === GROUP_THREAD
  const data = message.data ?? {}
  if (!data.msgId) return null
  const content = data.content
  // The friendship itself reaches the hub as a friend event; the card needs no answer.
  if (isFriendNotice(content) || undoneId(message)) return null
  let text
  const attachments = []
  if (typeof content === 'string') {
    text = content
  } else if (callLog(content)) {
    text = callLog(content)
  } else if (content && typeof content === 'object' && isCard(data.msgType, content)) {
    text = contactCard(content)
  } else if (isSticker(content)) {
    attachments.push(...[toSticker(content.id, content.catId, content.type)].filter(Boolean))
    if (!attachments.length) text = '[Sticker]'
  } else if (content && typeof content === 'object') {
    text = content.title || content.description || undefined
    const url = content.href || content.thumb
    if (typeof url === 'string' && url) attachments.push({ name: String(data.msgType || 'file'), url })
  }
  if (!text && attachments.length === 0) text = placeholder(data.msgType, content)
  const ts = Number(data.ts)
  const quote = quoted(data.quote)
  return {
    msg_id: String(data.msgId),
    thread_id: group ? GROUP_PREFIX + message.threadId : String(message.threadId),
    from_me: Boolean(message.isSelf),
    // Zalo's client id of the message: needed to react to it, or recall our own.
    ...(data.cliMsgId ? { cli_msg_id: String(data.cliMsgId) } : {}),
    // On our own messages dName is our name, not the customer's. In a group it is the member who wrote.
    sender_name: message.isSelf ? undefined : data.dName || undefined,
    text,
    attachments,
    ...(quote ? { quote } : {}),
    ...(data.uidFrom && Number.isFinite(ts) ? { meta: { uid: String(data.uidFrom), ts } } : {}),
    ts: Number.isFinite(ts) ? ts : undefined,
  }
}

/** What a photo, video, voice note or file is among synced messages, which name their type by a number only. */
function syncedKind(type, content) {
  let params = content.params
  if (typeof params === 'string') {
    try { params = JSON.parse(params) } catch { params = {} }
  }
  if (type === 44 || params?.video_width) return 'chat.video.msg'
  if (type === 31 || params?.m4a) return 'chat.voice'
  return type === 46 ? 'share.file' : 'file'
}

/**
 * A message from zca-js `syncMessages` as a hub history item, or null.
 * @param {string} threadId hub thread id: a user id, or `group:<id>`
 * @param {{ msgId: string, cliMsgId: string, uidFrom: string | null, ts: number, msgType: number, content: string }} m
 * @param {string} ownId our account's user id
 * @param {boolean} [group] a group chat: the item names who wrote (`sender_id`, its name looked up later)
 */
export function fromSynced(threadId, m, ownId, group = false) {
  // The global id is what live messages carry; "0" means the phone has none.
  const msgId = m?.msgId && m.msgId !== '0' ? String(m.msgId) : m?.cliMsgId ? `cli-${m.cliMsgId}` : ''
  if (!msgId || !threadId) return null
  const raw = typeof m.content === 'string' ? m.content : ''
  let text
  const attachments = []
  let parsed = null
  if (raw.startsWith('{')) {
    try { parsed = JSON.parse(raw) } catch { parsed = null }
  }
  if (isFriendNotice(parsed) || undoneId({ data: { content: parsed } })) return null
  if (callLog(parsed)) {
    text = callLog(parsed)
  } else if (parsed && typeof parsed === 'object' && isCard(undefined, parsed)) {
    text = contactCard(parsed)
  } else if (isSticker(parsed)) {
    attachments.push(...[toSticker(parsed.id, parsed.catId, parsed.type)].filter(Boolean))
    if (!attachments.length) text = '[Sticker]'
  } else if (parsed && typeof parsed === 'object') {
    text = parsed.title || parsed.description || undefined
    const url = parsed.href || parsed.thumb
    if (typeof url === 'string' && url) attachments.push({ name: syncedKind(Number(m.msgType), parsed), url })
    if (!text && !attachments.length) text = placeholder(undefined, parsed)
  } else {
    text = raw.trim() || undefined
  }
  const ts = Number(m.ts)
  if ((!text && !attachments.length) || !Number.isFinite(ts)) return null
  const quote = quoted(m.meta?.quote)
  const from = m.uidFrom == null ? null : String(m.uidFrom)
  return {
    msg_id: msgId,
    thread_id: String(threadId),
    from_me: ownId ? from === String(ownId) : from !== null && from !== String(threadId),
    ...(group && from ? { sender_id: from } : {}),
    ...(m.msgId && m.msgId !== '0' && m.cliMsgId ? { cli_msg_id: String(m.cliMsgId) } : {}),
    text,
    attachments,
    ...(quote ? { quote } : {}),
    ...(from ? { meta: { uid: from, ts } } : {}),
    ts,
  }
}

/**
 * Zalo tags for each "@Name" in `text` where Name is a member of the group (case aside; the longest name wins), so
 * the member is really tagged and notified rather than just named.
 * @param {string} text
 * @param {{ id: string, name: string }[]} members
 * @returns {{ pos: number, len: number, uid: string }[]}
 */
export function findMentions(text, members) {
  const named = (members ?? [])
    .filter((m) => m?.id && String(m.name ?? '').trim())
    .map((m) => ({ uid: String(m.id), name: String(m.name).trim().toLocaleLowerCase('vi') }))
    .sort((a, b) => b.name.length - a.name.length)
  const lower = String(text ?? '').toLocaleLowerCase('vi')
  const word = /[\p{L}\p{N}_]/u
  const found = []
  for (let at = lower.indexOf('@'); at !== -1; at = lower.indexOf('@', at + 1)) {
    // "an@example.com" is an address, not a tag.
    if (at > 0 && word.test(lower[at - 1])) continue
    const member = named.find((m) => lower.startsWith(m.name, at + 1) && !word.test(lower[at + 1 + m.name.length] ?? ''))
    if (!member) continue
    found.push({ pos: at, len: member.name.length + 1, uid: member.uid })
    at += member.name.length
  }
  return found
}

/** The text to send: the reply plus any attachment links (Zalo needs uploads for real files). */
export function outgoingText({ text, attachments }) {
  const parts = []
  if (text) parts.push(text)
  for (const a of attachments ?? []) if (a?.url) parts.push(a.url)
  return parts.join('\n')
}

const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'application/pdf': 'pdf' }

/** A file name with an extension, which zca-js requires for uploads. */
export function uploadName(name, mime) {
  const base = String(name || 'file').replace(/[\\/]/g, '_')
  return /\.[A-Za-z0-9]{1,5}$/.test(base) ? base : `${base}.${EXTENSIONS[mime] ?? 'bin'}`
}

/** `{ width, height }` read from a PNG, GIF, JPEG or WebP header; `{}` for anything else. Zalo needs them for photos. */
export function imageSize(data) {
  const b = Buffer.from(data)
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16)
    if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21)
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
    }
    if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue }
      const marker = b[i + 1]
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) }
      }
      i += 2 + b.readUInt16BE(i + 2)
    }
  }
  return {}
}
