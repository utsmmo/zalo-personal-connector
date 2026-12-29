import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { createCipheriv, randomBytes } from 'node:crypto'
import http from 'node:http'
import { test } from 'node:test'
import { CookieJar } from 'tough-cookie'
import { WebSocketServer } from 'ws'
// zca-js does not export it, and the connection is only as good as it works with the real one.
import { Listener } from '../node_modules/zca-js/dist/apis/listen.js'
import { request as zcaRequest } from '../node_modules/zca-js/dist/utils.js'
import { createConnector, hubClient } from '../src/app.js'
import { connection } from '../src/connection.js'
import { client as zaloClient, labelThread, proxyFetch } from '../src/zalo.js'
import { findMentions, fromSynced, imageSize, outgoingText, phoneIn, uploadName, toInbound, toQuote } from '../src/map.js'

const TOKEN = 'tok'
const ID = '01940000-0000-7000-8000-000000000301'

const STICKER = { name: 'sticker', url: 'https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=1&size=130#cate=2&type=7', mime: 'image/png' }

function fakeHub(accounts = []) {
  const calls = []
  return {
    calls,
    accounts: async () => accounts,
    status: async (id, body) => calls.push(['status', id, body]),
    message: async (id, body) => calls.push(['message', id, body]),
    ack: async (id, body) => calls.push(['ack', id, body]),
    sent: async (id, body) => calls.push(['sent', id, body]),
    friend: async (id, body) => calls.push(['friend', id, body]),
    history: async (id, body) => { calls.push(['history', id, body]); return { imported: body.messages?.length ?? 0 } },
  }
}

function fakeClient(session) {
  const handlers = {}
  const sent = []
  return {
    displayName: 'Lễ tân',
    session,
    sent,
    handlers,
    started: false,
    onMessage: (cb) => (handlers.message = cb),
    onDelivered: (cb) => (handlers.delivered = cb),
    onSeen: (cb) => (handlers.seen = cb),
    onClosed: (cb) => (handlers.closed = cb),
    onFriend: (cb) => (handlers.friend = cb),
    pendingRequests: [],
    async friendRequests() { return this.pendingRequests },
    start() { this.started = true },
    stop() { this.stopped = true },
    async send(threadId, text) {
      sent.push([threadId, text])
      return ['9001']
    },
    recalled: [],
    async recall(threadId, msgId, cliMsgId) {
      this.recalled.push([threadId, msgId, cliMsgId])
    },
  }
}

async function start(deps) {
  const connector = createConnector({ token: TOKEN, log: () => {}, ...deps })
  connector.server.listen(0, '127.0.0.1')
  await once(connector.server, 'listening')
  const base = `http://127.0.0.1:${connector.server.address().port}`
  const call = (method, path, body, token = TOKEN) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    })
  return { ...connector, call }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

test('maps 1:1 messages, ours as from_me, and group messages under group:<id>', () => {
  const data = { msgId: '1', dName: 'Khách', content: 'Xin chào', ts: '1765180800000', msgType: 'webchat' }
  assert.deepEqual(toInbound({ type: 0, isSelf: false, threadId: 'u1', data }), {
    msg_id: '1', thread_id: 'u1', from_me: false, sender_name: 'Khách', text: 'Xin chào', attachments: [], ts: 1765180800000,
  })
  const group = toInbound({ type: 1, isSelf: false, threadId: 'g1', data })
  assert.equal(group.thread_id, 'group:g1')
  assert.equal(group.sender_name, 'Khách', 'the member who wrote')
  assert.equal(toInbound({ type: 2, isSelf: false, threadId: 'x', data }), null)
  const mine = toInbound({ type: 0, isSelf: true, threadId: 'u1', data })
  assert.equal(mine.from_me, true)
  assert.equal(mine.sender_name, undefined)
  const photo = toInbound({ type: 0, isSelf: false, threadId: 'u1',
    data: { msgId: '2', msgType: 'chat.photo', content: { href: 'https://f/p.jpg', title: '' } } })
  assert.deepEqual(photo.attachments, [{ name: 'chat.photo', url: 'https://f/p.jpg' }])
  assert.equal(outgoingText({ text: 'Ảnh phòng', attachments: [{ url: 'https://f/r.jpg' }] }), 'Ảnh phòng\nhttps://f/r.jpg')
})

test('videos, voice notes and files keep their kind, live and synced', () => {
  const video = { title: '', description: '', href: 'https://video.example/abc', thumb: 'https://photo.example/t.jpg', params: '{"duration":9000}' }
  const live = toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: 'v1', msgType: 'chat.video.msg', ts: '1', content: video } })
  assert.deepEqual(live.attachments, [{ name: 'chat.video.msg', url: video.href }])
  const synced = (msgType, content) => fromSynced('u1', { msgId: 'v2', uidFrom: 'u1', ts: 2, msgType, content: JSON.stringify(content) }, 'me').attachments[0].name
  assert.equal(synced(44, video), 'chat.video.msg')
  assert.equal(synced(1, { ...video, params: '{"video_width":720}' }), 'chat.video.msg')
  assert.equal(synced(31, { href: 'https://voice.example/a' }), 'chat.voice')
  assert.equal(synced(46, { title: 'gia.pdf', href: 'https://file.example/a' }), 'share.file')
  assert.equal(synced(32, { href: 'https://photo.example/a.jpg' }), 'file')
})

test('a contact card shows its name and phone, not a link', () => {
  const card = { msgId: 'c1', msgType: 'chat.recommended', dName: 'Khach Hang', ts: '1',
    content: { title: 'Khach Hang', description: '', href: 'https://qr.zalo.me/x', thumb: 'https://ava/x.jpg', action: 'recommened.user',
      params: JSON.stringify({ phone: '0912 345 678', contactUid: '99' }) } }
  const inbound = toInbound({ type: 0, isSelf: false, threadId: 'u1', data: card })
  assert.equal(inbound.text, '[Contact card] Khach Hang 0912 345 678')
  assert.deepEqual(inbound.attachments, [])
  const synced = fromSynced('u1', { msgId: 'c2', uidFrom: 'u1', ts: 2, msgType: 6,
    content: JSON.stringify({ title: 'Lan', description: '+84 987654321', action: 'recommened.user', href: 'https://qr' }) }, 'me')
  assert.equal(synced.text, '[Contact card] Lan +84 987654321')
  assert.deepEqual(synced.attachments, [])
})

test('QR login reports the QR and session, forwards messages, sends replies, logs out', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i', cookie: [], userAgent: 'UA' })
  let loginArgs
  const zalo = {
    async loginQR(args) {
      loginArgs = args
      args.onQr('data:image/png;base64,QR')
      await tick()
      return client
    },
  }
  const c = await start({ hub, zalo })
  t.after(() => c.server.close())

  assert.equal((await c.call('POST', '/send', {}, 'wrong')).status, 401)
  assert.equal((await c.call('POST', '/send', { channel_id: ID, thread_id: 'u1', text: 'x' })).status, 409)

  assert.equal((await c.call('POST', `/accounts/${ID}/login`, { proxy: 'http://u:p@127.0.0.1:3128' })).status, 202)
  await tick()
  await tick()
  assert.equal(loginArgs.proxy, 'http://u:p@127.0.0.1:3128')
  assert.deepEqual(hub.calls.slice(0, 2), [
    ['status', ID, { status: 'qr_required', qr: 'data:image/png;base64,QR' }],
    ['status', ID, { status: 'connected', session: client.session, display_name: 'Lễ tân' }],
  ])
  assert.ok(client.started)

  client.handlers.message({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '5', content: 'Còn phòng?' } })
  await tick()
  assert.deepEqual(hub.calls[2], ['message', ID, { msg_id: '5', thread_id: 'u1', from_me: false, sender_name: undefined, text: 'Còn phòng?', attachments: [], ts: undefined }])

  // A reply typed on the phone reaches the hub as ours.
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId: '6', content: 'Dạ chào anh' } })
  await tick()
  assert.deepEqual(hub.calls[3], ['message', ID, { msg_id: '6', thread_id: 'u1', from_me: true, sender_name: undefined, text: 'Dạ chào anh', attachments: [], ts: undefined }])

  const sent = await c.call('POST', '/send', { channel_id: ID, thread_id: 'u1', text: 'Dạ còn' })
  assert.equal(sent.status, 200)
  assert.deepEqual(await sent.json(), { msg_id: '9001' })
  assert.deepEqual(client.sent, [['u1', 'Dạ còn']])
  // Zalo echoes what the hub just sent; the hub stored it already.
  const before = hub.calls.length
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId: '9001', content: 'Dạ còn' } })
  await tick()
  assert.equal(hub.calls.length, before)
  // Its copy under another id is an echo too; something else typed on the phone right after is not.
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId: '9002', content: 'Dạ còn' } })
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId: '9003', content: 'Anh gửi em số phòng nhé' } })
  await tick()
  assert.deepEqual(hub.calls.slice(before).map(([kind, , body]) => [kind, body.msg_id, body.from_me]), [['message', '9003', true]])

  // Kicked from another device: staff must scan again.
  client.handlers.closed(3003)
  await tick()
  assert.deepEqual(hub.calls.at(-1), ['status', ID, { status: 'needs_login', clear_session: true }])

  assert.equal((await c.call('DELETE', `/accounts/${ID}`)).status, 204)
  assert.equal((await c.call('POST', '/send', { channel_id: ID, thread_id: 'u1', text: 'x' })).status, 409)
})

