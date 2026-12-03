// Dropbox: where Sync keeps your projects. Each person signs in to their own
// Dropbox once per device (OAuth with PKCE: no server, no secret); the app
// only sees its own folder there (Dropbox › Apps › <the app's name>). A
// refresh token kept on the device gets a new short-lived access token
// whenever one is needed, so the sign-in lasts until it's signed out here or
// the app is removed in Dropbox's settings.
//
// Signing in: Dropbox's page opens in place and comes back to the app with a
// code in the address (finishRedirect picks it up). If a browser doesn't come
// back, Dropbox's page can instead show a code, pasted into the app.
//
// Errors carry a code: offline, auth (not signed in, or the sign-in was
// revoked), conflict (the file changed since it was read), storage (the
// Dropbox is full), server (anything else).
var Dropbox = (function(){
  "use strict";
  var APP_KEY = "fscx0gxbmq25aut";                     // the Dropbox app's key (public, not a secret)
  var AUTH = "https://www.dropbox.com/oauth2/authorize";
  var TOKEN = "https://api.dropboxapi.com/oauth2/token";
  var API = "https://api.dropboxapi.com/2/";
  var CONTENT = "https://content.dropboxapi.com/2/";
  var LS = "compart-dropbox", PENDING = "compart-dropbox-pending";

  function read(k){ try { return JSON.parse(localStorage.getItem(k) || "null"); } catch(e){ return null; } }
  function write(k, v){ try { if(v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch(e){} }
  function E(code, msg){ var e = new Error(msg || code); e.code = code; return e; }

  var saved = read(LS) || {};             // { key?, refresh, account }
  var access = null, accessUntil = 0;     // in memory only

  function appKey(){ return APP_KEY || saved.key || ""; }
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
  // app; otherwise Dropbox shows a code to paste. reuse: keep a code-to-paste
  // sign-in started in the last 15 minutes (the app may have been reloaded
  // while the code was being copied).
  function authUrl(withRedirect, reuse){
    if(!appKey()) return Promise.reject(E("server", "no app key"));
    var p = read(PENDING);
    if(!(reuse && p && !p.redirect && p.key === appKey() && Date.now() - p.at < 15*60000)){
      p = { verifier: randomString(48), state: randomString(16), redirect: withRedirect ? redirectUri() : null, key: appKey(), at: Date.now() };
      write(PENDING, p);
    }
    return challenge(p.verifier).then(function(ch){
      var q = { client_id: appKey(), response_type: "code", code_challenge: ch, code_challenge_method: "S256", token_access_type: "offline" };
      if(withRedirect){ q.redirect_uri = p.redirect; q.state = p.state; }
      return AUTH + "?" + new URLSearchParams(q).toString();
    });
  }

  function form(fields){
    return fetch(TOKEN, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() })
      .catch(function(){ throw E("offline"); })
      .then(function(r){
        return r.json().catch(function(){ return {}; }).then(function(j){
          if(r.ok) return j;
          if(j.error === "invalid_grant") throw E("auth", j.error_description || j.error);
          throw E(r.status >= 500 ? "server" : "auth", j.error_description || j.error || ("HTTP " + r.status));
        });
      });
  }
  function keepToken(j){ access = j.access_token; accessUntil = Date.now() + (j.expires_in || 3600)*1000 - 60000; }

  // a code (pasted, or from the redirect) → the refresh token, kept
  function exchange(code){
    var p = read(PENDING);
    if(!p) return Promise.reject(E("auth", "no sign-in was started on this device"));
    var f = { code: String(code).trim(), grant_type: "authorization_code", code_verifier: p.verifier, client_id: p.key || appKey() };
    if(p.redirect) f.redirect_uri = p.redirect;
    return form(f).then(function(j){
      write(PENDING, null);
      if(!j.refresh_token) throw E("auth", "Dropbox gave no refresh token");
      saved.refresh = j.refresh_token; saved.account = j.account_id; saved.key = f.client_id; write(LS, saved);
      keepToken(j);
    });
  }

  // Back from Dropbox's page with ?code=…&state=… (or ?error=…): finish
  // signing in and take the query out of the address. Resolves to null when
  // this page load isn't a return from Dropbox, else {ok} or {error}.
  function finishRedirect(){
    var q = new URLSearchParams(location.search);
    if(!q.has("code") && !q.has("error")) return Promise.resolve(null);
    history.replaceState(null, "", redirectUri() + location.hash);
    var p = read(PENDING);
    if(q.has("error")) return Promise.resolve({ error: q.get("error") === "access_denied" ? "cancelled" : (q.get("error_description") || q.get("error")) });
    if(!p || p.state !== q.get("state")) return Promise.resolve({ error: "the sign-in didn't match the one started here" });
    return exchange(q.get("code")).then(function(){ return { ok: true }; }, function(e){ return { error: e.message }; });
  }

  // an access token (force: a fresh one, even if one is held)
  function token(force){
    if(!saved.refresh) return Promise.reject(E("auth", "not signed in"));
    if(access && !force && Date.now() < accessUntil) return Promise.resolve(access);
    return form({ grant_type: "refresh_token", refresh_token: saved.refresh, client_id: saved.key || appKey() }).then(function(j){
      keepToken(j); return access;
    }, function(e){
      if(e.code === "auth"){ saved.refresh = undefined; write(LS, saved); }   // removed in Dropbox's settings: sign in again
      throw e;
    });
  }

  function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  // A request with the access token: a new token once if it has expired,
  // and a short wait and another go when Dropbox is busy (429, 5xx).
  function send(url, build, tries){
    tries = tries || 0;
    return token(tries === 1).then(function(t){
      return fetch(url, build(t)).catch(function(){ throw E("offline"); });
    }).then(function(r){
      if(r.ok) return r;
      if(r.status === 401 && tries === 0) return send(url, build, 1);
      if((r.status === 429 || r.status >= 500) && tries < 4){
        var after = Number(r.headers.get("Retry-After")) || (tries + 1);
        return wait(Math.min(after, 10)*1000).then(function(){ return send(url, build, Math.max(tries, 1) + 1); });
      }
      return r.text().then(function(text){
        var sum = text; try { sum = JSON.parse(text).error_summary || text; } catch(e){}
        sum = String(sum || "");
        if(r.status === 401) throw E("auth", sum);
        if(r.status === 409){
          if(/not_found/.test(sum)) throw E("not_found", sum);
          if(/conflict/.test(sum)) throw E("conflict", sum);
          if(/insufficient_space/.test(sum)) throw E("storage", sum);
        }
        throw E("server", sum || ("HTTP " + r.status));
      });
    });
  }
  // Dropbox-API-Arg must be plain ASCII: anything else as \uXXXX
  function apiArg(o){ return JSON.stringify(o).replace(/[\u007f-￿]/g, function(c){ return "\\u" + ("000" + c.charCodeAt(0).toString(16)).slice(-4); }); }

  // an RPC call: args → JSON result
  function call(path, args){
    return send(API + path, function(t){
      var o = { method: "POST", headers: { Authorization: "Bearer " + t } };
      if(args !== undefined){ o.headers["Content-Type"] = "application/json"; o.body = JSON.stringify(args); }
      return o;
    }).then(function(r){ return r.json(); });
  }

  // A file in the app's folder (a path like "/Sunset/Reference.jpg", or
  // "rev:<rev>" for one version of a file) → {blob, rev}, or null when
  // there's none.
  function get(path){
    return send(CONTENT + "files/download", function(t){
      return { method: "POST", cache: "no-store", headers: { Authorization: "Bearer " + t, "Dropbox-API-Arg": apiArg({ path: path }) } };
    }).then(function(r){
      var meta = {}; try { meta = JSON.parse(r.headers.get("Dropbox-API-Result") || "{}"); } catch(e){}
      return r.blob().then(function(b){ return { blob: b, rev: meta.rev || null }; });
    }, function(e){ if(e.code === "not_found") return null; throw e; });
  }
  // Write a file. o.rev: only over that version; o.absent: only if there's
  // none yet (either way, else a conflict); o.rename: if there's one already,
  // under a new name ("x (1).jpg"). Resolves to {rev, name, path}.
  function put(path, blob, o){
    o = o || {};
    var mode = o.rev ? { ".tag": "update", update: o.rev } : (o.absent || o.rename) ? "add" : "overwrite";
    return send(CONTENT + "files/upload", function(t){
      return { method: "POST", body: blob, headers: { Authorization: "Bearer " + t, "Content-Type": "application/octet-stream",
        "Dropbox-API-Arg": apiArg({ path: path, mode: mode, autorename: !!o.rename, mute: true, strict_conflict: true }) } };
    }).then(function(r){ return r.json(); }).then(function(m){ return { rev: m.rev, name: m.name, path: m.path_display }; });
  }
  // a file or folder to a new place (a conflict if something is there already)
  function move(from, to){
    return call("files/move_v2", { from_path: from, to_path: to, autorename: false });
  }
  // a file or a whole folder (fine if it's already gone)
  function remove(path){
    return call("files/delete_v2", { path: path }).catch(function(e){ if(e.code !== "not_found") throw e; });
  }
  // what's in a folder ("" for the app's folder itself; [] when there's no such folder)
  function list(path){
    var out = [];
    function more(r){
      out = out.concat(r.entries || []);
      return r.has_more ? call("files/list_folder/continue", { cursor: r.cursor }).then(more) : out;
    }
    return call("files/list_folder", { path: path }).then(more, function(e){ if(e.code === "not_found") return []; throw e; });
  }
  // {name, email}
  function account(){
    return call("users/get_current_account").then(function(a){ return { name: (a.name && a.name.display_name) || "", email: a.email || "" }; });
  }

  function signOut(){
    var done = function(){ saved.refresh = undefined; saved.account = undefined; write(LS, saved); access = null; };
    if(!saved.refresh) return Promise.resolve(done());
    return token().then(function(t){ return fetch(API + "auth/token/revoke", { method: "POST", headers: { Authorization: "Bearer " + t } }); })
      .catch(function(){}).then(done);
  }

  return { appKey: appKey, signedIn: signedIn, authUrl: authUrl, exchange: exchange, finishRedirect: finishRedirect,
           get: get, put: put, move: move, remove: remove, list: list, account: account, signOut: signOut };
})();
