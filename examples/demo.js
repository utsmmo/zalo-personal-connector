// Runs the connector inside one program, with a file instead of a database: `npm run demo`.
// First run: scan data/qr.png with the Zalo app. Then type `<thread_id> <text>` to send a message.
// data/session.json is the login itself: whoever has it is in the account. Keep it private.
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createConnector, zaloAdapter } from '../src/lib.js'

const ACCOUNT = '00000000-0000-4000-8000-000000000001'
const SESSION = 'data/session.json'
const QR = 'data/qr.png'
mkdirSync('data', { recursive: true })

function stored() {
  try { return JSON.parse(readFileSync(SESSION, 'utf8')) } catch { return null }
}

const hub = {
  // The accounts to sign in again at start.
  accounts: async () => (stored() ? [{ channel_id: ACCOUNT, session: stored(), proxy: null }] : []),
  async status(id, { status, qr, session, display_name: name, clear_session: clear }) {
    if (session) writeFileSync(SESSION, JSON.stringify(session), { mode: 0o600 })
    if (clear) rmSync(SESSION, { force: true })
    if (qr) writeFileSync(QR, Buffer.from(qr.split(',')[1], 'base64'))
    console.log(`[${status}]${name ? ` ${name}` : ''}${qr ? ` scan ${QR} with the Zalo app` : ''}`)
  },
  async message(id, m) {
    console.log(`${m.from_me ? 'me' : m.sender_name ?? m.contact_name ?? '?'} @ ${m.thread_id}: ${m.text ?? ''} ${m.attachments.map((a) => a.url).join(' ')}`)
  },
  // Missed messages found later; `imported` is how many were new.
  async history(id, { messages = [] }) {
    for (const m of messages) await hub.message(id, m)
    return { imported: messages.length }
  },
  ack: async () => {},
  // Files to send: a path on this machine in this demo.
  file: async (url) => ({ data: await readFile(url), mime: '' }),
}

const connector = createConnector({ hub, zalo: zaloAdapter, token: randomUUID(), log: () => {} })
if (!(await connector.boot())) connector.login(ACCOUNT, null)

createInterface({ input: process.stdin }).on('line', async (line) => {
  const [, thread, text] = /^(\S+)\s+(.+)$/.exec(line) ?? []
  if (!thread) return console.log('type: <thread_id> <text>')
  const [status, body] = await connector.send({ message_id: randomUUID(), channel_id: ACCOUNT, thread_id: thread, text })
  console.log(status === 200 ? `sent ${body.msg_id}` : `not sent: ${body.error}`)
})
