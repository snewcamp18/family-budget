/* Family Budget: a glass per spending category, filled by your Google Sheet.
 * Plain JS, no build step. Budget math lives in core.js (shared with the tests and the sheet). */
'use strict'

const FAMILY = ['Samuel', 'Natalie']
// Used until the sheet has a "Show in App" column. Only categories that exist are shown.
const DEFAULT_GLASSES = ['Groceries', 'Restaurants', 'Gas', 'Shopping', 'Entertainment (other)', 'Health (other)', 'Unplanned Spending']
const REFRESH_MS = 5 * 60 * 1000
// The sheet's "Health (other)" reads better on a glass as just "Health".
const shortName = (n) => n.replace(/\s*\(other\)$/i, '')

const $ = (sel, root = document) => root.querySelector(sel)
const money0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
const money2 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const store = {
  get(key, fallback = null) {
    try {
      const v = localStorage.getItem(key)
      return v == null ? fallback : JSON.parse(v)
    } catch {
      return fallback
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {}
  },
  remove(key) {
    try {
      localStorage.removeItem(key)
    } catch {}
  },
}

const state = {
  cfg: store.get('fb.cfg'), // { u: script URL, t: token }
  who: store.get('fb.who'),
  month: null,
  data: null, // last payload from the sheet for `month`
  queue: store.get('fb.queue', []), // purchases not yet saved to the sheet
  status: 'idle', // idle | offline | unauthorized | error
  error: '',
  syncedAt: null,
  glass: null, // the glass whose sheet is open
  selected: null, // the category the form will file the purchase under (the glass, unless editing)
  editing: null, // { id, orig, category } while changing a purchase already entered in the app
}

function localToday() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
const currentMonth = () => (state.data?.today || localToday()).slice(0, 7)
const isCurrentMonth = () => state.month === currentMonth()

// ---------------------------------------------------------------- talking to the sheet

class NetworkError extends Error {}

// Every request is a plain GET. Browsers treat these as the safest kind of cross-site request, and
// they are safe to repeat: the sheet recognises an entry it has already saved by its id.
async function call(params) {
  const { u, t } = state.cfg
  let res
  try {
    const url = new URL(u)
    url.searchParams.set('token', t)
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v)
    res = await fetch(url, { redirect: 'follow', cache: 'no-store' })
  } catch {
    throw new NetworkError('offline')
  }
  if (!res.ok) throw new NetworkError('HTTP ' + res.status)
  try {
    return await res.json()
  } catch {
    throw new NetworkError('Unreadable answer from the sheet link')
  }
}

let flushing = false
// Send purchases that are waiting. Safe to repeat: the sheet ignores an entry it has already saved.
async function flush() {
  if (flushing || !state.cfg) return false
  flushing = true
  let saved = false
  try {
    for (const item of state.queue.slice()) {
      if (item.failed) continue
      let r
      try {
        r = await call(item.op === 'remove' ? { action: 'remove', id: item.id } : { action: 'add', ...item })
      } catch {
        state.status = 'offline'
        break
      }
      if (r.ok) {
        state.queue = state.queue.filter((q) => q !== item && q.clientId !== item.clientId)
        saved = true
      } else if (r.error === 'unauthorized') {
        state.status = 'unauthorized'
        break
      } else {
        item.failed = r.error || 'The sheet turned it down'
      }
      store.set('fb.queue', state.queue)
    }
  } finally {
    store.set('fb.queue', state.queue)
    flushing = false
  }
  return saved
}

