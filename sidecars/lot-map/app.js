// Auxiliary Pane frontend for lot-map in Antigravity: polls /api/map, syncs host theme, mounts DOM without innerHTML.
(() => {
  const params = new URLSearchParams(window.location.search)
  const titleEl = document.getElementById('title')
  const crewEl = document.getElementById('crew')
  const stageEl = document.getElementById('stage')
  const currentEl = document.getElementById('current')
  const feedEl = document.getElementById('feed')
  const parser = new DOMParser()
  let lastEtag = ''
  let currentScheme = ''
  let openRowId = ''
  let lastRows = []
  let lastNothingYet = ''
  let timer = null

  function applyUi(ui) {
    if (!ui || typeof ui !== 'object') return
    const root = document.documentElement
    root.dataset.textSize = ui.textSize || 'footnote'
    root.dataset.bg = ui.background || 'solid'
    root.dataset.motion = ui.motion || 'full'
    if (ui.paneBackground === 'transparent') {
      root.dataset.paneBg = 'transparent'
      root.style.removeProperty('--lm-pane-bg')
    } else if (typeof ui.paneBackground === 'string' && /^#[0-9a-f]{6}$/i.test(ui.paneBackground)) {
      root.dataset.paneBg = 'custom'
      root.style.setProperty('--lm-pane-bg', ui.paneBackground)
    } else {
      delete root.dataset.paneBg
      root.style.removeProperty('--lm-pane-bg')
    }
    feedEl.classList.toggle('has-cost', Boolean(ui.contextCost))
  }

  function detectScheme() {
    if (document.documentElement.style.getPropertyValue('--background').trim()) {
      const probe = document.createElement('span')
      probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:var(--background)'
      document.documentElement.appendChild(probe)
      const computed = getComputedStyle(probe).color
      probe.remove()
      const nums = (computed.match(/[\d.]+/g) || []).map(Number)
      if (nums.length >= 3) {
        const s = computed.startsWith('color(') ? 1 : 255
        return (0.2126 * nums[0] + 0.7152 * nums[1] + 0.0722 * nums[2]) / s < 0.5 ? 'dark' : 'light'
      }
    }
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
  }

  function syncTheme() {
    const forced = params.get('theme')
    const scheme = forced === 'dark' || forced === 'light' ? forced : detectScheme()
    if (scheme !== currentScheme) {
      currentScheme = scheme
      document.documentElement.dataset.theme = scheme
      document.documentElement.style.colorScheme = scheme
      lastEtag = ''
    }
  }

  syncTheme()
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] })
  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { syncTheme(); void poll() })

  function renderSvg(source, label) {
    const doc = parser.parseFromString(String(source || ''), 'image/svg+xml')
    const root = doc.documentElement
    if (doc.querySelector('parsererror') || !root || root.tagName.toLowerCase() !== 'svg') return
    root.setAttribute('role', 'img')
    root.setAttribute('aria-label', label)
    stageEl.replaceChildren(document.importNode(root, true))
  }

  function renderCrew(crew) {
    if (!Array.isArray(crew) || crew.length === 0) { crewEl.hidden = true; crewEl.replaceChildren(); return }
    const canNav = typeof window.sidecar?.ui?.toggleConversation === 'function'
    crewEl.replaceChildren(...crew.map(m => {
      const wrap = document.createElement('div')
      wrap.setAttribute('role', 'listitem')
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'crew-pill'
      btn.disabled = !canNav
      const dot = document.createElement('span')
      dot.className = `crew-dot${m.status === 'run' ? ' is-run' : ''}`
      dot.setAttribute('aria-hidden', 'true')
      const text = document.createElement('span')
      text.textContent = m.calls > 0 ? `${m.label} · ${m.calls}` : String(m.label || '')
      btn.append(dot, text)
      if (canNav && m.id) btn.addEventListener('click', () => window.sidecar.ui.toggleConversation(m.id))
      wrap.appendChild(btn)
      return wrap
    }))
    crewEl.hidden = false
  }

  function renderRows(rows, nothingYet) {
    lastRows = Array.isArray(rows) ? rows : []
    lastNothingYet = String(nothingYet || 'Nothing yet.')
    if (lastRows.length === 0) {
      const li = document.createElement('li')
      li.className = 'empty'
      li.textContent = lastNothingYet
      feedEl.replaceChildren(li)
      return
    }
    feedEl.replaceChildren(...lastRows.map(r => {
      const isOpen = Boolean(r.expandable) && openRowId === r.id
      const li = document.createElement('li')
      li.className = `row tone-${r.tone || 'dim'}${isOpen ? ' is-open' : ''}${r.isHeld ? ' is-held' : ''}`

      const textSpan = document.createElement('span')
      textSpan.className = 'row-text'
      textSpan.append(document.createTextNode(`${r.mark} ${r.paddedStation} ${r.label}`))
      if (r.extra) {
        const extraSpan = document.createElement('span')
        extraSpan.className = 'row-extra'
        extraSpan.textContent = `  ${r.extra}`
        textSpan.appendChild(extraSpan)
      }
      li.appendChild(textSpan)

      if (r.expandable) {
        const toggle = document.createElement('button')
        toggle.type = 'button'
        toggle.className = 'row-toggle'
        toggle.setAttribute('aria-expanded', String(isOpen))
        toggle.setAttribute('aria-label', `${r.station || 'Row'}: ${String(r.label || '').slice(0, 48)}`)
        toggle.textContent = isOpen ? '▾' : '▸'
        toggle.addEventListener('click', () => {
          openRowId = openRowId === r.id ? '' : r.id
          renderRows(lastRows, lastNothingYet)
        })
        li.appendChild(toggle)
      }

      const metaSpan = document.createElement('span')
      metaSpan.className = `row-meta${r.isMoment ? ' is-moment' : ''}`
      metaSpan.textContent = r.cost ? `${r.took || ''} ${r.cost}`.trim() : String(r.took || '')
      li.appendChild(metaSpan)
      return li
    }))
  }

  async function poll() {
    try {
      const q = new URLSearchParams()
      const conv = params.get('conversationId') || window.sidecar?.conversationId || ''
      if (conv) q.set('conversationId', conv)
      if (currentScheme) q.set('scheme', currentScheme)
      for (const k of ['language', 'layout', 'theme', 'coreName', 'motion', 'background', 'paneBackground', 'textSize', 'logRows', 'contextCost', 'subagentNames']) {
        if (params.get(k)) q.set(k, params.get(k))
      }
      if (lastEtag) q.set('etag', lastEtag)
      const fetcher = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : window.fetch.bind(window)
      const res = await fetcher(`/api/map?${q.toString()}`, { method: 'GET' })
      const data = res.ok ? await res.json() : null
      if (data && !data.unchanged && !data.error) {
        lastEtag = data.etag || ''
        if (data.language && document.documentElement.lang !== data.language) document.documentElement.lang = data.language
        if (data.title) { document.title = data.title; titleEl.textContent = data.title }
        applyUi(data.ui)
        currentEl.textContent = String(data.current || '')
        renderSvg(data.svg, `${data.title || 'Work map'}. ${data.current || ''}`)
        renderCrew(data.crew)
        renderRows(data.rows, data.nothingYet)
      }
    } catch {} finally {
      clearTimeout(timer)
      if (params.get('once') !== '1') timer = setTimeout(poll, document.hidden ? 2200 : 650)
    }
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll() })
  void poll()
})()
