const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const publicRoot = path.resolve(__dirname, '../../frontend/public');
const themeSource = fs.readFileSync(path.join(publicRoot, 'assets/js/theme.js'), 'utf8');

function createThemeRuntime({ stored = {}, systemLight = false } = {}) {
  const values = new Map(Object.entries(stored));
  const documentListeners = new Map();
  const windowListeners = new Map();
  const attributes = {};
  const iconAttributes = {};
  const bodyClasses = new Set();
  const toggleButton = {
    disabled: false,
    setAttribute: (name, value) => { attributes[name] = value; },
    querySelector: () => ({
      tagName: 'I',
      setAttribute: (name, value) => { iconAttributes[name] = value; }
    })
  };
  const themeMeta = {
    setAttribute: (name, value) => { attributes[`meta-${name}`] = value; }
  };
  const document = {
    documentElement: { dataset: {} },
    body: {
      dataset: {},
      classList: {
        toggle(name, force) {
          if (force) bodyClasses.add(name);
          else bodyClasses.delete(name);
          return bodyClasses.has(name);
        },
        remove(name) { bodyClasses.delete(name); }
      }
    },
    querySelector: () => themeMeta,
    querySelectorAll: () => [toggleButton],
    addEventListener: (name, listener) => documentListeners.set(name, listener),
    dispatchEvent: (event) => {
      document.lastEvent = event;
      return true;
    }
  };
  const systemPreference = {
    matches: systemLight,
    addEventListener: (name, listener) => windowListeners.set(`system:${name}`, listener)
  };
  const window = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value)
    },
    matchMedia: () => systemPreference,
    addEventListener: (name, listener) => windowListeners.set(name, listener),
    getComputedStyle: () => ({
      getPropertyValue: (name) => ({
        '--text-muted': '#566477',
        '--border-color': '#d9e0e8',
        '--bg-secondary': '#ffffff'
      })[name] || ''
    })
  };
  class CustomEvent {
    constructor(type, options) {
      this.type = type;
      this.detail = options?.detail;
    }
  }

  vm.runInNewContext(themeSource, { window, document, CustomEvent, console });
  return {
    window, document, values, attributes, iconAttributes, bodyClasses,
    documentListeners, windowListeners, toggleButton
  };
}

test('theme controller migrates legacy preferences and uses system preference as fallback', () => {
  const migrated = createThemeRuntime({ stored: { adminTheme: 'light' } });
  assert.equal(migrated.document.documentElement.dataset.theme, 'light');
  assert.equal(migrated.values.get('cm-theme'), 'light');

  const system = createThemeRuntime({ systemLight: true });
  assert.equal(system.document.documentElement.dataset.theme, 'light');
});

test('one theme toggle updates the root, icon, accessible label, event, and persisted preference', () => {
  const runtime = createThemeRuntime({ stored: { 'cm-theme': 'dark' } });
  runtime.documentListeners.get('DOMContentLoaded')();
  let prevented = false;
  runtime.documentListeners.get('click')({
    target: { closest: () => runtime.toggleButton },
    preventDefault: () => { prevented = true; }
  });

  assert.equal(prevented, true);
  assert.equal(runtime.document.documentElement.dataset.theme, 'light');
  assert.equal(runtime.document.body.dataset.theme, 'light');
  assert.equal(runtime.bodyClasses.has('light-theme'), true);
  assert.equal(runtime.values.get('cm-theme'), 'light');
  assert.equal(runtime.iconAttributes['data-lucide'], 'moon');
  assert.equal(runtime.attributes['aria-label'], 'Switch to dark mode');
  assert.equal(runtime.document.lastEvent.detail.theme, 'light');
});

test('storage events synchronize theme across open pages without rewriting storage', () => {
  const runtime = createThemeRuntime({ stored: { 'cm-theme': 'dark' } });
  runtime.values.set('cm-theme', 'light');
  runtime.windowListeners.get('storage')({ key: 'cm-theme', newValue: 'light' });
  assert.equal(runtime.document.documentElement.dataset.theme, 'light');
  assert.equal(runtime.values.get('cm-theme'), 'light');
});

test('every page uses the shared theme controller and stylesheet', () => {
  const pages = fs.readdirSync(publicRoot).filter((entry) => entry.endsWith('.html'));
  assert.ok(pages.length >= 15);
  for (const page of pages) {
    const html = fs.readFileSync(path.join(publicRoot, page), 'utf8');
    const headEnd = html.indexOf('</head>');
    const controller = html.indexOf('/assets/js/theme.js');
    const stylesheet = html.indexOf('/assets/css/theme.css');
    assert.ok(headEnd > 0, `${page} should have a document head`);
    assert.ok(controller >= 0 && controller < headEnd, `${page} should load the controller in the head`);
    assert.ok(stylesheet >= 0 && stylesheet < headEnd, `${page} should load theme tokens in the head`);
    assert.doesNotMatch(html, /localStorage\.(?:getItem|setItem)\(['"](?:theme|adminTheme|clientTheme)['"]/);
  }
});

test('light and dark text tokens meet AA contrast against their base backgrounds', () => {
  const css = fs.readFileSync(path.join(publicRoot, 'assets/css/theme.css'), 'utf8');
  const darkBlock = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1];
  const lightBlock = css.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(darkBlock && lightBlock);

  const readHex = (block, name) => {
    const value = block.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1];
    assert.ok(value, `Expected --${name} to be a hex token`);
    return value;
  };
  const luminance = (hex) => {
    const channels = hex.slice(1).match(/../g).map((part) => parseInt(part, 16) / 255)
      .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const contrast = (foreground, background) => {
    const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return (values[0] + 0.05) / (values[1] + 0.05);
  };

  for (const tokens of [darkBlock, lightBlock]) {
    assert.ok(contrast(readHex(tokens, 'text-main'), readHex(tokens, 'bg-base')) >= 4.5);
    assert.ok(contrast(readHex(tokens, 'text-muted'), readHex(tokens, 'bg-base')) >= 4.5);
  }
});
