(function () {
  'use strict';

  var INSIGHTS_SRC = '/_vercel/insights/script.js';
  var PRIMARY_HOST = 'bizarro-melee.vercel.app';
  var VERCEL_APP_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.vercel\.app$/;

  function isBlockedHost(hostname) {
    if (!hostname) return true;
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '0.0.0.0' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname === 'dpad.games' ||
      hostname.endsWith('.dpad.games')
    );
  }

  function isAllowedHost(hostname) {
    if (isBlockedHost(hostname)) return false;
    return hostname === PRIMARY_HOST || VERCEL_APP_HOST_RE.test(hostname);
  }

  function isEmbeddedOrNative(win, doc) {
    try {
      if (win.self !== win.top) return true;
    } catch (_err) {
      return true;
    }

    if (
      win.dpad ||
      win.Z2H ||
      win.DPAD ||
      win.__DPAD__ ||
      win.dpadSDK ||
      win.Capacitor ||
      win.cordova ||
      win.PhoneGap ||
      win.ReactNativeWebView ||
      win.electron ||
      win.__TAURI__ ||
      win.__TAURI_INTERNALS__ ||
      (win.process && win.process.versions && win.process.versions.electron) ||
      (win.webkit && win.webkit.messageHandlers)
    ) {
      return true;
    }

    var root = doc && doc.documentElement;
    if (root && root.dataset) {
      if (root.dataset.offlineBuild === 'true' || root.dataset.dpadBuild === 'true') {
        return true;
      }
    }

    return false;
  }

  function shouldEnableVercelAnalytics(win, doc, nav) {
    if (!win || !doc || !win.location) return false;
    if (win.location.protocol !== 'https:') return false;

    var hostname = String(win.location.hostname || '').toLowerCase().replace(/\.$/, '');
    if (!isAllowedHost(hostname)) return false;

    if (nav && nav.onLine === false) return false;
    if (isEmbeddedOrNative(win, doc)) return false;

    return true;
  }

  function loadVercelAnalytics() {
    var win = typeof window !== 'undefined' ? window : null;
    var doc = typeof document !== 'undefined' ? document : null;
    var nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!shouldEnableVercelAnalytics(win, doc, nav)) return;

    if (typeof doc.querySelector === 'function' && doc.querySelector('script[src="' + INSIGHTS_SRC + '"]')) {
      return;
    }

    win.va = win.va || function () {
      (win.vaq = win.vaq || []).push(arguments);
    };

    var script = doc.createElement('script');
    script.defer = true;
    script.src = INSIGHTS_SRC;
    var target = doc.head || doc.documentElement || doc.body;
    if (target) target.appendChild(script);
  }

  loadVercelAnalytics();
})();
