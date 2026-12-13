/**
 * Déclic Électrique — moteur TCO côté navigateur.
 *
 * Miroir ligne à ligne de src/models/tco_engine.py et src/models/fallback.py :
 * même ordre des opérations flottantes, mêmes noms de champs (snake_case) en sortie.
 * Vérifié à 0,01 € près par tests/test_js_parity.py (exécuté dans QuickJS).
 * Aucune dépendance au DOM : utilisable dans le navigateur comme dans un moteur JS nu.
 */
(function (root) {
  "use strict";

  // ------------------------------------------------------------------ energy

  function energyUnitPrice(vehicle, scenario, params) {
    if (vehicle.powertrain === "EV") {
      var prices = params.tariffs.electricity_eur_per_kwh;
      var home = scenario.home_tariff === "OFF_PEAK" ? prices.home_off_peak : prices.home_base;
      return (
        scenario.home_share * home +
        scenario.public_ac_share * prices.public_ac +
        scenario.fast_dc_share * prices.fast_dc
      );
    }
    return params.tariffs.fuel_eur_per_liter[vehicle.powertrain];
  }

  function realConsumption(vehicle, scenario, params) {
    var trip = params.tariffs.trip_factors;
    if (vehicle.powertrain === "EV") {
      var factorEv = trip.EV[scenario.trip_profile];
      return vehicle.wltp_consumption * vehicle.real_world_factor * factorEv * (1 + params.tariffs.charging_losses);
    }
    var factorIce = trip.ICE[scenario.trip_profile];
    return vehicle.wltp_consumption * vehicle.real_world_factor * factorIce;
  }

  function realRangeKm(vehicle, scenario, params) {
    if (vehicle.powertrain !== "EV") return null;
    var factor = params.tariffs.trip_factors.EV[scenario.trip_profile];
    return (vehicle.battery_capacity_kwh * 100) / (vehicle.wltp_consumption * vehicle.real_world_factor * factor);
  }

  // ------------------------------------------------------------------ maintenance

  function servicesDue(event, year, cumulativeKm) {
    var byKm = event.interval_km ? Math.floor(cumulativeKm / event.interval_km) : 0;
    var byYears = event.interval_years ? Math.floor(year / event.interval_years) : 0;
    return Math.max(byKm, byYears);
  }

  function failureProbability(event, cumulativeKm) {
    if (cumulativeKm <= event.onset_km) return 0.0;
    return 1 - Math.exp(-(cumulativeKm - event.onset_km) / event.scale_km);
  }

  function eventAmount(event, year, annualKm) {
    var kmNow = annualKm * year;
    var kmBefore = annualKm * (year - 1);
    if (event.kind === "periodic") {
      var count = servicesDue(event, year, kmNow) - servicesDue(event, year - 1, kmBefore);
      return count * event.cost_eur;
    }
    return event.cost_eur * (failureProbability(event, kmNow) - failureProbability(event, kmBefore));
  }

  // ------------------------------------------------------------------ battery & value

  function sohLoss(ageYears, kmSince, rangeKm, fastDcShare, params) {
    var battery = params.rules.battery;
    var calendar = battery.alpha_cal * Math.pow(ageYears, battery.calendar_exponent);
    var cycles = kmSince / rangeKm;
    return calendar + battery.beta_cyc * cycles * (1 + battery.dc_stress_factor * fastDcShare);
  }

  function residualValue(netPurchase, residual5y, year, cumulativeKm, params) {
    var dep = params.rules.depreciation;
    var kmFactor = 1 - (dep.km_penalty_per_10k * (cumulativeKm - dep.reference_km_per_year * year)) / 10000;
    kmFactor = Math.min(Math.max(kmFactor, dep.km_factor_min), dep.km_factor_max);
    return netPurchase * Math.pow(residual5y, year / 5) * kmFactor;
  }

  function total(values) {
    var sum = 0.0;
    for (var i = 0; i < values.length; i++) sum += values[i];
    return sum;
  }

  // ------------------------------------------------------------------ projection

  function simulateVehicle(vehicle, scenario, params) {
    var horizon = scenario.horizon_years;
    var annualKm = scenario.annual_km;
    var rules = params.rules;
    var inflation = params.tariffs.inflation;
    var isEv = vehicle.powertrain === "EV";

    var netPurchase = vehicle.purchase_price_eur - vehicle.eco_bonus_eur + vehicle.co2_malus_eur;
    var unitPrice = energyUnitPrice(vehicle, scenario, params);
    var consumption = realConsumption(vehicle, scenario, params);
    var rangeKm = realRangeKm(vehicle, scenario, params);
    var slope = rules.age_slope[isEv ? "EV" : "ICE"];
    var mu = vehicle.brand_maintenance_multiplier;
    var segmentMultiplier = rules.segment_cost_multipliers[vehicle.segment];
    var events = rules.events.filter(function (e) {
      return e.powertrains.indexOf(vehicle.powertrain) !== -1;
    });

    var energy = [], base = [], wear = [], battery = [], soh = [], batteryEvents = [];
    var lastReplacement = 0;
    var replacementYear = null;
    var replacementCovered = null;
    var replacementTrigger = null;
    var batteryRule = scenario.battery_rule || "WEAR";
    var maxAge = scenario.battery_max_age_years === undefined ? 10 : scenario.battery_max_age_years;
    var useWear = batteryRule !== "AGE";
    var useAge = batteryRule !== "WEAR";

    for (var year = 1; year <= horizon; year++) {
      var kmNow = annualKm * year;
      var energyInflation = Math.pow(1 + inflation.energy, year - 1);
      var maintenanceInflation = Math.pow(1 + inflation.maintenance, year - 1);

      energy.push(((annualKm * consumption) / 100) * unitPrice * energyInflation);
      base.push(vehicle.annual_base_maintenance_eur * mu * (1 + slope * year) * maintenanceInflation);

      var wearCost = 0.0;
      for (var k = 0; k < events.length; k++) {
        wearCost += eventAmount(events[k], year, annualKm) * segmentMultiplier * mu * maintenanceInflation;
      }
      wear.push(wearCost);

      var batteryCost = 0.0, sohValue = null, batteryEvent = "none";
      if (isEv) {
        var kmSince = kmNow - annualKm * lastReplacement;
        sohValue = 100 - sohLoss(year - lastReplacement, kmSince, rangeKm, scenario.fast_dc_share, params);
        var worn = useWear && sohValue < scenario.soh_threshold;
        var aged = useAge && year - lastReplacement >= maxAge;
        if (worn || aged) {
          // la garantie ne paie qu'une batterie usée ; un changement planifié est toujours à la charge du propriétaire
          var covered = worn && year <= vehicle.battery_warranty_years && kmNow <= vehicle.battery_warranty_km;
          batteryEvent = covered ? "warranty" : "paid";
          batteryCost = covered ? 0.0 : vehicle.battery_replacement_cost_eur;
          lastReplacement = year;
          if (replacementYear === null) {
            replacementYear = year;
            replacementCovered = covered;
            replacementTrigger = worn ? "wear" : "age";
          }
        }
      }
      battery.push(batteryCost);
      soh.push(sohValue);
      batteryEvents.push(batteryEvent);
    }

    if (scenario.cost_mode === "SMOOTHED") {
      var wearShare = total(wear) / horizon;
      var batteryShare = total(battery) / horizon;
      for (var s = 0; s < horizon; s++) {
        wear[s] = wearShare;
        battery[s] = batteryShare;
      }
    }

    var value0 = residualValue(netPurchase, vehicle.residual_value_5y_pct, 0, 0, params);
    var rows = [{
      year: 0, cumulative_km: 0, energy_eur: 0, maintenance_base_eur: 0, maintenance_events_eur: 0,
      battery_eur: 0, annual_cost_eur: 0, cumulative_tco_eur: netPurchase,
      residual_value_eur: value0, net_tco_eur: netPurchase - value0,
      soh_pct: isEv ? 100.0 : null, battery_event: "none"
    }];
    var cumulative = netPurchase;
    for (var i = 0; i < horizon; i++) {
      var y = i + 1;
      var annual = energy[i] + base[i] + wear[i] + battery[i];
      cumulative += annual;
      var value = residualValue(netPurchase, vehicle.residual_value_5y_pct, y, annualKm * y, params);
      rows.push({
        year: y, cumulative_km: annualKm * y, energy_eur: energy[i], maintenance_base_eur: base[i],
        maintenance_events_eur: wear[i], battery_eur: battery[i], annual_cost_eur: annual,
        cumulative_tco_eur: cumulative, residual_value_eur: value, net_tco_eur: cumulative - value,
        soh_pct: soh[i], battery_event: batteryEvents[i]
      });
    }

    return {
      vehicle_id: vehicle.vehicle_id,
      powertrain: vehicle.powertrain,
      net_purchase_cost_eur: netPurchase,
      energy_unit_price: unitPrice,
      real_consumption_per_100km: consumption,
      real_range_km: rangeKm,
      rows: rows,
      battery_replacement_year: replacementYear,
      battery_replacement_covered: replacementCovered,
      battery_replacement_trigger: replacementTrigger
    };
  }

  // ------------------------------------------------------------------ break-even

  function tcoSeries(projection, basis) {
    return projection.rows.map(function (row) {
      return basis === "NET_OF_RESALE" ? row.net_tco_eur : row.cumulative_tco_eur;
    });
  }

  // Les séries sont des dépenses cumulées. gapAtHorizon (élec. - thermique) remplace l'écart final quand la
  // revente est déduite à la toute fin : si les courbes ne se sont pas croisées mais que la revente rend
  // l'électrique moins chère, la bascule est placée à l'horizon, au moment de la revente.
  function breakeven(evSeries, iceSeries, annualKm, gapAtHorizon) {
    var diff = evSeries.map(function (e, idx) { return e - iceSeries[idx]; });
    var horizon = diff.length - 1;
    var gap = gapAtHorizon === undefined || gapAtHorizon === null ? diff[horizon] : gapAtHorizon;
    if (gap > 0) {
      return { reached: false, years: null, whole_years: null, months: null, km: null, gap_at_horizon_eur: gap };
    }
    var crossing = null;
    for (var year = 1; year <= horizon; year++) {
      if (diff[year - 1] > 0 && diff[year] <= 0) crossing = year;
    }
    var years;
    if (diff[horizon] > 0) {
      years = horizon; // moins chère seulement une fois la revente encaissée
    } else if (crossing === null) {
      years = 0.0;
    } else {
      var before = diff[crossing - 1], after = diff[crossing];
      years = crossing - 1 + before / (before - after);
    }
    var totalMonths = Math.floor(years * 12 + 0.5);
    return {
      reached: true,
      years: years,
      whole_years: Math.floor(totalMonths / 12),
      months: totalMonths % 12,
      km: years * annualKm,
      gap_at_horizon_eur: gap
    };
  }

  function compare(ev, ice, scenario, params) {
    if (ev.powertrain !== "EV" || ice.powertrain === "EV") {
      throw new Error("compare() attend un véhicule électrique (A) et un véhicule thermique (B)");
    }
    var evProjection = simulateVehicle(ev, scenario, params);
    var iceProjection = simulateVehicle(ice, scenario, params);
    // Les courbes de dépenses sont toujours cumulées ; la revente ne se retire qu'à la toute fin.
    var evCash = tcoSeries(evProjection, "CASH");
    var iceCash = tcoSeries(iceProjection, "CASH");
    var evSeries = tcoSeries(evProjection, scenario.cost_basis);
    var iceSeries = tcoSeries(iceProjection, scenario.cost_basis);
    var evTotal = evSeries[evSeries.length - 1];
    var iceTotal = iceSeries[iceSeries.length - 1];
    var months = 12 * scenario.horizon_years;
    return {
      scenario: scenario,
      ev: evProjection,
      ice: iceProjection,
      breakeven: breakeven(evCash, iceCash, scenario.annual_km, evTotal - iceTotal),
      savings_at_horizon_eur: iceTotal - evTotal,
      monthly_cost_ev_eur: evTotal / months,
      monthly_cost_ice_eur: iceTotal / months
    };
  }

  // ------------------------------------------------------------------ fallback cascade

  var POWERTRAIN_LABELS = { EV: "Électrique", ESSENCE: "Essence", DIESEL: "Diesel" };
  var SEGMENT_LABELS = { Citadine: "Citadine", Compacte: "Compacte", Berline: "Berline", SUV_Familial: "SUV familial" };
  var SEGMENT_PLURALS = { Citadine: "citadines", Compacte: "compactes", Berline: "berlines", SUV_Familial: "SUV familiaux" };
  var POWERTRAIN_PLURALS = { EV: "électriques", ESSENCE: "essence", DIESEL: "diesel" };
  var SPEC_FIELDS = [
    "vehicle_id", "label", "brand", "segment", "powertrain", "purchase_price_eur", "eco_bonus_eur",
    "co2_malus_eur", "wltp_consumption", "real_world_factor", "battery_capacity_kwh",
    "battery_replacement_cost_eur", "battery_warranty_years", "battery_warranty_km",
    "annual_base_maintenance_eur", "brand_maintenance_multiplier", "residual_value_5y_pct"
  ];

  function findBenchmark(benchmarks, level, brand, segment, powertrain) {
    for (var i = 0; i < benchmarks.length; i++) {
      var row = benchmarks[i];
      if (row.level === level && row.brand === brand && row.segment === segment && row.powertrain === powertrain) {
        return row;
      }
    }
    return null;
  }

  function resolveVehicle(request, catalog, benchmarks, params) {
    if (request.catalog_vehicle_id) {
      var record = null;
      for (var i = 0; i < catalog.length; i++) {
        if (catalog[i].vehicle_id === request.catalog_vehicle_id) { record = catalog[i]; break; }
      }
      if (record !== null) {
        var exact = {};
        SPEC_FIELDS.forEach(function (f) { exact[f] = record[f]; });
        exact.purchase_price_eur = request.purchase_price_eur;
        return { spec: exact, fallback_level: 1, source_label: "Catalogue constructeur" };
      }
    }

    var powertrain = request.powertrain, segment = request.segment;
    var brandRule = request.brand ? params.rules.brands[request.brand] || null : null;
    var ptLabel = POWERTRAIN_LABELS[powertrain];
    var segLabel = SEGMENT_LABELS[segment];
    var group = SEGMENT_PLURALS[segment] + " " + POWERTRAIN_PLURALS[powertrain];

    var candidates = [];
    if (brandRule !== null) {
      candidates.push([2, findBenchmark(benchmarks, "BRAND_SEGMENT", request.brand, segment, powertrain),
        "moyenne des " + group + " " + request.brand + " du catalogue"]);
    }
    candidates.push([3, findBenchmark(benchmarks, "SEGMENT", null, segment, powertrain),
      "moyenne des " + group + " du catalogue"]);
    candidates.push([4, findBenchmark(benchmarks, "MARKET", null, null, powertrain), "moyenne des voitures " + POWERTRAIN_PLURALS[powertrain] + " du catalogue"]);

    var chosen = null;
    for (var c = 0; c < candidates.length; c++) {
      if (candidates[c][1] !== null) { chosen = candidates[c]; break; }
    }
    if (chosen === null) throw new Error("Aucune référence disponible pour la motorisation " + powertrain);
    var bench = chosen[1];

    var isEv = powertrain === "EV";
    var incentives = params.tariffs.purchase_incentives;
    var bonus = isEv && request.purchase_price_eur <= incentives.ev_bonus_price_cap_eur
      ? incentives.default_ev_bonus_eur : 0.0;
    var multiplier = brandRule !== null ? brandRule.maintenance_multiplier : bench.brand_maintenance_multiplier;
    var brandLabel = request.brand ? request.brand : "Autre";
    var spec = {
      vehicle_id: isEv ? "CUSTOM-EV" : "CUSTOM-ICE",
      label: request.name || brandLabel + " " + segLabel + " " + ptLabel + " (personnalisé)",
      brand: brandLabel,
      segment: segment,
      powertrain: powertrain,
      purchase_price_eur: request.purchase_price_eur,
      eco_bonus_eur: bonus,
      co2_malus_eur: isEv ? 0.0 : bench.co2_malus_eur,
      wltp_consumption: bench.wltp_consumption,
      real_world_factor: bench.real_world_factor,
      battery_capacity_kwh: bench.battery_capacity_kwh,
      battery_replacement_cost_eur: bench.battery_replacement_cost_eur,
      battery_warranty_years: Math.floor(bench.battery_warranty_years + 0.5),
      battery_warranty_km: Math.floor(bench.battery_warranty_km + 0.5),
      annual_base_maintenance_eur: bench.annual_base_maintenance_eur,
      brand_maintenance_multiplier: multiplier,
      residual_value_5y_pct: bench.residual_value_5y_pct
    };
    return { spec: spec, fallback_level: chosen[0], source_label: "Estimation : " + chosen[2] };
  }

  root.TCO = {
    energyUnitPrice: energyUnitPrice,
    realConsumption: realConsumption,
    realRangeKm: realRangeKm,
    simulateVehicle: simulateVehicle,
    tcoSeries: tcoSeries,
    breakeven: breakeven,
    compare: compare,
    resolveVehicle: resolveVehicle,
    SPEC_FIELDS: SPEC_FIELDS
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
