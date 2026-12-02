import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { canonicalBrainFile, createMapService, createStandaloneServer } from './main.mjs'
import { buildBoard, decodeArgs, drawMap, keptEntries, parseSteps, reduceTranscript, renderFeed, routeOf, setupFrom } from './transcript.mjs'

const MAIN_ID = '11111111-2222-3333-4444-555555555555'
const SUB_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const GRAND_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
const SWARM_ID = 'cccccccc-dddd-eeee-ffff-000000000000'

const at = sec => `2026-11-11T04:00:${String(sec).padStart(2, '0')}Z`
const user = (sec, content) => ({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: at(sec), content })
const planner = (sec, extra = {}) => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(sec), ...extra })
const generic = (s0, s1, body, status = 'DONE') => ({
  source: 'MODEL', type: 'GENERIC', status, created_at: at(s0),
  content: `Created At: ${at(s0)}\nCompleted At: ${at(s1)}\n${body}`,
})

function writeJsonl(dir, convId, steps) {
  const logDir = join(dir, 'brain', convId, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(join(logDir, 'transcript.jsonl'), `${steps.map(s => JSON.stringify(s)).join('\n')}\n`, 'utf-8')
}

test('decodeArgs unpacks Antigravity JSON-encoded string map values without mangling plain inputs', () => {
  assert.deepEqual(
    decodeArgs({
      CommandLine: '"git push origin main"',
      WaitMsBeforeAsync: '8000',
      IsDaemon: 'false',
      ArtifactMetadata: '{"UserFacing":true,"Summary":"secret summary"}',
      PlainPath: '/Users/a/b/c.ts',
    }),
    {
      CommandLine: 'git push origin main',
      WaitMsBeforeAsync: 8000,
      IsDaemon: false,
      ArtifactMetadata: { UserFacing: true, Summary: 'secret summary' },
      PlainPath: '/Users/a/b/c.ts',
    },
  )
})

test('reduceTranscript maps turns, hooks, compaction, model switches, faults and privacy rules', () => {
  const t0 = Date.parse(at(0))
  const setup = setupFrom({ language: 'en', coreName: 'AGY', memoryServers: ['recall'], hookRecords: true, hookReasons: false })
  const steps = [
    user(0, '<USER_REQUEST>\n/boost audit repo\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 3.1 Pro (High).\n</USER_SETTINGS_CHANGE>'),
    { source: 'SYSTEM_SDK', type: 'EPHEMERAL_MESSAGE', status: 'DONE', created_at: at(0), content: '• [#1971 excerpt] secret note body\n• [#42 excerpt] another private note' },
    planner(1, {
      input_tokens: 150_000, cache_read_tokens: 90_000, output_tokens: 10_000,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/Users/a/.gemini/config/skills/plugin/SKILL.md"' } },
        { name: 'run_command', args: { CommandLine: '"gh api bad?glob"', toolSummary: '"Fetch repo tree"' } },
        { name: 'run_command', args: { CommandLine: '"rm -rf /secret"', toolSummary: '"Blocked cleanup"' } },
      ],
    }),
    generic(4, 5, 'Showing lines 1-10'),
    generic(4, 6, 'Command exited with code 1.\n\nCommand output:\nzsh: no matches'),
    generic(5, 5, 'Blocked by safety-gate: destructive rm\nCommand: rm -rf /secret', 'ERROR'),
    { source: 'SYSTEM_SDK', type: 'EPHEMERAL_MESSAGE', status: 'DONE', created_at: at(6), content: 'status bar ping without new memory ids' },
    { source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: at(7), content: '# Resuming from a compaction' },
    user(10, '<USER_REQUEST>\nfinish up\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 3.1 Pro (High) to Gemini 4 Carbon (Medium).\n</USER_SETTINGS_CHANGE>'),
    planner(12, { input_tokens: 40_000, cache_read_tokens: 80_000, output_tokens: 5_000, content: 'All done.' }),
  ]

  const out = reduceTranscript(steps, setup, { now: t0 + 13_000, mtimeMs: t0 + 12_000 })
  assert.equal(out.pushed, 1)
  assert.equal(Math.round(out.context), 13)
  assert.equal(out.model, 'Gemini 4 Carbon (Medium)')
  assert.ok(out.switchedAt !== undefined)
  assert.deepEqual(out.faults, {})

  const labels = out.entries.map(e => `${e.station}:${e.label}:${e.status}${e.mark ? `:${e.mark}` : ''}`)
  for (const expected of [
    'you:new message:ok', 'skills:boost:ok', 'hooks:added memory at session start:ok',
    'memory:2 records: #1971 #42:ok', 'skills:plugin:ok', 'web:Fetch repo tree:err',
    'hooks:stopped run_command:block', 'files:Blocked cleanup:block', 'model:compacting context:ok',
    'model:3.1 pro → 4 carbon:ok:switch', 'you:answer ready:ok:done',
  ]) assert.ok(labels.includes(expected), `missing ${expected}`)

  assert.equal(/secret|destructive|bad\?glob/.test(JSON.stringify(out.entries)), false)
  assert.deepEqual(routeOf(out.entries).map(r => r.station), ['hooks', 'memory', 'skills', 'web', 'hooks', 'files', 'you'])
})