test('boot restores stored sessions; a refused session asks for a new login', async (t) => {
  const good = '01940000-0000-7000-8000-000000000302'
  const bad = '01940000-0000-7000-8000-000000000303'
  const hub = fakeHub([
    { channel_id: good, session: { imei: 'ok' }, proxy: null },
    { channel_id: bad, session: { imei: 'expired' }, proxy: null },
  ])
  const zalo = {
    async loginSession({ session }) {
      if (session.imei === 'ok') return fakeClient()
      const error = new Error('session expired')
      error.name = 'ZaloApiError'
      throw error
    },
  }
  const c = await start({ hub, zalo })
  t.after(() => c.server.close())
  assert.equal(await c.boot(), 2)
  await tick()
  assert.ok(c.clients.has(good))
  assert.deepEqual(
    hub.calls.map(([, id, body]) => [id, body.status, body.clear_session ?? false]).sort(),
    [[bad, 'needs_login', true], [good, 'connected', false]].sort(),
  )
})

test('a connection Zalo closed is opened again with the stored session', async (t) => {
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  const logins = []
  const zalo = { async loginSession({ session }) { const client = fakeClient(); logins.push([session, client]); return client } }
  const c = await start({ hub, zalo, reopenMs: 5 })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  const [, first] = logins[0]
  first.handlers.closed(1006)
  await tick()
  await tick()
  assert.equal(logins.length, 2, 'logged in again')
  assert.deepEqual(logins[1][0], { imei: 'ok' })
  assert.ok(logins[1][1].started)
  assert.equal(c.clients.get(ID), logins[1][1])
  assert.deepEqual(hub.calls.map(([, , body]) => body.status), ['connected', 'offline', 'connected'])
})

test('finds @Name tags of group members, the longest name first, and skips addresses', () => {
  const members = [{ id: '1', name: 'Phương' }, { id: '2', name: 'Phương Anh' }, { id: '3', name: 'An Quỳnh' }]
  const text = 'Nhờ @Phương Anh duyệt, @an quỳnh xem, @Phương ơi; mail an@Phương.vn; @Ai đó'
  assert.deepEqual(findMentions(text, members), [
    { pos: 4, len: 11, uid: '2' },
    { pos: 23, len: 9, uid: '3' },
    { pos: 38, len: 7, uid: '1' },
  ])
  assert.deepEqual(findMentions('@Phương Anhn', members), [{ pos: 0, len: 7, uid: '1' }], 'a whole name only')
  assert.deepEqual(findMentions('không tag', members), [])
})

test('group replies tag members for real; the members are listed for the composer', async (t) => {
  const client = fakeClient({ imei: 'ok' })
  let asked = 0
  client.ownId = '99'
  client.members = async () => { asked++; return [{ id: '77', name: 'Phương Anh', avatar: '' }, { id: '99', name: 'My Shop', avatar: '' }] }
  client.send = async (threadId, text, files, mentions) => { client.sent.push([threadId, text, mentions]); return '9001' }
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()

  assert.equal((await c.call('POST', '/send', { channel_id: ID, thread_id: 'group:g1', text: 'Nhờ @Phương Anh duyệt' })).status, 200)
  assert.equal((await c.call('POST', '/send', { channel_id: ID, thread_id: 'u1', text: 'Chào @Phương Anh' })).status, 200)
  assert.deepEqual(client.sent, [
    ['group:g1', 'Nhờ @Phương Anh duyệt', [{ pos: 4, len: 11, uid: '77' }]],
    ['u1', 'Chào @Phương Anh', []],
  ])

  const listed = await c.call('POST', `/accounts/${ID}/actions/group_members`, { thread_id: 'group:g1' })
  assert.deepEqual(await listed.json(), { members: [{ id: '77', name: 'Phương Anh', avatar: '' }, { id: '99', name: 'My Shop', avatar: '', self: true }] })
  assert.equal(asked, 1, 'the list is reused')
  assert.equal((await c.call('POST', `/accounts/${ID}/actions/group_members`, { thread_id: 'u1' })).status, 400)
})

test('group members come from the full list, then from member ids and versioned ids', async () => {
  const asked = []
  const api = {
    listener: {},
    getGroupInfo: async () => ({ gridInfoMap: { g1: {
      currentMems: [{ id: '1', dName: 'Phương Anh', avatar: 'a' }],
      memberIds: [],
      memVerList: ['1_3', '2_0', '3_5'],
    } } }),
    getGroupMembersInfo: async (ids) => {
      asked.push(ids)
      return { profiles: { '2_0': { id: '2', displayName: 'An Quỳnh', avatar: '' }, '3_0': { id: '3', zaloName: 'An', avatar: '' } } }
    },
  }
  const members = await zaloClient(api, 'x').members('group:g1')
  assert.deepEqual(asked, [['2', '3']])
  assert.deepEqual(members.map((m) => [m.id, m.name]), [['1', 'Phương Anh'], ['2', 'An Quỳnh'], ['3', 'An']])
})

test('each new socket catches up messages Zalo never pushed; sockets are refreshed; no answer logs in again', async (t) => {
  const now = Date.now()
  const msg = (msgId, threadId, ts, type = 0) => ({ type, isSelf: false, threadId, data: { msgId, content: 'hi ' + msgId, ts: String(ts), dName: 'Khách' } })
  const logins = []
  let answers = [
    [msg('1', 'u1', now - 1000), msg('2', 'u2', now - 60 * 60_000), msg('3', 'g9', now - 2000, 1),
      // u3 waited an hour and nobody answered: new mail. u4 was answered from the phone; u5 wrote two days ago.
      msg('5', 'u3', now - 60 * 60_000), msg('6', 'u4', now - 60 * 60_000),
      { ...msg('7', 'u4', now - 30 * 60_000), isSelf: true }, msg('8', 'u5', now - 48 * 60 * 60_000)],
    [msg('1', 'u1', now - 1000), msg('4', 'u1', now - 500)],
  ]
  const zalo = {
    async loginSession() {
      const client = fakeClient()
      client.recent = async () => {
        const next = answers.shift()
        if (!next) throw new Error('Zalo did not answer')
        return next
      }
      client.onConnected = (cb) => (client.handlers.connected = cb)
      client.refreshed = 0
      client.refresh = () => { client.refreshed++; client.handlers.connected() }
      client.start = () => { client.started = true; client.handlers.connected?.() }
      logins.push(client)
      return client
    },
  }
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  const c = await start({ hub, zalo, refreshMs: 80, catchUpDelayMs: 40, reopenMs: 5 })
  t.after(() => { answers = []; c.server.close() })
  await c.boot()
  await tick()
  // Pushed live: never sent again.
  logins[0].handlers.message(msg('3', 'g9', now - 2000, 1))
  await new Promise((resolve) => setTimeout(resolve, 400))
  const sent = hub.calls.filter(([kind]) => kind === 'message' || kind === 'history')
  assert.deepEqual(sent.map(([kind, , body]) => kind === 'history' ? ['history', body.messages.map((m) => m.msg_id)] : ['message', body.msg_id]), [
    ['message', '3'],
    ['history', ['8', '6', '7']],
    ['message', '2'],
    ['message', '5'],
    ['message', '1'],
    ['message', '4'],
  ])
  assert.equal(sent.find(([kind]) => kind === 'history')[2].catch_up, true)
  // Found by the check: the hub places it when it was written, not now.
  const late = sent.find(([, , body]) => body.msg_id === '1')[2]
  assert.equal(late.caught_up, true)
  assert.equal(sent[0][2].caught_up, undefined, 'a pushed message is live')
  assert.ok(logins[0].refreshed >= 2, 'the socket is refreshed')
  // The third socket gets no answer: the account logs in again.
  assert.ok(logins.length >= 2, 'logged in again')
  assert.ok(logins[0].stopped)
})

