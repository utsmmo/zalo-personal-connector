import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConnector } from 'zalo-personal-connector'

test('used as a library: signs in, passes messages on and sends without HTTP', async () => {
  const id = 'shop'
  const got = []
  const sent = []
  let onMessage
  const client = {
    displayName: 'Shop', session: { imei: 'i' }, onMessage: (cb) => { onMessage = cb }, onClosed() {}, start() {}, stop() {},
    send: async (thread, text) => { sent.push([thread, text]); return ['9001'] },
  }
  const hub = { accounts: async () => [], status: async (_, s) => got.push(s.status), message: async (_, m) => got.push(m.text) }
  const connector = createConnector({ hub, zalo: { loginQR: async () => client }, token: 't', log() {} })
  assert.deepEqual(await connector.send({ channel_id: id, thread_id: 'u1', text: 'hi' }), [409, { error: 'not_connected' }])
  await connector.login(id, null)
  onMessage({ type: 0, isSelf: false, threadId: 'u1', data: { msgId: '1', content: 'Hello', ts: String(Date.now()) } })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(got, ['connected', 'Hello'])
  assert.deepEqual(await connector.send({ channel_id: id, thread_id: 'u1', text: 'hi' }), [200, { msg_id: '9001' }])
  assert.deepEqual(sent, [['u1', 'hi']])
  connector.logout(id)
})
