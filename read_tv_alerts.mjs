import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const DAILY_PATH = '/api/method/gtt_scanner.api.avwap_reclaim.daily_webhook'

function dailyWebhook(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined
  try {
    const url = new URL(value.trim())
    const keys = url.searchParams.getAll('key')
    if (url.protocol !== 'https:' || url.pathname !== DAILY_PATH || url.username || url.password
      || keys.length !== 1 || [...url.searchParams].length !== 1 || !/^[a-f0-9]{64}$/.test(keys[0])) {
      return { valid: false }
    }
    return {
      valid: true,
      origin: url.origin,
      key_sha256: createHash('sha256').update(keys[0]).digest('hex'),
    }
  } catch {
    return { valid: false }
  }
}

function symbolOf(symbol) {
  if (typeof symbol !== 'string') return ''
  try {
    return JSON.parse(symbol.replace(/^=/, '')).symbol || symbol
  } catch {
    return symbol
  }
}

export function snapshot(alert) {
  const condition = alert.condition || alert.conditions?.[0]
  return {
    alert_id: alert.alert_id,
    symbol: symbolOf(alert.symbol),
    type: alert.type,
    name: alert.name,
    message: alert.message,
    active: alert.active,
    condition,
    resolution: alert.resolution || condition?.resolution,
    created: alert.create_time,
    last_fired: alert.last_fire_time,
    expiration: alert.expiration,
    daily_webhook: dailyWebhook(alert.web_hook),
  }
}

if (process.argv[2]) {
  const { evaluateAsync, disconnect } = await import(pathToFileURL(process.argv[2]).href)
  try {
    const alerts = await evaluateAsync(`
      (async () => {
        const response = await fetch('https://pricealerts.tradingview.com/list_alerts', { credentials: 'include' })
        const data = await response.json()
        if (!response.ok || data.s !== 'ok' || !Array.isArray(data.r)) return null
        return data.r
      })()
    `)
    if (!Array.isArray(alerts)) throw new Error('Alert list unavailable')
    process.stdout.write(JSON.stringify(alerts.map(snapshot)))
  } finally {
    await disconnect()
  }
}