test('a caught-up message is timed on our clock, whatever the gap to Zalo\'s', async (t) => {
  const zaloNow = Date.now() - 5 * 60_000
  const msg = (msgId, ts) => ({ type: 0, isSelf: false, threadId: 'u1', data: { msgId, content: msgId, ts: String(ts), dName: 'Khách' } })
  const client = fakeClient({ imei: 'ok' })
  client.recent = async () => [msg('21', zaloNow - 60_000)]
  client.onConnected = (cb) => (client.handlers.connected = cb)
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  const c = await start({ hub, zalo: { loginSession: async () => client }, catchUpDelayMs: 5 })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  client.handlers.message(msg('22', zaloNow))
  client.handlers.connected()
  await new Promise((resolve) => setTimeout(resolve, 60))
  const late = hub.calls.find(([kind, , body]) => kind === 'message' && body.msg_id === '21')[2]
  const age = Date.now() - late.ts
  assert.ok(age >= 60_000 && age < 62_000, `a minute ago, not six (${age} ms)`)
})

test('a message the hub could not store is sent again by the next check', async (t) => {
  const now = Date.now()
  const phone = { type: 0, isSelf: true, threadId: 'u1', data: { msgId: '11', content: 'Dạ em gửi giá', ts: String(now) } }
  const client = fakeClient({ imei: 'ok' })
  client.recent = async () => [phone]
  client.onConnected = (cb) => (client.handlers.connected = cb)
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  let down = true
  hub.message = async (id, body) => {
    if (down) throw new Error('HTTP 502')
    hub.calls.push(['message', id, body])
  }
  const c = await start({ hub, zalo: { loginSession: async () => client }, catchUpDelayMs: 5, retryMs: [] })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  const stored = () => hub.calls.filter(([kind]) => kind === 'message').map(([, , body]) => [body.msg_id, body.from_me])
  const check = async () => { client.handlers.connected(); await new Promise((resolve) => setTimeout(resolve, 60)) }

  client.handlers.message(phone)
  await check()
  assert.deepEqual(stored(), [], 'the hub is down, for the check as well')
  down = false
  await check()
  await check()
  assert.deepEqual(stored(), [['11', true]], 'stored once')
})

test('reads photo sizes for Zalo uploads and names files with an extension', () => {
  const png = Buffer.alloc(24)
  png.writeUInt32BE(0x89504e47, 0)
  png.writeUInt32BE(640, 16)
  png.writeUInt32BE(480, 20)
  assert.deepEqual(imageSize(png), { width: 640, height: 480 })
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x01, 0xe0, 0x02, 0x80, 0, 0, 0, 0])
  assert.deepEqual(imageSize(jpeg), { width: 640, height: 480 })
  assert.deepEqual(imageSize(Buffer.from('%PDF-1.7')), {})
  assert.equal(uploadName('room', 'image/png'), 'room.png')
  assert.equal(uploadName('Bảng giá.pdf', 'application/pdf'), 'Bảng giá.pdf')
})

test('contact actions: find by phone, friends, throttled friend requests, accept', async (t) => {
  const client = fakeClient(undefined)
  const calls = []
  Object.assign(client, {
    async findUser(phone) {
      calls.push(['find', phone])
      if (phone === '0900000000') throw Object.assign(new Error('not found'), { name: 'ZaloApiError' })
      return { id: 'u9', name: 'Lan', avatar: 'a.jpg' }
    },
    friends: async () => [{ id: 'u1', name: 'An', avatar: '', phone: '' }],
    addFriend: async (id, msg) => calls.push(['add', id, msg]),
    friendStatus: async (id) => ({ u1: 'friend', u2: 'pending' })[id] ?? (id === 'u3' ? Promise.reject(new Error('x')) : 'none'),
    acceptFriend: async (id) => calls.push(['accept', id]),
    removeFriend: async (id) => calls.push(['remove', id]),
    friendsNow: new Set(['u1']),
    async setAlias(id, alias) {
      if (!this.friendsNow.has(id)) throw Object.assign(new Error('not friend'), { name: 'ZaloApiError' })
      calls.push(['alias', id, alias])
    },
  })
  const zalo = { loginSession: async () => client }
  const c = await start({ hub: fakeHub([{ channel_id: ID, session: {} }]), zalo })
  t.after(() => c.server.close())
  const act = (name, body) => c.call('POST', `/accounts/${ID}/actions/${name}`, body)

  assert.equal((await act('find', { phone: '0912' })).status, 409)
  await c.boot()
  await tick()

  assert.equal((await act('find', { phone: '12' })).status, 400)
  assert.deepEqual(await (await act('find', { phone: '0912 345 678' })).json(), { user: { id: 'u9', name: 'Lan', avatar: 'a.jpg', friend: 'none' } })
  assert.deepEqual(calls[0], ['find', '0912345678'])
  assert.deepEqual(await (await act('find', { phone: '0900000000' })).json(), { user: null })
  assert.deepEqual((await (await act('friends', {})).json()).friends[0].id, 'u1')

  // A friend, or someone with a request waiting, is not asked again and does not use up the gap.
  assert.deepEqual(await (await act('add_friend', { user_id: 'u1', alias: '  An - 0912  ' })).json(), { ok: true, status: 'friend', alias: 'set' })
  assert.deepEqual(await (await act('add_friend', { user_id: 'u2' })).json(), { ok: true, status: 'pending' })
  // Zalo names only friends: the name waits until the request is accepted.
  assert.deepEqual(await (await act('add_friend', { user_id: 'u9', message: 'Chào bạn', alias: 'Lan - 0912' })).json(), { ok: true, status: 'sent', alias: 'on_accept' })
  client.friendsNow.add('u9')
  client.handlers.friend({ user_id: 'u9', pending: false })
  await tick()
  const again = await act('add_friend', { user_id: 'u8' })
  assert.equal(again.status, 429)
  assert.equal((await again.json()).error, 'rate_limited')
  // When Zalo does not say, the request is sent (here: refused by the gap).
  assert.equal((await act('add_friend', { user_id: 'u3' })).status, 429)
  assert.equal((await act('accept_friend', { user_id: 'u7' })).status, 200)
  assert.equal((await act('remove_friend', { user_id: 'u1' })).status, 200)
  assert.deepEqual(await (await act('friend_status', { user_id: 'u2' })).json(), { status: 'pending' })
  assert.deepEqual(await (await act('friend_status', { user_id: 'u3' })).json(), { status: null }, 'Zalo did not say')
  assert.deepEqual(calls.slice(2), [['alias', 'u1', 'An - 0912'], ['add', 'u9', 'Chào bạn'], ['alias', 'u9', 'Lan - 0912'], ['accept', 'u7'], ['remove', 'u1']])
  assert.equal((await act('delete_everything', {})).status, 400)
})

