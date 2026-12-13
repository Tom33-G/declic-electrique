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
  var lastResult = null;       // simulation sur la durée de détention (KPI, barres, tableau)
  var lastChartResult = null;  // simulation sur la durée du graphique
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
    input.max = opts.max;
    input.step = opts.step;
    var decimals = decimalsOf(opts.step);
    var scale = opts.scale || 1;

    function show() {
      if (document.activeElement !== input) input.value = (opts.get() * scale).toFixed(decimals);
    }
    function commit() {
      var raw = parseFloat(String(input.value).replace(",", "."));
      var current = opts.get() * scale;
      var value = isFinite(raw) ? raw : current;
      var bounded = parseFloat(clamp(value, opts.min, opts.max).toFixed(decimals));
      if (!isFinite(raw)) flashCorrected(input, "Saisie invalide : valeur précédente conservée");
      else if (bounded !== raw) flashCorrected(input, "Valeur ramenée entre " + opts.min + " et " + opts.max);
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
    $("account-email").textContent = email || "";
    $("account-email").title = email || "";
    var first = email ? Auth.profile().firstName : "";
    $("greeting").hidden = !email;
    $("greeting").textContent = email ? "Quels véhicules comparons-nous aujourd'hui" + (first ? ", " + first : "") + " ?" : "";
  }

  function onAuthChange() {
    refreshAccount();
    if (!state) return;
    ["A", "B"].forEach(function (side) {
      var v = state.vehicles[side];
      if (v.mode === "catalog" && !byId[v.catalogId] && !findSaved(v.catalogId)) resetToDefault(side);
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
    var spec = specOf(side);
    var list = Auth.vehicles();
    var existing = null;
    list.forEach(function (record) {
      if (record.name.toLowerCase() === name.toLowerCase() && v.powertrains.indexOf(record.spec.powertrain) !== -1) existing = record;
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
        resetToDefault(s);
        buildVehicleBody(s);
      }
    });
    scheduleRender();
    toast("« " + record.name + " » supprimé de vos véhicules.");
  }

  // ================================================================== data loading

  function fetchJson(name) {
    return fetch(CFG.dataPath + name).then(function (response) {
      if (!response.ok) throw new Error(name + " : HTTP " + response.status);
      return response.json();
    });
  }

  function boot() {
    initTabs();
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

  function defaultId(side) {
    var wanted = side === "A" ? DATA.ui.default_ev_id : DATA.ui.default_ice_id;
    if (byId[wanted]) return wanted;
    return DATA.vehicles.filter(function (v) { return side === "A" ? v.powertrain === "EV" : v.powertrain !== "EV"; })[0].vehicle_id;
  }

  function initState() {
    var ui = DATA.ui;
    state = {
      annualKm: ui.annual_km.default,
      horizon: ui.horizon_years.default,
      chartYears: ui.chart_years.default,
      trip: "MIXTE",
      homeShare: 80,
      dcShare: 50,
      homeTariff: "OFF_PEAK",
      soh: ui.soh_threshold.default,
      costMode: "CASH_FLOW",
      costBasis: "CASH",
      params: cloneParams(stripUi(DATA.baseParams)),
      vehicles: {
        A: newSide("A", defaultId("A"), ["EV"]),
        B: newSide("B", defaultId("B"), ["ESSENCE", "DIESEL"])
      }
    };
    resolveSide("A");
    resolveSide("B");
  }

  function newSide(side, catalogId, powertrains) {
    var record = byId[catalogId];
    return {
      side: side,
      powertrains: powertrains,
      mode: "catalog",
      catalogId: catalogId,
      price: record.purchase_price_eur,
      custom: { name: "", brand: "", segment: record.segment, powertrain: powertrains[0] },
      overrides: {},
      resolved: null,
      query: ""
    };
  }

  function resetToDefault(side) {
    var v = state.vehicles[side];
    v.catalogId = defaultId(side);
    v.price = byId[v.catalogId].purchase_price_eur;
    v.overrides = {};
    resolveSide(side);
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
      if (!byId[v.catalogId]) {
        v.catalogId = defaultId(side);
        v.price = byId[v.catalogId].purchase_price_eur;
      }
      var record = byId[v.catalogId];
      request = {
        powertrain: record.powertrain, segment: record.segment, brand: record.brand, name: null,
        purchase_price_eur: v.price, catalog_vehicle_id: record.vehicle_id
      };
    } else {
      request = {
        powertrain: v.custom.powertrain, segment: v.custom.segment, brand: v.custom.brand || null,
        name: v.custom.name.trim() || null, purchase_price_eur: v.price, catalog_vehicle_id: null
      };
    }
    v.resolved = TCO.resolveVehicle(request, DATA.vehicles, DATA.benchmarks, state.params);
  }

  function specOf(side) {
    var v = state.vehicles[side];
    var spec = Object.assign({}, v.resolved.spec, v.overrides);
    spec.purchase_price_eur = v.price;
    if (spec.eco_bonus_eur > spec.purchase_price_eur) spec.eco_bonus_eur = spec.purchase_price_eur;
    return spec;
  }

  function scenario(horizon) {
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
      cost_mode: state.costMode,
      cost_basis: state.costBasis
    };
  }

  // ================================================================== tabs

  var VIEWS = ["simulateur", "observatoire", "methodologie"];

  function currentView() {
    var hash = location.hash.replace("#", "");
    return VIEWS.indexOf(hash) === -1 ? "simulateur" : hash;
  }

  function initTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll(".tab"));
    tabs.forEach(function (tab, index) {
      tab.addEventListener("click", function () {
        if (location.hash !== "#" + tab.dataset.view) location.hash = tab.dataset.view;
        else showView(tab.dataset.view);
      });
      tab.addEventListener("keydown", function (event) {
        var delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
        if (!delta) return;
        var next = tabs[(index + delta + tabs.length) % tabs.length];
        next.focus();
        next.click();
      });
    });
    window.addEventListener("hashchange", function () { showView(currentView()); });
    showView(currentView());
  }

  function showView(name) {
    VIEWS.forEach(function (view) {
      var active = view === name;
      $("view-" + view).hidden = !active;
      var tab = $("tab-" + view);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
    });
    if (name === "observatoire" && DATA) initObservatory();
    if (name === "simulateur" && charts.tco) {
      charts.tco.resize();
      charts.breakdown.resize();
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

    var horizon = $("horizon");
    horizon.min = ui.horizon_years.min;
    horizon.max = ui.horizon_years.max;
    horizon.step = 1;
    horizon.value = state.horizon;
    horizon.addEventListener("input", function () { state.horizon = parseInt(horizon.value, 10); scheduleRender(); });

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
      get: function () { return specOf("A").battery_replacement_cost_eur; },
      set: function (v) { setOverride("A", "battery_replacement_cost_eur", v); }
    });
    var soh = $("soh-threshold");
    soh.min = ui.soh_threshold.min;
    soh.max = ui.soh_threshold.max;
    soh.value = state.soh;
    soh.addEventListener("input", function () { state.soh = parseInt(soh.value, 10); scheduleRender(); });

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

  var WARRANTY_TIP = "Si la batterie s'use trop pendant la garantie, le constructeur la remplace gratuitement.";

  function advancedFields(side) {
    var isEv = side === "A";
    var fields = [];
    if (isEv) {
      fields.push({ key: "eco_bonus_eur", label: "Aide de l'État (€)", min: 0, max: 10000, step: 50,
        tip: "Prime déduite du prix d'achat. Montant indicatif : il dépend de vos revenus." });
      fields.push({ key: "wltp_consumption", label: "Consommation (kWh/100 km)", min: 10, max: 30, step: 0.1,
        tip: "Consommation officielle annoncée par le constructeur. Le simulateur l'ajuste à votre type de trajets." });
    } else {
      fields.push({ key: "co2_malus_eur", label: "Malus écologique (€)", min: 0, max: 70000, step: 10,
        tip: "Taxe payée à l'achat par les voitures qui rejettent beaucoup de CO₂." });
      fields.push({ key: "wltp_consumption", label: "Consommation (L/100 km)", min: 3, max: 12, step: 0.1,
        tip: "Consommation officielle annoncée par le constructeur. Le simulateur l'ajuste à votre type de trajets." });
    }
    fields.push({ key: "real_world_factor", label: "Correction conduite réelle (×)", min: 0.9, max: 1.3, step: 0.01,
      tip: "1,05 = en vrai, on consomme 5 % de plus que le chiffre officiel." });
    fields.push({ key: "annual_base_maintenance_eur", label: "Entretien courant (€/an)", min: 100, max: 3000, step: 10,
      tip: "Révisions, vidanges, filtres… Les grosses réparations (pneus, freins, embrayage…) sont ajoutées à part." });
    fields.push({ key: "brand_maintenance_multiplier", label: "Prix d'entretien de la marque (×)", min: 0.7, max: 1.6, step: 0.01,
      tip: "1 = prix moyen. 1,35 = 35 % plus cher (marques premium). 0,9 = 10 % moins cher." });
    fields.push({ key: "residual_value_5y_pct", label: "Valeur à la revente après 5 ans (%)", min: 20, max: 80, step: 1, scale: 100,
      tip: "Ce que vaut encore la voiture après 5 ans, en % du prix payé." });
    if (isEv) {
      fields.push({ key: "battery_capacity_kwh", label: "Taille de la batterie (kWh)", min: 15, max: 120, step: 0.1,
        tip: "Plus la batterie est grande, plus la voiture va loin avec une charge." });
      fields.push({ key: "battery_warranty_years", label: "Garantie batterie (années)", min: 0, max: 15, step: 1, tip: WARRANTY_TIP });
      fields.push({ key: "battery_warranty_km", label: "Garantie batterie (km)", min: 0, max: 1000000, step: 1000, tip: WARRANTY_TIP });
    }
    return fields;
  }

  function setOverride(side, key, value) {
    var v = state.vehicles[side];
    if (Math.abs(v.resolved.spec[key] - value) < 1e-9) delete v.overrides[key];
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
          v.custom.segment = current.segment;
          if (side === "B") v.custom.powertrain = current.powertrain;
        } else {
          var saved = findSaved(v.catalogId);
          v.price = saved ? saved.spec.purchase_price_eur : (byId[v.catalogId] || byId[defaultId(side)]).purchase_price_eur;
        }
        v.mode = mode;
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
    bindNumber(priceInput, {
      min: bounds[0], max: bounds[1], step: 10,
      get: function () { return v.price; },
      set: function (value) { v.price = value; resolveSide(side); refreshVehicleMeta(side); scheduleRender(); }
    });

    body.appendChild(el("p", { className: "badge", id: "badge-" + side }));
    body.appendChild(el("p", { className: "vehicle-summary", id: "summary-" + side }));

    var grid = el("div", { className: "grid-2" });
    advancedFields(side).forEach(function (field) {
      var id = "adv-" + side + "-" + field.key;
      var input = el("input", { type: "number", id: id, inputmode: "decimal" });
      grid.appendChild(el("div", { className: "field" }, [labelWithInfo(id, field.label, field.tip), input]));
      bindNumber(input, {
        min: field.min, max: field.max, step: field.step, scale: field.scale,
        get: function () { return specOf(side)[field.key]; },
        set: function (value) { setOverride(side, field.key, value); }
      });
    });
    body.appendChild(el("details", { className: "advanced" }, [el("summary", { text: "Modifier les détails" }), grid]));

    if (v.mode === "custom") body.appendChild(buildSaveRow(side));
    else if (findSaved(v.catalogId)) {
      var remove = el("button", { type: "button", className: "link-button danger-link", text: "Supprimer de mes véhicules" });
      remove.addEventListener("click", function () { deleteSavedVehicle(side, v.catalogId); });
      body.appendChild(remove);
    }
    refreshVehicleMeta(side);
  }

  function buildSaveRow(side) {
    var row = el("div", { className: "save-row" });
    if (Auth.current()) {
      var save = el("button", { type: "button", className: "button", id: "save-" + side, text: "Enregistrer ce véhicule" });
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

  function normalizeText(text) {
    return String(text).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  }

  function segmentLabel(value) {
    var found = SEGMENTS.filter(function (s) { return s.value === value; })[0];
    return found ? found.label : value;
  }

  function buildCatalogPicker(side, body) {
    var v = state.vehicles[side];
    var searchId = "search-" + side, listId = "list-" + side, countId = "count-" + side;
    var search = el("input", { type: "search", id: searchId, placeholder: "Tapez le début du modèle ou la marque…", autocomplete: "off", "aria-controls": listId, "aria-expanded": "false" });
    var list = el("div", { className: "model-list", id: listId, role: "listbox", hidden: "", "aria-label": "Modèles de la voiture " + side });
    var count = el("p", { className: "model-count muted", id: countId, "aria-live": "polite" });
    var box = el("div", { className: "search-select" }, [
      el("label", { for: searchId, className: "label", text: "Modèle" }), search, count, list
    ]);
    body.appendChild(box);
    search.value = v.query;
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
        if (matches(record.label + suffix + " " + segmentLabel(record.segment))) {
          out.push({ id: record.vehicle_id, name: record.label + suffix, segment: record.segment });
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

    function choose(value) {
      var saved = findSaved(value);
      if (!saved && !byId[value]) return;
      var wasSaved = !!findSaved(v.catalogId);
      v.catalogId = value;
      v.price = saved ? saved.spec.purchase_price_eur : byId[value].purchase_price_eur;
      v.overrides = {};
      v.query = "";
      resolveSide(side);
      if (wasSaved !== !!saved) {
        buildVehicleBody(side);
      } else {
        $("price-" + side)._show();
        refreshVehicleMeta(side);
        search.value = "";
        fill();
        close();
      }
      scheduleRender();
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
      entries.forEach(function (entry, index) {
        var selected = entry.id === v.catalogId;
        var row = el("div", {
          className: "model-row" + (selected ? " is-selected" : ""), id: "opt-" + side + "-" + index,
          role: "option", "aria-selected": String(selected)
        });
        row.appendChild(el("span", { className: "model-name", text: entry.name }));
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
      count.textContent = entries.length ? plural(entries.length, "modèle", "modèles") : "";
    }

    fill();
    close();
    search.addEventListener("focus", open);
    search.addEventListener("click", open);
    search.addEventListener("input", function () { v.query = search.value; fill(); open(); });
    // La liste se referme dès que le focus quitte le bloc (clic ailleurs, Tab, autre champ).
    box.addEventListener("focusout", function (event) {
      if (!box.contains(event.relatedTarget)) close();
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
        var pick = entries[active < 0 ? 0 : active];
        if (pick) { event.preventDefault(); choose(pick.id); }
      }
    });
  }

  function buildCustomForm(side, body) {
    var v = state.vehicles[side];
    var nameId = "name-" + side, brandId = "brand-" + side, segId = "segment-" + side, ptId = "pt-" + side;

    var name = el("input", { type: "text", id: nameId, maxlength: "80", placeholder: side === "A" ? "ex. Ma future Twingo électrique" : "ex. Ma Clio actuelle" });
    name.value = v.custom.name;
    body.appendChild(el("div", { className: "field" }, [el("label", { for: nameId, text: "Nom du véhicule" }), name]));
    name.addEventListener("change", function () { v.custom.name = name.value.slice(0, 80); resolveSide(side); refreshVehicleMeta(side); scheduleRender(); });

    var row = el("div", { className: "grid-2" });
    var brand = el("select", { id: brandId });
    brand.appendChild(el("option", { value: "", text: "Autre / je ne sais pas" }));
    DATA.brands.forEach(function (b) { brand.appendChild(el("option", { value: b, text: b })); });
    brand.value = v.custom.brand;
    row.appendChild(el("div", { className: "field" }, [el("label", { for: brandId, text: "Marque" }), brand]));

    var segment = el("select", { id: segId });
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
      v.custom.brand = brand.value;
      v.custom.segment = segment.value;
      if (pt) v.custom.powertrain = pt.value;
      v.overrides = {};
      resolveSide(side);
      refreshVehicleMeta(side);
      scheduleRender();
    }
    brand.addEventListener("change", onBaseChange);
    segment.addEventListener("change", onBaseChange);
    if (pt) pt.addEventListener("change", onBaseChange);
  }

  function refreshVehicleMeta(side) {
    var v = state.vehicles[side];
    var spec = specOf(side);
    var badge = $("badge-" + side);
    if (badge) {
      var edited = Object.keys(v.overrides).length > 0;
      var level = v.resolved.fallback_level;
      var text = level === 0 ? "Mon véhicule enregistré"
        : level === 1 ? "Données du modèle (liste des modèles)"
        : v.resolved.source_label + ". Vous pouvez ajuster dans « Modifier les détails »";
      badge.textContent = text + (edited ? " · modifié par vous" : "");
      badge.className = "badge" + (level === 0 ? " personal" : level === 1 && !edited ? "" : " estimated");
    }
    var summary = $("summary-" + side);
    if (summary) {
      var parts = [];
      if (spec.powertrain === "EV") {
        parts.push(num1.format(spec.wltp_consumption) + " kWh/100 km");
        parts.push("batterie " + num0.format(spec.battery_capacity_kwh) + " kWh");
        parts.push("garantie batterie " + spec.battery_warranty_years + " ans ou " + num0.format(spec.battery_warranty_km) + " km");
        if (spec.eco_bonus_eur > 0) parts.push("aide " + eur.format(spec.eco_bonus_eur));
      } else {
        parts.push(POWERTRAIN_LABEL[spec.powertrain]);
        parts.push(num1.format(spec.wltp_consumption) + " L/100 km");
        if (spec.co2_malus_eur > 0) parts.push("malus " + eur.format(spec.co2_malus_eur));
      }
      summary.textContent = parts.join(" · ");
    }
    advancedFields(side).forEach(function (field) {
      var input = $("adv-" + side + "-" + field.key);
      if (input && input._show) input._show();
    });
    if (side === "A") $("battery-cost")._show();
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

  var holdPlugin = {
    id: "holdMarker",
    beforeDatasetsDraw: function (chart, args, opts) {
      if (opts.x === null || opts.x === undefined) return;
      var area = chart.chartArea;
      var x = chart.scales.x.getPixelForValue(opts.x);
      if (x <= area.left || x >= area.right) return;
      var ctx = chart.ctx;
      ctx.save();
      ctx.fillStyle = opts.shade;
      ctx.fillRect(x, area.top, area.right - x, area.bottom - area.top);
      ctx.strokeStyle = opts.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, area.top);
      ctx.lineTo(x, area.bottom);
      ctx.stroke();
      ctx.font = "500 11px Inter, system-ui, sans-serif";
      ctx.fillStyle = opts.color;
      ctx.textAlign = "left";
      ctx.textBaseline = "bottom";
      ctx.fillText(opts.label, x + 6, area.bottom - 4);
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

  function initCharts() {
    Chart.defaults.font.family = "Inter, system-ui, -apple-system, sans-serif";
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
              title: function (items) { var x = items[0].parsed.x; return x === 0 ? "Achat" : "Après " + plural(x, "an", "ans"); },
              label: function (item) { return " " + item.dataset.label + " : " + eur.format(Math.round(item.parsed.y)) + " dépensés"; },
              afterBody: function (items) {
                if (!lastChartResult) return "";
                var year = items[0].parsed.x;
                var row = lastChartResult.ev.rows[year];
                var lines = [];
                if (row && row.soh_pct !== null && year > 0) lines.push("État de la batterie : " + num0.format(row.soh_pct) + " %");
                if (row && row.battery_event === "paid") lines.push("Batterie remplacée cette année (à vos frais)");
                if (row && row.battery_event === "warranty") lines.push("Batterie remplacée gratuitement (garantie)");
                if (items.length === 2) {
                  var gap = items[1].parsed.y - items[0].parsed.y;
                  lines.push(gap >= 0
                    ? "L'électrique a coûté " + eur.format(Math.round(gap)) + " de moins"
                    : "L'électrique a coûté " + eur.format(Math.round(-gap)) + " de plus");
                }
                return lines;
              }
            }
          },
          breakevenMarker: { x: null, y: null, label: "" },
          holdMarker: { x: null, label: "" },
          endLabels: { enabled: true }
        }
      },
      plugins: [holdPlugin, breakevenPlugin, endLabelPlugin]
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
    applyChartColors(palette());

    var scheme = window.matchMedia("(prefers-color-scheme: dark)");
    if (scheme.addEventListener) scheme.addEventListener("change", function () { applyChartColors(palette()); render(); });
  }

  function applyChartColors(c) {
    Chart.defaults.color = c.text3;
    [charts.tco, charts.breakdown].forEach(function (chart) {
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
    plugins.holdMarker.color = c.text3;
    plugins.holdMarker.shade = c.grid + "66";
    plugins.endLabels.color = c.text2;
    charts.breakdown.options.plugins.barTotals.color = c.text;
  }

  // ================================================================== render

  function iceLabel(spec) { return POWERTRAIN_LABEL[spec.powertrain]; }

  function render() {
    if (!state) return;
    try {
      var sc = scenario(state.horizon);
      var evSpec = specOf("A");
      var iceSpec = specOf("B");
      var result = TCO.compare(evSpec, iceSpec, sc, state.params);
      var chartResult = state.chartYears === state.horizon
        ? result
        : TCO.compare(evSpec, iceSpec, scenario(state.chartYears), state.params);
      lastResult = result;
      lastChartResult = chartResult;
      $("load-error").hidden = true;
      renderControlsReadout(sc);
      renderKpis(chartResult, scenario(state.chartYears), evSpec, iceSpec);
      renderTcoChart(chartResult, sc, evSpec, iceSpec);
      renderBreakdown(result, sc, iceSpec);
      renderTable(result, sc, iceSpec);
    } catch (error) {
      showError("<strong>Calcul impossible avec ces paramètres.</strong> " + escapeHtml(error.message));
    }
  }

  function renderControlsReadout(sc) {
    $("horizon-out").textContent = plural(sc.horizon_years, "an", "ans");
    $("chart-years-out").textContent = plural(state.chartYears, "an", "ans");
    $("home-share-out").textContent = state.homeShare + " %";
    $("dc-share-out").textContent = state.dcShare + " %";
    $("soh-out").textContent = state.soh + " %";
    $("annual-km-num")._show();
    var price = TCO.energyUnitPrice({ powertrain: "EV" }, sc, state.params);
    $("mix-summary").textContent =
      "Maison " + Math.round(sc.home_share * 100) + " % · bornes publiques " + Math.round(sc.public_ac_share * 100) +
      " % · bornes rapides " + Math.round(sc.fast_dc_share * 100) + " %  →  environ " + num2.format(price) + " € le kWh";
  }

  function renderKpis(result, sc, evSpec, iceSpec) {
    var b = result.breakeven;
    var years = plural(sc.horizon_years, "an", "ans");
    if (!b.reached) {
      $("kpi-breakeven").textContent = "Pas en " + years;
      $("kpi-breakeven-sub").textContent = "Il reste " + eur.format(Math.round(b.gap_at_horizon_eur)) + " d'écart au bout de " + years + " (" + num0.format(sc.annual_km) + " km/an)";
    } else if (b.years === 0) {
      $("kpi-breakeven").textContent = "Dès l'achat";
      $("kpi-breakeven-sub").textContent = "L'électrique coûte moins cher dès le départ";
    } else {
      $("kpi-breakeven").textContent = durationLabel(b.whole_years, b.months);
      $("kpi-breakeven-sub").textContent = "soit environ " + num0.format(Math.round(b.km / 100) * 100) + " km parcourus";
    }

    var savings = result.savings_at_horizon_eur;
    var resale = sc.cost_basis === "NET_OF_RESALE" ? ", revente déduite" : "";
    $("kpi-savings-title").textContent = savings >= 0 ? "Économie totale" : "Surcoût de l'électrique";
    $("kpi-savings").textContent = eur.format(Math.round(Math.abs(savings)));
    $("kpi-savings-sub").textContent = (savings >= 0 ? "avec l'électrique" : "par rapport à la voiture " + iceLabel(iceSpec).toLowerCase()) +
      ", sur " + years + resale;

    $("kpi-monthly").innerHTML =
      '<span><i class="series-key series-ev"></i>Électrique <b>' + eur.format(Math.round(result.monthly_cost_ev_eur)) + "</b></span>" +
      '<span><i class="series-key series-ice"></i>' + iceLabel(iceSpec) + " <b>" + eur.format(Math.round(result.monthly_cost_ice_eur)) + "</b></span>";
    $("kpi-monthly-sub").textContent = "par mois, achat compris" + resale;

    var ev = result.ev;
    var lastSoh = ev.rows[ev.rows.length - 1].soh_pct;
    if (ev.battery_replacement_year === null) {
      $("kpi-battery").textContent = "Pas de remplacement";
      $("kpi-battery-sub").textContent = "Elle garde environ " + num0.format(lastSoh) + " % de sa capacité après " + years;
    } else if (ev.battery_replacement_covered) {
      $("kpi-battery").textContent = "Remplacée gratuitement";
      $("kpi-battery-sub").textContent = "vers l'année " + ev.battery_replacement_year + ", grâce à la garantie du constructeur";
    } else {
      $("kpi-battery").textContent = "À changer vers l'an " + ev.battery_replacement_year;
      var cost = evSpec.battery_replacement_cost_eur;
      $("kpi-battery-sub").textContent = eur.format(cost) + " à votre charge (garantie terminée)" +
        (sc.cost_mode === "SMOOTHED" ? ", soit " + eur.format(Math.round(cost / sc.horizon_years)) + " par an une fois réparti" : "");
    }
  }

  function seriesOf(projection, basis) {
    return projection.rows.map(function (row) {
      return { x: row.year, y: basis === "NET_OF_RESALE" ? row.net_tco_eur : row.cumulative_tco_eur };
    });
  }

  function shortLabel(spec) { return spec.label.length > 42 ? spec.label.slice(0, 40) + "…" : spec.label; }

  function renderTcoChart(result, sc, evSpec, iceSpec) {
    var chart = charts.tco;
    var years = result.scenario.horizon_years;
    var evPoints = seriesOf(result.ev, sc.cost_basis);
    var icePoints = seriesOf(result.ice, sc.cost_basis);
    var ds = chart.data.datasets;
    ds[0].data = evPoints;
    ds[1].data = icePoints;
    ds[0].label = "Électrique — " + shortLabel(evSpec);
    ds[1].label = iceLabel(iceSpec) + " — " + shortLabel(iceSpec);
    ds[1].endLabel = iceLabel(iceSpec);
    ds[0].pointRadius = result.ev.rows.map(function (row) {
      return row.battery_event !== "none" && sc.cost_mode === "CASH_FLOW" ? 5 : 0;
    });
    ds[1].pointRadius = 0;
    chart.options.scales.x.max = years;

    var marker = chart.options.plugins.breakevenMarker;
    var b = result.breakeven;
    if (b.reached && b.years > 0) {
      var t = b.years, i = Math.floor(t), frac = t - i;
      var next = evPoints[Math.min(i + 1, evPoints.length - 1)].y;
      marker.x = t;
      marker.y = evPoints[i].y + (next - evPoints[i].y) * frac;
      marker.label = "Rentable après " + durationLabel(b.whole_years, b.months);
    } else {
      marker.x = null;
    }
    var hold = chart.options.plugins.holdMarker;
    var showHold = sc.horizon_years < years;
    hold.x = showHold ? sc.horizon_years : null;
    hold.label = "Vous la gardez " + plural(sc.horizon_years, "an", "ans");
    $("legend-hold").hidden = !showHold;
    chart.update();

    $("legend-ev").textContent = "Électrique — " + evSpec.label;
    $("legend-ice").textContent = iceLabel(iceSpec) + " — " + iceSpec.label;
    $("tco-title").textContent = sc.cost_basis === "NET_OF_RESALE"
      ? "Total dépensé, revente déduite"
      : "Total dépensé au fil des années";
    $("tco-caption").textContent = MODE_LABEL[sc.cost_mode] + " · " + num0.format(sc.annual_km) + " km/an · " +
      TRIP_LABEL[sc.trip_profile] + " · « Achat » = prix payé, aides déduites" +
      (sc.cost_mode === "SMOOTHED" && years !== sc.horizon_years ? " · grosses dépenses réparties sur " + plural(years, "an", "ans") : "");
    $("chart-tco").setAttribute("aria-label",
      "Total dépensé sur " + years + " ans. Électrique : " + eur.format(Math.round(evPoints[evPoints.length - 1].y)) +
      ", " + iceLabel(iceSpec).toLowerCase() + " : " + eur.format(Math.round(icePoints[icePoints.length - 1].y)) + ". " +
      (marker.x === null ? "Pas de point de rentabilité sur la période." : marker.label + "."));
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
    var components = [
      { label: "Achat (aides déduites)", color: c.purchase, values: [result.ev.net_purchase_cost_eur, result.ice.net_purchase_cost_eur] },
      { label: "Recharge / carburant", color: c.energy, values: [sumRows(result.ev, "energy_eur"), sumRows(result.ice, "energy_eur")] },
      { label: "Entretien & réparations", color: c.maintenance, values: [sumRows(result.ev, "maintenance"), sumRows(result.ice, "maintenance")] },
      { label: "Batterie", color: c.battery, values: [sumRows(result.ev, "battery_eur"), 0] }
    ];
    if (sc.cost_basis === "NET_OF_RESALE") {
      var lastEv = result.ev.rows[result.ev.rows.length - 1], lastIce = result.ice.rows[result.ice.rows.length - 1];
      components.push({ label: "Revente (déduite)", color: c.resale, values: [-lastEv.residual_value_eur, -lastIce.residual_value_eur] });
    }
    var positives = components.filter(function (cmp) { return cmp.values.some(function (v) { return v > 0; }); });
    var chart = charts.breakdown;
    chart.data.labels = ["A · Électrique", "B · " + iceLabel(iceSpec)];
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
      return cmp.label + " : électrique " + eur.format(Math.round(cmp.values[0])) + ", " + iceLabel(iceSpec).toLowerCase() + " " + eur.format(Math.round(cmp.values[1]));
    }).join(" ; "));
  }

  function tableRows(result, sc) {
    var net = sc.cost_basis === "NET_OF_RESALE";
    return result.ev.rows.map(function (evRow, index) {
      var iceRow = result.ice.rows[index];
      var evTotal = net ? evRow.net_tco_eur : evRow.cumulative_tco_eur;
      var iceTotal = net ? iceRow.net_tco_eur : iceRow.cumulative_tco_eur;
      return { year: evRow.year, km: evRow.cumulative_km, ev: evRow, ice: iceRow, evTotal: evTotal, iceTotal: iceTotal, gap: iceTotal - evTotal };
    });
  }

  function renderTable(result, sc, iceSpec) {
    var totalLabel = sc.cost_basis === "NET_OF_RESALE" ? "Total (revente déduite)" : "Total dépensé";
    var head =
      '<thead><tr class="group"><th></th><th></th><th colspan="5" class="sep">Électrique (A)</th><th colspan="4" class="sep">' +
      escapeHtml(iceLabel(iceSpec)) + ' (B)</th><th class="sep"></th></tr>' +
      '<tr><th scope="col">Année</th><th scope="col">Km parcourus</th>' +
      '<th scope="col" class="sep">Recharge</th><th scope="col">Entretien</th><th scope="col">Batterie</th>' +
      '<th scope="col" title="Capacité restante de la batterie">État batterie</th><th scope="col">' + totalLabel + "</th>" +
      '<th scope="col" class="sep">Carburant</th><th scope="col">Entretien</th><th scope="col">Dépenses de l\'année</th><th scope="col">' + totalLabel + "</th>" +
      '<th scope="col" class="sep">Économie élec.</th></tr></thead>';
    var body = tableRows(result, sc).map(function (r) {
      var evMaint = r.ev.maintenance_base_eur + r.ev.maintenance_events_eur;
      var iceMaint = r.ice.maintenance_base_eur + r.ice.maintenance_events_eur;
      var batteryCell = r.ev.battery_event === "warranty" ? "gratuite" : eur.format(Math.round(r.ev.battery_eur));
      var batteryClass = r.ev.battery_event !== "none" ? ' class="event"' : "";
      return '<tr><th scope="row">' + (r.year === 0 ? "Achat" : r.year) + "</th><td>" + num0.format(r.km) + "</td>" +
        '<td class="sep">' + eur.format(Math.round(r.ev.energy_eur)) + "</td><td>" + eur.format(Math.round(evMaint)) + "</td>" +
        "<td" + batteryClass + ">" + batteryCell + "</td><td>" + (r.ev.soh_pct === null ? "—" : num0.format(r.ev.soh_pct) + " %") + "</td>" +
        "<td>" + eur.format(Math.round(r.evTotal)) + "</td>" +
        '<td class="sep">' + eur.format(Math.round(r.ice.energy_eur)) + "</td><td>" + eur.format(Math.round(iceMaint)) + "</td>" +
        "<td>" + eur.format(Math.round(r.ice.annual_cost_eur)) + "</td><td>" + eur.format(Math.round(r.iceTotal)) + "</td>" +
        '<td class="sep' + (r.gap >= 0 ? " neg" : "") + '">' + signedEur(r.gap) + "</td></tr>";
    }).join("");
    $("year-table").innerHTML = head + "<tbody>" + body + "</tbody>";
    $("table-caption").textContent = MODE_LABEL[sc.cost_mode] + " · montants de chaque année, hausse des prix comprise · " +
      "« Économie élec. » positive = l'électrique a coûté moins cher jusque-là.";
  }

  // ================================================================== CSV export

  function exportCsv() {
    if (!lastResult) return;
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
      bonus_cap: eur.format(incentives.ev_bonus_price_cap_eur)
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
