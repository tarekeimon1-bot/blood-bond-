/* Connects the existing app code to Supabase, using exactly the same window.claude.use("db"|"user"|"downloads")
   interface the app already expects — so none of the app's own logic (a1..a5) needs to change.
   Loads after supabase-config.js (which sets window.__SB_URL / window.__SB_KEY) and the Supabase UMD script. */
(function () {
  "use strict";
  if (!window.supabase || !window.__SB_URL || !window.__SB_KEY) {
    console.error("Supabase config missing — check supabase-config.js and that the supabase-js script loaded.");
    window.claude = { use: function () { return Promise.resolve(null); } };
    return;
  }
  var sb = window.supabase.createClient(window.__SB_URL, window.__SB_KEY, {
    auth: { persistSession: true, autoRefreshToken: true }
  });

  var ADMIN_EMAILS_HINT = "প্রশাসক হলে ইমেইল দিন:";
  var uidReady = (function () {
    return sb.auth.getSession().then(function (r) {
      if (r.data && r.data.session) return r.data.session.user;
      return sb.auth.signInAnonymously().then(function (r2) {
        if (r2.error) throw r2.error;
        return r2.data.user;
      });
    });
  })();

  function merge(a, b) {
    Object.keys(b).forEach(function (k) {
      if (b[k] && typeof b[k] === "object" && !Array.isArray(b[k]) && a[k] && typeof a[k] === "object" && !Array.isArray(a[k])) merge(a[k], b[k]);
      else a[k] = b[k];
    });
    return a;
  }
  function newId() { return "a" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  function rowToSnap(row, id) {
    var ok = !!row;
    return { id: id, exists: ok, data: function () { return ok ? row.data : undefined; }, metadata: { fromCache: false, hasPendingWrites: false } };
  }

  function docRef(path) {
    var p = path.split("/"), collection = p[0], docId = p[1];
    return {
      id: docId, path: path,
      get: function () {
        return sb.from("kv").select("data").eq("collection", collection).eq("doc_id", docId).maybeSingle()
          .then(function (r) { if (r.error) throw r.error; return rowToSnap(r.data, docId); });
      },
      set: function (data) {
        return sb.from("kv").upsert({ collection: collection, doc_id: docId, data: data, updated_at: new Date().toISOString() },
          { onConflict: "collection,doc_id" }).then(function (r) { if (r.error) throw { code: "invalid_argument", message: r.error.message }; });
      },
      update: function (data) {
        return sb.from("kv").select("data").eq("collection", collection).eq("doc_id", docId).maybeSingle().then(function (r) {
          if (r.error || !r.data) throw { code: "invalid_argument" };
          var next = merge(JSON.parse(JSON.stringify(r.data.data)), data);
          return sb.from("kv").update({ data: next, updated_at: new Date().toISOString() }).eq("collection", collection).eq("doc_id", docId)
            .then(function (r2) { if (r2.error) throw { code: "invalid_argument", message: r2.error.message }; });
        });
      },
      delete: function () {
        return sb.from("kv").delete().eq("collection", collection).eq("doc_id", docId)
          .then(function (r) { if (r.error) throw { code: "invalid_argument", message: r.error.message }; });
      },
      onSnapshot: function (cb, ecb) {
        var live = true;
        this.get().then(function (snap) { if (live) cb(snap); }, function (e) { if (live && ecb) ecb(e); });
        var ch = sb.channel("doc:" + path).on("postgres_changes",
          { event: "*", schema: "public", table: "kv", filter: "doc_id=eq." + docId },
          function (payload) {
            if (!live) return;
            if (payload.new && payload.new.collection !== collection) return;
            if (payload.old && payload.old.collection && payload.old.collection !== collection) return;
            docRef(path).get().then(function (snap) { if (live) cb(snap); }, function (e) { if (live && ecb) ecb(e); });
          }).subscribe();
        return function () { live = false; sb.removeChannel(ch); };
      }
    };
  }

  function collRef(name, spec) {
    spec = spec || {};
    function run() {
      var q = sb.from("kv").select("doc_id,data").eq("collection", name);
      if (spec.order) q = q.order(spec.order[0] === "at" ? "updated_at" : spec.order[0], { ascending: spec.order[1] !== "desc", nullsFirst: false });
      if (spec.limit) q = q.limit(spec.limit);
      return q.then(function (r) {
        if (r.error) throw r.error;
        var docs = (r.data || []).map(function (row) { return rowToSnap(row, row.doc_id); });
        return { docs: docs, size: docs.length, empty: !docs.length, docChanges: function () { return []; }, metadata: { fromCache: false, hasPendingWrites: false } };
      });
    }
    var self2 = {
      path: name,
      orderBy: function (f, d) { return collRef(name, { order: [f, d], limit: spec.limit }); },
      limit: function (n) { return collRef(name, { order: spec.order, limit: n }); },
      get: run,
      onSnapshot: function (cb, ecb) {
        var live = true;
        run().then(function (snap) { if (live) cb(snap); }, function (e) { if (live && ecb) ecb(e); });
        var ch = sb.channel("coll:" + name + ":" + Math.random()).on("postgres_changes",
          { event: "*", schema: "public", table: "kv", filter: "collection=eq." + name },
          function () { if (live) run().then(function (snap) { if (live) cb(snap); }, function (e) { if (live && ecb) ecb(e); }); }).subscribe();
        return function () { live = false; sb.removeChannel(ch); };
      },
      doc: function (id) { return docRef(name + "/" + (id || newId())); },
      add: function (data) { var r = self2.doc(); return r.set(data).then(function () { return r; }); }
    };
    return self2;
  }

  var db = { doc: docRef, collection: function (n) { return collRef(n); } };

  var ADMIN_CACHE = null;
  function isAdmin(uid) {
    if (!uid) return Promise.resolve(false);
    /* calls the security-definer SQL function instead of querying admins directly —
       the admins table itself stays unreadable to ordinary clients */
    return sb.rpc("is_admin").then(function (r) { return !!(r.data); }, function () { return false; });
  }
  var user = {
    id: function () { return uidReady.then(function (u) { return u.id; }); },
    canEdit: function () { return uidReady.then(function (u) { if (ADMIN_CACHE !== null) return ADMIN_CACHE; return isAdmin(u.id).then(function (v) { ADMIN_CACHE = v; return v; }); }); },
    isOwner: function () { return user.canEdit(); },
    can: function (n) { return n === "data.write" ? Promise.resolve(true) : Promise.resolve(false); }
  };

  var downloads = {
    save: function (o) {
      try {
        var blob = new Blob([typeof o.data === "string" ? o.data : JSON.stringify(o.data)], { type: "application/json" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a"); a.href = url; a.download = o.filename || "backup.json";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        return Promise.resolve();
      } catch (e) { return Promise.reject(e); }
    }
  };

  window.claude = {
    use: function (n) {
      return uidReady.then(function () {
        return n === "db" ? db : n === "user" ? user : n === "downloads" ? downloads : null;
      }, function () { return null; });
    }
  };

  /* a small, unobtrusive admin sign-in link, added outside the app's own UI so the app code stays untouched */
  window.addEventListener("DOMContentLoaded", function () {
    var link = document.createElement("button");
    link.textContent = "Admin";
    link.type = "button";
    link.style.cssText = "position:fixed;right:8px;bottom:8px;z-index:999;opacity:.35;border:none;background:none;font-size:11px;color:#777;padding:4px 6px;";
    link.addEventListener("click", function () {
      var email = window.prompt(ADMIN_EMAILS_HINT);
      if (!email) return;
      var pass = window.prompt("পাসওয়ার্ড দিন:");
      if (!pass) return;
      sb.auth.signInWithPassword({ email: email, password: pass }).then(function (r) {
        if (r.error) { window.alert("লগইন ব্যর্থ: " + r.error.message); return; }
        window.location.reload();
      });
    });
    document.body.appendChild(link);
  });
})();
