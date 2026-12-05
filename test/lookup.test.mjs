import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveEngine } from '../src/lookup.js'
import { PROJECT_CONFIG_FILE } from '../src/resolve.js'

/** Minimal subprocess service: every fake executable answers with a known version. */
function fakeSubprocess(versions, { onPath = '' } = {}) {
  return {
    async resolveExecutable(name) {
      if (onPath && name === 'godot') return onPath
      throw new Error(`${name} not on PATH`)
    },
    spawn({ argv }) {
      const output = versions[argv[0]] || ''
      const stream = (text) => ({
        readFrom() {
          return { text, nextOffset: text.length, lossy: false }
        },
      })
      return {
        collected: { stdout: stream(output ? `${output}\n` : ''), stderr: stream('') },
        done: Promise.resolve({ exitCode: output ? 0 : 1 }),
        terminate() {},
        waitForExit() {
          return Promise.resolve()
        },
      }
    },
  }
}

/** Create empty executable files so existence checks pass; return their paths. */
function fakeEngines(root, mapping) {
  const paths = {}
  for (const [name, version] of Object.entries(mapping)) {
    const path = join(root, name)
    writeFileSync(path, '')
    paths[version] = path
    paths[`name:${name}`] = path
  }
  return paths
}

function gameProject(root, { features, mono = false, file = '' }) {
  writeFileSync(
    join(root, 'project.godot'),
    `config_version=5\n\n[application]\n\nconfig/name="game"\nconfig/features=PackedStringArray(${features.map((tag) => `"${tag}"`).join(', ')})\n` +
      (mono ? '\n[dotnet]\n\nproject/assembly_name="game"\n' : ''),
  )
  if (file) writeFileSync(join(root, PROJECT_CONFIG_FILE), file)
  return root
}

test('resolves the engine the project features ask for, not the first one listed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engines = fakeEngines(root, { '47mono.exe': '4.7.2.stable.mono.official.a', '48.exe': '4.8.rc2.official.b' })
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), {
    features: ['4.7', 'C#', 'Forward Plus'],
    mono: true,
  })
  const subprocess = fakeSubprocess(
    {
      [engines['4.7.2.stable.mono.official.a']]: '4.7.2.stable.mono.official.a',
      [engines['4.8.rc2.official.b']]: '4.8.rc2.official.b',
    },
    { onPath: engines['4.7.2.stable.mono.official.a'] },
  )
  const resolved = await resolveEngine({
    subprocess,
    config: {
      engines: [
        { name: '48', path: engines['4.8.rc2.official.b'] },
        { name: '47-mono', path: engines['4.7.2.stable.mono.official.a'] },
      ],
    },
    project,
  })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.info.majorMinor, '4.7')
  assert.equal(resolved.engine.info.mono, true)
  assert.equal(resolved.engine.source, 'config')
  assert.deepEqual(resolved.warnings, [])
})

test('a project binding by alias wins over the inventory match', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engines = fakeEngines(root, { '47.exe': '4.7.2.stable.official.a', '48.exe': '4.8.rc2.official.b' })
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), {
    features: ['4.7', 'Forward Plus'],
    file: '{"engine":{"name":"48"}}',
  })
  const subprocess = fakeSubprocess(
    {
      [engines['4.7.2.stable.official.a']]: '4.7.2.stable.official.a',
      [engines['4.8.rc2.official.b']]: '4.8.rc2.official.b',
    },
    { onPath: engines['4.7.2.stable.official.a'] },
  )
  const resolved = await resolveEngine({
    subprocess,
    config: {
      engines: [
        { name: '47', path: engines['4.7.2.stable.official.a'] },
        { name: '48', path: engines['4.8.rc2.official.b'] },
      ],
    },
    project,
  })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.name, '48')
  assert.equal(resolved.engine.source, 'project')
  assert.equal(resolved.engine.info.majorMinor, '4.8')
})

