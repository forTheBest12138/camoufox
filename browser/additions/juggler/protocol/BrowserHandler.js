/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

"use strict";

const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const {XPIProvider} = ChromeUtils.importESModule("resource://gre/modules/addons/XPIProvider.sys.mjs");
const {TargetRegistry} = ChromeUtils.importESModule("resource://gre/modules/juggler/TargetRegistry.js");
const {Helper} = ChromeUtils.importESModule('resource://gre/modules/juggler/Helper.js');
const {PageHandler} = ChromeUtils.importESModule("resource://gre/modules/juggler/protocol/PageHandler.js");
const {AppConstants} = ChromeUtils.importESModule("resource://gre/modules/AppConstants.sys.mjs");

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
  clearTimeout: "resource://gre/modules/Timer.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const helper = new Helper();

export class BrowserHandler {
  constructor(session, dispatcher, targetRegistry, startCompletePromise, onclose) {
    this._session = session;
    this._dispatcher = dispatcher;
    this._targetRegistry = targetRegistry;
    this._enabled = false;
    this._attachToDefaultContext = false;
    this._eventListeners = [];
    this._createdBrowserContextIds = new Set();
    this._attachedSessions = new Map();
    this._onclose = onclose;
    this._startCompletePromise = startCompletePromise;
    this._privilegedSandbox = null;
  }

  async ['Browser.enable']({attachToDefaultContext, userPrefs = []}) {
    if (this._enabled)
      return;
    await this._startCompletePromise;
    this._enabled = true;
    this._attachToDefaultContext = attachToDefaultContext;

    for (const { name, value } of userPrefs) {
      if (value === true || value === false)
        Services.prefs.setBoolPref(name, value);
      else if (typeof value === 'string')
        Services.prefs.setStringPref(name, value);
      else if (typeof value === 'number')
        Services.prefs.setIntPref(name, value);
      else
        throw new Error(`Preference "${name}" has unsupported value: ${JSON.stringify(value)}`);
    }

    this._eventListeners = [
      helper.on(this._targetRegistry, TargetRegistry.Events.TargetCreated, this._onTargetCreated.bind(this)),
      helper.on(this._targetRegistry, TargetRegistry.Events.TargetDestroyed, this._onTargetDestroyed.bind(this)),
      helper.on(this._targetRegistry, TargetRegistry.Events.DownloadCreated, this._onDownloadCreated.bind(this)),
      helper.on(this._targetRegistry, TargetRegistry.Events.DownloadFinished, this._onDownloadFinished.bind(this)),
      helper.on(this._targetRegistry, TargetRegistry.Events.ScreencastStopped, sessionId => {
        this._session.emitEvent('Browser.videoRecordingFinished', {screencastId: '' + sessionId});
      })
    ];

    for (const target of this._targetRegistry.targets())
      this._onTargetCreated(target);
  }

  async ['Browser.createBrowserContext']({removeOnDetach}) {
    if (!this._enabled)
      throw new Error('Browser domain is not enabled');
    const browserContext = this._targetRegistry.createBrowserContext(removeOnDetach);
    this._createdBrowserContextIds.add(browserContext.browserContextId);
    return {browserContextId: browserContext.browserContextId};
  }

  async ['Browser.removeBrowserContext']({browserContextId}) {
    if (!this._enabled)
      throw new Error('Browser domain is not enabled');
    await this._targetRegistry.browserContextForId(browserContextId).destroy();
    this._createdBrowserContextIds.delete(browserContextId);
  }

  dispose() {
    helper.removeListeners(this._eventListeners);
    for (const [target, session] of this._attachedSessions)
      this._dispatcher.destroySession(session);
    this._attachedSessions.clear();
    for (const browserContextId of this._createdBrowserContextIds) {
      const browserContext = this._targetRegistry.browserContextForId(browserContextId);
      if (browserContext.removeOnDetach)
        browserContext.destroy();
    }
    this._createdBrowserContextIds.clear();
    if (this._privilegedSandbox) {
      const sandbox = this._privilegedSandbox;
      this._privilegedSandbox = null;
      try {
        Cu.nukeSandbox(sandbox);
      } catch (e) {
        // Already nuked or compartment is gone.
      }
    }
  }

