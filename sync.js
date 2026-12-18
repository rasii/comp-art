// Sync: keeps your projects and palettes the same on all your devices,
// through your own Dropbox (dropbox.js: the app's folder there).
//
// Local-first: everything still lives on the device (IndexedDB) and works
// offline; sync runs in the background and merges, it never wipes. The
// app's folder in Dropbox, laid out to be looked at:
//   App data/projects.json  the projects: {v: 2, projects: {id: {name, nameT,
//                    created, updated, photos, folder}}, deleted: {id: time},
//                    gone: {id: folder} (deleted projects' folders, cleared
//                    away whenever they turn up again)}
//   App data/palettes.json  {t, paints, palettes} (the whole record, newest wins)
//   <Project name>/  one folder per project, named after it (renamed with it):
//     Reference.jpg, Example painting.jpg, Painting photo.jpg
//     Progress/2026-10-27 14.05.jpg …  the stages (the aligned painting)
//     App data/project.json  {v: 2, files: {ref|photo|aligned|thumb|example|
//                    meta|align: {t, k?, r?, gone?}}, meta, align, items:
//                    [{id, t, key, k, r, m?, tk?, tr?}], deleted: [stage ids]}
//     App data/Aligned painting.jpg, Thumbnail.jpg, Progress thumbnails/<id>.jpg
// Each picture is recorded with its path in the project's folder (k) and
// the Dropbox version of it that goes with the record (r, its rev): it's
// fetched by that version, so two devices writing the same file at once
// can't mix them up. meta (the settings) and align (the alignment) are
// records kept in project.json.
// Progress stages merge as a union (by id; the newer of a stage on both
// wins); deleted stages and projects stay deleted; everything else: the
// newest wins. The documents are written only over the version that was
// read (Dropbox's rev), so a device that lost a race merges again.
//
// Before v2.76 the files were p/<id>/<name>-<time> with index.json and
// palettes.json at the top: the first device on v2.76 sends up what it has
// in the new layout and clears the old one away (each device keeps a full
// copy, so nothing is lost).
//
// On this device: "sync" {dropbox: true, name} (absent = sync off; the
// sign-in itself is dropbox.js's), "syncg" {palT}, and per project
// "p/<id>/syncv" ({name: {t, gone?, sig?}}), the version of each file,
// bumped by every write the app makes.
window.Sync = (function(){
  "use strict";

  var SINGLE = ["ref", "photo", "aligned", "thumb", "meta", "align", "example"];
  var RECORD = { meta: 1, align: 1 };     // kept in project.json, not as files
  var MAIN = { ref: 1, example: 1 };      // counted as images while syncing (with the stages)
  var DATA = "App data/";
  // the pictures' names in the project's folder (the extension is added from what each one is)
  var NAMES = { ref: "Reference", example: "Example painting", photo: "Painting photo", aligned: DATA + "Aligned painting", thumb: DATA + "Thumbnail" };
  var INDEX = "/" + DATA + "projects.json", PALETTES = "/" + DATA + "palettes.json";

  var cfg = null, hooks = {}, gver = { palT: 0 };
  var vers = {}, versLoad = {};
  var running = null, again = false, timer = 0;
  var sent = {};                          // this sync's uploads, reused if it has to merge again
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
    schedule(k && k.indexOf("prog-") === 0 ? 1000 : 4000);   // a new stage goes up at once
  }
  function palettesChanged(){
    gver.palT = nextT({ t: gver.palT });
    Store.set("syncg", gver).catch(function(){});
    schedule(4000);
  }

  // ---------------- the Dropbox folder ----------------
  function getJson(path){
    return Dropbox.get(path).then(function(r){
      if(!r) return null;
      return r.blob.text().then(function(t){
        try { return { data: JSON.parse(t), etag: r.rev }; } catch(e){ throw err("server"); }
      });
    });
  }
  // a document, only over the version read (etag: its rev), or only if there's none yet
  function putJson(path, v, etag){
    return Dropbox.put(path, new Blob([JSON.stringify(v, null, 1)], { type: "application/json" }), etag ? { rev: etag } : { absent: true })
      .then(function(m){ return m.rev; });
  }
  function del(path){ return Dropbox.remove(path).catch(function(){}); }
  function count(n){ status({ files: st.files + n }); }
  function done(n){ status({ done: st.done + n }); }

  // what a picture is, from its first bytes: its file extension
  var TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", gif: "image/gif" };
  function extOf(blob){
    return blob.slice(0, 12).arrayBuffer().then(function(buf){
      var b = new Uint8Array(buf), s = String.fromCharCode.apply(null, b);
      if(b[0] === 0xFF && b[1] === 0xD8) return "jpg";
      if(s.slice(1, 4) === "PNG") return "png";
      if(s.slice(0, 4) === "RIFF" && s.slice(8, 12) === "WEBP") return "webp";
      if(s.slice(4, 8) === "ftyp") return "heic";
      if(s.slice(0, 3) === "GIF") return "gif";
      return "jpg";
    }, function(){ return "jpg"; });
  }
  // a picture from Dropbox, typed by its name (Dropbox sends no type)
  function typed(blob, k){
    var m = /\.(\w+)$/.exec(k || ""), t = m && TYPES[m[1].toLowerCase()];
    return t && blob.type !== t ? new Blob([blob], { type: t }) : blob;
  }
  // A picture in the project's folder (base: "/<folder>/"): the version the
  // record names (f.r), or, failing that, whatever is at its path.
  function getFile(base, f){
    var byRev = f.r ? Dropbox.get("rev:" + f.r).catch(function(e){ if(e.code === "offline" || e.code === "auth") throw e; return null; }) : Promise.resolve(null);
    return byRev.then(function(r){ return r || Dropbox.get(base + f.k); }).then(function(r){ return r ? typed(r.blob, f.k) : null; });
  }
  // A picture into the project's folder, at k (overwriting), or, fresh: a
  // new file there, under a new name if k is taken. Resolves to {k, r}.
  // main: counted in "Syncing… n images" (the reference, example and stages;
  // not the painting photo, which comes with a stage, nor thumbnails)
  function putFile(key, base, blob, k, fresh, main){
    if(sent[key]) return Promise.resolve(sent[key]);
    if(main) count(1);
    return Dropbox.put(base + k, blob, fresh ? { rename: true } : null).then(function(m){
      if(main) done(1);
      var dir = k.lastIndexOf("/") >= 0 ? k.slice(0, k.lastIndexOf("/") + 1) : "";
      return (sent[key] = { k: dir + m.name, r: m.rev });
    });
  }
  // a stage's file name: when it was taken
  function stamp(t){
    var d = new Date(t), z = function(n){ return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + "." + z(d.getMinutes());
  }
  // a project's folder name: its name, without what a file name can't have
  function folderName(name){
    var s = String(name || "").replace(/[\u0000-\u001f\\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 80).trim();
    if(!s) s = "Untitled";
    if(/^app data$/i.test(s)) s += " (project)";
    return s;
  }
  // the folder already is this name (or this name with a number, for two of the same name)
  function fits(folder, name){
    var b = folderName(name).toLowerCase(), f = folder.toLowerCase();
    return f === b || (f.indexOf(b + " (") === 0 && /^ \(\d+\)$/.test(f.slice(b.length)));
  }
  // taken: {lower-case name: who has it}
  function unique(base, taken, id){
    var s = base, n = 1;
    while(taken[s.toLowerCase()] && taken[s.toLowerCase()] !== id) s = base + " (" + (++n) + ")";
    return s;
  }

  // ---------------- one sync ----------------
  var pending = false;                    // a sync is waiting to start
  function schedule(ms){
    if(!cfg) return;
    clearTimeout(timer);
    pending = true;
    timer = setTimeout(run, ms);
  }
  function run(){
    clearTimeout(timer);
    pending = false;
    if(!cfg) return Promise.resolve();
    if(running){ again = true; return running; }
    status({ state: "syncing", files: 0, done: 0, error: null });
    sent = {};
    var tries = 0;
    function attempt(){
      return syncAll(tries >= 3).catch(function(e){
        // another device wrote meanwhile (or moved a folder): look again
        if((e.code === "conflict" || e.code === "moved") && ++tries < 4) return attempt();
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

  // last: the last go, so whatever turns out to be missing is made afresh
  function syncAll(last){
    var keySet = {}, idx = null, merged = null, full = false, root = [], oldLayout = false, ids = [], folders = {};
    if(!Dropbox.signedIn()) return Promise.reject(err("auth"));
    return Store.keys().then(function(keys){
      keys.forEach(function(k){ keySet[k] = 1; });
      return Promise.all([getJson(INDEX), Dropbox.list("")]);
    }).then(function(r){
      idx = r[0]; root = r[1];
      oldLayout = root.some(function(e){ return e[".tag"] === "file" && e.name === "index.json"; });
      var c = (idx && idx.data) || {}, loc = Projects.syncState();
      merged = { v: 2, projects: clone(c.projects) || {}, deleted: clone(c.deleted) || {}, gone: clone(c.gone) || {} };
      Object.keys(loc.deleted).forEach(function(id){ if(!merged.deleted[id] || merged.deleted[id] < loc.deleted[id]) merged.deleted[id] = loc.deleted[id]; });
      Object.keys(merged.deleted).forEach(function(id){
        var p = merged.projects[id];
        if(p && p.folder) merged.gone[id] = p.folder;
        delete merged.projects[id];
      });
      return Projects.absorb(merged);
    }).then(function(out){
      if((out.added.length || out.removed.length || out.renamed.length) && hooks.projects) hooks.projects(out);
      return syncPalettes();
    }).then(function(){
      // every project here: those in the Dropbox, and new ones with something in them
      ids = Projects.syncState().list.map(function(p){ return p.id; }).filter(function(id){
        return merged.projects[id] || keySet["p/" + id + "/ref"] || keySet["p/" + id + "/progress"];
      });
      // each one's folder, named after it: a new project gets one, a renamed one's moves
      var taken = {}, moves = [], present = {};
      root.forEach(function(e){ taken[e.name.toLowerCase()] = "?"; present[e.name.toLowerCase()] = 1; });
      ids.forEach(function(id){ var f = merged.projects[id] && merged.projects[id].folder; if(f) taken[f.toLowerCase()] = id; });
      ids.forEach(function(id){
        var p = Projects.get(id), f = merged.projects[id] && merged.projects[id].folder;
        if(f && fits(f, p.name)){ folders[id] = f; return; }
        var nf = unique(folderName(p.name), taken, id);
        if(f && taken[f.toLowerCase()] === id) delete taken[f.toLowerCase()];
        taken[nf.toLowerCase()] = id;
        folders[id] = nf;
        if(f) moves.push({ id: id, from: f, to: nf });
      });
      return moves.reduce(function(chain, mv){
        return chain.then(function(){
          if(!present[mv.from.toLowerCase()]){
            if(present[mv.to.toLowerCase()] || last) return;       // moved already (by this device, before), or its folder is gone: fine
            throw err("moved");                                    // moved by another device: look again
          }
          return Dropbox.move("/" + mv.from, "/" + mv.to).catch(function(e){
            if(e.code === "not_found" && !last) throw err("moved");
            if(e.code !== "not_found") throw e;
          });
        }).then(function(){ merged.projects[mv.id].folder = mv.to; });
      }, Promise.resolve()).then(function(){
        if(!moves.length) return;
        // the new folder names at once, so other devices don't write under the old ones
        return putJson(INDEX, merged, idx && idx.etag).then(function(rev){ idx = { data: clone(merged), etag: rev }; });
      });
    }).then(function(){
      return ids.reduce(function(chain, id){
        return chain.then(function(){
          var known = !!(merged.projects[id] && merged.projects[id].folder);
          return syncProject(id, keySet, 0, "/" + folders[id] + "/", known, last).then(function(res){
            var p = Projects.get(id);
            if(res.full){ full = true; return; }
            if(!p) return;
            merged.projects[id] = { name: p.name, nameT: p.nameT || 0, created: p.created, updated: Math.max(p.updated || 0, (merged.projects[id] || {}).updated || 0), photos: res.photos, folder: folders[id] };
          });
        });
      }, Promise.resolve());
    }).then(function(){
      status({ full: full });
      // deleted projects' folders go (any still there, including one an
      // upload racing the deletion left behind), unless a project has the
      // name now; and the layout from before v2.76
      var inUse = {}, present = {}, gone = [];
      Object.keys(merged.projects).forEach(function(id){ var f = merged.projects[id].folder; if(f) inUse[f.toLowerCase()] = 1; });
      root.forEach(function(e){ present[e.name.toLowerCase()] = 1; });
      Object.keys(merged.gone).forEach(function(id){
        var f = merged.gone[id].toLowerCase();
        if(present[f] && !inUse[f]) gone.push("/" + merged.gone[id]);
      });
      if(oldLayout){
        gone.push("/index.json");
        if(present["palettes.json"]) gone.push("/palettes.json");
        ["p", "test"].forEach(function(n){ if(present[n] && !inUse[n]) gone.push("/" + n); });
      }
      return gone.reduce(function(chain, path){ return chain.then(function(){ return del(path); }); }, Promise.resolve());
    }).then(function(){
      if(idx && JSON.stringify(idx.data) === JSON.stringify(merged)) return;
      return putJson(INDEX, merged, idx && idx.etag);
    });
  }

  // ---- palettes: the whole record, newest wins ----
  function syncPalettes(){
    return Promise.all([getJson(PALETTES), Store.get("paints"), Store.get("palettes")]).then(function(r){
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
        return putJson(PALETTES, { t: t, paints: paints, palettes: pl }, r[0].etag).then(function(){
          return Promise.all([Store.set("paints", paints), Store.set("palettes", pl)]);
        }).then(function(){
          gver.palT = t; gver.joined = true;
          return Store.set("syncg", gver);
        }).then(function(){ if(hooks.palettes) hooks.palettes(); });
      }
      if(!gver.joined){ gver.joined = true; Store.set("syncg", gver).catch(function(){}); }
      if(lt > ct){
        return putJson(PALETTES, { t: lt, paints: r[1] || [], palettes: r[2] || { active: "default", list: [] } }, r[0] && r[0].etag);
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
  // base: its folder ("/<folder>/"); known: it's been synced before (so a
  // missing project.json means its folder moved: look again, unless last).
  // The version stamps are taken before any content is read, so what's
  // uploaded is always at least as new as its stamp: a change made while
  // this runs gets a newer stamp and goes up next time.
  function syncProject(id, keySet, tries, base, known, last){
    var P = "p/" + id + "/", DOC = base + DATA + "project.json", V, before = {};
    return loadVers(id).then(function(v){
      V = v;
      SINGLE.forEach(function(k){ before[k] = V[k]; });
      return Promise.all([getJson(DOC), Store.get(P + "progress"), Store.get(P + "meta"), Store.get(P + "align")]);
    }).then(function(r){
      var cdoc = r[0] ? r[0].data : null, etag = r[0] ? r[0].etag : null, rec = r[1], local = { meta: r[2], align: r[3] };
      if(!cdoc && known && !last) throw err("moved");
      var doc = cdoc ? clone(cdoc) : { v: 2, files: {}, meta: null, items: [], deleted: [] };
      doc.files = doc.files || {}; doc.items = doc.items || []; doc.deleted = doc.deleted || [];
      var ups = [], downs = [], gc = [], changed = { reload: false, stages: false, keys: {} };

      // the reference, painting photo, aligned image, thumbnail, example and settings
      SINGLE.forEach(function(k){
        var lv = before[k] || (keySet[P + k] ? { t: 1 } : null), cv = doc.files[k] || null;
        var lt = lv ? lv.t : 0, ct = cv ? cv.t : 0;
        if(lt > ct){
          if(lv.gone){ if(cv && cv.k) gc.push(cv.k); doc.files[k] = { t: lt, gone: true }; if(RECORD[k]) doc[k] = null; return; }
          if(RECORD[k]){ if(local[k]){ doc[k] = clone(local[k]); doc.files[k] = { t: lt }; } return; }
          ups.push(function(){
            return Store.get(P + k).then(function(b){
              if(!b) return;                           // nothing to upload after all: the cloud's entry stays
              return extOf(b).then(function(ext){
                return putFile(id + "/" + k + "/" + lt, base, b, NAMES[k] + "." + ext, false, MAIN[k]);
              }).then(function(f){
                if(cv && cv.k && cv.k !== f.k) gc.push(cv.k);
                doc.files[k] = { t: lt, k: f.k, r: f.r };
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
            return getFile(base, cv).then(function(b){
              if(MAIN[k]) done(1);
              if(!b || V[k] !== before[k]) return;
              V[k] = { t: ct };
              changed.reload = true; changed.keys[k] = true;
              return Store.set(P + k, b);
            });
          });
          if(!cv.gone && MAIN[k]) count(1);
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
          var item = { id: sid, t: l.t, key: l.key || null }, hasThumb = !!keySet[P + "progt-" + sid];
          if(l.m) item.m = l.m;
          if(c && c.tk && !hasThumb) gc.push(c.tk);
          out.push(item);
          ups.push(function(){
            return Store.get(P + "prog-" + sid).then(function(b){
              if(!b){ out = out.filter(function(x){ return x !== item; }); return; }
              var key = id + "/" + sid + "/" + ver(l);
              // a new stage gets a file of its own, named when it was taken; a replaced one, the same file
              var put = c && c.k ? putFile(key, base, b, c.k, false, true)
                : extOf(b).then(function(ext){ return putFile(key, base, b, "Progress/" + stamp(l.t) + "." + ext, true, true); });
              return put.then(function(f){
                item.k = f.k; item.r = f.r;
                if(!hasThumb) return;
                return Store.get(P + "progt-" + sid).then(function(t){
                  if(!t) return;
                  return putFile(key + "/t", base, t, DATA + "Progress thumbnails/" + sid + ".jpg").then(function(g){ item.tk = g.k; item.tr = g.r; });
                });
              });
            });
          });
        }
        else if(c && (!l || ver(c) > ver(l))){
          out.push(c);
          count(1);
          downs.push(function(){
            return getFile(base, c).then(function(b){
              done(1);
              if(!b) return;
              return (c.tk ? getFile(base, { k: c.tk, r: c.tr }) : Promise.resolve(null)).then(function(t){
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
        return putJson(DOC, doc, etag);
      }).then(function(){
        gc.forEach(function(k){ del(base + k); });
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
      if(e.code === "conflict" && tries < 3) return syncProject(id, keySet, tries + 1, base, known, last);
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
      document.addEventListener("visibilitychange", function(){
        if(document.hidden){ if(pending) run(); return; }   // leaving the app: what's waiting goes now
        if(Date.now() - st.last > 20000) schedule(800);
      });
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