test('Zalo\'s "accepted your friend request" card is not a message', () => {
  const card = { title: 'Minh - 0900000002 đã đồng ý kết bạn', href: 'https://x/ecard.png' }
  assert.equal(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '5', msgType: 'chat.ecard', content: card } }), null)
  assert.equal(fromSynced('u1', { msgId: '6', uidFrom: 'u1', ts: 1, content: JSON.stringify(card) }, 'me'), null)
  // Typed by a person, the same words are a message.
  assert.equal(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '7', content: 'mình đã đồng ý kết bạn rồi' } }).text, 'mình đã đồng ý kết bạn rồi')
})

test('Zalo\'s call log is a missed or answered call, not a contact card', () => {
  const missed = { title: 'sendBubbleMessage', action: 'recommened.misscall', params: '{"calltype":1,"duration":0}' }
  assert.equal(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '8', msgType: 'chat.recommended', content: missed } }).text, '[Missed call]')
  const answered = { title: 'sendBubbleMessage', action: 'recommened.calltime', params: '{"calltype":1,"duration":135}' }
  assert.equal(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '9', msgType: 'chat.recommended', content: answered } }).text, '[Call 2:15]')
  // Only the bubble title, as some calls come.
  assert.equal(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '10', msgType: 'chat.recommended', content: { title: 'sendBubbleMessage' } } }).text, '[Missed call]')
  assert.equal(fromSynced('u1', { msgId: '11', uidFrom: 'u1', ts: 1, content: JSON.stringify(answered) }, 'me').text, '[Call 2:15]')
  // A real contact card stays one.
  assert.match(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '12', msgType: 'chat.recommended', content: { title: 'Lan', description: '0912345678' } } }).text, /^\[Contact card\] Lan 0912345678$/)
})

test('maps synced history: own vs customer messages, ids, attachments', () => {
  assert.deepEqual(fromSynced('u1', { msgId: '7', cliMsgId: 'c7', uidFrom: 'me', ts: 100, msgType: 1, content: 'Dạ chào anh' }, 'me'),
    { msg_id: '7', thread_id: 'u1', from_me: true, cli_msg_id: 'c7', text: 'Dạ chào anh', attachments: [], meta: { uid: 'me', ts: 100 }, ts: 100 })
  assert.equal(fromSynced('u1', { msgId: '0', cliMsgId: 'c8', uidFrom: 'u1', ts: 101, content: 'Hi' }, 'me').msg_id, 'cli-c8')
  assert.equal(fromSynced('u1', { msgId: '9', uidFrom: 'u1', ts: 102, content: 'Hi' }, 'me').from_me, false)
  const photo = fromSynced('u1', { msgId: '10', uidFrom: 'u1', ts: 103, content: '{"href":"https://x/p.jpg","title":""}' }, 'me')
  assert.deepEqual(photo.attachments, [{ name: 'file', url: 'https://x/p.jpg' }])
  assert.equal(fromSynced('u1', { msgId: '11', uidFrom: 'u1', ts: 104, content: '' }, 'me'), null)
})

test('history sync posts batches then done; one sync at a time; errors are reported', async (t) => {
  const posted = []
  const hub = { ...fakeHub([{ channel_id: ID, session: {} }]), history: async (id, body) => posted.push(body) }
  const client = fakeClient(undefined)
  let release
  client.history = (from) => new Promise((resolve) => { release = () => resolve(Array.from({ length: 250 }, (_, i) => ({ msg_id: String(i), from }))) })
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  const sync = (body) => c.call('POST', `/accounts/${ID}/sync`, body)
  assert.equal((await sync({ from_ms: 1 })).status, 409)
  await c.boot()
  await tick()
  assert.equal((await sync({})).status, 400)
  assert.equal((await sync({ from_ms: 5 })).status, 202)
  assert.equal((await sync({ from_ms: 5 })).status, 429)
  release()
  await tick()
  assert.deepEqual(posted.map((p) => [p.messages?.length, p.done]), [[200, undefined], [50, undefined], [0, true]])
  // The phone never sends its messages: the friends (names) still reach the hub.
  client.history = async () => { throw new Error('phone offline') }
  client.friends = async () => [{ id: 'u7', name: 'Khach Hang', avatar: '', phone: '' }]
  client.labels = async () => { throw new Error('refused') }
  assert.equal((await sync({ from_ms: 5 })).status, 202)
  await tick()
  await tick()
  assert.deepEqual(posted.at(-1), { error: 'phone offline', friends: [{ id: 'u7', name: 'Khach Hang', avatar: '', phone: '' }], labels: [] })
})

test('messages carry the customer Zalo name and picture, looked up once', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  let lookups = 0
  client.profiles = async (ids) => {
    lookups++
    return Object.fromEntries(ids.map((id) => [id, { name: 'Khach Hang', avatar: 'https://s120-ava.zadn.vn/a.jpg' }]))
  }
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u7', data: { msgId: '31', content: 'Dạ em chào chị' } })
  client.handlers.message({ type: 0, isSelf: false, threadId: 'u7', data: { msgId: '32', content: 'ok' } })
  await tick()
  await tick()
  const messages = hub.calls.filter(([kind]) => kind === 'message').map(([, , body]) => body)
  assert.deepEqual(messages.map((m) => [m.msg_id, m.from_me, m.contact_name, m.contact_avatar]), [
    ['31', true, 'Khach Hang', 'https://s120-ava.zadn.vn/a.jpg'],
    ['32', false, 'Khach Hang', 'https://s120-ava.zadn.vn/a.jpg'],
  ])
  assert.equal(lookups, 1)
})

test('phone numbers of friends and in the names given to people reach the hub', async (t) => {
  assert.equal(phoneIn('Khách Quen - 0900000001'), '0900000001')
  assert.equal(phoneIn('Khách phòng 302'), '')
  const { phones } = zaloClient({
    listener: {},
    getAllFriends: async () => [{ userId: 'u1', phoneNumber: '84900000003' }, { userId: 'u2', phoneNumber: '' }],
    getAliasList: async () => ({ items: [{ userId: 'u2', alias: 'Khách Quen - 0900000001' }, { userId: 'u3', alias: 'Lan' }] }),
  }, 'me', {})
  const list = await phones()
  assert.deepEqual(list, [{ user_id: 'u2', phone: '0900000001' }, { user_id: 'u1', phone: '84900000003' }])
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  hub.phones = async (id, body) => hub.calls.push(['phones', id, body])
  const client = Object.assign(fakeClient({ imei: 'ok' }), { phones: async () => list })
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  assert.deepEqual(hub.calls.find(([kind]) => kind === 'phones'), ['phones', ID, list])
})

test('reports the Zalo ids of a sent reply and recalls it', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  // The person's picture goes with it: a chat the shop opened first has none yet.
  client.profiles = async () => ({ u1: { name: 'Huy', avatar: 'https://x/huy.jpg' } })
  const message_id = '01940000-0000-7000-8000-00000000aaaa'
  assert.equal((await c.call('POST', '/send', { message_id, channel_id: ID, thread_id: 'u1', text: 'Dạ' })).status, 200)
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId: '9001', cliMsgId: '1765', content: 'Dạ' } })
  await tick()
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'sent'),
    [['sent', ID, { message_id, msg_id: '9001', cli_msg_id: '1765', contact_name: 'Huy', contact_avatar: 'https://x/huy.jpg' }]])
  assert.equal(hub.calls.filter(([kind]) => kind === 'message').length, 0)

  const recalled = await c.call('POST', '/recall', { channel_id: ID, thread_id: 'u1', msg_id: '9001', cli_msg_id: '1765' })
  assert.equal(recalled.status, 200)
  assert.deepEqual(client.recalled, [['u1', '9001', '1765']])
  assert.equal((await c.call('POST', '/recall', { channel_id: ID, thread_id: 'u1', msg_id: '9001' })).status, 400)
})