  _shouldAttachToTarget(target) {
    if (this._createdBrowserContextIds.has(target._browserContext.browserContextId))
      return true;
    return this._attachToDefaultContext && target._browserContext === this._targetRegistry.defaultContext();
  }

  _onTargetCreated(target) {
    if (!this._shouldAttachToTarget(target))
      return;
    const channel = target.channel();
    const session = this._dispatcher.createSession();
    this._attachedSessions.set(target, session);
    this._session.emitEvent('Browser.attachedToTarget', {
      sessionId: session.sessionId(),
      targetInfo: target.info()
    });
    session.setHandler(new PageHandler(target, session, channel));
  }

  _onTargetDestroyed(target) {
    const session = this._attachedSessions.get(target);
    if (!session)
      return;
    this._attachedSessions.delete(target);
    this._dispatcher.destroySession(session);
    this._session.emitEvent('Browser.detachedFromTarget', {
      sessionId: session.sessionId(),
      targetId: target.id(),
    });
  }

  _onDownloadCreated(downloadInfo) {
    this._session.emitEvent('Browser.downloadCreated', downloadInfo);
  }

  _onDownloadFinished(downloadInfo) {
    this._session.emitEvent('Browser.downloadFinished', downloadInfo);
  }

  async ['Browser.cancelDownload']({uuid}) {
    await this._targetRegistry.cancelDownload({uuid});
  }

  async ['Browser.newPage']({browserContextId, newWindow, windowId}) {
    const targetId = await this._targetRegistry.newPage({browserContextId, newWindow, windowId});
    return {targetId};
  }

  async ['Browser.listWindows']() {
    const windows = await this._targetRegistry.listWindows();
    return {windows};
  }

  async ['Browser.focusWindow']({windowId}) {
    await this._targetRegistry.focusWindow({windowId});
  }

  async ['Browser.closeWindow']({windowId}) {
    await this._targetRegistry.closeWindow({windowId});
  }

  async ['Browser.close']() {
    let browserWindow = Services.wm.getMostRecentWindow(
      "navigator:browser"
    );
    if (browserWindow && browserWindow.gBrowserInit) {
      // idleTasksFinishedPromise does not resolve when the window
      // is closed early enough, so we race against window closure.
      await Promise.race([
        browserWindow.gBrowserInit.idleTasksFinishedPromise,
        waitForWindowClosed(browserWindow),
      ]);
    }
    await this._startCompletePromise;
    await Promise.all([
      ...XPIProvider.startupPromises,
      ...XPIProvider.enabledAddonsStartupPromises,
    ]);
    try {
      this._onclose();
    } finally {
      Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
    }
  }

  async ['Browser.grantPermissions']({browserContextId, origin, permissions}) {
    await this._targetRegistry.browserContextForId(browserContextId).grantPermissions(origin, permissions);
  }

  async ['Browser.resetPermissions']({browserContextId}) {
    this._targetRegistry.browserContextForId(browserContextId).resetPermissions();
  }

  ['Browser.setExtraHTTPHeaders']({browserContextId, headers}) {
    this._targetRegistry.browserContextForId(browserContextId).extraHTTPHeaders = headers;
  }

  ['Browser.clearCache']() {
    // Clearing only the context cache does not work: https://bugzilla.mozilla.org/show_bug.cgi?id=1819147
    Services.cache2.clear();
    ChromeUtils.clearResourceCache({
      types: ["stylesheet"],
    });
  }

  ['Browser.setHTTPCredentials']({browserContextId, credentials}) {
    this._targetRegistry.browserContextForId(browserContextId).httpCredentials = nullToUndefined(credentials);
  }

