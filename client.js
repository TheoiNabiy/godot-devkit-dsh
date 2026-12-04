/**
 * Client half: the engine inventory page on the Plugins page.
 *
 * It registers `plugins.row.config` for this bundle's row, so the row gains a
 * Configure control; the page is the path field the user fills to add a Godot
 * executable. Saves go through the settings form (`engines` is a volatile
 * config field), so the running plugin picks the entry up without a restart.
 */
window.__ModuleLoader__.load({
  id: 'godot-devkit-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROW_NS = 'tool-godot-devkit'
    const ROW_CONFIG_KEY = 'godot-devkit-dsh#tool-godot-devkit'

    /** Explorer's "Copy as path" adds quotes; strip matched quotes and spaces. */
    const cleanPath = (value) => {
      let text = String(value === null || value === undefined ? '' : value).trim()
      const pairs = [['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’']]
      let changed = true
      while (changed && text.length >= 2) {
        changed = false
        for (const [open, close] of pairs) {
          if (text.startsWith(open) && text.endsWith(close)) {
            text = text.slice(open.length, text.length - close.length).trim()
            changed = true
          }
        }
      }
      return text
    }

    const style = {
      root: { display: 'grid', gap: '10px', fontSize: '13px', lineHeight: 1.5 },
      list: { listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '6px' },
      row: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 10px',
        border: '1px solid rgba(127,127,127,.28)', borderRadius: '8px',
      },
      name: { flex: '0 0 auto', opacity: 0.75, minWidth: '72px' },
      path: {
        flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: '12px',
      },
      form: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      input: {
        flex: '1 1 260px', minWidth: 0, padding: '7px 9px', borderRadius: '8px',
        border: '1px solid rgba(127,127,127,.4)', background: 'transparent', color: 'inherit', font: 'inherit',
      },
      alias: { flex: '0 0 150px' },
      button: {
        padding: '7px 11px', borderRadius: '8px', border: '1px solid rgba(127,127,127,.4)',
        background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer',
      },
      hint: { margin: 0, opacity: 0.65 },
      error: { margin: 0, color: '#e5534b' },
    }

    function EngineInventoryPage(props) {
      const config = props.config
      const [path, setPath] = React.useState('')
      const [alias, setAlias] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [, bump] = React.useReducer((value) => value + 1, 0)

      React.useEffect(() => {
        if (!config) return undefined
        return config.subscribe(() => bump())
      }, [config])

      const snapshot = config ? config.getSnapshot() : undefined
      const value = snapshot && snapshot.value && typeof snapshot.value === 'object' ? snapshot.value : {}
      const engines = Array.isArray(value.engines) ? value.engines : []

      if (props.view === 'summary') {
        return h('span', null, engines.length === 0 ? '未配置引擎 / no engines' : `${engines.length} 个引擎 / engines`)
      }
      if (!config) {
        return h('p', { style: style.hint }, '此环境未提供插件配置 / Configuration is not available here.')
      }

      const write = async (next) => {
        setBusy(true)
        setError('')
        try {
          const ok = await config.mutate([{ op: 'set', path: ['engines'], value: next }])
          if (!ok) setError('保存失败，请刷新后重试 / Save failed; reload and retry.')
          return ok
        } catch (failure) {
          setError(String((failure && failure.message) || failure))
          return false
        } finally {
          setBusy(false)
        }
      }

      const add = async () => {
        const target = cleanPath(path)
        if (target === '') return
        const listed = engines.some((item) => cleanPath(item && item.path).toLowerCase() === target.toLowerCase())
        if (listed) {
          setError('该路径已在清单中 / Already listed')
          return
        }
        const next = engines.map((item) => ({ name: String((item && item.name) || ''), path: cleanPath(item && item.path) }))
        next.push({ name: alias.trim(), path: target })
        if (await write(next)) {
          setPath('')
          setAlias('')
        }
      }

      const remove = (index) => {
        const next = engines
          .filter((_, current) => current !== index)
          .map((item) => ({ name: String((item && item.name) || ''), path: cleanPath(item && item.path) }))
        void write(next)
      }

      return h('div', { style: style.root }, [
        h('p', { key: 'hint', style: style.hint }, '填可执行文件路径即可添加，保存后立即生效 / Paste an executable path; it applies immediately.'),
        engines.length === 0
          ? h('p', { key: 'empty', style: style.hint }, '尚未配置引擎 / No engines configured yet.')
          : h('ul', { key: 'list', style: style.list }, engines.map((item, index) =>
              h('li', { key: `${index}:${item && item.path}`, style: style.row }, [
                h('span', { key: 'name', style: style.name }, (item && item.name) || '—'),
                h('span', { key: 'path', style: style.path, title: cleanPath(item && item.path) }, cleanPath(item && item.path)),
                h('button', {
                  key: 'remove', type: 'button', style: style.button, disabled: busy,
                  onClick: () => remove(index),
                }, '移除 / Remove'),
              ]),
            )),
        h('div', { key: 'form', style: style.form }, [
          h('input', {
            key: 'path',
            style: style.input,
            value: path,
            placeholder: 'Godot 可执行文件路径 / Engine executable path',
            spellCheck: false,
            onChange: (event) => setPath(event.target.value),
          }),
          h('input', {
            key: 'alias',
            style: { ...style.input, ...style.alias },
            value: alias,
            placeholder: '别名 / alias',
            spellCheck: false,
            onChange: (event) => setAlias(event.target.value),
          }),
          h('button', { key: 'add', type: 'button', style: style.button, disabled: busy, onClick: add }, '添加 / Add'),
        ]),
        error ? h('p', { key: 'error', style: style.error }, error) : null,
      ])
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const form = ctx.configForms.get(ROW_NS)
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_CONFIG_KEY,
          inject: () => ({ config: form }),
        }, EngineInventoryPage))
      },
    }
  },
})
