// Dropbox: sign in once per device (OAuth with PKCE, no server and no
// secret), then read and write files in the app's own folder
// (Dropbox/Apps/<app name>). A refresh token kept on the device gets a new
// short-lived access token whenever one is needed, so the sign-in lasts until
// it's signed out or revoked in Dropbox's settings.
//
// Two ways to sign in, for the iPad home-screen app:
//   redirect: Dropbox's page opens in place and comes back to the app with a
//             code in the address (finishRedirect picks it up);
//   paste:    Dropbox's page opens in a new tab and shows a code, which is
//             pasted into the app.
var Dropbox = (function(){
  "use strict";
  var APP_KEY = "";                       // the Dropbox app's key (public, not a secret)
  var AUTH = "https://www.dropbox.com/oauth2/authorize";
  var TOKEN = "https://api.dropboxapi.com/oauth2/token";
  var API = "https://api.dropboxapi.com/2/";
  var CONTENT = "https://content.dropboxapi.com/2/";
  var LS = "compart-dropbox", PENDING = "compart-dropbox-pending";

  function read(k){ try { return JSON.parse(localStorage.getItem(k) || "null"); } catch(e){ return null; } }
  function write(k, v){ try { if(v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch(e){} }

  var saved = read(LS) || {};             // { key, refresh, account }
  var access = null, accessUntil = 0;     // in memory only

  function appKey(){ return saved.key || APP_KEY; }
  function setAppKey(k){ saved.key = String(k || "").trim() || undefined; write(LS, saved); }
  function signedIn(){ return !!saved.refresh; }

  // the app's own address, without the query: where Dropbox sends you back
  function redirectUri(){ return location.origin + location.pathname.replace(/index\.html$/, ""); }

  function b64url(bytes){
    var s = ""; for(var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function randomString(n){ var a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a); }
  function challenge(verifier){
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)).then(function(h){ return b64url(new Uint8Array(h)); });
  }

  // The address of Dropbox's sign-in page. withRedirect: come back to the
  // app; otherwise Dropbox shows a code to paste.
  // reuse: keep a code-to-paste sign-in started in the last 15 minutes (the
  // app may have been reloaded while the code was being copied).
  function authUrl(withRedirect, reuse){
    if(!appKey()) return Promise.reject(new Error("no app key"));
    var p = read(PENDING);
    if(!(reuse && p && !p.redirect && p.key === appKey() && Date.now() - p.at < 15*60000)){
      p = { verifier: randomString(48), state: randomString(16), redirect: withRedirect ? redirectUri() : null, key: appKey(), at: Date.now() };
      write(PENDING, p);
    }
    var verifier = p.verifier, state = p.state;
    return challenge(verifier).then(function(ch){
      var q = { client_id: appKey(), response_type: "code", code_challenge: ch, code_challenge_method: "S256", token_access_type: "offline" };
      if(withRedirect){ q.redirect_uri = redirectUri(); q.state = state; }
      return AUTH + "?" + new URLSearchParams(q).toString();
    });
  }

  function form(url, fields){
    return fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() })
      .then(function(r){
        return r.json().catch(function(){ return {}; }).then(function(j){
          if(!r.ok) throw new Error(j.error_description || j.error || ("HTTP " + r.status));
          return j;
        });
      });
  }

  // a code (pasted, or from the redirect) → the refresh token, kept
  function exchange(code){
    var p = read(PENDING);
    if(!p) return Promise.reject(new Error("no sign-in was started on this device (or its storage was cleared)"));
    var f = { code: String(code).trim(), grant_type: "authorization_code", code_verifier: p.verifier, client_id: appKey() };
    if(p.redirect) f.redirect_uri = p.redirect;
    return form(TOKEN, f).then(function(j){
      write(PENDING, null);
      if(!j.refresh_token) throw new Error("Dropbox gave no refresh token");
      saved.refresh = j.refresh_token; saved.account = j.account_id; write(LS, saved);
      access = j.access_token; accessUntil = Date.now() + (j.expires_in || 3600)*1000 - 60000;
      return j;
    });
  }

  // Back from Dropbox's page with ?code=…&state=… (or ?error=…): finish
  // signing in and take the query out of the address. Resolves to null when
  // this page load isn't a return from Dropbox.
  function finishRedirect(){
    var q = new URLSearchParams(location.search);
    if(!q.has("code") && !q.has("error")) return Promise.resolve(null);
    history.replaceState(null, "", redirectUri() + location.hash);
    var p = read(PENDING);
    var info = { pendingFound: !!p, stateOk: !!p && p.state === q.get("state") };
    if(q.has("error")) return Promise.resolve(Object.assign(info, { error: q.get("error_description") || q.get("error") }));
    if(!info.stateOk) return Promise.resolve(Object.assign(info, { error: p ? "the sign-in didn't match the one started here" : "this app's storage has no record of starting the sign-in" }));
    return exchange(q.get("code")).then(function(){ return Object.assign(info, { ok: true }); },
                                         function(e){ return Object.assign(info, { error: e.message }); });
  }

  // a fresh access token from the refresh token (force: even if one is held)
  function token(force){
    if(!saved.refresh) return Promise.reject(new Error("not signed in"));
    if(access && !force && Date.now() < accessUntil) return Promise.resolve(access);
    return form(TOKEN, { grant_type: "refresh_token", refresh_token: saved.refresh, client_id: appKey() }).then(function(j){
      access = j.access_token; accessUntil = Date.now() + (j.expires_in || 3600)*1000 - 60000;
      return access;
    }, function(e){
      if(/invalid_grant/.test(e.message)){ saved.refresh = undefined; write(LS, saved); }   // revoked in Dropbox
      throw e;
    });
  }

  function failed(r){
    return r.text().then(function(t){
      var m = t; try { var j = JSON.parse(t); m = j.error_summary || j.error_description || t; } catch(e){}
      var err = new Error(m || ("HTTP " + r.status)); err.status = r.status; throw err;
    });
  }
  // Dropbox-API-Arg must be plain ASCII: anything else as \uXXXX
  function apiArg(o){ return JSON.stringify(o).replace(/[\u007f-￿]/g, function(c){ return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4); }); }

  // an RPC call: args → JSON result
  function call(path, args){
    return token().then(function(t){
      var o = { method: "POST", headers: { Authorization: "Bearer " + t } };
      if(args !== undefined){ o.headers["Content-Type"] = "application/json"; o.body = JSON.stringify(args); }
      return fetch(API + path, o);
    }).then(function(r){ return r.ok ? r.json() : failed(r); });
  }
  // a file in the app's folder (path like "/projects/x/ref.jpg")
  function upload(path, blob){
    return token().then(function(t){
      return fetch(CONTENT + "files/upload", { method: "POST", body: blob, headers: {
        Authorization: "Bearer " + t, "Content-Type": "application/octet-stream",
        "Dropbox-API-Arg": apiArg({ path: path, mode: "overwrite", mute: true }) } });
    }).then(function(r){ return r.ok ? r.json() : failed(r); });
  }
  function download(path){
    return token().then(function(t){
      return fetch(CONTENT + "files/download", { method: "POST", headers: { Authorization: "Bearer " + t, "Dropbox-API-Arg": apiArg({ path: path }) } });
    }).then(function(r){ return r.ok ? r.blob() : failed(r); });
  }

  function signOut(){
    var done = function(){ saved.refresh = undefined; saved.account = undefined; write(LS, saved); access = null; };
    if(!saved.refresh) return Promise.resolve(done());
    return token().then(function(t){ return fetch(API + "auth/token/revoke", { method: "POST", headers: { Authorization: "Bearer " + t } }); })
      .catch(function(){}).then(done);
  }

  return { appKey: appKey, setAppKey: setAppKey, signedIn: signedIn, redirectUri: redirectUri,
           authUrl: authUrl, exchange: exchange, finishRedirect: finishRedirect, token: token,
           call: call, upload: upload, download: download, signOut: signOut };
})();