test('every message a reply became is reported, so a recall takes all of them back', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  client.send = async () => ['1', '2', '3']
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  const message_id = '01940000-0000-7000-8000-00000000aaab'
  await c.call('POST', '/send', { message_id, channel_id: ID, thread_id: 'u1', text: 'Ảnh phòng' })
  for (const msgId of ['1', '2', '3']) client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId, cliMsgId: `c${msgId}`, msgType: 'chat.photo', content: { href: 'https://photo.example/a.jpg' } } })
  await tick()
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'sent').map(([, , body]) => body).sort((a, b) => a.msg_id - b.msg_id), [
    { message_id, msg_id: '1', cli_msg_id: 'c1' },
    { message_id, msg_id: '2', cli_msg_id: 'c2', part: true },
    { message_id, msg_id: '3', cli_msg_id: 'c3', part: true },
  ])
  assert.equal(hub.calls.filter(([kind]) => kind === 'message').length, 0, 'their echoes are not new messages')
})

test('reactions go both ways: staff react as the account, and a customer\'s reach the hub', async (t) => {
  const hub = fakeHub()
  hub.reaction = async (id, body) => hub.calls.push(['reaction', id, body])
  const client = fakeClient({ imei: 'i' })
  const reacted = []
  client.react = async (...args) => { reacted.push(args) }
  client.onReaction = (cb) => (client.handlers.reaction = cb)
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  const target = { channel_id: ID, thread_id: 'u1', msg_id: '71', cli_msg_id: '17' }
  for (const [emoji, status] of [['❤️', 200], ['', 200], ['🦄', 400]]) {
    assert.equal((await c.call('POST', '/react', { ...target, emoji })).status, status)
  }
  assert.deepEqual(reacted, [['u1', '71', '17', '/-heart'], ['u1', '71', '17', '']])

  const event = (isSelf, rIcon) => ({ isSelf, data: { uidFrom: 'u1', content: { rMsg: [{ gMsgID: 9001 }], rIcon } } })
  client.handlers.reaction(event(false, ':>'))
  client.handlers.reaction(event(false, ''))
  client.handlers.reaction(event(true, '/-strong'))
  await tick()
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'reaction').map(([, , body]) => body), [
    { msg_id: '9001', user_id: 'u1', emoji: '😆' }, { msg_id: '9001', user_id: 'u1', emoji: '' }, { msg_id: '9001', user_id: 'me', emoji: '👍' },
  ])
})

test('picks a SOCKS agent for socks5 proxies, resolving names on the proxy', async () => {
  const { agent } = await import('../src/zalo.js')
  const { SocksProxyAgent } = await import('socks-proxy-agent')
  const { HttpsProxyAgent } = await import('https-proxy-agent')
  const socks = agent('socks5://user:pass@127.0.0.1:1080')
  assert.ok(socks instanceof SocksProxyAgent)
  assert.equal(socks.shouldLookup, false)
  assert.ok(agent('http://127.0.0.1:8080') instanceof HttpsProxyAgent)
})

test('turns friend requests and stickers into messages, and reports new friends', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  client.pendingRequests = [{ user_id: 'u7', message: 'Chào shop', ts: 1700000000000 }]
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  client.handlers.friend({ user_id: 'u8', pending: true, message: '' })
  client.handlers.friend({ user_id: 'u7', pending: false })
  client.handlers.message({ type: 0, isSelf: false, threadId: 'u9', data: { msgId: '77', msgType: 'chat.sticker', content: { id: 1, catId: 2, type: 7 } } })
  await tick()
  const messages = hub.calls.filter(([kind]) => kind === 'message').map(([, , body]) => body)
  assert.deepEqual(messages.map((m) => [m.msg_id, m.thread_id, m.text, m.friend_request]), [
    ['friend-request-u7', 'u7', 'Chào shop', true],
    ['friend-request-u8', 'u8', '', true],
    ['77', 'u9', undefined, undefined],
  ])
  assert.deepEqual(messages[2].attachments, [STICKER])
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'friend'), [['friend', ID, { user_id: 'u7', pending: false }]])
})

test('a friend who accepts our request reaches the hub with name and picture, from the event or Zalo\'s card', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  client.profiles = async () => ({ u5: { name: 'Hoa', avatar: 'https://x/hoa.jpg' }, u6: { name: 'Lan', avatar: '' } })
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  client.handlers.friend({ user_id: 'u5', pending: false })
  // The friend event may not come: the "… đã đồng ý kết bạn" card says the same, and is no customer message.
  client.handlers.message({ type: 0, isSelf: false, threadId: 'u6', data: { msgId: '88', msgType: 'chat.ecard', content: { title: 'Lan - 0912 đã đồng ý kết bạn' } } })
  await tick()
  assert.deepEqual(hub.calls.filter(([kind]) => kind !== 'status'), [
    ['friend', ID, { user_id: 'u5', pending: false, contact_name: 'Hoa', contact_avatar: 'https://x/hoa.jpg' }],
    ['friend', ID, { user_id: 'u6', pending: false, contact_name: 'Lan' }],
  ])
})

test('staff reading or writing in the inbox shows "seen" and "typing" to the customer', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  const signals = []
  client.seen = async (thread, messages) => signals.push(['seen', thread, messages.map((m) => m.msgId)])
  client.typing = async (thread) => signals.push(['typing', thread])
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  client.handlers.message({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '31', cliMsgId: 'c31', uidFrom: 'u1', content: 'Còn phòng không?' } })
  client.handlers.message({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '32', cliMsgId: 'c32', uidFrom: 'u1', content: 'Tối nay' } })
  client.handlers.message({ type: 0, isSelf: true, threadId: 'u1', data: { msgId: '33', content: 'Dạ còn' } })
  await tick()
  assert.deepEqual(await (await c.call('POST', '/seen', { channel_id: ID, thread_id: 'u1' })).json(), { seen: 2 })
  assert.deepEqual(await (await c.call('POST', '/seen', { channel_id: ID, thread_id: 'u1' })).json(), { seen: 0 }, 'already seen')
  assert.equal((await c.call('POST', '/typing', { channel_id: ID, thread_id: 'u1' })).status, 200)
  assert.deepEqual(signals, [['seen', 'u1', ['31', '32']], ['typing', 'u1']])
})

test('group chats carry the group name and picture; replies go to the group', async (t) => {
  const hub = fakeHub()
  const client = fakeClient({ imei: 'i' })
  const asked = []
  client.profiles = async (ids) => { asked.push(['profiles', ids]); return {} }
  client.groups = async (ids) => {
    asked.push(['groups', ids])
    return Object.fromEntries(ids.map((id) => [id, { name: 'Nhóm khách VIP', avatar: 'https://g/a.jpg' }]))
  }
  const c = await start({ hub, zalo: { loginQR: async () => client } })
  t.after(() => c.server.close())
  await c.call('POST', `/accounts/${ID}/login`, {})
  await tick()
  client.handlers.message({ type: 1, isSelf: false, threadId: 'g9', data: { msgId: '41', dName: 'Lan', content: 'Còn phòng không?' } })
  await tick()
  await tick()
  const [, , body] = hub.calls.find(([kind]) => kind === 'message')
  assert.deepEqual([body.thread_id, body.sender_name, body.contact_name, body.contact_avatar],
    ['group:g9', 'Lan', 'Nhóm khách VIP', 'https://g/a.jpg'])
  assert.deepEqual(asked, [['groups', ['group:g9']]])
  const reply = await c.call('POST', '/send', { channel_id: ID, thread_id: 'group:g9', text: 'Dạ còn ạ' })
  assert.equal(reply.status, 200)
  assert.deepEqual(client.sent, [['group:g9', 'Dạ còn ạ']])
})

test('a hub thread id names a Zalo user or group', async () => {
  const { zaloThread } = await import('../src/zalo.js')
  assert.deepEqual(zaloThread('123'), ['123', 0])
  assert.deepEqual(zaloThread('group:456'), ['456', 1])
})