  async ['Browser.setBrowserProxy']({type, host, port, bypass, username, password}) {
    this._targetRegistry.setBrowserProxy({ type, host, port, bypass, username, password});
  }

  async ['Browser.setContextProxy']({browserContextId, type, host, port, bypass, username, password}) {
    const browserContext = this._targetRegistry.browserContextForId(browserContextId);
    browserContext.setProxy({ type, host, port, bypass, username, password });
  }

  ['Browser.setRequestInterception']({browserContextId, enabled}) {
    this._targetRegistry.browserContextForId(browserContextId).requestInterceptionEnabled = enabled;
  }

  ['Browser.setCacheDisabled']({browserContextId, cacheDisabled}) {
    this._targetRegistry.browserContextForId(browserContextId).setCacheDisabled(cacheDisabled);
  }

  ['Browser.setIgnoreHTTPSErrors']({browserContextId, ignoreHTTPSErrors}) {
    this._targetRegistry.browserContextForId(browserContextId).setIgnoreHTTPSErrors(nullToUndefined(ignoreHTTPSErrors));
  }

  ['Browser.setDownloadOptions']({browserContextId, downloadOptions}) {
    this._targetRegistry.browserContextForId(browserContextId).downloadOptions = nullToUndefined(downloadOptions);
  }

  async ['Browser.setGeolocationOverride']({browserContextId, geolocation}) {
    await this._targetRegistry.browserContextForId(browserContextId).applySetting('geolocation', nullToUndefined(geolocation));
  }

  async ['Browser.setOnlineOverride']({browserContextId, override}) {
    const forceOffline = override === 'offline';
    await this._targetRegistry.browserContextForId(browserContextId).setForceOffline(forceOffline);
  }

  async ['Browser.setColorScheme']({browserContextId, colorScheme}) {
    await this._targetRegistry.browserContextForId(browserContextId).setColorScheme(nullToUndefined(colorScheme));
  }

  async ['Browser.setReducedMotion']({browserContextId, reducedMotion}) {
    await this._targetRegistry.browserContextForId(browserContextId).setReducedMotion(nullToUndefined(reducedMotion));
  }

  async ['Browser.setForcedColors']({browserContextId, forcedColors}) {
    await this._targetRegistry.browserContextForId(browserContextId).setForcedColors(nullToUndefined(forcedColors));
  }

  async ['Browser.setContrast']({browserContextId, contrast}) {
    await this._targetRegistry.browserContextForId(browserContextId).setContrast(nullToUndefined(contrast));
  }

  async ['Browser.setVideoRecordingOptions']({browserContextId, options}) {
    await this._targetRegistry.browserContextForId(browserContextId).setVideoRecordingOptions(options);
  }

  async ['Browser.setUserAgentOverride']({browserContextId, userAgent}) {
    await this._targetRegistry.browserContextForId(browserContextId).setDefaultUserAgent(userAgent);
  }

  async ['Browser.setPlatformOverride']({browserContextId, platform}) {
    await this._targetRegistry.browserContextForId(browserContextId).setDefaultPlatform(platform);
  }

  async ['Browser.setBypassCSP']({browserContextId, bypassCSP}) {
    await this._targetRegistry.browserContextForId(browserContextId).applySetting('bypassCSP', nullToUndefined(bypassCSP));
  }

  async ['Browser.setJavaScriptDisabled']({browserContextId, javaScriptDisabled}) {
    await this._targetRegistry.browserContextForId(browserContextId).applySetting('javaScriptDisabled', nullToUndefined(javaScriptDisabled));
  }

  async ['Browser.setLocaleOverride']({browserContextId, locale}) {
    await this._targetRegistry.browserContextForId(browserContextId).applySetting('locale', nullToUndefined(locale));
  }

  async ['Browser.setTimezoneOverride']({browserContextId, timezoneId}) {
    await this._targetRegistry.browserContextForId(browserContextId).applySetting('timezoneId', nullToUndefined(timezoneId));
  }

