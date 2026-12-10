/* ============================================================
   ComboMaster Fitness — Shared Layout Loader
   Loads navbar/footer and initialises shared UI behaviour.
   ============================================================ */
(function () {
  'use strict';

  const COMPONENTS = [
    { target: 'site-navbar', file: '/components/navbar.html' },
    { target: 'site-footer', file: '/components/footer.html' }
  ];

  const THEME_KEY = 'cm-theme';
  const CART_KEY = 'cm-shop-cart';
  const bound = {
    theme: false,
    mobileMenu: false,
    scroll: false,
    storage: false,
    liveChat: false
  };

  function safeStorageGet(key) {
    try { return window.localStorage.getItem(key); }
    catch (_) { return null; }
  }

  function safeStorageSet(key, value) {
    try { window.localStorage.setItem(key, value); }
    catch (error) { console.warn('[layout] Could not save preference:', error); }
  }

  function applyTheme(theme, persist) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.body.classList.toggle('light-theme', next === 'light');
    updateThemeControls(next);
    if (persist) safeStorageSet(THEME_KEY, next);
    document.documentElement.dataset.theme = next;
    document.dispatchEvent(new CustomEvent('theme:change', {
      detail: { theme: next }
    }));
  }

  function updateThemeControls(theme) {
    const isLight = theme === 'light';
    const iconName = isLight ? 'sun' : 'moon';
    [
      ['theme-toggle-desktop', 'theme-icon-desktop'],
      ['theme-toggle-mobile', 'theme-icon-mobile']
    ].forEach(([buttonId, iconId]) => {
      const button = document.getElementById(buttonId);
      const icon = document.getElementById(iconId);
      if (button) {
        button.setAttribute('aria-label', isLight ? 'Switch to dark mode' : 'Switch to light mode');
        button.setAttribute('aria-pressed', String(isLight));
        button.setAttribute('title', isLight ? 'Switch to dark mode' : 'Switch to light mode');
      }
      if (icon) icon.setAttribute('data-lucide', iconName);
    });
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  async function inject({ target, file }) {
    const host = document.getElementById(target);
    if (!host) return null;
    try {
      const response = await fetch(file, { cache: 'no-cache' });
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      host.innerHTML = await response.text();
      return host;
    } catch (error) {
      console.error(`[layout] Failed to load ${file}:`, error);
      host.innerHTML = `
        <div class="layout-load-error" role="status">
          The shared ${target === 'site-navbar' ? 'navigation' : 'footer'} could not be loaded.
          Please refresh the page or check your connection.
        </div>`;
      return host;
    }
  }

  function highlightActiveLinks() {
    const currentPage = (window.location.pathname.split('/').pop() || 'index.html').toLowerCase();

    document.querySelectorAll('.nav-link, .mobile-nav-link').forEach((link) => {
      const rawHref = (link.getAttribute('href') || '').split('#')[0].split('?')[0];
      const targetPage = (rawHref.split('/').pop() || 'index.html').toLowerCase();
      const active = targetPage === currentPage;

      link.classList.toggle('is-active', active);
      link.classList.toggle('font-semibold', active);
      link.setAttribute('aria-current', active ? 'page' : 'false');
      if (!active) link.removeAttribute('aria-current');
    });
  }

  function initTheme() {
    if (bound.theme) return;
    bound.theme = true;

    const savedTheme = safeStorageGet(THEME_KEY);
    applyTheme(savedTheme || 'dark', false);

    ['theme-toggle-desktop', 'theme-toggle-mobile'].forEach((id) => {
      const button = document.getElementById(id);
      if (!button) return;
      button.addEventListener('click', () => {
        const current = document.body.classList.contains('light-theme') ? 'light' : 'dark';
        applyTheme(current === 'light' ? 'dark' : 'light', true);
      });
    });
  }

  function setMobileMenu(open) {
    const menu = document.getElementById('mobile-menu');
    const toggle = document.getElementById('mobile-toggle');
    if (!menu || !toggle) return;

    menu.classList.toggle('open', open);
    menu.setAttribute('aria-hidden', String(!open));
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu');

    const icon = document.getElementById('menu-icon');
    if (icon) icon.setAttribute('data-lucide', open ? 'x' : 'menu');
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function initMobileMenu() {
    if (bound.mobileMenu) return;
    const toggle = document.getElementById('mobile-toggle');
    const menu = document.getElementById('mobile-menu');
    if (!toggle || !menu) return;
    bound.mobileMenu = true;

    toggle.setAttribute('aria-controls', 'mobile-menu');
    toggle.setAttribute('aria-expanded', 'false');
    menu.setAttribute('aria-hidden', 'true');

    // Kept global because existing navbar links call closeMobileMenu().
    window.closeMobileMenu = () => setMobileMenu(false);

    toggle.addEventListener('click', () => {
      setMobileMenu(!menu.classList.contains('open'));
    });

    menu.addEventListener('click', (event) => {
      if (event.target.closest('a')) setMobileMenu(false);
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && menu.classList.contains('open')) {
        setMobileMenu(false);
        toggle.focus();
      }
    });

    document.addEventListener('click', (event) => {
      if (!menu.classList.contains('open')) return;
      const navbar = document.getElementById('navbar');
      if (navbar && !navbar.contains(event.target)) setMobileMenu(false);
    });

    window.addEventListener('resize', () => {
      if (window.matchMedia('(min-width: 1280px)').matches) setMobileMenu(false);
    }, { passive: true });
  }

  function updateCartCount() {
    let items = [];
    try {
      const saved = safeStorageGet(CART_KEY);
      const parsed = saved ? JSON.parse(saved) : [];
      if (Array.isArray(parsed)) items = parsed;
    } catch (error) {
      console.warn('[layout] Could not read the saved cart:', error);
    }

    const count = items.reduce((total, item) => {
      const quantity = Number(item && item.quantity);
      return total + (Number.isFinite(quantity) && quantity > 0 ? Math.floor(quantity) : 0);
    }, 0);

    [
      ['cart-trigger', 'cart-trigger-count'],
      ['cart-trigger-mobile', 'cart-trigger-count-mobile']
    ].forEach(([triggerId, badgeId]) => {
      const trigger = document.getElementById(triggerId);
      const badge = document.getElementById(badgeId);
      if (badge) badge.textContent = String(count);
      if (trigger) {
        trigger.setAttribute('aria-label',
          `Shopping cart, ${count} ${count === 1 ? 'item' : 'items'}`);
      }
    });
  }

  function initScrollEffects() {
    if (bound.scroll) return;
    const navbar = document.getElementById('navbar');
    if (!navbar) return;
    bound.scroll = true;

    const update = () => {
      navbar.classList.toggle('nav-scrolled', window.scrollY > 24);
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
  }

  function initStorageSync() {
    if (bound.storage) return;
    bound.storage = true;

    window.addEventListener('storage', (event) => {
      if (event.key === THEME_KEY && event.newValue) {
        applyTheme(event.newValue, false);
      }
      if (event.key === CART_KEY) updateCartCount();
    });
  }

  function initLiveChat() {
    if (bound.liveChat) return;
    bound.liveChat = true;

    const source = 'https://embed.tawk.to/6acba13b90330834c24d263f/1k4lmrkc1';
    window.Tawk_API = window.Tawk_API || {};
    const userName = safeStorageGet('userName');

    if (userName) {
      window.Tawk_API.onLoad = function () {
        if (window.Tawk_API && typeof window.Tawk_API.setAttributes === 'function') {
          window.Tawk_API.setAttributes({ name: userName });
        }
      };
    }

    if (document.querySelector(`script[src="${source}"]`)) return;
    const script = document.createElement('script');
    script.async = true;
    script.src = source;
    script.charset = 'UTF-8';
    script.setAttribute('crossorigin', '*');
    document.body.appendChild(script);
  }

  async function boot() {
    const [navbarHost, footerHost] = await Promise.all(COMPONENTS.map(inject));

    highlightActiveLinks();
    initTheme();
    initMobileMenu();
    initScrollEffects();
    updateCartCount();
    initStorageSync();
    initLiveChat();

    const year = document.getElementById('footer-year');
    if (year) year.textContent = String(new Date().getFullYear());

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }

    document.dispatchEvent(new CustomEvent('layout:ready', {
      detail: { navbar: navbarHost, footer: footerHost }
    }));
  }

  // Apply the theme as soon as this script runs, before async partial loading.
  applyTheme(safeStorageGet(THEME_KEY) || 'dark', false);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // Optional public helper for pages that change cart contents in-place.
  window.ComboLayout = window.ComboLayout || {};
  window.ComboLayout.refreshCartCount = updateCartCount;
  window.ComboLayout.setTheme = (theme) => applyTheme(theme, true);
})();