test('a sync sends group history with who wrote, then the friend list and Zalo labels', async (t) => {
  const client = fakeClient(undefined)
  Object.assign(client, {
    async history() {
      return [
        fromSynced('group:55', { msgId: '1', uidFrom: 'u7', ts: 10, msgType: 1, content: 'Chào cả nhóm' }, 'me', true),
        fromSynced('u7', { msgId: '2', uidFrom: 'me', ts: 11, msgType: 1, content: 'Dạ' }, 'me'),
      ]
    },
    profiles: async (ids) => Object.fromEntries(ids.map((id) => [id, { name: 'Lan ' + id, avatar: '' }])),
    groups: async (ids) => Object.fromEntries(ids.map((id) => [id, { name: 'Nhóm khách', avatar: '' }])),
    friends: async () => [{ id: 'u7', name: 'Lan', avatar: '', phone: '0912345678' }],
    labels: async () => [{ name: 'Gia đình', color: '#FF6905', threads: ['u7'] }],
  })
  const hub = fakeHub([{ channel_id: ID, session: {} }])
  hub.history = async (id, body) => hub.calls.push(['history', id, body])
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  assert.equal((await c.call('POST', `/accounts/${ID}/sync`, { from_ms: 1 })).status, 202)
  for (let i = 0; i < 50 && !hub.calls.some(([kind, , body]) => kind === 'history' && body.done); i++) await tick()
  const batches = hub.calls.filter(([kind]) => kind === 'history').map(([, , body]) => body)
  const group = batches[0].messages.find((m) => m.thread_id === 'group:55')
  assert.equal(group.sender_name, 'Lan u7', 'the member who wrote')
  assert.equal(group.contact_name, 'Nhóm khách', 'the group keeps its name')
  assert.equal(group.sender_id, undefined)
  const last = batches.at(-1)
  assert.equal(last.done, true)
  assert.deepEqual(last.friends.map((f) => f.id), ['u7'])
  assert.deepEqual(last.labels, [{ name: 'Gia đình', color: '#FF6905', threads: ['u7'] }])
})

test('Zalo label conversations map to hub threads', () => {
  assert.equal(labelThread('g123'), 'group:123')
  assert.equal(labelThread('u456'), '456')
  assert.equal(labelThread('789'), '789')
  assert.equal(labelThread('weird'), '')
})

test('receipts forward 1:1 msgId, skip groups and stale sessions, and log failures', async (t) => {
  const hub = fakeHub([{ channel_id: ID, session: {} }])
  const client = fakeClient({})
  const logs = []
  const connector = await start({ hub, zalo: { loginSession: async () => client }, log: (line) => logs.push(line) })
  t.after(() => connector.server.close())
  await connector.boot()
  await tick()
  client.handlers.delivered([
    { type: 0, data: { msgId: '9001', realMsgId: 'other', seen: 0 } },
    { type: 0, data: { msgId: '9002', seen: 1 } },
    { type: 1, data: { msgId: 'group', seen: 1 } },
  ])
  client.handlers.seen([{ type: 0, data: { msgId: '9001' } }, { type: 1, data: { msgId: 'group' } }])
  await tick()
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'ack'), [
    ['ack', ID, { msg_id: '9001', status: 'delivered' }],
    ['ack', ID, { msg_id: '9002', status: 'read' }],
    ['ack', ID, { msg_id: '9001', status: 'read' }],
  ])
  hub.ack = async () => { throw new Error('offline') }
  client.handlers.seen([{ type: 0, data: { msgId: '9001' } }])
  await tick()
  assert.ok(logs.some((line) => line.includes('ack') && line.includes('offline')))
  await connector.call('DELETE', `/accounts/${ID}`)
  client.handlers.seen([{ type: 0, data: { msgId: 'stale' } }])
  await tick()
  assert.equal(logs.length, 1)
})

test('the watchdog logs the connection and tells when a socket went quiet', async () => {
  const { watch } = await import('../src/watchdog.js')
  let clock = 0
  let check = null
  const timers = { setInterval: (fn) => { check = fn; return 1 }, clearInterval: () => { check = null } }
  const socket = new EventEmitter()
  socket.pings = 0
  socket.ping = () => { socket.pings++ }
  const listener = new EventEmitter()
  const lines = []
  const stale = []
  watch(listener, { log: (line) => lines.push(line), onStale: (why) => stale.push(why), now: () => clock, every: 60_000, stale: 150_000, timers })

  listener.ws = socket
  listener.emit('connected')
  // No pong yet: a server that never answers pings is left alone, however long.
  clock = 1_000_000; check()
  assert.equal(socket.pings, 1)
  assert.deepEqual(stale, [])
  // It answered once, then went quiet.
  socket.emit('pong'); clock = 1_060_000; check()
  assert.deepEqual(stale, [])
  clock = 1_160_000; check()
  assert.deepEqual(stale, ['no answer from Zalo for 160s'])

  // A real close (kicked) is logged and stops the watch.
  listener.emit('disconnected', 3003, 'kicked')
  listener.emit('closed', 3003)
  assert.deepEqual(lines, ['connected', 'disconnected (3003 kicked)', 'closed (3003)'])
  assert.equal(check, null)
})

/** A server that talks like Zalo's: a key first, then encrypted messages, on the newest connection only. */
async function fakeZalo() {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(server, 'listening')
  const frame = (cmd, subCmd, body) => {
    const head = Buffer.alloc(4)
    head[0] = 1
    head.writeUInt16LE(cmd, 1)
    head[3] = subCmd
    return Buffer.concat([head, Buffer.from(JSON.stringify(body))])
  }
  const zalo = { server, sockets: [], refuse: false, lets: false, count: 0 }
  server.on('connection', (socket) => {
    if (zalo.refuse) return socket.close(1011)
    socket.key = randomBytes(16)
    socket.on('error', () => {})
    const older = zalo.sockets.at(-1)
    zalo.sockets.push(socket)
    socket.send(frame(1, 1, { key: socket.key.toString('base64') }))
    // "Another connection is opened".
    if (older && !zalo.lets) setTimeout(() => older.send(frame(3000, 0, {})), 15)
  })
  zalo.push = (socket = zalo.sockets.at(-1)) => {
    const msgId = String(++zalo.count)
    const iv = randomBytes(16)
    const aad = randomBytes(16)
    const cipher = createCipheriv('aes-128-gcm', socket.key, iv).setAAD(aad)
    const msg = { msgId, uidFrom: 'u1', idTo: '0', content: 'tin ' + msgId, ts: String(Date.now()), msgType: 'webchat' }
    const text = Buffer.concat([cipher.update(JSON.stringify({ data: { msgs: [msg] } })), cipher.final(), cipher.getAuthTag()])
    socket.send(frame(501, 0, { encrypt: 3, data: encodeURIComponent(Buffer.concat([iv, aad, text]).toString('base64')) }))
  }
  const ctx = {
    cookie: { getCookieStringSync: () => '' }, userAgent: 'UA', uid: 'me1', API_VERSION: 1, API_TYPE: 1, uploadCallbacks: new Map(),
    options: { selfListen: true, logging: false },
    settings: { features: { socket: { retries: { 1006: { times: [5], max: 1 }, 3000: { times: [5], max: 5 } }, close_and_retry_codes: [1006, 3000], rotate_error_codes: [], ping_interval: 60_000 } } },
  }
  zalo.api = { listener: new Listener(ctx, [`ws://127.0.0.1:${server.address().port}/`]) }
  zalo.close = () => { for (const socket of server.clients) socket.terminate(); server.close() }
  return zalo
}
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('replacing the connection loses no message, not even one sent while the old one closes', async (t) => {
  const zalo = await fakeZalo()
  const link = connection(zalo.api, { overlapMs: 40 })
  const got = []
  const closes = []
  const lines = []
  let connects = 0
  link.on('message', (message) => got.push(message.data.msgId))
  link.onConnected(() => connects++)
  link.onClosed((code) => closes.push(code))
  link.start()
  link.watch((line) => lines.push(line))
  t.after(() => { link.stop(); zalo.close() })
  await later(60)
  const sending = setInterval(() => zalo.push(), 2)
  for (let i = 0; i < 4; i++) {
    link.replace('refreshing the connection')
    link.replace('twice')
    await later(120)
  }
  // The old connection is told to close, and Zalo still has a message on its way there.
  zalo.lets = true
  link.replace('refreshing the connection')
  const old = zalo.sockets.at(-1)
  old._receiver.prependOnceListener('conclude', () => zalo.push(old))
  await later(120)
  clearInterval(sending)
  await later(60)
  assert.ok(zalo.count > 20)
  assert.equal(new Set(got).size, zalo.count, 'every message arrived')
  assert.equal(zalo.sockets.length, 6, 'one new connection each time, and the old ones stay closed')
  assert.equal(connects, 6)
  assert.deepEqual(closes, [])
  assert.deepEqual(lines.filter((line) => line.startsWith('socket error')), [], 'every frame could be read')
})

