/**
 * Déclic Électrique — interface (état, contrôles bornés, comptes locaux, véhicules enregistrés,
 * graphiques, tableau, export CSV). Les calculs sont délégués à window.TCO (tco_calculator.js),
 * miroir du moteur Python.
 */
(function () {
  "use strict";

  var CFG = window.DECLIC_CONFIG || { tableauEmbedUrl: "", dataPath: "assets/data/", tableauLoadTimeoutMs: 20000 };
  var TCO = window.TCO;

  var eur = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
  var num0 = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });
  var num1 = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  var num2 = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  var SEGMENTS = [
    { value: "Citadine", label: "Citadine" },
    { value: "Compacte", label: "Compacte" },
    { value: "Berline", label: "Berline" },
    { value: "SUV_Familial", label: "SUV familial" }
  ];
  var POWERTRAIN_LABEL = { EV: "Électrique", ESSENCE: "Essence", DIESEL: "Diesel" };
  var TRIP_LABEL = { URBAIN: "trajets en ville", MIXTE: "trajets mixtes", AUTOROUTE: "trajets sur autoroute" };
  var MODE_LABEL = { CASH_FLOW: "Dépenses réelles", SMOOTHED: "Coûts répartis" };

  var DATA = null;      // { vehicles, benchmarks, brands, baseParams, ui }
  var byId = {};
  var state = null;
  var charts = { tco: null, breakdown: null };
  var lastResult = null;       // simulation sur la durée du graphique (KPI, courbes, barres, tableau)
  var renderQueued = false;
  var observatoryReady = false;

  // ================================================================== utilities

  function $(id) { return document.getElementById(id); }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        if (key === "text") node.textContent = attrs[key];
        else if (key === "className") node.className = attrs[key];
        else node.setAttribute(key, attrs[key]);
      });
    }
    (children || []).forEach(function (child) { if (child) node.appendChild(child); });
    return node;
  }

  function infoButton(text) {
    return el("button", { type: "button", className: "info", "data-tip": text, "aria-label": "Explication : " + text, text: "i" });
  }

  function labelWithInfo(forId, text, tip) {
    return el("span", { className: "label-wrap" }, [el("label", { for: forId, text: text }), tip ? infoButton(tip) : null]);
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function clamp(value, min, max) { return Math.min(Math.max(value, min), max); }

  function decimalsOf(step) {
    var text = String(step);
    return text.indexOf(".") === -1 ? 0 : text.length - text.indexOf(".") - 1;
  }

  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  function signedEur(value) {
    var rounded = Math.round(value);
    return (rounded > 0 ? "+" : rounded < 0 ? "−" : "") + eur.format(Math.abs(rounded));
  }

  function compactEur(value) {
    var abs = Math.abs(value);
    var sign = value < 0 ? "−" : "";
    if (abs >= 1000) return sign + num0.format(abs / 1000) + " k€";
    return sign + num0.format(abs) + " €";
  }

  function plural(n, one, many) { return n + " " + (n > 1 ? many : one); }

  function durationLabel(wholeYears, months) {
    if (wholeYears === 0) return months + " mois";
    if (months === 0) return plural(wholeYears, "an", "ans");
    return plural(wholeYears, "an", "ans") + " et " + months + " mois";
  }

  function flashCorrected(input, message) {
    input.classList.add("corrected");
    input.title = message;
    clearTimeout(input._flash);
    input._flash = setTimeout(function () {
      input.classList.remove("corrected");
      input.removeAttribute("title");
    }, 1800);
  }

  var toastTimer = null;
  function toast(message) {
    var box = $("toast");
    box.textContent = message;
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.hidden = true; }, 3200);
  }

  /** Champ numérique borné : saisie invalide -> valeur précédente, hors bornes -> ramenée dans [min, max]. */
  function bindNumber(input, opts) {
    input.min = opts.min;
    if (isFinite(opts.max)) input.max = opts.max;
    input.step = opts.step;
    var decimals = decimalsOf(opts.step);
    var scale = opts.scale || 1;

    // Valeur absente (aucun modèle choisi) : le champ reste vide.
    function show() {
      if (document.activeElement === input) return;
      var current = opts.get();
      input.value = current === null || current === undefined ? "" : (current * scale).toFixed(decimals);
    }
    function commit() {
      var text = String(input.value).trim();
      if (!text && opts.allowEmpty && opts.allowEmpty()) { opts.set(null); return; }
      var raw = parseFloat(text.replace(",", "."));
      var stored = opts.get();
      if (!isFinite(raw) && (stored === null || stored === undefined)) { input.value = ""; return; }
      var current = stored * scale;
      var value = isFinite(raw) ? raw : current;
      var bounded = parseFloat(clamp(value, opts.min, opts.max).toFixed(decimals));
      if (!isFinite(raw)) flashCorrected(input, "Saisie invalide : valeur précédente conservée");
      else if (bounded !== raw) {
        flashCorrected(input, isFinite(opts.max) ? "Valeur ramenée entre " + opts.min + " et " + opts.max : "Valeur minimale : " + opts.min);
      }
      input.value = bounded.toFixed(decimals);
      opts.set(bounded / scale);
    }
    input.addEventListener("change", commit);
    input.addEventListener("keydown", function (event) { if (event.key === "Enter") commit(); });
    input._show = show;
    show();
    return input;
  }

  function bindSegmented(container, getValue, setValue) {
    var buttons = Array.prototype.slice.call(container.querySelectorAll("button"));
    function sync() {
      var current = getValue();
      buttons.forEach(function (button) {
        var on = (button.dataset.value || button.dataset.mode) === current;
        button.setAttribute("aria-checked", on ? "true" : "false");
        button.tabIndex = on ? 0 : -1;
      });
    }
    buttons.forEach(function (button, index) {
      button.addEventListener("click", function () {
        setValue(button.dataset.value || button.dataset.mode);
        sync();
      });
      button.addEventListener("keydown", function (event) {
        var delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
          : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
        if (!delta) return;
        event.preventDefault();
        var next = buttons[(index + delta + buttons.length) % buttons.length];
        next.focus();
        next.click();
      });
    });
    container._sync = sync;
    sync();
  }

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () {
      renderQueued = false;
      render();
    });
  }

  function showError(message) {
    var box = $("load-error");
    box.innerHTML = message;
    box.hidden = false;
  }

  // ================================================================== tooltips (i)

  function initTooltips() {
    var tip = $("tooltip");
    var owner = null;

    Array.prototype.forEach.call(document.querySelectorAll(".info"), function (button) {
      if (!button.getAttribute("aria-label")) button.setAttribute("aria-label", "Explication : " + button.dataset.tip);
    });

    function show(button) {
      owner = button;
      tip.textContent = button.dataset.tip;
      tip.hidden = false;
      button.setAttribute("aria-expanded", "true");
      button.setAttribute("aria-describedby", "tooltip");
      var rect = button.getBoundingClientRect();
      var width = tip.offsetWidth, height = tip.offsetHeight;
      var left = clamp(rect.left + rect.width / 2 - width / 2, 8, window.innerWidth - width - 8);
      var top = rect.bottom + 8;
      if (top + height > window.innerHeight - 8) top = rect.top - height - 8;
      tip.style.left = left + "px";
      tip.style.top = Math.max(8, top) + "px";
    }
    function hide() {
      if (owner) {
        owner.removeAttribute("aria-expanded");
        owner.removeAttribute("aria-describedby");
      }
      owner = null;
      tip.hidden = true;
    }
    document.addEventListener("mouseover", function (event) {
      var button = event.target.closest && event.target.closest(".info");
      if (button) show(button);
    });
    document.addEventListener("mouseout", function (event) {
      var button = event.target.closest && event.target.closest(".info");
      if (button && button === owner && document.activeElement !== button) hide();
    });
    document.addEventListener("focusin", function (event) {
      if (event.target.classList && event.target.classList.contains("info")) show(event.target);
    });
    document.addEventListener("focusout", function (event) {
      if (event.target === owner) hide();
    });
    document.addEventListener("click", function (event) {
      var button = event.target.closest && event.target.closest(".info");
      if (button) {
        event.preventDefault();
        if (owner === button && !tip.hidden) hide(); else show(button);
      } else if (owner) {
        hide();
      }
    });
    document.addEventListener("keydown", function (event) { if (event.key === "Escape") hide(); });
    window.addEventListener("scroll", hide, { passive: true });
  }

  // ================================================================== local accounts

  /**
   * Comptes locaux : email + mot de passe, stockés dans le navigateur (localStorage).
   * Le mot de passe n'est jamais conservé : seul un hachage PBKDF2-SHA256 salé l'est.
   */
  var Auth = (function () {
    var USERS_KEY = "declic.users.v1";
    var SESSION_KEY = "declic.session.v1";
    var VEHICLES_PREFIX = "declic.vehicles.v1.";
    var ITERATIONS = 210000;

    function read(key, fallback) {
      try {
        var raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (error) {
        return fallback;
      }
    }
    function write(key, value) { window.localStorage.setItem(key, JSON.stringify(value)); }
    function toBase64(buffer) {
      var bytes = new Uint8Array(buffer), text = "";
      for (var i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
      return btoa(text);
    }
    function fromBase64(text) {
      var raw = atob(text), bytes = new Uint8Array(raw.length);
      for (var i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      return bytes;
    }
    function derive(password, salt, iterations) {
      return crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"])
        .then(function (key) {
          return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: iterations }, key, 256);
        })
        .then(toBase64);
    }
    function normalize(email) { return String(email || "").trim().toLowerCase(); }

    function available() {
      try {
        return !!(window.crypto && window.crypto.subtle && window.localStorage && window.TextEncoder);
      } catch (error) {
        return false;
      }
    }
    function signUp(email, password, profile) {
      email = normalize(email);
      var users = read(USERS_KEY, {});
      if (users[email]) return Promise.reject(new Error("Un compte existe déjà avec cet email : connectez-vous."));
      var salt = crypto.getRandomValues(new Uint8Array(16));
      return derive(password, salt, ITERATIONS).then(function (hash) {
        users[email] = { salt: toBase64(salt), hash: hash, iterations: ITERATIONS, created_at: new Date().toISOString(),
          first_name: profile.firstName, last_name: profile.lastName };
        write(USERS_KEY, users);
        write(SESSION_KEY, email);
        return email;
      });
    }
    function signIn(email, password) {
      email = normalize(email);
      var user = read(USERS_KEY, {})[email];
      var failure = new Error("Email ou mot de passe incorrect.");
      if (!user) {
        // même temps de calcul qu'un vrai essai, pour ne pas révéler quels emails existent
        return derive(password, crypto.getRandomValues(new Uint8Array(16)), ITERATIONS).then(function () { throw failure; });
      }
      return derive(password, fromBase64(user.salt), user.iterations).then(function (hash) {
        if (hash !== user.hash) throw failure;
        write(SESSION_KEY, email);
        return email;
      });
    }
    function signOut() {
      try { window.localStorage.removeItem(SESSION_KEY); } catch (error) { /* stockage indisponible */ }
    }
    function current() {
      var email = read(SESSION_KEY, null);
      return email && read(USERS_KEY, {})[email] ? email : null;
    }
    function profile() {
      var email = current();
      var user = email ? read(USERS_KEY, {})[email] : null;
      return { firstName: (user && user.first_name) || "", lastName: (user && user.last_name) || "" };
    }
    function vehicles() {
      var email = current();
      return email ? read(VEHICLES_PREFIX + email, []) : [];
    }
    function saveVehicles(list) {
      var email = current();
      if (!email) throw new Error("Connectez-vous pour enregistrer un véhicule.");
      write(VEHICLES_PREFIX + email, list);
    }
    return { available: available, signUp: signUp, signIn: signIn, signOut: signOut, current: current, profile: profile,
      vehicles: vehicles, saveVehicles: saveVehicles };
  })();

  var authMode = "login";

  function initAuth() {
    var dialog = $("auth-dialog");
    $("login-open").addEventListener("click", function () { openAuth("login"); });
    $("logout").addEventListener("click", function () {
      Auth.signOut();
      onAuthChange();
      toast("Vous êtes déconnecté.");
    });
    $("auth-close").addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("click", function (event) { if (event.target === dialog) dialog.close(); });
    $("auth-switch").addEventListener("click", function () { setAuthMode(authMode === "login" ? "signup" : "login"); });
    $("auth-form").addEventListener("submit", function (event) {
      event.preventDefault();
      submitAuth();
    });
    refreshAccount();
  }

  function openAuth(mode) {
    setAuthMode(mode || "login");
    $("auth-password").value = "";
    $("auth-error").hidden = true;
    $("auth-dialog").showModal();
    $("auth-email").focus();
  }

  function setAuthMode(mode) {
    authMode = mode;
    var signup = mode === "signup";
    $("auth-title").textContent = signup ? "Créer un compte" : "Se connecter";
    $("auth-submit").textContent = signup ? "Créer mon compte" : "Se connecter";
    $("auth-switch-text").textContent = signup ? "Déjà un compte ?" : "Pas encore de compte ?";
    $("auth-switch").textContent = signup ? "Se connecter" : "Créer un compte";
    $("auth-password").setAttribute("autocomplete", signup ? "new-password" : "current-password");
    $("auth-hint").hidden = !signup;
    $("auth-names").hidden = !signup;
    $("auth-error").hidden = true;
  }

  function submitAuth() {
    var email = $("auth-email").value.trim();
    var password = $("auth-password").value;
    var firstName = $("auth-first").value.trim();
    var lastName = $("auth-last").value.trim();
    var error = $("auth-error");
    function fail(message) {
      error.textContent = message;
      error.hidden = false;
    }
    if (authMode === "signup" && (!firstName || !lastName)) return fail("Indiquez votre prénom et votre nom.");
    if (!Auth.available()) return fail("Votre navigateur ne permet pas la connexion ici (ouvrez le site en https ou via « make serve »).");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Saisissez une adresse email valide.");
    if (password.length < 8) return fail("Le mot de passe doit faire au moins 8 caractères.");
    var button = $("auth-submit");
    button.disabled = true;
    var label = button.textContent;
    button.textContent = "Un instant…";
    var profile = { firstName: firstName.slice(0, 40), lastName: lastName.slice(0, 40) };
    var action = authMode === "signup" ? Auth.signUp(email, password, profile) : Auth.signIn(email, password);
    action
      .then(function () {
        $("auth-dialog").close();
        onAuthChange();
        toast(authMode === "signup" ? "Compte créé : vous pouvez enregistrer vos véhicules." : "Vous êtes connecté.");
      })
      .catch(function (err) {
        fail(err && err.name === "QuotaExceededError" ? "Le stockage du navigateur est plein ou bloqué." : err.message);
      })
      .then(function () {
        button.disabled = false;
        button.textContent = label;
      });
  }

  function refreshAccount() {
    var email = Auth.current();
    $("login-open").hidden = !!email;
    $("account-user").hidden = !email;
    $("login-intro").hidden = !!email;
    $("account-email").textContent = email || "";
    $("account-email").title = email || "";
    var profile = email ? Auth.profile() : {};
    var first = email ? profile.firstName : "";
    var fullName = email ? [profile.firstName, profile.lastName].filter(Boolean).join(" ") : "";
    $("account-name").textContent = fullName || email || "";
    $("account-avatar").textContent = (fullName || email || "?").charAt(0).toUpperCase();
    greetingText = "Quels véhicules comparons-nous aujourd'hui" + (first ? ", " + first : "") + "\u00a0?";
    updateHeaderTitle();
  }

  // Header title: the greeting on « Comparer » (revealed word by word), else the page name.
  var greetingText = "Quels véhicules comparons-nous aujourd'hui\u00a0?";
  var activeView = null;
  var headerText = null;

  function updateHeaderTitle() {
    if (!activeView) return;
    var isGreeting = activeView === "comparer";
    var text = isGreeting ? greetingText : VIEW_TITLES[activeView];
    if (text === headerText) return;
    headerText = text;
    var el = $("page-name");
    el.textContent = "";
    el.classList.toggle("is-greeting", isGreeting);
    if (!isGreeting) { el.textContent = text; return; }
    el.setAttribute("aria-label", text);
    text.split(" ").forEach(function (word, i) {
      if (i) el.appendChild(document.createTextNode(" "));
      var span = document.createElement("span");
      span.className = "word";
      span.setAttribute("aria-hidden", "true");
      span.style.setProperty("--i", i);
      span.textContent = word;
      el.appendChild(span);
    });
  }

  function onAuthChange() {
    refreshAccount();
    if (!state) return;
    ["A", "B"].forEach(function (side) {
      var v = state.vehicles[side];
      if (v.mode === "catalog" && v.catalogId && !byId[v.catalogId] && !findSaved(v.catalogId)) clearSide(side);
      buildVehicleBody(side);
    });
    scheduleRender();
  }

  // ================================================================== saved vehicles

  function savedFor(side) {
    var v = state.vehicles[side];
    return Auth.vehicles().filter(function (record) { return v.powertrains.indexOf(record.spec.powertrain) !== -1; });
  }

  function findSaved(id) {
    var list = Auth.vehicles();
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function saveCustomVehicle(side) {
    var v = state.vehicles[side];
    var nameInput = $("name-" + side);
    var name = v.custom.name.trim();
    if (!name) {
      flashCorrected(nameInput, "Donnez un nom à votre véhicule");
      nameInput.focus();
      toast("Donnez d'abord un nom à votre véhicule pour le retrouver.");
      return;
    }
    if (!isReady(side)) {
      flashCorrected($("price-" + side), "Indiquez le prix d'achat");
      $("price-" + side).focus();
      toast("Indiquez d'abord le prix d'achat de votre véhicule.");
      return;
    }
    var spec = specOf(side);
    var list = Auth.vehicles();
    var existing = null;
    list.forEach(function (record) {
      if (v.custom.editingId ? record.id === v.custom.editingId
        : record.name.toLowerCase() === name.toLowerCase() && v.powertrains.indexOf(record.spec.powertrain) !== -1) existing = record;
    });
    var id = existing ? existing.id : "USER-" + Date.now().toString(36).toUpperCase();
    var record = {
      id: id,
      name: name,
      spec: Object.assign({}, spec, { vehicle_id: id, label: name }),
      based_on: v.resolved.source_label,
      saved_at: new Date().toISOString()
    };
    if (existing) list[list.indexOf(existing)] = record; else list.push(record);
    try {
      Auth.saveVehicles(list);
    } catch (error) {
      toast("Enregistrement impossible : " + error.message);
      return;
    }
    v.mode = "catalog";
    v.custom.editingId = null;
    v.catalogId = id;
    v.price = spec.purchase_price_eur;
    v.overrides = {};
    v.query = "";
    resolveSide(side);
    document.querySelector('.vehicle-card[data-side="' + side + '"] .segmented')._sync();
    buildVehicleBody(side);
    scheduleRender();
    toast("« " + name + " » " + (existing ? "mis à jour" : "enregistré") + " dans « Mes véhicules ».");
  }

  // Ouvre un véhicule enregistré dans la fiche personnalisée, avec toutes ses valeurs, pour le modifier.
  var EDITABLE_KEYS = ["eco_bonus_eur", "co2_malus_eur", "wltp_consumption", "real_world_factor", "battery_capacity_kwh",
    "battery_replacement_cost_eur", "battery_warranty_years", "battery_warranty_km", "annual_base_maintenance_eur",
    "brand_maintenance_multiplier", "residual_value_5y_pct"];

  function editSavedVehicle(side, id) {
    var record = findSaved(id);
    if (!record) return;
    var v = state.vehicles[side];
    var spec = record.spec;
    v.mode = "custom";
    v.custom = {
      name: record.name, brand: DATA.brands.indexOf(spec.brand) !== -1 ? spec.brand : "", segment: spec.segment,
      powertrain: spec.powertrain, refId: null, editingId: id
    };
    v.price = spec.purchase_price_eur;
    v.overrides = {};
    resolveSide(side);
    EDITABLE_KEYS.forEach(function (key) {
      if (spec[key] !== undefined && Math.abs(spec[key] - v.resolved.spec[key]) > 1e-6) v.overrides[key] = spec[key];
    });
    document.querySelector('.vehicle-card[data-side="' + side + '"] .segmented')._sync();
    buildVehicleBody(side);
    scheduleRender();
    $("name-" + side).focus();
  }

  function deleteSavedVehicle(side, id) {
    var record = findSaved(id);
    if (!record) return;
    try {
      Auth.saveVehicles(Auth.vehicles().filter(function (r) { return r.id !== id; }));
    } catch (error) {
      toast("Suppression impossible : " + error.message);
      return;
    }
    ["A", "B"].forEach(function (s) {
      if (state.vehicles[s].catalogId === id) {
        clearSide(s);
        buildVehicleBody(s);
      }
    });
    scheduleRender();
    toast("« " + record.name + " » supprimé de vos véhicules.");
  }

  // ================================================================== data loading

  // « ?v=… » de app.js (remplacé à chaque déploiement) : force le rechargement des données après une mise à jour.
  var ASSET_VERSION = (function () {
    var script = document.querySelector('script[src*="app.js"]');
    var match = script && /[?&]v=([^&]+)/.exec(script.getAttribute("src"));
    return match ? "?v=" + match[1] : "";
  })();

  function fetchJson(name) {
    return fetch(CFG.dataPath + name + ASSET_VERSION).then(function (response) {
      if (!response.ok) throw new Error(name + " : HTTP " + response.status);
      return response.json();
    });
  }

  // Bouton « OK, voir le graphique » : descend au verdict (titre + graphique).
  function initGoButton() {
    $("go-verdict").addEventListener("click", function () {
      var target = $("step-verdict");
      var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      var header = document.querySelector(".site-header");
      var top = target.getBoundingClientRect().top + window.pageYOffset - (header ? header.offsetHeight : 0) - 16;
      window.scrollTo({ top: Math.max(0, top), behavior: reduce ? "auto" : "smooth" });
      target.setAttribute("tabindex", "-1");
      target.focus({ preventScroll: true });
    });
  }

  function boot() {
    initMenu();
    initGoButton();
    initTooltips();
    initAuth();
    Promise.all([fetchJson("catalog_and_benchmarks.json"), fetchJson("simulation_params.json")])
      .then(function (payloads) {
        var catalog = payloads[0], params = payloads[1];
        DATA = {
          vehicles: catalog.vehicles,
          benchmarks: catalog.benchmarks,
          brands: catalog.brands,
          baseParams: params,
          ui: params.ui
        };
        DATA.vehicles.forEach(function (v) { byId[v.vehicle_id] = v; });
        initState();
        initControls();
        initVehicleCards();
        initCharts();
        initMethodology();
        render();
        if (currentView() === "observatoire") initObservatory();
      })
      .catch(function (error) {
        var hint = location.protocol === "file:"
          ? "Ouvrez le site via un serveur local : <code>make serve</code> (ou <code>python -m http.server -d web</code>) puis <code>http://localhost:8000</code>."
          : "Vérifiez que <code>make build</code> a bien généré <code>web/assets/data/</code>.";
        showError("<strong>Les données n'ont pas pu être chargées.</strong> " + hint +
          " <span class=\"muted\">(" + escapeHtml(error.message) + ")</span>");
      });
  }

  // ================================================================== state

  function cloneParams(base) { return JSON.parse(JSON.stringify(base)); }

  function stripUi(params) {
    var copy = {};
    Object.keys(params).forEach(function (k) { if (k !== "ui") copy[k] = params[k]; });
    return copy;
  }

  function initState() {
    var ui = DATA.ui;
    state = {
      annualKm: ui.annual_km.default,
      chartYears: ui.chart_years.default,
      trip: "MIXTE",
      homeShare: 80,
      dcShare: 50,
      homeTariff: "OFF_PEAK",
      soh: ui.soh_threshold.default,
      batteryRule: "WEAR",
      batteryAge: ui.battery_max_age_years.default,
      costMode: "CASH_FLOW",
      costBasis: "CASH",
      params: cloneParams(stripUi(DATA.baseParams)),
      vehicles: {
        A: newSide("A", ["EV"]),
        B: newSide("B", ["ESSENCE", "DIESEL"])
      }
    };
    resolveSide("A");
    resolveSide("B");
  }

  // Au départ, aucun modèle choisi : prix et détails restent vides tant que l'utilisateur n'a rien sélectionné.
  function newSide(side, powertrains) {
    return {
      side: side,
      powertrains: powertrains,
      mode: "catalog",
      catalogId: null,
      price: null,
      custom: { name: "", brand: "", segment: "", powertrain: powertrains[0], refId: null, editingId: null },
      overrides: {},
      resolved: null,
      query: ""
    };
  }

  function clearSide(side) {
    var v = state.vehicles[side];
    v.catalogId = null;
    v.price = null;
    v.overrides = {};
    v.query = "";
    resolveSide(side);
  }

  // Une voiture est prête quand un modèle est choisi (ou une fiche personnalisée remplie) et qu'elle a un prix.
  function isReady(side) {
    var v = state.vehicles[side];
    return !!v.resolved && v.price !== null && v.price > 0;
  }

  function resolveSide(side) {
    var v = state.vehicles[side];
    var request;
    if (v.mode === "catalog") {
      var saved = findSaved(v.catalogId);
      if (saved) {
        v.resolved = { spec: Object.assign({}, saved.spec, { purchase_price_eur: v.price }), fallback_level: 0, source_label: "Mon véhicule enregistré" };
        return;
      }
      if (!v.catalogId || !byId[v.catalogId]) {
        v.catalogId = null;
        v.price = null;
        v.resolved = null;
        return;
      }
      var record = byId[v.catalogId];
      request = {
        powertrain: record.powertrain, segment: record.segment, brand: record.brand, name: null,
        purchase_price_eur: v.price, catalog_vehicle_id: record.vehicle_id
      };
    } else {
      if (!v.custom.segment) { v.resolved = null; return; } // catégorie pas encore choisie : rien à estimer
      request = {
        powertrain: v.custom.powertrain, segment: v.custom.segment, brand: v.custom.brand || null,
        name: v.custom.name.trim() || null, purchase_price_eur: v.price === null ? 0 : v.price,
        catalog_vehicle_id: v.custom.refId && byId[v.custom.refId] ? v.custom.refId : null
      };
    }
    v.resolved = TCO.resolveVehicle(request, DATA.vehicles, DATA.benchmarks, state.params);
  }

  function specOf(side) {
    var v = state.vehicles[side];
    if (!v.resolved) return null;
    var spec = Object.assign({}, v.resolved.spec, v.overrides);
    spec.purchase_price_eur = v.price;
    if (v.price !== null && spec.eco_bonus_eur > spec.purchase_price_eur) spec.eco_bonus_eur = spec.purchase_price_eur;
    return spec;
  }

  function scenario() {
    var horizon = state.chartYears;
    var home = state.homeShare / 100;
    var outside = 1 - home;
    var dc = outside * (state.dcShare / 100);
    return {
      annual_km: state.annualKm,
      horizon_years: horizon,
      trip_profile: state.trip,
      home_share: home,
      public_ac_share: outside - dc,
      fast_dc_share: dc,
      home_tariff: state.homeTariff,
      soh_threshold: state.soh,
      battery_rule: state.batteryRule,
      battery_max_age_years: state.batteryAge,
      cost_mode: state.costMode,
      cost_basis: state.costBasis
    };
  }

  // ================================================================== pages + menu rond

  var VIEWS = ["comparer", "annees", "observatoire", "methodologie"];
  var VIEW_TITLES = { comparer: "Comparer", annees: "Année par année", observatoire: "Observatoire", methodologie: "Méthodologie" };
  var VIEW_ALIASES = { simulateur: "comparer", "": "comparer" }; // anciens liens

  function currentView() {
    var hash = location.hash.replace("#", "");
    if (VIEW_ALIASES[hash] !== undefined) return VIEW_ALIASES[hash];
    return VIEWS.indexOf(hash) === -1 ? "comparer" : hash;
  }

  function menuOpen() { return !$("site-menu").hidden; }

  function setMenu(open, restoreFocus) {
    var button = $("menu-button");
    $("site-menu").hidden = !open;
    $("menu-backdrop").hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "Fermer le menu" : "Ouvrir le menu");
    if (open) {
      var first = document.querySelector('.menu-link[aria-current="page"]') || document.querySelector(".menu-link");
      if (first) first.focus();
    } else if (restoreFocus) {
      button.focus();
    }
  }

  function initMenu() {
    $("menu-button").addEventListener("click", function () { setMenu(!menuOpen(), true); });
    $("menu-backdrop").addEventListener("click", function () { setMenu(false, false); });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && menuOpen()) { event.preventDefault(); setMenu(false, true); }
    });
    // Le focus ne sort pas du menu au clavier tant qu'il est ouvert (Tab boucle).
    $("site-menu").addEventListener("keydown", function (event) {
      if (event.key !== "Tab") return;
      var items = Array.prototype.filter.call($("site-menu").querySelectorAll("a, button"), function (n) { return n.offsetParent !== null; });
      items.push($("menu-button"));
      var index = items.indexOf(document.activeElement);
      var next = event.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : (index + 1) % items.length;
      event.preventDefault();
      items[next].focus();
    });
    Array.prototype.forEach.call(document.querySelectorAll(".menu-link"), function (link) {
      link.addEventListener("click", function () { setMenu(false, false); });
    });
    $("login-open").addEventListener("click", function () { setMenu(false, false); });
    $("logout").addEventListener("click", function () { setMenu(false, false); });
    window.addEventListener("hashchange", function () { showView(currentView()); });
    showView(currentView(), true);
  }

  function showView(name, initial) {
    VIEWS.forEach(function (view) { $("view-" + view).hidden = view !== name; });
    Array.prototype.forEach.call(document.querySelectorAll(".menu-link"), function (link) {
      if (link.dataset.view === name) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    activeView = name;
    $("page-name").removeAttribute("aria-label");
    updateHeaderTitle();
    document.title = (name === "comparer" ? "" : VIEW_TITLES[name] + " — ") + "Déclic Électrique — électrique ou thermique, le vrai coût";
    if (!initial) window.scrollTo(0, 0);
    if (name === "observatoire" && DATA) initObservatory();
    if (name === "comparer" && charts.tco) {
      charts.tco.resize();
      charts.breakdown.resize();
      if (charts.battery) charts.battery.resize();
    }
  }

  // ================================================================== global controls

  function initControls() {
    var ui = DATA.ui;

    var kmRange = $("annual-km");
    kmRange.min = ui.annual_km.min;
    kmRange.max = ui.annual_km.max;
    kmRange.step = ui.annual_km.step;
    kmRange.value = state.annualKm;
    var kmNum = bindNumber($("annual-km-num"), {
      min: ui.annual_km.min, max: ui.annual_km.max, step: 1,
      get: function () { return state.annualKm; },
      set: function (v) { state.annualKm = Math.round(v); kmRange.value = state.annualKm; scheduleRender(); }
    });
    kmRange.addEventListener("input", function () {
      state.annualKm = parseInt(kmRange.value, 10);
      kmNum.value = state.annualKm;
      scheduleRender();
    });


    var chartYears = $("chart-years");
    chartYears.min = ui.chart_years.min;
    chartYears.max = ui.chart_years.max;
    chartYears.step = 1;
    chartYears.value = state.chartYears;
    chartYears.addEventListener("input", function () { state.chartYears = parseInt(chartYears.value, 10); scheduleRender(); });

    bindSegmented($("trip-profile"), function () { return state.trip; }, function (v) { state.trip = v; scheduleRender(); });

    var home = $("home-share");
    home.value = state.homeShare;
    home.addEventListener("input", function () { state.homeShare = parseInt(home.value, 10); scheduleRender(); });
    var dc = $("dc-share");
    dc.value = state.dcShare;
    dc.addEventListener("input", function () { state.dcShare = parseInt(dc.value, 10); scheduleRender(); });
    bindSegmented($("home-tariff"), function () { return state.homeTariff; }, function (v) { state.homeTariff = v; scheduleRender(); });

    bindNumber($("battery-cost"), {
      min: 1000, max: 60000, step: 10,
      get: function () { var spec = specOf("A"); return spec ? spec.battery_replacement_cost_eur : null; },
      set: function (v) { setOverride("A", "battery_replacement_cost_eur", v); }
    });
    var soh = $("soh-threshold");
    soh.min = ui.soh_threshold.min;
    soh.max = ui.soh_threshold.max;
    soh.value = state.soh;
    soh.addEventListener("input", function () { state.soh = parseInt(soh.value, 10); scheduleRender(); });

    var batteryAge = $("battery-age");
    batteryAge.min = ui.battery_max_age_years.min;
    batteryAge.max = ui.battery_max_age_years.max;
    batteryAge.value = state.batteryAge;
    batteryAge.addEventListener("input", function () { state.batteryAge = parseInt(batteryAge.value, 10); scheduleRender(); });
    function syncBatteryFields() {
      $("soh-field").hidden = state.batteryRule === "AGE";
      $("battery-age-field").hidden = state.batteryRule === "WEAR";
    }
    bindSegmented($("battery-rule"), function () { return state.batteryRule; }, function (v) {
      state.batteryRule = v;
      syncBatteryFields();
      scheduleRender();
    });
    syncBatteryFields();

    bindSegmented($("cost-mode"), function () { return state.costMode; }, function (v) { state.costMode = v; scheduleRender(); });
    bindSegmented($("cost-basis"), function () { return state.costBasis; }, function (v) { state.costBasis = v; scheduleRender(); });

    initEnergyFields();
    $("export-csv").addEventListener("click", exportCsv);
  }

  var ENERGY_FIELDS = [
    { label: "Maison, heures creuses (€/kWh)", path: ["tariffs", "electricity_eur_per_kwh", "home_off_peak"], min: 0.05, max: 1.5, step: 0.01 },
    { label: "Maison, tarif base (€/kWh)", path: ["tariffs", "electricity_eur_per_kwh", "home_base"], min: 0.05, max: 1.5, step: 0.01 },
    { label: "Borne publique (€/kWh)", path: ["tariffs", "electricity_eur_per_kwh", "public_ac"], min: 0.05, max: 1.5, step: 0.01 },
    { label: "Borne rapide (€/kWh)", path: ["tariffs", "electricity_eur_per_kwh", "fast_dc"], min: 0.05, max: 1.5, step: 0.01 },
    { label: "Essence SP95 (€/L)", path: ["tariffs", "fuel_eur_per_liter", "ESSENCE"], min: 0.8, max: 3.5, step: 0.01 },
    { label: "Gazole (€/L)", path: ["tariffs", "fuel_eur_per_liter", "DIESEL"], min: 0.8, max: 3.5, step: 0.01 },
    { label: "Hausse des prix de l'énergie (%/an)", path: ["tariffs", "inflation", "energy"], min: -2, max: 10, step: 0.1, scale: 100,
      tip: "De combien les prix de l'électricité et du carburant augmentent chaque année, en moyenne." },
    { label: "Hausse des prix de l'entretien (%/an)", path: ["tariffs", "inflation", "maintenance"], min: -2, max: 10, step: 0.1, scale: 100,
      tip: "De combien les prix des garages augmentent chaque année, en moyenne." }
  ];

  function getPath(obj, path) { return path.reduce(function (o, k) { return o[k]; }, obj); }
  function setPath(obj, path, value) { getPath(obj, path.slice(0, -1))[path[path.length - 1]] = value; }

  function initEnergyFields() {
    var grid = $("energy-fields");
    ENERGY_FIELDS.forEach(function (field, index) {
      var id = "energy-" + index;
      var input = el("input", { type: "number", id: id, inputmode: "decimal" });
      grid.appendChild(el("div", { className: "field" }, [labelWithInfo(id, field.label, field.tip), input]));
      bindNumber(input, {
        min: field.min, max: field.max, step: field.step, scale: field.scale,
        get: function () { return getPath(state.params, field.path); },
        set: function (v) { setPath(state.params, field.path, v); scheduleRender(); }
      });
    });
    $("reset-energy").addEventListener("click", function () {
      state.params = cloneParams(stripUi(DATA.baseParams));
      ENERGY_FIELDS.forEach(function (field, index) { $("energy-" + index)._show(); });
      resolveSide("A");
      resolveSide("B");
      scheduleRender();
    });
  }

  // ================================================================== vehicle cards

  var SEGMENT_SINGULAR = { Citadine: "citadine", Compacte: "compacte", Berline: "berline", SUV_Familial: "SUV familial" };
  var POWERTRAIN_ADJ = { EV: "électrique", ESSENCE: "essence", DIESEL: "diesel" };
  // Repères publics vérifiés (voir la page Méthodologie) : une phrase simple par motorisation.
  var MAINTENANCE_SOURCES = {
    EV: "Repère : environ 350 € par an pour une électrique en France, près de 40 % de moins qu'une thermique (étude Roole, 2026).",
    ESSENCE: "Repère : 440 à 540 € par an pour une citadine essence, constatés en garage, courroie et embrayage compris (baromètre idGarages 2025).",
    DIESEL: "Repère : 540 à 615 € par an pour une compacte ou un SUV diesel, constatés en garage, courroie et embrayage compris (baromètre idGarages 2025)."
  };

  var LEVEL_NAME = { 2: "BRAND_SEGMENT", 3: "SEGMENT", 4: "MARKET" };

  // Véhicule personnalisé : d'où viennent les valeurs moyennes (marque + catégorie choisies), en une phrase.
  function customBasis(side) {
    var v = state.vehicles[side];
    if (v.mode !== "custom" || !v.resolved || v.resolved.fallback_level < 2) return null;
    var spec = v.resolved.spec;
    var level = LEVEL_NAME[v.resolved.fallback_level];
    var bench = DATA.benchmarks.filter(function (b) {
      return b.level === level && b.powertrain === spec.powertrain &&
        (level !== "BRAND_SEGMENT" || b.brand === v.custom.brand) && (level === "MARKET" || b.segment === spec.segment);
    })[0];
    var description = v.resolved.source_label.replace(/^Estimation : /, "");
    var text = "C'est la " + description + (bench ? " (" + plural(bench.n_models, "modèle", "modèles") + ")" : "");
    if (v.custom.brand && level !== "BRAND_SEGMENT") {
      text += ". Pas de " + SEGMENT_SINGULAR[v.custom.segment] + " " + POWERTRAIN_ADJ[spec.powertrain] + " " + v.custom.brand +
        " dans le catalogue : moyenne toutes marques, prix d'entretien " + v.custom.brand + " appliqué";
    }
    return text + ".";
  }

  // Explication très simple du coût d'entretien courant affiché sous chaque voiture.
  function maintenanceTip(side, spec) {
    var v = state.vehicles[side];
    if ("annual_base_maintenance_eur" in v.overrides) {
      return "Vous avez saisi ce montant vous-même dans « Modifier les détails ».";
    }
    var pt = spec.powertrain;
    var table = state.params.rules.base_maintenance_eur[pt] || {};
    var reference = table[spec.segment];
    var base = spec.annual_base_maintenance_eur;
    var parts = [];
    var basis = customBasis(side);
    if (basis) {
      parts.push("Pourquoi ce prix ? " + basis + " Entretien de base : " + eur.format(Math.round(base)) + " par an (révisions, vidange, filtres, main-d'œuvre).");
    } else if (reference !== undefined && Math.abs(reference - base) < 0.5) {
      parts.push("Pourquoi ce prix ? C'est notre moyenne pour une " + SEGMENT_SINGULAR[spec.segment] + " " + POWERTRAIN_ADJ[pt] +
        " : " + eur.format(Math.round(base)) + " par an (révisions, vidange, filtres, main-d'œuvre).");
    } else {
      parts.push("Pourquoi ce prix ? C'est une moyenne estimée à partir de voitures proches : " + eur.format(Math.round(base)) + " par an.");
    }
    var mu = spec.brand_maintenance_multiplier;
    if (Math.abs(mu - 1) >= 0.005) {
      var pct = Math.round(Math.abs(mu - 1) * 100);
      var why = mu >= 1.2 ? "marque premium : pièces et main-d'œuvre plus chères"
        : mu > 1 ? "un peu plus chère à entretenir que la moyenne"
        : "réputée économique à entretenir";
      parts.push(spec.brand + " : " + (mu > 1 ? "+" : "−") + pct + " % (" + why + ").");
    } else if (basis && v.custom.brand) {
      parts.push(v.custom.brand + " : prix d'entretien dans la moyenne des marques.");
    }
    parts.push("Ce coût augmente un peu chaque année avec l'âge. Pneus, freins et grosses pièces sont comptés à part.");
    parts.push(MAINTENANCE_SOURCES[pt]);
    return parts.join(" ");
  }

  function advancedFields(side) {
    var isEv = side === "A";
    var fields = [];
    if (isEv) {
      fields.push({ key: "eco_bonus_eur", label: "Aide de l'État (€)", min: 0, max: 10000, step: 50,
        tip: "Prime déduite du prix d'achat. Montant indicatif : il dépend de vos revenus." });
      fields.push({ key: "wltp_consumption", label: "Consommation (kWh/100 km)", min: 10, max: 30, step: 0.1, tip: "Chiffre officiel annoncé par le constructeur." });
    } else {
      fields.push({ key: "co2_malus_eur", label: "Malus écologique (€)", min: 0, max: 70000, step: 10,
        tip: "Taxe payée à l'achat par les voitures qui rejettent beaucoup de CO₂." });
      fields.push({ key: "wltp_consumption", label: "Consommation (L/100 km)", min: 3, max: 12, step: 0.1, tip: "Chiffre officiel annoncé par le constructeur." });
    }
    // Montant affiché = coût de la catégorie × coefficient de la marque : c'est le chiffre de la ligne « Entretien courant ».
    fields.push({ key: "annual_base_maintenance_eur", label: "Entretien courant (€/an)", min: 50, max: 5000, step: 10, withBrand: true,
      tip: "Révisions, vidanges, filtres… prix de la marque compris. Les grosses réparations (pneus, freins, embrayage…) sont ajoutées à part." });
    if (isEv) {
      fields.push({ key: "battery_capacity_kwh", label: "Taille de la batterie (kWh)", min: 15, max: 120, step: 0.1,
        tip: "Plus la batterie est grande, plus la voiture va loin avec une charge." });
    }
    // Dernier et sur toute la largeur : son intitulé tient ainsi sur une ligne.
    fields.push({ key: "residual_value_5y_pct", label: "Valeur à la revente après 5 ans (%)", min: 0, max: Infinity, step: 1, scale: 100, wide: true,
      tip: "Ce que vaut encore la voiture après 5 ans, en % du prix payé. Plus de 100 % si elle se revend plus cher qu'achetée. " +
        "Le même rythme continue ensuite : 110 % à 5 ans donne environ 121 % à 10 ans." });
    return fields;
  }

  // Consommation saisie par l'utilisateur : prise telle quelle (plus d'écart « conduite réelle »),
  // seul le type de trajets l'ajuste encore. Revenir au chiffre d'origine rétablit l'écart.
  function setConsumption(side, value) {
    var v = state.vehicles[side];
    if (!v.resolved) return;
    if (Math.abs(v.resolved.spec.wltp_consumption - value) < 1e-6) {
      delete v.overrides.wltp_consumption;
      delete v.overrides.real_world_factor;
    } else {
      v.overrides.wltp_consumption = value;
      v.overrides.real_world_factor = 1;
    }
    refreshVehicleMeta(side);
    scheduleRender();
  }

  var CONSUMPTION_OWN = " Vous pouvez mettre votre propre chiffre : il sera pris tel quel, seul le type de trajets l'ajuste.";
  var CONSUMPTION_END = " (C'est un chiffre officiel : en vrai, on consomme souvent un peu plus ou un peu moins selon la conduite et la météo.)" +
    CONSUMPTION_OWN;

  // Bulle (i) de la consommation : dit d'où vient le chiffre affiché.
  function consumptionTip(side) {
    var v = state.vehicles[side];
    if ("wltp_consumption" in v.overrides) return "Chiffre saisi par vous, pris tel quel (seul le type de trajets l'ajuste). Effacez-le pour revenir au chiffre d'origine.";
    if (v.resolved && v.resolved.fallback_level === 0) return "Consommation enregistrée avec votre véhicule.";
    var basis = customBasis(side);
    if (basis) {
      return basis + " Elle est calculée sur leurs chiffres officiels : en vrai, on consomme souvent un peu plus ou un peu moins." + CONSUMPTION_OWN;
    }
    var known = byId[v.mode === "catalog" ? v.catalogId : v.custom.refId];
    if (known && known.dataset === "open_ev_data") {
      return "Calculée à partir de la batterie et de l'autonomie officielles du modèle (Open EV Data)." + CONSUMPTION_END;
    }
    return "Chiffre officiel annoncé par le constructeur (homologation WLTP)." + CONSUMPTION_END;
  }

  function setOverride(side, key, value) {
    var v = state.vehicles[side];
    if (!v.resolved) return;
    if (Math.abs(v.resolved.spec[key] - value) < 1e-6) delete v.overrides[key];
    else v.overrides[key] = value;
    refreshVehicleMeta(side);
    scheduleRender();
  }

  function initVehicleCards() {
    ["A", "B"].forEach(function (side) {
      var card = document.querySelector('.vehicle-card[data-side="' + side + '"]');
      var v = state.vehicles[side];
      bindSegmented(card.querySelector(".segmented"), function () { return v.mode; }, function (mode) {
        if (mode === v.mode) return;
        if (mode === "custom") {
          var current = specOf(side);
          if (current) {
            v.custom.segment = current.segment;
            v.custom.brand = DATA.brands.indexOf(current.brand) !== -1 ? current.brand : "";
            if (side === "B") v.custom.powertrain = current.powertrain;
          }
        } else {
          var saved = findSaved(v.catalogId);
          v.price = saved ? saved.spec.purchase_price_eur : byId[v.catalogId] ? byId[v.catalogId].purchase_price_eur : null;
        }
        v.mode = mode;
        v.custom.editingId = null;
        v.overrides = {};
        resolveSide(side);
        buildVehicleBody(side);
        scheduleRender();
      });
      buildVehicleBody(side);
    });
  }

  function buildVehicleBody(side) {
    var v = state.vehicles[side];
    var body = document.querySelector('.vehicle-card[data-side="' + side + '"] .vehicle-body');
    body.innerHTML = "";
    if (v.mode === "catalog") buildCatalogPicker(side, body);
    else buildCustomForm(side, body);

    var priceId = "price-" + side;
    var priceInput = el("input", { type: "number", id: priceId, inputmode: "numeric" });
    body.appendChild(el("div", { className: "field" }, [
      el("div", { className: "field-row" }, [
        labelWithInfo(priceId, "Prix d'achat", "Prix affiché chez le vendeur, avant aide de l'État. Modifiez-le si vous avez obtenu une remise."),
        el("span", { className: "input-unit" }, [priceInput, el("span", { text: "€" })])
      ])
    ]));
    var bounds = DATA.ui.bounds.purchase_price_eur;
    priceInput.placeholder = v.mode === "custom" ? "ex. 30000" : "";
    bindNumber(priceInput, {
      min: bounds[0], max: bounds[1], step: 10,
      allowEmpty: function () { return v.mode === "custom"; },
      get: function () { return v.price; },
      set: function (value) { v.price = value; resolveSide(side); refreshVehicleMeta(side); scheduleRender(); }
    });

    body.appendChild(el("p", { className: "badge", id: "badge-" + side }));
    body.appendChild(el("p", { className: "maintenance-line", id: "maint-" + side }));

    var grid = el("div", { className: "grid-2" });
    advancedFields(side).forEach(function (field) {
      var id = "adv-" + side + "-" + field.key;
      var input = el("input", { type: "number", id: id, inputmode: "decimal" });
      grid.appendChild(el("div", { className: field.wide ? "field wide" : "field" }, [labelWithInfo(id, field.label, field.tip), input]));
      bindNumber(input, {
        min: field.min, max: field.max, step: field.step, scale: field.scale,
        allowEmpty: function () { return field.key === "wltp_consumption" && "wltp_consumption" in v.overrides; },
        get: function () {
          var spec = specOf(side);
          if (!spec) return null;
          return field.withBrand ? spec[field.key] * spec.brand_maintenance_multiplier : spec[field.key];
        },
        set: function (value) {
          var spec = specOf(side);
          if (!spec) return;
          if (field.key === "wltp_consumption") { setConsumption(side, value === null ? v.resolved.spec.wltp_consumption : value); return; }
          if (value === null) return;
          setOverride(side, field.key, field.withBrand ? value / spec.brand_maintenance_multiplier : value);
        }
      });
    });
    body.appendChild(el("details", { className: "advanced" }, [el("summary", { text: "Modifier les détails" }), grid]));

    if (v.mode === "custom") body.appendChild(buildSaveRow(side));
    else if (findSaved(v.catalogId)) {
      var edit = el("button", { type: "button", className: "link-button", id: "edit-" + side, text: "Modifier ce véhicule" });
      edit.addEventListener("click", function () { editSavedVehicle(side, v.catalogId); });
      var remove = el("button", { type: "button", className: "link-button danger-link", text: "Supprimer de mes véhicules" });
      remove.addEventListener("click", function () { deleteSavedVehicle(side, v.catalogId); });
      body.appendChild(el("div", { className: "saved-actions" }, [edit, remove]));
    }
    refreshVehicleMeta(side);
  }

  function buildSaveRow(side) {
    var row = el("div", { className: "save-row" });
    if (Auth.current()) {
      var save = el("button", { type: "button", className: "button", id: "save-" + side,
        text: state.vehicles[side].custom.editingId ? "Enregistrer les modifications" : "Enregistrer ce véhicule" });
      save.addEventListener("click", function () { saveCustomVehicle(side); });
      row.appendChild(save);
      row.appendChild(el("p", { className: "save-hint", text: "Il apparaîtra dans « Mes véhicules », en haut de la liste des modèles." }));
    } else {
      var login = el("button", { type: "button", className: "button", id: "save-" + side, text: "Se connecter pour enregistrer ce véhicule" });
      login.addEventListener("click", function () { openAuth("login"); });
      row.appendChild(login);
    }
    return row;
  }

  var SEGMENT_ICON = {
    Citadine: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16v-3.5L6.5 9h8.2l2.3 3.5H20v3.5z"/><circle cx="7.5" cy="16.5" r="1.8"/><circle cx="16.5" cy="16.5" r="1.8"/></svg>',
    Compacte: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 16v-4.5L6 8h9l4.5 3.5v4.5z"/><circle cx="7.5" cy="16.5" r="1.8"/><circle cx="16.5" cy="16.5" r="1.8"/></svg>',
    Berline: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 16v-3l2.5-.5L8 8h7.5l2.5 4.5 2.5.5v3z"/><circle cx="7" cy="16.5" r="1.8"/><circle cx="17" cy="16.5" r="1.8"/></svg>',
    SUV_Familial: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 17V7.5A1.5 1.5 0 0 1 6.5 6H16l3.5 4V17z"/><circle cx="8" cy="17" r="1.8"/><circle cx="17" cy="17" r="1.8"/></svg>'
  };

  var MAX_LIST_ROWS = 100;
  var DATASET_BADGE = {
    declic: "Données du modèle (liste des modèles)",
    ademe: "Données ADEME (modèle vers 2022) · prix estimé : vérifiez-le",
    open_ev_data: "Données Open EV Data · prix estimé : vérifiez-le"
  };

  function findExactModel(side, text) {
    var key = normalizeText(text).trim();
    if (!key) return null;
    var powertrains = state.vehicles[side].powertrains;
    return DATA.vehicles.filter(function (r) {
      return powertrains.indexOf(r.powertrain) !== -1 && normalizeText(r.label) === key;
    })[0] || null;
  }

  // Remplit la fiche personnalisée avec un modèle connu, puis envoie vers le prix à vérifier.
  function applyKnownModel(side, record) {
    var v = state.vehicles[side];
    // Valide d'abord la saisie en cours : sinon Chrome émet « change » pendant la reconstruction
    // du formulaire et le texte tapé écraserait le nom rempli.
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    v.custom.name = record.label.slice(0, 80);
    v.custom.brand = DATA.brands.indexOf(record.brand) !== -1 ? record.brand : "";
    v.custom.segment = record.segment;
    if (v.powertrains.indexOf(record.powertrain) !== -1) v.custom.powertrain = record.powertrain;
    v.custom.refId = record.vehicle_id;
    v.price = record.purchase_price_eur;
    v.overrides = {};
    resolveSide(side);
    buildVehicleBody(side);
    scheduleRender();
    var price = $("price-" + side);
    if (price) { price.focus(); price.select(); }
    toast("Fiche remplie avec « " + record.label + " ». Vérifiez le prix d'achat.");
  }

  // Suggestions de modèles connus sous un champ texte (clavier : flèches, Entrée, Échap).
  function attachModelSuggestions(side, input, box, onPick) {
    var v = state.vehicles[side];
    var list = el("div", { className: "model-list", id: "suggest-" + side, role: "listbox", hidden: "", "aria-label": "Modèles connus" });
    box.appendChild(list);
    input.setAttribute("aria-controls", list.id);
    var entries = [], active = -1;
    function close() {
      list.hidden = true;
      active = -1;
      input.removeAttribute("aria-activedescendant");
    }
    function fill() {
      var terms = normalizeText(input.value).trim().split(/\s+/).filter(Boolean);
      list.innerHTML = "";
      active = -1;
      entries = !terms.length ? [] : DATA.vehicles.filter(function (r) {
        if (v.powertrains.indexOf(r.powertrain) === -1) return false;
        var t = normalizeText(r.label + " " + segmentLabel(r.segment) + " " + r.model_year);
        return terms.every(function (term) { return t.indexOf(term) !== -1; });
      }).slice(0, 8);
      if (!entries.length) { close(); return; }
      list.appendChild(el("p", { className: "model-hint", text: "Modèle connu ? Choisissez-le pour tout remplir." }));
      entries.forEach(function (r, i) {
        var row = el("div", { className: "model-row", id: "sug-" + side + "-" + i, role: "option", "aria-selected": "false" });
        var sugName = el("span", { className: "model-name", text: r.label + powertrainSuffix(r.powertrain) });
        sugName.appendChild(el("span", { className: "model-year", text: " · " + r.model_year }));
        row.appendChild(sugName);
        var cat = el("span", { className: "model-cat" });
        var icon = el("span", { className: "model-icon", "aria-hidden": "true" });
        icon.innerHTML = SEGMENT_ICON[r.segment] || "";
        cat.appendChild(icon);
        cat.appendChild(el("span", { text: segmentLabel(r.segment) }));
        row.appendChild(cat);
        row.addEventListener("click", function () { close(); onPick(r); });
        list.appendChild(row);
      });
      list.hidden = false;
    }
    function move(step) {
      var n = entries.length;
      active = active < 0 ? (step > 0 ? 0 : n - 1) : (active + step + n) % n;
      var rows = list.querySelectorAll(".model-row");
      Array.prototype.forEach.call(rows, function (row, i) { row.classList.toggle("is-active", i === active); });
      if (rows[active]) { input.setAttribute("aria-activedescendant", rows[active].id); rows[active].scrollIntoView({ block: "nearest" }); }
    }
    input.addEventListener("input", fill);
    input.addEventListener("focus", fill);
    box.addEventListener("focusout", function (event) { if (!box.contains(event.relatedTarget)) close(); });
    list.addEventListener("mousedown", function (event) { event.preventDefault(); });
    input.addEventListener("keydown", function (event) {
      if (list.hidden) return;
      if (event.key === "Escape") { event.preventDefault(); close(); }
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); move(event.key === "ArrowDown" ? 1 : -1); }
      else if (event.key === "Enter" && entries.length) { event.preventDefault(); var pick = entries[active < 0 ? 0 : active]; close(); onPick(pick); }
    });
  }

  function normalizeText(text) {
    return String(text).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  }

  function segmentLabel(value) {
    var found = SEGMENTS.filter(function (s) { return s.value === value; })[0];
    return found ? found.label : value;
  }

  function powertrainSuffix(powertrain) { return powertrain === "EV" ? "" : " · " + POWERTRAIN_LABEL[powertrain]; }

  // Texte affiché dans le champ « Modèle » pour le modèle choisi (vide si aucun).
  function selectionText(side) {
    var v = state.vehicles[side];
    if (!v.catalogId) return "";
    var saved = findSaved(v.catalogId);
    if (saved) return saved.name + powertrainSuffix(saved.spec.powertrain);
    var record = byId[v.catalogId];
    return record ? record.label + powertrainSuffix(record.powertrain) + " · " + record.model_year : "";
  }

  function buildCatalogPicker(side, body) {
    var v = state.vehicles[side];
    var searchId = "search-" + side, listId = "list-" + side, countId = "count-" + side;
    var search = el("input", { type: "search", id: searchId, placeholder: window.matchMedia("(max-width: 600px)").matches ? "Ex. Zoé, Clio…" : "Tapez le début du modèle ou la marque…", autocomplete: "off", "aria-controls": listId, "aria-expanded": "false" });
    var list = el("div", { className: "model-list", id: listId, role: "listbox", hidden: "", "aria-label": "Modèles de la voiture " + side });
    var count = el("p", { className: "model-count sr-only", id: countId, "aria-live": "polite" });
    var box = el("div", { className: "search-select" }, [
      el("label", { for: searchId, className: "label", text: "Modèle" }), search, count, list
    ]);
    body.appendChild(box);
    var entries = [], active = -1;

    // Liste filtrée : chaque mot tapé doit apparaître (sans tenir compte des accents ni de la casse).
    function entriesFor() {
      var terms = normalizeText(v.query).trim().split(/\s+/).filter(Boolean);
      function matches(text) {
        var t = normalizeText(text);
        return terms.every(function (term) { return t.indexOf(term) !== -1; });
      }
      var out = [];
      savedFor(side).forEach(function (record) {
        var suffix = record.spec.powertrain === "EV" ? "" : " · " + POWERTRAIN_LABEL[record.spec.powertrain];
        if (matches(record.name + suffix)) out.push({ id: record.id, name: record.name + suffix, personal: true });
      });
      DATA.vehicles.slice().sort(function (a, b) {
        return a.brand.localeCompare(b.brand, "fr") || a.label.localeCompare(b.label, "fr");
      }).forEach(function (record) {
        if (v.powertrains.indexOf(record.powertrain) === -1) return;
        var suffix = record.powertrain === "EV" ? "" : " · " + POWERTRAIN_LABEL[record.powertrain];
        if (matches(record.label + suffix + " " + segmentLabel(record.segment) + " " + record.model_year)) {
          out.push({ id: record.vehicle_id, name: record.label + suffix, segment: record.segment, year: record.model_year });
        }
      });
      return out;
    }

    function isOpen() { return !list.hidden; }

    function open() {
      if (isOpen()) return;
      list.hidden = false;
      search.setAttribute("aria-expanded", "true");
      var selectedRow = list.querySelector(".is-selected");
      if (selectedRow && !v.query) list.scrollTop = selectedRow.offsetTop;
    }

    function close() {
      list.hidden = true;
      active = -1;
      search.setAttribute("aria-expanded", "false");
      search.removeAttribute("aria-activedescendant");
    }

    // Le champ affiche toujours le modèle choisi : l'utilisateur voit ce qu'il compare.
    function choose(value) {
      var saved = findSaved(value);
      if (!saved && !byId[value]) return;
      var wasSaved = !!findSaved(v.catalogId);
      v.catalogId = value;
      v.price = saved ? saved.spec.purchase_price_eur : byId[value].purchase_price_eur;
      v.overrides = {};
      v.query = "";
      resolveSide(side);
      afterSelection(wasSaved !== !!saved);
    }

    // Champ vidé : plus aucun modèle, prix et détails redeviennent vides.
    function deselect() {
      var wasSaved = !!findSaved(v.catalogId);
      v.catalogId = null;
      v.price = null;
      v.overrides = {};
      v.query = "";
      resolveSide(side);
      afterSelection(wasSaved);
    }

    var replaced = false;
    function afterSelection(rebuild) {
      if (rebuild) {
        // Chrome émet « focusout » pendant le remplacement du champ : ce champ-ci ne doit plus rien valider.
        replaced = true;
        buildVehicleBody(side);
      } else {
        $("price-" + side)._show();
        refreshVehicleMeta(side);
        search.value = selectionText(side);
        fill();
        close();
      }
      scheduleRender();
    }

    // En quittant le champ : texte effacé -> aucun modèle ; nom exact (ou un seul résultat) -> ce modèle ;
    // sinon on réaffiche le modèle déjà choisi.
    function settle() {
      if (replaced || !search.isConnected) return; // champ remplacé (fiche reconstruite après un choix)
      var typed = search.value.trim();
      if (!typed) {
        if (v.catalogId) deselect();
        else v.query = "";
        return;
      }
      if (!v.query) return;
      var key = normalizeText(typed);
      var all = entriesFor();
      var match = all.filter(function (entry) {
        return normalizeText(entry.name) === key || (entry.year && normalizeText(entry.name + " · " + entry.year) === key);
      })[0] || (all.length === 1 ? all[0] : null);
      if (match) { choose(match.id); return; }
      v.query = "";
      search.value = selectionText(side);
      fill();
      if (!v.catalogId) flashCorrected(search, "Choisissez un modèle dans la liste");
    }

    function moveActive(step) {
      var n = entries.length;
      active = active < 0 ? (step > 0 ? 0 : n - 1) : (active + step + n) % n;
      var rows = list.querySelectorAll(".model-row");
      Array.prototype.forEach.call(rows, function (row, i) { row.classList.toggle("is-active", i === active); });
      var row = rows[active];
      if (row) {
        search.setAttribute("aria-activedescendant", row.id);
        row.scrollIntoView({ block: "nearest" });
      }
    }

    function fill() {
      list.innerHTML = "";
      active = -1;
      search.removeAttribute("aria-activedescendant");
      entries = entriesFor();
      var total = entries.length;
      if (total > MAX_LIST_ROWS) {
        // Le modèle choisi reste toujours visible, même au-delà des premières lignes.
        var chosen = entries.filter(function (entry) { return entry.id === v.catalogId; })[0];
        entries = entries.slice(0, MAX_LIST_ROWS);
        if (chosen && entries.indexOf(chosen) === -1) entries.unshift(chosen);
      }
      entries.forEach(function (entry, index) {
        var selected = entry.id === v.catalogId;
        var row = el("div", {
          className: "model-row" + (selected ? " is-selected" : ""), id: "opt-" + side + "-" + index,
          role: "option", "aria-selected": String(selected)
        });
        var nameEl = el("span", { className: "model-name", text: entry.name });
        if (entry.year) nameEl.appendChild(el("span", { className: "model-year", text: " · " + entry.year }));
        row.appendChild(nameEl);
        var cat = el("span", { className: "model-cat" });
        if (entry.personal) {
          cat.appendChild(el("span", { className: "model-star", "aria-hidden": "true", text: "★" }));
          cat.appendChild(el("span", { text: "Mes véhicules" }));
        } else {
          var icon = el("span", { className: "model-icon", "aria-hidden": "true" });
          icon.innerHTML = SEGMENT_ICON[entry.segment] || "";
          cat.appendChild(icon);
          cat.appendChild(el("span", { text: segmentLabel(entry.segment) }));
        }
        row.appendChild(cat);
        row.addEventListener("click", function () { choose(entry.id); });
        list.appendChild(row);
      });
      if (!entries.length) {
        list.appendChild(el("p", { className: "model-empty muted", text: "Aucun modèle ne correspond. Essayez un autre mot, ou utilisez « + Véhicule personnalisé »." }));
      }
      count.textContent = !total ? ""
        : total > entries.length ? num0.format(total) + " modèles : tapez quelques lettres pour affiner"
        : plural(total, "modèle", "modèles");
    }

    fill();
    close();
    search.value = v.query || selectionText(side);
    // Texte du modèle choisi sélectionné à l'entrée dans le champ : taper le remplace directement.
    var keepSelection = false;
    search.addEventListener("focus", function () {
      open();
      if (!v.query && search.value) { search.select(); keepSelection = true; }
    });
    // Au clic, le relâchement du bouton ne doit pas annuler cette sélection.
    search.addEventListener("mouseup", function (event) {
      if (keepSelection) { event.preventDefault(); keepSelection = false; }
    });
    search.addEventListener("click", function () {
      // Nouveau clic dans le champ déjà actif (liste fermée après un choix) : même comportement qu'à l'entrée.
      if (!isOpen() && !v.query && search.value) search.select();
      open();
    });
    search.addEventListener("input", function () { v.query = search.value; fill(); open(); });
    // La liste se referme dès que le focus quitte le bloc (clic ailleurs, Tab, autre champ).
    box.addEventListener("focusout", function (event) {
      if (box.contains(event.relatedTarget)) return;
      close();
      settle();
    });
    // Un clic sur une ligne ne doit pas retirer le focus du champ avant la sélection.
    list.addEventListener("mousedown", function (event) { event.preventDefault(); });
    search.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.preventDefault(); // évite que le champ « recherche » se vide et rouvre la liste
        close();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!isOpen()) { open(); return; }
        if (entries.length) moveActive(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Enter" && isOpen()) {
        event.preventDefault();
        if (active < 0 && !v.query) { close(); return; } // rien tapé : on garde le modèle choisi
        var pick = entries[active < 0 ? 0 : active];
        if (pick) choose(pick.id);
      }
    });
  }

  function buildCustomForm(side, body) {
    var v = state.vehicles[side];
    var nameId = "name-" + side, brandId = "brand-" + side, segId = "segment-" + side, ptId = "pt-" + side;

    var name = el("input", { type: "text", id: nameId, maxlength: "80", autocomplete: "off",
      placeholder: side === "A" ? "ex. Twingo électrique, ou le nom d'un modèle" : "ex. Ma Clio actuelle, ou le nom d'un modèle" });
    name.value = v.custom.name;
    var nameBox = el("div", { className: "field suggest-box" }, [
      labelWithInfo(nameId, "Nom du véhicule", "Tapez le nom d'un modèle connu pour remplir la fiche automatiquement, ou un nom libre pour votre propre véhicule."),
      name
    ]);
    var clear = el("button", { type: "button", className: "link-button clear-custom", id: "clear-" + side, text: "Tout vider" });
    clear.addEventListener("click", function () { clearCustom(side); });
    if (v.custom.editingId) {
      var editing = findSaved(v.custom.editingId);
      body.appendChild(el("p", { className: "editing-note", text: "Modification de « " + (editing ? editing.name : v.custom.name) + " »" }));
    }
    var tools = el("div", { className: "custom-tools" });
    var saved = savedFor(side);
    if (Auth.current() && saved.length) tools.appendChild(buildEditMenu(side, saved));
    tools.appendChild(clear);
    body.appendChild(tools);
    body.appendChild(nameBox);
    attachModelSuggestions(side, name, nameBox, function (record) { applyKnownModel(side, record); });
    name.addEventListener("change", function () {
      var exact = findExactModel(side, name.value);
      if (exact && exact.vehicle_id !== v.custom.refId) { applyKnownModel(side, exact); return; }
      v.custom.name = name.value.slice(0, 80);
      resolveSide(side);
      refreshVehicleMeta(side);
      scheduleRender();
    });

    var row = el("div", { className: "grid-2" });
    var brand = el("input", { type: "text", id: brandId, autocomplete: "off", placeholder: "Tapez la 1re lettre…" });
    brand.value = v.custom.brand;
    var brandBox = el("div", { className: "field suggest-box" }, [el("label", { for: brandId, text: "Marque" }), brand]);
    row.appendChild(brandBox);
    attachBrandPicker(side, brand, brandBox, function (value) {
      if (value === v.custom.brand) return;
      v.custom.brand = value;
      onBaseChange();
    });

    var segment = el("select", { id: segId });
    segment.appendChild(el("option", { value: "", text: "Choisir…" }));
    SEGMENTS.forEach(function (s) { segment.appendChild(el("option", { value: s.value, text: s.label })); });
    segment.value = v.custom.segment;
    row.appendChild(el("div", { className: "field" }, [
      labelWithInfo(segId, "Catégorie", "Citadine : petite voiture de ville (Clio, 208). Compacte : un peu plus grande (Golf, 308). Berline : grande voiture basse. SUV familial : voiture haute et spacieuse."),
      segment
    ]));
    body.appendChild(row);

    var pt = null;
    if (v.powertrains.length > 1) {
      pt = el("select", { id: ptId });
      v.powertrains.forEach(function (p) { pt.appendChild(el("option", { value: p, text: POWERTRAIN_LABEL[p] })); });
      pt.value = v.custom.powertrain;
      body.appendChild(el("div", { className: "field" }, [el("label", { for: ptId, text: "Carburant" }), pt]));
    }

    function onBaseChange() {
      v.custom.refId = null; // fiche modifiée à la main : on repasse sur l'estimation
      v.custom.segment = segment.value;
      if (pt) v.custom.powertrain = pt.value;
      v.overrides = {};
      resolveSide(side);
      refreshVehicleMeta(side);
      scheduleRender();
    }
    segment.addEventListener("change", onBaseChange);
    if (pt) pt.addEventListener("change", onBaseChange);
  }

  // « Modifier un véhicule » : liste de mes véhicules enregistrés ; en choisir un rouvre sa fiche pour la modifier.
  function buildEditMenu(side, saved) {
    var wrap = el("div", { className: "edit-menu" });
    var toggle = el("button", { type: "button", className: "link-button", id: "edit-open-" + side, text: "Modifier un véhicule",
      "aria-haspopup": "listbox", "aria-expanded": "false" });
    var list = el("div", { className: "model-list edit-list", id: "edit-list-" + side, role: "listbox", hidden: "", "aria-label": "Mes véhicules" });
    list.appendChild(el("p", { className: "model-hint", text: "Quel véhicule voulez-vous modifier ?" }));
    saved.forEach(function (record) {
      var row = el("button", { type: "button", className: "model-row", role: "option" });
      row.appendChild(el("span", { className: "model-name", text: record.name + powertrainSuffix(record.spec.powertrain) }));
      var cat = el("span", { className: "model-cat" });
      cat.appendChild(el("span", { className: "model-star", "aria-hidden": "true", text: "★" }));
      cat.appendChild(el("span", { text: eur.format(record.spec.purchase_price_eur) }));
      row.appendChild(cat);
      row.addEventListener("click", function () { editSavedVehicle(side, record.id); });
      list.appendChild(row);
    });
    function setOpen(open) {
      list.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
    }
    toggle.addEventListener("click", function () { setOpen(list.hidden); });
    wrap.addEventListener("focusout", function (event) { if (!wrap.contains(event.relatedTarget)) setOpen(false); });
    wrap.addEventListener("keydown", function (event) { if (event.key === "Escape") { setOpen(false); toggle.focus(); } });
    wrap.appendChild(toggle);
    wrap.appendChild(list);
    return wrap;
  }

  // « Tout vider » : fiche personnalisée remise à zéro (nom, marque, catégorie, prix, détails).
  function clearCustom(side) {
    var v = state.vehicles[side];
    v.custom = { name: "", brand: "", segment: "", powertrain: v.powertrains[0], refId: null, editingId: null };
    v.price = null;
    v.overrides = {};
    resolveSide(side);
    buildVehicleBody(side);
    scheduleRender();
    $("name-" + side).focus();
  }

  function brandMatches(query) {
    var key = normalizeText(query).trim();
    if (!key) return DATA.brands.slice();
    var starts = [], contains = [];
    DATA.brands.forEach(function (b) {
      var name = normalizeText(b);
      if (name.indexOf(key) === 0) starts.push(b);
      else if (name.indexOf(key) !== -1) contains.push(b);
    });
    return starts.concat(contains); // d'abord les marques qui commencent par les lettres tapées
  }

  // Liste des marques qui s'affine en tapant (même principe que la liste des modèles).
  function attachBrandPicker(side, input, box, onPick) {
    var OTHER = "Autre / je ne sais pas";
    var list = el("div", { className: "model-list", id: "brands-" + side, role: "listbox", hidden: "", "aria-label": "Marques" });
    box.appendChild(list);
    input.setAttribute("aria-controls", list.id);
    var entries = [], active = -1, typed = false;
    function close() { list.hidden = true; active = -1; }
    function current() { return state.vehicles[side].custom.brand; }
    function fill() {
      list.innerHTML = "";
      active = -1;
      entries = (typed ? brandMatches(input.value) : DATA.brands.slice());
      if (!typed || !input.value.trim()) entries.unshift("");
      entries.forEach(function (value, i) {
        var row = el("div", { className: "model-row" + (value === current() ? " is-selected" : ""), id: "brand-" + side + "-" + i, role: "option" });
        row.appendChild(el("span", { className: "model-name", text: value || OTHER }));
        row.addEventListener("click", function () { pick(value); });
        list.appendChild(row);
      });
      if (!entries.length) list.appendChild(el("p", { className: "model-empty muted", text: "Aucune marque ne correspond : laissez vide pour « " + OTHER + " »." }));
      list.hidden = false;
    }
    function pick(value) {
      typed = false;
      input.value = value;
      close();
      onPick(value);
    }
    // En quittant le champ : vide -> « autre » ; nom exact ou une seule marque possible -> cette marque ; sinon on revient.
    function settle() {
      if (!typed) { input.value = current(); return; }
      var text = input.value.trim();
      if (!text) { pick(""); return; }
      var found = brandMatches(text);
      var exact = found.filter(function (b) { return normalizeText(b) === normalizeText(text); })[0];
      if (exact || found.length === 1) { pick(exact || found[0]); return; }
      typed = false;
      input.value = current();
      flashCorrected(input, "Choisissez une marque dans la liste");
    }
    function move(step) {
      var rows = list.querySelectorAll(".model-row");
      if (!rows.length) return;
      active = active < 0 ? (step > 0 ? 0 : rows.length - 1) : (active + step + rows.length) % rows.length;
      Array.prototype.forEach.call(rows, function (row, i) { row.classList.toggle("is-active", i === active); });
      rows[active].scrollIntoView({ block: "nearest" });
    }
    input.addEventListener("focus", function () { typed = false; fill(); input.select(); });
    input.addEventListener("mouseup", function (event) { if (!typed) event.preventDefault(); });
    // Nouveau clic dans le champ déjà actif (liste fermée après un choix) : on resélectionne pour retaper.
    input.addEventListener("click", function () { if (list.hidden) { typed = false; fill(); input.select(); } });
    input.addEventListener("input", function () { typed = true; fill(); });
    box.addEventListener("focusout", function (event) { if (!box.contains(event.relatedTarget)) { close(); settle(); } });
    list.addEventListener("mousedown", function (event) { event.preventDefault(); });
    input.addEventListener("keydown", function (event) {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      else if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); if (list.hidden) fill(); move(event.key === "ArrowDown" ? 1 : -1); }
      else if (event.key === "Enter" && !list.hidden) {
        event.preventDefault();
        if (active >= 0) pick(entries[active]);
        else if (typed && entries.length) pick(entries[0]);
        else close();
      }
    });
  }

  function refreshVehicleMeta(side) {
    var v = state.vehicles[side];
    var spec = specOf(side);
    var empty = !spec;
    // Aucun modèle choisi : prix et détails vides (et non modifiables tant qu'il n'y a rien à modifier).
    var price = $("price-" + side);
    if (price) price.disabled = empty && v.mode === "catalog";
    var details = document.querySelector('.vehicle-card[data-side="' + side + '"] details.advanced');
    if (details) details.classList.toggle("is-empty", empty);
    var basis = customBasis(side);
    advancedFields(side).forEach(function (field) {
      var input = $("adv-" + side + "-" + field.key);
      if (!input) return;
      input.disabled = empty;
      var info = input.parentNode.querySelector(".info");
      // Fiche personnalisée : la bulle précise que c'est la moyenne de la marque et de la catégorie choisies.
      var tip = field.key === "wltp_consumption" ? consumptionTip(side)
        : basis && field.key !== "eco_bonus_eur" ? basis + " " + field.tip : field.tip;
      if (info) { info.dataset.tip = tip; info.setAttribute("aria-label", "Explication : " + tip); }
      if (input._show) input._show();
    });
    if (side === "A") { $("battery-cost").disabled = empty; $("battery-cost")._show(); }
    ["badge-", "maint-"].forEach(function (prefix) {
      var node = $(prefix + side);
      if (node) node.hidden = empty;
    });
    if (empty) return;
    var badge = $("badge-" + side);
    if (badge) {
      var edited = Object.keys(v.overrides).length > 0;
      var level = v.resolved.fallback_level;
      var known = byId[v.mode === "catalog" ? v.catalogId : v.custom.refId];
      var dataset = level === 1 && known ? known.dataset : null;
      var text = level === 0 ? "Mon véhicule enregistré"
        : level === 1 ? DATASET_BADGE[dataset] || DATASET_BADGE.declic
        : v.resolved.source_label + ". Vous pouvez ajuster dans « Modifier les détails »";
      badge.textContent = text + (edited ? " · modifié par vous" : "");
      badge.title = known && level === 1 ? known.source : "";
      badge.className = "badge" + (level === 0 ? " personal" : level === 1 && dataset === "declic" && !edited ? "" : " estimated");
    }
    var maint = $("maint-" + side);
    if (maint) {
      var yearly = spec.annual_base_maintenance_eur * spec.brand_maintenance_multiplier;
      maint.innerHTML = "";
      var whose = v.mode === "custom" && !("annual_base_maintenance_eur" in v.overrides)
        ? " (moyenne " + (v.custom.brand ? v.custom.brand + ", " : "") + SEGMENT_SINGULAR[spec.segment] + " " + POWERTRAIN_ADJ[spec.powertrain] + ")"
        : "";
      maint.appendChild(el("span", { text: "Entretien courant : environ " + eur.format(Math.round(yearly / 10) * 10) + " par an" + whose }));
      maint.appendChild(infoButton(maintenanceTip(side, spec)));
    }
  }

  // ================================================================== charts

  function palette() {
    return {
      ev: cssVar("--series-ev"),
      ice: cssVar("--series-ice"),
      purchase: cssVar("--cmp-purchase"),
      energy: cssVar("--cmp-energy"),
      maintenance: cssVar("--cmp-maintenance"),
      battery: cssVar("--cmp-battery"),
      resale: cssVar("--cmp-resale"),
      accent: cssVar("--accent"),
      surface: cssVar("--surface"),
      grid: cssVar("--grid"),
      text: cssVar("--text"),
      text2: cssVar("--text-2"),
      text3: cssVar("--text-3")
    };
  }

  var breakevenPlugin = {
    id: "breakevenMarker",
    afterDatasetsDraw: function (chart, args, opts) {
      if (opts.x === null || opts.x === undefined) return;
      var area = chart.chartArea;
      var x = chart.scales.x.getPixelForValue(opts.x);
      var y = chart.scales.y.getPixelForValue(opts.y);
      if (x < area.left - 1 || x > area.right + 1) return;
      var ctx = chart.ctx;
      ctx.save();
      ctx.strokeStyle = opts.color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, area.top);
      ctx.lineTo(x, area.bottom);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fillStyle = opts.color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = opts.surface;
      ctx.stroke();
      ctx.font = "600 12px Inter, system-ui, sans-serif";
      ctx.fillStyle = opts.color;
      var width = ctx.measureText(opts.label).width;
      var textX = x + 6;
      ctx.textAlign = "left";
      if (textX + width > area.right) { textX = x - 6; ctx.textAlign = "right"; }
      ctx.textBaseline = "top";
      ctx.fillText(opts.label, textX, area.top - 20);
      ctx.restore();
    }
  };

  var endLabelPlugin = {
    id: "endLabels",
    afterDatasetsDraw: function (chart, args, opts) {
      if (!opts.enabled) return;
      var ctx = chart.ctx;
      var points = [];
      chart.data.datasets.forEach(function (dataset, i) {
        var meta = chart.getDatasetMeta(i);
        var last = meta.data[meta.data.length - 1];
        if (last) points.push({ y: last.y, x: last.x, text: dataset.endLabel });
      });
      if (points.length === 2 && Math.abs(points[0].y - points[1].y) < 16) return; // trop proches : la légende suffit
      ctx.save();
      ctx.font = "600 12px Inter, system-ui, sans-serif";
      ctx.fillStyle = opts.color;
      ctx.textAlign = "right";
      points.forEach(function (p, i) {
        var other = points[1 - i];
        var below = other && other.y < p.y;
        ctx.textBaseline = below ? "top" : "bottom";
        ctx.fillText(p.text, p.x - 4, below ? p.y + 6 : p.y - 6);
      });
      ctx.restore();
    }
  };

  var barTotalsPlugin = {
    id: "barTotals",
    afterDatasetsDraw: function (chart, args, opts) {
      var ctx = chart.ctx;
      ctx.save();
      ctx.font = "600 12px Inter, system-ui, sans-serif";
      ctx.fillStyle = opts.color;
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      chart.data.labels.forEach(function (label, index) {
        var totalValue = 0, end = null;
        chart.data.datasets.forEach(function (dataset, d) {
          totalValue += dataset.data[index];
          var bar = chart.getDatasetMeta(d).data[index];
          if (bar && dataset.data[index] > 0) end = end === null ? bar.x : Math.max(end, bar.x);
        });
        var meta = chart.getDatasetMeta(0).data[index];
        if (end !== null && meta) ctx.fillText(eur.format(Math.round(totalValue)), end + 8, meta.y);
      });
      ctx.restore();
    }
  };

  // Fond « sous garantie » et ligne pointillée du seuil de remplacement, sous la courbe de la batterie.
  var batteryBandsPlugin = {
    id: "batteryBands",
    beforeDatasetsDraw: function (chart, args, opts) {
      var area = chart.chartArea, ctx = chart.ctx, x = chart.scales.x, y = chart.scales.y;
      ctx.save();
      ctx.font = "600 11px system-ui, -apple-system, Inter, sans-serif";
      if (opts.warrantyEnd > 0) {
        var x1 = x.getPixelForValue(Math.min(opts.warrantyEnd, x.max));
        ctx.fillStyle = opts.bandColor;
        ctx.fillRect(area.left, area.top, x1 - area.left, area.bottom - area.top);
        ctx.fillStyle = opts.bandText;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.textBaseline = "bottom";
        if (x1 - area.left > 80) ctx.fillText("Sous garantie", area.left + 8, area.bottom - 6);
      }
      if (opts.threshold !== null && opts.threshold !== undefined) {
        var ty = y.getPixelForValue(opts.threshold);
        ctx.strokeStyle = opts.lineColor;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(area.left, ty);
        ctx.lineTo(area.right, ty);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = opts.lineColor;
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText("Remplacement sous " + opts.threshold + " %", area.right - 4, ty + 4);
      }
      ctx.restore();
    }
  };

  function initCharts() {
    Chart.defaults.font.family = "system-ui, -apple-system, BlinkMacSystemFont, Inter, sans-serif";
    Chart.defaults.font.size = 12;

    charts.tco = new Chart($("chart-tco"), {
      type: "line",
      data: { datasets: [
        { label: "Électrique", endLabel: "Électrique", data: [], borderWidth: 2, tension: 0, pointHitRadius: 10 },
        { label: "Essence/diesel", endLabel: "Essence/diesel", data: [], borderWidth: 2, tension: 0, pointHitRadius: 10 }
      ] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 200 },
        interaction: { mode: "index", intersect: false },
        layout: { padding: { top: 26, right: 8 } },
        scales: {
          x: {
            type: "linear", min: 0,
            ticks: { stepSize: 1, maxRotation: 0, autoSkip: true, autoSkipPadding: 6,
              callback: function (value) { return value === 0 ? "Achat" : Number.isInteger(value) ? "An " + value : ""; } },
            grid: { display: false },
            border: { display: false }
          },
          y: { ticks: { callback: compactEur, maxTicksLimit: 6 }, border: { display: false } }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) {
                var x = items[0].parsed.x;
                if (items[0].raw && items[0].raw.resale) return "Après " + plural(x, "an", "ans") + ", voitures revendues";
                return x === 0 ? "Achat" : "Après " + plural(x, "an", "ans");
              },
              label: function (item) {
                return " " + item.dataset.label + " : " + eur.format(Math.round(item.parsed.y)) +
                  (item.raw && item.raw.resale ? " une fois revendue" : " dépensés");
              },
              afterBody: function (items) {
                var res = lastResult;
                if (!res) return "";
                var year = items[0].parsed.x;
                var row = res.ev ? res.ev.rows[year] : null;
                var iceRow = res.ice ? res.ice.rows[year] : null;
                var sc = res.scenario;
                // Dernière année avec « Revente déduite » : on montre aussi la revente et les totaux une fois revendues.
                var resaleEnd = res.complete && sc.cost_basis === "NET_OF_RESALE" && year === sc.horizon_years;
                var lines = [];
                if (row && row.soh_pct !== null && year > 0) lines.push("État de la batterie : " + num0.format(row.soh_pct) + " %");
                if (row && row.battery_event === "paid") lines.push("Batterie remplacée cette année (à vos frais)");
                if (row && row.battery_event === "warranty") lines.push("Batterie remplacée gratuitement (garantie)");
                if (resaleEnd) {
                  var iceName = POWERTRAIN_LABEL[res.ice.powertrain].toLowerCase();
                  lines.push("Prix de revente : électrique " + eur.format(Math.round(row.residual_value_eur)) + ", " +
                    iceName + " " + eur.format(Math.round(iceRow.residual_value_eur)));
                  lines.push("Une fois revendues : électrique " + eur.format(Math.round(row.net_tco_eur)) + ", " +
                    iceName + " " + eur.format(Math.round(iceRow.net_tco_eur)));
                }
                if (items.length === 2 && res.complete) {
                  var gap = resaleEnd ? iceRow.net_tco_eur - row.net_tco_eur : items[1].parsed.y - items[0].parsed.y;
                  lines.push(gap >= 0
                    ? "L'électrique a coûté " + eur.format(Math.round(gap)) + " de moins"
                    : "L'électrique a coûté " + eur.format(Math.round(-gap)) + " de plus");
                }
                return lines;
              }
            }
          },
          breakevenMarker: { x: null, y: null, label: "" },
          endLabels: { enabled: true }
        }
      },
      plugins: [breakevenPlugin, endLabelPlugin]
    });

    charts.breakdown = new Chart($("chart-breakdown"), {
      type: "bar",
      data: { labels: [], datasets: [] },
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 200 },
        layout: { padding: { right: 90 } },
        scales: {
          x: { stacked: true, ticks: { callback: compactEur, maxTicksLimit: 6 }, border: { display: false } },
          y: { stacked: true, grid: { display: false }, border: { display: false } }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: function (item) {
                var total = 0;
                item.chart.data.datasets.forEach(function (d) { total += d.data[item.dataIndex]; });
                var share = total ? Math.round((item.parsed.x / total) * 100) : 0;
                return " " + item.dataset.label + " : " + eur.format(Math.round(item.parsed.x)) + " (" + share + " %)";
              }
            }
          },
          barTotals: {}
        }
      },
      plugins: [barTotalsPlugin]
    });
    charts.battery = new Chart($("chart-battery"), {
      type: "line",
      data: { datasets: [{ label: "Capacité restante", data: [], borderWidth: 2, tension: 0, pointHitRadius: 10 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 200 },
        interaction: { mode: "nearest", axis: "x", intersect: false },
        layout: { padding: { top: 6, right: 8 } },
        scales: {
          x: {
            type: "linear", min: 0,
            ticks: { stepSize: 1, maxRotation: 0, autoSkip: true, autoSkipPadding: 6,
              callback: function (value) { return value === 0 ? "Neuve" : Number.isInteger(value) ? "An " + value : ""; } },
            grid: { display: false },
            border: { display: false }
          },
          y: { max: 100, ticks: { stepSize: 10, callback: function (v) { return v + " %"; } }, border: { display: false } }
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              title: function (items) {
                var x = items[0].parsed.x;
                return x === 0 ? "Batterie neuve" : "Après " + plural(x, "an", "ans");
              },
              label: function (item) {
                if (item.raw.reset) return " Nouvelle batterie : 100 %";
                return " Capacité restante : " + num0.format(item.parsed.y) + " %";
              },
              afterLabel: function (item) {
                if (item.raw.reset) return "";
                if (item.raw.event === "warranty") return "Remplacée gratuitement cette année (garantie)";
                if (item.raw.event === "paid") return "Remplacée cette année, à vos frais";
                return "";
              }
            }
          },
          batteryBands: { warrantyEnd: 0, threshold: null }
        }
      },
      plugins: [batteryBandsPlugin]
    });
    applyChartColors(palette());

    var scheme = window.matchMedia("(prefers-color-scheme: dark)");
    if (scheme.addEventListener) scheme.addEventListener("change", function () { applyChartColors(palette()); render(); });
  }

  function applyChartColors(c) {
    Chart.defaults.color = c.text3;
    [charts.tco, charts.breakdown, charts.battery].forEach(function (chart) {
      chart.options.scales.x.ticks.color = c.text3;
      chart.options.scales.y.ticks.color = chart === charts.breakdown ? c.text2 : c.text3;
      chart.options.scales.x.grid.color = c.grid;
      chart.options.scales.y.grid.color = c.grid;
    });
    var ds = charts.tco.data.datasets;
    ds[0].borderColor = c.ev; ds[0].backgroundColor = c.ev; ds[0].pointBackgroundColor = c.ev;
    ds[1].borderColor = c.ice; ds[1].backgroundColor = c.ice; ds[1].pointBackgroundColor = c.ice;
    ds.forEach(function (d) { d.pointBorderColor = c.surface; d.pointBorderWidth = 2; });
    var plugins = charts.tco.options.plugins;
    plugins.breakevenMarker.color = c.text;
    plugins.breakevenMarker.surface = c.surface;
    plugins.endLabels.color = c.text2;
    charts.breakdown.options.plugins.barTotals.color = c.text;
    var bds = charts.battery.data.datasets[0];
    bds.borderColor = c.ev; bds.backgroundColor = c.ev; bds.pointBackgroundColor = c.surface; bds.pointBorderColor = c.ev;
    var bands = charts.battery.options.plugins.batteryBands;
    bands.bandColor = colorMix(c.accent, 0.1);
    bands.bandText = c.text2;
    bands.lineColor = c.text3;
  }

  // ================================================================== render

  function iceLabel(spec) { return POWERTRAIN_LABEL[spec.powertrain]; }

  // Résultats avec 0, 1 ou 2 voitures : chaque voiture choisie apparaît (courbe, coûts) ;
  // les chiffres de comparaison (bascule, économie) attendent la deuxième.
  function computeResult(sc, evSpec, iceSpec) {
    if (evSpec && iceSpec) {
      var full = TCO.compare(evSpec, iceSpec, sc, state.params);
      full.complete = true;
      return full;
    }
    var months = 12 * sc.horizon_years;
    function one(spec) {
      if (!spec) return null;
      var projection = TCO.simulateVehicle(spec, sc, state.params);
      var series = TCO.tcoSeries(projection, sc.cost_basis);
      projection.total = series[series.length - 1];
      return projection;
    }
    var ev = one(evSpec), ice = one(iceSpec);
    return {
      scenario: sc, ev: ev, ice: ice, breakeven: null, complete: false, savings_at_horizon_eur: null,
      monthly_cost_ev_eur: ev ? ev.total / months : null,
      monthly_cost_ice_eur: ice ? ice.total / months : null
    };
  }

  // Petit message au-dessus des résultats : ce qu'il reste à choisir.
  function renderHint() {
    var choose = [], price = [];
    [["A", "électrique"], ["B", "thermique"]].forEach(function (item) {
      if (isReady(item[0])) return;
      (state.vehicles[item[0]].resolved ? price : choose).push("la voiture " + item[1] + " (" + item[0] + ")");
    });
    $("empty-state").hidden = !choose.length && !price.length;
    if (!choose.length && !price.length) return;
    var parts = [];
    if (choose.length) parts.push("choisissez " + choose.join(" et ").replace(/la voiture/g, "une voiture"));
    if (price.length) parts.push("indiquez le prix de " + price.join(" et de "));
    var sentence = parts.join(", puis ") + (choose.length + price.length === 2 ? " pour lancer la comparaison." : " pour voir la comparaison complète.");
    $("empty-state-text").textContent = sentence.charAt(0).toUpperCase() + sentence.slice(1);
  }

  function render() {
    if (!state) return;
    try {
      var sc = scenario();
      var evSpec = isReady("A") ? specOf("A") : null;
      var iceSpec = isReady("B") ? specOf("B") : null;
      var result = computeResult(sc, evSpec, iceSpec);
      lastResult = result;
      $("load-error").hidden = true;
      renderHint();
      renderControlsReadout(sc);
      renderKpis(result, sc, evSpec, iceSpec);
      renderTcoChart(result, sc, evSpec, iceSpec);
      renderBreakdown(result, sc, iceSpec);
      renderBattery(result, sc, evSpec);
      renderTable(result, sc, iceSpec);
      renderYearsContext(result, sc, evSpec, iceSpec);
      $("export-csv").disabled = !result.complete;
      $("export-csv").title = result.complete ? "" : "Disponible quand les deux voitures sont choisies";
    } catch (error) {
      showError("<strong>Calcul impossible avec ces paramètres.</strong> " + escapeHtml(error.message));
    }
  }

  function renderControlsReadout(sc) {
    $("chart-years-out").textContent = plural(state.chartYears, "an", "ans");
    $("home-share-out").textContent = state.homeShare + " %";
    $("dc-share-out").textContent = state.dcShare + " %";
    $("soh-out").textContent = state.soh + " %";
    $("battery-age-out").textContent = plural(state.batteryAge, "an", "ans");
    $("annual-km-num")._show();
    var price = TCO.energyUnitPrice({ powertrain: "EV" }, sc, state.params);
    $("mix-summary").textContent =
      "Maison " + Math.round(sc.home_share * 100) + " % · bornes publiques " + Math.round(sc.public_ac_share * 100) +
      " % · bornes rapides " + Math.round(sc.fast_dc_share * 100) + " %  →  environ " + num2.format(price) + " € le kWh";
  }

  function renderKpis(result, sc, evSpec, iceSpec) {
    var b = result.breakeven;
    var years = plural(sc.horizon_years, "an", "ans");
    var resale = sc.cost_basis === "NET_OF_RESALE" ? ", revente déduite" : "";
    function monthly(key, label, value) {
      return '<span><i class="series-key series-' + key + '"></i>' + label + " <b>" +
        (value === null ? "—" : eur.format(Math.round(value))) + "</b></span>";
    }
    $("kpi-monthly").innerHTML = monthly("ev", "Électrique", result.monthly_cost_ev_eur) +
      monthly("ice", iceSpec ? iceLabel(iceSpec) : "Thermique", result.monthly_cost_ice_eur);
    $("kpi-monthly-sub").textContent = "par mois, achat compris" + resale;
    renderBatteryKpi(result, sc, evSpec, years);
    if (!result.complete) {
      $("kpi-breakeven").textContent = "—";
      $("kpi-breakeven-sub").textContent = "Choisissez les deux voitures pour le savoir";
      $("kpi-savings-title").textContent = "Économie totale";
      $("kpi-savings").textContent = "—";
      $("kpi-savings-sub").textContent = "Choisissez les deux voitures pour le savoir";
      return;
    }
    if (!b.reached) {
      $("kpi-breakeven").textContent = "Pas en " + years;
      $("kpi-breakeven-sub").textContent = "Il reste " + eur.format(Math.round(b.gap_at_horizon_eur)) + " d'écart au bout de " + years + " (" + num0.format(sc.annual_km) + " km/an)";
    } else if (atResale(result)) {
      $("kpi-breakeven").textContent = "À la revente";
      $("kpi-breakeven-sub").textContent = "au bout de " + years + " : l'électrique ne devient moins chère qu'une fois les voitures revendues";
    } else if (b.years === 0) {
      $("kpi-breakeven").textContent = "Dès l'achat";
      $("kpi-breakeven-sub").textContent = "L'électrique coûte moins cher dès le départ";
    } else {
      $("kpi-breakeven").textContent = durationLabel(b.whole_years, b.months);
      $("kpi-breakeven-sub").textContent = "soit environ " + num0.format(Math.round(b.km / 100) * 100) + " km parcourus";
    }

    var savings = result.savings_at_horizon_eur;
    $("kpi-savings-title").textContent = savings >= 0 ? "Économie totale" : "Surcoût de l'électrique";
    $("kpi-savings").textContent = eur.format(Math.round(Math.abs(savings)));
    $("kpi-savings-sub").textContent = (savings >= 0 ? "avec l'électrique" : "par rapport à la voiture " + iceLabel(iceSpec).toLowerCase()) +
      ", sur " + years + resale;

  }

  function renderBatteryKpi(result, sc, evSpec, years) {
    var ev = result.ev;
    if (!ev) {
      $("kpi-battery").textContent = "—";
      $("kpi-battery-sub").textContent = "Choisissez une voiture électrique";
      return;
    }
    var lastSoh = ev.rows[ev.rows.length - 1].soh_pct;
    if (ev.battery_replacement_year === null) {
      $("kpi-battery").textContent = "Pas de remplacement";
      $("kpi-battery-sub").textContent = "Elle garde environ " + num0.format(lastSoh) + " % de sa capacité après " + years;
    } else if (ev.battery_replacement_covered) {
      $("kpi-battery").textContent = "Remplacée gratuitement";
      $("kpi-battery-sub").textContent = "vers l'année " + ev.battery_replacement_year + ", grâce à la garantie du constructeur";
    } else {
      var planned = ev.battery_replacement_trigger === "age";
      $("kpi-battery").textContent = (planned ? "Changement prévu l'an " : "À changer vers l'an ") + ev.battery_replacement_year;
      var cost = evSpec.battery_replacement_cost_eur;
      var swaps = ev.rows.filter(function (row) { return row.battery_event === "paid"; }).length;
      $("kpi-battery-sub").textContent = eur.format(cost) + " à votre charge" +
        (planned ? " (changement tous les " + plural(sc.battery_max_age_years, "an", "ans") + ")" : " (garantie terminée)") +
        (swaps > 1 ? ", " + swaps + " fois en " + years : "") +
        (sc.cost_mode === "SMOOTHED" ? ", soit " + eur.format(Math.round(ev.rows[1].battery_eur)) + " par an une fois réparti" : "");
    }
  }

  // Dépenses cumulées année après année (la courbe = vous gardez la voiture). Avec « Revente déduite »,
  // un point isolé, plus bas, la même année, montre le total si vous la revendez.
  function seriesOf(projection, basis) {
    var points = projection.rows.map(function (row) { return { x: row.year, y: row.cumulative_tco_eur }; });
    if (basis === "NET_OF_RESALE") {
      var last = projection.rows[projection.rows.length - 1];
      points.push({ x: last.year, y: last.net_tco_eur, resale: true });
    }
    return points;
  }

  // Même règle que le moteur : rentable seulement grâce à la revente finale.
  function atResale(result) {
    var n = result.ev.rows.length - 1;
    return result.breakeven.reached && result.scenario.cost_basis === "NET_OF_RESALE" &&
      result.ev.rows[n].cumulative_tco_eur - result.ice.rows[n].cumulative_tco_eur > 0;
  }

  // Le point de revente n'est pas relié à la courbe : segment invisible.
  var resaleSegment = {
    borderColor: function (ctx) {
      var point = ctx.chart.data.datasets[ctx.datasetIndex].data[ctx.p1DataIndex];
      return point && point.resale ? "transparent" : undefined;
    }
  };

  function shortLabel(spec) { return spec.label.length > 42 ? spec.label.slice(0, 40) + "…" : spec.label; }

  function renderTcoChart(result, sc, evSpec, iceSpec) {
    var chart = charts.tco;
    var years = result.scenario.horizon_years;
    var evPoints = result.ev ? seriesOf(result.ev, sc.cost_basis) : [];
    var icePoints = result.ice ? seriesOf(result.ice, sc.cost_basis) : [];
    var iceName = iceSpec ? iceLabel(iceSpec) : "Thermique";
    var ds = chart.data.datasets;
    ds[0].data = evPoints;
    ds[1].data = icePoints;
    ds[0].label = "Électrique — " + (evSpec ? shortLabel(evSpec) : "à choisir");
    ds[1].label = iceName + " — " + (iceSpec ? shortLabel(iceSpec) : "à choisir");
    var net = sc.cost_basis === "NET_OF_RESALE";
    function endText(name, points) {
      if (!points.length) return "";
      return net ? name + " · " + compactEur(points[points.length - 1].y) + " si revendue" : name;
    }
    ds[0].endLabel = endText("Électrique", evPoints);
    ds[1].endLabel = endText(iceName, icePoints);
    ds[0].segment = resaleSegment;
    ds[1].segment = resaleSegment;
    ds[0].clip = false; // le point rond de revente reste entier au bord droit
    ds[1].clip = false;
    var colors = palette();
    ds[0].pointRadius = evPoints.map(function (p) {
      if (p.resale) return 6;
      if (!result.ev) return 0;
      var row = result.ev.rows[p.x];
      return row.battery_event !== "none" && sc.cost_mode === "CASH_FLOW" ? 5 : 0;
    });
    ds[1].pointRadius = icePoints.map(function (p) { return p.resale ? 6 : 0; });
    // point de revente : anneau de la couleur de la série, centre de la couleur du fond
    [[ds[0], evPoints, colors.ev], [ds[1], icePoints, colors.ice]].forEach(function (item) {
      item[0].pointBackgroundColor = item[1].map(function (p) { return p.resale ? colors.surface : item[2]; });
      item[0].pointBorderColor = item[1].map(function (p) { return p.resale ? item[2] : colors.surface; });
      item[0].pointBorderWidth = item[1].map(function (p) { return p.resale ? 3 : 2; });
    });
    $("legend-resale").hidden = !net;
    chart.options.scales.x.max = years;
    // Aucune voiture choisie : axe neutre de 0 à 50 000 € au lieu d'une échelle vide sans sens.
    var noData = !evPoints.length && !icePoints.length;
    chart.options.scales.y.suggestedMin = noData ? 0 : undefined;
    chart.options.scales.y.suggestedMax = noData ? 50000 : undefined;

    var marker = chart.options.plugins.breakevenMarker;
    var b = result.breakeven;
    if (!result.complete) {
      marker.x = null;
    } else if (b.reached && b.years > 0 && atResale(result)) {
      marker.x = years;
      marker.y = evPoints[evPoints.length - 1].y;
      marker.label = "Rentable à la revente";
    } else if (b.reached && b.years > 0) {
      var t = b.years, i = Math.floor(t), frac = t - i;
      var next = evPoints[Math.min(i + 1, evPoints.length - 1)].y;
      marker.x = t;
      marker.y = evPoints[i].y + (next - evPoints[i].y) * frac;
      marker.label = "Rentable après " + durationLabel(b.whole_years, b.months);
    } else {
      marker.x = null;
    }
    chart.update();

    $("legend-ev").textContent = "Électrique — " + (evSpec ? evSpec.label : "à choisir");
    $("legend-ice").textContent = iceName + " — " + (iceSpec ? iceSpec.label : "à choisir");
    $("tco-title").textContent = sc.cost_basis === "NET_OF_RESALE"
      ? "Total dépensé, et total si vous la revendez (le point rond)"
      : "Total dépensé au fil des années";
    $("tco-caption").textContent = MODE_LABEL[sc.cost_mode] + " · " + num0.format(sc.annual_km) + " km/an · " +
      TRIP_LABEL[sc.trip_profile] + " · « Achat » = prix payé, aides déduites";
    function lastValue(points) { return points.length ? eur.format(Math.round(points[points.length - 1].y)) : "à choisir"; }
    $("chart-tco").setAttribute("aria-label",
      "Total dépensé sur " + years + " ans. Électrique : " + lastValue(evPoints) +
      ", " + iceName.toLowerCase() + " : " + lastValue(icePoints) + ". " +
      (!result.complete ? "" : marker.x === null ? "Pas de point de rentabilité sur la période." : marker.label + "."));
  }

  // Couleur avec transparence (pour les fonds des graphiques), à partir d'une couleur CSS hexadécimale.
  function colorMix(hex, alpha) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex).trim());
    if (!m) return "rgba(4, 120, 87, " + alpha + ")";
    return "rgba(" + parseInt(m[1], 16) + ", " + parseInt(m[2], 16) + ", " + parseInt(m[3], 16) + ", " + alpha + ")";
  }

  // Usure moyenne par an sur 10 ans, découpée comme dans le moteur (âge, kilomètres, recharges rapides).
  function batteryWear(spec, sc) {
    var b = state.params.rules.battery;
    var range = TCO.realRangeKm(spec, sc, state.params);
    var years = 10;
    var calendar = b.alpha_cal * Math.pow(years, b.calendar_exponent);
    var cycling = b.beta_cyc * (sc.annual_km * years) / range;
    var fast = cycling * b.dc_stress_factor * sc.fast_dc_share;
    return { perYear: (calendar + cycling + fast) / years, age: calendar / years, km: cycling / years, fast: fast / years, range: range };
  }

  function renderBattery(result, sc, evSpec) {
    var chart = charts.battery;
    var ds = chart.data.datasets[0];
    var bands = chart.options.plugins.batteryBands;
    var useWear = sc.battery_rule !== "AGE";
    chart.options.scales.x.max = sc.horizon_years;
    bands.threshold = useWear ? sc.soh_threshold : null;
    $("legend-threshold").hidden = !useWear;
    if (!result.ev || !evSpec) {
      ds.data = [];
      bands.warrantyEnd = 0;
      chart.options.scales.y.min = 50;
      $("battery-wear").textContent = "Choisissez une voiture électrique pour voir comment sa batterie s'use, année après année.";
      $("legend-warranty").hidden = true;
      chart.update();
      $("chart-battery").setAttribute("aria-label", "Graphique vide : aucune voiture électrique choisie.");
      return;
    }
    var points = [];
    result.ev.rows.forEach(function (row) {
      var soh = row.year === 0 ? 100 : row.soh_pct;
      points.push({ x: row.year, y: soh, event: row.battery_event });
      if (row.battery_event !== "none") points.push({ x: row.year, y: 100, reset: true });
    });
    ds.data = points;
    ds.pointRadius = points.map(function (p) { return p.event && p.event !== "none" ? 5 : 0; });
    ds.pointBorderWidth = 2;
    var lowest = Math.min.apply(null, points.map(function (p) { return p.y; }).concat([useWear ? sc.soh_threshold : 100]));
    chart.options.scales.y.min = Math.min(50, Math.floor((lowest - 5) / 10) * 10);
    var warrantyEnd = Math.min(evSpec.battery_warranty_years, sc.annual_km > 0 ? evSpec.battery_warranty_km / sc.annual_km : evSpec.battery_warranty_years);
    bands.warrantyEnd = warrantyEnd;
    $("legend-warranty").hidden = warrantyEnd <= 0;
    chart.update();

    var w = batteryWear(evSpec, sc);
    var parts = "<strong>" + num1.format(w.perYear) + " % de capacité par an</strong> en moyenne sur 10 ans : " +
      num1.format(w.age) + " % à cause de l'âge (même quand elle ne roule pas) et " + num1.format(w.km + w.fast) + " % à cause des kilomètres";
    if (w.fast >= 0.05) parts += ", dont " + num1.format(w.fast) + " % dus aux recharges rapides";
    $("battery-wear").innerHTML = "Avec vos réglages, elle perd environ " + parts + ". Plus vous roulez, plus elle s'use vite.";
    var lastRow = result.ev.rows[result.ev.rows.length - 1];
    $("chart-battery").setAttribute("aria-label", "Capacité de la batterie année après année : " + num0.format(lastRow.soh_pct) +
      " % après " + plural(sc.horizon_years, "an", "ans") + (result.ev.battery_replacement_year ? ", remplacée l'année " + result.ev.battery_replacement_year : "") + ".");
  }

  // Rappel des choix en haut de la page « Année par année ».
  function renderYearsContext(result, sc, evSpec, iceSpec) {
    var node = $("annees-context");
    if (!evSpec && !iceSpec) {
      node.innerHTML = 'Choisissez d\'abord vos deux voitures sur la page <a href="#comparer">Comparer</a>.';
      return;
    }
    var cars = [];
    cars.push("<strong>Électrique</strong> : " + (evSpec ? escapeHtml(evSpec.label) : "à choisir"));
    cars.push("<strong>" + (iceSpec ? iceLabel(iceSpec) : "Thermique") + "</strong> : " + (iceSpec ? escapeHtml(iceSpec.label) : "à choisir"));
    node.innerHTML = cars.join(" · ") + "<br>" + plural(sc.horizon_years, "an", "ans") + " · " + num0.format(sc.annual_km) + " km/an · " +
      TRIP_LABEL[sc.trip_profile] + " · " + MODE_LABEL[sc.cost_mode].toLowerCase() + " · " +
      (sc.cost_basis === "CASH" ? "sans la revente" : "revente déduite") + '. <a href="#comparer">Modifier</a>';
  }

  function sumRows(projection, key) {
    var total = 0;
    projection.rows.forEach(function (row) {
      if (row.year > 0) total += key === "maintenance" ? row.maintenance_base_eur + row.maintenance_events_eur : row[key];
    });
    return total;
  }

  function renderBreakdown(result, sc, iceSpec) {
    var c = palette();
    // Voiture pas encore choisie : barre vide (0 €).
    function both(fn) { return [result.ev ? fn(result.ev) : 0, result.ice ? fn(result.ice) : 0]; }
    var components = [
      { label: "Achat (aides déduites)", color: c.purchase, values: both(function (p) { return p.net_purchase_cost_eur; }) },
      { label: "Recharge / carburant", color: c.energy, values: both(function (p) { return sumRows(p, "energy_eur"); }) },
      { label: "Entretien & réparations", color: c.maintenance, values: both(function (p) { return sumRows(p, "maintenance"); }) },
      { label: "Batterie", color: c.battery, values: [result.ev ? sumRows(result.ev, "battery_eur") : 0, 0] }
    ];
    if (sc.cost_basis === "NET_OF_RESALE") {
      components.push({ label: "Revente (déduite)", color: c.resale, values: both(function (p) { return -p.rows[p.rows.length - 1].residual_value_eur; }) });
    }
    var iceName = iceSpec ? iceLabel(iceSpec) : "Thermique";
    var positives = components.filter(function (cmp) { return cmp.values.some(function (v) { return v > 0; }); });
    var chart = charts.breakdown;
    chart.data.labels = ["A · Électrique", "B · " + iceName];
    var empty = !result.ev && !result.ice;
    chart.options.scales.x.suggestedMax = empty ? 50000 : undefined;
    chart.data.datasets = components.map(function (cmp) {
      return {
        label: cmp.label,
        data: cmp.values,
        backgroundColor: cmp.color,
        borderColor: c.surface,
        borderWidth: 2,
        borderSkipped: "start",
        maxBarThickness: 24,
        borderRadius: function (ctx) {
          if (ctx.raw < 0) return 4;
          var lastPositive = null;
          positives.forEach(function (p) { if (p.values[ctx.dataIndex] > 0) lastPositive = p.label; });
          return cmp.label === lastPositive ? 4 : 0;
        }
      };
    });
    chart.update();

    $("breakdown-legend").innerHTML = components.map(function (cmp) {
      return '<span><i class="swatch" style="background:' + cmp.color + '"></i>' + escapeHtml(cmp.label) + "</span>";
    }).join("");
    $("breakdown-title").textContent = "Où part votre argent en " + plural(sc.horizon_years, "an", "ans");
    $("chart-breakdown").setAttribute("aria-label", components.map(function (cmp) {
      return cmp.label + " : électrique " + eur.format(Math.round(cmp.values[0])) + ", " + iceName.toLowerCase() + " " + eur.format(Math.round(cmp.values[1]));
    }).join(" ; "));
  }

  // Une ligne par année ; colonnes d'une voiture non choisie à null (affichées « — »).
  function tableRows(result, sc) {
    var net = sc.cost_basis === "NET_OF_RESALE";
    var rows = [];
    for (var index = 0; index <= sc.horizon_years; index++) {
      var evRow = result.ev ? result.ev.rows[index] : null;
      var iceRow = result.ice ? result.ice.rows[index] : null;
      var evTotal = evRow ? (net ? evRow.net_tco_eur : evRow.cumulative_tco_eur) : null;
      var iceTotal = iceRow ? (net ? iceRow.net_tco_eur : iceRow.cumulative_tco_eur) : null;
      rows.push({ year: index, km: sc.annual_km * index, ev: evRow, ice: iceRow, evTotal: evTotal, iceTotal: iceTotal,
        gap: evRow && iceRow ? iceTotal - evTotal : null });
    }
    return rows;
  }

  function renderTable(result, sc, iceSpec) {
    var totalLabel = sc.cost_basis === "NET_OF_RESALE" ? "Total (revente déduite)" : "Total dépensé";
    var head =
      '<thead><tr class="group"><th></th><th></th><th colspan="5" class="sep">Électrique (A)</th><th colspan="4" class="sep">' +
      escapeHtml(iceSpec ? iceLabel(iceSpec) : "Thermique") + ' (B)</th><th class="sep"></th></tr>' +
      '<tr><th scope="col">Année</th><th scope="col">Km parcourus</th>' +
      '<th scope="col" class="sep">Recharge</th><th scope="col">Entretien</th><th scope="col">Batterie</th>' +
      '<th scope="col" title="Capacité restante de la batterie">État batterie</th><th scope="col">' + totalLabel + "</th>" +
      '<th scope="col" class="sep">Carburant</th><th scope="col">Entretien</th><th scope="col">Dépenses de l\'an</th><th scope="col">' + totalLabel + "</th>" +
      '<th scope="col" class="sep">Économie élec.</th></tr></thead>';
    function money(value) { return value === null || value === undefined ? "—" : eur.format(Math.round(value)); }
    var body = tableRows(result, sc).map(function (r) {
      var ev = r.ev, ice = r.ice;
      var evCells = ev
        ? '<td class="sep">' + money(ev.energy_eur) + "</td><td>" + money(ev.maintenance_base_eur + ev.maintenance_events_eur) + "</td>" +
          "<td" + (ev.battery_event !== "none" ? ' class="event"' : "") + ">" + (ev.battery_event === "warranty" ? "gratuite" : money(ev.battery_eur)) + "</td>" +
          "<td>" + (ev.soh_pct === null ? "—" : num0.format(ev.soh_pct) + " %") + "</td><td>" + money(r.evTotal) + "</td>"
        : '<td class="sep">—</td><td>—</td><td>—</td><td>—</td><td>—</td>';
      var iceCells = ice
        ? '<td class="sep">' + money(ice.energy_eur) + "</td><td>" + money(ice.maintenance_base_eur + ice.maintenance_events_eur) + "</td>" +
          "<td>" + money(ice.annual_cost_eur) + "</td><td>" + money(r.iceTotal) + "</td>"
        : '<td class="sep">—</td><td>—</td><td>—</td><td>—</td>';
      var gapCell = r.gap === null ? '<td class="sep">—</td>' : '<td class="sep' + (r.gap >= 0 ? " neg" : "") + '">' + signedEur(r.gap) + "</td>";
      return '<tr><th scope="row">' + (r.year === 0 ? "Achat" : r.year) + "</th><td>" + num0.format(r.km) + "</td>" + evCells + iceCells + gapCell + "</tr>";
    }).join("");
    $("year-table").innerHTML = head + "<tbody>" + body + "</tbody>";
    $("table-caption").textContent = MODE_LABEL[sc.cost_mode] + " · montants de chaque année, hausse des prix comprise · " +
      "« Économie élec. » positive = l'électrique a coûté moins cher jusque-là.";
  }

  // ================================================================== CSV export

  function exportCsv() {
    if (!lastResult || !lastResult.complete) return;
    var sc = lastResult.scenario;
    var decimal = function (value) {
      if (value === null || value === undefined) return "";
      return (Math.round(value * 100) / 100).toFixed(2).replace(".", ",");
    };
    var header = [
      "annee", "km_parcourus",
      "elec_recharge_eur", "elec_entretien_eur", "elec_batterie_eur", "elec_depenses_annee_eur", "elec_total_depense_eur",
      "elec_valeur_revente_eur", "elec_total_revente_deduite_eur", "elec_etat_batterie_pct", "elec_evenement_batterie",
      "thermique_carburant_eur", "thermique_entretien_eur", "thermique_depenses_annee_eur", "thermique_total_depense_eur",
      "thermique_valeur_revente_eur", "thermique_total_revente_deduite_eur", "economie_electrique_eur"
    ];
    var lines = [
      "# Déclic Électrique — " + specOf("A").label + " vs " + specOf("B").label,
      "# " + MODE_LABEL[sc.cost_mode] + " ; " + sc.annual_km + " km/an ; " + sc.horizon_years + " ans ; " +
        (sc.cost_basis === "CASH" ? "sans la revente" : "revente déduite"),
      header.join(";")
    ];
    tableRows(lastResult, sc).forEach(function (r) {
      lines.push([
        r.year, r.km,
        decimal(r.ev.energy_eur), decimal(r.ev.maintenance_base_eur + r.ev.maintenance_events_eur), decimal(r.ev.battery_eur),
        decimal(r.ev.annual_cost_eur), decimal(r.ev.cumulative_tco_eur), decimal(r.ev.residual_value_eur), decimal(r.ev.net_tco_eur),
        decimal(r.ev.soh_pct), r.ev.battery_event,
        decimal(r.ice.energy_eur), decimal(r.ice.maintenance_base_eur + r.ice.maintenance_events_eur), decimal(r.ice.annual_cost_eur),
        decimal(r.ice.cumulative_tco_eur), decimal(r.ice.residual_value_eur), decimal(r.ice.net_tco_eur), decimal(r.gap)
      ].join(";"));
    });
    var blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var link = el("a", { href: url, download: "declic-electrique_" + specOf("A").vehicle_id + "_vs_" + specOf("B").vehicle_id + ".csv" });
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // ================================================================== observatoire

  function initObservatory() {
    if (observatoryReady) return;
    observatoryReady = true;
    var url = (CFG.tableauEmbedUrl || "").trim();
    if (url) {
      renderTableauEmbed(url);
      return;
    }
    $("local-preview").hidden = false;
    fetchJson("market_overview.json")
      .then(function (market) { buildMarketPreview(market); })
      .catch(function (error) {
        $("market-table").innerHTML = "<tbody><tr><td>Aperçu indisponible : " + escapeHtml(error.message) + "</td></tr></tbody>";
      });
  }

  function renderTableauEmbed(url) {
    var src = url + (url.indexOf("?") === -1 ? "?" : "&") + ":embed=y&:showVizHome=no&:display_count=no";
    var loading = el("div", { className: "tableau-loading", text: "Chargement du tableau de bord Tableau Public…" });
    var frame = el("iframe", { src: src, title: "Tableau de bord Tableau Public — Observatoire du marché", loading: "lazy", allowfullscreen: "true" });
    $("tableau-container").appendChild(el("div", { className: "tableau-frame" }, [frame, loading]));
    var done = false;
    frame.addEventListener("load", function () { done = true; loading.remove(); });
    setTimeout(function () {
      if (done) return;
      loading.innerHTML = "Le tableau de bord met du temps à répondre. <a href=\"" + escapeHtml(url) +
        "\" target=\"_blank\" rel=\"noopener\">Ouvrir sur Tableau Public</a>";
    }, CFG.tableauLoadTimeoutMs || 20000);
  }

  function luminance(hex) {
    var value = hex.replace("#", "");
    if (value.length === 3) value = value.split("").map(function (ch) { return ch + ch; }).join("");
    var channels = [0, 2, 4].map(function (i) {
      var c = parseInt(value.substr(i, 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function buildMarketPreview(market) {
    var profileSelect = $("market-profile");
    var segmentSelect = $("market-segment");
    var profileNames = { DOMICILE_90: "Surtout à la maison (90 %)", MIXTE_60_40: "Maison 60 % / dehors 40 %", RAPIDE_70: "Surtout bornes rapides (70 %)" };
    Object.keys(market.charging_profiles).forEach(function (key) {
      profileSelect.appendChild(el("option", { value: key, text: profileNames[key] || market.charging_profiles[key] }));
    });
    profileSelect.value = market.charging_profiles.MIXTE_60_40 ? "MIXTE_60_40" : profileSelect.options[0].value;
    segmentSelect.appendChild(el("option", { value: "", text: "Toutes les catégories" }));
    SEGMENTS.forEach(function (s) { segmentSelect.appendChild(el("option", { value: s.value, text: s.label })); });

    var bins = ["--seq-1", "--seq-2", "--seq-3", "--seq-4", "--seq-5", "--seq-6"];
    var binLabels = ["< 20 %", "20–39 %", "40–59 %", "60–79 %", "80–99 %", "100 %"];
    function binOf(share) { return share >= 1 ? 5 : Math.min(4, Math.floor(share * 5)); }

    function draw() {
      var colors = bins.map(cssVar);
      $("heat-legend").innerHTML = "<span>Part des voitures essence/diesel battues&nbsp;:</span>" + colors.map(function (color, i) {
        return '<i style="background:' + color + '"></i><span>' + binLabels[i] + "</span>";
      }).join("");
      var rows = market.rows.filter(function (r) {
        return r.charging_profile === profileSelect.value && (!segmentSelect.value || r.segment === segmentSelect.value);
      });
      var kms = [];
      rows.forEach(function (r) { if (kms.indexOf(r.annual_km) === -1) kms.push(r.annual_km); });
      kms.sort(function (a, b) { return a - b; });
      var html = '<thead><tr><th scope="col">Modèle électrique</th>' + kms.map(function (km) {
        return '<th scope="col">' + num0.format(km) + " km/an</th>";
      }).join("") + "</tr></thead><tbody>";
      SEGMENTS.forEach(function (segment) {
        var inSegment = rows.filter(function (r) { return r.segment === segment.value; });
        if (!inSegment.length) return;
        html += '<tr><th colspan="' + (kms.length + 1) + '" class="segment-head" scope="rowgroup">' + segment.label + "</th></tr>";
        var models = [];
        inSegment.forEach(function (r) { if (models.indexOf(r.ev_label) === -1) models.push(r.ev_label); });
        models.forEach(function (label) {
          html += '<tr><th scope="row" class="row-head">' + escapeHtml(label) + "</th>";
          kms.forEach(function (km) {
            var cell = inSegment.filter(function (r) { return r.ev_label === label && r.annual_km === km; })[0];
            if (!cell) { html += "<td></td>"; return; }
            var color = colors[binOf(cell.share_rivals_beaten)];
            var ink = luminance(color) > 0.35 ? "#111827" : "#ffffff";
            var text = cell.median_breakeven_years === null ? "—"
              : cell.median_breakeven_years === 0 ? "dès l'achat" : num1.format(cell.median_breakeven_years) + " a";
            var title = label + " à " + num0.format(km) + " km/an : moins chère que " + cell.n_rivals_beaten + " voiture(s) essence/diesel sur " +
              cell.n_ice_rivals + " en 15 ans" + (cell.median_breakeven_years === null ? "" : ", rentable en " + num1.format(cell.median_breakeven_years) + " ans en général");
            html += '<td style="background:' + color + ";color:" + ink + '" title="' + escapeHtml(title) + '">' + text + "</td>";
          });
          html += "</tr>";
        });
      });
      $("market-table").innerHTML = html + "</tbody>";
    }
    profileSelect.addEventListener("change", draw);
    segmentSelect.addEventListener("change", draw);
    var scheme = window.matchMedia("(prefers-color-scheme: dark)");
    if (scheme.addEventListener) scheme.addEventListener("change", draw);
    draw();
  }

  // ================================================================== methodology

  function initMethodology() {
    var p = DATA.baseParams;
    var battery = p.rules.battery, dep = p.rules.depreciation, incentives = p.tariffs.purchase_incentives;
    var values = {
      km_penalty: num1.format(dep.km_penalty_per_10k * 100) + " %",
      km_reference: num0.format(dep.reference_km_per_year),
      km_bounds: "×" + num2.format(dep.km_factor_min) + " et ×" + num2.format(dep.km_factor_max),
      alpha: num2.format(battery.alpha_cal),
      beta: num2.format(battery.beta_cyc),
      battery_cost: num0.format(battery.replacement_cost_per_kwh_eur) + " €/kWh + " + eur.format(battery.replacement_fixed_cost_eur),
      bonus: eur.format(incentives.default_ev_bonus_eur),
      bonus_cap: eur.format(incentives.ev_bonus_price_cap_eur),
      n_vehicles: num0.format(DATA.vehicles.length)
    };
    Array.prototype.forEach.call(document.querySelectorAll("[data-param]"), function (node) {
      node.textContent = values[node.dataset.param] || "";
    });

    var e = p.tariffs.electricity_eur_per_kwh, f = p.tariffs.fuel_eur_per_liter, trip = p.tariffs.trip_factors;
    var rows = [
      ["Électricité domicile (heures creuses / base)", num2.format(e.home_off_peak) + " / " + num2.format(e.home_base) + " €/kWh"],
      ["Borne publique AC / rapide DC", num2.format(e.public_ac) + " / " + num2.format(e.fast_dc) + " €/kWh"],
      ["SP95-E10 / Gazole", num2.format(f.ESSENCE) + " / " + num2.format(f.DIESEL) + " €/L"],
      ["Facteur trajet électrique (ville / mixte / autoroute)", ["URBAIN", "MIXTE", "AUTOROUTE"].map(function (k) { return "×" + num2.format(trip.EV[k]); }).join(" / ")],
      ["Facteur trajet thermique (ville / mixte / autoroute)", ["URBAIN", "MIXTE", "AUTOROUTE"].map(function (k) { return "×" + num2.format(trip.ICE[k]); }).join(" / ")],
      ["Inflation énergie / entretien", num1.format(p.tariffs.inflation.energy * 100) + " % / " + num1.format(p.tariffs.inflation.maintenance * 100) + " % par an"]
    ];
    $("method-tariffs").innerHTML = "<thead><tr><th>Hypothèse</th><th>Valeur</th></tr></thead><tbody>" + rows.map(function (r) {
      return "<tr><td>" + r[0] + "</td><td>" + r[1] + "</td></tr>";
    }).join("") + "</tbody>";

    $("method-events").innerHTML = "<thead><tr><th>Poste</th><th>Motorisation</th><th>Déclenchement</th><th>Coût de base</th></tr></thead><tbody>" +
      p.rules.events.map(function (ev) {
        var trigger = ev.kind === "periodic"
          ? [ev.interval_km ? "tous les " + num0.format(ev.interval_km) + " km" : null, ev.interval_years ? "tous les " + ev.interval_years + " ans" : null].filter(Boolean).join(" ou ")
          : "probabiliste au-delà de " + num0.format(ev.onset_km) + " km";
        return "<tr><td>" + escapeHtml(ev.label) + "</td><td>" + ev.powertrains.map(function (x) { return POWERTRAIN_LABEL[x]; }).join(", ") +
          "</td><td>" + trigger + "</td><td>" + eur.format(ev.cost_eur) + "</td></tr>";
      }).join("") + "</tbody>";
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
