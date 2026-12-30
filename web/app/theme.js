/* The theme and font before the first paint. The page's own modules start later, and would flash a white page. */
(() => {
  const root = document.documentElement
  const stored = key => { try { return localStorage.getItem(key) } catch { return null } }
  const theme = stored('mc.theme')
  root.dataset.theme = ['tan', 'black', 'ember', 'cobalt'].includes(theme) ? theme : 'white'
  /* The same stacks as src/font-choice.js. */
  const fonts = {
    plex: '"IBM Plex Sans Variable", "IBM Plex Sans", "Segoe UI Variable", system-ui, sans-serif',
    manrope: '"Manrope Variable", "Segoe UI Variable", system-ui, sans-serif',
    source: '"Source Sans 3 Variable", "Segoe UI Variable", system-ui, sans-serif',
    system: '"Segoe UI Variable", system-ui, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    grotesk: '"Space Grotesk Variable", "Space Grotesk", "Segoe UI Variable", system-ui, sans-serif',
    mono: '"JetBrains Mono Variable", ui-monospace, "Cascadia Mono", Consolas, monospace',
  }
  const font = fonts[stored('mc.font')]
  if (font) root.style.setProperty('--font-ui', font)
  /* The desktop window (desktop/teharness-window.js) gives its title bar the colour this names. */
  const name = () => { root.dataset.teTheme = ['black', 'ember', 'cobalt'].includes(root.dataset.theme) ? 'dark' : 'light' }
  name()
  new MutationObserver(name).observe(root, { attributes: true, attributeFilter: ['data-theme'] })
})()