let refreshing = false
async function refresh() {
  if (!state.cfg || refreshing) return
  refreshing = true
  setSyncing(true)
  try {
    await flush()
    const month = state.month
    let d
    try {
      d = await call({ action: 'data', month })
    } catch {
      state.status = 'offline'
      return
    }
    if (!d.ok) {
      state.status = d.error === 'unauthorized' ? 'unauthorized' : 'error'
      state.error = d.error === 'unauthorized' ? '' : d.error || 'The sheet returned an error'
      return
    }
    if (month !== state.month) return // you moved to another month while this was loading
    state.status = 'idle'
    state.error = ''
    state.data = d
    state.syncedAt = Date.now()
    store.set('fb.cache.' + month, { savedAt: state.syncedAt, data: d })

    // A purchase typed here that has since arrived from the bank: have the sheet merge the pair.
    if (FBCore.reconcile(d.transactions).matched.length) {
      call({ action: 'reconcile' })
        .then((r) => r.ok && r.merged && setTimeout(refresh, 400))
        .catch(() => {})
    }
  } finally {
    refreshing = false
    setSyncing(false)
    render()
  }
}

function setSyncing(on) {
  $('#sync').style.opacity = on ? '0.4' : ''
}

// ---------------------------------------------------------------- what to show

function glassNames(categories) {
  const flagged = categories.filter((c) => c.show === true).map((c) => c.name)
  if (flagged.length) return flagged
  const have = new Set(categories.map((c) => c.name))
  return DEFAULT_GLASSES.filter((n) => have.has(n))
}

function pendingAsTransactions() {
  return state.queue
    .filter((q) => !q.failed && q.op !== 'remove')
    .map((q) => ({
      id: 'APP-' + q.clientId,
      date: q.date,
      merchant: q.merchant,
      amount: q.amount,
      category: q.category,
      account: 'App - ' + q.who,
      note: q.note || '',
    }))
}

function currentView() {
  const d = state.data
  if (!d || d.month !== state.month) return null
  const known = new Set(d.transactions.map((t) => t.id))
  const gone = new Set(state.queue.filter((q) => q.op === 'remove').map((q) => q.id)) // deleted here, not yet removed in the sheet
  const all = d.transactions.filter((t) => !gone.has(t.id)).concat(pendingAsTransactions().filter((t) => !known.has(t.id)))
  const { kept } = FBCore.reconcile(all)
  const summary = FBCore.computeSummary({ categories: d.categories, transactions: kept, month: state.month, today: d.today || localToday() })
  return { summary, glasses: FBCore.glasses(summary, glassNames(d.categories)), kept }
}

// ---------------------------------------------------------------- the glass

const WAVE = 'M0 8 Q12.5 0 25 8 T50 8 T75 8 T100 8 T125 8 T150 8 T175 8 T200 8 V130 H0 Z'
const WAVE_BACK = 'M0 6 Q12.5 14 25 6 T50 6 T75 6 T100 6 T125 6 T150 6 T175 6 T200 6 V130 H0 Z'

// Height of the wine, in the glass's 100-unit drawing: 112 = empty, -16 = brim-full.
function liquidY(fill) {
  if (fill <= 0) return 112
  if (fill >= 1) return -16
  return Math.round(((1 - fill) * 96 - 6) * 10) / 10
}

function glassSVG(id) {
  return `<svg class="glass" viewBox="0 0 100 100" aria-hidden="true">
    <defs><clipPath id="clip-${id}"><circle cx="50" cy="50" r="46.5"/></clipPath></defs>
    <circle class="glass-bg" cx="50" cy="50" r="47"/>
    <g clip-path="url(#clip-${id})">
      <g class="liquid"><path class="wave back" d="${WAVE_BACK}"/><path class="wave front" d="${WAVE}"/></g>
      <rect class="depth" width="100" height="100"/>
    </g>
    <circle class="glass-rim" cx="50" cy="50" r="47"/>
    <path class="shine" d="M20 34 A32 32 0 0 1 38 18"/>
  </svg>`
}

function injectDefs() {
  document.body.insertAdjacentHTML(
    'afterbegin',
    `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
      <linearGradient id="depth" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.5"/>
      </linearGradient></defs></svg>`
  )
}

function setFill(el, fill, level, over) {
  el.style.setProperty('--y', liquidY(fill))
  el.classList.toggle('over', !!over)
  el.classList.toggle('hot', level >= 90 && !over)
}

