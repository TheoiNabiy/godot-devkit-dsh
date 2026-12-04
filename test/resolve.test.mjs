import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  PROJECT_CONFIG_FILE,
  describeExpectation,
  engineLabel,
  engineProblems,
  findEngineEntry,
  majorMinor,
  normalizeEnginePath,
  parseEngineVersion,
  pickEngine,
  projectKey,
  readProjectConfig,
  readProjectExpectation,
  uniqueEngineName,
} from '../src/resolve.js'
import { preferredPort } from '../src/instance.js'

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'devkit-resolve-'))
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return root
}

function info(version, mono) {
  const parsed = parseEngineVersion(version)
  assert.ok(parsed)
  return parsed
}

test('parseEngineVersion reads a stable mono build', () => {
  const parsed = parseEngineVersion('4.7.2.stable.mono.official.ed1daf0bf')
  assert.equal(parsed.majorMinor, '4.7')
  assert.equal(parsed.version, '4.7.2')
  assert.equal(parsed.patch, 2)
  assert.equal(parsed.channel, 'stable')
  assert.equal(parsed.mono, true)
})

test('parseEngineVersion reads a release-candidate standard build', () => {
  const parsed = parseEngineVersion('4.8.rc2.official.5ba7e0ac4')
  assert.equal(parsed.majorMinor, '4.8')
  assert.equal(parsed.version, '4.8')
  assert.equal(parsed.patch, null)
  assert.equal(parsed.channel, 'rc2')
  assert.equal(parsed.mono, false)
})

test('parseEngineVersion ignores banner lines and rejects junk', () => {
  const parsed = parseEngineVersion('Godot Engine v4.7.2.stable.official\n4.7.2.stable.mono.official.ed1daf0bf\n')
  assert.equal(parsed.version, '4.7.2')
  assert.equal(parsed.mono, true)
  assert.equal(parseEngineVersion('no version here'), null)
  assert.equal(parseEngineVersion(''), null)
})

test('majorMinor keeps only the two version digits', () => {
  assert.equal(majorMinor('4.7.2'), '4.7')
  assert.equal(majorMinor('4.8'), '4.8')
  assert.equal(majorMinor(''), '')
})

test('readProjectExpectation reads the feature tag, C# and dotnet signals', () => {
  const csharp = project({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="game"\nconfig/features=PackedStringArray("4.7", "C#", "Forward Plus")\n\n[dotnet]\n\nproject/assembly_name="game"\n',
  })
  const expectation = readProjectExpectation(csharp)
  assert.equal(expectation.version, '4.7')
  assert.equal(expectation.mono, true)
  assert.equal(expectation.name, 'game')
  assert.ok(expectation.signals.length > 0)

  const plain = project({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/features=PackedStringArray("4.8", "Mobile")\n',
  })
  const plainExpectation = readProjectExpectation(plain)
  assert.equal(plainExpectation.version, '4.8')
  assert.equal(plainExpectation.mono, false)
})

test('readProjectExpectation treats a csproj as C# but ignores the .godot/mono cache', () => {
  const withCsproj = project({ 'project.godot': 'config_version=5\n', 'game.csproj': '<Project />\n' })
  assert.equal(readProjectExpectation(withCsproj).mono, true)

  const withMonoCache = project({ 'project.godot': 'config_version=5\n' })
  mkdirSync(join(withMonoCache, '.godot', 'mono'), { recursive: true })
  assert.equal(readProjectExpectation(withMonoCache).mono, false)
})

test('readProjectConfig handles absence, a valid binding and broken JSON', () => {
  const none = project({ 'project.godot': 'config_version=5\n' })
  assert.equal(readProjectConfig(none).present, false)

  const bound = project({
    'project.godot': 'config_version=5\n',
    [PROJECT_CONFIG_FILE]: '{"engine":{"name":"4.7-mono","version":"4.7","mono":true},"port":9131}\n',
  })
  const config = readProjectConfig(bound)
  assert.equal(config.ok, true)
  assert.equal(config.config.engine.name, '4.7-mono')
  assert.equal(config.config.engine.version, '4.7')
  assert.equal(config.config.engine.mono, true)
  assert.equal(config.config.port, 9131)

  const broken = project({ 'project.godot': 'config_version=5\n', [PROJECT_CONFIG_FILE]: '{not json' })
  const brokenConfig = readProjectConfig(broken)
  assert.equal(brokenConfig.ok, false)
  assert.match(brokenConfig.error, /godot-devkit\.json/)
})

