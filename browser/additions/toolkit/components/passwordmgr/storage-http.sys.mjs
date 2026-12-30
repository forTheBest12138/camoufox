/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * LoginManagerStorage implementation backed by an external HTTP credential API.
 * Enabled when LITESAIL_CRED_API_URL is set.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  FXA_PWDMGR_HOST: "resource://gre/modules/FxAccountsCommon.sys.mjs",
  FXA_PWDMGR_REALM: "resource://gre/modules/FxAccountsCommon.sys.mjs",
  LoginHelper: "resource://gre/modules/LoginHelper.sys.mjs",
});

ChromeUtils.defineLazyGetter(lazy, "logger", () => {
  return lazy.LoginHelper.createLogger("storage-http");
});

const REQUEST_TIMEOUT_MS = 10000;
const UINT32_MAX = 0xffffffff;

function normalizeOrigin(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return "";
  }
  const origin = lazy.LoginHelper.getLoginOrigin(trimmed, true);
  if (origin) {
    return origin;
  }
  return trimmed.replace(/\/+$/, "");
}

function parseTimestampMs(value, fallback) {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return fallback;
    }
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function isFXAHost(login) {
  return (
    login.origin == lazy.FXA_PWDMGR_HOST &&
    login.httpRealm == lazy.FXA_PWDMGR_REALM
  );
}

export class LoginManagerStorage_http {
  #baseUrl;
  #token;
  #isActive = true;
  #directProxyInfo = null;

  QueryInterface = ChromeUtils.generateQI(["nsISupports"]);

  constructor(apiUrl, token = "") {
    this.#baseUrl = (apiUrl || "").trim().replace(/\/+$/, "");
    this.#token = (token || "").trim();
  }

  set isActive(v) {
    this.#isActive = !!v;
  }

  get backendName() {
    return "http";
  }

  get uiBusy() {
    return false;
  }

  get isLoggedIn() {
    return true;
  }

