// A test screen for signing in to Dropbox from this device (⋯ › Sync ›
// Dropbox test…): both ways of signing in, then a check that the sign-in
// lasts and files go up and come back. Everything that happens is written to
// a log kept on the device, so a return from Dropbox's page (which reloads
// the app) can be followed. Temporary: until Sync uses Dropbox.
(function(){
  "use strict";
  function $(id){ return document.getElementById(id); }
  var modal = $("dbxModal"), logEl = $("dbxLog"), keyIn = $("dbxKeyIn"), status = $("dbxStatus");
  var pasteLink = $("dbxPasteLink"), codeIn = $("dbxCodeIn");
  var LOG = "compart-dropbox-log";

  function standalone(){ return navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches); }
  function where(){ return standalone() ? "home-screen app" : "browser tab"; }
  function lines(){ try { return JSON.parse(localStorage.getItem(LOG) || "[]"); } catch(e){ return []; } }
  function log(s){
    var t = new Date(), stamp = ("0" + t.getHours()).slice(-2) + ":" + ("0" + t.getMinutes()).slice(-2) + ":" + ("0" + t.getSeconds()).slice(-2);
    var l = lines(); l.push(stamp + "  " + s); l = l.slice(-60);
    try { localStorage.setItem(LOG, JSON.stringify(l)); } catch(e){}
    showLog();
  }
  function showLog(){ logEl.textContent = lines().join("\n") || "Nothing yet."; logEl.scrollTop = logEl.scrollHeight; }

  function refresh(){
    keyIn.value = Dropbox.appKey();
    $("dbxRedirect").textContent = Dropbox.redirectUri();
    status.textContent = (Dropbox.signedIn() ? "Signed in to Dropbox" : "Not signed in") + " · running as a " + where();
    $("dbxSignedOut").hidden = Dropbox.signedIn();
    $("dbxSignedIn").hidden = !Dropbox.signedIn();
    showLog();
    // the code-to-paste link is ready before the tap (a new tab has to open
    // straight from the tap, or it's blocked)
    pasteLink.removeAttribute("href");
    if(Dropbox.appKey() && !Dropbox.signedIn()) Dropbox.authUrl(false, true).then(function(u){ pasteLink.href = u; });
  }
  function open(){ modal.classList.add("show"); refresh(); }
  function close(){ modal.classList.remove("show"); }

  $("dbxTestBtn").addEventListener("click", function(){ $("syncModal").classList.remove("show"); open(); });
  $("dbxDone").addEventListener("click", close);
  modal.addEventListener("click", function(e){ if(e.target === modal) close(); });
  document.addEventListener("keydown", function(e){ if(e.key === "Escape" && modal.classList.contains("show")) close(); });
  keyIn.addEventListener("change", function(){ Dropbox.setAppKey(keyIn.value); refresh(); });
  $("dbxClearLog").addEventListener("click", function(){ try { localStorage.removeItem(LOG); } catch(e){} showLog(); });

  $("dbxRedirectBtn").addEventListener("click", function(){
    if(!Dropbox.appKey()){ log("Enter the app key first."); return; }
    Dropbox.authUrl(true).then(function(u){
      log("Going to Dropbox's page, from the " + where() + "…");
      location.href = u;
    }, function(e){ log("Couldn't start: " + e.message); });
  });
  pasteLink.addEventListener("click", function(e){
    if(!pasteLink.href){ e.preventDefault(); log(Dropbox.appKey() ? "Not ready yet: tap again." : "Enter the app key first."); return; }
    log("Opened Dropbox's page in a new tab, from the " + where() + ". Copy the code it shows and paste it below.");
  });
  $("dbxCodeBtn").addEventListener("click", function(){
    var code = codeIn.value.trim();
    if(!code){ log("Paste the code from Dropbox first."); return; }
    log("Using the pasted code…");
    Dropbox.exchange(code).then(function(){ codeIn.value = ""; log("Signed in ✓ (pasted code)"); refresh(); },
                                function(e){ log("Sign-in failed: " + e.message); });
  });

  $("dbxRunBtn").addEventListener("click", function(){
    var btn = this; btn.disabled = true;
    var t0 = Date.now(), ms = function(){ var d = Date.now() - t0; t0 = Date.now(); return d + " ms"; };
    var stamp = new Date().toISOString(), text = "Comp-Art test from a " + where() + " at " + stamp;
    log("Test: getting a fresh access token from the saved sign-in…");
    Dropbox.token(true).then(function(){
      log("  ✓ the sign-in still works (" + ms() + ")");
      return Dropbox.call("users/get_current_account");
    }).then(function(a){
      log("  ✓ account: " + ((a.name && a.name.display_name) || "?") + " (" + ms() + ")");
      return Dropbox.upload("/test/hello.txt", new Blob([text], { type: "text/plain" }));
    }).then(function(){
      log("  ✓ wrote test/hello.txt (" + ms() + ")");
      return Dropbox.download("/test/hello.txt").then(function(b){ return b.text(); });
    }).then(function(back){
      log(back === text ? "  ✓ read it back, the same (" + ms() + ")" : "  ✗ read it back, but it differs");
      var big = new Uint8Array(1024*1024); for(var i = 0; i < big.length; i += 65536) crypto.getRandomValues(big.subarray(i, i + 65536));
      t0 = Date.now();
      return Dropbox.upload("/test/one-megabyte.bin", new Blob([big]));
    }).then(function(){
      log("  ✓ sent 1 MB (about a photo) in " + ms());
      return Dropbox.call("files/list_folder", { path: "/test" });
    }).then(function(r){
      log("  ✓ the test folder has " + r.entries.length + " files (" + ms() + "). All good.");
    }).catch(function(e){
      log("  ✗ " + e.message);
    }).then(function(){ btn.disabled = false; refresh(); });
  });

  $("dbxSignOutBtn").addEventListener("click", function(){
    Dropbox.signOut().then(function(){ log("Signed out."); refresh(); });
  });

  // back from Dropbox's page?
  Dropbox.finishRedirect().then(function(r){
    if(!r) return;
    log("Back from Dropbox, in the " + where() + ". Record of starting the sign-in: " + (r.pendingFound ? "found" : "missing") + ".");
    log(r.ok ? "Signed in ✓ (came back by itself)" : "Sign-in failed: " + r.error);
    open();
  });
})();