test('a new connection that fails leaves the old one working; a lost one is reported', async (t) => {
  const zalo = await fakeZalo()
  const link = connection(zalo.api, { readyMs: 80, overlapMs: 10 })
  const got = []
  const closes = []
  link.on('message', (message) => got.push(message.data.msgId))
  link.onClosed((code) => closes.push(code))
  link.start()
  t.after(() => { link.stop(); zalo.close() })
  await later(50)
  zalo.refuse = true
  link.replace('refreshing the connection')
  await later(120)
  zalo.push()
  await later(20)
  assert.deepEqual(got, ['1'])
  assert.deepEqual(closes, [])

  // Not while a sync runs on the connection.
  zalo.refuse = false
  await link.hold(async () => { link.replace('refreshing the connection'); await later(30) })
  assert.equal(zalo.sockets.length, 1)
  // Lost for good, even with a "normal" close: the account must log in again.
  zalo.sockets[0].close(1000)
  await later(50)
  assert.deepEqual(closes, [1006])
})

test('a message is tried until the hub takes it, in order, and stored once when two connections bring it', async (t) => {
  const client = fakeClient({ imei: 'ok' })
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  let failures = 3
  hub.message = async (id, body) => {
    if (failures-- > 0) throw Object.assign(new Error('HTTP 502'), { status: 502 })
    hub.calls.push(['message', id, body])
  }
  const c = await start({ hub, zalo: { loginSession: async () => client }, retryMs: [5, 5, 5, 5] })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  const msg = (msgId) => ({ type: 0, isSelf: false, threadId: 'u1', data: { msgId, content: msgId, ts: String(Date.now()) } })
  for (const id of ['1', '1', '2', '3', '2']) client.handlers.message(msg(id))
  // The account logs in again before they are stored: they still are.
  client.handlers.closed(1006)
  await later(120)
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'message').map(([, , body]) => body.msg_id), ['1', '2', '3'])
})
test('files on Zalo are downloaded to be forwarded as themselves; other links are left alone', async (t) => {
  const real = globalThis.fetch
  t.after(() => { globalThis.fetch = real })
  const asked = []
  let type = 'image/jpg'
  let length = '3'
  globalThis.fetch = async (url) => {
    asked.push(String(url))
    return new Response('img', { headers: { 'content-type': type, 'content-length': length } })
  }
  const hub = hubClient('http://hub:8080', TOKEN)
  const photo = 'https://f21-zpc.zdn.vn/jpg/123/abc'
  assert.deepEqual(await hub.file(photo), { data: Buffer.from('img'), mime: 'image/jpeg', name: 'photo.jpg' })
  type = 'application/octet-stream'
  assert.equal((await hub.file('https://f1.dlfl.vn/x/gia.xlsx?k=1')).name, 'file.xlsx')
  // Nothing tells what it is, or it is too large: a link says more.
  assert.equal(await hub.file('https://f1.dlfl.vn/x/abc'), null)
  type = 'image/jpeg'
  length = String(21 * 1024 * 1024)
  assert.equal(await hub.file(photo), null)
  asked.length = 0
  for (const url of ['http://f21-zpc.zdn.vn/a.jpg', 'https://evil-zdn.vn/a.jpg', 'https://zdn.vn.evil.com/a.jpg', 'http://127.0.0.1/a.jpg']) {
    assert.equal(await hub.file(url), null)
  }
  assert.deepEqual(asked, [])
})

test('a forwarded Zalo photo goes out as a photo, not as its link', async (t) => {
  const hub = { ...fakeHub([{ channel_id: ID, session: { imei: 'i' }, proxy: null }]), file: async () => ({ data: Buffer.from('img'), mime: 'image/jpeg', name: 'photo.jpg' }) }
  const client = fakeClient({ imei: 'i' })
  const sent = []
  client.send = async (threadId, text, files) => { sent.push([threadId, text, files.map((file) => file.name)]); return '9' }
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  const body = { channel_id: ID, thread_id: 'u1', text: '', attachments: [{ name: 'chat.photo', url: 'https://f21-zpc.zdn.vn/jpg/1' }] }
  assert.equal((await c.call('POST', '/send', body)).status, 200)
  assert.deepEqual(sent, [['u1', '', ['photo.jpg']]])
})

test('a reply keeps the message it quotes', () => {
  const data = { msgId: '20', content: 'Còn hai phòng đôi ạ', dName: 'Khanh', ts: '5' }
  const quote = { ownerId: 'me', cliMsgId: 17, globalMsgId: 7001, ts: 1, msg: 'ORDER-0001', attach: '{"properties":{"color":0}}', fromD: 'My Shop' }
  assert.deepEqual(toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { ...data, quote } }).quote,
    { msg_id: '7001', cli_msg_id: '17', name: 'My Shop', text: 'ORDER-0001', image: undefined })
  const photo = { ...quote, globalMsgId: 0, msg: '', attach: JSON.stringify({ title: '', href: 'https://x/p.jpg', thumb: 'https://x/t.jpg' }) }
  assert.deepEqual(toInbound({ type: 1, isSelf: false, threadId: 'g1', data: { ...data, quote: photo } }).quote,
    { msg_id: undefined, cli_msg_id: '17', name: 'My Shop', text: undefined, image: 'https://x/t.jpg' })
  assert.equal('quote' in toInbound({ type: 0, isSelf: false, threadId: 'u1', data }), false)
  assert.equal(fromSynced('u1', { msgId: '21', uidFrom: 'u1', ts: 5, content: 'ok', meta: { attachs: [], mentions: [], quote } }, 'me').quote.text, 'ORDER-0001')
})

test('a message taken back reaches the hub, live or found by the message check, and is never a message itself', async (t) => {
  const hub = fakeHub()
  let down = true
  hub.revoked = async (id, body) => {
    if (down) throw new Error('hub down')
    hub.calls.push(['revoked', id, body])
  }
  hub.accounts = async () => [{ channel_id: ID, session: { imei: 'i' }, proxy: null }]
  const client = fakeClient()
  const undo = (msgId, globalMsgId) => ({ type: 0, isSelf: false, threadId: 'u1',
    data: { msgId, msgType: 'chat.undo', ts: String(Date.now()), content: { globalMsgId, cliMsgId: 1, deleteMsg: 1 } } })
  client.onUndo = (cb) => (client.handlers.undo = cb)
  client.onConnected = (cb) => (client.handlers.connected = cb)
  client.recent = async () => [undo('n1', 7001), undo('n2', 7002)]
  const c = await start({ hub, zalo: { loginSession: async () => client }, catchUpDelayMs: 1, retryMs: [] })
  t.after(() => c.server.close())
  await c.boot()
  await tick()

  client.handlers.undo(undo('n1', 7001))
  await tick()
  down = false
  client.handlers.connected()
  await new Promise((resolve) => setTimeout(resolve, 50))
  client.handlers.connected()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.deepEqual(hub.calls.filter(([kind]) => kind !== 'status'), [
    ['revoked', ID, { msg_id: '7001' }],
    ['revoked', ID, { msg_id: '7002' }],
  ])
})