function labelFor(g) {
  if (g.unplanned) return { left: g.actual > 0 ? money0.format(g.actual) + ' over' : '$0', sub: 'nothing planned' }
  if (g.over) return { left: money0.format(g.actual - g.budget) + ' over', sub: 'of ' + money0.format(g.budget) }
  return { left: money0.format(g.remaining) + ' left', sub: 'of ' + money0.format(g.budget) }
}

function renderGlasses(glasses) {
  const grid = $('#grid')
  const key = glasses.map((g) => g.name).join('|')
  const fresh = grid.dataset.key !== key
  if (fresh) {
    grid.dataset.key = key
    grid.innerHTML = glasses
      .map(
        (g, i) => `<button type="button" class="bubble" data-name="${esc(g.name)}">
          ${glassSVG('g' + i)}
          <span class="label-wrap"><span class="label-chip">
            <span class="label-name">${esc(shortName(g.name))}</span><span class="label-left"></span><span class="label-sub"></span>
          </span></span></button>`
      )
      .join('')
  }
  const buttons = [...grid.children]
  glasses.forEach((g, i) => {
    const el = buttons[i]
    const label = labelFor(g)
    $('.label-left', el).textContent = label.left
    $('.label-sub', el).textContent = label.sub
    el.setAttribute('aria-label', `${shortName(g.name)}: ${label.left}, ${label.sub}`)
    const apply = () => setFill(el, g.fill, g.level, g.over)
    // First paint starts empty, then fills, so the wine visibly rises.
    if (fresh) {
      setFill(el, 0, 0, false)
      requestAnimationFrame(() => requestAnimationFrame(apply))
    } else apply()
  })
}

// ---------------------------------------------------------------- screens

