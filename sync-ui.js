// The Sync screen: signing in to Dropbox and out, and how syncing is going.
// The syncing itself is sync.js; the Dropbox side, dropbox.js.
// app.js installs this with the pieces of the app it uses (A) and gets
// back what it calls. The code is app.js's own, moved here as it was.
window.SyncUI = function(A){
  "use strict";
  Object.keys(A).forEach(function(k){ if(A[k] === undefined) throw new Error("SyncUI: missing " + k); });
  var $ = A.$, toast = A.toast, askConfirm = A.askConfirm, fmtDay = A.fmtDay, show = A.show, state = A.state, render = A.render;
  var openProject = A.openProject, newProject = A.newProject, renderProjects = A.renderProjects, projThumbUrls = A.projThumbUrls, projModal = A.projModal;
  var fillPaletteSelect = A.fillPaletteSelect, renderPalList = A.renderPalList, palModal = A.palModal, palListView = A.palListView;
  var menuSync = A.menuSync, confirmModal = A.confirmModal, exportModal = A.exportModal, mixModal = A.mixModal, videoModal = A.videoModal;

  // ---- sync (sync.js): the same projects and palettes on all your devices ----
  // What another device changed arrives through these.
  function syncHooks(){
    return {
      changed: function(id, what){
        dropProjThumb(id);
        if(id === A.openId()){
          if(what.reload) reloadOpenProject(what.keys || {});
          else if(what.stages){
            A.forgetStageCaches();          // a stage may have been replaced (same stage, new image)
            render();
          }
        }
        if(projModal.classList.contains("show")) renderProjects();
      },
      projects: function(out){
        out.removed.concat(out.renamed).forEach(dropProjThumb);
        if(out.removed.length) toast(out.removed.length === 1 ? "A project was deleted on another device, so it's gone here too." : out.removed.length + " projects were deleted on another device, so they're gone here too.");
        if(!Projects.list().length) newProject();
        else if(!Projects.get(A.openId())) openProject(Projects.activeId());
        if(projModal.classList.contains("show")) renderProjects();
        render();
      },
      palettes: function(){
        Palettes.load(Store).then(function(){
          fillPaletteSelect();
          if(palModal.classList.contains("show") && !palListView.hidden) renderPalList();
        });
      },
      status: function(){ renderSync(); }
    };
  }
  function dropProjThumb(id){ if(projThumbUrls[id]){ URL.revokeObjectURL(projThumbUrls[id]); delete projThumbUrls[id]; } }
  // the open project changed on another device: open it again, in the same
  // view, once nothing is in progress here
  var reloadWaiting = false, keysWaiting = {};
  function reloadOpenProject(keys){
    Object.keys(keys).forEach(function(k){ keysWaiting[k] = true; });
    if(reloadWaiting) return;
    var busy = state.adjusting || videoModal.classList.contains("show") || exportModal.classList.contains("show") ||
               mixModal.classList.contains("show") || confirmModal.classList.contains("show");
    if(busy){ reloadWaiting = true; setTimeout(function(){ reloadWaiting = false; reloadOpenProject({}); }, 4000); return; }
    var keys = keysWaiting;
    keysWaiting = {};
    A.reloadOpenProject(keys);          // quietly, keeping the view (app.js)
  }

  var syncModal = $("syncModal"), syncOff = $("syncOff"), syncOn = $("syncOn"), syncErr = $("syncErr");
  var syncStatus = $("syncStatus"), syncMoved = $("syncMoved"), syncSignInBtn = $("syncSignInBtn");
  var syncCodeToggle = $("syncCodeToggle"), syncPasteForm = $("syncPasteForm"), syncPasteLink = $("syncPasteLink"), syncCodeIn = $("syncCodeIn");
  var menuSyncSub = $("menuSyncSub"), menuWhere = $("menuWhere");
  var syncBusy = false;

  function ago(t){
    var s = (Date.now() - t)/1000;
    if(s < 60) return "just now";
    if(s < 3600) return Math.round(s/60) + " min ago";
    if(s < 86400) return Math.round(s/3600) + " h ago";
    return fmtDay(t);
  }
  var SYNC_ERRORS = {
    offline: "Can't reach Dropbox just now. Everything is safe on this device; it will try again.",
    auth: "This device is no longer signed in to Dropbox (it was signed out, or Comp-Art was removed in Dropbox's settings). Sign in again to keep syncing; everything is still here.",
    server: "Dropbox had a problem. It will try again."
  };
  function syncLine(s){
    if(s.state === "syncing") return s.done ? "Syncing… " + s.done + (s.done === 1 ? " image" : " images") : "Syncing…";
    if(s.state === "error") return s.error === "offline" ? "Offline, will try again" : s.error === "auth" ? "Sign in to Dropbox again" : "Problem, will try again";
    if(s.full) return "Dropbox is full";
    return s.last ? "Up to date · " + ago(s.last) : "On";
  }
  function esc(t){ return String(t).replace(/[&<>"']/g, function(c){ return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function renderSync(){
    var s = Sync.status(), on = Sync.on(), acct = Sync.account();
    var reauth = on && s.state === "error" && s.error === "auth";
    menuSyncSub.textContent = on ? syncLine(s) : s.moved ? "Now with Dropbox: sign in" : "";
    menuSync.classList.toggle("attn", (on && (s.state === "error" || s.full)) || (!on && s.moved));
    menuWhere.textContent = on ? "synced with your Dropbox." : "your photos stay on this device.";
    if(!syncModal.classList.contains("show")) return;
    syncOff.hidden = on && !reauth; syncOn.hidden = !on;
    syncMoved.hidden = on || !s.moved;
    syncSignInBtn.textContent = reauth ? "Sign in to Dropbox again" : "Sign in with Dropbox";
    if(!on) return;
    var html = "<b>" + esc(syncLine(s)) + "</b>";
    if(acct && acct.name) html += "<br><span class='mix-note'>Dropbox: " + esc(acct.name) + "</span>";
    syncStatus.innerHTML = html;
    var msg = s.state === "error" ? (SYNC_ERRORS[s.error] || SYNC_ERRORS.server) : "";
    if(s.full) msg = (msg ? msg + " " : "") + "Your Dropbox is full, so some photos aren't synced. Make room in your Dropbox, or delete projects or stages you no longer need.";
    syncErr.textContent = msg; syncErr.hidden = !msg;
    $("syncNowBtn").disabled = s.state === "syncing";
  }
  function openSync(){
    syncErr.hidden = true;
    showPaste(false);
    syncModal.classList.add("show");
    renderSync();
  }
  function closeSync(){ syncModal.classList.remove("show"); }

  // Signing in: to Dropbox's page, which comes back to the app (init in
  // sync.js finishes it, then afterSignIn says how it went).
  syncSignInBtn.addEventListener("click", function(){
    if(syncBusy) return;
    syncBusy = true; syncErr.hidden = true;
    Sync.signIn().then(function(){
      syncBusy = false; toast("Sync is on. Your projects are being synced."); renderSync();
    }, function(e){
      syncBusy = false;
      syncErr.textContent = e && e.code === "offline" ? "Couldn't reach Dropbox. Check your connection." : "Couldn't start signing in. Try again.";
      syncErr.hidden = false;
    });
  });
  function afterSignIn(r){
    if(!r) return;
    if(r.ok){ toast("Signed in to Dropbox. Your projects are being synced."); return; }
    openSync();
    if(r.error === "cancelled") return;
    syncErr.textContent = "Signing in to Dropbox didn't work (" + r.error + "). Try again, or use a code instead.";
    syncErr.hidden = false;
  }

  // Or: Dropbox's page in a new tab shows a code, pasted here. The link is
  // made ready before the tap (a new tab has to open straight from it).
  function showPaste(on){
    syncPasteForm.hidden = !on;
    syncCodeToggle.setAttribute("aria-expanded", on ? "true" : "false");
    syncPasteLink.removeAttribute("href");
    if(on) Sync.codeUrl().then(function(u){ syncPasteLink.href = u; }, function(){});
  }
  syncCodeToggle.addEventListener("click", function(){ showPaste(syncPasteForm.hidden); });
  syncPasteLink.addEventListener("click", function(e){ if(!syncPasteLink.href){ e.preventDefault(); toast("One moment, then tap again."); } });
  $("syncCodeBtn").addEventListener("click", function(){
    var code = syncCodeIn.value.trim();
    if(!code){ syncCodeIn.focus(); return; }
    if(syncBusy) return;
    syncBusy = true; syncErr.hidden = true;
    Sync.useCode(code).then(function(){
      syncBusy = false; syncCodeIn.value = ""; showPaste(false);
      toast("Signed in to Dropbox. Your projects are being synced."); renderSync();
    }, function(e){
      syncBusy = false;
      syncErr.textContent = e && e.code === "offline" ? "Couldn't reach Dropbox. Check your connection." : "That code didn't work. Codes work once, for a few minutes: get a new one and try again.";
      syncErr.hidden = false;
      showPaste(true);
    });
  });

  $("syncNowBtn").addEventListener("click", function(){ Sync.run(); });
  $("syncLeaveBtn").addEventListener("click", function(){
    askConfirm("Sign out of Dropbox on this device? Your projects stay here and in your Dropbox, and your other devices keep syncing. Sign in again any time.",
      "Sign out", function(){ Sync.leave().then(function(){ renderSync(); }); });
  });
  $("syncDone").addEventListener("click", closeSync);
  syncModal.addEventListener("click", function(e){ if(e.target === syncModal) closeSync(); });
  setInterval(function(){ if(Sync.on()) renderSync(); }, 30000);     // "… min ago"

  // the Escape key, from app.js
  function closeIfOpen(){
    if(syncModal.classList.contains("show")) closeSync();
    return false;
  }

  return { syncHooks: syncHooks, renderSync: renderSync, openSync: openSync, afterSignIn: afterSignIn, closeIfOpen: closeIfOpen };
};
