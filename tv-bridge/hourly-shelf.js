const HOUR = 3600
const QUARTER = 900
const MAX_RANGE_PCT = 1.8
const MARKETS = {
  NSE: { zone: 'Asia/Kolkata', open: 555, close: 930 },
  USA: { zone: 'America/New_York', open: 570, close: 960 },
}
const dateFormats = Object.fromEntries(Object.entries(MARKETS).map(([market, { zone }]) => [
  market, new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }),
]))

function marketTime(market, seconds) {
  const p = Object.fromEntries(dateFormats[market].formatToParts(seconds * 1000).map(({ type, value }) => [type, value]))
  return { day: `${p.year}-${p.month}-${p.day}`, minute: +p.hour * 60 + +p.minute }
}

function findShelf(res, market, day, now) {
  const { open, close } = MARKETS[market]
  const periods = res.meta?.tradingPeriods
  const regular = Array.isArray(periods) ? periods.flat() : (periods?.regular || []).flat()
  const period = [...regular, res.meta?.currentTradingPeriod?.regular].find(p => p?.start && p.end && marketTime(market, p.start).day === day)
  const series = res.indicators?.quote?.[0]
  const timestamps = res.timestamp
  if (!series || !timestamps) return null
  const start = period?.start ?? timestamps.find(t => {
    const local = marketTime(market, t)
    return local.day === day && local.minute === open
  })
  if (start == null) return null
  const end = period?.end ?? start + (close - open) * 60
  const completed = Math.max(0, Math.floor((Math.min(now, end) - start) / HOUR))
  if (completed < 3) return { hit: null }

  const quarters = new Map()
  timestamps.forEach((time, i) => {
    if (time < start || time >= end) return
    const high = series.high?.[i], low = series.low?.[i], last = series.close?.[i], first = series.open?.[i]
    if ([high, low, last, first].every(Number.isFinite) && low > 0 && high >= last && last >= low) {
      quarters.set(time, { high, low, close: last, open: first })
    }
  })

  const session = []
  for (let i = 0; i < completed; i++) {
    const time = start + i * HOUR
    const parts = Array.from({ length: 4 }, (_, j) => quarters.get(time + j * QUARTER))
    session.push(parts.every(Boolean) ? {
      time, open: parts[0].open, high: Math.max(...parts.map(b => b.high)),
      low: Math.min(...parts.map(b => b.low)), close: parts[3].close,
    } : null)
  }
  // A missing final hour is an unavailable quote, so the next watch tick retries it.
  if (!session.slice(-3).every(Boolean)) return null
  let prior = null
  let consecutive = 0
  for (let i = 0; i < session.length; i++) {
    const bar = session[i]
    if (!bar) { prior = null; consecutive = 0; continue }
    consecutive++
    if (prior && bar.close > prior.high) { prior = null; consecutive = 0; continue }
    if (consecutive < 3) continue
    const window = session.slice(i - 2, i + 1)
    const high = Math.max(...window.map(b => b.high))
    const low = Math.min(...window.map(b => b.low))
    const rangePct = (high - low) / bar.close * 100
    if (rangePct > MAX_RANGE_PCT) { prior = null; continue }
    const before = session[i - 3]
    // Measure against the preceding complete up bar only when it is wider than the shelf.
    const anchorPct = before && before.close > before.open && before.high - before.low > high - low
      ? (high - low) / (before.high - before.low) * 100 : null
    prior = { high, low, range_pct: rangePct, anchor_pct: anchorPct,
      formed_at: prior?.formed_at ?? (bar.time + HOUR), bar_end: bar.time + HOUR }
  }
  // The shorter regular-session closing bar cannot create a shelf. Its final close can invalidate it.
  if (prior && now >= end && (end - start) % HOUR) {
    const lastQuarter = quarters.get(start + Math.floor((end - start - 1) / QUARTER) * QUARTER)
    if (!lastQuarter) return null
    if (lastQuarter.close < prior.low || lastQuarter.close > prior.high) prior = null
  }
  return { hit: prior }
}

function createShelfFeed(yahooSym, fetcher = fetch) {
  const cache = new Map()
  let active = 0
  const waiting = []
  async function getChart(symbol) {
    if (active >= 6) await new Promise(resolve => waiting.push(resolve))
    else active++
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=15m&includePrePost=false`
      const response = await fetcher(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) })
      return response.ok ? (await response.json())?.chart?.result?.[0] : null
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
  return async function scan(market, syms, now = Date.now() / 1000, requestedDay) {
    const { day: today, minute } = marketTime(market, now)
    const day = requestedDay || today
    const { open, close } = MARKETS[market]
    if (day > today) return { day, checked: [], hits: [], waiting: true }
    const closed = day < today || minute >= close
    const completed = Math.floor(((closed ? close : minute) - open) / 60)
    if (completed < 3) return { day, checked: [], hits: [], waiting: true }
    const key = `${day}:${completed}:${closed}`
    for (const [k, v] of cache) if (now - v.at > 86400) cache.delete(k)
    const results = await Promise.all(syms.map(sym => {
      const name = `${market}:${sym}`
      const prior = cache.get(name)
      if (prior?.key === key && (prior.done || now - prior.at < 75)) return prior.promise
      const entry = { key, at: now, done: false }
      entry.promise = getChart(yahooSym(sym, market)).then(result => {
        const shelf = result && findShelf(result, market, day, now)
        entry.done = !!shelf
        return shelf && { sym, ...shelf }
      }).catch(() => null)
      cache.set(name, entry)
      return entry.promise
    }))
    return { day, checked: results.filter(Boolean).map(r => r.sym),
      hits: results.filter(r => r?.hit).map(({ sym, hit }) => ({ sym, ...hit })) }
  }
}

module.exports = { createShelfFeed, findShelf }