function monthLabel(month) {
  const [y, m] = month.split('-').map(Number)
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

function renderBanner() {
  const failed = state.queue.filter((q) => q.failed)
  const waiting = state.queue.filter((q) => !q.failed)
  const el = $('#banner')
  let html = ''
  let bad = false
  if (state.status === 'unauthorized') {
    html = 'This phone is no longer connected to the sheet.<button type="button" data-act="reconnect">Reconnect</button>'
    bad = true
  } else if (failed.length) {
    html = `A purchase couldn't be saved: ${esc(failed[0].failed)}<button type="button" data-act="discard">Discard</button>`
    bad = true
  } else if (waiting.length) {
    const noun = waiting.every((q) => q.op !== 'remove') ? 'purchase' : 'change'
    html = `${waiting.length} ${noun}${waiting.length > 1 ? 's' : ''} waiting to save${state.status === 'offline' ? ' (no connection)' : '…'}`
  } else if (state.status === 'offline') {
    html = state.data ? 'No connection. Showing the last numbers saved on this phone.' : "Can't reach the sheet yet."
  } else if (state.status === 'error') {
    html = esc(state.error)
    bad = true
  }
  el.hidden = !html
  el.className = 'banner' + (bad ? ' bad' : '')
  el.innerHTML = html
}

function render() {
  if (!state.cfg) return
  $('#month-label').textContent = monthLabel(state.month)
  $('#next').disabled = isCurrentMonth()
  $('#next').style.visibility = isCurrentMonth() ? 'hidden' : ''
  renderBanner()

  const view = currentView()
  const summaryEl = $('#summary-line')
  const emptyEl = $('#empty')
  if (!view) {
    summaryEl.textContent = state.status === 'offline' ? '' : 'Loading…'
    $('#grid').innerHTML = ''
    $('#grid').dataset.key = ''
    emptyEl.hidden = true
    return
  }

  // Only the glasses count here: fixed bills (mortgage, insurance...) are not choices you make while shopping.
  const spent = view.glasses.reduce((n, g) => n + Math.max(g.actual, 0), 0)
  const limit = view.glasses.reduce((n, g) => n + g.budget, 0)
  const day = view.summary.pace
  summaryEl.innerHTML =
    `<span>Everyday spending <strong class="${spent > limit ? 'bad' : ''}">${money0.format(spent)}</strong> of ${money0.format(limit)}</span>` +
    (isCurrentMonth() ? ` <span class="pace">· day ${day.day} of ${day.daysInMonth}</span>` : '')

  if (!view.glasses.length) {
    $('#grid').innerHTML = ''
    $('#grid').dataset.key = ''
    emptyEl.hidden = false
    emptyEl.textContent =
      "None of the usual categories (Groceries, Gas, Restaurants…) were found in the sheet. Add a column headed “Show in App” to the Categories tab and put Y next to the ones you want as glasses."
  } else {
    emptyEl.hidden = true
    renderGlasses(view.glasses)
  }

  if (!$('#sheet').hidden && state.selected) {
    updateSheet(view)
    renderHistory(view)
  }
  if (isCurrentMonth()) checkAlerts(view.glasses)
}

// ---------------------------------------------------------------- add a purchase

function openSheet(name) {
  const view = currentView()
  if (!view || !view.glasses.some((g) => g.name === name)) return
  state.glass = name
  state.selected = name
  state.editing = null
  $('#sheet-title').textContent = shortName(name)
  $('#sheet-glass').innerHTML = glassSVG('sheet')
  $('#add-form').reset()
  $('#date').value = state.data?.today || localToday()
  $('#form-error').textContent = ''
  $('#category-wrap').hidden = true
  $('#submit-btn').textContent = 'Add'
  $('#cancel-edit').hidden = true
  $('#add-form').scrollTop = 0
  renderHistory(view)
  const list = store.get('fb.merchants', [])
  $('#merchants').innerHTML = list.map((m) => `<option value="${esc(m)}">`).join('')
  $('#sheet').hidden = false
  // The glass starts empty and rises to its level. updateSheet decides that level (current, or what
  // it will be after the amount already typed), so a fast typist can't be overwritten by this step.
  setFill($('#sheet-glass'), 0, 0, false)
  $('#sheet-left').innerHTML = ''
  requestAnimationFrame(() => requestAnimationFrame(() => updateSheet()))
  updateSheet(view, { fill: false })
  setTimeout(() => $('#amount').focus(), 60)
}

function typedAmount() {
  const n = Number(String($('#amount').value).replace(/[$,\s]/g, ''))
  if (!Number.isFinite(n) || n <= 0) return 0
  return $('#refund').checked ? -n : n
}

// Shows how much is left now, and what the glass will look like after this purchase.
function updateSheet(view = currentView(), { fill: moveGlass = true } = {}) {
  if (!view || !state.selected) return
  const g = FBCore.glasses(view.summary, [state.selected])[0]
  if (!g) return
  const delta = typedAmount()
  // When editing, the purchase's old amount is replaced by the new one, not added on top of it.
  const old = state.editing && state.editing.category === g.name ? state.editing.orig.amount : 0
  const after = g.actual - old + delta
  let html
  if (g.unplanned) {
    html = `<strong class="${after > 0 ? 'bad' : ''}">${money0.format(Math.max(after, 0))} unplanned</strong><small>Nothing is budgeted for this one. Anything here counts as over.</small>`
  } else if (!delta) {
    html = g.over
      ? `<strong class="bad">${money0.format(g.actual - g.budget)} over</strong><small>of ${money0.format(g.budget)} this month</small>`
      : `<strong>${money0.format(g.remaining)} left</strong><small>of ${money0.format(g.budget)} this month</small>`
  } else {
    const afterLeft = g.budget - after
    const cls = afterLeft < 0 ? 'bad' : FBCore.levelFor(g.budget, after) >= 90 ? 'warn' : ''
    html =
      `<strong class="${cls}">After this: ${afterLeft < 0 ? money0.format(-afterLeft) + ' over' : money0.format(afterLeft) + ' left'}</strong>` +
      `<small>${money0.format(g.remaining)} left now · of ${money0.format(g.budget)}</small>`
  }
  $('#sheet-left').innerHTML = html
  if (!moveGlass) return
  const fill = g.unplanned ? (after > 0 ? 1 : 0) : Math.min(Math.max(after / g.budget, 0), 1)
  setFill($('#sheet-glass'), fill, FBCore.levelFor(g.budget, after), after > g.budget)
}

function newId() {
  const raw = (self.crypto && crypto.randomUUID && crypto.randomUUID()) || Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
  return raw.replace(/[^A-Za-z0-9-]/g, '')
}

function rememberMerchant(name) {
  const list = store.get('fb.merchants', []).filter((m) => m.toLowerCase() !== name.toLowerCase())
  list.unshift(name)
  store.set('fb.merchants', list.slice(0, 30))
}

function submitAdd(e) {
  e.preventDefault()
  const view = currentView()
  if (!view) return
  const allowed = new Set(FBCore.pickableCategories(state.data.categories).map((c) => c.name))
  const editing = state.editing
  const r = FBCore.validateAdd(
    { amount: $('#amount').value, merchant: $('#merchant').value, category: editing ? $('#category').value : state.selected, date: $('#date').value, refund: $('#refund').checked },
    allowed
  )
  if (!r.ok) {
    $('#form-error').textContent = r.error
    return
  }
  if (editing) return saveEdit(editing, r.value)
  const item = { clientId: newId(), who: state.who || 'Family', ...r.value }
  state.queue.push(item)
  store.set('fb.queue', state.queue)
  rememberMerchant(r.value.merchant)

  const name = state.selected
  closeOverlay('#sheet')
  render() // shows the new total straight away, even with no signal, and may raise the near-full pop-up
  const g = currentView()?.glasses.find((x) => x.name === name)
  if (g) {
    const label = labelFor(g).left
    toast(`${money2.format(Math.abs(r.value.amount))} ${r.value.amount < 0 ? 'refunded to' : 'added to'} ${shortName(name)} · ${label}`)
  } else toast('Added')
  flush().then((saved) => {
    if (saved) refresh()
    else render()
  })
}

// ---------------------------------------------------------------- see, change and delete purchases

const isWaiting = (id) => state.queue.some((q) => q.op !== 'remove' && 'APP-' + q.clientId === id)

function renderHistory(view) {
  const box = $('#history')
  if (!state.glass || !view) {
    box.innerHTML = ''
    return
  }
  const rows = FBCore.rowsForCategory(view.kept, state.month, state.glass)
  let html = `<h3>${esc(shortName(state.glass))} this month <span>${rows.length}</span></h3>`
  if (!rows.length) {
    box.innerHTML = html + '<p class="hint">Nothing yet this month.</p>'
    return
  }
  html += '<ul>'
  for (const t of rows) {
    const day = new Date(t.date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const meta = [day, isWaiting(t.id) ? 'waiting to save' : '', t.fromApp ? '' : 'from bank'].filter(Boolean).join(' · ')
    html +=
      `<li class="hrow${state.editing?.id === t.id ? ' editing' : ''}">` +
      `<div class="hmain"><span class="hmerch">${esc(t.merchant)}</span><span class="hmeta">${esc(meta)}</span></div>` +
      `<span class="hamt${t.amount < 0 ? ' refund' : ''}">${money2.format(t.amount)}</span>` +
      (t.fromApp
        ? `<span class="hact"><button type="button" data-edit="${esc(t.id)}">Edit</button><button type="button" class="danger" data-del="${esc(t.id)}">Delete</button></span>`
        : '') +
      '</li>'
  }
  box.innerHTML = html + '</ul>'
}

function startEdit(id) {
  const view = currentView()
  const t = view && view.kept.find((x) => x.id === id)
  if (!t || !FBCore.isAppRow(t)) return
  const pickable = FBCore.pickableCategories(state.data.categories)
  const category = pickable.some((c) => c.name === t.category) ? t.category : FBCore.UNCATEGORIZED
  state.editing = { id, orig: t, category }
  state.selected = category
  $('#sheet-title').textContent = 'Edit purchase'
  $('#amount').value = Math.abs(t.amount)
  $('#merchant').value = t.merchant
  $('#refund').checked = t.amount < 0
  $('#date').value = t.date
  $('#category').innerHTML = pickable.map((c) => `<option value="${esc(c.name)}"${c.name === category ? ' selected' : ''}>${esc(c.name)}</option>`).join('')
  $('#category-wrap').hidden = false
  $('#submit-btn').textContent = 'Save changes'
  $('#cancel-edit').hidden = false
  $('#form-error').textContent = ''
  renderHistory(view)
  updateSheet(view)
  $('#add-form').scrollTo({ top: 0, behavior: 'smooth' })
}

function exitEdit() {
  state.editing = null
  state.selected = state.glass
  $('#sheet-title').textContent = shortName(state.glass)
  $('#add-form').reset()
  $('#date').value = state.data?.today || localToday()
  $('#category-wrap').hidden = true
  $('#submit-btn').textContent = 'Add'
  $('#cancel-edit').hidden = true
  $('#form-error').textContent = ''
  const view = currentView()
  if (view) {
    renderHistory(view)
    updateSheet(view)
  }
}

// A change is a delete of the old entry plus a new entry, or, if the old one has not even reached the
// sheet yet, just a rewrite of what is waiting. Either way it works with no signal.
function saveEdit(editing, value) {
  const who = (editing.orig.account || '').replace(/^App - /, '') || state.who || 'Family'
  const waiting = state.queue.findIndex((q) => q.op !== 'remove' && 'APP-' + q.clientId === editing.id)
  if (waiting >= 0) state.queue[waiting] = { ...state.queue[waiting], ...value, failed: undefined }
  else state.queue.push({ op: 'remove', id: editing.id, clientId: newId() }, { clientId: newId(), who, ...value })
  store.set('fb.queue', state.queue)
  rememberMerchant(value.merchant)
  closeOverlay('#sheet')
  render()
  toast('Saved')
  flush().then((saved) => (saved ? refresh() : render()))
}

function deleteRow(id) {
  const view = currentView()
  const t = view && view.kept.find((x) => x.id === id)
  if (!t || !FBCore.isAppRow(t)) return
  if (!confirm(`Delete ${t.merchant} (${money2.format(Math.abs(t.amount))})?`)) return
  if (state.editing?.id === id) exitEdit()
  const waiting = state.queue.findIndex((q) => q.op !== 'remove' && 'APP-' + q.clientId === id)
  if (waiting >= 0) state.queue.splice(waiting, 1)
  else state.queue.push({ op: 'remove', id, clientId: newId() })
  store.set('fb.queue', state.queue)
  render()
  toast('Deleted')
  flush().then((saved) => (saved ? refresh() : render()))
}

// ---------------------------------------------------------------- nearly-full pop-up

// Fires once each time a glass climbs to "almost full" (90%) or "full" (100%) this month.
function checkAlerts(glasses) {
  const seen = store.get('fb.alerted', {})
  const fresh = []
  for (const g of glasses) {
    const key = state.month + '|' + g.name
    const was = seen[key] || 0
    if (g.level > was) {
      fresh.push(g)
      seen[key] = g.level
    } else if (g.level < was) seen[key] = g.level // dropped back (a refund or an undo): warn again next time
  }
  store.set('fb.alerted', seen)
  if (fresh.length) showAlert(fresh)
}

function alertLine(g) {
  const name = esc(shortName(g.name))
  if (g.unplanned) return `<p><strong>${name}</strong> has ${money0.format(g.actual)} of spending that nothing was planned for.</p>`
  if (g.over) return `<p><strong>${name}</strong> is ${money0.format(g.actual - g.budget)} over: ${money0.format(g.actual)} spent of ${money0.format(g.budget)}.</p>`
  if (g.level === 100) return `<p><strong>${name}</strong> is full: ${money0.format(g.actual)} spent of ${money0.format(g.budget)}.</p>`
  const pct = Math.round((g.actual / g.budget) * 100)
  return `<p><strong>${name}</strong> is ${pct}% used. ${money0.format(g.remaining)} left this month.</p>`
}

function alertTitle(glasses) {
  if (glasses.length === 1) {
    const g = glasses[0]
    const name = shortName(g.name)
    return g.over ? `${name} is over budget` : g.level === 100 ? `${name} is full!` : `${name} is almost full`
  }
  return glasses.some((g) => g.over) ? 'Some glasses are over' : glasses.some((g) => g.level === 100) ? 'Some glasses are full' : 'Some glasses are almost full'
}

function showAlert(glasses) {
  const box = $('#alert-text')
  const open = !$('#alert').hidden
  // If a pop-up is already showing, add to it instead of stacking a second one.
  const all = open ? [...(box._glasses || []), ...glasses] : glasses
  box._glasses = all
  $('#alert-title').textContent = alertTitle(all)
  box.innerHTML = all.map(alertLine).join('')
  $('#alert').hidden = false
  if (navigator.vibrate) navigator.vibrate([70, 40, 70])
}

// ---------------------------------------------------------------- small UI helpers

let toastTimer
function toast(msg) {
  const el = $('#toast')
  el.textContent = msg
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (el.hidden = true), 3600)
}

function closeOverlay(sel) {
  $(sel).hidden = true
  if (sel === '#sheet') state.selected = state.glass = state.editing = null
}

function openSettings() {
  const seg = $('#who-seg')
  seg.innerHTML = FAMILY.map((n) => `<button type="button" data-who="${n}" class="${state.who === n ? 'on' : ''}">${n}</button>`).join('')
  $('#synced-at').textContent = state.syncedAt
    ? 'Last updated ' + new Date(state.syncedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : ''
  $('#settings').hidden = false
}

async function shareSetup() {
  const payload = btoa(JSON.stringify({ u: state.cfg.u, t: state.cfg.t }))
  const link = location.origin + location.pathname + '#setup=' + payload
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Family Budget', text: 'Open this on your phone to connect the budget app:', url: link })
      return
    }
    await navigator.clipboard.writeText(link)
    toast('Setup link copied. Send it to the other phone.')
  } catch {
    prompt('Copy this link and send it to the other phone:', link)
  }
}

