/* Budget logic shared by the phone app and the tests. No DOM, no network.
 *
 * Conventions match the "Newcamp Family Finances" sheet:
 *  - amount > 0 is money OUT (purchases), amount < 0 is money IN (refunds, deposits)
 *  - Income categories show money received as a positive number
 *  - Transfer categories (card payments, moves between your own accounts) are never spending
 */
function createCore() {
  const UNCATEGORIZED = '(Uncategorized)'
  // A glass is "almost full" at 90% of its monthly budget and "full" at 100%.
  const ALERT_AT = 0.9
  // How many days apart a purchase typed into the app and the same purchase arriving from the
  // bank can be dated and still count as one purchase.
  const MATCH_DAYS = 4

  function round2(n) {
    return Math.round(n * 100) / 100
  }

  function monthShift(month, delta) {
    const [y, m] = month.split('-').map(Number)
    const d = new Date(Date.UTC(y, m - 1 + delta, 1))
    return d.toISOString().slice(0, 7)
  }

  // How far through `month` we are as of `today` ('YYYY-MM-DD'): past months are
  // complete, future months have not started.
  function paceFor(month, today) {
    const [y, m] = month.split('-').map(Number)
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const current = today.slice(0, 7)
    const day = month < current ? daysInMonth : month > current ? 0 : Number(today.slice(8, 10))
    return { daysInMonth, day, fraction: day / daysInMonth }
  }

  // 'over' = past the budget, 'warn' = within 10% of it, 'unbudgeted' = spending with
  // no budget set, 'none' = nothing budgeted and nothing spent.
  function statusFor(budget, actual) {
    if (budget > 0) {
      if (actual > budget) return 'over'
      if (actual >= budget * ALERT_AT) return 'warn'
      return 'ok'
    }
    return actual > 0 ? 'unbudgeted' : 'none'
  }

  // 0 = nothing to say, 90 = almost full, 100 = full (or over). Used to decide when to
  // pop up a heads-up, so it only fires when a glass moves up a level.
  function levelFor(budget, actual) {
    // Nothing is planned for a $0 category, so any spending in it is already "over".
    if (!(budget > 0)) return actual > 0 ? 100 : 0
    const ratio = actual / budget
    return ratio >= 1 ? 100 : ratio >= ALERT_AT ? 90 : 0
  }

  function isSpending(cat) {
    return cat.type === 'Expense' || cat.type === 'Unassigned'
  }

  /**
   * categories:   [{ name, group, type, budget }]   type: Income | Expense | Transfer | Unassigned
   * transactions: [{ id, date: 'YYYY-MM-DD', merchant, amount, category, account, note }]
   * Rows with a blank or unrecognised category are counted under (Uncategorized) rather than
   * silently dropped, so a renamed category can never hide spending.
   */
  function computeSummary({ categories, transactions, month, today }) {
    const cats = categories.slice()
    if (!cats.some((c) => c.name === UNCATEGORIZED)) {
      cats.push({ name: UNCATEGORIZED, group: 'Unassigned', type: 'Unassigned', budget: 0 })
    }
    const known = new Set(cats.map((c) => c.name))

    const totalsByCategory = new Map()
    const inMonth = []
    transactions.forEach((t, index) => {
      if (!t.date || t.date.slice(0, 7) !== month) return
      inMonth.push({ ...t, _order: index })
      const name = t.category && known.has(t.category) ? t.category : UNCATEGORIZED
      totalsByCategory.set(name, (totalsByCategory.get(name) || 0) + t.amount)
    })

    const groups = []
    const groupByName = new Map()
    const totals = {
      expense: { budget: 0, actual: 0 },
      income: { budget: 0, actual: 0 },
    }

    for (const c of cats) {
      if (c.type === 'Transfer') continue
      const raw = totalsByCategory.get(c.name) || 0
      const actual = round2(c.type === 'Income' ? -raw : raw)
      const budget = round2(Number(c.budget) || 0)
      const category = {
        name: c.name,
        group: c.group,
        type: c.type,
        budget,
        actual,
        remaining: round2(budget - actual),
        pct: budget > 0 ? actual / budget : null,
        status: c.type === 'Income' ? 'income' : statusFor(budget, actual),
      }

      let group = groupByName.get(c.group)
      if (!group) {
        group = { name: c.group, type: c.type, budget: 0, actual: 0, categories: [] }
        groupByName.set(c.group, group)
        groups.push(group)
      }
      group.categories.push(category)
      group.budget = round2(group.budget + budget)
      group.actual = round2(group.actual + actual)

      const bucket = c.type === 'Income' ? totals.income : isSpending(c) ? totals.expense : null
      if (bucket) {
        bucket.budget = round2(bucket.budget + budget)
        bucket.actual = round2(bucket.actual + actual)
      }
    }

    for (const g of groups) {
      g.remaining = round2(g.budget - g.actual)
      g.status = g.type === 'Income' ? 'income' : statusFor(g.budget, g.actual)
    }
    totals.expense.remaining = round2(totals.expense.budget - totals.expense.actual)
    totals.expense.pct = totals.expense.budget > 0 ? totals.expense.actual / totals.expense.budget : null
    totals.expense.status = statusFor(totals.expense.budget, totals.expense.actual)

    const rank = { over: 0, unbudgeted: 1, warn: 2 }
    const watchlist = groups
      .filter((g) => g.type !== 'Income')
      .flatMap((g) => g.categories)
      .filter((c) => c.status in rank)
      .sort((a, b) => rank[a.status] - rank[b.status] || (b.pct ?? 0) - (a.pct ?? 0) || b.actual - a.actual)

    const recent = inMonth
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b._order - a._order))
      .slice(0, 40)
      .map(({ _order, ...t }) => ({ ...t, fromApp: String(t.id || '').startsWith('APP-') }))

    return { month, pace: paceFor(month, today), groups, totals, watchlist, recent }
  }

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

  function words(s) {
    return String(s || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !/^\d+$/.test(w))
  }

  function daysBetween(a, b) {
    return Math.abs(Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000
  }

  const isAppRow = (t) => String(t.id || '').startsWith('APP-')

  /**
   * A purchase typed into the app is later pulled in again from the bank or card, which would
   * count it twice. Pair each app-entered row with at most one bank row for the same amount,
   * dated within MATCH_DAYS, that is plainly the same purchase: same category, or a shared
   * word in the merchant name. Returns the rows to count plus the pairs that were merged.
   * Conservative on purpose: a wrong pairing hides a real purchase, a missed one just leaves a
   * duplicate that can be removed by hand.
   */
  function reconcile(transactions) {
    const banks = transactions.filter((t) => !isAppRow(t))
    const used = new Set()
    const matched = []
    const dropped = new Set()
    const apps = transactions.filter(isAppRow).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    for (const app of apps) {
      const appWords = words(app.merchant)
      const bank = banks.find(
        (b) =>
          !used.has(b) &&
          Math.abs(b.amount - app.amount) < 0.005 &&
          daysBetween(b.date, app.date) <= MATCH_DAYS &&
          ((b.category && b.category === app.category) || words(b.merchant).some((w) => appWords.includes(w)))
      )
      if (bank) {
        used.add(bank)
        dropped.add(app)
        matched.push({ app, bank })
      }
    }
    return { kept: transactions.filter((t) => !dropped.has(t)), matched }
  }

  // Every purchase in one category for one month, newest first (later rows in the sheet count as
  // newer when two share a date). `fromApp` marks the ones typed in on a phone: those can be edited.
  function rowsForCategory(transactions, month, name) {
    return transactions
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => t.date && t.date.slice(0, 7) === month && (t.category || UNCATEGORIZED) === name)
      .sort((a, b) => (a.t.date < b.t.date ? 1 : a.t.date > b.t.date ? -1 : b.i - a.i))
      .map(({ t }) => ({ ...t, fromApp: isAppRow(t) }))
  }

  // The glasses on the home screen: the chosen categories, in the order chosen, each with how
  // full it is. Categories that do not exist in the sheet are skipped rather than failing.
  function glasses(summary, names) {
    const byName = new Map(summary.groups.flatMap((g) => g.categories).map((c) => [c.name, c]))
    return names
      .map((n) => byName.get(n))
      .filter(Boolean)
      .map((c) => ({
        name: c.name,
        budget: c.budget,
        actual: c.actual,
        remaining: c.remaining,
        fill: c.budget > 0 ? Math.min(Math.max(c.actual / c.budget, 0), 1) : c.actual > 0 ? 1 : 0,
        over: c.actual > c.budget,
        unplanned: !(c.budget > 0),
        level: levelFor(c.budget, c.actual),
        hasBudget: c.budget > 0,
      }))
  }

  // Mirrors the Merchant Rules on the Categories tab: the merchant contains the keyword,
  // the longest keyword wins, and a Match Amount (if set) must be within $1 of the purchase.
  // `allowed` is a Set of category names the person can actually pick.
  function suggestCategory(rules, allowed, merchant, amount) {
    const m = norm(merchant)
    if (!m) return null
    let best = null
    for (const r of rules) {
      if (!allowed.has(r.category)) continue
      const k = norm(r.keyword)
      if (!k || !m.includes(k)) continue
      if (r.matchAmount && !(Math.abs(Math.abs(amount) - r.matchAmount) <= 1)) continue
      if (!best || k.length > best.len) best = { category: r.category, len: k.length }
    }
    return best ? best.category : null
  }

  // Categories a purchase can be filed under: spending categories only (no income, no transfers).
  function pickableCategories(categories) {
    return categories.filter((c) => c.name && isSpending(c))
  }

  function validDate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
    const d = new Date(s + 'T00:00:00Z')
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
  }

  // `input.amount` is what the person typed (always positive); `refund` flips the sign.
  function validateAdd(input, allowed) {
    const typed = Number(String(input.amount ?? '').replace(/[$,\s]/g, ''))
    if (!Number.isFinite(typed) || typed <= 0 || typed >= 100000) return { ok: false, error: 'Enter an amount greater than zero' }
    const merchant = String(input.merchant || '').trim()
    if (!merchant) return { ok: false, error: 'Enter where you bought it' }
    if (merchant.length > 80) return { ok: false, error: 'Merchant name is too long' }
    if (!allowed.has(input.category)) return { ok: false, error: 'Pick a category' }
    if (!validDate(input.date)) return { ok: false, error: 'Pick a valid date' }
    const amount = round2(input.refund ? -typed : typed)
    return {
      ok: true,
      value: {
        amount,
        merchant,
        category: input.category,
        date: input.date,
        note: String(input.note || '').trim().slice(0, 120),
      },
    }
  }

  return {
    UNCATEGORIZED,
    ALERT_AT,
    MATCH_DAYS,
    levelFor,
    reconcile,
    rowsForCategory,
    glasses,
    isAppRow,
    round2,
    monthShift,
    paceFor,
    statusFor,
    computeSummary,
    suggestCategory,
    pickableCategories,
    validDate,
    validateAdd,
  }
}

// Browser: window.FBCore. Node (tests): require('./core.js'). Apps Script: tools/build-gas.js
// appends `var FBCore = createCore()` after this file.
if (typeof module === 'object' && module.exports) module.exports = createCore()
else if (typeof self !== 'undefined') self.FBCore = createCore()
