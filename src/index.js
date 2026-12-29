// Entry point: `npm start` (env: CONNECTOR_TOKEN, HUB_URL, ZALO_PERSONAL_PORT).
import { createConnector, hubClient } from './app.js'
import { zaloAdapter } from './zalo.js'

const token = process.env.CONNECTOR_TOKEN
if (!token) {
  console.error('CONNECTOR_TOKEN is required (a secret shared with your hub)')
  process.exit(1)
}
const hubUrl = process.env.HUB_URL ?? 'http://127.0.0.1:8080'
const port = Number(process.env.ZALO_PERSONAL_PORT ?? 8095)
// 0.0.0.0 in Docker so the hub container can reach it; keep the default for a bare host.
const host = process.env.CONNECTOR_HOST ?? '127.0.0.1'

const { server, boot } = createConnector({ hub: hubClient(hubUrl, token), zalo: zaloAdapter, token })
server.listen(port, host, () => console.log(`Zalo personal connector on ${host}:${port}`))

// Reconnect stored sessions once the hub answers.
async function start() {
  try {
    const count = await boot()
    console.log(`Reconnecting ${count} Zalo account(s)`)
  } catch (error) {
    console.log(`Hub not reachable (${error.message}); retrying in 5 s`)
    setTimeout(start, 5000)
  }
}
start()
