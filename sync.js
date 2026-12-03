// Sync: keeps your projects and palettes the same on all your devices,
// through your own Dropbox (dropbox.js: the app's folder there).
//
// Local-first: everything still lives on the device (IndexedDB) and works
// offline; sync runs in the background and merges, it never wipes. The
// files in the Dropbox folder:
//   index.json       the projects: {projects: {id: {name, nameT, created,
//                    updated, photos}}, deleted: {id: time}, purged: {id: 1}}
//   palettes.json    {t, paints, palettes} (the whole record, newest wins)
//   p/<id>/doc.json  one project: {files: {ref|photo|aligned|thumb|meta|align:
//                    {t, k?, gone?}}, meta, align, items: [{id, t, key, k,
//                    tk?}], deleted: [stage ids]}. meta (the settings) and
//                    align (the alignment) are records kept in the document;
//                    the rest are images.
//   p/<id>/<name>-<t>  the images, each version under its own name (so two
//                    devices uploading at once can't mix them up)
// Progress stages merge as a union (by id; the newer of a stage on both
// wins); deleted stages and projects stay deleted; everything else: the
// newest wins. The documents are written only over the version that was
// read (Dropbox's rev), so a device that lost a race merges again.
//
// On this device: "sync" {dropbox: true, name} (absent = sync off; the
// sign-in itself is dropbox.js's), "syncg"
// {palT}, and per project "p/<id>/syncv" ({name: {t, gone?, sig?}}), the
// version of each file, bumped by every write the app makes.
window.Sync = (function(){
  "use strict";

  var SINGLE = ["ref", "photo", "aligned", "thumb", "meta", "align", "example"];
  var RECORD = { meta: 1, align: 1 };     // kept in doc.json, not as files

  var cfg = null, hooks = {}, gver = { palT: 0 };
  var vers = {}, versLoad = {};
  var running = null, again = false, timer = 0;
  // full: the Dropbox is full; moved: sync was on with the old sync server
  var st = { state: "off", last: 0, files: 0, done: 0, error: null, full: false, moved: false };

  function clone(v){ return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function err(code){ var e = new Error(code); e.code = code; return e; }
  function status(patch){
    for(var k in patch) st[k] = patch[k];
    if(hooks.status){ try{ hooks.status(clone(st)); }catch(e){} }
  }

  // ---------------- versions on this device ----------------
  function loadVers(id){
    if(vers[id]) return Promise.resolve(vers[id]);
    if(!versLoad[id]) versLoad[id] = Store.get("p/" + id + "/syncv").then(function(v){
      vers[id] = (v && typeof v === "object") ? v : {}; return vers[id];
    }).catch(function(){ vers[id] = {}; return vers[id]; });
    return versLoad[id];
  }
  function saveVers(id){ return vers[id] ? Store.set("p/" + id + "/syncv", vers[id]).catch(function(){}) : Promise.resolve(); }
  // a stage's version: when its picture last changed (m, from v2.51), else its time
  function ver(it){ return it.m || it.t; }
  function nextT(prev){ return Math.max(Date.now(), (prev && prev.t || 0) + 1); }
  // every write the app makes to a project (through Projects.scoped)
  function onWrite(id, k, v, removed){
    if(k && SINGLE.indexOf(k) >= 0){
      loadVers(id).then(function(V){
        if(RECORD[k]){
          var sig = JSON.stringify(v);
          if(V[k] && V[k].sig === sig) return;             // the same record again
          V[k] = { t: nextT(V[k]), sig: sig };
        }
        else V[k] = removed ? { t: nextT(V[k]), gone: true } : { t: nextT(V[k]) };
        saveVers(id);
      });
    }
    schedule(4000);
  }
  function palettesChanged(){
    gver.palT = nextT({ t: gver.palT });
    Store.set("syncg", gver).catch(function(){});
    schedule(4000);
  }

  // ---------------- the Dropbox folder ----------------
  function getJson(path){
    return Dropbox.get("/" + path).then(function(r){
      if(!r) return null;
      return r.blob.text().then(function(t){
        try { return { data: JSON.parse(t), etag: r.rev }; } catch(e){ throw err("server"); }
      });
    });
  }
  function getBlob(path){ return Dropbox.get("/" + path).then(function(r){ return r && r.blob; }); }
  function putBlob(path, blob){
    count(1);
    return Dropbox.put("/" + path, blob).then(function(){ done(1); });
  }
  // a document, only over the version read (etag: its rev), or only if there's none yet
  function putDoc(path, v, etag){
    return Dropbox.put("/" + path, new Blob([JSON.stringify(v)], { type: "application/json" }), etag ? { rev: etag } : { absent: true });
  }
  function del(path){ return Dropbox.remove("/" + path).catch(function(){}); }
  function count(n){ status({ files: st.files + n }); }
  function done(n){ status({ done: st.done + n }); }

  // ---------------- one sync ----------------
  function schedule(ms){
    if(!cfg) return;
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  }
  function run(){
    clearTimeout(timer);
    if(!cfg) return Promise.resolve();
    if(running){ again = true; return running; }
    status({ state: "syncing", files: 0, done: 0, error: null });
    var tries = 0;
    function attempt(){
      return syncAll().catch(function(e){
        if(e.code === "conflict" && ++tries < 4) return attempt();   // another device wrote meanwhile
        throw e;
      });
    }
    running = attempt().then(function(){
      status({ state: "ok", last: Date.now(), error: null });
    }, function(e){
      status({ state: "error", error: (e && e.code) || "server" });
    }).then(function(){
      running = null;
      if(again){ again = false; schedule(1500); }
    });
    return running;
  }

  function syncAll(){
    var keySet = {}, idx = null, merged = null, full = false;
    if(!Dropbox.signedIn()) return Promise.reject(err("auth"));
    return Store.keys().then(function(keys){
      keys.forEach(function(k){ keySet[k] = 1; });
      return getJson("index.json");
    }).then(function(r){
      idx = r;
      var c = (r && r.data) || {}, loc = Projects.syncState();
      merged = { v: 1, projects: clone(c.projects) || {}, deleted: clone(c.deleted) || {}, purged: clone(c.purged) || {} };
      Object.keys(loc.deleted).forEach(function(id){ if(!merged.deleted[id] || merged.deleted[id] < loc.deleted[id]) merged.deleted[id] = loc.deleted[id]; });
      Object.keys(merged.deleted).forEach(function(id){ delete merged.projects[id]; });
      return Projects.absorb(merged);
    }).then(function(out){
      if((out.added.length || out.removed.length || out.renamed.length) && hooks.projects) hooks.projects(out);
      return syncPalettes();
    }).then(function(){
      // every project here: those on the server, and new ones with something in them
      var ids = Projects.syncState().list.map(function(p){ return p.id; }).filter(function(id){
        return merged.projects[id] || keySet["p/" + id + "/ref"] || keySet["p/" + id + "/progress"];
      });
      return ids.reduce(function(chain, id){
        return chain.then(function(){
          return syncProject(id, keySet, 0).then(function(res){
            var p = Projects.get(id);
            if(res.full){ full = true; return; }
            if(!p) return;
            merged.projects[id] = { name: p.name, nameT: p.nameT || 0, created: p.created, updated: Math.max(p.updated || 0, (merged.projects[id] || {}).updated || 0), photos: res.photos };
          });
        });
      }, Promise.resolve());
    }).then(function(){
      status({ full: full });
      // deleted projects: their folders go from the Dropbox (any still
      // there, including one an upload racing the deletion left behind)
      return Dropbox.list("/p").then(function(entries){
        var gone = entries.filter(function(e){ return e[".tag"] === "folder" && merged.deleted[e.name]; });
        return gone.reduce(function(chain, e){
          return chain.then(function(){ return del("p/" + e.name).then(function(){ merged.purged[e.name] = 1; }); });
        }, Promise.resolve());
      });
    }).then(function(){
      if(idx && JSON.stringify(idx.data) === JSON.stringify(merged)) return;
      return putDoc("index.json", merged, idx && idx.etag);
    });
  }

  // ---- palettes: the whole record, newest wins ----
  function syncPalettes(){
    return Promise.all([getJson("palettes.json"), Store.get("paints"), Store.get("palettes")]).then(function(r){
      var c = r[0] && r[0].data, ct = (c && c.t) || 0;
      var mine = (r[1] && r[1].length) || (r[2] && r[2].list && r[2].list.length);
      var lt = gver.palT || (mine ? 1 : 0);
      // the first sync on a device with palettes of its own: both sets are kept
      if(!gver.joined && mine && c){
        var paints = (c.paints || []).slice(), pl = clone(c.palettes) || { list: [] };
        pl.list = pl.list || [];
        (r[1] || []).forEach(function(x){ if(!paints.some(function(y){ return y.id === x.id; })) paints.push(x); });
        ((r[2] && r[2].list) || []).forEach(function(x){ if(!pl.list.some(function(y){ return y.id === x.id; })) pl.list.push(x); });
        pl.active = (r[2] && r[2].active) || pl.active;
        var t = nextT({ t: Math.max(ct, lt) });
        return putDoc("palettes.json", { t: t, paints: paints, palettes: pl }, r[0].etag).then(function(){
          return Promise.all([Store.set("paints", paints), Store.set("palettes", pl)]);
        }).then(function(){
          gver.palT = t; gver.joined = true;
          return Store.set("syncg", gver);
        }).then(function(){ if(hooks.palettes) hooks.palettes(); });
      }
      if(!gver.joined){ gver.joined = true; Store.set("syncg", gver).catch(function(){}); }
      if(lt > ct){
        return putDoc("palettes.json", { t: lt, paints: r[1] || [], palettes: r[2] || { active: "default", list: [] } }, r[0] && r[0].etag);
      }
      if(ct > lt){
        var pals = clone(c.palettes) || { list: [] };
        if(r[2] && r[2].active) pals.active = r[2].active;   // which palette is in use stays this device's
        return Promise.all([Store.set("paints", c.paints || []), Store.set("palettes", pals)]).then(function(){
          gver.palT = ct;
          return Store.set("syncg", gver);
        }).then(function(){ if(hooks.palettes) hooks.palettes(); });
      }
    });
  }

  // ---- one project ----
  // The version stamps are taken before any content is read, so what's
  // uploaded is always at least as new as its stamp: a change made while
  // this runs gets a newer stamp and goes up next time.
  function syncProject(id, keySet, tries){
    var P = "p/" + id + "/", V, before = {};
    return loadVers(id).then(function(v){
      V = v;
      SINGLE.forEach(function(k){ before[k] = V[k]; });
      return Promise.all([getJson(P + "doc.json"), Store.get(P + "progress"), Store.get(P + "meta"), Store.get(P + "align")]);
    }).then(function(r){
      var cdoc = r[0] ? r[0].data : null, etag = r[0] ? r[0].etag : null, rec = r[1], local = { meta: r[2], align: r[3] };
      var doc = cdoc ? clone(cdoc) : { v: 1, files: {}, meta: null, items: [], deleted: [] };
      doc.files = doc.files || {}; doc.items = doc.items || []; doc.deleted = doc.deleted || [];
      var ups = [], downs = [], gc = [], changed = { reload: false, stages: false, keys: {} };

      // the reference, painting photo, aligned image, thumbnail and settings
      SINGLE.forEach(function(k){
        var lv = before[k] || (keySet[P + k] ? { t: 1 } : null), cv = doc.files[k] || null;
        var lt = lv ? lv.t : 0, ct = cv ? cv.t : 0;
        if(lt > ct){
          if(lv.gone){ if(cv && cv.k) gc.push(cv.k); doc.files[k] = { t: lt, gone: true }; if(RECORD[k]) doc[k] = null; return; }
          if(RECORD[k]){ if(local[k]){ doc[k] = clone(local[k]); doc.files[k] = { t: lt }; } return; }
          var name = k + "-" + lt;
          ups.push(function(){
            return Store.get(P + k).then(function(b){
              if(!b) return;                           // nothing to upload after all: the cloud's entry stays
              return putBlob(P + name, b).then(function(){
                if(cv && cv.k && cv.k !== name) gc.push(cv.k);
                doc.files[k] = { t: lt, k: name };
              });
            });
          });
        }
        else if(ct > lt){
          downs.push(function(){
            if(V[k] !== before[k]) return;           // changed here meanwhile: that wins next time
            if(cv.gone){
              V[k] = { t: ct, gone: true };
              changed.reload = true; changed.keys[k] = true;
              return Store.remove(P + k);
            }
            if(RECORD[k]){
              if(!doc[k]) return;
              V[k] = { t: ct, sig: JSON.stringify(doc[k]) };
              changed.reload = true; changed.keys[k] = true;
              return Store.set(P + k, doc[k]);
            }
            return getBlob(P + cv.k).then(function(b){
              done(1);
              if(!b || V[k] !== before[k]) return;
              V[k] = { t: ct };
              changed.reload = true; changed.keys[k] = true;
              return Store.set(P + k, b);
            });
          });
          if(!cv.gone && !RECORD[k]) count(1);
        }
      });

      // progress stages
      var litems = Array.isArray(rec) ? rec : (rec && Array.isArray(rec.items) ? rec.items : []);
      var ldel = (rec && Array.isArray(rec.deleted)) ? rec.deleted : [];
      var D = doc.deleted.slice();
      ldel.forEach(function(x){ if(D.indexOf(x) < 0) D.push(x); });
      var L = {}, C = {};
      litems.forEach(function(it){ L[it.id] = it; });
      doc.items.forEach(function(it){ C[it.id] = it; });
      var got = [], out = [];
      Object.keys(L).concat(Object.keys(C).filter(function(x){ return !L[x]; })).forEach(function(sid){
        var l = L[sid], c = C[sid];
        if(D.indexOf(sid) >= 0){
          if(c){ if(c.k) gc.push(c.k); if(c.tk) gc.push(c.tk); }
          if(l) downs.push(function(){ return Promise.all([Store.remove(P + "prog-" + sid), Store.remove(P + "progt-" + sid)]); });
          return;
        }
        if(l && (!c || ver(l) > ver(c))){
          var k = "prog-" + sid + "-" + ver(l), tk = keySet[P + "progt-" + sid] ? "progt-" + sid + "-" + ver(l) : null;
          var item = { id: sid, t: l.t, key: l.key || null, k: k };
          if(l.m) item.m = l.m;
          if(tk) item.tk = tk;
          if(c){ if(c.k && c.k !== k) gc.push(c.k); if(c.tk && c.tk !== tk) gc.push(c.tk); }
          out.push(item);
          ups.push(function(){
            return Store.get(P + "prog-" + sid).then(function(b){
              if(!b){ out = out.filter(function(x){ return x !== item; }); return; }
              return putBlob(P + k, b).then(function(){
                if(!tk) return;
                return Store.get(P + "progt-" + sid).then(function(t){ if(t) return putBlob(P + tk, t); else delete item.tk; });
              });
            });
          });
        }
        else if(c && (!l || ver(c) > ver(l))){
          out.push(c);
          count(c.tk ? 2 : 1);
          downs.push(function(){
            return getBlob(P + c.k).then(function(b){
              done(1);
              if(!b) return;
              return (c.tk ? getBlob(P + c.tk) : Promise.resolve(null)).then(function(t){
                if(c.tk) done(1);
                return Promise.all([Store.set(P + "prog-" + sid, b), t ? Store.set(P + "progt-" + sid, t) : Store.remove(P + "progt-" + sid)]);
              }).then(function(){ var g = { id: sid, t: c.t, key: c.key || null }; if(c.m) g.m = c.m; got.push(g); });
            });
          });
        }
        else out.push(c || l);
      });

      // upload, then write the document over the version read, then download
      return ups.reduce(function(ch, f){ return ch.then(f); }, Promise.resolve()).then(function(){
        doc.items = out.filter(function(it){ return it && it.k; }).sort(function(a, b){ return a.t - b.t; });
        doc.deleted = D;
        if(cdoc && JSON.stringify(cdoc) === JSON.stringify(doc)) return;
        return putDoc(P + "doc.json", doc, etag);
      }).then(function(){
        gc.forEach(function(k){ del(P + k); });
        return downs.reduce(function(ch, f){ return ch.then(f); }, Promise.resolve());
      }).then(function(){
        // the downloaded stages join the list here
        if(id === Projects.activeId()) return Progress.merge(got, D).then(function(c){ if(c) changed.stages = true; });
        return Store.get(P + "progress").then(function(rec2){
          var items = Array.isArray(rec2) ? rec2 : (rec2 && rec2.items) || [], del2 = (rec2 && rec2.deleted) || [];
          D.forEach(function(x){ if(del2.indexOf(x) < 0) del2.push(x); });
          var by = {};
          items.concat(got).forEach(function(it){ if(!by[it.id] || ver(by[it.id]) < ver(it)) by[it.id] = it; });
          var next = Object.keys(by).map(function(x){ return by[x]; }).filter(function(it){ return del2.indexOf(it.id) < 0; })
            .sort(function(a, b){ return a.t - b.t; });
          Projects.setPhotos(id, next.length);
          if(!got.length && next.length === items.length && del2.length === ((rec2 && rec2.deleted) || []).length) return;
          changed.stages = true;
          return Store.set(P + "progress", { items: next, deleted: del2 });
        });
      }).then(function(){
        return saveVers(id);
      }).then(function(){
        if((changed.reload || changed.stages) && hooks.changed) hooks.changed(id, changed);
        return { photos: doc.items.length };
      });
    }).catch(function(e){
      if(e.code === "storage") return { full: true };
      if(e.code === "conflict" && tries < 3) return syncProject(id, keySet, tries + 1);
      throw e;
    });
  }

  // ---------------- turning it on and off ----------------
  function saveCfg(){ return cfg ? Store.set("sync", cfg) : Store.remove("sync"); }
  // Signed in to Dropbox: sync is on. The first sync on this device sends
  // up what's here and merges with what's there already (both sets of
  // palettes kept).
  function turnOn(){
    return Dropbox.account().catch(function(){ return {}; }).then(function(a){
      cfg = { dropbox: true, name: a.name || "" };
      gver.joined = false;
      Store.set("syncg", gver).catch(function(){});
      status({ moved: false, error: null });
      return saveCfg();
    }).then(function(){ run(); return clone(cfg); });
  }
  // Sign in: to Dropbox's page and back (the app reloads; init finishes it).
  // Already signed in (e.g. after signing out of sync only): straight on.
  function signIn(){
    if(Dropbox.signedIn()) return turnOn();
    return Dropbox.authUrl(true).then(function(u){ location.href = u; return new Promise(function(){}); });
  }
  // the other way: Dropbox's page shows a code, pasted here
  function codeUrl(){ return Dropbox.authUrl(false, true); }
  function useCode(code){ return Dropbox.exchange(code).then(turnOn); }
  function leave(){
    clearTimeout(timer);
    cfg = null;
    gver.joined = false;                       // signing in again keeps both palettes again
    Store.set("syncg", gver).catch(function(){});
    status({ state: "off", error: null, last: 0, full: false });
    return Promise.all([saveCfg(), Dropbox.signOut()]);
  }

  // ---------------- start ----------------
  // Resolves to the result of coming back from Dropbox's sign-in page
  // ({ok} or {error}), or null.
  function init(h){
    hooks = h || {};
    Projects.onWrite(onWrite);
    var back = null;
    return Promise.all([Store.get("sync"), Store.get("syncg")]).then(function(r){
      if(r[1] && typeof r[1].palT === "number") gver = r[1];
      if(r[0] && r[0].dropbox) cfg = r[0];
      else if(r[0] && r[0].code){
        // on with the old Comp-Art sync server (before v2.74): now Dropbox, signed in afresh
        st.moved = true;
        Store.remove("sync").catch(function(){});
      }
    }).catch(function(){}).then(function(){
      return Dropbox.finishRedirect();
    }).then(function(r){
      back = r;
      if(r && r.ok) return turnOn();
    }).then(function(){
      status({ state: cfg ? (st.state === "syncing" ? "syncing" : "idle") : "off" });
      document.addEventListener("visibilitychange", function(){ if(!document.hidden && Date.now() - st.last > 20000) schedule(800); });
      window.addEventListener("online", function(){ schedule(800); });
      // while the app is open, now and then: picks up what another device did
      setInterval(function(){ if(cfg && !document.hidden && !running && Date.now() - st.last > 85000) run(); }, 30000);
      return back;
    });
  }

  return {
    init: init, run: run, signIn: signIn, codeUrl: codeUrl, useCode: useCode, leave: leave,
    palettesChanged: palettesChanged,
    on: function(){ return !!cfg; }, signedIn: function(){ return Dropbox.signedIn(); },
    account: function(){ return clone(cfg); }, status: function(){ return clone(st); }
  };
})();
