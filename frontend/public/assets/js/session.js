/* ============================================================
   ComboMaster Fitness — Shared Session Manager
   Distinguishes unauthenticated sessions from network/server errors.
   ============================================================ */
(function () {
  'use strict';

  const CACHE_KEY = 'combo.session.user.v3';
  const CACHE_TTL = 60 * 1000;
  let booted = false;
  let layoutReady = false;
  const logoutBound = new WeakSet();

  function readCache() {
    try {
      const raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.at || Date.now() - parsed.at > CACHE_TTL) return null;
      return parsed.user || null;
    } catch (_) {
      return null;
    }
  }

  function writeCache(user) {
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({ user: user || null, at: Date.now() }));
    } catch (_) {}
  }

  function clearCache() {
    try { sessionStorage.removeItem(CACHE_KEY); } catch (_) {}
  }

  async function fetchMe() {
    try {
      const response = await fetch('/api/auth/me', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        cache: 'no-store'
      });

      if (response.status === 401) {
        return { status: 'unauthenticated', user: null };
      }
      if (!response.ok) {
        return { status: 'unavailable', user: null, httpStatus: response.status };
      }

      const data = await response.json();
      return { status: 'authenticated', user: data && data.user ? data.user : null };
    } catch (error) {
      return { status: 'unavailable', user: null, error: error };
    }
  }

  function dashboardHref(user) {
    if (!user) return 'login.html';
    return user.role === 'admin' ? 'admin-dashboard.html' : 'client-dashboard.html';
  }

  function bindLogoutHandlers() {
    document.querySelectorAll('[data-logout]').forEach((button) => {
      if (logoutBound.has(button)) return;
      logoutBound.add(button);

      button.addEventListener('click', async (event) => {
        event.preventDefault();
        if (button.dataset.loggingOut === 'true') return;

        button.dataset.loggingOut = 'true';
        button.setAttribute('aria-busy', 'true');
        const originalText = button.textContent;
        button.disabled = true;

        try {
          const response = await fetch('/api/auth/logout', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { Accept: 'application/json' }
          });

          // A 401 means there is no longer an authenticated server session.
          if (!response.ok && response.status !== 401) {
            throw new Error(`Logout failed (${response.status})`);
          }

          clearCache();
          window.ComboSession.user = null;
          window.location.assign('login.html');
        } catch (error) {
          button.disabled = false;
          button.dataset.loggingOut = 'false';
          button.removeAttribute('aria-busy');
          button.textContent = originalText;
          console.error('[session] Logout could not be completed:', error);
          document.dispatchEvent(new CustomEvent('session:error', {
            detail: { type: 'logout', message: 'Unable to log out. Check your connection and try again.' }
          }));
        }
      });
    });
  }

  function applyToDom(user, options) {
    const isLoggedIn = !!(user && user.id);
    const preserveOnUnavailable = options && options.preserveOnUnavailable;

    // If the API is unavailable, do not falsely replace the last known UI state.
    if (!preserveOnUnavailable) {
      document.querySelectorAll('[data-auth="guest"]').forEach((element) => {
        element.classList.toggle('hidden', isLoggedIn);
      });
      document.querySelectorAll('[data-auth="user"]').forEach((element) => {
        element.classList.toggle('hidden', !isLoggedIn);
      });
    }

    if (isLoggedIn) {
      document.querySelectorAll('[data-user-name]').forEach((element) => {
        element.textContent = user.name || 'Athlete';
      });
      document.querySelectorAll('[data-user-email]').forEach((element) => {
        element.textContent = user.email || '';
      });
      document.querySelectorAll('[data-dashboard-link]').forEach((element) => {
        element.setAttribute('href', dashboardHref(user));
      });
    }

    bindLogoutHandlers();
    document.dispatchEvent(new CustomEvent('session:ready', {
      detail: { user: isLoggedIn ? user : null, available: !preserveOnUnavailable }
    }));
  }

  async function refresh() {
    const result = await fetchMe();

    if (result.status === 'unauthenticated') {
      window.ComboSession.user = null;
      clearCache();
      applyToDom(null);
      return null;
    }

    if (result.status === 'authenticated') {
      window.ComboSession.user = result.user;
      writeCache(result.user);
      applyToDom(result.user);
      return result.user;
    }

    // Preserve a still-valid cached view during a temporary outage.
    applyToDom(window.ComboSession.user, { preserveOnUnavailable: !!window.ComboSession.user });
    document.dispatchEvent(new CustomEvent('session:unavailable', {
      detail: { httpStatus: result.httpStatus || null }
    }));
    return window.ComboSession.user;
  }

  window.ComboSession = {
    user: null,
    isLoggedIn: function () {
      return !!(this.user && this.user.id);
    },
    refresh: refresh,
    clear: function () {
      this.user = null;
      clearCache();
      applyToDom(null);
    }
  };

  async function boot() {
    if (booted) {
      bindLogoutHandlers();
      return;
    }
    booted = true;

    const cached = readCache();
    if (cached) {
      window.ComboSession.user = cached;
      applyToDom(cached);
    }

    await refresh();
  }

  function maybeBoot() {
    if (booted) {
      bindLogoutHandlers();
      return;
    }

    const navbarHost = document.getElementById('site-navbar');
    const hasInjectedAuth = !!document.querySelector('[data-auth="guest"], [data-auth="user"]');

    // Wait for layout:ready when the navbar is injected asynchronously.
    if (navbarHost && !layoutReady && !hasInjectedAuth) return;
    boot();
  }

  document.addEventListener('layout:ready', function () {
    layoutReady = true;
    maybeBoot();
  });

  document.addEventListener('DOMContentLoaded', maybeBoot);

  // If session.js is loaded after layout.js has already injected the navbar.
  if (document.readyState !== 'loading') maybeBoot();
})();
