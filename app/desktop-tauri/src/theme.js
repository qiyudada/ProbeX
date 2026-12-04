window.probexTheme = (() => {
  const colors = {
    default: '0, 214, 178',
    red: '248, 113, 113',
    orange: '251, 146, 60',
    yellow: '250, 204, 21',
    green: '74, 222, 128',
    blue: '56, 189, 248',
    indigo: '129, 140, 248',
    violet: '192, 132, 252',
  };

  function normalize(value) {
    if (typeof value === 'string' && Object.hasOwn(colors, value)) return value;
    if (value != null) console.warn('[app] Unknown theme; using default:', value);
    return 'default';
  }

  function apply(value) {
    const theme = normalize(value);
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.setProperty('--accent-rgb', colors[theme]);
    root.style.setProperty('--accent-blue-rgb', theme === 'default' ? '0, 167, 230' : colors[theme]);
    root.style.setProperty('--accent-violet-rgb', theme === 'default' ? '139, 108, 255' : colors[theme]);
    return theme;
  }

  return { colors, normalize, apply };
})();

window.probexTheme.apply(window.probexDesktop?.initialTheme);