  async initialize() {
    if (!this.#baseUrl) {
      throw new Error("LITESAIL_CRED_API_URL must not be empty.");
    }
    let uri;
    try {
      uri = Services.io.newURI(this.#baseUrl);
    } catch (e) {
      throw new Error(
        `Invalid LITESAIL_CRED_API_URL "${this.#baseUrl}": ${e.message}`
      );
    }
    if (uri.scheme !== "http" && uri.scheme !== "https") {
      throw new Error(
        `Unsupported LITESAIL_CRED_API_URL scheme "${uri.scheme}".`
      );
    }
    lazy.logger.log(`Initialized HTTP login storage at ${this.#baseUrl}.`);
  }

  testSaveForReplace() {
    return Promise.resolve();
  }

  #getDirectProxyInfo() {
    if (!this.#directProxyInfo) {
      const pps = Cc[
        "@mozilla.org/network/protocol-proxy-service;1"
      ].getService(Ci.nsIProtocolProxyService);
      this.#directProxyInfo = pps.newProxyInfo(
        "direct",
        "",
        -1,
        "",
        "",
        0,
        UINT32_MAX,
        null
      );
    }
    return this.#directProxyInfo;
  }

  #httpRequest(method, path, bodyObj = null) {
    const url = `${this.#baseUrl}${path}`;
    const uri = Services.io.newURI(url);
    const scheme = uri.scheme;
    if (scheme !== "http" && scheme !== "https") {
      return Promise.reject(
        new Error(`Unsupported credential API URL scheme: ${scheme}`)
      );
    }

    const systemPrincipal = Services.scriptSecurityManager.getSystemPrincipal();
    // Create a system-principal loadInfo carrying HTTPS_ONLY_EXEMPT so plain
    // http:// loopback endpoints are not upgraded by HTTPS-First/HTTPS-Only.
    const loadInfoChannel = Services.io.newChannelFromURI(
      uri,
      null,
      systemPrincipal,
      null,
      Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL,
      Ci.nsIContentPolicy.TYPE_OTHER
    );
    const loadInfo = loadInfoChannel.loadInfo;
    loadInfo.allowDeprecatedSystemRequests = true;
    loadInfo.httpsOnlyStatus |= Ci.nsILoadInfo.HTTPS_ONLY_EXEMPT;

    // Passing explicit "direct" nsIProxyInfo bypasses manual/PAC/system proxies
    // and skips nsHttpChannel::ResolveProxy() (including Juggler's channel filter).
    const protocolHandler = Services.io
      .getProtocolHandler(scheme)
      .QueryInterface(Ci.nsIProxiedProtocolHandler);
    const channel = protocolHandler
      .newProxiedChannel(uri, this.#getDirectProxyInfo(), 0, null, loadInfo)
      .QueryInterface(Ci.nsIHttpChannel);

    try {
      channel.QueryInterface(Ci.nsIHttpChannelInternal).bypassProxy = true;
    } catch {
      // network.proxy.allow_bypass may be disabled; explicit direct proxyInfo
      // already bypasses proxy resolution on this channel.
    }

    channel.loadFlags |=
      Ci.nsIRequest.LOAD_BACKGROUND |
      Ci.nsIRequest.LOAD_BYPASS_CACHE |
      Ci.nsIRequest.INHIBIT_CACHING |
      Ci.nsIRequest.LOAD_ANONYMOUS |
      Ci.nsIChannel.LOAD_BYPASS_SERVICE_WORKER |
      Ci.nsIChannel.LOAD_BYPASS_URL_CLASSIFIER;

    channel.setRequestHeader("Accept", "application/json", false);
    if (this.#token) {
      channel.setRequestHeader(
        "Authorization",
        `Bearer ${this.#token}`,
        false
      );
    }

    if (bodyObj !== null) {
      const stream = Cc[
        "@mozilla.org/io/string-input-stream;1"
      ].createInstance(Ci.nsIStringInputStream);
      stream.setUTF8Data(JSON.stringify(bodyObj));
      channel
        .QueryInterface(Ci.nsIUploadChannel2)
        .explicitSetUploadStream(
          stream,
          "application/json; charset=utf-8",
          -1,
          method
        );
    } else {
      channel.requestMethod = method;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);

      const finish = (err, value) => {
        if (settled) {
          return;
        }
        settled = true;
        timer.cancel();
        if (err) {
          reject(err);
        } else {
          resolve(value);
        }
      };

      timer.initWithCallback(
        () => {
          channel.cancel(Cr.NS_ERROR_NET_TIMEOUT);
          finish(
            new Error(
              `Credential API ${method} ${path} timed out after ${REQUEST_TIMEOUT_MS}ms.`
            )
          );
        },
        REQUEST_TIMEOUT_MS,
        Ci.nsITimer.TYPE_ONE_SHOT
      );

      const loader = Cc["@mozilla.org/network/stream-loader;1"].createInstance(
        Ci.nsIStreamLoader
      );
      loader.init({
        QueryInterface: ChromeUtils.generateQI([Ci.nsIStreamLoaderObserver]),
        onStreamComplete(_loader, _ctxt, status, resultLength, result) {
          if (settled) {
            return;
          }
          if (!Components.isSuccessCode(status)) {
            finish(
              new Error(
                `Credential API ${method} ${path} failed with network status 0x${status.toString(16)}.`
              )
            );
            return;
          }

          let httpStatus = 0;
          try {
            httpStatus = channel.responseStatus;
          } catch (e) {
            finish(
              new Error(
                `Credential API ${method} ${path} did not receive an HTTP status: ${e.message}`
              )
            );
            return;
          }

          let text = "";
          if (resultLength > 0 && result) {
            try {
              text = new TextDecoder("utf-8").decode(
                result instanceof Uint8Array ? result : new Uint8Array(result)
              );
            } catch (e) {
              finish(
                new Error(
                  `Credential API ${method} ${path} failed to decode UTF-8 response: ${e.message}`
                )
              );
              return;
            }
          }

          if (httpStatus < 200 || httpStatus >= 300) {
            const snippet = text.trim().slice(0, 200);
            finish(
              new Error(
                `Credential API ${method} ${path} returned HTTP ${httpStatus}${snippet ? `: ${snippet}` : "."}`
              )
            );
            return;
          }

          if (!text.trim()) {
            finish(null, {});
            return;
          }

          try {
            finish(null, JSON.parse(text));
          } catch (e) {
            finish(
              new Error(
                `Credential API ${method} ${path} returned invalid JSON: ${e.message}`
              )
            );
          }
        },
      });

      try {
        channel.asyncOpen(loader);
      } catch (e) {
        finish(
          new Error(
            `Credential API ${method} ${path} failed to open request: ${e.message}`
          )
        );
      }
    });
  }

  #itemToLoginInfo(item, fallbackLogin = null) {
    if (!item || typeof item !== "object") {
      return null;
    }

    const fallbackMeta = fallbackLogin
      ? fallbackLogin.QueryInterface(Ci.nsILoginMetaInfo)
      : null;

    const id =
      item.id !== null && item.id !== undefined && String(item.id) !== ""
        ? String(item.id)
        : (fallbackMeta?.guid ?? "");
    const origin =
      normalizeOrigin(item.origin || item.signon_realm) ||
      fallbackLogin?.origin ||
      "";
    if (!id || !origin) {
      lazy.logger.warn(
        "Skipping credential item missing required id or origin."
      );
      return null;
    }

    const rawActionUrl =
      typeof item.action_url === "string" ? item.action_url.trim() : "";
    const rawRealm =
      typeof item.signon_realm === "string" ? item.signon_realm.trim() : "";
    const usernameField =
      typeof item.username_element === "string"
        ? item.username_element
        : (fallbackLogin?.usernameField ?? "");
    const passwordField =
      typeof item.password_element === "string"
        ? item.password_element
        : (fallbackLogin?.passwordField ?? "");

    let formActionOrigin = null;
    let httpRealm = null;
    if (rawActionUrl) {
      formActionOrigin = normalizeOrigin(rawActionUrl);
    } else if (usernameField || passwordField) {
      formActionOrigin = "";
    } else if (!rawRealm || rawRealm.replace(/\/+$/, "") === origin) {
      formActionOrigin = "";
    } else {
      httpRealm = rawRealm;
    }

    const username =
      item.username !== null && item.username !== undefined
        ? String(item.username)
        : (fallbackLogin?.username ?? "");
    const password =
      item.password !== null && item.password !== undefined
        ? String(item.password)
        : (fallbackLogin?.password ?? "");

    const login = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(
      Ci.nsILoginInfo
    );
    login.init(
      origin,
      formActionOrigin,
      httpRealm,
      username,
      password,
      usernameField,
      passwordField
    );

    const now = Date.now();
    login.QueryInterface(Ci.nsILoginMetaInfo);
    login.guid = id;
    login.timeCreated = parseTimestampMs(
      item.created_at,
      fallbackMeta?.timeCreated || now
    );
    login.timePasswordChanged = parseTimestampMs(
      item.updated_at,
      fallbackMeta?.timePasswordChanged || login.timeCreated
    );
    login.timeLastUsed =
      fallbackMeta?.timeLastUsed || login.timePasswordChanged;
    login.timesUsed = fallbackMeta?.timesUsed || 1;
    login.timeLastBreachAlertDismissed =
      fallbackMeta?.timeLastBreachAlertDismissed ?? null;

    return login;
  }

  #loginInfoToPayload(login) {
    login.QueryInterface(Ci.nsILoginInfo);
    const origin = normalizeOrigin(login.origin) || login.origin || "";
    const isHttpAuth =
      login.httpRealm !== null && login.httpRealm !== undefined;
    // Bare origin without trailing slash matches the HTTP API contract for HTML forms.
    const signon_realm = isHttpAuth ? login.httpRealm || origin : origin;
    const action_url = isHttpAuth
      ? ""
      : normalizeOrigin(login.formActionOrigin) || login.formActionOrigin || "";

    return {
      origin,
      signon_realm,
      action_url,
      username_element: login.usernameField || "",
      username: login.username ?? "",
      password_element: login.passwordField || "",
      password: login.password ?? "",
    };
  }

  async #fetchItems(queryParams = null) {
    const query = queryParams ? queryParams.toString() : "";
    const path = query ? `/credentials?${query}` : "/credentials";
    const data = await this.#httpRequest("GET", path);
    const items = Array.isArray(data?.items) ? data.items : [];
    return items.map(item => this.#itemToLoginInfo(item)).filter(Boolean);
  }

  #matchLogin(
    aLogin,
    aMatchData,
    aOptions = {
      schemeUpgrades: false,
      acceptDifferentSubdomains: false,
      acceptRelatedRealms: false,
      relatedRealms: [],
    }
  ) {
    aLogin.QueryInterface(Ci.nsILoginInfo).QueryInterface(Ci.nsILoginMetaInfo);
    for (const field in aMatchData) {
      let wantedValue = aMatchData[field];
      let loginFieldName = field;
      switch (field) {
        case "formActionOrigin":
        case "formSubmitURL":
          loginFieldName = "formActionOrigin";
          if (typeof wantedValue === "string" && wantedValue !== "") {
            wantedValue = normalizeOrigin(wantedValue) || wantedValue;
          }
          break;
        case "origin":
        case "hostname":
          loginFieldName = "origin";
          if (typeof wantedValue === "string" && wantedValue !== "") {
            wantedValue = normalizeOrigin(wantedValue) || wantedValue;
          }
          break;
      }

      switch (field) {
        case "formActionOrigin":
        case "formSubmitURL":
          if (wantedValue != null) {
            if (
              aLogin.formActionOrigin == "" ||
              (wantedValue == "" && Object.keys(aMatchData).length != 1)
            ) {
              break;
            }
            if (
              !lazy.LoginHelper.isOriginMatching(
                aLogin.formActionOrigin,
                wantedValue,
                aOptions
              )
            ) {
              return false;
            }
            break;
          }
        // fall through
        case "origin":
        case "hostname":
          if (wantedValue != null) {
            if (
              !lazy.LoginHelper.isOriginMatching(
                aLogin.origin,
                wantedValue,
                aOptions
              )
            ) {
              return false;
            }
            break;
          }
        // fall through
        case "httpRealm":
        case "username":
        case "password":
        case "usernameField":
        case "passwordField":
        case "guid":
        case "timeCreated":
        case "timeLastUsed":
        case "timePasswordChanged":
        case "timesUsed":
          if (wantedValue == null && aLogin[loginFieldName]) {
            return false;
          } else if (aLogin[loginFieldName] != wantedValue) {
            return false;
          }
          break;
        default:
          throw new Error("Unexpected field: " + field);
      }
    }
    return true;
  }

  async #resolveStoredLogin(login) {
    login.QueryInterface(Ci.nsILoginInfo).QueryInterface(Ci.nsILoginMetaInfo);
    if (login.guid) {
      const query = { guid: login.guid };
      if (login.origin) {
        query.origin = login.origin;
      }
      const [found] = await this.searchLoginsAsync(query);
      if (found) {
        return found;
      }
    }

    const matchData = {};
    for (const field of ["origin", "formActionOrigin", "httpRealm"]) {
      if (login[field] != "") {
        matchData[field] = login[field];
      }
    }
    const candidates = await this.searchLoginsAsync(matchData);
    return candidates.find(candidate => candidate.equals(login)) ?? null;
  }

  async getAllLogins(_includeDeleted) {
    return this.#fetchItems();
  }

  async searchLoginsAsync(matchData = {}, _includeDeleted) {
    if ("guid" in matchData && matchData.guid != null) {
      const wantedGuid = String(matchData.guid);
      if (typeof matchData.origin === "string" && matchData.origin !== "") {
        const originParam = normalizeOrigin(matchData.origin) || matchData.origin;
        const params = new URLSearchParams({ origin: originParam });
        if (
          typeof matchData.httpRealm === "string" &&
          matchData.httpRealm !== ""
        ) {
          params.set("signon_realm", matchData.httpRealm);
        } else {
          params.set("signon_realm", originParam);
        }
        const filtered = await this.#fetchItems(params);
        const match = filtered.find(login => login.guid === wantedGuid);
        if (match) {
          return [match];
        }
      }
      const all = await this.#fetchItems();
      const match = all.find(login => login.guid === wantedGuid);
      return match ? [match] : [];
    }

    const realMatchData = {};
    const options = {
      schemeUpgrades: false,
      acceptDifferentSubdomains: false,
      acceptRelatedRealms: false,
      relatedRealms: [],
    };
    for (const name in matchData) {
      switch (name) {
        case "acceptDifferentSubdomains":
        case "schemeUpgrades":
        case "acceptRelatedRealms":
        case "relatedRealms":
          options[name] = matchData[name];
          break;
        default:
          realMatchData[name] = matchData[name];
          break;
      }
    }

    const params = new URLSearchParams();
    if (
      typeof realMatchData.origin === "string" &&
      realMatchData.origin !== ""
    ) {
      const originParam =
        normalizeOrigin(realMatchData.origin) || realMatchData.origin;
      params.set("origin", originParam);
      if (
        typeof realMatchData.httpRealm === "string" &&
        realMatchData.httpRealm !== ""
      ) {
        params.set("signon_realm", realMatchData.httpRealm);
      } else if (realMatchData.httpRealm == null) {
        params.set("signon_realm", originParam);
      }
    } else if (
      typeof realMatchData.httpRealm === "string" &&
      realMatchData.httpRealm !== ""
    ) {
      params.set("signon_realm", realMatchData.httpRealm);
    }

    const logins = await this.#fetchItems(params);
    return logins.filter(login =>
      this.#matchLogin(login, realMatchData, options)
    );
  }

  async countLoginsAsync(origin, formActionOrigin, httpRealm) {
    if (origin === null) {
      return 0;
    }
    const loginData = { origin, formActionOrigin, httpRealm };
    const matchData = {};
    for (const field of ["origin", "formActionOrigin", "httpRealm"]) {
      if (loginData[field] != "") {
        matchData[field] = loginData[field];
      }
    }
    const logins = await this.searchLoginsAsync(matchData);
    return logins.length;
  }

  async addLoginsAsync(logins, continueOnDuplicates = false) {
    if (logins.length === 0) {
      return logins;
    }

    const resultLogins = [];
    for (const login of logins) {
      const normalizedLogin = login.clone();
      normalizedLogin.origin = normalizeOrigin(login.origin) || login.origin;
      if (
        normalizedLogin.formActionOrigin !== null &&
        normalizedLogin.formActionOrigin !== ""
      ) {
        normalizedLogin.formActionOrigin =
          normalizeOrigin(normalizedLogin.formActionOrigin) ||
          normalizedLogin.formActionOrigin;
      }
      const existingLogins = await this.searchLoginsAsync({
        origin: normalizedLogin.origin,
        formActionOrigin: normalizedLogin.formActionOrigin,
        httpRealm: normalizedLogin.httpRealm,
      });
      const matchingLogin = existingLogins.find(l =>
        normalizedLogin.matches(l, true)
      );
      if (matchingLogin) {
        if (continueOnDuplicates) {
          continue;
        }
        throw lazy.LoginHelper.createLoginAlreadyExistsError(
          matchingLogin.guid
        );
      }

      const data = await this.#httpRequest(
        "POST",
        "/credentials",
        this.#loginInfoToPayload(login)
      );
      const rawItem = data?.item ?? data;
      const resultLogin = this.#itemToLoginInfo(rawItem, login);
      if (!resultLogin) {
        throw new Error(
          "Credential API POST /credentials returned an invalid item."
        );
      }

      if (this.#isActive) {
        lazy.LoginHelper.notifyStorageChanged("addLogin", resultLogin);
      }
      resultLogins.push(resultLogin);
    }

    return resultLogins;
  }

  async modifyLoginAsync(oldLogin, newLoginData, _fromSync) {
    const oldStoredLogin = await this.#resolveStoredLogin(oldLogin);
    if (!oldStoredLogin) {
      throw new Error("No matching logins");
    }

    const newLogin = lazy.LoginHelper.buildModifiedLogin(
      oldStoredLogin,
      newLoginData
    );

    if (!newLogin.matches(oldStoredLogin, true)) {
      const matchData = {};
      for (const field of ["origin", "formActionOrigin", "httpRealm"]) {
        if (newLogin[field] !== "") {
          matchData[field] = newLogin[field];
        }
      }
      const logins = await this.searchLoginsAsync(matchData);
      const matchingLogin = logins.find(
        login =>
          login.guid !== oldStoredLogin.guid && newLogin.matches(login, true)
      );
      if (matchingLogin) {
        throw lazy.LoginHelper.createLoginAlreadyExistsError(
          matchingLogin.guid
        );
      }
    }

    const data = await this.#httpRequest(
      "PUT",
      `/credentials/${encodeURIComponent(oldStoredLogin.guid)}`,
      this.#loginInfoToPayload(newLogin)
    );
    const rawItem = data?.item ?? data;
    const itemWithId =
      rawItem && typeof rawItem === "object"
        ? { ...rawItem, id: rawItem.id ?? oldStoredLogin.guid }
        : { id: oldStoredLogin.guid };
    const updatedLogin = this.#itemToLoginInfo(itemWithId, newLogin) ?? newLogin;

    if (this.#isActive) {
      lazy.LoginHelper.notifyStorageChanged("modifyLogin", [
        oldStoredLogin,
        updatedLogin,
      ]);
    }
  }

  async recordPasswordUseAsync(login) {
    const propBag = Cc["@mozilla.org/hash-property-bag;1"].createInstance(
      Ci.nsIWritablePropertyBag
    );
    propBag.setProperty("timeLastUsed", Date.now());
    propBag.setProperty("timesUsedIncrement", 1);
    await this.modifyLoginAsync(login, propBag);
  }

  async removeLoginAsync(login, _fromSync) {
    const storedLogin = await this.#resolveStoredLogin(login);
    if (!storedLogin) {
      throw new Error("No matching logins");
    }

    await this.#httpRequest(
      "DELETE",
      `/credentials/${encodeURIComponent(storedLogin.guid)}`
    );

    if (this.#isActive) {
      lazy.LoginHelper.notifyStorageChanged("removeLogin", storedLogin);
    }
  }

  async removeAllLoginsAsync() {
    await this.#removeAll(true);
  }

  async removeAllUserFacingLoginsAsync(_fullyRemove) {
    await this.#removeAll(false);
  }

  async #removeAll(removeFXALogin) {
    const logins = await this.getAllLogins();
    const removedLogins = [];
    for (const login of logins) {
      if (!removeFXALogin && isFXAHost(login)) {
        continue;
      }
      await this.#httpRequest(
        "DELETE",
        `/credentials/${encodeURIComponent(login.guid)}`
      );
      removedLogins.push(login);
    }

    if (this.#isActive) {
      lazy.LoginHelper.notifyStorageChanged("removeAllLogins", removedLogins);
    }
  }

  async getSyncID() {
    return null;
  }

  async setSyncID(_syncID) {}

  async getLastSync() {
    return 0.0;
  }

  async setLastSync(_timestamp) {}

  async resetSyncCounter(_guid, _value) {}

  async loginIsDeletedAsync(_guid) {
    return false;
  }

  async addPotentiallyVulnerablePassword(_login) {}

  async isPotentiallyVulnerablePassword(_login) {
    return false;
  }

  async arePotentiallyVulnerablePasswords(_logins) {
    return [];
  }

  async clearAllPotentiallyVulnerablePasswords() {}

  async recordBreachAlertDismissal(_loginGUID) {}

  async getBreachAlertDismissalsByLoginGUID() {
    return {};
  }

  async reencryptAllLogins() {}
}