function disconnect() {
  if (!confirm('Disconnect this phone from the sheet? Purchases not yet saved will be lost.')) return
  ;['fb.cfg', 'fb.queue', 'fb.alerted', 'fb.merchants'].forEach((k) => store.remove(k))
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith('fb.cache.'))
      .forEach((k) => localStorage.removeItem(k))
  } catch {}
  location.reload()
}

function changeMonth(delta) {
  const next = FBCore.monthShift(state.month, delta)
  if (delta > 0 && next > currentMonth()) return
  state.month = next
  state.data = store.get('fb.cache.' + next)?.data || null
  render()
  refresh()
}

// ---------------------------------------------------------------- setup

// A setup link carries the sheet link and password after "#setup=". Returns { u, t } or null.
function readSetupLink(text) {
  const m = /[#&]setup=([^&\s]+)/.exec(text)
  if (!m) return null
  try {
    const { u, t } = JSON.parse(atob(decodeURIComponent(m[1])))
    return u && t ? { u, t } : null
  } catch {
    return null
  }
}

function parseSetupLink() {
  const found = readSetupLink(location.hash)
  if (found) {
    state.cfg = found
    store.set('fb.cfg', state.cfg)
  }
  if (location.hash.includes('setup=')) history.replaceState(null, '', location.pathname + location.search) // keep the password out of the address bar
}

function showSetup(message = '') {
  $('#home').hidden = true
  $('#setup').hidden = false
  $('#setup-error').textContent = message
  if (state.cfg) {
    $('#setup-url').value = state.cfg.u
    $('#setup-token').value = state.cfg.t
  }
}

async function connect(e) {
  e.preventDefault()
  let u = $('#setup-url').value.trim()
  let t = $('#setup-token').value.trim()
  const who = new FormData($('#setup-form')).get('who')
  const err = $('#setup-error')
  const pasted = readSetupLink(u)
  if (pasted) ({ u, t } = pasted)
  if (!u || !t) {
    err.textContent = u.includes('setup=') ? 'That setup link looks cut off. Copy the whole thing and paste it again.' : 'Enter the password too.'
    return
  }
  err.textContent = 'Connecting…'
  state.cfg = { u, t }
  try {
    const d = await call({ action: 'data' })
    if (!d.ok) throw new Error(d.error === 'unauthorized' ? 'That password was not accepted.' : d.error)
  } catch (ex) {
    err.textContent = ex instanceof NetworkError ? "Couldn't reach that link. Check it and your connection." : ex.message
    return
  }
  state.who = who
  store.set('fb.cfg', state.cfg)
  store.set('fb.who', who)
  start()
}

// ---------------------------------------------------------------- start

function start() {
  $('#setup').hidden = true
  $('#home').hidden = false
  state.status = 'idle'
  state.month = localToday().slice(0, 7)
  state.data = store.get('fb.cache.' + state.month)?.data || null
  render()
  refresh()
  if (!state.who) openSettings()
}

function wire() {
  $('#grid').addEventListener('click', (e) => {
    const b = e.target.closest('.bubble')
    if (b) openSheet(b.dataset.name)
  })
  $('#prev').addEventListener('click', () => changeMonth(-1))
  $('#next').addEventListener('click', () => changeMonth(1))
  $('#sync').addEventListener('click', refresh)
  $('#gear').addEventListener('click', openSettings)
  $('#add-form').addEventListener('submit', submitAdd)
  $('#cancel-edit').addEventListener('click', exitEdit)
  $('#category').addEventListener('change', () => {
    state.selected = $('#category').value
    updateSheet()
  })
  $('#history').addEventListener('click', (e) => {
    const edit = e.target.closest('[data-edit]')
    const del = e.target.closest('[data-del]')
    if (edit) startEdit(edit.dataset.edit)
    else if (del) deleteRow(del.dataset.del)
  })
  $('#setup-form').addEventListener('submit', connect)
  $('#setup-url').addEventListener('input', () => {
    const pasted = readSetupLink($('#setup-url').value)
    if (!pasted) return
    $('#setup-url').value = pasted.u
    $('#setup-token').value = pasted.t
    $('#setup-error').textContent = 'Got it. Pick whose phone this is, then tap Connect.'
  })
  for (const id of ['#amount', '#refund']) $(id).addEventListener('input', () => updateSheet())
  $('#refund').addEventListener('change', () => updateSheet())
  $('#alert-ok').addEventListener('click', () => {
    closeOverlay('#alert')
    $('#alert-text').innerHTML = ''
    $('#alert-text')._glasses = []
  })
  $('#share-setup').addEventListener('click', shareSetup)
  $('#disconnect').addEventListener('click', disconnect)
  $('#who-seg').addEventListener('click', (e) => {
    const who = e.target.dataset?.who
    if (!who) return
    state.who = who
    store.set('fb.who', who)
    closeOverlay('#settings')
    toast(`Hi ${who}`)
  })
  $('#banner').addEventListener('click', (e) => {
    const act = e.target.dataset?.act
    if (act === 'discard') {
      state.queue = state.queue.filter((q) => !q.failed)
      store.set('fb.queue', state.queue)
      render()
    } else if (act === 'reconnect') showSetup('Enter the sheet link and password again.')
  })
  document.addEventListener('click', (e) => {
    const close = e.target.closest('[data-close]')
    if (close) closeOverlay('#' + close.closest('.overlay').id)
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') ['#sheet', '#settings'].forEach(closeOverlay)
  })
  window.addEventListener('online', refresh)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.cfg && Date.now() - (state.syncedAt || 0) > 30000) refresh()
  })
  setInterval(() => document.visibilityState === 'visible' && state.cfg && refresh(), REFRESH_MS)
}

function boot() {
  parseSetupLink()
  injectDefs()
  wire()
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {})
  }
  if (state.cfg) start()
  else showSetup()
}

boot()