test('engineProblems names a version and a flavor mismatch', () => {
  const expectation = { version: '4.7', mono: true }
  assert.deepEqual(engineProblems(info('4.7.2.stable.mono.official.x'), expectation), [])
  assert.match(engineProblems(info('4.8.rc2.official.x'), expectation)[0], /engine 4\.8, project expects 4\.7/)
  assert.match(engineProblems(info('4.7.2.stable.official.x'), expectation)[0], /not a \.NET build/)
})

test('pickEngine takes the unique match and the newest patch', () => {
  const candidates = [
    { name: '47a', path: 'a', source: 'config', info: info('4.7.2.stable.mono.official.a') },
    { name: '47b', path: 'b', source: 'config', info: info('4.7.4.stable.mono.official.b') },
    { name: '48', path: 'c', source: 'config', info: info('4.8.rc2.official.c') },
  ]
  const picked = pickEngine({ candidates, expectation: { version: '4.7', mono: true } })
  assert.equal(picked.engine.name, '47b')

  const single = pickEngine({ candidates, expectation: { version: '4.8', mono: false } })
  assert.equal(single.engine.name, '48')
})

test('pickEngine reports an ambiguous or empty field instead of guessing', () => {
  const same = [
    { name: 'x', path: 'x', source: 'config', info: info('4.7.2.stable.mono.official.x') },
    { name: 'y', path: 'y', source: 'config', info: info('4.7.2.stable.mono.official.y') },
  ]
  const ambiguous = pickEngine({ candidates: same, expectation: { version: '4.7', mono: true } })
  assert.match(ambiguous.error, /ambiguous engine/)

  const chosen = pickEngine({ candidates: same, expectation: { version: '4.7', mono: true }, defaultEngine: 'y' })
  assert.equal(chosen.engine.name, 'y')

  const none = pickEngine({
    candidates: [{ name: 'only', path: 'o', source: 'config', info: info('4.6.stable.official.o') }],
    expectation: { version: '4.8' },
  })
  assert.match(none.error, /no engine matches/)
})

test('describeExpectation spells out a C# project', () => {
  assert.equal(describeExpectation({ version: '4.7', mono: true }), '4.7 C#/.NET')
  assert.equal(describeExpectation({}), 'an unspecified engine')
})

test('projectKey is stable and platform aware', () => {
  const key = projectKey('C:\\Games\\Demo\\')
  assert.equal(key, projectKey('C:/Games/Demo'))
  if (process.platform === 'win32' || process.platform === 'darwin') {
    assert.equal(key, key.toLowerCase())
  }
})

test('preferredPort is deterministic and inside the range', () => {
  const first = preferredPort('c:/games/a', 9090, 32)
  assert.equal(first, preferredPort('c:/games/a', 9090, 32))
  assert.ok(first >= 9090 && first < 9122)
})

test('normalizeEnginePath strips Explorer quotes and whitespace', () => {
  assert.equal(normalizeEnginePath('  "C:\\Godot\\Godot.exe"  '), 'C:\\Godot\\Godot.exe')
  assert.equal(normalizeEnginePath("'C:/Godot/Godot.exe'"), 'C:/Godot/Godot.exe')
  assert.equal(normalizeEnginePath('“C:/Godot/Godot.exe”'), 'C:/Godot/Godot.exe')
  assert.equal(normalizeEnginePath('C:/Godot/Godot.exe'), 'C:/Godot/Godot.exe')
  assert.equal(normalizeEnginePath(''), '')
})

test('engineLabel names the version and flavor', () => {
  assert.equal(engineLabel({ version: '4.7.2', mono: true }), '4.7.2-mono')
  assert.equal(engineLabel({ version: '4.8', mono: false }), '4.8-standard')
  assert.equal(engineLabel({}), 'engine-standard')
})

test('uniqueEngineName sanitizes and de-duplicates aliases', () => {
  assert.equal(uniqueEngineName('4.7.2 mono', []), '4.7.2-mono')
  assert.equal(uniqueEngineName('4.7.2-mono', [{ name: '4.7.2-mono' }]), '4.7.2-mono-2')
  assert.equal(
    uniqueEngineName('4.7.2-mono', [{ name: '4.7.2-mono' }, { name: '4.7.2-mono-2' }]),
    '4.7.2-mono-3',
  )
})

test('findEngineEntry matches an alias or a path', () => {
  const engines = [
    { name: '47-mono', path: 'C:\\Godot\\47.exe' },
    { name: '48', path: 'D:\\Godot\\48.exe' },
  ]
  assert.equal(findEngineEntry(engines, '47-mono').name, '47-mono')
  assert.equal(findEngineEntry(engines, 'D:/Godot/48.exe').name, '48')
  assert.equal(findEngineEntry(engines, 'missing'), null)
})
