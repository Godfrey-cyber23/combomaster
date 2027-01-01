(function () {
  'use strict';

  const STORAGE_KEY = 'cm-theme';
  const LEGACY_KEYS = ['theme', 'clientTheme', 'adminTheme'];
  const TOGGLE_SELECTOR = '[data-theme-toggle], .theme-toggle-btn, #theme-toggle-desktop, #theme-toggle-mobile';
  const systemTheme = window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: light)')
    : null;

  function readStorage(key) {
    try { return window.localStorage.getItem(key); }
    catch (error) {
      console.warn('[theme] Could not read the theme preference:', error);
      return null;
    }
  }

  function writeStorage(value) {
    try { window.localStorage.setItem(STORAGE_KEY, value); }
    catch (error) { console.warn('[theme] Could not save the theme preference:', error); }
  }

  function initialTheme() {
    const saved = readStorage(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    for (const key of LEGACY_KEYS) {
      const legacy = readStorage(key);
      if (legacy === 'light' || legacy === 'dark') {
        writeStorage(legacy);
        return legacy;
      }
    }
    return systemTheme?.matches
      ? 'light'
      : 'dark';
  }

  let activeTheme = initialTheme();
  document.documentElement.dataset.theme = activeTheme;
  const initialThemeMeta = document.querySelector('meta[name="theme-color"]');
  if (initialThemeMeta) {
    initialThemeMeta.setAttribute('content', activeTheme === 'light' ? '#f3f5f8' : '#090c12');
  }

  function refreshControls() {
    const isLight = activeTheme === 'light';
    const action = isLight ? 'dark' : 'light';
    const iconName = isLight ? 'moon' : 'sun';
    document.querySelectorAll(TOGGLE_SELECTOR).forEach((button) => {
      button.setAttribute('aria-label', `Switch to ${action} mode`);
      button.setAttribute('title', `Switch to ${action} mode`);
      button.setAttribute('aria-pressed', String(isLight));
      const icon = button.querySelector('[data-theme-icon], i, svg');
      if (icon?.tagName.toLowerCase() === 'svg') {
        const replacement = document.createElement('i');
        replacement.className = Array.from(icon.classList)
          .filter((name) => name !== 'lucide' && !name.startsWith('lucide-'))
          .join(' ');
        if (icon.id) replacement.id = icon.id;
        if (icon.hasAttribute('data-theme-icon')) replacement.setAttribute('data-theme-icon', '');
        if (icon.getAttribute('aria-hidden')) replacement.setAttribute('aria-hidden', icon.getAttribute('aria-hidden'));
        replacement.setAttribute('data-lucide', iconName);
        icon.replaceWith(replacement);
      } else if (icon) {
        icon.setAttribute('data-lucide', iconName);
      }
    });
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function updateChartDefaults() {
    if (!window.Chart || !window.Chart.defaults) return;
    const style = window.getComputedStyle(document.documentElement);
    const text = style.getPropertyValue('--text-muted').trim();
    const border = style.getPropertyValue('--border-color').trim();
    window.Chart.defaults.color = text;
    window.Chart.defaults.borderColor = border;
    Object.values(window.Chart.instances || {}).forEach((chart) => {
      chart.options.color = text;
      Object.values(chart.options.scales || {}).forEach((scale) => {
        scale.ticks = { ...scale.ticks, color: text };
        scale.grid = { ...scale.grid, color: border };
        scale.border = { ...scale.border, color: border };
      });
      if (chart.options.plugins?.legend?.labels) chart.options.plugins.legend.labels.color = text;
      if (chart.options.plugins?.tooltip) {
        chart.options.plugins.tooltip.titleColor = text;
        chart.options.plugins.tooltip.bodyColor = text;
        chart.options.plugins.tooltip.backgroundColor = style.getPropertyValue('--bg-secondary').trim();
        chart.options.plugins.tooltip.borderColor = border;
        chart.options.plugins.tooltip.borderWidth = 1;
      }
      chart.update('none');
    });
  }

  function apply(theme, persist) {
    activeTheme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = activeTheme;
    if (document.body) {
      document.body.dataset.theme = activeTheme;
      document.body.classList.toggle('light-theme', activeTheme === 'light');
      document.body.classList.remove('light-mode');
    }
    if (persist) writeStorage(activeTheme);
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', activeTheme === 'light' ? '#f3f5f8' : '#090c12');
    }
    refreshControls();
    updateChartDefaults();
    document.dispatchEvent(new CustomEvent('theme:change', { detail: { theme: activeTheme } }));
  }

  function toggle() {
    apply(activeTheme === 'light' ? 'dark' : 'light', true);
  }

  window.ComboTheme = {
    get: () => activeTheme,
    set: (theme) => apply(theme, true),
    toggle,
    refresh: refreshControls
  };

  document.addEventListener('DOMContentLoaded', () => {
    apply(activeTheme, false);
  }, { once: true });

  document.addEventListener('click', (event) => {
    const target = event.target?.closest ? event.target : event.target?.parentElement;
    const toggleButton = target?.closest(TOGGLE_SELECTOR);
    if (!toggleButton || toggleButton.disabled) return;
    event.preventDefault();
    toggle();
  });

  document.addEventListener('layout:ready', refreshControls);
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY && (event.newValue === 'light' || event.newValue === 'dark')) {
      apply(event.newValue, false);
    }
  });
  if (systemTheme?.addEventListener) {
    systemTheme.addEventListener('change', (event) => {
      if (!['light', 'dark'].includes(readStorage(STORAGE_KEY))) {
        apply(event.matches ? 'light' : 'dark', false);
      }
    });
  } else {
    systemTheme?.addListener?.((event) => {
      if (!['light', 'dark'].includes(readStorage(STORAGE_KEY))) {
        apply(event.matches ? 'light' : 'dark', false);
      }
    });
  }
})();