  async ['Browser.setTouchOverride']({browserContextId, hasTouch}) {
    await this._targetRegistry.browserContextForId(browserContextId).setTouchOverride(nullToUndefined(hasTouch));
  }

  async ['Browser.setDefaultViewport']({browserContextId, viewport}) {
    await this._targetRegistry.browserContextForId(browserContextId).setDefaultViewport(nullToUndefined(viewport));
  }

  async ['Browser.setInitScripts']({browserContextId, scripts}) {
    await this._targetRegistry.browserContextForId(browserContextId).setInitScripts(scripts);
  }

  async ['Browser.addBinding']({browserContextId, worldName, name, script}) {
    await this._targetRegistry.browserContextForId(browserContextId).addBinding(worldName, name, script);
  }

  ['Browser.setCookies']({browserContextId, cookies}) {
    this._targetRegistry.browserContextForId(browserContextId).setCookies(cookies);
  }

  ['Browser.clearCookies']({browserContextId}) {
    this._targetRegistry.browserContextForId(browserContextId).clearCookies();
  }

  ['Browser.getCookies']({browserContextId}) {
    const cookies = this._targetRegistry.browserContextForId(browserContextId).getCookies();
    return {cookies};
  }

  async ['Browser.getInfo']() {
    const version = AppConstants.MOZ_APP_VERSION_DISPLAY;
    const userAgent = Components.classes["@mozilla.org/network/protocol;1?name=http"]
                                .getService(Components.interfaces.nsIHttpProtocolHandler)
                                .userAgent;
    return {version: 'Firefox/' + version, userAgent};
  }

  _ensurePrivilegedSandbox() {
    if (this._privilegedSandbox)
      return this._privilegedSandbox;
    const sandbox = Cu.Sandbox(
      Services.scriptSecurityManager.getSystemPrincipal(),
      {
        wantXrays: false,
        freshCompartment: true,
        wantGlobalProperties: [
          "ChromeUtils",
          "URL",
          "URLSearchParams",
          "TextEncoder",
          "TextDecoder",
          "crypto",
          "fetch",
        ],
        sandboxName: "Juggler:Browser.evalPrivileged",
      }
    );
    Object.assign(sandbox, {
      AppConstants,
      AddonManager,
      Cc,
      Ci,
      Cr,
      Cu,
      IOUtils: globalThis.IOUtils,
      PathUtils: globalThis.PathUtils,
      Services: createGuardedServices(),
      PlacesUtils: lazy.PlacesUtils,
      Downloads: lazy.Downloads,
      FileUtils: lazy.FileUtils,
      setTimeout: lazy.setTimeout,
      clearTimeout: lazy.clearTimeout,
      __litesailState: Cu.evalInSandbox("Object.create(null)", sandbox),
    });
    this._privilegedSandbox = sandbox;
    return sandbox;
  }

  async ['Browser.evalPrivileged']({script, args, timeoutMs}) {
    if (typeof script !== 'string' || !script.trim())
      throw new Error('Browser.evalPrivileged requires a non-empty script string');
    await this._startCompletePromise;
    const sandbox = this._ensurePrivilegedSandbox();
    const argsJsonLiteral = JSON.stringify(
      JSON.stringify(args === undefined ? null : args)
    );
    const wrappedSource = `(async () => {
      "use strict";
      const __args = JSON.parse(${argsJsonLiteral});
      const __state = __litesailState;
      const __fn = async (args, state) => {\n${script}\n};
      const __raw = await __fn(__args, __state);
      return JSON.stringify(__raw === undefined ? null : __raw, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v
      );
    })()`;

    const effectiveTimeout = Math.min(
      Math.max(typeof timeoutMs === 'number' ? timeoutMs : 15000, 100),
      120000
    );
    let timerId = null;
    const evalPromise = Promise.resolve(
      Cu.evalInSandbox(wrappedSource, sandbox, "latest", "juggler://evalPrivileged", 1)
    );
    const timeoutPromise = new Promise((_, reject) => {
      timerId = lazy.setTimeout(() => {
        reject(new Error(`Browser.evalPrivileged timed out after ${effectiveTimeout}ms`));
      }, effectiveTimeout);
    });

    let serialized;
    try {
      serialized = await Promise.race([evalPromise, timeoutPromise]);
    } finally {
      if (timerId !== null)
        lazy.clearTimeout(timerId);
    }
    return {
      result: typeof serialized === 'string' ? JSON.parse(serialized) : null,
    };
  }
}