test('a tool argument overrides slot and project; unknown aliases fail with the list', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engines = fakeEngines(root, { '47.exe': '4.7.2.stable.official.a', '48.exe': '4.8.rc2.official.b' })
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), { features: ['4.7'] })
  const subprocess = fakeSubprocess({
    [engines['4.7.2.stable.official.a']]: '4.7.2.stable.official.a',
    [engines['4.8.rc2.official.b']]: '4.8.rc2.official.b',
  })
  const config = {
    engines: [
      { name: '47', path: engines['4.7.2.stable.official.a'] },
      { name: '48', path: engines['4.8.rc2.official.b'] },
    ],
  }
  const byPath = await resolveEngine({ subprocess, config, project, argEngine: engines['4.8.rc2.official.b'] })
  assert.equal(byPath.engine.source, 'argument')
  assert.equal(byPath.engine.info.majorMinor, '4.8')
  assert.equal(byPath.warnings.length, 1)

  const unknown = await resolveEngine({ subprocess, config, project, argEngine: 'nope' })
  assert.match(unknown.error, /unknown engine "nope"; configured: 47, 48/)
})

test('a C# project rejects a non-mono engine with candidates named', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engines = fakeEngines(root, { '48.exe': '4.8.rc2.official.b' })
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), {
    features: ['4.8', 'C#'],
    mono: true,
  })
  const subprocess = fakeSubprocess({ [engines['4.8.rc2.official.b']]: '4.8.rc2.official.b' })
  const resolved = await resolveEngine({
    subprocess,
    config: { engines: [{ name: '48', path: engines['4.8.rc2.official.b'] }] },
    project,
  })
  assert.match(resolved.error, /not a \.NET build/)
  assert.match(resolved.error, /Candidates: 48=4\.8 rc2/)
})

test('an empty inventory falls back to godot on PATH', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engine = join(root, '47.exe')
  writeFileSync(engine, '')
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), { features: ['4.7'] })
  const subprocess = fakeSubprocess({ [engine]: '4.7.2.stable.official.a' }, { onPath: engine })
  const resolved = await resolveEngine({ subprocess, config: {}, project })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.source, 'path')
  assert.equal(resolved.engine.info.majorMinor, '4.7')
})

test('a filled inventory is authoritative; PATH adds no candidates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engine = join(root, '47.exe')
  writeFileSync(engine, '')
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), { features: ['4.7', 'C#'], mono: true })
  const subprocess = fakeSubprocess({ [engine]: '4.7.2.stable.mono.official.a' }, { onPath: engine })
  const resolved = await resolveEngine({
    subprocess,
    config: { engines: [{ name: '47-mono', path: engine }] },
    project,
  })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.source, 'config')
  assert.equal(resolved.candidates.length, 1)
})

test('an engine-free inventory is reported, never guessed', async () => {
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), { features: ['4.7'] })
  const resolved = await resolveEngine({ subprocess: fakeSubprocess({}), config: {}, project })
  assert.match(resolved.error, /No Godot executable found/)
})

test('declared metadata is a fallback when the executable cannot report a version', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const launcher = join(root, 'launcher.exe')
  writeFileSync(launcher, '')
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), { features: ['4.7'] })
  const resolved = await resolveEngine({
    subprocess: fakeSubprocess({}),
    config: { engines: [{ name: '47', path: launcher, version: '4.7', mono: false }] },
    project,
  })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.info.majorMinor, '4.7')
  assert.equal(resolved.engine.source, 'config')
})

test('quoted engine paths from Explorer resolve like plain paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'devkit-lookup-'))
  const engine = join(root, '47.exe')
  writeFileSync(engine, '')
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), { features: ['4.7'] })
  const subprocess = fakeSubprocess({ [engine]: '4.7.2.stable.official.a' })
  const resolved = await resolveEngine({
    subprocess,
    config: { engines: [{ name: '47', path: `"${engine}"` }] },
    project,
  })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.info.majorMinor, '4.7')
  assert.equal(resolved.engine.path, engine)
})

test('a relative engine.path in godot-devkit.json resolves against the project', async () => {
  const project = gameProject(mkdtempSync(join(tmpdir(), 'devkit-game-')), {
    features: ['4.7'],
    file: '{"engine":{"path":"tools/47.exe"}}',
  })
  mkdirSync(join(project, 'tools'), { recursive: true })
  const engine = join(project, 'tools', '47.exe')
  writeFileSync(engine, '')
  const subprocess = fakeSubprocess({ [engine]: '4.7.2.stable.official.a' })
  const resolved = await resolveEngine({ subprocess, config: {}, project })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.engine.path, engine)
  assert.equal(resolved.engine.source, 'project')
})