test('messages pinned and unpinned, in 1:1 chats and groups, reach the hub', async (t) => {
  const listener = new EventEmitter()
  const client = zaloClient({ listener, getOwnId: () => 'me1' }, 'Shop')
  const pins = []
  client.onPin((pin) => pins.push(pin))
  const params = { senderName: 'Lan', client_msg_id: 'c7', global_msg_id: '7001', msg_type: 1, title: 'Giữ phòng 101' }
  listener.emit('friend_event', { type: 11, threadId: 'u1', isSelf: false, data: { actorId: 'u1', oldTopic: { topicId: 't0' }, topic: { id: 't1', params } } })
  listener.emit('friend_event', { type: 10, threadId: 'me1', isSelf: false, data: { actorId: 'u1', topic: { topicId: 't1' } } })
  listener.emit('friend_event', { type: 0, threadId: 'u1', isSelf: false, data: 'u1' })
  listener.emit('group_event', { type: 'new_pin_topic', threadId: 'g1', isSelf: true, data: { actorId: 'me1',
    topic: { id: 't2', params: JSON.stringify({ ...params, title: '', global_msg_id: '0', thumb: 'https://x/p.jpg' }) } } })
  listener.emit('group_event', { type: 'unpin_topic', threadId: 'g1', isSelf: false, data: { actorId: 'u9', topic: { id: 't2' } } })
  listener.emit('group_event', { type: 'join', threadId: 'g1', isSelf: false, data: { groupTopic: null } })
  assert.deepEqual(JSON.parse(JSON.stringify(pins)), [
    { thread_id: 'u1', topic_id: 't1', pinned: true, actor_id: 'u1', replaces: 't0', message: { msg_id: '7001', cli_msg_id: 'c7', name: 'Lan', text: 'Giữ phòng 101' } },
    { thread_id: 'u1', topic_id: 't1', pinned: false, actor_id: 'u1' },
    { thread_id: 'group:g1', topic_id: 't2', pinned: true, actor_id: 'me', message: { cli_msg_id: 'c7', name: 'Lan', image: 'https://x/p.jpg' } },
    { thread_id: 'group:g1', topic_id: 't2', pinned: false, actor_id: 'u9' },
  ])

  const hub = fakeHub()
  hub.pin = async (id, body) => hub.calls.push(['pin', id, body])
  hub.accounts = async () => [{ channel_id: ID, session: { imei: 'i' }, proxy: null }]
  const fake = fakeClient()
  fake.onPin = (cb) => (fake.handlers.pin = cb)
  fake.members = async () => [{ id: 'u9', name: 'Minh' }]
  const c = await start({ hub, zalo: { loginSession: async () => fake } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  fake.handlers.pin(pins[2])
  fake.handlers.pin(pins[3])
  await tick()
  const { actor_id: _, ...ours } = pins[2]
  assert.deepEqual(hub.calls.filter(([kind]) => kind === 'pin'), [
    ['pin', ID, { ...ours, by_us: true }],
    ['pin', ID, { thread_id: 'group:g1', topic_id: 't2', pinned: false, by_us: false, by: 'Minh' }],
  ])
})

test('a reply quotes a message, with who wrote it', async (t) => {
  const client = fakeClient({ imei: 'ok' })
  client.ownId = '99'
  client.members = async () => [{ id: '77', name: 'Phương Anh' }, { id: '78', name: 'An' }, { id: '79', name: 'An' }]
  const quotes = []
  client.send = async (threadId, text, files, mentions, quote) => { quotes.push(quote); return '9' + quotes.length }
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  const quote = { msg_id: '1', cli_msg_id: '2', ts: 5, from_me: false, text: 'Còn phòng không?' }
  const send = async (thread_id, extra) => (await c.call('POST', '/send', { channel_id: ID, thread_id, text: 'Dạ còn', quote: extra && { ...quote, ...extra } })).status
  assert.equal(await send('u1', {}), 200)
  assert.equal(await send('u1', { from_me: true }), 200)
  assert.equal(await send('group:g1', { uid: '55' }), 200)
  assert.equal(await send('group:g1', { author: 'Phương Anh' }), 200)
  assert.equal(await send('u1', { text: '', attachment: { name: 'chat.photo', url: 'https://z/p.jpg' } }), 200)
  assert.equal(await send('u1'), 200)
  // Two members share the name: not sent, rather than quoting the wrong one.
  assert.equal(await send('group:g1', { author: 'An' }), 400)
  assert.deepEqual(quotes.map((q) => q && q.uidFrom), ['u1', '99', '55', '77', 'u1', null])
  assert.deepEqual(quotes[0], { uidFrom: 'u1', msgId: '1', cliMsgId: '2', ts: '5', ttl: 0, content: 'Còn phòng không?', msgType: 'webchat' })
  assert.equal(quotes[4].msgType, 'chat.photo')
  assert.equal(quotes[4].content.href, 'https://z/p.jpg')
})

test('stickers: found by a word, sent as real ones, synced and quoted with their picture', async (t) => {
  const client = fakeClient({ imei: 'ok' })
  const stickers = []
  client.sendSticker = async (threadId, sticker) => { stickers.push([threadId, sticker]); return '9002' }
  client.stickers = async (keyword) => (keyword === 'cảm ơn' ? [STICKER] : [])
  const hub = fakeHub([{ channel_id: ID, session: { imei: 'ok' }, proxy: null }])
  const c = await start({ hub, zalo: { loginSession: async () => client } })
  t.after(() => c.server.close())
  await c.boot()
  await tick()
  const found = await c.call('POST', `/accounts/${ID}/actions/stickers`, { keyword: ' cảm ơn ' })
  assert.deepEqual(await found.json(), { stickers: [STICKER] })
  assert.equal((await c.call('POST', `/accounts/${ID}/actions/stickers`, {})).status, 400)
  const sent = await c.call('POST', '/send', { channel_id: ID, thread_id: 'group:g1', text: null, attachments: [STICKER] })
  assert.deepEqual([sent.status, await sent.json()], [200, { msg_id: '9002' }])
  assert.deepEqual(stickers, [['group:g1', { id: 1, cateId: 2, type: 7 }]])
  assert.deepEqual(client.sent, [], 'no empty text beside it')
  const content = { id: 1, catId: 2, type: 7 }
  assert.deepEqual(fromSynced('u1', { msgId: 's1', uidFrom: 'u1', ts: 2, content: JSON.stringify(content) }, 'me').attachments, [STICKER])
  const { quote } = toInbound({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: 's2', content: 'đẹp', quote: { globalMsgId: 1, cliMsgId: 2, msg: '', attach: JSON.stringify(content) } } })
  assert.deepEqual([quote.text, quote.image], [undefined, STICKER.url])
  assert.deepEqual(toQuote({ msg_id: '1', cli_msg_id: '2', ts: 5, attachment: STICKER }, 'u1').content, content)
})

test('the Zalo adapter searches and sends stickers', async () => {
  const calls = []
  const zalo = zaloClient({
    listener: new EventEmitter(),
    getOwnId: () => 'me1',
    searchSticker: async (...args) => { calls.push(args); return [{ type: 7, cate_id: 2, sticker_id: 1 }] },
    sendSticker: async (...args) => { calls.push(args); return { msgId: 5 } },
  }, 'Shop', {})
  assert.deepEqual(await zalo.stickers('ok'), [STICKER])
  assert.equal(await zalo.sendSticker('group:g1', { id: 1, cateId: 2, type: 7 }), '5')
  assert.deepEqual(calls, [['ok', 48], [{ id: 1, cateId: 2, type: 7 }, 'g1', 1]])
})

test('a login through a proxy keeps the domain of Zalo cookies that have an expiry date', async () => {
  const server = http.createServer((_, res) => {
    res.setHeader('set-cookie', [
      'zpsid=one; Expires=Wed, 18 Mar 2099 10:00:00 GMT; Domain=.chat.zalo.me; Path=/',
      'zpw_sek=two; Expires=Thu, 19 Mar 2099 10:00:00 GMT; Domain=.chat.zalo.me; Path=/; HttpOnly',
    ])
    res.end('{}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const ctx = { cookie: new CookieJar(), options: { polyfill: proxyFetch }, userAgent: 'test', language: 'vi' }
    await zcaRequest(ctx, `http://127.0.0.1:${server.address().port}/`)
    assert.equal(await ctx.cookie.getCookieString('https://jr.chat.zalo.me/jr/userinfo'), 'zpsid=one; zpw_sek=two')
  } finally {
    server.close()
  }
})