test('buildBoard fans in spawned subagents, nested subagents and native swarm workers', () => {
  const root = mkdtempSync(join(tmpdir(), 'lot-map-agy-'))
  try {
    const now = Date.parse(at(10))
    writeJsonl(root, MAIN_ID, [
      user(0, '<USER_REQUEST>\nrun research\n</USER_REQUEST>'),
      planner(1, { tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Codebase Researcher"', TypeName: '"research"', Prompt: '"private instructions"' } }] }),
      generic(2, 3, `{"conversationId":"${SUB_ID}"}`),
    ])
    writeJsonl(root, SUB_ID, [
      planner(4, { tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Verifier"', Prompt: '"secret"' } }, { name: 'grep_search', args: { Query: '"secret token"' } }] }),
      generic(5, 6, `conversationId: ${GRAND_ID}`),
    ])
    writeJsonl(root, GRAND_ID, [planner(6, { content: 'Verified.' })])

    const swarmDir = join(root, 'brain', MAIN_ID, '.system_generated', 'swarm')
    mkdirSync(swarmDir, { recursive: true })
    writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({
      title: 'Audit Swarm',
      members: { coordinator: { conversation_id: MAIN_ID, role: 'coordinator' }, auditor: { conversation_id: SWARM_ID, role: 'worker', model: 'gemini-2.5-flash' } },
    }), 'utf-8')
    writeJsonl(root, SWARM_ID, [planner(7, { tool_calls: [{ name: 'read_file', args: { Path: '"/repo/src/auth.ts"' } }] })])

    const snap = createMapService({ appDataDirs: [root] }).snapshot({ conversationId: MAIN_ID, _now: now })
    assert.deepEqual(snap.crew.map(c => `${c.label}:${c.kind}:${c.status}`), ['Codebase Researcher:subagent:run', 'auditor:swarm:run', 'Verifier:subagent:ok'])
    assert.equal(snap.svg.split('<animateTransform').length - 1, 2)
    assert.equal(/secret|private instructions/.test(JSON.stringify(snap)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('HTTP server enforces CSP, cross-site blocking, brain realpath confinement and etag caching', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lot-map-http-'))
  const outside = mkdtempSync(join(tmpdir(), 'lot-map-outside-'))
  const srv = createStandaloneServer({ appDataDirs: [root] }, { port: 0 })
  const base = `http://127.0.0.1:${(await srv.listen()).port}`

  try {
    writeJsonl(root, MAIN_ID, [user(0, '<USER_REQUEST>\nhi\n</USER_REQUEST>'), planner(2, { content: 'hello' })])

    const evilConv = '99999999-9999-9999-9999-999999999999'
    const evilLogs = join(root, 'brain', evilConv, '.system_generated', 'logs')
    mkdirSync(evilLogs, { recursive: true })
    const secretFile = join(outside, 'secret.jsonl')
    writeFileSync(secretFile, '{"type":"USER_INPUT","source":"USER_EXPLICIT","content":"hi"}\n', 'utf-8')
    symlinkSync(secretFile, join(evilLogs, 'transcript.jsonl'))
    assert.equal(canonicalBrainFile(root, join(evilLogs, 'transcript.jsonl')), null)

    const page = await fetch(`${base}/`)
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-security-policy') || '', /default-src 'none'/)
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(/fonts\.googleapis\.com|https?:\/\//.test(await page.text()), false)

    assert.equal((await fetch(`${base}/api/map`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
    assert.equal((await fetch(`${base}/api/map`, { headers: { 'Sec-Fetch-Site': 'same-site' } })).status, 403)
    assert.equal((await fetch(`${base}/api/map`, { method: 'POST' })).status, 405)
    assert.equal((await fetch(`${base}/api/map?conversationId=../../etc/passwd`)).status, 400)
    assert.deepEqual((await (await fetch(`${base}/api/map?conversationId=${evilConv}`)).json()).rows, [])

    const first = await (await fetch(`${base}/api/map?conversationId=${MAIN_ID}&scheme=light&language=de`)).json()
    assert.equal(first.title, 'Arbeitskarte')
    assert.match(first.svg, /#f5f2ea/)
    const cached = await (await fetch(`${base}/api/map?conversationId=${MAIN_ID}&scheme=light&language=de&etag=${encodeURIComponent(first.etag)}`)).json()
    assert.equal(cached.unchanged, true)
  } finally {
    await srv.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('parses a live Antigravity brain transcript cleanly when present on this machine', () => {
  const appData = join(homedir(), '.gemini', 'antigravity')
  if (!existsSync(join(appData, 'brain'))) return
  const service = createMapService({ appDataDirs: [appData] })
  const latest = service.pickLatestConversation()
  if (!latest) return
  const snap = service.snapshot({ conversationId: latest })
  assert.equal(snap.conversationId, latest)
  assert.match(snap.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.equal(snap.svg.includes('NaN') || snap.svg.includes('Infinity'), false)
  assert.ok(snap.rows.length > 0)
  const setup = setupFrom({ coreName: 'AGY' })
  assert.equal(renderFeed({ entries: [] }, setup).length, 0)
  assert.ok(drawMap({ entries: [], counts: {} }, Date.now(), setup).includes('>AGY<'))
  assert.ok(Array.isArray(parseSteps('')))
})

test('contextCost attributes step token growth, splits shared calls, and resets on compaction or turn end', () => {
  const t0 = Date.parse(at(0))
  const setup = setupFrom({ coreName: 'AGY', contextCost: true })
  const steps = [
    user(0, '<USER_REQUEST>\ninspect\n</USER_REQUEST>'),
    planner(1, { input_tokens: 100_000, tool_calls: [{ name: 'read_file', args: { Path: '"/a/b/one.ts"' } }] }),
    generic(1, 2, 'ok'),
    planner(3, {
      input_tokens: 125_000,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/a/b/two.ts"' } },
        { name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run tests"' } },
      ],
    }),
    generic(3, 4, 'ok'),
    generic(4, 5, 'ok'),
    planner(6, {
      input_tokens: 145_000,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/a/b/a.ts"' } },
        { name: 'run_command', args: { CommandLine: '"make"', toolSummary: '"Build"' } },
        { name: 'grep_search', args: { Query: '"x"' } },
        { name: 'search_web', args: { query: '"docs"' } },
      ],
    }),
    generic(6, 7, 'ok'),
    generic(6, 7, 'ok'),
    generic(6, 7, 'ok'),
    generic(6, 7, 'ok'),
    planner(8, {
      input_tokens: 165_000,
      tool_calls: [
        { name: 'read_file', args: { Path: '"/a/b/b.ts"' } },
        { name: 'read_file', args: { Path: '"/a/b/c.ts"' } },
        { name: 'read_file', args: { Path: '"/a/b/d.ts"' } },
        { name: 'read_file', args: { Path: '"/a/b/e.ts"' } },
      ],
    }),
    generic(8, 9, 'ok'),
    generic(8, 9, 'ok'),
    generic(8, 9, 'ok'),
    generic(8, 9, 'ok'),
    planner(10, { input_tokens: 185_000, tool_calls: [{ name: 'read_file', args: { Path: '"/a/b/pre-compact.ts"' } }] }),
    generic(10, 11, 'ok'),
    { source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: at(12), content: 'compact' },
    planner(13, { input_tokens: 50_000, tool_calls: [{ name: 'read_file', args: { Path: '"/a/b/post-compact.ts"' } }] }),
    generic(13, 14, 'ok'),
    planner(15, { input_tokens: 60_000, tool_calls: [{ name: 'read_file', args: { Path: '"/a/b/last-of-turn.ts"' } }] }),
    generic(15, 16, 'ok'),
    user(17, '<USER_REQUEST>\nnext turn\n</USER_REQUEST>'),
    planner(18, { input_tokens: 90_000, content: 'done' }),
  ]

  const out = reduceTranscript(steps, setup, { now: t0 + 20_000, mtimeMs: t0 + 18_000 })
  const byLabel = label => out.entries.find(e => e.label === label)

  assert.equal(byLabel('b/one.ts')?.tokens, 25_000)
  assert.equal(byLabel('b/one.ts')?.shared, undefined)
  assert.equal(byLabel('b/two.ts')?.tokens, 10_000)
  assert.equal(byLabel('b/two.ts')?.shared, true)
  assert.equal(byLabel('Run tests')?.tokens, 10_000)
  assert.equal(byLabel('Run tests')?.shared, true)

  // 4 mixed calls -> no per-row figures and no station sum; 4 same-station calls -> no per-row figures, full station sum.
  assert.equal(byLabel('b/a.ts')?.tokens, undefined)
  assert.equal(byLabel('b/b.ts')?.tokens, undefined)
  // Pre-compaction call and last-step-of-turn call get no figures; post-compaction call gets +10k.
  assert.equal(byLabel('b/pre-compact.ts')?.tokens, undefined)
  assert.equal(byLabel('b/post-compact.ts')?.tokens, 10_000)
  assert.equal(byLabel('b/last-of-turn.ts')?.tokens, undefined)

  // Station totals: files = 25k + 10k + 20k (4-call same-station) + 10k = 65k; shell = 10k.
  assert.equal(out.spent.files, 65_000)
  assert.equal(out.spent.shell, 10_000)

  const board = { entries: out.entries, counts: out.counts, spent: out.spent }
  const rows = renderFeed(board, setupFrom({ coreName: 'AGY', contextCost: true, logRows: 'fill' }))
  assert.equal(rows.find(r => r.label === 'b/one.ts')?.cost, '+25k')
  assert.equal(rows.find(r => r.label === 'Run tests')?.cost, '~+10k')
  assert.match(drawMap(board, t0 + 20_000, setup), /· 65k/)
})

test('subagentNames labels worker model steps and keeps distinct subagents apart in renderFeed', () => {
  const now = Date.parse(at(10))
  const readTranscript = id => {
    const steps = id === MAIN_ID
      ? [
          user(0, '<USER_REQUEST>\nwork\n</USER_REQUEST>'),
          planner(1, {
            tool_calls: [
              { name: 'invoke_subagent', args: { Role: '"Codebase Researcher"', Prompt: '"a"' } },
              { name: 'invoke_subagent', args: { Role: '"Security Reviewer"', Prompt: '"b"' } },
            ],
          }),
          generic(1, 2, `{"conversationId":"${SUB_ID}"}`),
          generic(1, 2, `{"conversationId":"${GRAND_ID}"}`),
        ]
      : id === SUB_ID
        ? [planner(3, { tool_calls: [{ name: 'read_file', args: { Path: '"/repo/a.ts"' } }] }), generic(5, 6, 'ok'), planner(7, { content: 'done' })]
        : [planner(4, { tool_calls: [{ name: 'read_file', args: { Path: '"/repo/b.ts"' } }] }), generic(6, 7, 'ok'), planner(8, { content: 'done' })]
    return { text: steps.map(s => JSON.stringify(s)).join('\n'), mtime: now, size: 100 }
  }

  const namedSetup = setupFrom({ subagentNames: true })
  const namedBoard = buildBoard({ mainId: MAIN_ID, readTranscript, setup: namedSetup, now }).board
  assert.ok(namedBoard.entries.some(e => e.station === 'model' && e.label.includes('Codebase Researcher')))
  assert.ok(namedBoard.entries.some(e => e.station === 'model' && e.label.includes('Security Reviewer')))
  const namedRows = renderFeed(namedBoard, namedSetup)
  assert.ok(namedRows.some(r => r.label === 'repo/a.ts'))
  assert.ok(namedRows.some(r => r.label === 'repo/b.ts'))

  const anonSetup = setupFrom({ subagentNames: false })
  const anonBoard = buildBoard({ mainId: MAIN_ID, readTranscript, setup: anonSetup, now }).board
  assert.equal(anonBoard.entries.some(e => e.station === 'model' && e.label.includes('Codebase Researcher')), false)
  const anonRows = renderFeed(anonBoard, anonSetup)
  // Consecutive repo/a.ts (t=5) and repo/b.ts (t=6) fold into one row when subagentNames is off.
  assert.equal(anonRows.some(r => r.label === 'repo/b.ts' && r.extra === '+1'), true)
})

test('renderFeed and /api/map support turn duration, expandable rows, held running rows, logRows fill, and UI options', async () => {
  // keptEntries retains running entries older than KEEP (80).
  const manyEntries = Array.from({ length: 100 }, (_, i) => ({
    id: `e${i}`, station: i % 2 === 0 ? 'files' : 'shell', label: i === 0 ? 'long running task still alive' : `call-${i}`,
    from: 'core', startedAt: 1000 + i * 10, status: i === 0 ? 'run' : 'ok', ...(i === 0 ? {} : { endedAt: 1005 + i * 10 }),
  }))
  const kept = keptEntries(manyEntries)
  assert.equal(kept.some(e => e.id === 'e0'), true)
  assert.equal(kept.length, 81)

  const defaultRows = renderFeed({ entries: manyEntries, counts: {} }, setupFrom({}))
  assert.equal(defaultRows.length, 16)
  assert.equal(defaultRows.at(-1)?.isHeld, true)
  assert.equal(defaultRows.at(-1)?.expandable, true)
  assert.equal(defaultRows.at(-1)?.tone, 'run')

  const fillRows = renderFeed({ entries: manyEntries, counts: {} }, setupFrom({ logRows: 'fill' }))
  assert.equal(fillRows.length, 100)

  const root = mkdtempSync(join(tmpdir(), 'lot-map-ui-'))
  const srv = createStandaloneServer({ appDataDirs: [root] }, { port: 0 })
  const base = `http://127.0.0.1:${(await srv.listen()).port}`
  try {
    writeJsonl(root, MAIN_ID, [
      user(0, '<USER_REQUEST>\ncheck parity\n</USER_REQUEST>'),
      planner(1, { tool_calls: [{ name: 'read_file', args: { Path: '"/very/long/directory-name-over-twenty-eight/file.ts"' } }] }),
      generic(1, 2, 'ok'),
      planner(5, { content: 'All done.' }),
    ])
    const res1 = await (await fetch(`${base}/api/map?conversationId=${MAIN_ID}&textSize=body&paneBackground=transparent&background=transparent&motion=reduced&contextCost=true`)).json()
    assert.deepEqual(res1.ui, { textSize: 'body', background: 'transparent', paneBackground: 'transparent', contextCost: true, motion: 'reduced' })
    const doneRow = res1.rows.find(r => r.label === 'answer ready')
    assert.equal(doneRow?.took, '5.0 s')
    assert.equal(res1.rows.find(r => r.label === 'new message')?.isMoment, true)
    assert.equal(res1.rows.find(r => r.label === 'new message')?.took, '—')
    assert.equal(res1.rows.find(r => r.label.includes('directory-name-over-twenty-eight'))?.expandable, true)

    const res2 = await (await fetch(`${base}/api/map?conversationId=${MAIN_ID}&textSize=caption&etag=${encodeURIComponent(res1.etag)}`)).json()
    assert.equal(res2.unchanged, undefined)
    assert.equal(res2.ui.textSize, 'caption')
  } finally {
    await srv.close()
    rmSync(root, { recursive: true, force: true })
  }
})
