// Public BRONX booking widget only. No account, appointment or private CRM data.
import { chromium } from 'playwright-core'
import { readFile, writeFile, rename } from 'node:fs/promises'
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'

const file = process.argv[2] || 'bronx-catalog.json'
const branches = [
  [1019391, 'Петропавловск-Камчатский'],
  [1006867, 'Елизово'],
]
const old = await readFile(file, 'utf8').then(JSON.parse, (e) => {
  if (e.code !== 'ENOENT') throw e
})
const browser = await chromium.launch({ channel: 'chrome' })
const context = await browser.newContext({
  locale: 'ru-RU',
  timezoneId: 'Asia/Kamchatka',
})
const idOf = (n) => {
  assert(Number.isSafeInteger(+n) && +n > 0, 'Missing public ID')
  return +n
}
const label = (s) => {
  assert(typeof s === 'string' && s.trim() && s.length <= 250, 'Missing name')
  return s.trim()
}
function prices(a) {
  const { price_min: l, price_max: h, duration: d } = a
  assert(
    [l, h, d].every((x) => Number.isFinite(x) && x >= 0) &&
      h >= l &&
      typeof a.is_bookable === 'boolean',
    'Invalid tariff',
  )
  return [l, h, d / 60]
}
function index(records) {
  assert(Array.isArray(records) && records.length > 0, 'Empty widget result')
  const map = new Map(records.map((r) => [idOf(r.id), r]))
  assert(map.size === records.length, 'Duplicate IDs')
  return map
}
async function load(id, staff = 0) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = await context.newPage()
    try {
      const response = (name) =>
        p
          .waitForResponse(
            (r) => {
              const u = new URL(r.url())
              if (
                !u.hostname.endsWith('.yclients.com') &&
                !(u.hostname === 'yclients.com')
              )
                return false
              if (
                !u.pathname.endsWith('/' + name) ||
                !r.ok() ||
                r.request().method() === 'OPTIONS'
              )
                return false
              if (!name.startsWith('search-')) return true
              const body = r.request().postDataJSON()
              return (
                +body?.context?.location_id === id &&
                +(body.filter?.records?.[0]?.staff_id || 0) === staff
              )
            },
            { timeout: 40000 },
          )
          .then((r) => r.json())
      const requests = staff
        ? ['search-services']
        : [
            'search-services',
            'book_staff/' + id,
            'book_services/' + id,
            'search-staff',
          ]
      const url =
        'https://n1089357.yclients.com/company/' +
        id +
        '/personal/select-services?o=' +
        (staff ? 'm' + staff : '')
      const [data] = await Promise.all([
        Promise.all(requests.map(response)),
        p
          .goto(url, { waitUntil: 'domcontentloaded', timeout: 40000 })
          .then((r) => assert(r?.ok(), 'Widget returned HTTP ' + r?.status())),
      ])
      return data
    } catch (e) {
      console.warn(
        'Widget',
        id,
        staff,
        'attempt',
        attempt + 1,
        e.message.slice(0, 120),
      )
      if (attempt) throw Error('Could not load complete public widget data')
      await pause(2500)
    } finally {
      await p.close()
    }
  }
}
async function pull([id, city]) {
  const [general, people, menu, visible] = await load(id)
  const roster = index(visible.data),
    staff = index(people),
    services = index(menu.services),
    categories = index(menu.category)
  const offers = index(general.data)
  const team = [],
    unavailable = []
  for (const [mid, r] of roster) {
    const m = staff.get(mid)
    assert(
      m &&
        !m.hidden &&
        !m.fired &&
        typeof r.attributes?.is_bookable === 'boolean',
      'Unexpected staff data',
    )
    const person = {
      id: mid,
      name: label(m.name),
      role: label(m.specialization || m.position?.title || 'Мастер'),
    }
    if (
      /^https:\/\/assets\.yclients\.com\/masters\/[a-zA-Z0-9._/-]+$/.test(
        m.avatar_big,
      )
    )
      person.photo = m.avatar_big
    if (!r.attributes.is_bookable || !m.bookable) unavailable.push(person)
    else team.push({ ...person, prices: {} })
  }
  assert(
    team.length > 0 && team.length <= 80,
    'No available staff or oversized response',
  )
  const known = new Set()
  for (let n = 0; n < team.length; n += 2) {
    await Promise.all(
      team.slice(n, n + 2).map(async (m) => {
        const [personal] = await load(id, m.id)
        const matches = index(personal.data)
        for (const [sid, { attributes: a }] of matches) {
          assert(
            offers.has(sid) && services.has(sid),
            'Inconsistent service list',
          )
          const set = a.is_bookable ? m.prices : (m.checkDates ??= {})
          set[sid] = prices(a)
          known.add(sid)
        }
      }),
    )
  }
  const list = []
  for (const [sid, s] of services) {
    const a = offers.get(sid)?.attributes
    if (a?.is_bookable) assert(known.has(sid), 'Incomplete service mapping')
    if (!known.has(sid)) continue
    list.push({
      id: sid,
      title: label(s.title),
      level: label(categories.get(+s.category_id)?.title),
      price: prices(a),
    })
  }
  assert(list.length === known.size && list.length > 0, 'Incomplete price list')
  const prev = old?.branches.find((b) => b.id === id)
  if (prev)
    assert(
      list.length >= prev.list.length * 0.5 &&
        roster.size >= (prev.team.length + prev.unavailable.length) * 0.5,
      'Large unexpected reduction, review source',
    )
  console.log(
    city,
    list.length,
    'services,',
    team.length,
    'bookable staff,',
    unavailable.length,
    'without booking',
  )
  return { id, city, team, unavailable, list }
}
try {
  const result = []
  for (const b of branches) result.push(await pull(b))
  const now = new Date().toISOString()
  if (
    !['push', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME) &&
    JSON.stringify(old?.branches) === JSON.stringify(result) &&
    Date.parse(now) - Date.parse(old.updatedAt) < 86400000
  )
    console.log('Catalog unchanged')
  else {
    await writeFile(
      file + '.tmp',
      JSON.stringify({ updatedAt: now, branches: result }) + '\n',
    )
    await rename(file + '.tmp', file)
    console.log('Validated both locations at', now)
  }
} finally {
  await browser.close()
}