const PROTECTED_PREF_PREFIXES = [
  "network.proxy.",
  "network.trr.",
  "media.peerconnection.",
  "general.useragent.",
  "general.platform.",
  "general.appversion.",
  "general.oscpu.",
  "webgl.",
  "gfx.",
  "canvas.",
  "privacy.resistFingerprinting",
  "privacy.trackingprotection",
  "intl.accept_languages",
  "intl.locale.",
  "javascript.options.",
  "dom.webdriver.",
  "camoufox.",
  "camoucfg.",
];

const PREF_WRITE_METHODS = new Set([
  "setBoolPref",
  "setIntPref",
  "setStringPref",
  "setCharPref",
  "clearUserPref",
  "deleteBranch",
  "resetBranch",
]);

function isProtectedPref(name) {
  if (typeof name !== "string")
    return false;
  const lower = name.toLowerCase();
  return PROTECTED_PREF_PREFIXES.some(prefix =>
    lower.startsWith(prefix.toLowerCase())
  );
}

function wrapPrefBranch(branch, branchPrefix = "") {
  // Use a plain empty object as the Proxy target so XPCOM non-writable /
  // non-configurable interface methods do not trigger JS Proxy invariant errors.
  return new Proxy(Object.create(null), {
    get(_proxyTarget, prop) {
      if (prop === "getBranch" || prop === "getDefaultBranch") {
        return (subPrefix = "") =>
          wrapPrefBranch(branch[prop](subPrefix), branchPrefix + subPrefix);
      }
      const value = branch[prop];
      if (typeof value !== "function")
        return value;
      if (PREF_WRITE_METHODS.has(String(prop))) {
        return (prefName, ...rest) => {
          const fullName = branchPrefix + String(prefName ?? "");
          if (isProtectedPref(fullName)) {
            throw new Error(
              `Blocked modification of risk-control/anti-fingerprint preference "${fullName}" in Browser.evalPrivileged`
            );
          }
          return value.call(branch, prefName, ...rest);
        };
      }
      return value.bind(branch);
    },
    has(_proxyTarget, prop) {
      return prop in branch;
    },
  });
}

function createGuardedServices() {
  const guardedPrefs = wrapPrefBranch(Services.prefs);
  return new Proxy(Object.create(null), {
    get(_proxyTarget, prop) {
      if (prop === "prefs")
        return guardedPrefs;
      const value = Services[prop];
      return typeof value === "function" ? value.bind(Services) : value;
    },
    has(_proxyTarget, prop) {
      return prop in Services;
    },
  });
}

async function waitForWindowClosed(browserWindow) {
  if (browserWindow.closed)
    return;
  await new Promise((resolve => {
    const listener = {
      onCloseWindow: window => {
        let domWindow;
        if (window instanceof Ci.nsIAppWindow)
          domWindow = window.QueryInterface(Ci.nsIInterfaceRequestor).getInterface(Ci.nsIDOMWindowInternal || Ci.nsIDOMWindow);
        else
          domWindow = window;
        if (domWindow === browserWindow) {
          Services.wm.removeListener(listener);
          resolve();
        }
      },
    };
    Services.wm.addListener(listener);
  }));
}

function nullToUndefined(value) {
  return value === null ? undefined : value;
}
