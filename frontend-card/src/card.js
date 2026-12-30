class SnmpSwitchManagerCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;

        // SNMP Switch Manager devices (device registry)
        this._snmpDevices = null; // [{id,name,prefix}]
        this._loadingDevices = false;
    this._config = null;
    this._hasHass = false;
    this._hasConfig = false;
    this._rendered = false;

    // Registries / scoping
    this._entityReg = null;
    this._deviceReg = null;
    this._anchorDeviceId = null;

    // Persist modal AND its stylesheet across renders
    this._modalEl = null;
    this._modalStyle = null;
  
    // Bandwidth graph modal state (kept outside normal render cycle to avoid chart redraw/jitter)
    this._graphModalEl = null;
    this._bandwidthGraphModalRoot = null;
    this._bandwidthGraphModalStyle = null;
    this._graphCardEl = null;
    this._freezeRenderWhileGraphOpen = false;
    this._freezeRenderWhileDragging = false;

    // Calibration persistence (localStorage)
    this._calibPersistT = null;


    // Editor draft values to prevent re-render from clobbering input while typing
    this._draftValues = {};
    this._editingFields = new Set();
    // Background image aspect cache (for Panel width = 0 autosizing without stretching)
    this._bgAspectByUrl = new Map();   // url -> aspect (w/h)
    this._bgAspectLoading = new Set(); // urls in flight

    // Async render lock and frame debounce
    this._isRendering = false;
    this._renderPending = false;
    this._renderDebounce = null;
}


  connectedCallback() {
    // Lazily probe background image aspect ratio in the browser.
    try { this._maybeLoadBgAspect(); } catch (e) {}
  }

  disconnectedCallback() {
    if (this._renderDebounce) {
      cancelAnimationFrame(this._renderDebounce);
      this._renderDebounce = null;
    }
  }

  _maybeLoadBgAspect() {
    const url = String(this._config?.background_image || "").trim();
    if (!url) return;
    if (this._bgAspectByUrl.has(url)) return;
    if (this._bgAspectLoading.has(url)) return;
    if (typeof Image === "undefined") return;

    this._bgAspectLoading.add(url);
    const img = new Image();
    img.onload = () => {
      try {
        const w = Number(img.naturalWidth || img.width);
        const h = Number(img.naturalHeight || img.height);
        if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
          this._bgAspectByUrl.set(url, w / h);
          // Re-render now that we know the aspect.
          this.requestUpdate?.();
          this._safeRender();
        }
      } finally {
        this._bgAspectLoading.delete(url);
      }
    };
    img.onerror = () => { this._bgAspectLoading.delete(url); };
    // Use absolute URL resolution to match what the browser will load in CSS.
    try { img.src = new URL(url, window.location.href).toString(); }
    catch (e) { img.src = url; }
  }



_layoutEditorSessionKey() {
  const dev = String(this._config?.device || "all");
  const title = String(this._config?.title || "");
  return `ssm_layout_editor_closed:${dev}:${title}`;
}

_isLayoutEditorClosedBySession() {
  try { return sessionStorage.getItem(this._layoutEditorSessionKey()) === "1"; }
  catch (e) { return false; }
}

_clearLayoutEditorSessionClosed() {
  try { sessionStorage.removeItem(this._layoutEditorSessionKey()); } catch (e) {}
}

_setLayoutEditorSessionClosed() {
  try { sessionStorage.setItem(this._layoutEditorSessionKey(), "1"); } catch (e) {}
}

  setConfig(config) {
    config = _ssmNormalizeConfig(config);

    const prevCalib = this._isCalibrationEnabled();

    this._config = {
      title: config.title ?? "",
      view: (config.view === "panel" ? "panel" : "list"),

      // Port color representation: "state" (default) or "speed"
      color_mode: (config.color_mode === "speed") ? "speed" : "state",
      // Optional per-speed color overrides (keyed by normalized speed labels like "1 Gbps")
      show_all_speeds: config.show_all_speeds === true,
      speed_colors: (config.speed_colors && typeof config.speed_colors === "object" && !Array.isArray(config.speed_colors))
        ? { ...config.speed_colors }
        : null,
      // Optional per-state color overrides (Admin/Oper status)
      state_colors: (config.state_colors && typeof config.state_colors === "object" && !Array.isArray(config.state_colors))
        ? { ...config.state_colors }
        : null,



      ports_per_row: Number.isFinite(config.ports_per_row) ? Number(config.ports_per_row) : 24,
      panel_width: Number.isFinite(config.panel_width) ? Number(config.panel_width) : 740,
      // Port size is now controlled via Port scale + Layout Editor; keep internal base size.
      port_size: 18,
      horizontal_port_gap: Number.isFinite(Number(config.horizontal_port_gap)) ? Number(config.horizontal_port_gap) : 10,
      vertical_port_gap: Number.isFinite(Number(config.vertical_port_gap)) ? Number(config.vertical_port_gap) : 10,
      show_labels: config.show_labels !== false,
      label_numbers_only: config.label_numbers_only === true,
      label_numbers_from: (config.label_numbers_from === "port_name" || config.label_numbers_from === "index") ? config.label_numbers_from : "index",
      label_outline: config.label_outline === true,
      label_size: Number.isFinite(config.label_size) ? Number(config.label_size) : 8,
      label_position: (config.label_position === "above" || config.label_position === "inside" || config.label_position === "below" || config.label_position === "split")
        ? config.label_position
        : "below",

      // If true, hide all in-card Turn on/Turn off buttons (virtual interfaces + port popup)
      // for users who want a "view-only" card.
      hide_control_buttons: config.hide_control_buttons === true,

      // choose where Diagnostics/Virtual block appears
      info_position: (config.info_position === "below") ? "below" : "above",

      // Scoping
      anchor_entity: config.anchor_entity ?? null,
      device_name: config.device_name ?? null,
      device: config.device ?? null,
      unit: Number.isFinite(config.unit) ? Number(config.unit) : null,
      slot: Number.isFinite(config.slot) ? Number(config.slot) : null,
      ports: Array.isArray(config.ports) ? config.ports : null,

      // Diagnostics are auto-discovered (Hostname/Manufacturer/Model/Firmware/Uptime)
// Users can optionally reorder via diagnostics_order.
      diagnostics_order: (Array.isArray(config.diagnostics_order) && config.diagnostics_order.length)
        ? config.diagnostics_order
        : (Array.isArray(config.diagnostics) && config.diagnostics.length)
          ? (() => {
              const known = ["hostname","manufacturer","model","firmware_revision","uptime"];
              const out = [];
              for (const id of config.diagnostics) {
                const m = String(id).match(/_(hostname|manufacturer|model|firmware_revision|uptime)$/);
                if (m && !out.includes(m[1])) out.push(m[1]);
              }
              for (const k of known) if (!out.includes(k)) out.push(k);
              return out;
            })()
          : ["hostname","manufacturer","model","firmware_revision","uptime"],

      // Optional per-diagnostic enable/disable map.
      // Keys can be built-in diagnostic keys (hostname/model/...) or custom entity_ids.
      diagnostics_enabled: (config.diagnostics_enabled && typeof config.diagnostics_enabled === "object" && !Array.isArray(config.diagnostics_enabled))
        ? { ...config.diagnostics_enabled }
        : {},

      // Optional custom background image + port positioning (panel view only)
      background_image: (typeof config.background_image === "string" && config.background_image.trim()) ? config.background_image.trim() : null,
      // Ports offset is deprecated (Layout Editor replaces it).
      ports_offset_x: 0,
      ports_offset_y: 0,
      // Accept both legacy key (ports_scale) and the editor key (port_scale)
      ports_scale: Number.isFinite(config.port_scale)
        ? Number(config.port_scale)
        : (Number.isFinite(config.ports_scale) ? Number(config.ports_scale) : 1),
      port_positions: (config.port_positions && typeof config.port_positions === "object") ? config.port_positions : null,
      virtual_overrides: Array.isArray(config.virtual_overrides) ? config.virtual_overrides : ((typeof config.virtual_overrides === "string") ? config.virtual_overrides.split(",").map(s=>s.trim()).filter(Boolean) : null),
      physical_overrides: Array.isArray(config.physical_overrides) ? config.physical_overrides : ((typeof config.physical_overrides === "string") ? config.physical_overrides.split(",").map(s=>s.trim()).filter(Boolean) : null),
      physical_prefixes: (typeof config.physical_prefixes === "string") ? config.physical_prefixes : null,
      physical_regex: (typeof config.physical_regex === "string") ? config.physical_regex : null,

      calibration_mode: config.calibration_mode === true,

// Optional panel visibility
      hide_diagnostics: config.hide_diagnostics === true,
      hide_virtual_interfaces: config.hide_virtual_interfaces === true,
      // Port visibility
      hide_ports: Array.isArray(config.hide_ports) ? config.hide_ports : (typeof config.hide_ports === "string" ? config.hide_ports.split(",").map(s=>s.trim()).filter(Boolean) : []),

      // Label styling
      label_color: config.label_color ?? config.label_font_color ?? "",
      label_bg_color: config.label_bg_color ?? config.label_background_color ?? "",

      // Label options
      label_numbers_only: config.label_numbers_only === true,
      label_outline: config.label_outline === true,

      // Uplinks
      show_uplinks_separately: config.show_uplinks_separately === true,
      uplink_ports: Array.isArray(config.uplink_ports) ? config.uplink_ports : (typeof config.uplink_ports === "string" ? config.uplink_ports.split(",").map(s=>s.trim()).filter(Boolean) : []),
      // When Port colors = Speed: clicking a port can open the traffic graph instead of the port info modal
      speed_click_opens_graph: config.speed_click_opens_graph === true,

    };

    // If the user closed the Layout Editor overlay, keep it hidden until they toggle Layout Editor off/on.
    if (!this._config.calibration_mode) this._calibUiClosed = false;
    else if (!prevCalib && this._config.calibration_mode) this._calibUiClosed = false;

    // While the Layout Editor is open, HA's editor preview can recreate/re-render the card when
    // config fields change (e.g., port gap). If the user has unsaved layout work (Reset positions
    // or manual moves), persist a DRAFT to localStorage so the preview doesn't snap back to the
    // last saved layout.
    try {
      if (this._isCalibrationEnabled() && (this._calibDirty || this._calibAutoGridEnabled)) {
        this._persistCalibDraftToStorage();
      }
    } catch (e) {}

    this._safeRender();
}

  set hass(hass) {
    this._hass = hass;

    // If a port dialog is open, keep its elements in sync with live state
    if (this._modalEl && this._modalEntityId) {
      const st = hass?.states?.[this._modalEntityId];
      const btn = this._modalEl.querySelector('.ssm-modal-actions .btn.wide');
      if (btn && st) btn.textContent = this._buttonLabel(st);

      // Keep PoE status label and priority select in sync
      const baseObj = (this._modalEntityId || "").split(".")[1] || "";
      const poeEntityId = `switch.${baseObj}_poe`;
      const poePriorityEntityId = `select.${baseObj}_poe_priority`;

      const poeSt = hass?.states?.[poeEntityId];
      const poeLbl = this._modalEl.querySelector('.poe-status-label');
      if (poeLbl && poeSt) {
        const poeIsOn = (poeSt.state || "").toLowerCase() === "on";
        poeLbl.textContent = poeIsOn ? "PoE: Auto/On" : "PoE: Disabled/Off";
        const poeToggleBtn = this._modalEl.querySelector('[data-poe-toggle]');
        if (poeToggleBtn) {
          poeToggleBtn.textContent = poeIsOn ? "Turn off" : "Turn on";
        }
      }

      const poePriSel = this._modalEl.querySelector('.poe-priority-select');
      const poePriSt = hass?.states?.[poePriorityEntityId];
      if (poePriSel && poePriSt && !poePriSel.matches(':focus')) {
        poePriSel.value = poePriSt.state || "Low";
      }
    }

    // When the bandwidth graph is open, avoid wiping/rebuilding the DOM on every hass update.
    // That re-parenting causes the statistics-graph to constantly redraw.
    if (this._graphModalEl && this._freezeRenderWhileGraphOpen) {
      return;
    }

    // While in Layout Editor, Lovelace frequently triggers hass updates which cause the card
    // to rebuild its entire DOM. That rebuild cancels pointer capture (drag 'drops') and resets
    // the calibration JSON textarea scroll. Mirror the existing graph/modal strategy: freeze
    // renders during calibration and let the user finish positioning first.
    if (this._isCalibrationEnabled() && this._freezeRenderWhileCalibrationActive) {
      return;
    }

    // While drag-calibrating, don't re-render on hass churn (it cancels pointer capture and 'drops' the drag)
    if (this._freezeRenderWhileDragging) {
      return;
    }

    this._safeRender();
}

  getCardSize() { return 5; }


  _safeRender() {
    if (this._renderDebounce) return;
    this._renderDebounce = requestAnimationFrame(() => {
      this._renderDebounce = null;
      this._executeRender();
    });
  }

  async _executeRender() {
    if (this._isRendering) {
      this._renderPending = true;
      return;
    }
    this._isRendering = true;

    const _showErr = (err) => {
      // eslint-disable-next-line no-console
      console.error("SNMP Switch Manager Card render error:", err);
      const msg = (err && (err.stack || err.message)) ? String(err.stack || err.message) : String(err);
      try {
        this.shadowRoot.innerHTML = `
          <ha-card style="padding:12px;">
            <div style="font-weight:600; margin-bottom:8px;">SNMP Switch Manager Card error</div>
            <pre style="white-space:pre-wrap; font-size:12px; opacity:0.85;">${msg.replace(/</g,"&lt;")}</pre>
          </ha-card>`;
      } catch (e2) {}
    };

    try {
      await this._render();
    } catch (err) {
      _showErr(err);
    } finally {
      this._isRendering = false;
      if (this._renderPending) {
        this._renderPending = false;
        this._safeRender();
      }
    }
  }


  // ---------- registries ----------
  async _ensureRegistries() {
    if (!this._hass) return;
    const tasks = [];
    if (!this._entityReg)
      tasks.push(this._hass.callWS({ type: "config/entity_registry/list" }).then(r => this._entityReg = r));
    if (!this._deviceReg)
      tasks.push(this._hass.callWS({ type: "config/device_registry/list" }).then(r => this._deviceReg = r));
    if (tasks.length) await Promise.all(tasks).catch(()=>{});
  }

  _deviceIdForEntity(entity_id) {
    const row = this._entityReg?.find(e => e.entity_id === entity_id);
    return row?.device_id ?? null;
  }

  async _resolveAnchorDeviceId() {
    if (!this._config.anchor_entity) return null;
    await this._ensureRegistries();
    this._anchorDeviceId = this._deviceIdForEntity(this._config.anchor_entity);
    return this._anchorDeviceId;
  }

  // ---------- helpers ----------
  _parseTriple(name) {
    const m = String(name).toUpperCase().match(/^([A-Z]{2})(\d+)\/(\d+)\/(\d+)$/);
    if (!m) return null;
    return { kind: m[1], unit: +m[2], slot: +m[3], port: +m[4] };
  }

  _kindPriority(k) {
    k = String(k || "").toUpperCase();
    return k === "GI" ? 0 : k === "TE" ? 1 : k === "TW" ? 2 : 3;
  }


  _inferDevicePrefix() {
    const cfg = this._config || {};
    if (cfg.device) return String(cfg.device);
    const ae = cfg.anchor_entity ? String(cfg.anchor_entity) : "";
    const ent = ae.includes(".") ? ae.split(".")[1] : "";
    // Try to infer prefix from common port naming patterns: <prefix>_<kind><...>
    const m = ent.match(/^(.+?)_[a-z0-9]+\d/i);
    if (m) return m[1];
    // Fallback: first token before first underscore
    return ent ? ent.split("_")[0] : "";
  }

  _getDiagnosticsEntityIds() {
    const H = this._hass?.states || {};
    const prefix = this._inferDevicePrefix();
    if (!prefix) return [];

    const diagPrefix = prefix.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");

    // Built-in diagnostic keys mapped to entity suffixes
    const builtin = ["hostname", "manufacturer", "model", "firmware_revision", "system_contact", "system_location", "uptime"];
    const aliasToBuiltin = {
      firmware: "firmware_revision",
      firmware_revision: "firmware_revision",
      contact: "system_contact",
      system_contact: "system_contact",
      location: "system_location",
      system_location: "system_location"
    };

    const rawOrder = (Array.isArray(this._config?.diagnostics_order) && this._config.diagnostics_order.length)
      ? this._config.diagnostics_order
      : ["hostname", "manufacturer", "model", "firmware_revision", "uptime"];

    const enabledMap = (this._config?.diagnostics_enabled && typeof this._config.diagnostics_enabled === "object")
      ? this._config.diagnostics_enabled
      : {};

    const hasCustomOrder = (Array.isArray(this._config?.diagnostics_order) && this._config.diagnostics_order.length) ||
                            (Array.isArray(this._config?.diagnostics) && this._config.diagnostics.length);

    const order = rawOrder;

    // Try to find consolidated device info sensor
    let devInfoEid = `sensor.${diagPrefix}_device_info`;
    if (!H[devInfoEid]) {
      devInfoEid = `sensor.${diagPrefix}_device_information`;
    }
    if (!H[devInfoEid]) {
      devInfoEid = `sensor.${prefix}_device_info`;
    }
    if (!H[devInfoEid]) {
      devInfoEid = `sensor.${prefix}_device_information`;
    }
    if (!H[devInfoEid]) {
      devInfoEid = Object.keys(H).find(k => 
        k.startsWith("sensor.") && 
        (k.includes(diagPrefix) || k.includes(prefix)) && 
        (k.endsWith("_device_info") || k.endsWith("_device_information"))
      ) || null;
    }

    const out = [];
    for (const raw of order) {
      const key = String(raw || "").trim();
      if (!key) continue;

      // Skip disabled
      if (enabledMap[key] === false) continue;

      // Attribute-backed diagnostic: "sensor.x#Attribute Name"
      if (key.includes("#") && key.includes(".")) {
        const [eid, attr] = key.split("#");
        const st = H[eid];
        const v = st?.attributes?.[attr];
        if (st && v != null) out.push(key);
        continue;
      }

      // Custom entity_id (e.g. sensor.some_sensor)
      if (key.includes(".")) {
        if (H[key]) out.push(key);
        continue;
      }

      const mapped = aliasToBuiltin[key] || key;
      if (!builtin.includes(mapped)) continue;
      if (enabledMap[mapped] === false) continue;

      // If we have the consolidated device info sensor, resolve to its attributes
      if (devInfoEid && H[devInfoEid]) {
        const attrMap = {
          hostname: "Hostname",
          manufacturer: "Manufacturer",
          model: "Model",
          firmware_revision: "Firmware Revision",
          system_contact: "System Contact",
          system_location: "System Location"
        };
        const attr = attrMap[mapped];
        if (attr) {
          // Verify attribute exists case-insensitively
          const attrs = H[devInfoEid].attributes || {};
          const actualKey = Object.keys(attrs).find(k => k.toLowerCase() === attr.toLowerCase());
          if (actualKey) {
            out.push(`${devInfoEid}#${actualKey}`);
            continue;
          }
        }
      }

      // Fallback: look for individual sensors (v0.5.x and earlier)
      const suffixes = {
        hostname: ["_hostname"],
        manufacturer: ["_manufacturer"],
        model: ["_model"],
        firmware_revision: ["_firmware_revision", "_firmware", "_firmware_version"],
        system_contact: ["_system_contact", "_contact"],
        system_location: ["_system_location", "_location"],
        uptime: ["_uptime"]
      };

      const targets = suffixes[mapped] || ["_" + mapped];
      let resolved = false;
      for (const suffix of targets) {
        const eid = `sensor.${diagPrefix}${suffix}`;
        if (H[eid]) {
          out.push(eid);
          resolved = true;
          break;
        }
        const eid2 = `sensor.${prefix}${suffix}`;
        if (H[eid2]) {
          out.push(eid2);
          resolved = true;
          break;
        }
      }
      if (!resolved) {
        // Try searching H for any key ending in the suffix
        for (const suffix of targets) {
          const eid = Object.keys(H).find(k => k.startsWith("sensor.") && (k.includes(diagPrefix) || k.includes(prefix)) && k.endsWith(suffix));
          if (eid) {
            out.push(eid);
            break;
          }
        }
      }
    }
    return out;
  }

  _stripDiagPrefix(name) {
    if (typeof name !== "string") return name;
    let s = String(name || "").trim();
    if (!s) return name;

    const prefix = this._inferDevicePrefix();
    if (!prefix) return name;

    const p = String(prefix || "").trim();
    const diagPrefix = p.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");
    const candidates = [];

    // Candidates derived from the inferred entity prefix
    if (p) {
      candidates.push(p);
      candidates.push(p.replace(/_/g, "-"));
      candidates.push(p.replace(/_/g, " "));
      candidates.push(p.replace(/_/g, "."));
      candidates.push(p.replace(/-/g, "_"));
      candidates.push(p.replace(/-/g, "."));
      candidates.push(p.replace(/-/g, " "));
    }
    if (diagPrefix && diagPrefix !== p) {
      candidates.push(diagPrefix);
      candidates.push(diagPrefix.replace(/_/g, "-"));
      candidates.push(diagPrefix.replace(/_/g, " "));
      candidates.push(diagPrefix.replace(/_/g, "."));
      candidates.push(diagPrefix.replace(/-/g, "_"));
      candidates.push(diagPrefix.replace(/-/g, "."));
      candidates.push(diagPrefix.replace(/-/g, " "));
    }

    // Also try the user-visible device name (when available)
    try {
      const dn = (typeof this._deviceDisplayNameByPrefix === "function") ? this._deviceDisplayNameByPrefix(p) : "";
      const d = String(dn || "").trim();
      if (d) {
        candidates.push(d);
        const dNorm = d.toLowerCase();
        const dSlug = dNorm.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
        const dUnd  = dNorm.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        if (dSlug) candidates.push(dSlug);
        if (dUnd) candidates.push(dUnd);
      }
    } catch (_) {}

    // Collapse any immediate duplicated leading token first (e.g., "hades.otispresley.com hades.otispresley.com …")
    s = s.replace(/^(\S+)\s+\1\s+/i, "$1 ").trim();

    // Strip any leading candidate like "<prefix> " or "<prefix> - " or "<prefix>: "
    for (const cand of candidates) {
      const c = String(cand || "").trim();
      if (!c) continue;
      const esc = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp("^" + esc + "\\s*[-–:.,]?\\s*", "i");
      s = s.replace(re, "").trim();
    }

    return s;
  }


  _autoDefaultDiagKeys(prefix, H) {
    // Return a list of *resolved* diagnostic keys (entity_id or "entity_id#Attribute Name")
    // in the desired order, but only when the underlying data exists.
    const out = [];

    const diagPrefix = prefix.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");

    const tryKeys = (suffix) => {
      const e1 = `sensor.${diagPrefix}${suffix}`;
      if (H[e1]) return e1;
      const e2 = `sensor.${prefix}${suffix}`;
      if (H[e2]) return e2;
      return null;
    };

    const tryAttrs = (baseSuffix, attrName) => {
      const e1 = `sensor.${diagPrefix}${baseSuffix}`;
      const st1 = H[e1];
      if (st1 && st1.attributes?.[attrName] != null) return `${e1}#${attrName}`;
      
      const e2 = `sensor.${prefix}${baseSuffix}`;
      const st2 = H[e2];
      if (st2 && st2.attributes?.[attrName] != null) return `${e2}#${attrName}`;
      
      if (st1) return e1;
      if (st2) return e2;
      return null;
    };

    // Environment: System Temperature
    const tempEid = tryKeys("_system_temperature") || tryAttrs("_environment", "System Temperature (°C)") || tryAttrs("_environment", "system_temperature");
    if (tempEid) out.push(tempEid);

    // Environment: System Temperature Status
    const tempStatusEid = tryKeys("_system_temperature_status") || tryAttrs("_environment", "System Temperature Status") || tryAttrs("_environment", "system_temperature_status");
    if (tempStatusEid) out.push(tempStatusEid);

    // PoE: Power Used (W)
    const poeUsedEid = tryKeys("_poe_power_used") || tryAttrs("_power_over_ethernet", "PoE Power Used (W)") || tryAttrs("_power_over_ethernet", "poe_power_used");
    if (poeUsedEid) out.push(poeUsedEid);

    // PoE: Power Available (W)
    const poeAvailEid = tryKeys("_poe_power_available") || tryAttrs("_power_over_ethernet", "PoE Power Available (W)") || tryAttrs("_power_over_ethernet", "poe_power_available");
    if (poeAvailEid) out.push(poeAvailEid);

    return out;
  }

  _isAutoDefaultDiagKey(key) {
    // Used to remember when users remove an auto-default row so it doesn't come back.
    const k = String(key || "");
    return (
      /_system_temperature(_status)?$/.test(k) ||
      /_poe_power_(used|available)$/.test(k) ||
      /_environment#System Temperature/.test(k) ||
      /_power_over_ethernet#PoE Power (Used|Available)/.test(k) ||
      /_power_over_ethernet$/.test(k)
    );
  }

  _injectAutoDiagDefaults(order, enabledMap) {
    const H = this._hass?.states || {};
    const prefix = this._inferDevicePrefix();
    if (!prefix) return order;

    const defaults = this._autoDefaultDiagKeys(prefix, H);
    if (!defaults.length) return order;

    const out = Array.isArray(order) ? [...order] : [];
    for (const k of defaults) {
      // If user explicitly disabled/removed this key, don't re-add it.
      if (enabledMap && enabledMap[k] === false) continue;
      if (!out.includes(k)) out.push(k);
    }
    return out;
  }

  _entityMatchesNameUnitSlot(id, st) {
    const attrs = st?.attributes || {};
    const name = String(attrs.Name || id.split(".")[1] || "");
    if (this._config.device_name) {
      const needle = String(this._config.device_name).toLowerCase();
      const fn = String(attrs.friendly_name || "").toLowerCase();
      if (!fn.includes(needle) && !id.toLowerCase().includes(needle)) return false;
    }
    if (this._config.unit != null || this._config.slot != null) {
      const t = this._parseTriple(name); if (!t) return false;
      if (this._config.unit != null && t.unit !== this._config.unit) return false;
      if (this._config.slot != null && t.slot !== this._config.slot) return false;
    }
    return true;
  }

  async _discoverEntities() {
    const H = this._hass?.states || {};
    const explicit = false; // explicit ports feature removed; use Hide ports instead

    if (this._config.anchor_entity && !this._anchorDeviceId) {
      await this._resolveAnchorDeviceId();
      this._safeRender(); // allow re-render
    }

    // Performance: avoid scanning the *entire* hass.states registry on every render.
    // When a device prefix is selected, cache the matching entity_ids and reuse them
    // as long as the state registry key-count is unchanged.
    let entries;
    if (!explicit && this._config.device) {
      const pref = String(this._config.device);
      const diagPrefix = pref.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");
      const basePref = `switch.${diagPrefix}_`;
      const keyCount = Object.keys(H).length;
      if (this._cachedDevicePrefix !== pref || this._cachedStatesKeyCount !== keyCount) {
        const ids = [];
        for (const id in H) {
          if (id.startsWith(basePref)) ids.push(id);
        }
        this._cachedDevicePrefix = pref;
        this._cachedStatesKeyCount = keyCount;
        this._cachedDeviceEntityIds = ids;
      }
      const ids = Array.isArray(this._cachedDeviceEntityIds) ? this._cachedDeviceEntityIds : [];
      entries = ids.map(id => [id, H[id]]).filter(([, st]) => !!st);
    }

    entries = entries || (explicit
      ? this._config.ports.map(id => [id, H[id]]).filter(([, st]) => !!st)
      : Object.entries(H).filter(([id, st]) => {
          if (!id.startsWith("switch.")) return false;
          if (!st?.attributes) return false;

          const attrs = st.attributes;
          const looksRight =
            (attrs.Index !== undefined || attrs.Name != null ||
             attrs["Port Type"] != null || attrs.PortType != null || attrs.port_type != null || attrs.portType != null);
          if (!looksRight) return false;

          // Preferred scoping: device hostname prefix (switch.<device>_*)
          // (Handled by the cached fast-path above when device is set.)
          if (this._config.device) {
            const pref = String(this._config.device);
            const diagPrefix = pref.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");
            const basePref = `switch.${diagPrefix}_`;
            if (!id.startsWith(basePref)) return false;
            return true;
          }

          if (this._anchorDeviceId && this._entityReg) {
            const did = this._deviceIdForEntity(id);
            if (!did || did !== this._anchorDeviceId) return false;
          } else {
            if (!this._entityMatchesNameUnitSlot(id, st)) return false;
          }
          return true;
        }));

    if (!entries.length && !explicit) {
      const candidates = Object.keys(H).filter(k => k.startsWith("switch.")).slice(0, 20);
      return { phys: [], virt: [], diag: candidates };
    }

    const phys = [], virt = [];
    const _hideSet = _ssmNormListToSet(this._config?.hide_ports);
    const _virtSet = _ssmNormListToSet(this._config?.virtual_overrides);
    const _physSet = _ssmNormListToSet(this._config?.physical_overrides);
    for (const [id, st] of entries) {
      const nRaw = String(st.attributes?.Name || id.split(".")[1] || "");
      const idKey = String(id).trim().toLowerCase();
      const n = nRaw.toUpperCase();
      if (_hideSet.size) {
        const nKey = String(nRaw).trim().toLowerCase();
        const idKey = String(id).trim().toLowerCase();
        if (_hideSet.has(nKey) || _hideSet.has(idKey)) continue;
      }
      // Virtual overrides (independent of visibility toggle)
      if (_virtSet && _virtSet.size) {
        const nKey2 = String(n).trim().toLowerCase();
        if (_virtSet.has(nKey2) || _virtSet.has(idKey)) {
          virt.push([id, st]);
          continue;
        }
      }
      // Physical overrides (force as physical, independent of port type classification)
      if (_physSet && _physSet.size) {
        const nKey2 = String(n).trim().toLowerCase();
        if (_physSet.has(nKey2) || _physSet.has(idKey)) {
          phys.push([id, st]);
          continue;
        }
      }
      const a = st.attributes || {};

      // Classification: use Port Type attribute from the integration (preferred).
      const portTypeRaw =
        (a["Port Type"] ?? a.PortType ?? a.port_type ?? a.portType ?? a.port_type_label ?? a.portTypeLabel ?? a.Type ?? a.type ?? "");
      const portType = String(portTypeRaw).trim().toLowerCase();

      const hasPhysType = portType === "physical" || portType === "phys" || portType.includes("phys");
      const hasVirtType = portType === "virtual" || portType === "virt" || portType.includes("virtual");

      if (!hasPhysType && !hasVirtType) {
        // Not a valid SNMP Switch Manager port interface. Skip it!
        continue;
      }

      // If physical, it must match the slot/interface prefix (if device is configured)
      if (hasPhysType && this._config.device) {
        const pref = String(this._config.device);
        const diagPrefix = pref.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");
        
        // Extract unit number from device configuration (e.g. "gi1_0" -> unit "1")
        const unitMatch = pref.match(/_([a-z0-9]+?)(\d+)(?:_\d+)?$/i);
        if (unitMatch) {
          const unit = unitMatch[2];
          // Match any interface type followed by the same unit number
          const portRegex = new RegExp(`^switch\\.${diagPrefix}_[^_]+${unit}_`, 'i');
          if (!portRegex.test(id)) {
            continue;
          }
        } else {
          // Fallback: match any port on the same device prefix
          const basePref = `switch.${diagPrefix}_`;
          if (!id.startsWith(basePref)) {
            continue;
          }
        }
      }

      let isPhysical = false;

      if (_virtSet && _virtSet.size) {
        // If we reach here, it wasn't matched as virtual above, so treat as physical.
        isPhysical = true;
      } else if (hasPhysType) {
        isPhysical = true;
      } else if (hasVirtType) {
        isPhysical = false;
      } else {
        isPhysical = false; // safest default
      }
      if (isPhysical) phys.push([id, st]);
      else virt.push([id, st]);
    }

    phys.sort((a, b) => {
      const na = a[1].attributes?.Name || a[0];
      const nb = b[1].attributes?.Name || b[0];
      const ta = this._parseTriple(na), tb = this._parseTriple(nb);
      const ka = this._kindPriority(ta?.kind), kb = this._kindPriority(tb?.kind);
      if (ka !== kb) return ka - kb;
      if ((ta?.unit ?? 1e9) !== (tb?.unit ?? 1e9)) return (ta?.unit ?? 1e9) - (tb?.unit ?? 1e9);
      if ((ta?.slot ?? 1e9) !== (tb?.slot ?? 1e9)) return (ta?.slot ?? 1e9) - (tb?.slot ?? 1e9);
      if ((ta?.port ?? 1e9) !== (tb?.port ?? 1e9)) return (ta?.port ?? 1e9) - (tb?.port ?? 1e9);
      return String(na).localeCompare(String(nb), undefined, { numeric: true, sensitivity: "base" });
    });

    virt.sort((a, b) => {
      const na = String(a[1].attributes?.Name || a[0]);
      const nb = String(b[1].attributes?.Name || b[0]);
      return na.localeCompare(nb, undefined, { numeric: true, sensitivity: "base" });
    });

    return { phys, virt, diag: null };
  }
  _defaultSpeedPalette() {
    // Default palette (consistent with README legend)
    return {
      "10 Mbps": "#9ca3af",      // gray
      "100 Mbps": "#f59e0b",     // orange
      "1 Gbps": "#22c55e",       // green
      "2.5 Gbps": "#14b8a6",     // teal
      "5 Gbps": "#0ea5e9",       // cyan
      "10 Gbps": "#3b82f6",      // blue
      "20 Gbps": "#6366f1",      // indigo
      "25 Gbps": "#8b5cf6",      // violet
      "40 Gbps": "#a855f7",      // purple
      "50 Gbps": "#d946ef",      // fuchsia
      "100 Gbps": "#ec4899",     // pink
      "Disconnected": "#ef4444", // red (was Unknown)
      "Admin Down": "#ef4444",   // gray (admin disabled)
      "Unknown": "#ef4444",      // legacy key
    };
  }

  _speedLabelFromMbps(mbps) {
    if (!mbps || !Number.isFinite(mbps)) return null;
    if (mbps === 10) return "10 Mbps";
    if (mbps === 100) return "100 Mbps";
    if (mbps === 1000) return "1 Gbps";
    if (mbps === 2500) return "2.5 Gbps";
    if (mbps === 5000) return "5 Gbps";
    if (mbps === 10000) return "10 Gbps";
    if (mbps === 20000) return "20 Gbps";
    if (mbps === 25000) return "25 Gbps";
    if (mbps === 40000) return "40 Gbps";
    if (mbps === 50000) return "50 Gbps";
    if (mbps === 100000) return "100 Gbps";
    return null;
  }

  _speedLabelFromAttrs(attrs) {
    if (!attrs) return null;

    // Prefer an already-normalized human string if the integration provides it.
    const candidates = [
      attrs.SpeedLabel, attrs.speed_label, attrs.speedLabel, attrs.speedText, attrs.speed_text, attrs.SpeedDisplay, attrs.speed_display, attrs.speedDisplay,
      attrs.LinkSpeedLabel, attrs.link_speed_label, attrs.LinkSpeedText, attrs.link_speed_text,
      attrs.PortSpeedLabel, attrs.port_speed_label,
      attrs.Speed, attrs.speed, attrs.PortSpeed, attrs.port_speed, attrs.link_speed, attrs.LinkSpeed,
      attrs.ifSpeed, attrs.if_speed
    ].filter(v => v != null);

    for (const raw of candidates) {
      if (typeof raw === "number" && Number.isFinite(raw)) {
        // Some integrations expose ifSpeed/link_speed as a number (bps). Treat large values as bps.
        // A value of 0 (or negative) is treated as a disconnected/no-link state.
        if (raw <= 0) return "Disconnected";
        const mbps = (raw > 100000) ? (raw / 1e6) : raw;
        return mbps;
      }
      if (typeof raw !== "string") continue;
      const s0 = raw.trim();
      if (!s0) continue;

      const s0l = s0.toLowerCase();
      if (s0l.includes("disconnected") || s0l.includes("notpresent") || s0l.includes("not present")) {
        return "Disconnected";
      }

      // Normalize formats like "2.5Gbps", "100Mbps", "1 Gbps", "10 mbps"
      const s = s0.replace(/\s+/g, " ").trim();
      const compact = s.toLowerCase().replace(/\s+/g, "");
      const m = compact.match(/^([0-9]+(?:\.[0-9]+)?)(m|g)bps$/);
      if (m) {
        const num = m[1];
        const unit = (m[2] === "g") ? "Gbps" : "Mbps";
        return `${num} ${unit}`;
      }

      // Already looks like "10 Mbps" / "1 Gbps"
      if (/^[0-9]+(?:\.[0-9]+)?\s*(m|g)bps$/i.test(s)) {
        const mm = s.match(/^([0-9]+(?:\.[0-9]+)?)\s*(m|g)bps$/i);
        const num = mm[1];
        const unit = (mm[2].toLowerCase() === "g") ? "Gbps" : "Mbps";
        return `${num} ${unit}`;
      }
    }

    // Fall back to numeric parsing/heuristics.
    const mbps = this._parseSpeedMbps(attrs);
    return this._speedLabelFromMbps(mbps);
  }



  _colorFor(st) {
    if ((this._config?.color_mode || "state") === "speed") {
      const palette = this._defaultSpeedPalette();
      const attrs = st?.attributes || null;

      // Admin Down should win over speed/disconnected.
      const _getAttr = (o, candidates) => {
        if (!o || typeof o !== "object") return "";
        // 1) Direct lookups
        for (const k of candidates) {
          if (k in o) return o[k];
        }
        // 2) Normalized (case/space/underscore-insensitive) lookups
        const want = candidates.map(x => String(x).toLowerCase().replace(/[^a-z0-9]/g, ""));
        for (const [k, v] of Object.entries(o)) {
          const nk = String(k).toLowerCase().replace(/[^a-z0-9]/g, "");
          const idx = want.indexOf(nk);
          if (idx !== -1) return v;
        }
        return "";
      };

      const adminRaw = String(_getAttr(attrs, ["Admin", "admin_status", "admin", "ifAdminStatus", "adminstatus", "admin_status_text", "if_admin_status", "adminState", "admin_state"]) || "").toLowerCase();
      const operRaw = String(_getAttr(attrs, ["Oper", "oper_status", "oper", "ifOperStatus", "operstatus", "oper_status_text", "if_oper_status", "operState", "oper_state"]) || "").toLowerCase();
      const isAdminDown = adminRaw.includes("down") || adminRaw.includes("disabled") || adminRaw.includes("false") || adminRaw.includes("0");
      const isOperDown = operRaw.includes("down") || operRaw.includes("lowerlayerdown") || operRaw.includes("notpresent") || operRaw.includes("dormant") || operRaw.includes("unknown") || operRaw.includes("false") || operRaw.includes("0");

      // Prefer the integration's normalized human label when available.
      const label = isAdminDown ? "Admin Down" : (isOperDown ? "Disconnected" : (this._speedLabelFromAttrs(attrs) || "Disconnected"));

      // Per-speed override (stored in config) wins over defaults.
      const overrides = this._config?.speed_colors || null;
      const overrideColor = overrides && typeof overrides === "object" ? overrides[label] : null;
      if (typeof overrideColor === "string" && overrideColor.trim()) return overrideColor.trim();

      // Default palette (case-insensitive key match for robustness across integrations).
      const _lbl = (label != null) ? String(label) : "";
      if (_lbl) {
        const _k = Object.keys(palette).find(k => String(k).toLowerCase() === _lbl.toLowerCase());
        if (_k && palette[_k]) return palette[_k];
      }
      return palette[label] || palette["Disconnected"];
    }

    // Default: represent port state via Admin/Oper
    const palette = this._defaultStatePalette();
    const overrides = this._config?.state_colors && typeof this._config.state_colors === "object"
      ? this._config.state_colors
      : null;

    const a = String(st.attributes?.Admin || "").toLowerCase();
    const o = String(st.attributes?.Oper || "").toLowerCase();

    const key =
      (a === "up" && o === "up") ? "up_up" :
      (a === "up" && o === "down") ? "up_down" :
      (a === "down" && o === "down") ? "down_down" :
      (a === "up" && (o === "not present" || o === "not_present" || o === "notpresent")) ? "up_not_present" :
      null;

    const defColor = key ? (palette[key] || palette["up_not_present"]) : palette["up_not_present"];
    const overrideColor = key && overrides ? overrides[key] : null;
    if (typeof overrideColor === "string" && overrideColor.trim()) return overrideColor.trim();
    return defColor;
  }

  _defaultStatePalette() {
    // Defaults match the card's current state mode legend.
    return {
      "up_up": "#22c55e",           // Green — Admin: Up • Oper: Up
      "up_down": "#ef4444",         // Red — Admin: Up • Oper: Down
      "down_down": "#f59e0b",       // Orange — Admin: Down • Oper: Down
      "up_not_present": "#9ca3af",  // Gray — Admin: Up • Oper: Not Present
    };
  }



_parseSpeedMbps(attrs) {
  // Returns bucket Mbps values (10/100/1000/2500/5000/10000/...) or null.
  const a = attrs || {};
  const raw =
    a.Speed ?? a.speed ?? a.ifSpeed ?? a.ifspeed ?? a.if_speed ??
    a.ifHighSpeed ?? a.ifhighspeed ??
    a.PortSpeed ?? a.port_speed ?? a.link_speed ?? a.LinkSpeed ?? a.linkSpeed;

  if (raw == null || raw === "") return null;

  // String speeds: allow "1 Gbps", "100 Mbps", "2.5Gbps", and let "Disconnected" flow as non-numeric.
  if (typeof raw === "string") {
    const s = raw.trim();
    const sl = s.toLowerCase();
    if (!s) return null;
    if (sl.includes("disconnected") || sl.includes("notpresent") || sl.includes("not present") || sl === "down") {
      return null;
    }

    const mm = s.match(/([\d.]+)\s*([kmg]?)(?:b?ps)?/i);
    if (!mm) return null;
    const val = Number(mm[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    const unit = (mm[2] || "").toLowerCase();
    const mbps = unit == "g" ? val * 1000 : unit == "k" ? val / 1000 : val;
    return this._speedBucket(Math.round(mbps));
  }

  // Numeric: if it's very large, assume bps; else assume Mbps (covers ifHighSpeed which is often Mbps).
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const mbps = (n >= 1_000_000) ? Math.round(n / 1_000_000) : Math.round(n);
  return this._speedBucket(mbps);
}


  _speedBucket(mbps) {
    if (mbps === 10) return 10;
    if (mbps === 100) return 100;
    if (mbps === 1000) return 1000;
    if (mbps === 2500) return 2500;
    if (mbps === 5000) return 5000;
    if (mbps === 10000) return 10000;
    if (mbps === 20000) return 20000;
    if (mbps === 25000) return 25000;
    if (mbps === 40000) return 40000;
    if (mbps === 50000) return 50000;
    if (mbps === 100000) return 100000;
    return null;
  }

  _buttonLabel(st) {
    return (st.state || "").toLowerCase() === "on" ? "Turn off" : "Turn on";
  }


  _formatBitsPerSecond(v) {
    const n = Number(v);
    if (!isFinite(n)) return "-";
    const abs = Math.abs(n);
    const units = ["bit/s","Kbit/s","Mbit/s","Gbit/s","Tbit/s"];
    let u = 0;
    let val = abs;
    while (val >= 1000 && u < units.length - 1) { val /= 1000; u++; }
    const out = (val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2));
    return `${n < 0 ? "-" : ""}${out} ${units[u]}`;
  }

  _formatBytes(v) {
    const n = Number(v);
    if (!isFinite(n)) return "-";
    const abs = Math.abs(n);
    const units = ["B","KB","MB","GB","TB","PB"];
    let u = 0;
    let val = abs;
    while (val >= 1024 && u < units.length - 1) { val /= 1024; u++; }
    const out = (val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2));
    return `${n < 0 ? "-" : ""}${out} ${units[u]}`;
  }

  _findBandwidthForIfIndex(ifIndex) {
    const hass = this._hass;
    const idx = Number(ifIndex);
    if (!hass || !isFinite(idx)) return null;

    let rxBpsE=null, txBpsE=null, rxTotE=null, txTotE=null;
    for (const [eid, st] of Object.entries(hass.states || {})) {
      if (!eid.startsWith("sensor.")) continue;
      const a = st.attributes || {};
      if (Number(a.if_index) !== idx) continue;
      if (a.kind === "throughput") {
        if (a.direction === "rx") rxBpsE = eid;
        if (a.direction === "tx") txBpsE = eid;
      } else if (a.kind === "total") {
        if (a.direction === "rx") rxTotE = eid;
        if (a.direction === "tx") txTotE = eid;
      }
    }
    const rxBps = rxBpsE ? Number(hass.states[rxBpsE]?.state) : null;
    const txBps = txBpsE ? Number(hass.states[txBpsE]?.state) : null;
    const rxTot = rxTotE ? Number(hass.states[rxTotE]?.state) : null;
    const txTot = txTotE ? Number(hass.states[txTotE]?.state) : null;

    return { rxBpsE, txBpsE, rxTotE, txTotE, rxBps, txBps, rxTot, txTot };
  }

  _deviceDisplayNameByPrefix(prefix) {
    const p = String(prefix || "");
    const list = Array.isArray(this._snmpDevices) ? this._snmpDevices : [];
    const hit = list.find((d) => String(d.prefix) === p);
    return hit ? (hit.name || "") : "";
  }

  
  _stripDevicePrefix(label, deviceName, devicePrefix) {
    let s = String(label || "").trim();
    if (!s) return s;

    // Normalize helpers
    const norm = (v) => String(v || "").trim().toLowerCase();

    const dn = String(deviceName || "").trim();
    const dp = String(devicePrefix || "").trim();

    const candidates = [];
    if (dn) {
      candidates.push(dn);
      // Also include slugged forms of the display name (e.g., "Switch Study" -> "switch-study")
      const dnNorm = dn.trim().toLowerCase();
      const dnSlug = dnNorm.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      const dnUnd = dnNorm.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      if (dnSlug) candidates.push(dnSlug);
      if (dnUnd) candidates.push(dnUnd);
    }

    if (dp) {
      // prefix as-is, plus common normalized variants
      candidates.push(dp);
      candidates.push(dp.replace(/[_-]+/g, " "));
      candidates.push(dp.replace(/_/g, "-"));
      candidates.push(dp.replace(/-/g, "_"));
    }

    // Collapse any immediate duplicated leading token first (e.g., "switch-study switch-study ...")
    s = s.replace(/^(\S+)\s+\1\s+/i, "$1 ").trim();

    // Remove any leading candidate like "<prefix> " or "<prefix> - " or "<prefix>: "
    for (const cand of candidates) {
      const c = String(cand || "").trim();
      if (!c) continue;
      const esc = c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re1 = new RegExp("^" + esc + "\\s*[-–:]?\\s*", "i");
      s = s.replace(re1, "").trim();
    }

    // If it still starts with a duplicated token (e.g., "switch-study switch-study ..."), collapse it.
    s = s.replace(/^(\S+)\s+\1\s+/i, "$1 ").trim();

    return s;
  }




  async _openBandwidthGraphDialog(title, rxEntityId, txEntityId, force = false, graphOpts = null) {
    if (!this._hass || !rxEntityId || !txEntityId) return;

    const modes = Array.isArray(graphOpts?.modes) && graphOpts.modes.length
      ? graphOpts.modes
      : [{ key: "bandwidth", label: "Bandwidth", rx: rxEntityId, tx: txEntityId, kind: "bandwidth" }];
    const activeModeKey = graphOpts?.activeMode || modes[0].key;
    const activeModeObj = modes.find((m) => m.key === activeModeKey) || modes[0];
    const isBandwidth = activeModeObj.kind === "bandwidth";

    // Bandwidth entities update frequently. If we allow the main card to
    // re-render while this modal is open, the statistics-graph element gets
    // torn down/re-attached repeatedly which looks like the lines are
    // constantly redrawing. Freeze the main render loop until the user closes
    // the graph (or explicitly presses Refresh).
    this._freezeRenderWhileGraphOpen = true;

    // Remove any prior graph modal
    if (this._graphAutoRefreshTimer) { clearInterval(this._graphAutoRefreshTimer); this._graphAutoRefreshTimer = null; }
    this._graphModalEl?.remove();
    this._graphModalStyle?.remove();

    const root = document.createElement("div");
    // Use a dedicated class so we can safely raise z-index above the port modal.
    root.className = "ssm-modal-root ssm-graph-modal-root";

    // Persist reference so we can re-attach after card re-renders.
    // This card uses `shadowRoot.innerHTML = ...` on updates, which would
    // otherwise wipe the dialog after a second or two when HA pushes state.
    this._bandwidthGraphModalRoot = root;

    const modeOptionsHtml = modes.length > 1
      ? `<div class="ssm-graph-refresh-wrap" style="margin-left:12px;">
           <span class="ssm-graph-refresh-label">Metric</span>
           <select class="ssm-graph-scale" data-graph-mode="1">
             ${modes.map((m) => `<option value="${m.key}"${m.key === activeModeObj.key ? " selected" : ""}>${m.label}</option>`).join("")}
           </select>
         </div>`
      : "";

    root.innerHTML = `
      <div class="ssm-backdrop"></div>
      <div class="ssm-modal" role="dialog" aria-modal="true" style="position: relative;">
        <div class="ssm-modal-title">${title} – ${activeModeObj.label}</div>
        <div class="ssm-modal-body" style="position: relative; min-height: 260px;">
          <div class="ssm-graph-host">Loading…</div>
          <div class="ssm-graph-tooltip" style="position: absolute; display: none; background: color-mix(in srgb, var(--ha-card-background, var(--card-background-color, #1e1e24)) 95%, transparent); border: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.15)) 40%, transparent); border-radius: 8px; padding: 8px 12px; pointer-events: none; font-size: 11px; z-index: 12005; box-shadow: 0 8px 16px rgba(0, 0, 0, 0.4); font-family: var(--primary-font-family, sans-serif); color: var(--primary-text-color); white-space: nowrap; line-height: 1.4;"></div>
        </div>
        <div class="ssm-modal-actions">
          <div class="ssm-graph-refresh-wrap">
            <span class="ssm-graph-refresh-label">Auto refresh</span>
            <select class="ssm-graph-refresh" data-graph-auto-refresh="1">
              <option value="0">Never</option>
              <option value="5">5s</option>
              <option value="10">10s</option>
              <option value="30">30s</option>
              <option value="60">1m</option>
              <option value="300">5m</option>
            </select>
          </div>
          ${modeOptionsHtml}
          <div class="ssm-graph-scale-wrap" style="display:${isBandwidth ? "flex" : "none"};align-items:center;gap:6px;margin-right:auto;margin-left:12px;">
            <span class="ssm-graph-scale-label" style="font-size:12px;opacity:.85;">Scale</span>
            <select class="ssm-graph-scale" data-graph-scale="1">
              <option value="auto">Auto</option>
              <option value="bit/s">bps</option>
              <option value="kbit/s">Kbps</option>
              <option value="Mbit/s">Mbps</option>
              <option value="Gbit/s">Gbps</option>
            </select>
          </div>
          ${isBandwidth ? "" : `<div style="margin-right:auto;"></div>`}
          <button class="btn" data-refresh-graph="1">Refresh</button>
          <button class="btn subtle" data-close-graph="1">Close</button>
        </div>
      </div>
    `;

    const style = document.createElement("style");
    // Keep this scoped to the graph modal only.
    style.textContent = `
      .ssm-graph-modal-root{z-index:12000;}
      .ssm-graph-modal-root .ssm-backdrop{position:fixed;inset:0;background:rgba(0, 0, 0, 0.4);backdrop-filter: blur(12px);-webkit-backdrop-filter: blur(12px);z-index:12000;animation: fade-in 0.2s ease-out;}
      .ssm-graph-modal-root .ssm-modal{position:fixed;z-index:12001;left:50%;top:50%;transform:translate(-50%,-50%);
        min-width:320px;width:90vw;max-width:900px;
        background: color-mix(in srgb, var(--ha-card-background, var(--card-background-color, #1e1e24)) 80%, transparent);
        border: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.08)) 30%, transparent);
        color:var(--primary-text-color);border-radius:20px;box-shadow:0 24px 64px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255, 255, 255, 0.05);padding:24px;
        backdrop-filter: blur(24px);-webkit-backdrop-filter: blur(24px);animation: scale-in 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);}
      .ssm-graph-modal-root .ssm-modal-title{font-weight:700;font-size:18px;margin-bottom:8px}
      .ssm-graph-modal-root .ssm-modal-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:12px;align-items:center;}
      .ssm-graph-modal-root .btn{font:inherit;padding:8px 12px;border-radius:10px;
        border:1px solid color-mix(in srgb, var(--primary-text-color) 12%, transparent);
        background:color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        color:var(--primary-text-color);cursor:pointer;backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);transition:all 0.2s ease;}
      .ssm-graph-modal-root .btn:hover {
        background:color-mix(in srgb, var(--primary-text-color) 15%, transparent);
        border-color:color-mix(in srgb, var(--primary-text-color) 25%, transparent);
      }
      .ssm-graph-modal-root .btn.subtle{background:transparent;border-color:transparent;}
      .ssm-graph-modal-root .btn.subtle:hover{background:color-mix(in srgb, var(--primary-text-color) 6%, transparent);}
      .ssm-graph-host{min-height:260px;width:100%;}
    
      .ssm-graph-refresh-wrap{display:flex;align-items:center;gap:6px;}
      .ssm-graph-refresh-label{font-size:12px;opacity:.85;}
      .ssm-graph-refresh, .ssm-graph-scale {
        background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        color: var(--primary-text-color);
        border: 1px solid color-mix(in srgb, var(--primary-text-color) 12%, transparent);
        border-radius: 8px;
        padding: 4px 8px;
        font: inherit;
        cursor: pointer;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: all 0.2s ease;
      }
      .ssm-graph-refresh:hover, .ssm-graph-scale:hover {
        background: color-mix(in srgb, var(--primary-text-color) 15%, transparent);
        border-color: color-mix(in srgb, var(--primary-text-color) 25%, transparent);
      }
      .ssm-graph-refresh option, .ssm-graph-scale option {
        background: var(--card-background-color, var(--ha-card-background, #1e1e24));
        color: var(--primary-text-color);
      }
    `;

    // NOTE: This modal lives inside the card's shadowRoot, so its styles must also live there.
    // Appending the <style> to document.body will NOT apply to shadow DOM.
    root.prepend(style);
    this.shadowRoot.appendChild(root);

    this._graphModalEl = root;
    this._graphModalStyle = style;

    const close = () => {
      if (this._graphAutoRefreshTimer) { clearInterval(this._graphAutoRefreshTimer); this._graphAutoRefreshTimer = null; }
      root.remove();
      style.remove();
      this._graphModalEl = null;
      this._graphModalStyle = null;
      this._bandwidthGraphModalRoot = null;
      this._graphCardEl = null;
      this._freezeRenderWhileGraphOpen = false;
      // Resume normal rendering now that the graph is closed
      this._safeRender();
    };

    root.querySelector(".ssm-backdrop")?.addEventListener("click", close);
    root.querySelector('[data-close-graph="1"]')?.addEventListener("click", close);
    root
      .querySelector('[data-refresh-graph="1"]')
      ?.addEventListener("click", () => {
        this._cachedGraphHistory = null;
        this._openBandwidthGraphDialog(title, rxEntityId, txEntityId, true, { modes, activeMode: activeModeObj.key });
      });

    const selMode = root.querySelector('[data-graph-mode="1"]');
    if (selMode) {
      selMode.addEventListener("change", (ev) => {
        const nextKey = ev.currentTarget.value;
        const nextMode = modes.find((m) => m.key === nextKey);
        if (!nextMode) return;
        this._cachedGraphHistory = null;
        this._openBandwidthGraphDialog(title, nextMode.rx, nextMode.tx, true, { modes, activeMode: nextMode.key });
      });
    }

    const host = root.querySelector(".ssm-graph-host");

    const renderGraph = async (forceRebuild = false) => {
      host.innerHTML = `<div style="display:flex; justify-content:center; align-items:center; height:260px; color:var(--secondary-text-color); font-family:var(--primary-font-family, sans-serif);">Loading history data…</div>`;
      try {
        const now = Date.now();
        let history = this._cachedGraphHistory;
        if (forceRebuild || !history || !this._cachedGraphHistoryTime || (now - this._cachedGraphHistoryTime > 15000)) {
          const startTime = new Date(now - 24 * 60 * 60 * 1000);
          const endTime = new Date();
          history = await this._hass.callWS({
            type: "history/history_during_period",
            start_time: startTime.toISOString(),
            end_time: endTime.toISOString(),
            entity_ids: [rxEntityId, txEntityId],
            include_start_time_state: true,
            significant_changes_only: false,
            no_attributes: true
          });
          this._cachedGraphHistory = history;
          this._cachedGraphHistoryTime = now;
        }

        const rxStates = history[rxEntityId] || [];
        const txStates = history[txEntityId] || [];

        const rxPoints = rxStates.map(pt => ({
          val: parseFloat(pt.s),
          time: (pt.lu ?? pt.t) * 1000
        })).filter(pt => Number.isFinite(pt.val) && Number.isFinite(pt.time));

        const txPoints = txStates.map(pt => ({
          val: parseFloat(pt.s),
          time: (pt.lu ?? pt.t) * 1000
        })).filter(pt => Number.isFinite(pt.val) && Number.isFinite(pt.time));

        if (rxPoints.length === 0 && txPoints.length === 0) {
          host.innerHTML = `<div style="display:flex; justify-content:center; align-items:center; height:260px; color:var(--secondary-text-color); font-family:var(--primary-font-family, sans-serif);">No history data available for the last 24 hours.</div>`;
          return;
        }

        const rxUnit = this._hass?.states?.[rxEntityId]?.attributes?.unit_of_measurement || (isBandwidth ? "bit/s" : "errors/s");
        const txUnit = this._hass?.states?.[txEntityId]?.attributes?.unit_of_measurement || (isBandwidth ? "bit/s" : "errors/s");

        let rxScaled, txScaled, scaleLabel;
        if (isBandwidth) {
          const convertToBits = (val, unit) => {
            const isBytes = /B|byte|octet/i.test(unit);
            return isBytes ? val * 8 : val;
          };

          // Determine max bits value to select Auto scale
          let maxBitsVal = 0;
          for (const p of rxPoints) {
            maxBitsVal = Math.max(maxBitsVal, convertToBits(p.val, rxUnit));
          }
          for (const p of txPoints) {
            maxBitsVal = Math.max(maxBitsVal, convertToBits(p.val, txUnit));
          }

          let selectedScale = this._selectedGraphScale || "auto";
          let activeScale = selectedScale;
          if (selectedScale === "auto") {
            if (maxBitsVal >= 1000000000) activeScale = "Gbit/s";
            else if (maxBitsVal >= 1000000) activeScale = "Mbit/s";
            else if (maxBitsVal >= 1000) activeScale = "kbit/s";
            else activeScale = "bit/s";
          }

          const convertValue = (val, fromUnit, targetScale) => {
            let valNum = parseFloat(val);
            if (!Number.isFinite(valNum)) return 0;
            const bits = convertToBits(valNum, fromUnit);
            switch (targetScale) {
              case "kbit/s": return bits / 1000;
              case "Mbit/s": return bits / 1000000;
              case "Gbit/s": return bits / 1000000000;
              case "bit/s":
              default: return bits;
            }
          };

          rxScaled = rxPoints.map(p => ({
            val: convertValue(p.val, rxUnit, activeScale),
            time: p.time
          }));
          txScaled = txPoints.map(p => ({
            val: convertValue(p.val, txUnit, activeScale),
            time: p.time
          }));

          const scaleDisplayLabels = {
            "bit/s": "bps",
            "kbit/s": "Kbps",
            "Mbit/s": "Mbps",
            "Gbit/s": "Gbps"
          };
          scaleLabel = scaleDisplayLabels[activeScale] || activeScale;
        } else {
          rxScaled = rxPoints;
          txScaled = txPoints;
          scaleLabel = rxUnit || txUnit || "";
        }

        // Sort data points
        const rxSorted = rxScaled.sort((a, b) => a.time - b.time);
        const txSorted = txScaled.sort((a, b) => a.time - b.time);

        // Chart dimensions
        const Width = 800;
        const Height = 300;
        const padL = 75;
        const padR = 20;
        const padT = 30;
        const padB = 40;
        const chartW = Width - padL - padR;
        const chartH = Height - padT - padB;

        const minTime = now - 24 * 60 * 60 * 1000;
        const maxTime = now;
        const timeRange = maxTime - minTime;

        let maxYVal = 0;
        for (const p of rxScaled) maxYVal = Math.max(maxYVal, p.val);
        for (const p of txScaled) maxYVal = Math.max(maxYVal, p.val);
        maxYVal = maxYVal > 0 ? maxYVal * 1.15 : (isBandwidth ? 10 : 1);

        // Grid lines
        const yGridLines = [];
        for (let i = 0; i <= 4; i++) {
          const frac = i / 4;
          const val = maxYVal * frac;
          const y = padT + chartH * (1 - frac);
          yGridLines.push({ y, val });
        }

        const xTicks = [];
        for (let i = 0; i <= 4; i++) {
          const frac = i / 4;
          const time = minTime + timeRange * frac;
          const x = padL + chartW * frac;
          const d = new Date(time);
          const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
          xTicks.push({ x, timeStr });
        }

        const getX = (t) => padL + chartW * Math.max(0, Math.min(1, (t - minTime) / timeRange));
        const getY = (v) => padT + chartH * (1 - Math.max(0, Math.min(1, v / maxYVal)));

        let rxPath = "";
        let rxAreaPath = "";
        if (rxSorted.length > 0) {
          const coords = rxSorted.map(p => `${getX(p.time)},${getY(p.val)}`);
          rxPath = "M " + coords.join(" L ");
          const firstX = getX(rxSorted[0].time);
          const lastX = getX(rxSorted[rxSorted.length - 1].time);
          const baseIdxY = padT + chartH;
          rxAreaPath = `M ${firstX},${baseIdxY} L ` + coords.join(" L ") + ` L ${lastX},${baseIdxY} Z`;
        }

        let txPath = "";
        let txAreaPath = "";
        if (txSorted.length > 0) {
          const coords = txSorted.map(p => `${getX(p.time)},${getY(p.val)}`);
          txPath = "M " + coords.join(" L ");
          const firstX = getX(txSorted[0].time);
          const lastX = getX(txSorted[txSorted.length - 1].time);
          const baseIdxY = padT + chartH;
          txAreaPath = `M ${firstX},${baseIdxY} L ` + coords.join(" L ") + ` L ${lastX},${baseIdxY} Z`;
        }

        const formatValue = (v) => {
          if (v === 0) return "0";
          if (v < 0.01) return v.toFixed(4);
          if (v < 1) return v.toFixed(2);
          return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
        };

        const deviceName = this._deviceDisplayNameByPrefix(this._config?.device);
        const rxFriendly = this._hass?.states?.[rxEntityId]?.attributes?.friendly_name || "";
        const txFriendly = this._hass?.states?.[txEntityId]?.attributes?.friendly_name || "";
        const rxName = this._stripDevicePrefix(rxFriendly, deviceName, this._config?.device) || "RX";
        const txName = this._stripDevicePrefix(txFriendly, deviceName, this._config?.device) || "TX";

        host.innerHTML = `
          <svg viewBox="0 0 ${Width} ${Height}" width="100%" height="100%" style="display:block; overflow:visible; user-select:none;">
            <defs>
              <linearGradient id="rxGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.25"></stop>
                <stop offset="100%" stop-color="#3b82f6" stop-opacity="0"></stop>
              </linearGradient>
              <linearGradient id="txGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#eab308" stop-opacity="0.25"></stop>
                <stop offset="100%" stop-color="#eab308" stop-opacity="0"></stop>
              </linearGradient>
            </defs>

            <!-- Y Grid Lines -->
            ${yGridLines.map(line => `
              <line x1="${padL}" y1="${line.y}" x2="${Width - padR}" y2="${line.y}" stroke="color-mix(in srgb, var(--divider-color, rgba(255,255,255,0.08)) 30%, transparent)" stroke-dasharray="4 4"></line>
              <text x="${padL - 10}" y="${line.y + 4}" text-anchor="end" fill="var(--secondary-text-color)" style="font-size:10px; font-family:var(--primary-font-family, sans-serif);">
                ${formatValue(line.val)}
              </text>
            `).join("")}

            <!-- X Grid/Ticks -->
            ${xTicks.map(tick => `
              <line x1="${tick.x}" y1="${padT}" x2="${tick.x}" y2="${Height - padB}" stroke="color-mix(in srgb, var(--divider-color, rgba(255,255,255,0.04)) 15%, transparent)" stroke-dasharray="2 2"></line>
              <text x="${tick.x}" y="${Height - 15}" text-anchor="middle" fill="var(--secondary-text-color)" style="font-size:10px; font-family:var(--primary-font-family, sans-serif);">
                ${tick.timeStr}
              </text>
            `).join("")}

            <!-- Y Axis Unit Title -->
            <text x="${12}" y="${padT - 10}" fill="var(--secondary-text-color)" style="font-size:10px; font-family:var(--primary-font-family, sans-serif); font-weight:600; opacity:0.85;">
              ${scaleLabel}
            </text>

            <!-- RX Path & Area -->
            ${rxAreaPath ? `<path d="${rxAreaPath}" fill="url(#rxGrad)"></path>` : ""}
            ${rxPath ? `<path d="${rxPath}" fill="none" stroke="#3b82f6" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>` : ""}

            <!-- TX Path & Area -->
            ${txAreaPath ? `<path d="${txAreaPath}" fill="url(#txGrad)"></path>` : ""}
            ${txPath ? `<path d="${txPath}" fill="none" stroke="#eab308" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>` : ""}

            <!-- Legends -->
            <g transform="translate(${padL}, ${padT - 15})">
              <!-- RX -->
              <circle cx="5" cy="-3" r="4" fill="#3b82f6"></circle>
              <text x="15" y="1" fill="var(--primary-text-color)" style="font-size:11px; font-family:var(--primary-font-family, sans-serif);">${rxName}</text>
              
              <!-- TX -->
              <circle cx="150" cy="-3" r="4" fill="#eab308"></circle>
              <text x="160" y="1" fill="var(--primary-text-color)" style="font-size:11px; font-family:var(--primary-font-family, sans-serif);">${txName}</text>
            </g>

            <!-- Interactive Cursor & Tooltip -->
            <line id="graph-cursor" x1="0" y1="${padT}" x2="0" y2="${Height - padB}" stroke="color-mix(in srgb, var(--primary-text-color) 30%, transparent)" stroke-width="1.5" style="display:none; pointer-events:none;"></line>
            <circle id="graph-rx-dot" r="4.5" fill="#3b82f6" stroke="white" stroke-width="1.5" style="display:none; pointer-events:none;"></circle>
            <circle id="graph-tx-dot" r="4.5" fill="#eab308" stroke="white" stroke-width="1.5" style="display:none; pointer-events:none;"></circle>

            <!-- Hitbox -->
            <rect class="chart-hitbox" x="${padL}" y="${padT}" width="${chartW}" height="${chartH}" fill="rgba(0,0,0,0)" style="cursor:crosshair; pointer-events:all;"></rect>
          </svg>
        `;

        const hitbox = host.querySelector(".chart-hitbox");
        const cursor = host.querySelector("#graph-cursor");
        const rxDot = host.querySelector("#graph-rx-dot");
        const txDot = host.querySelector("#graph-tx-dot");
        const tooltip = root.querySelector(".ssm-graph-tooltip");

        const findClosest = (points, t) => {
          if (!points || points.length === 0) return null;
          let closest = points[0];
          let minDist = Math.abs(points[0].time - t);
          for (let i = 1; i < points.length; i++) {
            const d = Math.abs(points[i].time - t);
            if (d < minDist) {
              minDist = d;
              closest = points[i];
            }
          }
          return closest;
        };

        if (hitbox && cursor && rxDot && txDot && tooltip) {
          const onMove = (ev) => {
            const rect = hitbox.getBoundingClientRect();
            const clientX = ev.clientX - rect.left;
            const svgX = padL + (clientX / rect.width) * chartW;
            const time = minTime + ((svgX - padL) / chartW) * timeRange;

            const rxClosest = findClosest(rxSorted, time);
            const txClosest = findClosest(txSorted, time);

            if (rxClosest || txClosest) {
              const activeTime = rxClosest ? rxClosest.time : txClosest.time;
              const xPos = getX(activeTime);

              cursor.setAttribute("x1", xPos);
              cursor.setAttribute("x2", xPos);
              cursor.style.display = "block";

              let tooltipHTML = `<div style="font-weight:700; margin-bottom:4px; border-bottom:1px solid color-mix(in srgb, var(--divider-color, rgba(255,255,255,0.1)) 40%, transparent); padding-bottom:2px; font-size:10px;">${new Date(activeTime).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'})}</div>`;

              if (rxClosest) {
                const yPos = getY(rxClosest.val);
                rxDot.setAttribute("cx", xPos);
                rxDot.setAttribute("cy", yPos);
                rxDot.style.display = "block";
                tooltipHTML += `<div style="display:flex; align-items:center; gap:6px;"><span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#3b82f6;"></span><b>RX:</b> ${formatValue(rxClosest.val)} ${scaleLabel}</div>`;
              } else {
                rxDot.style.display = "none";
              }

              if (txClosest) {
                const yPos = getY(txClosest.val);
                txDot.setAttribute("cx", xPos);
                txDot.setAttribute("cy", yPos);
                txDot.style.display = "block";
                tooltipHTML += `<div style="display:flex; align-items:center; gap:6px;"><span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#eab308;"></span><b>TX:</b> ${formatValue(txClosest.val)} ${scaleLabel}</div>`;
              } else {
                txDot.style.display = "none";
              }

              tooltip.innerHTML = tooltipHTML;
              tooltip.style.display = "block";

              // Position tooltip relative to the modal
              const modalRect = root.querySelector(".ssm-modal").getBoundingClientRect();
              const leftPos = ev.clientX - modalRect.left + 15;
              const topPos = ev.clientY - modalRect.top - 40;
              tooltip.style.left = `${leftPos}px`;
              tooltip.style.top = `${topPos}px`;
            }
          };

          const onLeave = () => {
            cursor.style.display = "none";
            rxDot.style.display = "none";
            txDot.style.display = "none";
            tooltip.style.display = "none";
          };

          hitbox.addEventListener("mousemove", onMove);
          hitbox.addEventListener("mouseleave", onLeave);
        }
      } catch (e) {
        host.textContent = "Unable to load graph.";
        console.warn("SNMP Switch Manager Card: graph failed", e);
      }
    };

    const selScale = root.querySelector('[data-graph-scale="1"]');
    if (selScale) {
      selScale.value = this._selectedGraphScale || "auto";
      selScale.addEventListener("change", (ev) => {
        this._selectedGraphScale = ev.currentTarget.value;
        renderGraph(false); // redraw from cache
      });
    }

    const selAuto = root.querySelector('[data-graph-auto-refresh="1"]');
    if (selAuto) {
      // Load last value from localStorage (persisted per-browser)
      const stored = Number(window.localStorage.getItem("ssm_graph_refresh_sec") || "0");
      const last = Number.isFinite(stored) ? stored : (Number(this._graphAutoRefreshSec) || 0);
      selAuto.value = String(Number.isFinite(last) ? last : 0);

      const applyAuto = (sec) => {
        const n = Number(sec) || 0;
        this._graphAutoRefreshSec = n;
        window.localStorage.setItem("ssm_graph_refresh_sec", String(n));
        if (this._graphAutoRefreshTimer) {
          clearInterval(this._graphAutoRefreshTimer);
          this._graphAutoRefreshTimer = null;
        }
        if (n > 0) {
          this._graphAutoRefreshTimer = setInterval(() => {
            try { renderGraph(true); } catch (_) {}
          }, n * 1000);
        }
      };

      const onAutoChanged = (ev) => {
        const sec = Number(ev?.target?.value) || 0;
        applyAuto(sec);
      };

      selAuto.addEventListener("change", onAutoChanged);
      // Apply once on open so it starts immediately if previously enabled
      applyAuto(last);
    }

    renderGraph(force);
  }

  _toggle(entity_id) {
    const st = this._hass?.states?.[entity_id]; if (!st) return;
    const on = (st.state || "").toLowerCase() === "on";
    this._hass.callService("switch", on ? "turn_off" : "turn_on", { entity_id });
  }

  // HTML escape helper (used for SVG title text)
  _htmlEscape(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // helper to call the set_port_description service
  _updateAlias(entity_id, alias) {
    if (!this._hass || !entity_id) return;
    const description = (alias ?? "").trim();
    this._hass.callService("snmp_switch_manager", "set_port_description", {
      entity_id,
      description,
    });
  }

  // shared prompt for alias editing
  _promptAlias(entity_id, currentAlias) {
    const st = this._hass?.states?.[entity_id];
    const base = st?.attributes?.Alias ?? "";
    const current = currentAlias != null ? currentAlias : base;
    const next = window.prompt("Set port alias", current);
    if (next === null) return null; // cancelled
    this._updateAlias(entity_id, next);
    return next;
  }


  _maybeOpenBandwidthGraphForPort(entity_id) {
    // Only used for the "Speed colors" click behavior toggle.
    const hass = this._hass;
    if (!hass || !entity_id) return false;

    const baseObj = String(entity_id).split(".")[1] || "";
    if (!baseObj) return false;

    const rxEntityId = `sensor.${baseObj}_rx_throughput`;
    const txEntityId = `sensor.${baseObj}_tx_throughput`;

    // Only open if both sensors exist.
    if (!hass.states?.[rxEntityId] || !hass.states?.[txEntityId]) return false;

    const st = hass.states[entity_id];
    const attrs = st?.attributes || {};
    const title = attrs.Name || baseObj;

    // Fire and forget; dialog handles its own async rendering.
    this._openBandwidthGraphDialog(title, rxEntityId, txEntityId);
    return true;
  }


  _openDialog(entity_id) {
    const st = this._hass?.states?.[entity_id]; if (!st) return;
    const attrs = st.attributes || {};
    const name = attrs.Name || entity_id.split(".")[1];
    const ip = attrs.IP ? `<div><b>IP:</b> ${attrs.IP}</div>` : "";
    const speed = attrs.Speed ?? attrs.speed ?? attrs.ifSpeed;
    const vlan = attrs["VLAN ID"] ?? attrs.vlan_id ?? attrs.VLAN_ID ?? attrs.VLAN ?? attrs.vlan;
    const aliasValue = attrs.Alias ?? "";

    // Bandwidth sensors are named to match the base switch entity_id, e.g.:
    //   switch.switch_study_gi1_0_1
    //   sensor.switch_study_gi1_0_1_rx_throughput
    // Only show RX/TX/Graph if the sensors exist *and* have numeric state.
    const baseObj = (entity_id || "").split(".")[1] || "";
    const _findPortSensor = (suffix) => {
      if (!baseObj) return null;
      const states = this._hass?.states || {};
      const exact = `sensor.${baseObj}_${suffix}`;
      if (states[exact]) return exact;
      const needle = `_${baseObj}_${suffix}`;
      return Object.keys(states).find((k) => k.startsWith("sensor.") && k.endsWith(needle)) || null;
    };
    const rxRateE = _findPortSensor("rx_throughput");
    const txRateE = _findPortSensor("tx_throughput");
    const rxTotE = _findPortSensor("rx_total");
    const txTotE = _findPortSensor("tx_total");

    const _numState = (eid) => {
      if (!eid) return null;
      const st2 = this._hass?.states?.[eid];
      if (!st2) return null;
      const s = (st2.state ?? "").toString();
      const sl = s.toLowerCase();
      if (sl === "unknown" || sl === "unavailable" || sl === "") return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };

    const rxBps = _numState(rxRateE);
    const txBps = _numState(txRateE);
    const rxTot = _numState(rxTotE);
    const txTot = _numState(txTotE);
    const hasRates = (rxBps != null) && (txBps != null);

    const rxRate = (rxBps != null) ? this._formatBitsPerSecond(rxBps) : "-";
    const txRate = (txBps != null) ? this._formatBitsPerSecond(txBps) : "-";
    const rxTotS = (rxTot != null) ? this._formatBytes(rxTot) : "-";
    const txTotS = (txTot != null) ? this._formatBytes(txTot) : "-";

    const graphModes = [];
    if (hasRates && rxRateE && txRateE) {
      graphModes.push({ key: "bandwidth", label: "Bandwidth", rx: rxRateE, tx: txRateE, kind: "bandwidth" });
    }
    if (baseObj) {
      const rxErrRateE = _findPortSensor("rx_errors_rate");
      const txErrRateE = _findPortSensor("tx_errors_rate");
      const rxErrTotE = _findPortSensor("rx_errors");
      const txErrTotE = _findPortSensor("tx_errors");
      if (rxErrRateE && txErrRateE) {
        graphModes.push({ key: "errors", label: "Errors", rx: rxErrRateE, tx: txErrRateE, kind: "errors" });
      } else if (rxErrTotE && txErrTotE) {
        graphModes.push({ key: "errors", label: "Errors", rx: rxErrTotE, tx: txErrTotE, kind: "errors" });
      }

      const rxDiscRateE = _findPortSensor("rx_discards_rate");
      const txDiscRateE = _findPortSensor("tx_discards_rate");
      const rxDiscTotE = _findPortSensor("rx_discards");
      const txDiscTotE = _findPortSensor("tx_discards");
      if (rxDiscRateE && txDiscRateE) {
        graphModes.push({ key: "discards", label: "Discards", rx: rxDiscRateE, tx: txDiscRateE, kind: "discards" });
      } else if (rxDiscTotE && txDiscTotE) {
        graphModes.push({ key: "discards", label: "Discards", rx: rxDiscTotE, tx: txDiscTotE, kind: "discards" });
      }
    }
    const canGraph = graphModes.length > 0;

    // remove any prior modal/style
    this._modalEl?.remove(); this._modalStyle?.remove();
    this._modalEntityId = entity_id;

    this._modalEl = document.createElement("div");
    this._modalEl.className = "ssm-modal-root";
    // Build modal rows (hide blank VLAN fields)
    const _isBlank = (v) => {
      if (v === null || v === undefined) return true;
      if (Array.isArray(v)) return v.length === 0;
      const s = String(v).trim();
      if (s === "") return true;
      const sl = s.toLowerCase();
      return sl === "unknown" || sl === "unavailable" || sl === "none" || sl === "null";
    };
    const _first = (...vals) => {
      for (const v of vals) {
        if (!_isBlank(v)) return v;
      }
      return null;
    };
    const vlanId = _first(
      attrs["VLAN ID"], attrs.vlan_id, attrs.VLAN_ID, attrs.VLAN, attrs.vlan
    );
    const nativeVlan = _first(
      attrs["Native VLAN"], attrs.native_vlan, attrs.NativeVlan, attrs.nativeVlan
    );
    const allowedVlans = _first(
      attrs["Allowed VLANs"], attrs.allowed_vlans, attrs.AllowedVlans, attrs.allowedVlans
    );
    const untaggedVlans = _first(
      attrs["Untagged VLANs"], attrs.untagged_vlans, attrs.UntaggedVlans, attrs.untaggedVlans
    );
    const taggedVlans = _first(
      attrs["Tagged VLANs"], attrs.tagged_vlans, attrs.TaggedVlans, attrs.taggedVlans,
      attrs["Taggged VLANs"], attrs.taggged_vlans // tolerate misspelling
    );
    const trunk = _first(
      attrs["Trunk"], attrs.trunk, attrs.is_trunk, attrs.IsTrunk
    );

    const _row = (label, value) => {
      if (_isBlank(value)) return "";
      return `<div><b>${label}</b> ${value}</div>`;
    };

        const _prettyKey = (k) => String(k || "")
      .replace(/_/g, " ")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/\s+/g, " ")
      .trim();

    const _normAttrVal = (v) => {
      if (Array.isArray(v)) return v.join(", ");
      if (v && typeof v === "object") {
        try {
          const s = JSON.stringify(v);
          // Avoid huge blobs in the UI
          return (s.length > 300) ? (s.slice(0, 300) + "…") : s;
        } catch (e) {
          return String(v);
        }
      }
      return v;
    };

    const rows = [];
    const used = new Set(["name", "alias", "friendly_name", "friendly name", "icon"]);

    const _add = (key, label, value) => {
      if (_isBlank(value)) return;
      rows.push(_row(label, _normAttrVal(value)));
      if (key) used.add(String(key).toLowerCase());
    };

    // Common, high-signal fields first (vendor neutral)
    _add("admin", "Admin:", attrs.Admin);
    _add("oper", "Oper:", attrs.Oper);
    _add("speed", "Speed:", attrs.Speed);
    _add("duplex", "Duplex:", attrs.Duplex);
    _add("poe", "PoE:", attrs.PoE ?? attrs.Poe ?? attrs.POE);

    // Per-interface PoE in Sensors mode: show PoE sensor value (like bandwidth sensors)
    // when the switch port entity does not expose a PoE attribute but a PoE sensor exists.
    if (_isBlank(attrs.PoE ?? attrs.Poe ?? attrs.POE) && baseObj) {
      const H = this._hass?.states || {};
      const prefix = `sensor.${baseObj}_`;

      // Prefer common, explicit PoE sensor suffixes if present.
      const preferred = [
        `sensor.${baseObj}_poe_power`,
        `sensor.${baseObj}_poe`,
        `sensor.${baseObj}_poe_watts`,
        `sensor.${baseObj}_poe_draw`,
        `sensor.${baseObj}_poe_consumption`,
        `sensor.${baseObj}_poe_usage`,
        `sensor.${baseObj}_poe_used`,
        `sensor.${baseObj}_poe_output`,
        `sensor.${baseObj}_poe_load`,
      ];

      const _validSensor = (eid) => {
        const stx = H[eid];
        if (!stx) return null;
        const s = (stx.state ?? "").toString();
        const sl = s.toLowerCase();
        if (sl === "unknown" || sl === "unavailable" || sl === "") return null;
        const u = stx.attributes?.unit_of_measurement;
        return `${s}${u ? ` ${u}` : ""}`;
      };

      let poeVal = null;
      for (const eid of preferred) {
        poeVal = _validSensor(eid);
        if (poeVal) break;
      }

      // Fallback: find any sensor for this port that contains "poe".
      if (!poeVal) {
        const candidates = Object.keys(H)
          .filter((k) => k.startsWith(prefix) && k.includes("poe"))
          .sort((a, b) => {
            // Put "power"-like sensors first.
            const ap = a.includes("power") ? 0 : 1;
            const bp = b.includes("power") ? 0 : 1;
            if (ap !== bp) return ap - bp;
            return a.localeCompare(b);
          });
        for (const eid of candidates) {
          poeVal = _validSensor(eid);
          if (poeVal) break;
        }
      }

      if (poeVal) {
        _add("poe_sensor", "PoE:", poeVal);
      }
    }

    // Bandwidth sensors (non-attribute info) — derived from switch port entity_id base.
    // This stays stable even if the user changes port display names via rename rules.
    const hass = this._hass;
    const hasBwSensors =
      (rxRateE && hass?.states?.[rxRateE]) ||
      (txRateE && hass?.states?.[txRateE]) ||
      (rxTotE && hass?.states?.[rxTotE]) ||
      (txTotE && hass?.states?.[txTotE]);

    if (hasBwSensors) {
      const rxLine = (rxRate != null && rxRate !== "-")
        ? `${rxRate}${(rxTotS != null && rxTotS !== "-") ? ` (${rxTotS})` : ""}`
        : "-";
      const txLine = (txRate != null && txRate !== "-")
        ? `${txRate}${(txTotS != null && txTotS !== "-") ? ` (${txTotS})` : ""}`
        : "-";

      _add("rx", "RX:", rxLine);
      _add("tx", "TX:", txLine);
    }

    // Interface error & discard counters (supports both attributes and sensors mode)
    const _readCounter = (attrKey, sensorSuffix) => {
      if (!_isBlank(attrs[attrKey])) return attrs[attrKey];
      const eid = _findPortSensor(sensorSuffix);
      if (!eid) return null;
      const stx = hass?.states?.[eid];
      if (!stx) return null;
      const s = String(stx.state ?? "").trim();
      const sl = s.toLowerCase();
      if (!s || sl === "unknown" || sl === "unavailable") return null;
      return s;
    };
    const _formatCounter = (attrKey, sensorSuffix, labelKey, label) => {
      const total = _readCounter(attrKey, sensorSuffix);
      const rate = _readCounter(`${attrKey}/s`, `${sensorSuffix}_rate`);
      used.add(`${labelKey}/s`);
      if (rate != null && total != null) {
        _add(labelKey, label, `${rate}/s (${total})`);
      } else if (rate != null) {
        _add(labelKey, label, `${rate}/s`);
      } else if (total != null) {
        _add(labelKey, label, total);
      }
    };
    _formatCounter("RX Errors", "rx_errors", "rx errors", "RX Errors:");
    _formatCounter("TX Errors", "tx_errors", "tx errors", "TX Errors:");
    _formatCounter("RX Discards", "rx_discards", "rx discards", "RX Discards:");
    _formatCounter("TX Discards", "tx_discards", "tx discards", "TX Discards:");


    // VLAN / trunk fields (use normalized computed values where available)
    _add("vlan id", "VLAN ID:", vlanId);
    _add("native vlan", "Native VLAN:", nativeVlan);
    _add("allowed vlans", "Allowed VLANs:", allowedVlans);
    _add("untagged vlans", "Untagged VLANs:", untaggedVlans);
    _add("tagged vlans", "Tagged VLANs:", taggedVlans);
    if (!_isBlank(trunk)) {
      _add("trunk", "Trunk:", (typeof trunk === "boolean") ? (trunk ? "true" : "false") : trunk);
    }

    // Addressing / index
    _add("ip", "IP:", attrs.IP);
    _add("index", "Index:", (attrs.Index ?? "-"));

    // Then show every remaining attribute (excluding Name/Alias) in a stable order
    const extraEntries = Object.entries(attrs || {})
      .filter(([k, v]) => !used.has(String(k).toLowerCase()) && !_isBlank(v))
      .filter(([k, v]) => {
        // Skip some noisy/internal keys if they ever appear
        const kl = String(k).toLowerCase();
        return !(kl === "entity_id" || kl === "device" || kl === "ports" || kl === "friendly_name" || kl === "friendly name" || kl === "icon");
      })
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));

    for (const [k, v] of extraEntries) {
      rows.push(_row(_prettyKey(k) + ":", _normAttrVal(v)));
    }

    const rowsHtml = rows.join("");

    // PoE Control Entities lookup (parallel entities for this switch port)
    const poeEntityId = `switch.${baseObj}_poe`;
    const poePriorityEntityId = `select.${baseObj}_poe_priority`;
    const poeState = this._hass?.states?.[poeEntityId];
    const poePriorityState = this._hass?.states?.[poePriorityEntityId];

    let poeControlsHtml = "";
    if (poeState) {
      const poeIsOn = (poeState.state || "").toLowerCase() === "on";
      const poeLabel = poeIsOn ? "PoE: Auto/On" : "PoE: Disabled/Off";
      const btnLabel = poeIsOn ? "Turn off" : "Turn on";
      poeControlsHtml += `
        <div class="poe-control-row">
          <b>PoE Power:</b>
          <span class="poe-status-label">${poeLabel}</span>
          <button class="btn small accent" data-poe-toggle="${poeEntityId}">${btnLabel}</button>
        </div>
      `;
    }
    if (poePriorityState) {
      const currentOption = poePriorityState.state || "Low";
      const optionsHtml = ["Critical", "High", "Low"].map(opt => {
        const sel = opt.toLowerCase() === currentOption.toLowerCase() ? " selected" : "";
        return `<option value="${opt}"${sel}>${opt}</option>`;
      }).join("");
      
      poeControlsHtml += `
        <div class="poe-control-row">
          <b>PoE Priority:</b>
          <select class="poe-priority-select" data-poe-priority="${poePriorityEntityId}">
            ${optionsHtml}
          </select>
        </div>
      `;
    }

    this._modalEl.innerHTML = `
      <div class="ssm-backdrop"></div>
      <div class="ssm-modal" role="dialog" aria-modal="true">
        <div class="ssm-modal-title">${name}</div>
        <div class="ssm-modal-body">
          ${rowsHtml}
          ${poeControlsHtml}
          <div>
            <b>Alias:</b>
            <span class="alias-text">${aliasValue || "-"}</span>
            <button class="btn small" data-alias-edit="${entity_id}">Edit</button>
          </div>
        </div>
        <div class="ssm-modal-actions">
          ${this._config.hide_control_buttons ? "" : `<button class="btn wide" data-entity="${entity_id}">${this._buttonLabel(st)}</button>`}
          ${canGraph ? `<button class="btn subtle" data-bw-graph="1">Graph</button>` : ``}
          <button class="btn subtle" data-close="1">Close</button>
        </div>
      </div>
    `;

    // Persist this stylesheet across renders too
    this._modalStyle = document.createElement("style");
    this._modalStyle.textContent = `
      .ssm-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.4);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        z-index: 10000;
        animation: fade-in 0.2s ease-out;
      }
      .ssm-modal {
        position: fixed;
        z-index: 10001;
        left: 50%;
        top: 50%;
        transform: translate(-50%, -50%);
        min-width: 320px;
        max-width: 90vw;
        background: color-mix(in srgb, var(--ha-card-background, var(--card-background-color, #1e1e24)) 80%, transparent);
        border: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.08)) 30%, transparent);
        color: var(--primary-text-color);
        border-radius: 20px;
        box-shadow: 0 24px 64px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.05);
        padding: 24px;
        backdrop-filter: blur(24px);
        -webkit-backdrop-filter: blur(24px);
        animation: scale-in 0.2s cubic-bezier(0.34, 1.56, 0.64, 1);
      }
      .ssm-modal-title {
        font-weight: 700;
        font-size: 20px;
        margin-bottom: 12px;
        background: linear-gradient(135deg, var(--primary-text-color) 0%, color-mix(in srgb, var(--primary-text-color) 60%, transparent) 100%);
        -webkit-background-clip: text;
        -webkit-text-fill-color: transparent;
      }
      .ssm-modal-body div {
        margin: 6px 0;
        font-size: 14px;
        line-height: 1.5;
        border-bottom: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.05)) 20%, transparent);
        padding-bottom: 6px;
      }
      .ssm-modal-body div:last-child {
        border-bottom: none;
      }
      .btn {
        font: inherit;
        padding: 8px 16px;
        border-radius: 10px;
        border: 1px solid color-mix(in srgb, var(--primary-text-color) 12%, transparent);
        background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        color: var(--primary-text-color);
        cursor: pointer;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: all 0.2s ease;
      }
      .btn:hover {
        background: color-mix(in srgb, var(--primary-text-color) 15%, transparent);
        border-color: color-mix(in srgb, var(--primary-text-color) 25%, transparent);
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      }
      .btn:active {
        transform: translateY(1px);
      }
      .btn.wide {
        flex: 1;
        text-align: center;
        background: linear-gradient(135deg, var(--accent-color, #38bdf8) 0%, var(--primary-color, #0284c7) 100%);
        border: none;
        color: #ffffff;
        font-weight: 600;
      }
      .btn.wide:hover {
        filter: brightness(1.1);
        box-shadow: 0 4px 12px rgba(2, 132, 199, 0.3);
      }
      .btn.accent {
        background: linear-gradient(135deg, var(--accent-color, #38bdf8) 0%, var(--primary-color, #0284c7) 100%);
        border: none;
        color: #ffffff;
        font-weight: 600;
      }
      .btn.accent:hover {
        filter: brightness(1.1);
        box-shadow: 0 4px 12px rgba(2, 132, 199, 0.3);
      }
      .btn.subtle {
        background: transparent;
        border-color: transparent;
        opacity: 0.8;
      }
      .btn.subtle:hover {
        background: color-mix(in srgb, var(--primary-text-color) 6%, transparent);
        opacity: 1;
      }
      .btn.small {
        padding: 4px 10px;
        font-size: 12px;
      }
      .poe-control-row {
        display: flex;
        align-items: center;
        gap: 12px;
        margin: 8px 0;
        font-size: 14px;
        border-bottom: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.05)) 20%, transparent);
        padding-bottom: 6px;
      }
      .poe-priority-select {
        background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        color: var(--primary-text-color);
        border: 1px solid color-mix(in srgb, var(--primary-text-color) 12%, transparent);
        border-radius: 8px;
        padding: 4px 8px;
        font: inherit;
        cursor: pointer;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: all 0.2s ease;
      }
      .poe-priority-select:hover {
        background: color-mix(in srgb, var(--primary-text-color) 15%, transparent);
        border-color: color-mix(in srgb, var(--primary-text-color) 25%, transparent);
      }
      .poe-status-label {
        opacity: 0.9;
        flex: 1;
      }
      @keyframes fade-in {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes scale-in {
        from { transform: translate(-50%, -50%) scale(0.95); opacity: 0; }
        to { transform: translate(-50%, -50%) scale(1); opacity: 1; }
      }
    `;

    const close = () => {
      this._modalEl?.remove(); this._modalStyle?.remove();
      this._modalEl = null; this._modalStyle = null;
      this._modalEntityId = null;
    };

    const backdrop = this._modalEl.querySelector(".ssm-backdrop");
    if (backdrop) {
      backdrop.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      });
    }

    const closeBtn = this._modalEl.querySelector("[data-close]");
    if (closeBtn) {
      closeBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      });
    }

    this._modalEl.querySelector(".ssm-modal")?.addEventListener("click", (e) => {
      e.stopPropagation();
    });

    // Edit alias via prompt (shared helper)
    const graphBtn = this._modalEl.querySelector("[data-bw-graph]");
    if (graphBtn && canGraph) {
      graphBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._cachedGraphHistory = null;
        this._openBandwidthGraphDialog(name, graphModes[0].rx, graphModes[0].tx, false, {
          modes: graphModes,
          activeMode: graphModes[0].key,
        });
      });
    }

    const editBtn = this._modalEl.querySelector("[data-alias-edit]");
    if (editBtn) {
      editBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const updated = this._promptAlias(entity_id, aliasValue);
        if (updated === null) return;
        const span = this._modalEl?.querySelector(".alias-text");
        if (span) span.textContent = updated || "-";
      });
    }

    // Toggle PoE Power handler
    const poeToggleBtn = this._modalEl.querySelector("[data-poe-toggle]");
    if (poeToggleBtn) {
      poeToggleBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const poeEid = ev.currentTarget.getAttribute("data-poe-toggle");
        const poeSt = this._hass?.states?.[poeEid];
        if (poeSt) {
          const isOn = (poeSt.state || "").toLowerCase() === "on";
          this._hass.callService("switch", isOn ? "turn_off" : "turn_on", { entity_id: poeEid });
        }
      });
    }

    // PoE Priority select handler
    const poePrioritySel = this._modalEl.querySelector("[data-poe-priority]");
    if (poePrioritySel) {
      poePrioritySel.addEventListener("change", (ev) => {
        const poePriEid = ev.currentTarget.getAttribute("data-poe-priority");
        const val = ev.target.value;
        this._hass.callService("select", "select_option", {
          entity_id: poePriEid,
          option: val
        });
      });
    }

    const toggleBtn = this._modalEl.querySelector(".btn.wide");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const id = ev.currentTarget.getAttribute("data-entity");
        this._toggle(id);
        // button label will update automatically on next hass state change
      });
    }

    // Append both style and modal
    this.shadowRoot.append(this._modalStyle, this._modalEl);
  }

  _reattachTransientModals() {
    // This card re-renders on every hass update and rewrites shadowRoot.innerHTML.
    // That wipes any imperatively-added dialogs unless we re-attach them.
    if (this._bandwidthGraphModalRoot && !this._bandwidthGraphModalRoot.isConnected) {
      this.shadowRoot.appendChild(this._bandwidthGraphModalRoot);
    }
  }


  // ---------- calibration helper (panel view) ----------
  _copyToClipboard(text) {
    try {
      if (navigator?.clipboard?.writeText) return navigator.clipboard.writeText(text);
    } catch (e) {}
    // fallback
    try { window.prompt("Copy to clipboard:", text); } catch (e) {}
    return Promise.resolve();
  }

  _svgPoint(svg, clientX, clientY) {
    if (!svg || typeof svg.createSVGPoint !== "function") return null;
    const pt = svg.createSVGPoint();
    pt.x = clientX; pt.y = clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    return pt.matrixTransform(ctm.inverse());
  }

  _calibStorageKey() {
    // Persist layout between re-renders / card re-instantiation (e.g. in the UI editor preview).
    // v3 key: scope to a stable per-card identifier to avoid collisions between multiple cards/switches.
    // IMPORTANT: Do NOT include title (changing title should not break persistence).
    const id = this._inferDeviceStorageId() || "unknown";
    const bg = String(this._config?.background_image || "");
    return `ssm_calib_v3:${id}:${bg}`;
  }

  _calibStorageKeyLegacyV2() {
    // Legacy key used by older releases (kept for migration).
    const prefix = this._inferDevicePrefix() || "unknown";
    const bg = String(this._config?.background_image || "");
    return `ssm_calib_v2:${prefix}:${bg}`;
  }

  _calibDraftStorageKey() {
    return `${this._calibStorageKey()}:draft`;
  }

  _inferDeviceStorageId() {
    const cfg = this._config || {};
    if (cfg.device) return String(cfg.device);

    // Anchor entity (full entity id without domain) is a stable and specific identifier.
    const ae = cfg.anchor_entity ? String(cfg.anchor_entity) : "";
    if (ae) return ae.includes(".") ? ae.split(".")[1] : ae;

    // Fallback: use device_name if provided (stable across renders, unlike ports which may
    // not be discovered yet in the editor preview when config changes).
    if (cfg.device_name) return String(cfg.device_name);

    // Last resort: try to derive from the first discovered physical port entity id.
    const ports = Array.isArray(this._ports) ? this._ports : [];
    const ent0 = ports.find(p => p && p.entity_id)?.entity_id || "";
    if (ent0) return ent0.includes(".") ? ent0.split(".")[1] : ent0;

    // Fallback: unit/slot scoping (if user configured a specific chassis slice).
    if (Number.isFinite(cfg.unit) || Number.isFinite(cfg.slot)) {
      const u = Number.isFinite(cfg.unit) ? String(cfg.unit) : "";
      const s = Number.isFinite(cfg.slot) ? String(cfg.slot) : "";
      const tag = [u, s].filter(Boolean).join("-");
      if (tag) return `unit-slot-${tag}`;
    }

    // Fallback: physical scoping hints.
    if (cfg.physical_regex) return `re-${String(cfg.physical_regex)}`;
    if (cfg.physical_prefixes) return `px-${String(cfg.physical_prefixes)}`;

    return "";
  }


  _loadCalibMapFromStorage() {
    try {
      const keyV3 = this._calibStorageKey();
      const keyDraft = this._calibDraftStorageKey();
      let raw = localStorage.getItem(keyDraft) || localStorage.getItem(keyV3);

      // Try legacy v2 storage if present. Only migrate it if it actually matches this device's ports.
      if (!raw) {
        const keyV2 = this._calibStorageKeyLegacyV2();
        const rawV2 = localStorage.getItem(keyV2);
        if (rawV2) {
          try {
            const objV2 = JSON.parse(rawV2);
            const mapV2 = (objV2 && typeof objV2 === "object" && objV2.map && typeof objV2.map === "object") ? objV2.map
                        : (objV2 && typeof objV2 === "object") ? objV2
                        : null;

            if (mapV2 && typeof mapV2 === "object") {
              const ports = Array.isArray(this._ports) ? this._ports : [];
              const portNames = new Set(ports.map(p => String(p?.name || "").trim().toLowerCase()).filter(Boolean));
              const keys = Object.keys(mapV2).map(k => String(k || "").trim().toLowerCase()).filter(Boolean);

              // If most keys match current port names, treat it as a valid legacy layout and migrate.
              const match = keys.reduce((acc, k) => acc + (portNames.has(k) ? 1 : 0), 0);
              const ratio = keys.length ? (match / keys.length) : 0;

              if (ratio >= 0.6) {
                raw = rawV2;
                try { localStorage.setItem(keyV3, rawV2); } catch (e) {}
              }
            }
          } catch (e) {
            // ignore legacy parse/migration failures
          }
        }
      }

      if (!raw) return null;
      const obj = JSON.parse(raw);

      // Backward compatible: older versions stored the map directly.
      if (obj && typeof obj === "object" && !("map" in obj) && !("ts" in obj) && !("v" in obj)) {
        return { v: 1, ts: 0, map: obj };
      }

      if (obj && typeof obj === "object" && obj.map && typeof obj.map === "object") {
        const upl = (obj.uplink_box && typeof obj.uplink_box === "object") ? obj.uplink_box : null;
        const pb = (obj.ports_box && typeof obj.ports_box === "object") ? obj.ports_box : null;
        const po = (typeof obj.ports_order === "string") ? obj.ports_order : null;
        const vb = (obj.viewbox && typeof obj.viewbox === "object") ? obj.viewbox : null;
        const vbw = vb ? Number(vb.w) : NaN;
        const vbh = vb ? Number(vb.h) : NaN;
        return {
          v: Number(obj.v) || 2,
          ts: Number(obj.ts) || 0,
          map: obj.map,
          uplink_box: upl,
          ports_box: pb,
          ports_order: po,
          viewbox: (Number.isFinite(vbw) && vbw > 0 && Number.isFinite(vbh) && vbh > 0) ? { w: vbw, h: vbh } : null,
        };
      }

      return null;
    } catch (e) {
      return null;
    }
  }

  _persistCalibMapToStorage() {
    try {
      const key = this._calibStorageKey();
      const map = (this._calibMap && typeof this._calibMap === "object") ? this._calibMap : {};
      const vb = (this._ssmLastViewBox && typeof this._ssmLastViewBox === "object") ? this._ssmLastViewBox : null;
      const vbw = vb ? Number(vb.w) : NaN;
      const vbh = vb ? Number(vb.h) : NaN;
      const obj = {
        v: 2,
        ts: Date.now(),
        map,
        uplink_box: (this._calibUplinkBox && typeof this._calibUplinkBox === "object") ? this._calibUplinkBox : null,
        ports_box: (this._calibPortsBox && typeof this._calibPortsBox === "object") ? this._calibPortsBox : null,
        ports_order: (typeof this._calibPortsOrder === "string" && this._calibPortsOrder) ? this._calibPortsOrder : "numeric",
        viewbox: (Number.isFinite(vbw) && vbw > 0 && Number.isFinite(vbh) && vbh > 0) ? { w: vbw, h: vbh } : null,
      };
      localStorage.setItem(key, JSON.stringify(obj));
    } catch (e) {}
  }

  _persistCalibDraftToStorage() {
    try {
      const key = this._calibDraftStorageKey();
      const map = (this._calibMap && typeof this._calibMap === "object") ? this._calibMap : {};
      const vb = (this._ssmLastViewBox && typeof this._ssmLastViewBox === "object") ? this._ssmLastViewBox : null;
      const vbw = vb ? Number(vb.w) : NaN;
      const vbh = vb ? Number(vb.h) : NaN;
      const obj = {
        v: 2,
        ts: Date.now(),
        map,
        uplink_box: (this._calibUplinkBox && typeof this._calibUplinkBox === "object") ? this._calibUplinkBox : null,
        ports_box: (this._calibPortsBox && typeof this._calibPortsBox === "object") ? this._calibPortsBox : null,
        ports_order: (typeof this._calibPortsOrder === "string") ? this._calibPortsOrder : null,
        viewbox: (Number.isFinite(vbw) && vbw > 0 && Number.isFinite(vbh) && vbh > 0) ? { w: vbw, h: vbh } : null,
      };
      localStorage.setItem(key, JSON.stringify(obj));
    } catch (e) {}
  }

  _clearCalibDraftFromStorage() {
    try { localStorage.removeItem(this._calibDraftStorageKey()); } catch (e) {}
  }


  _persistCalibMapDebounced() {
    // IMPORTANT: Do NOT persist layout positions automatically.
    // The user expects positions to be saved ONLY when clicking the Save button
    // in the Layout Editor.
    // Keep this method as a no-op for backward compatibility with older code paths.
    return;
  }

_isCalibrationEnabled() {
  const enabled = !!this._config?.calibration_mode;
  if (!enabled) return false;

  // If the user clicked Exit, persist a "force off" flag so it stays off on the dashboard
  // until explicitly re-enabled in the card editor.
  try {
    const prefix = this._config?.device ? String(this._config.device) : "all";
    const k = `ssm_calib_force_off:${prefix}`;
    if (localStorage.getItem(k)) return false;
  } catch (e) {}

  return true;
}


  _setupCalibrationUI() {
    const enabled = this._isCalibrationEnabled();

    // Clear any prior calibration state when disabled
    if (!enabled) {
      this._calibSelected = null;
      this._calibSel = null;
      this._calibMap = null;
      this._calibDirty = false;
      this._calibSnap = 0;
      this._calibAssist = null;
      this._calibAssistPt1 = null;
      this._freezeRenderWhileCalibrationActive = false;
      this._calibUplinkBox = null;
      this._calibUplinkBoxMode = false;
      this._calibPortsBox = null;
      this._calibPortsBoxMode = false;
      this._calibPortsOrder = null;
      return;
    }

    const root = this.shadowRoot;
    const svg = root?.querySelector("svg[data-ssm-panel]");
    if (!svg) return;

    // Freeze re-renders from hass churn while calibration mode is active.
    // Rebuilding the shadow DOM cancels pointer capture mid-drag and causes selection/textarea churn.
    this._freezeRenderWhileCalibrationActive = true;

    // Init map from config once, then keep it across renders while calibration mode is enabled.
    if (!this._calibMap) {
      const stored = this._loadCalibMapFromStorage();
      if (stored && stored.map) {
        this._calibMap = {};
        for (const [k, v] of Object.entries(stored.map)) {
          if (v && typeof v === "object") {
            const x = Number(v.x);
            const y = Number(v.y);
            if (Number.isFinite(x) && Number.isFinite(y)) {
              this._calibMap[k] = { x, y };
            } else {
              this._calibMap[k] = { ...v };
            }
          } else {
            this._calibMap[k] = v;
          }
        }
        if (!this._calibPortsOrder && stored.ports_order) {
          this._calibPortsOrder = String(stored.ports_order);
        }
        if (!this._calibUplinkBox && stored.uplink_box && typeof stored.uplink_box === "object") {
          const b = stored.uplink_box;
          this._calibUplinkBox = { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) };
        }
        if (!this._calibPortsBox && stored.ports_box && typeof stored.ports_box === "object") {
          const b = stored.ports_box;
          this._calibPortsBox = { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) };
        }
      } else {
        const raw = (this._config.port_positions && typeof this._config.port_positions === "object") ? this._config.port_positions : {};
        this._calibMap = {};
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v === "object") {
            const x = Number(v.x);
            const y = Number(v.y);
            if (Number.isFinite(x) && Number.isFinite(y)) {
              this._calibMap[k] = { x, y };
            } else {
              this._calibMap[k] = { ...v };
            }
          } else {
            this._calibMap[k] = v;
          }
        }
      }
      this._calibDirty = false;
    }

    // Selection + snap state
    this._calibSel = this._calibSel || new Set();
    this._calibSnap = Number.isFinite(this._calibSnap) ? this._calibSnap : 0;
    this._calibAssist = this._calibAssist || null;
    this._calibAssistPt1 = this._calibAssistPt1 || null;
    this._calibPortsOrder = (typeof this._calibPortsOrder === "string" && this._calibPortsOrder) ? this._calibPortsOrder : "numeric";

    const elXY = root.getElementById("ssm-calib-xy");
    const elSelCount = root.getElementById("ssm-calib-selected-count");
    const elMsg = root.getElementById("ssm-calib-msg");
    const elSnap = root.getElementById("ssm-calib-snap");
    const elOrder = root.getElementById("ssm-calib-order");
    const elAdv = root.getElementById("ssm-calib-advanced");
    const elAdvToggle = root.getElementById("ssm-calib-advanced-toggle");
    const elJson = root.getElementById("ssm-calib-json");
    const marquee = root.getElementById("ssm-calib-marquee");
    const portsBtn = root.getElementById("ssm-calib-portsbox");
    const portsRect = root.getElementById("ssm-portsbox-rect");
    const portsLayer = root.getElementById("ssm-portsbox-layer");
    const portsHandles = Array.from(root.querySelectorAll(".ssm-portsbox-handle"));
    const uplBtn = root.getElementById("ssm-calib-uplinkbox");
    const uplRect = root.getElementById("ssm-uplinkbox-rect");
    const uplLayer = root.getElementById("ssm-uplinkbox-layer");
    const uplHandles = Array.from(root.querySelectorAll(".ssm-uplinkbox-handle"));

    const setMsg = (txt) => {
      if (!elMsg) return;
      elMsg.textContent = txt ? ` • ${txt}` : "";
    };

    const refreshSelCount = () => {
      if (elSelCount) elSelCount.textContent = String(this._calibSel?.size || 0);
    };

    const refreshSelectionStyles = () => {
      const sel = this._calibSel || new Set();
      root.querySelectorAll('.port-svg[data-entity]').forEach(pg => {
        const id = pg.getAttribute('data-entity');
        if (id && sel.has(id)) pg.classList.add('calib-selected');
        else pg.classList.remove('calib-selected');
      });
    };

    const getPortRect = (g) => g?.querySelector("rect");
    const getGXY = (g) => {
      const r = getPortRect(g);
      if (!r) return null;
      const x = parseFloat(r.getAttribute("x"));
      const y = parseFloat(r.getAttribute("y"));
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      return { x, y };
    };

    const applySnap = (v) => {
      const s = Number(this._calibSnap || 0);
      if (!s || !Number.isFinite(s) || s <= 0) return v;
      return Math.round(v / s) * s;
    };

    const setPortXY = (entityId, x, y) => {
      if (!this._calibMap) this._calibMap = {};
      // IMPORTANT: Persist positions keyed by PORT NAME (interface name), not entity_id.
      // The card's layout application logic expects port_positions keys to match interface names.
      const g = root.querySelector(`.port-svg[data-entity="${CSS.escape(entityId)}"]`);
      const portName = (g && g.getAttribute("data-portname")) ? String(g.getAttribute("data-portname")).trim() : "";
      const key = portName || entityId;
      this._calibMap[key] = { x, y };
      const r = getPortRect(g);
      if (r) {
        const oldX = Number(r.getAttribute("x") || "0");
        const oldY = Number(r.getAttribute("y") || "0");
        r.setAttribute("x", String(x));
        r.setAttribute("y", String(y));
        const dx = x - oldX;
        const dy = y - oldY;
        if (Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0)) {
          const t = root.querySelector(`text.portlabel[data-entity="${CSS.escape(entityId)}"]`);
          if (t) {
            t.setAttribute("x", String(Number(t.getAttribute("x") || "0") + dx));
            t.setAttribute("y", String(Number(t.getAttribute("y") || "0") + dy));
          }
          const bg = root.querySelector(`rect.portlabel-bg[data-entity="${CSS.escape(entityId)}"]`);
          if (bg) {
            bg.setAttribute("x", String(Number(bg.getAttribute("x") || "0") + dx));
            bg.setAttribute("y", String(Number(bg.getAttribute("y") || "0") + dy));
          }
          // Move link/PoE LEDs (absolute SVG coords inside the <g>)
          if (g) {
            g.querySelectorAll(".link-led, .poe-led").forEach(led => {
              led.setAttribute("cx", String(Number(led.getAttribute("cx") || "0") + dx));
              led.setAttribute("cy", String(Number(led.getAttribute("cy") || "0") + dy));
            });
          }
        }
      }
    };

    const refreshExport = () => {
      if (!elJson) return;
      const obj = (this._calibMap && typeof this._calibMap === "object") ? this._calibMap : {};
      elJson.value = JSON.stringify(obj, null, 2);
    };

    const clearMarquee = () => {
      if (!marquee) return;
      marquee.style.display = "none";
      marquee.setAttribute("width", "0");
      marquee.setAttribute("height", "0");
    };

    const normBox = (b) => {
      if (!b || typeof b !== "object") return null;
      const x = Number(b.x); const y = Number(b.y);
      const w = Number(b.w); const h = Number(b.h);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
      return { x, y, w: Math.max(10, w), h: Math.max(10, h) };
    };

    // -----------------------------
    // Layout Editor: Undo / Redo
    // -----------------------------
    // Stores in-memory history only while the Layout Editor is open.
    const _calibHist = this._calibHist || (this._calibHist = { undo: [], redo: [], pending: null });
    const MAX_HIST = 50;

    const snapshotLayout = () => {
      const snap = {
        map: (this._calibMap && typeof this._calibMap === "object") ? this._calibMap : {},
        portsBox: this._calibPortsBox || null,
        uplinkBox: this._calibUplinkBox || null,
        portsOrder: this._calibPortsOrder || "numeric",
        snap: this._calibSnap || 0,
      };
      // JSON round-trip ensures a deep copy and keeps history small.
      return JSON.stringify(snap);
    };

    const applySnapshot = (snapStr) => {
      if (!snapStr) return;
      let snap;
      try { snap = JSON.parse(snapStr); } catch (e) { return; }

      this._calibMap = (snap?.map && typeof snap.map === "object") ? snap.map : {};
      this._calibPortsBox = snap?.portsBox || null;
      this._calibUplinkBox = snap?.uplinkBox || null;
      this._calibPortsOrder = snap?.portsOrder || "numeric";
      this._calibSnap = snap?.snap || 0;

      // Apply map -> SVG immediately
      const gs = Array.from(root.querySelectorAll('.port-svg[data-entity]'));
      gs.forEach(g => {
        const id = g.getAttribute('data-entity');
        const name = (g.getAttribute('data-portname') || '').trim();
        const key = name || id;
        const xy = (key && this._calibMap && this._calibMap[key]) ? this._calibMap[key] : null;
        const r = getPortRect(g);
        if (r && xy && Number.isFinite(Number(xy.x)) && Number.isFinite(Number(xy.y))) {
          const oldX = Number(r.getAttribute("x") || "0");
          const oldY = Number(r.getAttribute("y") || "0");
          const nx = Number(xy.x);
          const ny = Number(xy.y);
          r.setAttribute('x', String(nx));
          r.setAttribute('y', String(ny));
          const dx = nx - oldX;
          const dy = ny - oldY;
          if (Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0)) {
            const t = root.querySelector(`text.portlabel[data-entity="${CSS.escape(id)}"]`);
            if (t) {
              t.setAttribute("x", String(Number(t.getAttribute("x") || "0") + dx));
              t.setAttribute("y", String(Number(t.getAttribute("y") || "0") + dy));
            }
            const bg = root.querySelector(`rect.portlabel-bg[data-entity="${CSS.escape(id)}"]`);
            if (bg) {
              bg.setAttribute("x", String(Number(bg.getAttribute("x") || "0") + dx));
              bg.setAttribute("y", String(Number(bg.getAttribute("y") || "0") + dy));
            }
            // Move link/PoE LEDs (absolute SVG coords inside the <g>)
            g.querySelectorAll(".link-led, .poe-led").forEach(led => {
              led.setAttribute("cx", String(Number(led.getAttribute("cx") || "0") + dx));
              led.setAttribute("cy", String(Number(led.getAttribute("cy") || "0") + dy));
            });
          }
        }
      });

      // Refresh overlays + computed layouts
      updatePortsBoxSvg();
      updateUplinkBoxSvg();
      if (this._calibPortsBoxMode) applyPortsBoxLayout();
      if (this._calibUplinkBoxMode) applyUplinkBoxLayout();
      refreshSelectionStyles();
      refreshSelCount();
      if (elSnap) elSnap.value = String(this._calibSnap || 0);
      if (elOrder) {
        try { elOrder.value = (this._calibPortsOrder === 'odd_even') ? 'odd_even' : 'numeric'; } catch (e) {}
      }
      if (elAdv?.style?.display !== 'none') refreshExport();
      this._calibDirty = true;
    };

    const beginUndo = () => {
      if (_calibHist.pending) return;
      _calibHist.pending = snapshotLayout();
    };

    const commitUndo = () => {
      if (!_calibHist.pending) return;
      const before = _calibHist.pending;
      _calibHist.pending = null;
      const after = snapshotLayout();
      if (before === after) return;

      _calibHist.undo.push(before);
      if (_calibHist.undo.length > MAX_HIST) _calibHist.undo.shift();
      _calibHist.redo.length = 0;
    };

    const doUndo = () => {
      const prev = _calibHist.undo.pop();
      if (!prev) return;
      _calibHist.redo.push(snapshotLayout());
      applySnapshot(prev);
    };

    const doRedo = () => {
      const next = _calibHist.redo.pop();
      if (!next) return;
      _calibHist.undo.push(snapshotLayout());
      applySnapshot(next);
    };

    // Ports box (main/physical ports) overlay
    const setPortsBoxVisible = (vis) => {
      if (portsLayer) portsLayer.style.pointerEvents = vis ? "all" : "none";
      if (portsRect) portsRect.style.display = vis ? "" : "none";
      portsHandles.forEach(h => { h.style.display = vis ? "" : "none"; });
    };

    const updatePortsBoxSvg = () => {
      const b = normBox(this._calibPortsBox);
      if (!portsRect) return;
      // Hide overlay when the tool is off (keep box data for later)
      if (!this._calibPortsBoxMode) {
        portsRect.style.display = "none";
        portsHandles.forEach(h => (h.style.display = "none"));
        return;
      }
      if (!b) {
        // If the tool is enabled but the box hasn't been drawn yet, keep the
        // elements hidden (no box yet), but do not change the tool mode.
        portsRect.style.display = "none";
        portsHandles.forEach(h => h.style.display = "none");
        return;
      }
      portsRect.style.display = "";
      portsRect.setAttribute("x", String(b.x));
      portsRect.setAttribute("y", String(b.y));
      portsRect.setAttribute("width", String(b.w));
      portsRect.setAttribute("height", String(b.h));

      const s = 10, hs = s/2;
      const pts = {
        nw: [b.x - hs, b.y - hs],
        n:  [b.x + b.w/2 - hs, b.y - hs],
        ne: [b.x + b.w - hs, b.y - hs],
        e:  [b.x + b.w - hs, b.y + b.h/2 - hs],
        se: [b.x + b.w - hs, b.y + b.h - hs],
        s:  [b.x + b.w/2 - hs, b.y + b.h - hs],
        sw: [b.x - hs, b.y + b.h - hs],
        w:  [b.x - hs, b.y + b.h/2 - hs],
      };
      portsHandles.forEach(el => {
        const k = el.getAttribute("data-h");
        const p = pts[k];
        if (!p) return;
        el.setAttribute("x", String(p[0]));
        el.setAttribute("y", String(p[1]));
      });

      // Ensure the box remains visible (with handles) whenever the tool is enabled.
      // This prevents the box from disappearing after drawing, so users can resize
      // it the same way as the Uplinks box.
      if (this._calibPortsBoxMode) {
        portsRect.style.display = "";
        portsHandles.forEach(h => (h.style.display = ""));
        if (portsLayer) portsLayer.style.pointerEvents = "all";
      }
    };

    const applyPortsBoxLayout = () => {
      const b = normBox(this._calibPortsBox);
      if (!b) return;

      // We place port SVG groups by translating their *top-left*.
      // To keep ports fully inside the box (and allow tighter packing),
      // we must account for the rendered port glyph width/height.
      // Use the first visible port element as our sizing reference.
      let portW = 0;
      let portH = 0;
      try {
        const sample = svg.querySelector(".port-svg");
        if (sample && typeof sample.getBBox === "function") {
          const bb = sample.getBBox();
          portW = Math.max(0, Number(bb?.width) || 0);
          portH = Math.max(0, Number(bb?.height) || 0);
        }
      } catch (e) {}
      // Fallbacks if getBBox() isn't available (should be rare)
      if (!portW) portW = 18;
      if (!portH) portH = 18;

      const separateUplinks = !!this._config?.show_uplinks_separately;
      const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));

      const gs = Array.from(svg.querySelectorAll(".port-svg[data-entity]"));
      const main = gs.map(g => ({
        g,
        id: g.getAttribute("data-entity"),
        name: (g.getAttribute("data-portname") || "")
      })).filter(p => p.id && (!separateUplinks || !uplinkSet.size || !uplinkSet.has(String(p.name||"").trim().toLowerCase())));
      if (!main.length) return;

      // If the user has explicitly positioned any main (non-uplink) ports, do not auto-pack them.
      // IMPORTANT: when the Layout Editor "Ports box" tool is active, the user is explicitly
      // requesting the card to (re)pack ports inside the box. In that case we MUST ignore
      // any existing saved positions; otherwise changing Order (Odd/Even vs Numeric) will
      // appear to "do nothing" until a port is moved.
      const _posRaw = (this._isCalibrationEnabled() && this._calibMap && typeof this._calibMap === "object")
        ? this._calibMap
        : (this._config?.port_positions && typeof this._config.port_positions === "object" ? this._config.port_positions : null);
      if (_posRaw && typeof _posRaw === "object") {
        const _posKeys = new Set(Object.keys(_posRaw).map(k => String(k||"").trim().toLowerCase()).filter(Boolean));
        const _hasMainPos = main.some(p => _posKeys.has(String(p.name||"").trim().toLowerCase()));
        if (_hasMainPos && !this._calibPortsBoxMode) return;
      }

      // Order: numeric (default) or odd/even (2-row)
      const orderMode = (typeof this._calibPortsOrder === "string" && this._calibPortsOrder) ? this._calibPortsOrder : "numeric";

      const portNum = (name) => {
        const m = String(name || "").match(/(\d+)(?!.*\d)/);
        return m ? parseInt(m[1], 10) : NaN;
      };

      if (orderMode === "odd_even") {
        // Split into odd/even groups based on the last numeric component of the port name.
        const odds = [];
        const evens = [];
        main.forEach(p => {
          const n = portNum(p.name);
          if (Number.isFinite(n) && (n % 2 === 0)) evens.push({ ...p, _n: n });
          else odds.push({ ...p, _n: Number.isFinite(n) ? n : null });
        });

        const cmpNumThenNatural = (a,b) => {
          const an = a._n, bn = b._n;
          if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
          return _ssmNaturalPortCompare(a.name, b.name);
        };

        odds.sort(cmpNumThenNatural);
        evens.sort(cmpNumThenNatural);

        const w = Math.max(10, b.w);
        const h = Math.max(10, b.h);
        const cap = Math.max(1, parseInt(this._config?.ports_per_row, 10) || 24);

        const maxLen = Math.max(odds.length, evens.length);
        const cols = Math.max(1, Math.min(cap, maxLen || 1));

        const hasEvenRow = evens.length > 0;
        const rowGroupSize = hasEvenRow ? 2 : 1;
        const groups = Math.max(1, Math.ceil(maxLen / cols));
        const rows = groups * rowGroupSize;

        // Fit ports *within* the box: last port top-left cannot exceed (x + w - portW)
        const spanX = Math.max(0, w - portW);
        const spanY = Math.max(0, h - portH);
        const stepX = (cols > 1) ? (spanX / (cols - 1)) : 0;
        const stepY = (rows > 1) ? (spanY / (rows - 1)) : 0;

        const place = (arr, rowOffset) => {
          arr.forEach((p, i) => {
            const g = Math.floor(i / cols);
            const c = i % cols;
            const r = g * rowGroupSize + rowOffset;
            const x = Number(b.x) + stepX * c;
            const y = Number(b.y) + stepY * r;
            setPortXY(p.id, applySnap(x), applySnap(y));
          });
        };

        place(odds, 0);
        if (hasEvenRow) place(evens, 1);
      } else {
        // Default: natural numeric-ish order by port name
        main.sort((a,b)=>_ssmNaturalPortCompare(a.name,b.name));

        const n = main.length;
        const w = Math.max(10, b.w);
        const h = Math.max(10, b.h);
        const ratio = w / h;
        const cap = Math.max(1, parseInt(this._config?.ports_per_row, 10) || 24);
        const colsGuess = Math.max(1, Math.round(Math.sqrt(n * ratio)));
        const cols = Math.min(cap, colsGuess);
        const rows = Math.max(1, Math.ceil(n / cols));

        const spanX = Math.max(0, w - portW);
        const spanY = Math.max(0, h - portH);
        const stepX = (cols > 1) ? (spanX / (cols - 1)) : 0;
        const stepY = (rows > 1) ? (spanY / (rows - 1)) : 0;

        main.forEach((p, idx) => {
          const c = idx % cols;
          const r = Math.floor(idx / cols);
          const x = Number(b.x) + stepX * c;
          const y = Number(b.y) + stepY * r;
          setPortXY(p.id, applySnap(x), applySnap(y));
        });
      }
    };

    const setUplinkBoxVisible = (vis) => {
      if (uplLayer) uplLayer.style.pointerEvents = vis ? "all" : "none";
      if (uplRect) uplRect.style.display = vis ? "" : "none";
      uplHandles.forEach(h => { h.style.display = vis ? "" : "none"; });
    };

    const updateUplinkBoxSvg = () => {
      const b = normBox(this._calibUplinkBox);
      if (!uplRect) return;
      // Hide overlay when the tool is off (keep box data for later)
      if (!this._calibUplinkBoxMode) {
        uplRect.style.display = "none";
        uplHandles.forEach(h => (h.style.display = "none"));
        return;
      }
      if (!b) {
        uplRect.style.display = "none";
        uplHandles.forEach(h => h.style.display = "none");
        return;
      }
      uplRect.style.display = "";
      uplRect.setAttribute("x", String(b.x));
      uplRect.setAttribute("y", String(b.y));
      uplRect.setAttribute("width", String(b.w));
      uplRect.setAttribute("height", String(b.h));

      // Handles centered on corners/edges
      const s = 10, hs = s/2;
      const pts = {
        nw: [b.x - hs, b.y - hs],
        n:  [b.x + b.w/2 - hs, b.y - hs],
        ne: [b.x + b.w - hs, b.y - hs],
        e:  [b.x + b.w - hs, b.y + b.h/2 - hs],
        se: [b.x + b.w - hs, b.y + b.h - hs],
        s:  [b.x + b.w/2 - hs, b.y + b.h - hs],
        sw: [b.x - hs, b.y + b.h - hs],
        w:  [b.x - hs, b.y + b.h/2 - hs],
      };


      uplHandles.forEach(el => {
        const k = el.getAttribute("data-h");
        const p = pts[k];
        if (!p) return;
        el.setAttribute("x", String(p[0]));
        el.setAttribute("y", String(p[1]));
      });
    };

// Keep the Uplinks box enclosing all uplink ports (without restricting dragging).
const fitUplinkBoxToPorts = () => {
  try {
    const separateUplinks = !!this._config?.show_uplinks_separately;
    const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
    if (!separateUplinks || !uplinkSet.size) return;
    if (!this._calibUplinkBoxMode) return;

    const gs = Array.from(svg.querySelectorAll(".port-svg[data-entity]"));
    const upl = gs
      .map(g => ({ g, id: g.getAttribute("data-entity"), name: (g.getAttribute("data-portname") || "") }))
      .filter(p => p.id && uplinkSet.has(String(p.name || "").trim().toLowerCase()));
    if (!upl.length) return;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let pw = null, ph = null;

    upl.forEach(p => {
      const r = p.g.querySelector("rect");
      if (!r) return;
      const x = parseFloat(r.getAttribute("x"));
      const y = parseFloat(r.getAttribute("y"));
      const w = parseFloat(r.getAttribute("width"));
      const h = parseFloat(r.getAttribute("height"));
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
      pw = (pw == null) ? w : pw;
      ph = (ph == null) ? h : ph;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    });

    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return;

    const pad = 0;
    const nx = Math.max(0, minX - pad);
    const ny = Math.max(0, minY - pad);
    const minW = (pw != null && Number.isFinite(pw)) ? pw : 1;
    const minH = (ph != null && Number.isFinite(ph)) ? ph : 1;
    const nw = Math.max(minW, (maxX - minX) + (pad * 2));
    const nh = Math.max(minH, (maxY - minY) + (pad * 2));
    this._calibUplinkBox = { x: nx, y: ny, w: nw, h: nh };
    updateUplinkBoxSvg();
    this._calibDirty = true;
  } catch (e) {}
};

// Keep the Ports box enclosing all NON-uplink ports (without restricting dragging).
const fitPortsBoxToPorts = () => {
  try {
    if (!this._calibPortsBoxMode) return;
    const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));

    const gs = Array.from(svg.querySelectorAll(".port-svg[data-entity]"));
    const main = gs
      .map(g => ({ g, id: g.getAttribute("data-entity"), name: (g.getAttribute("data-portname") || "") }))
      .filter(p => p.id && !uplinkSet.has(String(p.name || "").trim().toLowerCase()));
    if (!main.length) return;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let pw = null, ph = null;

    main.forEach(p => {
      const r = p.g.querySelector("rect");
      if (!r) return;
      const x = parseFloat(r.getAttribute("x"));
      const y = parseFloat(r.getAttribute("y"));
      const w = parseFloat(r.getAttribute("width"));
      const h = parseFloat(r.getAttribute("height"));
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
      pw = (pw == null) ? w : pw;
      ph = (ph == null) ? h : ph;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w);
      maxY = Math.max(maxY, y + h);
    });

    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return;

    const pad = 0;
    const nx = Math.max(0, minX - pad);
    const ny = Math.max(0, minY - pad);
    const nw = Math.max(40, (maxX - minX) + (pad * 2));
    const nh = Math.max(40, (maxY - minY) + (pad * 2));
    this._calibPortsBox = { x: nx, y: ny, w: nw, h: nh };
    updatePortsBoxSvg();
    this._calibDirty = true;
  } catch (e) {}
};

    const applyUplinkBoxLayout = () => {
      const b = normBox(this._calibUplinkBox);
      if (!b) return;
      const separateUplinks = !!this._config?.show_uplinks_separately;
      const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
      if (!separateUplinks || !uplinkSet.size) return;

      const gs = Array.from(svg.querySelectorAll(".port-svg[data-entity]"));
      const upl = gs.map(g => ({ g, id: g.getAttribute("data-entity"), name: (g.getAttribute("data-portname")||"") }))
        .filter(p => p.id && uplinkSet.has(String(p.name||"").trim().toLowerCase()));
      if (!upl.length) return;

      // If the user has explicitly positioned any uplink ports, do not auto-pack them.
      const _posRaw = (this._isCalibrationEnabled() && this._calibMap && typeof this._calibMap === "object")
        ? this._calibMap
        : (this._config?.port_positions && typeof this._config.port_positions === "object" ? this._config.port_positions : null);
      if (_posRaw && typeof _posRaw === "object") {
        const _posKeys = new Set(Object.keys(_posRaw).map(k => String(k||"").trim().toLowerCase()).filter(Boolean));
        const _hasUplinkPos = upl.some(p => _posKeys.has(String(p.name||"").trim().toLowerCase()));
        if (_hasUplinkPos) return;
      }

      const n = upl.length;
      const w = Math.max(10, Number(b.w) || 0);
      const h = Math.max(10, Number(b.h) || 0);

      // Account for port size so ports stay INSIDE the box.
      const firstRect = root.querySelector(".port-svg rect");
      const portW = (firstRect && Number.isFinite(parseFloat(firstRect.getAttribute("width"))))
        ? parseFloat(firstRect.getAttribute("width"))
        : Number(this._config?.port_size || 18);
      const portH = (firstRect && Number.isFinite(parseFloat(firstRect.getAttribute("height"))))
        ? parseFloat(firstRect.getAttribute("height"))
        : portW;

      const spanX = Math.max(0, w - portW);
      const spanY = Math.max(0, h - portH);
      const ratio = (spanY > 0) ? (spanX / spanY) : (spanX || 1);

      const cols = Math.max(1, Math.round(Math.sqrt(n * ratio)));
      const rows = Math.max(1, Math.ceil(n / cols));
      const stepX = (cols > 1) ? (spanX / (cols - 1)) : 0;
      const stepY = (rows > 1) ? (spanY / (rows - 1)) : 0;

      const baseX = Number(b.x) || 0;
      const baseY = Number(b.y) || 0;

      upl.forEach((p, idx) => {
        const c = idx % cols;
        const r = Math.floor(idx / cols);
        const x = baseX + stepX * c;
        const y = baseY + stepY * r;
        setPortXY(p.id, applySnap(x), applySnap(y));
      });
    };

    // Ports Box toggle (for main ports)
    if (portsBtn && !portsBtn._ssmBound) {
      portsBtn._ssmBound = true;
      portsBtn.addEventListener("click", () => {
        // Only one box tool active at a time
        this._calibPortsBoxMode = !this._calibPortsBoxMode;
        if (this._calibPortsBoxMode) {
          this._calibUplinkBoxMode = false;
          if (uplBtn) uplBtn.classList.remove("active");
          setUplinkBoxVisible(false);
        }

        portsBtn.classList.toggle("active", !!this._calibPortsBoxMode);
        setMsg(this._calibPortsBoxMode ? "Ports box: drag to draw, drag handles to resize" : "");
        setPortsBoxVisible(!!this._calibPortsBoxMode);
        // Order only applies to Ports box layout; show it only when Ports tool is active
        const orderWrap = root.getElementById("ssm-calib-order-wrap");
        if (orderWrap) orderWrap.style.display = this._calibPortsBoxMode ? "" : "none";

        // Create a default box if enabling and none exists (then fit to current non-uplink ports)
        if (this._calibPortsBoxMode && !normBox(this._calibPortsBox)) {
          this._calibPortsBox = { x: 20, y: 20, w: 240, h: 160 };
        }
        if (this._calibPortsBoxMode) {
          fitPortsBoxToPorts();
        }

        

        updatePortsBoxSvg();
        applyPortsBoxLayout();
        this._calibDirty = true;
        refreshExport();
      });
    }

    // Ports ordering for Ports box layout
    if (elOrder) {
      // Order only applies to Ports tool
      const _orderWrap = root.getElementById("ssm-calib-order-wrap");
      if (_orderWrap) _orderWrap.style.display = this._calibPortsBoxMode ? "" : "none";
      try { elOrder.value = this._calibPortsOrder || "numeric"; } catch (e) {}
      if (!elOrder._ssmBound) {
        elOrder._ssmBound = true;
        elOrder.addEventListener("change", () => {
          this._calibPortsOrder = (elOrder.value || "numeric");
          this._calibDirty = true;
          // When using the Ports box tool, changing order should immediately re-layout.
          if (this._calibPortsBoxMode) {
            try { applyPortsBoxLayout(); } catch (e) {}
          }
          refreshExport();
        });
      }
    }


    // Uplinks Box toggle
    if (uplBtn && !uplBtn._ssmBound) {
      uplBtn._ssmBound = true;
      uplBtn.addEventListener("click", () => {
        // Only one box tool active at a time
        if (!this._calibUplinkBoxMode) {
          this._calibPortsBoxMode = false;
          if (portsBtn) portsBtn.classList.remove("active");
          setPortsBoxVisible(false);
        }
        this._calibUplinkBoxMode = !this._calibUplinkBoxMode;
        uplBtn.classList.toggle("active", !!this._calibUplinkBoxMode);
        setMsg(this._calibUplinkBoxMode ? "Uplinks box: drag to draw, drag handles to resize" : "");
        setUplinkBoxVisible(!!this._calibUplinkBoxMode);

        // Create a default box if enabling and none exists (then fit to current uplink ports)
        if (this._calibUplinkBoxMode && !normBox(this._calibUplinkBox)) {
          this._calibUplinkBox = { x: 20, y: 20, w: 200, h: 140 };
          // Do NOT persist layout editor changes until the user explicitly clicks Save.
        }
        if (this._calibUplinkBoxMode) {
          // Match Ports box behavior: when enabling the tool, tighten the Uplinks box
          // around existing uplink port positions with no padding.
          try { fitUplinkBoxToPorts(); } catch (e) {}
        }

        
        updateUplinkBoxSvg();
        applyUplinkBoxLayout();
        this._calibDirty = true;
        refreshExport();
      });
    }

    // Default: box overlays should NOT be visible unless their tool is enabled.
    setPortsBoxVisible(!!this._calibPortsBoxMode);
    if (this._calibPortsBoxMode) updatePortsBoxSvg();
    setUplinkBoxVisible(!!this._calibUplinkBoxMode);
    if (this._calibUplinkBoxMode) updateUplinkBoxSvg();

    // Snap select

    if (elSnap && !elSnap._ssmBound) {
      elSnap._ssmBound = true;
      elSnap.value = String(this._calibSnap || 0);
      const onSnap = () => {
        this._calibSnap = parseInt(elSnap.value, 10) || 0;
      };
      elSnap.addEventListener("input", onSnap);
      elSnap.addEventListener("change", onSnap);
}

    // Advanced toggle
    if (elAdvToggle && !elAdvToggle._ssmBound) {
      elAdvToggle._ssmBound = true;
      elAdvToggle.addEventListener("click", () => {
        const show = (elAdv?.style?.display === "none");
        if (elAdv) elAdv.style.display = show ? "block" : "none";
        if (show) refreshExport();
      });
    }

    // Copy JSON
    root.getElementById("ssm-calib-copy-json")?.addEventListener("click", () => {
      const txt = elJson?.value || "";
      if (txt) this._copyToClipboard(txt);
    });
    // Apply / Format / Clear JSON (Advanced)
    const elJsonErr = root.getElementById("ssm-calib-json-error");
    const showJsonErr = (msg) => {
      if (!elJsonErr) return;
      if (msg) {
        elJsonErr.textContent = msg;
        elJsonErr.style.display = "block";
      } else {
        elJsonErr.textContent = "";
        elJsonErr.style.display = "none";
      }
    };

    root.getElementById("ssm-calib-apply-json")?.addEventListener("click", () => {
      try {
        showJsonErr("");
        const raw = (elJson?.value || "").trim();
        const obj = raw ? JSON.parse(raw) : {};
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
          throw new Error("JSON must be an object mapping port names to {x,y}.");
        }

        // Build lookup for current SVG ports so we can apply by either Port Name or entity_id.
        const portEls = Array.from(root.querySelectorAll(".port-svg[data-entity]"));
        const byPortName = new Map();
        const byEntity = new Map();
        portEls.forEach((g) => {
          const ent = String(g.getAttribute("data-entity") || "").trim();
          const pn = String(g.getAttribute("data-portname") || "").trim();
          if (ent) byEntity.set(ent.toLowerCase(), ent);
          if (pn) byPortName.set(pn.toLowerCase(), ent);
        });

        // Normalize + validate, then apply directly to current SVG (no full re-render needed).
        const next = {};
        for (const [k, v] of Object.entries(obj)) {
          const key = String(k || "").trim();
          if (!key) continue;
          if (!v || typeof v !== "object") continue;
          const x = Number(v.x);
          const y = Number(v.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;

          const ent =
            byPortName.get(key.toLowerCase()) ||
            byEntity.get(key.toLowerCase()) ||
            null;

          if (!ent) continue;

          const g = root.querySelector(`.port-svg[data-entity="${CSS.escape(ent)}"]`);
          const pn = String(g?.getAttribute("data-portname") || "").trim() || key;
          next[pn] = { x, y };

          const r = g?.querySelector("rect");
          if (r) {
            r.setAttribute("x", String(x));
            r.setAttribute("y", String(y));
          }
        }

        this._calibMap = next;
        this._calibDirty = true;

        // Re-render once (temporarily bypassing freeze) so labels + overlays recompute correctly.
        const prevFreeze = this._freezeRenderWhileCalibrationActive;
        this._freezeRenderWhileCalibrationActive = false;
        this._safeRender();
        this._freezeRenderWhileCalibrationActive = prevFreeze;

        refreshExport();
      } catch (e) {
        showJsonErr(String(e?.message || e));
      }
    });
    root.getElementById("ssm-calib-format-json")?.addEventListener("click", () => {
      try {
        showJsonErr("");
        const raw = (elJson?.value || "").trim();
        const obj = raw ? JSON.parse(raw) : {};
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("JSON must be an object mapping port names to {x,y}.");
        if (elJson) elJson.value = JSON.stringify(obj, null, 2);
      } catch (e) {
        showJsonErr(String(e?.message || e));
      }
    });

    root.getElementById("ssm-calib-clear-json")?.addEventListener("click", () => {
      showJsonErr("");
      // Reset positions immediately WITHOUT closing the Advanced JSON editor.
      // We clear the in-memory overrides, then re-apply the default grid layout
      // to the current SVG and regenerate the JSON from those new positions.
      this._calibMap = {};
      // Mark this layout as auto-generated so gap/per-row/order changes can re-pack automatically.
      this._calibAutoGridEnabled = true;
      this._calibAutoGridMeta = {
        horizontal_port_gap: Number(this._config?.horizontal_port_gap),
        vertical_port_gap: Number(this._config?.vertical_port_gap),
        ports_per_row: parseInt(this._config?.ports_per_row, 10) || 0,
        ports_order: String(this._calibPortsOrder || "numeric"),
      };

      try {
        const gs = Array.from(root.querySelectorAll(".port-svg[data-entity]"));
        const firstRect = gs[0]?.querySelector("rect");
        const P = (firstRect && Number.isFinite(parseFloat(firstRect.getAttribute("width"))))
          ? parseFloat(firstRect.getAttribute("width"))
          : Number(this._config?.port_size || 28);
        const Gh = Number(this._config?.horizontal_port_gap);
        const Gv = Number(this._config?.vertical_port_gap);
        const perRow = Math.max(1, parseInt(this._config?.ports_per_row, 10) || 24);
        // Use the actual current panel width (viewBox) when Panel width is set to 0 (auto).
        // Using config.panel_width directly would be 0 and causes bad centering calculations.
        let W = Number((this._config?.panel_width ?? 1440));
        if (!Number.isFinite(W) || W <= 0) {
          try {
            const svg = root.querySelector("svg");
            const vb = svg?.viewBox?.baseVal;
            if (vb && Number.isFinite(vb.width) && vb.width > 0) W = vb.width;
          } catch (e) {}
        }
        if (!Number.isFinite(W) || W <= 0) W = 1440;
        const sidePad = 28;
        const topPad = 24;
        const usableW = W - 2 * sidePad;
        const totalRowW = perRow * P + Math.max(0, (perRow - 1)) * (Number.isFinite(Gh) ? Gh : 0);
        const startX = sidePad + Math.max(0, (usableW - totalRowW) / 2);

        // Apply to each visible port in DOM order (matches the rendered order).
        let i = 0;
        this._calibApplyingAutoLayout = true;
        const nextMap = {};
        gs.forEach((g) => {
          const id = String(g.getAttribute("data-entity") || "").trim();
          if (!id) return;
          const col = i % perRow;
          const row = Math.floor(i / perRow);
          const x = startX + col * (P + (Number.isFinite(Gh) ? Gh : 0));
          const y = topPad + row * (P + (Number.isFinite(Gv) ? Gv : 0)) + 18;
          setPortXY(id, applySnap(x), applySnap(y));
          const pn = String(g.getAttribute("data-portname") || "").trim() || id;
          const entSuffix = String(id.split(".")[1] || "").trim();
          // Store by port display name AND entity suffix to avoid any dependency on naming conventions.
          // This makes reset+gap changes stable even if Name rules change.
          nextMap[pn] = { x: applySnap(x), y: applySnap(y) };
          if (entSuffix) nextMap[entSuffix] = { x: applySnap(x), y: applySnap(y) };
          i++;
        });
        this._calibApplyingAutoLayout = false;

        // Ensure the live calibration map reflects the reset grid so subsequent config changes
        // (gap/per-row/order) don't snap back to the last saved layout.
        this._calibMap = nextMap;
        try { this._persistCalibDraftToStorage(); } catch (e) {}

        // Also clear selection when doing a full reset.
        this._calibSel?.clear?.();
        refreshSelectionStyles();
        refreshSelCount();

        this._calibDirty = true;
      } catch (e) {
        // Fall back to a simple clear if something unexpected happens.
        this._calibMap = {};
      }

      refreshExport();
      this._persistCalibDraftToStorage();
    });


    // Save / Reset
    root.getElementById("ssm-calib-save")?.addEventListener("click", () => {
// Persist locally for immediate UX, and also emit an event so the editor can
// write the positions back into the card config (so it survives reloads).
this._persistCalibMapToStorage();
this._clearCalibDraftFromStorage();

const safeMap = (this._calibMap && typeof this._calibMap === "object") ? this._calibMap : {};
const vbObj = (this._ssmLastViewBox && this._ssmLastViewBox.w > 0 && this._ssmLastViewBox.h > 0)
  ? { w: this._ssmLastViewBox.w, h: this._ssmLastViewBox.h }
  : null;

// Update in-memory config so the preview immediately reflects the saved layout.
// Then emit a Lovelace editor event so the HA editor persists it.
try {
  const newCfg = { ...(this._config || {}), port_positions: safeMap, viewbox: vbObj || undefined };
  this._config = newCfg;
  this.dispatchEvent(new CustomEvent("config-changed", {
    detail: { config: newCfg },
    bubbles: true,
    composed: true,
  }));
} catch (e) {}

// Also broadcast on window — the card editor listens for this there.
try {
  window.dispatchEvent(new CustomEvent("ssm-port-positions-saved", {
    detail: {
      device: this._config?.device || "",
      background_image: this._config?.background_image || "",
      port_positions: safeMap,
      viewbox: vbObj,
    },
  }));
} catch (e) {}

// Keep a local dispatch as well for any legacy listeners.
try {
  this.dispatchEvent(new CustomEvent("ssm-port-positions-saved", {
    detail: {
      device: this._config?.device || "",
      background_image: this._config?.background_image || "",
      port_positions: safeMap,
      viewbox: vbObj,
    },
    bubbles: true,
    composed: true,
  }));
} catch (e) {}

// Mark clean + show Saved
this._calibDirty = false;
try { setMsg("Saved"); } catch (e) {}

    });

    // Undo / Redo (in-memory only while the Layout Editor is open)
    root.getElementById("ssm-calib-undo")?.addEventListener("click", () => doUndo());
    root.getElementById("ssm-calib-redo")?.addEventListener("click", () => doRedo());

    root.getElementById("ssm-calib-reset")?.addEventListener("click", () => {
      beginUndo();
      this._calibMap = {};
      this._calibSel = new Set();
      refreshSelCount();
      refreshSelectionStyles();
      clearMarquee();
      refreshExport();
      // snap ports back by forcing a re-render next tick
      this._freezeRenderWhileCalibrationActive = false;
      this._safeRender();
      this._calibDirty = true;
      commitUndo();
    });

    root.getElementById("ssm-calib-close")?.addEventListener("click", () => {
      // Exit Layout Editor immediately.
      this._freezeRenderWhileCalibrationActive = false;
      // Persist a "force off" flag so the card editor toggle resets even if the editor is not open.
      try {
        const prefix = (this._config?.device || "") ? String(this._config.device) : "all";
        localStorage.setItem(`ssm_calib_force_off:${prefix}`, String(Date.now()));
      } catch (e) {}
      this._calibUiClosed = false;

      // Ask the editor (if open) to turn the toggle off so it persists when you save.
      try {
        window.dispatchEvent(new CustomEvent("ssm-calibration-closed", {
          detail: { device: this._config?.device || "" }
        }));
      } catch (e) {}

      // Also emit a standard Lovelace editor event as a fallback (works when the card is shown in preview).
      try {
        const newCfg = { ...(this._config || {}), calibration_mode: false };
        this._config = newCfg;
        this.dispatchEvent(new CustomEvent("config-changed", {
          detail: { config: newCfg },
          bubbles: true,
          composed: true,
        }));
      } catch (e) {
        this._config = { ...(this._config || {}), calibration_mode: false };
      }

      this._safeRender();
    });

    // Align / distribute helpers
    const getSelectedGs = () => {
      const sel = this._calibSel || new Set();
      const gs = [];
      sel.forEach(id => {
        const g = root.querySelector(`.port-svg[data-entity="${CSS.escape(id)}"]`);
        if (g) gs.push(g);
      });
      return gs;
    };

    const alignRow = () => {
      const gs = getSelectedGs();
      if (gs.length < 2) return;
      const ref = getGXY(gs[0]);
      if (!ref) return;
      const y = ref.y;
      gs.forEach(g => {
        const id = g.getAttribute("data-entity");
        const xy = getGXY(g);
        if (!id || !xy) return;
        setPortXY(id, xy.x, y);
      });
      this._calibDirty = true;
      if (elAdv?.style?.display !== "none") refreshExport();
    };

    const alignCol = () => {
      const gs = getSelectedGs();
      if (gs.length < 2) return;
      const ref = getGXY(gs[0]);
      if (!ref) return;
      const x = ref.x;
      gs.forEach(g => {
        const id = g.getAttribute("data-entity");
        const xy = getGXY(g);
        if (!id || !xy) return;
        setPortXY(id, x, xy.y);
      });
      this._calibDirty = true;
      if (elAdv?.style?.display !== "none") refreshExport();
    };

    const distribute = (axis) => {
      const gs = getSelectedGs();
      if (gs.length < 2) return;

      const pts = gs
        .map(g => ({ g, id: g.getAttribute("data-entity"), xy: getGXY(g) }))
        .filter(o => o.id && o.xy);

      if (pts.length < 2) return;

      // With only 2 points, "distribute" is still useful: place the 2nd item at a sane default spacing
      // (port size + gap) from the 1st item so it visibly does something for 2-row switches.
      if (pts.length === 2) {
        pts.sort((a,b)=> axis==="x" ? a.xy.x-b.xy.x : a.xy.y-b.xy.y);
        const r0 = getPortRect(pts[0].g);
        const size = r0 ? parseFloat(r0.getAttribute("width")) : NaN;
        const gap = Number(this._config?.port_gap ?? 0);
        const defaultStep = (Number.isFinite(size) ? size : 0) + (Number.isFinite(gap) ? gap : 0);

        const v0 = pts[0].xy[axis];
        const v1 = Number.isFinite(defaultStep) && defaultStep > 0 ? (v0 + defaultStep) : pts[1].xy[axis];

        if (axis === "x") setPortXY(pts[1].id, v1, pts[1].xy.y);
        else setPortXY(pts[1].id, pts[1].xy.x, v1);

        this._calibDirty = true;
        if (elAdv?.style?.display !== "none") refreshExport();
        return;
      }

      pts.sort((a,b)=> axis==="x" ? a.xy.x-b.xy.x : a.xy.y-b.xy.y);
      const first = pts[0].xy[axis], last = pts[pts.length-1].xy[axis];
      const step = (last - first) / (pts.length - 1);
      pts.forEach((p, i) => {
        const v = first + step * i;
        if (axis === "x") setPortXY(p.id, v, p.xy.y);
        else setPortXY(p.id, p.xy.x, v);
      });
      this._calibDirty = true;
      if (elAdv?.style?.display !== "none") refreshExport();
    };

    root.getElementById("ssm-calib-align-row")?.addEventListener("click", alignRow);
    root.getElementById("ssm-calib-align-col")?.addEventListener("click", alignCol);
    root.getElementById("ssm-calib-dist-h")?.addEventListener("click", () => distribute("x"));
    root.getElementById("ssm-calib-dist-v")?.addEventListener("click", () => distribute("y"));
    // Cursor coordinates + box clicks + marquee select
    const hit = root.getElementById("ssm-calib-hit");
    if (hit && !hit._ssmBound) {
      hit._ssmBound = true;

      let boxSelecting = false;
      let boxPid = null;
      let boxStart = null;

	      // Auto layout drag-box state
	      let saDragging = false;
	      let saPid = null;
	      let saStart = null;

      // Uplinks Box interaction state
      let ubActive = false;
      let ubPid = null;
      let ubKind = null; // "draw" | "move" | "resize"
      let ubHandle = null; // handle key
      let ubStart = null; // pointer start pt
      let ubOrig = null;  // original box

      // Ports Box interaction state
      let pbActive = false;
      let pbPid = null;
      let pbKind = null; // "draw" | "move" | "resize"
      let pbHandle = null;
      let pbStart = null;
      let pbOrig = null
      let pbMoveStartPositions = null; // Map entity_id -> {x,y} for moving ports box
      let pbResizeStartPositions = null; // Map entity_id -> {x,y} for resizing ports box
      let ubMoveStartPositions = null; // Map entity_id -> {x,y} for moving uplinks box
      let ubResizeStartPositions = null; // Map entity_id -> {x,y} for resizing uplinks box
;
	const onMove = (ev) => {
        const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
        if (elXY) elXY.textContent = `${Math.round(pt.x)}, ${Math.round(pt.y)}`;

	        if (saDragging && saPid === ev.pointerId && saStart) {
	          ev.preventDefault();
	          const x1 = saStart.x, y1 = saStart.y;
	          const x2 = pt.x, y2 = pt.y;
	          const rx = Math.min(x1, x2);
	          const ry = Math.min(y1, y2);
	          const rw = Math.abs(x2 - x1);
	          const rh = Math.abs(y2 - y1);
	          if (marquee) {
	            marquee.style.display = "block";
	            marquee.setAttribute("x", String(rx));
	            marquee.setAttribute("y", String(ry));
	            marquee.setAttribute("width", String(rw));
	            marquee.setAttribute("height", String(rh));
	          }
	          return;
	        }

        if (pbActive && pbPid === ev.pointerId && pbStart) {
          ev.preventDefault();
          const b0 = pbOrig || normBox(this._calibPortsBox) || { x: pt.x, y: pt.y, w: 240, h: 160 };
          const dx = pt.x - pbStart.x;
          const dy = pt.y - pbStart.y;

          let nb = { ...b0 };
          // Allow tight packing: keep minimums near the glyph size instead of large fixed values.
          // This lets users shrink the box to reduce inter-port spacing.
          let minW = 10, minH = 10;
          try {
            const sample = svg.querySelector('.port-svg');
            if (sample && typeof sample.getBBox === 'function') {
              const bb = sample.getBBox();
              minW = Math.max(minW, (Number(bb?.width) || 0));
              minH = Math.max(minH, (Number(bb?.height) || 0));
            }
          } catch (e) {}

          if (pbKind === "draw") {
            const x1 = pbStart.x, y1 = pbStart.y;
            const x2 = pt.x, y2 = pt.y;
            nb.x = Math.min(x1, x2);
            nb.y = Math.min(y1, y2);
            nb.w = Math.max(minW, Math.abs(x2 - x1));
            nb.h = Math.max(minH, Math.abs(y2 - y1));
          } else if (pbKind === "move") {
            nb.x = b0.x + dx;
            nb.y = b0.y + dy;
            // Move physical ports along with the box (container behavior).
            if (pbMoveStartPositions && pbMoveStartPositions.size) {
              pbMoveStartPositions.forEach((pos, id) => {
                setPortXY(id, applySnap(pos.x + dx), applySnap(pos.y + dy));
              });
            }
          } else if (pbKind === "resize") {
            const h = String(pbHandle || "");
            if (h.includes("e")) nb.w = Math.max(minW, b0.w + dx);
            if (h.includes("s")) nb.h = Math.max(minH, b0.h + dy);
            if (h.includes("w")) {
              const nw = Math.max(minW, b0.w - dx);
              nb.x = b0.x + (b0.w - nw);
              nb.w = nw;
            }
            if (h.includes("n")) {
              const nh = Math.max(minH, b0.h - dy);
              nb.y = b0.y + (b0.h - nh);
              nb.h = nh;
            }
          }

          
          // When resizing, treat the box as a container: scale main (non-uplink) ports to stay inside.
          if (pbKind === "resize" && pbResizeStartPositions && pbResizeStartPositions.size) {
            const ow = Math.max(1e-6, Number(b0.w) || 0);
            const oh = Math.max(1e-6, Number(b0.h) || 0);
            const nx = Number(nb.x) || 0;
            const ny = Number(nb.y) || 0;
            const nw = Math.max(1e-6, Number(nb.w) || 0);
            const nh = Math.max(1e-6, Number(nb.h) || 0);

            const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : v));

            pbResizeStartPositions.forEach((pos, id) => {
              if (!pos || !id) return;
              const rx = clamp01((Number(pos.x) - Number(b0.x)) / ow);
              const ry = clamp01((Number(pos.y) - Number(b0.y)) / oh);
              const x = nx + rx * nw;
              const y = ny + ry * nh;
              setPortXY(id, applySnap(x), applySnap(y));
            });
          }

this._calibPortsBox = nb;
          updatePortsBoxSvg();
          if (pbKind === "draw") applyPortsBoxLayout();
          this._calibDirty = true;
          return;
        }

        if (ubActive && ubPid === ev.pointerId && ubStart) {
          ev.preventDefault();
          const b0 = ubOrig || normBox(this._calibUplinkBox) || { x: pt.x, y: pt.y, w: 120, h: 90 };
          const dx = pt.x - ubStart.x;
          const dy = pt.y - ubStart.y;

          let nb = { ...b0 };

          const minW = 40, minH = 30;

          if (ubKind === "draw") {
            const x1 = ubStart.x, y1 = ubStart.y;
            const x2 = pt.x, y2 = pt.y;
            nb.x = Math.min(x1, x2);
            nb.y = Math.min(y1, y2);
            nb.w = Math.max(minW, Math.abs(x2 - x1));
            nb.h = Math.max(minH, Math.abs(y2 - y1));
          } else if (ubKind === "move") {
            nb.x = b0.x + dx;
            nb.y = b0.y + dy;
            // Move uplink ports along with the box (container behavior).
            if (ubMoveStartPositions && ubMoveStartPositions.size) {
              ubMoveStartPositions.forEach((pos, id) => {
                setPortXY(id, applySnap(pos.x + dx), applySnap(pos.y + dy));
              });
            }
          } else if (ubKind === "resize") {
            const h = String(ubHandle || "");
            // edge/corner logic
            if (h.includes("e")) nb.w = Math.max(minW, b0.w + dx);
            if (h.includes("s")) nb.h = Math.max(minH, b0.h + dy);
            if (h.includes("w")) { 
              const nw = Math.max(minW, b0.w - dx);
              nb.x = b0.x + (b0.w - nw);
              nb.w = nw;
            }
            if (h.includes("n")) {
              const nh = Math.max(minH, b0.h - dy);
              nb.y = b0.y + (b0.h - nh);
              nb.h = nh;
            }
          }

          
          // When resizing, treat the box as a container: scale uplink ports to stay inside.
          if (ubKind === "resize" && ubResizeStartPositions && ubResizeStartPositions.size) {
            const ow = Math.max(1e-6, Number(b0.w) || 0);
            const oh = Math.max(1e-6, Number(b0.h) || 0);
            const nx = Number(nb.x) || 0;
            const ny = Number(nb.y) || 0;
            const nw = Math.max(1e-6, Number(nb.w) || 0);
            const nh = Math.max(1e-6, Number(nb.h) || 0);

            const clamp01 = (v) => (v < 0 ? 0 : (v > 1 ? 1 : v));

            ubResizeStartPositions.forEach((pos, id) => {
              if (!pos || !id) return;
              const rx = clamp01((Number(pos.x) - Number(b0.x)) / ow);
              const ry = clamp01((Number(pos.y) - Number(b0.y)) / oh);
              const x = nx + rx * nw;
              const y = ny + ry * nh;
              setPortXY(id, applySnap(x), applySnap(y));
            });
          }

this._calibUplinkBox = nb;
          updateUplinkBoxSvg();
                    this._calibDirty = true;
          return;
        }

        if (boxSelecting && boxPid === ev.pointerId && boxStart) {
          ev.preventDefault();
          const x1 = boxStart.x, y1 = boxStart.y;
          const x2 = pt.x, y2 = pt.y;
          const rx = Math.min(x1, x2);
          const ry = Math.min(y1, y2);
          const rw = Math.abs(x2 - x1);
          const rh = Math.abs(y2 - y1);
          if (marquee) {
            marquee.style.display = "block";
            marquee.setAttribute("x", String(rx));
            marquee.setAttribute("y", String(ry));
            marquee.setAttribute("width", String(rw));
            marquee.setAttribute("height", String(rh));
          }
        }
      };

	      const onUp = (ev) => {
        const isPb = (pbPid === ev.pointerId);
        const isUb = (ubPid === ev.pointerId);
        const isBox = (boxPid === ev.pointerId);
	        const isSa = (saPid === ev.pointerId);

	        if (!isPb && !isUb && !isBox && !isSa) return;
	        try { hit.releasePointerCapture(ev.pointerId); } catch (e) {}
	        const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
	        if (isSa && saDragging && saStart) {
	          // Commit box
	          saDragging = false;
	          saPid = null;
	          const pt2 = pt;
	          const pt1 = saStart;
	          saStart = null;
	          clearMarquee();
	          this._calibAssist = null;
	          this._calibAssistPt1 = null;
	          setMsg("Applying…");
	
	          const applyAutoLayout = (pt1, pt2) => {
	            // Build odd/top even/bottom two-row layout from currently rendered ports
	            const gs = Array.from(root.querySelectorAll(".port-svg[data-entity]"));
	            const ports = gs.map(g => {
	              const id = g.getAttribute("data-entity");
	              const name = g.getAttribute("data-portname") || "";
	              const m = name.match(/(\d+)(?!.*\d)/);
	              const n = m ? parseInt(m[1], 10) : NaN;
	              return { id, name, n };
	            }).filter(p => p.id);

	            const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
	            const separateUplinks = !!this._config?.show_uplinks_separately;
	            const uplinks = (separateUplinks && uplinkSet.size) ? ports.filter(p => uplinkSet.has(String(p.name||"").trim().toLowerCase())) : [];
	            const mainPorts = (separateUplinks && uplinks.length) ? ports.filter(p => !uplinkSet.has(String(p.name||"").trim().toLowerCase())) : ports;

	            const odds = mainPorts.filter(p => Number.isFinite(p.n) && (p.n % 2 === 1)).sort((a,b)=>a.n-b.n);
	            const evens = mainPorts.filter(p => Number.isFinite(p.n) && (p.n % 2 === 0)).sort((a,b)=>a.n-b.n);
	            const useTwoRow = odds.length && evens.length;

	            const count = mainPorts.length;
	            const cols = Math.max(1, Math.ceil(count / 2));
	            const xMin = Math.min(pt1.x, pt2.x);
	            const xMax = Math.max(pt1.x, pt2.x);
	            const yTop = Math.min(pt1.y, pt2.y);
	            const yBot = Math.max(pt1.y, pt2.y);

	            // Auto layout should create a visible, resizable Ports box from the drag bounds
	            // (same UX concept as the Uplinks box). This is editor-only state and is NOT
	            // persisted until the user explicitly clicks Save.
	            try {
	              this._calibPortsBox = {
	                x: xMin,
	                y: yTop,
	                w: Math.max(80, xMax - xMin),
	                h: Math.max(60, yBot - yTop),
	              };
	              this._calibPortsBoxMode = true;
	              if (portsBtn) portsBtn.classList.add("active");
	              setPortsBoxVisible(true);
	              updatePortsBoxSvg();
	            } catch (e) {}
	            const step = (cols > 1) ? (xMax - xMin) / (cols - 1) : 0;
	
	            const placeSeq = (arr, y) => {
	              arr.forEach((p, i) => {
	                const x = xMin + step * i;
	                setPortXY(p.id, applySnap(x), applySnap(y));
	              });
	            };

	            if (useTwoRow) {
	              placeSeq(odds, yTop);
	              placeSeq(evens, yBot);
	            } else {
	              const top = mainPorts.slice(0, cols);
	              const bot = mainPorts.slice(cols);
	              placeSeq(top, yTop);
	              placeSeq(bot, yBot);
	            }

	            // Place uplinks into Uplinks Box (grid)
	            if (uplinks && uplinks.length) {
	              const ensureBox = () => {
	                if (this._calibUplinkBox && typeof this._calibUplinkBox === "object" && this._calibUplinkBox.w > 0 && this._calibUplinkBox.h > 0) {
	                  return this._calibUplinkBox;
	                }
	                const pad = 16;
	                const boxW = Math.max(120, Math.min(260, (xMax - xMin) * 0.45 || 200));
	                const boxH = Math.max(90, Math.min(220, (yBot - yTop) || 160));
	                const bx = xMax + pad;
	                const by = yTop;
	                this._calibUplinkBox = { x: bx, y: by, w: boxW, h: boxH };
	                return this._calibUplinkBox;
	              };
	
	              const box = ensureBox();
	              // Make the Uplinks box visible/resizable after auto layout (editor-only state;
	              // persisted only when the user clicks Save).
	              try {
	                this._calibUplinkBoxMode = true;
	                if (uplBtn) uplBtn.classList.add("active");
	                setUplinkBoxVisible(true);
	                updateUplinkBoxSvg();
	              } catch (e) {}
	              const placeInBox = (arr, b) => {
                const n = arr.length;
                if (!n) return;
                const w = Math.max(10, Number(b.w) || 0);
                const h = Math.max(10, Number(b.h) || 0);

                // Account for port size so ports stay INSIDE the box.
                const firstRect = root.querySelector(".port-svg rect");
                const portW = (firstRect && Number.isFinite(parseFloat(firstRect.getAttribute("width"))))
                  ? parseFloat(firstRect.getAttribute("width"))
                  : Number(this._config?.port_size || 18);
                const portH = (firstRect && Number.isFinite(parseFloat(firstRect.getAttribute("height"))))
                  ? parseFloat(firstRect.getAttribute("height"))
                  : portW;

                const spanX = Math.max(0, w - portW);
                const spanY = Math.max(0, h - portH);
                const ratio = (spanY > 0) ? (spanX / spanY) : spanX;

                const cols = Math.max(1, Math.round(Math.sqrt(n * (ratio || 1))));
                const rows = Math.max(1, Math.ceil(n / cols));
                const stepX = (cols > 1) ? (spanX / (cols - 1)) : 0;
                const stepY = (rows > 1) ? (spanY / (rows - 1)) : 0;

                const baseX = Number(b.x) || 0;
                const baseY = Number(b.y) || 0;

                arr.forEach((p, idx) => {
                  const c = idx % cols;
                  const r = Math.floor(idx / cols);
                  const x = baseX + stepX * c;
                  const y = baseY + stepY * r;
                  setPortXY(p.id, applySnap(x), applySnap(y));
                });
              };
	              placeInBox(uplinks, box);
	            }

	            this._calibDirty = true;
	            if (elAdv?.style?.display !== "none") refreshExport();
	            refreshSelCount();
	          };

	          applyAutoLayout(pt1, pt2);
	          setMsg("Done");
	          setTimeout(() => setMsg(""), 1200);
	
	          window.removeEventListener("pointermove", onMove);
	          window.removeEventListener("pointerup", onUp);
	          return;
	        }
	        if (isPb && pbActive) {
          // Commit ports box changes (do not persist until user clicks Save)
          const pbWasMove = (pbKind === "move");
          pbActive = false;
          pbPid = null;
          pbHandle = null;
          pbStart = null;
          pbOrig = null;
          pbMoveStartPositions = null;
          pbResizeStartPositions = null;
          // Keep the ports box visible while the Ports box tool remains active,
          // so users can immediately grab handles to resize (same UX as Uplinks box).
          if (this._calibPortsBoxMode) setPortsBoxVisible(true);
          updatePortsBoxSvg();
                    setMsg("");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          commitUndo();
          pbKind = null;
          return;
        }

        if (isUb && ubActive) {
          // Commit uplinks box changes
          const ubWasMove = (ubKind === "move");
          ubActive = false;
          ubPid = null;
          ubHandle = null;
          ubStart = null;
          ubOrig = null;
          ubMoveStartPositions = null;
          ubResizeStartPositions = null;
          // Do NOT persist layout editor changes until the user explicitly clicks Save.
          // Match Ports box behavior: when finishing a draw/resize/move, tighten the
          // box around current uplink port positions (no padding) so it hugs ports.
          try { fitUplinkBoxToPorts(); } catch (e) {}
          updateUplinkBoxSvg();
          // Do not auto-pack uplinks on resize/draw end; user-driven box is authoritative.
          setMsg("");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          commitUndo();
          ubKind = null;
          return;
        }
if (boxSelecting && boxStart) {
          const x1 = boxStart.x, y1 = boxStart.y;
          const x2 = pt.x, y2 = pt.y;
          const rx = Math.min(x1, x2);
          const ry = Math.min(y1, y2);
          const rw = Math.abs(x2 - x1);
          const rh = Math.abs(y2 - y1);
          clearMarquee();

          const gs = Array.from(root.querySelectorAll(".port-svg[data-entity]"));
          const next = new Set();
          gs.forEach(g => {
            const r = getPortRect(g);
            if (!r) return;
            const x = parseFloat(r.getAttribute("x"));
            const y = parseFloat(r.getAttribute("y"));
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
              const id = g.getAttribute("data-entity");
              if (id) next.add(id);
            }
          });
          this._calibSel = next;
          refreshSelCount();
          refreshSelectionStyles();
          setMsg("");
        }

        boxSelecting = false;
        boxPid = null;
        boxStart = null;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };

      hit.addEventListener("pointermove", (ev) => {
        const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
        if (elXY) elXY.textContent = `${Math.round(pt.x)}, ${Math.round(pt.y)}`;
      });

      // Uplinks box: move/resize via rect + handles (only when mode is active)
      // Ports box: move/resize via rect + handles (only when mode is active)
      const startPbDrag = (ev, kind, handle) => {
        if (!this._calibPortsBoxMode) return;
        ev.preventDefault();
        ev.stopPropagation();
        beginUndo();
        const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
        pbActive = true;
        pbPid = ev.pointerId;
        pbKind = kind;
        pbHandle = handle || null;
        pbStart = pt;
        pbOrig = normBox(this._calibPortsBox) || { x: pt.x, y: pt.y, w: 240, h: 160 };
        // If moving the Ports box, treat it as a container: move physical (non-uplink) ports with it.
        pbMoveStartPositions = null;
        pbResizeStartPositions = null;
        try {
          const uplSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
          const gs = Array.from(svg.querySelectorAll(".port-svg[data-entity]"));
          const map = new Map();
          gs.forEach(g => {
            const id = g.getAttribute("data-entity");
            if (!id) return;
            const nm = String(g.getAttribute("data-portname") || "").trim().toLowerCase();
            if (uplSet.has(nm)) return; // leave uplinks to the uplinks box
            const r = getPortRect(g);
            if (!r) return;
            const x = Number(r.getAttribute("x"));
            const y = Number(r.getAttribute("y"));
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            map.set(id, { x, y });
          });
          if (kind === "move") pbMoveStartPositions = map;
          if (kind === "resize") pbResizeStartPositions = map;
        } catch (e) {
          pbMoveStartPositions = null;
          pbResizeStartPositions = null;
        }

        setPortsBoxVisible(true);
        updatePortsBoxSvg();
        try { ev.target.setPointerCapture(ev.pointerId); } catch (e) {}
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", onUp, { passive: false });
      };

      if (portsRect && !portsRect._ssmBound) {
        portsRect._ssmBound = true;
        portsRect.addEventListener("pointerdown", (ev) => startPbDrag(ev, "move", null));
      }
      portsHandles.forEach(h => {
        if (h._ssmBound) return;
        h._ssmBound = true;
        h.addEventListener("pointerdown", (ev) => startPbDrag(ev, "resize", h.getAttribute("data-h")));
      });

      const startUbDrag = (ev, kind, handle) => {
        if (!this._calibUplinkBoxMode) return;
        ev.preventDefault();
        ev.stopPropagation();
        beginUndo();
        const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
        ubActive = true;
        ubPid = ev.pointerId;
        ubKind = kind;
        ubHandle = handle || null;
        ubStart = pt;
        ubOrig = normBox(this._calibUplinkBox) || { x: pt.x, y: pt.y, w: 140, h: 100 };
        // If moving the Uplinks box, treat it as a container: move uplink ports with it.
        ubMoveStartPositions = null;
        ubResizeStartPositions = null;
        try {
          const uplSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
          const gs = Array.from(svg.querySelectorAll(".port-svg[data-entity]"));
          const map = new Map();
          gs.forEach(g => {
            const id = g.getAttribute("data-entity");
            if (!id) return;
            const nm = String(g.getAttribute("data-portname") || "").trim().toLowerCase();
            if (!uplSet.has(nm)) return;
            const r = getPortRect(g);
            if (!r) return;
            const x = Number(r.getAttribute("x"));
            const y = Number(r.getAttribute("y"));
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            map.set(id, { x, y });
          });
          if (kind === "move") ubMoveStartPositions = map;
          if (kind === "resize") ubResizeStartPositions = map;
        } catch (e) {
          ubMoveStartPositions = null;
          ubResizeStartPositions = null;
        }

        setUplinkBoxVisible(true);
        updateUplinkBoxSvg();
        try { ev.target.setPointerCapture(ev.pointerId); } catch (e) {}
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", onUp, { passive: false });
      };

      if (uplRect && !uplRect._ssmBound) {
        uplRect._ssmBound = true;
        uplRect.addEventListener("pointerdown", (ev) => startUbDrag(ev, "move", null));
      }
      uplHandles.forEach(h => {
        if (h._ssmBound) return;
        h._ssmBound = true;
        h.addEventListener("pointerdown", (ev) => startUbDrag(ev, "resize", h.getAttribute("data-h")));
      });


	      hit.addEventListener("pointerdown", (ev) => {
	        // Auto layout: click + drag to draw the bounds
	        if (this._calibAssist === "drag") {
	          const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
	          saDragging = true;
	          saPid = ev.pointerId;
	          saStart = pt;
	          this._calibAssistPt1 = pt;
	          try { hit.setPointerCapture(ev.pointerId); } catch (e) {}
	          window.addEventListener("pointermove", onMove, { passive: false });
	          window.addEventListener("pointerup", onUp, { passive: false });
	          return;
	        }

        // Ports box draw
        if (this._calibPortsBoxMode) {
          beginUndo();
          pbActive = true;
          pbPid = ev.pointerId;
          pbKind = "draw";
          pbHandle = null;
          pbStart = this._svgPoint(svg, ev.clientX, ev.clientY);
          pbOrig = null;
          setPortsBoxVisible(true);
          updatePortsBoxSvg();
          try { hit.setPointerCapture(ev.pointerId); } catch (e) {}
          window.addEventListener("pointermove", onMove, { passive: false });
          window.addEventListener("pointerup", onUp, { passive: false });
          return;
        }

        // Box select / Uplinks box draw
        if (this._calibUplinkBoxMode) {
          // Draw a new uplinks box (marquee-style)
          beginUndo();
          ubActive = true;
          ubPid = ev.pointerId;
          ubKind = "draw";
          ubHandle = null;
          ubStart = this._svgPoint(svg, ev.clientX, ev.clientY);
          ubOrig = null;
          setUplinkBoxVisible(true);
          updateUplinkBoxSvg();
          try { hit.setPointerCapture(ev.pointerId); } catch (e) {}
          window.addEventListener("pointermove", onMove, { passive: false });
          window.addEventListener("pointerup", onUp, { passive: false });
          return;
        }

        boxSelecting = true;
        boxPid = ev.pointerId;
        boxStart = this._svgPoint(svg, ev.clientX, ev.clientY);
        try { hit.setPointerCapture(ev.pointerId); } catch (e) {}
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", onUp, { passive: false });
}, { passive: true });
    }

    // Clicking + dragging ports: selection + group move
    root.querySelectorAll(".port-svg[data-entity]").forEach(g => {
      if (g._ssmCalibBound) return;
      g._ssmCalibBound = true;

      let dragging = false;
      let dragPointerId = null;
      let dragStartPt = null;
      let dragStartPositions = null;
      let dragUplinkIds = null;

      const onMove = (ev) => {
        if (!dragging || dragPointerId !== ev.pointerId || !dragStartPt || !dragStartPositions) return;
        ev.preventDefault();
        const pt = this._svgPoint(svg, ev.clientX, ev.clientY);
        const dx = pt.x - dragStartPt.x;
        const dy = pt.y - dragStartPt.y;

        dragStartPositions.forEach((pos, id) => {
          let x = applySnap(pos.x + dx);
          let y = applySnap(pos.y + dy);
          setPortXY(id, x, y);
        });

        // Keep the Uplinks box enclosing uplink ports while dragging (without constraining movement).
        if (this._config?.show_uplinks_separately) {
          try {
            const uplSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
            if (uplSet.size) {
              const uplRects = Array.from(svg.querySelectorAll('.port-svg[data-entity]'))
                .filter(g => uplSet.has(String(g.getAttribute('data-portname') || '').trim().toLowerCase()))
                .map(g => getPortRect(g))
                .filter(Boolean);

              if (uplRects.length) {
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                uplRects.forEach(r => {
                  const x = Number(r.getAttribute('x'));
                  const y = Number(r.getAttribute('y'));
                  const w = Number(r.getAttribute('width'));
                  const h = Number(r.getAttribute('height'));
                  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
                  minX = Math.min(minX, x);
                  minY = Math.min(minY, y);
                  maxX = Math.max(maxX, x + w);
                  maxY = Math.max(maxY, y + h);
                });

                if (Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY)) {
                  const pad = 0;
                  const nx = Math.max(0, minX - pad);
                  const ny = Math.max(0, minY - pad);
                  const nw = Math.max(1, (maxX - minX) + (2 * pad));
                  const nh = Math.max(1, (maxY - minY) + (2 * pad));
                  this._calibUplinkBox = { x: nx, y: ny, w: nw, h: nh };
                  updateUplinkBoxSvg();
                }
              }
            }
          } catch (e) {}
        }

if (elAdv?.style?.display !== "none") refreshExport();
        this._calibDirty = true;
      };

      const onUp = (ev) => {
        if (dragPointerId !== ev.pointerId) return;
        try { g.releasePointerCapture(ev.pointerId); } catch (e) {}
        dragging = false;
        dragPointerId = null;
        dragStartPt = null;
        dragStartPositions = null;
        dragUplinkIds = null;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);

        commitUndo();
      };

      g.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();

        const id = g.getAttribute("data-entity");
        if (!id) return;

        // Selection logic
        if ((ev.ctrlKey || ev.metaKey)) {
          if (this._calibSel.has(id)) this._calibSel.delete(id);
          else this._calibSel.add(id);
        } else {
          // If the clicked port is already part of the current multi-selection,
          // keep the selection so users can drag the whole group.
          // Only collapse to a single-item selection when clicking a different port.
          if (!this._calibSel.has(id)) {
            this._calibSel = new Set([id]);
          }
        }
        refreshSelCount();
        refreshSelectionStyles();

        // Track in-memory undo history for any drag/move operations.
        beginUndo();
        // Manual moves disable auto grid re-packing.
        if (!this._calibApplyingAutoLayout) this._calibAutoGridEnabled = false;
// Begin group drag for current selection
        dragging = true;
        dragPointerId = ev.pointerId;
        dragStartPt = this._svgPoint(svg, ev.clientX, ev.clientY);
        dragStartPositions = new Map();
        dragUplinkIds = new Set();

        // Determine which selected ports are uplinks (by Port Name match to uplink_ports).
        const _uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
        const _separate = !!this._config?.show_uplinks_separately;

        this._calibSel.forEach(selId => {
          const gg = root.querySelector(`.port-svg[data-entity="${CSS.escape(selId)}"]`);
          const xy = getGXY(gg);
          if (xy) dragStartPositions.set(selId, { x: xy.x, y: xy.y });

          if (_separate && _uplinkSet.size && gg) {
            const pn = String(gg.getAttribute("data-portname") || "").trim().toLowerCase();
            if (pn && _uplinkSet.has(pn)) dragUplinkIds.add(selId);
          }
        });

        try { g.setPointerCapture(ev.pointerId); } catch (e) {}
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", onUp, { passive: false });
      }, { passive: false });
    });

    // Initial refresh
    refreshSelCount();
    refreshSelectionStyles();
    if (elSnap) elSnap.value = String(this._calibSnap || 0);
    if (elAdv?.style?.display !== "none") refreshExport();
  }



  async _render() {
    if (!this.shadowRoot || !this._config || !this._hass) return;

    const data = await this._discoverEntities(); if (!data) return;
    let { phys, virt, diag } = data;

    // Enforce Hide ports at render-time as a final guard (prevents any discovery path from re-introducing hidden ports)
    const __hideSet = new Set(((this._config?.hide_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
    if (__hideSet.size) {
      const _isHidden = (id, st) => {
        const a = st?.attributes || {};
        const nRaw = String(a.Name || a.name || "").trim();
        const nKey = nRaw.toLowerCase();
        const idKey = String(id || "").trim().toLowerCase();
        return (nKey && __hideSet.has(nKey)) || (idKey && __hideSet.has(idKey));
      };
      phys = phys.filter(([id, st]) => !_isHidden(id, st));
      virt = virt.filter(([id, st]) => !_isHidden(id, st));
    }

    const prefix = this._inferDevicePrefix();
    let isOffline = false;
    if (prefix) {
      const diagPrefix = prefix.replace(/_[a-z0-9]+\d+(_\d+)?$/i, "");
      const infoEid = Object.keys(this._hass.states).find(k => 
        k.startsWith("sensor.") && 
        (k.includes(diagPrefix) || k.includes(prefix)) && 
        (k.endsWith("_device_info") || k.endsWith("_device_information"))
      );
      if (infoEid && this._hass.states[infoEid]?.state === "unavailable") {
        isOffline = true;
      }
    }
    if (!isOffline && phys.length > 0 && phys.every(([, st]) => st.state === "unavailable")) {
      isOffline = true;
    }

    const offlineBanner = isOffline ? `
      <div class="offline-banner">
        <ha-icon icon="mdi:cloud-off-outline"></ha-icon>
        <span>Switch Connection Lost (Offline)</span>
      </div>
    ` : "";

    const style = `
      :host { display:block; }
      ha-card {
        display: block;
        background: color-mix(in srgb, var(--ha-card-background, var(--card-background-color, #1e1e24)) 75%, transparent);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
        border-radius: var(--ha-card-border-radius, 16px);
        box-shadow: var(--ha-card-box-shadow, 0 8px 32px rgba(0, 0, 0, 0.25));
        border: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.08)) 30%, transparent);
        transition: all 0.3s ease;
      }
      .head {
        font-size: 20px;
        font-weight: 600;
        padding: 16px 20px;
        border-bottom: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.08)) 25%, transparent);
        color: var(--primary-text-color);
        background: linear-gradient(180deg, color-mix(in srgb, var(--primary-text-color) 2%, transparent) 0%, transparent 100%);
      }
      .section { padding: 12px 16px; }
      .hint { opacity:.85; }
      .grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(170px,1fr)); gap:10px; }
      .subhead { font-weight:700; margin: 0 0 8px; }
      .subsection { margin-top: 14px; }
      .port {
        border: 1px solid color-mix(in srgb, var(--primary-text-color) 6%, transparent);
        border-radius: 12px;
        padding: 12px;
        background: color-mix(in srgb, var(--primary-text-color) 2%, transparent);
        transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
      }
      .port:hover {
        transform: translateY(-2px);
        background: color-mix(in srgb, var(--primary-text-color) 5%, transparent);
        border-color: color-mix(in srgb, var(--primary-text-color) 15%, transparent);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
      }
      /* IMPORTANT: label_font_color is for Panel (SVG) labels only.
         List view port names must always stay themed (primary text). */
      .name { font-weight:700; margin-bottom:6px; cursor:pointer; color: var(--primary-text-color) !important; }
      .kv { font-size:12px; color:var(--secondary-text-color); margin-bottom:10px; }
      .dot { width:10px; height:10px; border-radius:50%; display:inline-block; margin-right:6px; }
      .btn {
        font: inherit;
        padding: 8px 16px;
        border-radius: 10px;
        border: 1px solid color-mix(in srgb, var(--primary-text-color) 12%, transparent);
        background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        color: var(--primary-text-color);
        cursor: pointer;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        transition: all 0.2s ease;
      }
      .btn:hover {
        background: color-mix(in srgb, var(--primary-text-color) 15%, transparent);
        border-color: color-mix(in srgb, var(--primary-text-color) 25%, transparent);
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
      }
      .btn:active { transform: translateY(1px); }
      .btn.wide { width:100%; text-align:center; }
 
      /* Info grid */
      .info-grid { display:grid; grid-template-columns: 1fr 1fr; gap:12px; padding: 0 16px 8px; }
      @media (max-width: 860px) { .info-grid { grid-template-columns: 1fr; } }
      .box {
        border: 1px solid color-mix(in srgb, var(--divider-color, rgba(255, 255, 255, 0.08)) 30%, transparent);
        border-radius: 14px;
        padding: 14px;
        background: color-mix(in srgb, var(--primary-text-color) 2%, transparent);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
      }

      .virt-title { font-weight:700; margin-bottom:6px; }
      .virt-row {
        display:flex;
        align-items:center;
        gap:8px;
        padding:8px 12px;
        border-radius:10px;
        font-size:14px;
        transition: all 0.2s ease;
        border: 1px solid transparent;
      }
      .virt-row:hover {
        background: rgba(255, 255, 255, 0.03);
        border-color: rgba(255, 255, 255, 0.05);
      }
      .virt-name { cursor:pointer; }
      .virt-row .btn { padding:6px 10px; font-size:12px; margin-left:auto; }

      .diag-title { font-weight:700; margin-bottom:6px; }
      .diag-row { display:flex; justify-content:space-between; padding:4px 0; border-bottom:1px dashed var(--divider-color); }
      .diag-name { opacity:.9; }
      .diag-val { opacity:.8; }

      /* Panel */
      .panel { padding: 8px 12px 6px; }
      svg { display:block; }
      svg[data-ssm-panel] { touch-action: none; }
      .port-svg { touch-action: none; }
      .portlabel{ font-size: var(--ssm-label-size, ${this._config.label_size}px); color: ${this._config.label_color ? this._config.label_color : "var(--primary-text-color)"}; opacity:.85; }
      .panel-wrap { border-radius:12px; border:1px solid var(--divider-color); width:100%; box-sizing:border-box;
        /* Prefer HA theme vars; fall back to card background for themes that don't set --ha-card-background */
        padding:6px; background: color-mix(in oklab, var(--ha-card-background, var(--card-background-color, #1f2937)) 75%, transparent); }
      /* Keep background aligned to the top so enabling labels doesn't visually "push" the image down.
         When the panel height changes (e.g., label rows), centered backgrounds will appear to shift. */

.panel-wrap { line-height: 0; }
.panel-wrap svg { display: block; }

/* Background image: preserve aspect ratio (no stretching) and avoid "mystical" padding by
   making the wrapper match the panel's viewBox aspect ratio via --ssm-ar (set inline). */
.panel-wrap.bg {
  padding: 0;
  width: 100%;
  height: auto;
  aspect-ratio: var(--ssm-ar);
  background-repeat: no-repeat;
  background-position: center center;
  background-size: contain;
  background-origin: content-box;
  background-clip: content-box;
}
.info-grid { line-height:normal; }


      .port-svg.calib-selected rect { stroke: rgba(255,255,255,.9); stroke-width: 2; }
      .calib-tools{ margin:12px 16px 16px 16px; padding:12px; border:1px dashed var(--divider-color); border-radius:12px; background:rgba(0,0,0,.12); }
      .calib-row{ display:flex; justify-content:space-between; align-items:baseline; gap:12px; flex-wrap:wrap; }
      .calib-title{ font-weight:700; }
      .calib-status{ font-size:12px; color:var(--secondary-text-color); }
      .calib-hint{ margin-top:6px; font-size:12px; color:var(--secondary-text-color); }
      #ssm-calib-json{ width:100%; margin-top:10px; font-family:var(--code-font-family, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace);
        font-size:12px; padding:10px; border-radius:10px; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); box-sizing:border-box;
        height: 220px; overflow:auto; overscroll-behavior: contain; }
      .calib-actions{ display:flex; gap:8px; justify-content:flex-start; margin-top:10px; flex-wrap:wrap; }
      .calib-actions .iconbtn{ width:36px; height:36px; border-radius:10px; background: var(--card-background-color); box-shadow: 0 1px 2px rgba(0,0,0,0.25); border:none; cursor:pointer; display:flex; align-items:center; justify-content:center; padding:0; color: var(--primary-text-color); }
      .calib-actions .iconbtn ha-icon{ --mdc-icon-size:20px; }
      .calib-actions .iconbtn:hover{ filter: brightness(1.08); }
      
      .calib-inline{ display:flex; align-items:center; gap:6px; font-size:12px; color:var(--secondary-text-color); padding:4px 8px; border:1px solid var(--divider-color); border-radius:10px; }
      .calib-inline select{ background:var(--card-background-color); color:var(--primary-text-color); border:1px solid var(--divider-color); border-radius:8px; padding:4px 6px; }
      
      .calib-snap-input{ width:86px; height:32px; min-height:32px; max-height:32px; padding:0 8px; box-sizing:border-box; border-radius:8px; border:1px solid var(--divider-color); background:var(--card-background-color); color:var(--primary-text-color); font-size:12px; line-height:32px; text-align:center; }
      .calib-snap-input:focus{ outline:none; border-color:var(--primary-color); }
.calib-msg{ margin-left:8px; }

    
      /* Auto-scale wrapper (responsive on large displays like 4K) */
      .autoscale-outer{ width:100%; overflow:visible; }
      .autoscale-inner{ transform-origin: top left; will-change: transform; }

      /* Offline warning banner */
      .offline-banner {
        background: linear-gradient(135deg, rgba(239, 68, 68, 0.15) 0%, rgba(220, 38, 38, 0.08) 100%);
        border: 1px solid rgba(239, 68, 68, 0.3);
        color: #fecaca;
        padding: 12px 16px;
        border-radius: 12px;
        margin: 16px 16px 4px 16px;
        display: flex;
        align-items: center;
        gap: 10px;
        font-weight: 500;
        font-size: 14px;
        box-shadow: 0 4px 12px rgba(239, 68, 68, 0.1);
        animation: pulse-border 2.5s infinite ease-in-out;
      }
      .offline-banner ha-icon {
        --mdc-icon-size: 20px;
        color: #f87171;
      }
      @keyframes pulse-border {
        0%, 100% { border-color: rgba(239, 68, 68, 0.3); box-shadow: 0 4px 12px rgba(239, 68, 68, 0.1); }
        50% { border-color: rgba(239, 68, 68, 0.6); box-shadow: 0 4px 16px rgba(239, 68, 68, 0.2); }
      }
    `;

    const header = this._config.title ? `<div class="head">${this._config.title}</div>` : "";

    if (diag && !phys.length && !virt.length && !this._config.ports) {
      const diagList = diag.map(id => `<code>${id}</code>`).join(", ");
      if (!this._cardEl) {
        this._cardEl = document.createElement("ha-card");
        this.shadowRoot.appendChild(this._cardEl);
      }
      this._cardEl.innerHTML = `
        <style>${style}</style>
        ${header}
        <div class="section"><div class="hint">
          Auto-discovery found no matching ports.<br/>
          First 20 <b>switch.*</b> entities: ${diagList || "<i>(none)</i>"}
        </div></div>`;
      // Re-attach modal/style if open (if not already attached to shadowRoot)
      if (this._modalStyle && !this._modalStyle.parentNode) this.shadowRoot.appendChild(this._modalStyle);
      if (this._modalEl && !this._modalEl.parentNode) this.shadowRoot.appendChild(this._modalEl);
      this._reattachTransientModals();
      return;
    }

    // Info grid (Diagnostics + Virtual)
    const infoGrid = (() => {
      const diagBox = (() => {
        if (this._config.hide_diagnostics) return "";
        const diagIds = this._getDiagnosticsEntityIds();
        if (!diagIds.length) return "";
        const H = this._hass?.states || {};
        const rows = diagIds.map(id => {
          // Attribute-backed diagnostic: "sensor.x#Attribute Name"
          if (String(id).includes("#")) {
            const [eid, attr] = String(id).split("#");
            const st = H[eid];
            if (!st) return null;
            const v = st?.attributes?.[attr];
            if (v == null) return null;
            const name = attr; // already human-readable (comes from integration attribute names)
            const value = (typeof v === "string") ? v : (Number.isFinite(v) ? String(v) : JSON.stringify(v));
            return `<div class="diag-row"><span class="diag-name">${name}</span><span class="diag-val">${value}</span></div>`;
          }

          const st = H[id]; if (!st) return null;
          let name = st.attributes?.friendly_name || id;
          // Friendly names often include the device prefix (e.g. "SWITCH-XYZ Hostname"); strip it for display.
          name = this._stripDiagPrefix(name);
          const value = typeof st.state === "string" ? st.state : JSON.stringify(st.state);
          return `<div class="diag-row"><span class="diag-name">${name}</span><span class="diag-val">${value}</span></div>`;
        }).filter(Boolean).join("");
        if (!rows) return "";
        return `<div class="box"><div class="diag-title">Diagnostics</div>${rows}</div>`;
      })();

      const virtBox = (() => {
        if (this._config.hide_virtual_interfaces) return "";
        if (!virt.length) return "";
        const rows = virt.filter(([id, st]) => {
          const a = st.attributes || {};
          const n = a.Name || id.split(".")[1] || id;
          return !_ssmIsHiddenPort(this._config, n, id);
        }).map(([id, st]) => {
          const a = st.attributes || {};
          const n = a.Name || id.split(".")[1] || id;
          const ip = a.IP ? ` — ${a.IP}` : "";
          const alias = a.Alias;
          const titleParts = [];
          if (alias) titleParts.push(`${alias}`);
          titleParts.push(`${n}${ip}`);
          const title = titleParts.join(" • ");
          const btn = this._config.hide_control_buttons
            ? ""
            : `<button class="btn" data-entity="${id}">${this._buttonLabel(st)}</button>`;
          return `<div class="virt-row" title="${title}">
            <span class="dot" style="background:${this._colorFor(st)}"></span>
            <span class="virt-name" data-alias-entity="${id}">${n}${ip}</span>
            ${btn}
          </div>`;
        }).join("");
        return `<div class="box"><div class="virt-title">Virtual Interfaces</div>${rows}</div>`;
      })();

      // NOTE: "Show uplinks separately" is a Layout Editor feature only.
      // Uplinks should NOT appear as a separate box in the rendered card.
      if (!diagBox && !virtBox) return "";
      return `<div class="info-grid">${diagBox}${virtBox}</div>`;
    })();

    const listView = () => {
      // NOTE: "Show uplinks separately" is a Layout Editor feature only.
      // In List view we do NOT split uplinks into a separate section.

      const visiblePhys = phys.filter(([id, st]) => {
        const a = st.attributes || {};
        const name = a.Name || id.split(".")[1] || "";
        return !_ssmIsHiddenPort(this._config, name, id);
      });

      const mainPhys = visiblePhys;

      const renderPort = ([id, st]) => {
        const a = st.attributes || {};
        const name = a.Name || id.split(".")[1];
        const ip = a.IP ? ` • IP: ${a.IP}` : "";
        const alias = a.Alias;
        const titleParts = [];
        if (alias) titleParts.push(`${alias}`);
        titleParts.push(`${name}${ip}`);
        const title = titleParts.join(" • ");
        const btn = this._config.hide_control_buttons
          ? ""
          : `<button class="btn wide" data-entity="${id}">${this._buttonLabel(st)}</button>`;
        return `<div class="port" title="${title}">
          <div class="name" data-alias-entity="${id}">${name}</div>
          <div class="kv"><span class="dot" style="background:${this._colorFor(st)}"></span>
            ${this._config.color_mode === "speed" ? `Speed: ${(this._speedLabelFromAttrs(a) || a.Speed || a.speed || "-")}` : `State: ${(a.Admin ?? "-")}/${(a.Oper ?? "-")}`}${ip}
          </div>
          ${btn}
        </div>`;
      };

      const mainGrid = mainPhys.map(renderPort).join("");

      return `
        <div class="autoscale-outer"><div class="autoscale-inner">
        ${this._config.info_position === "above" ? infoGrid : ""}
        <div class="section">
          ${mainPhys.length ? `
            <div class="grid">${mainGrid}</div>
          ` : `<div class="hint">No physical ports discovered.</div>`}
        </div>
        ${this._config.info_position === "below" ? infoGrid : ""}
        </div></div>`;
    };

    const panelView = () => {
      // Prefer physical ports, but if none were discovered fall back to virtual
      // so devices whose ports are only exposed as "virtual" (e.g. D-Link Slot0/x)
      // still render correctly in panel mode.
      const panelPorts = phys.length ? phys : virt;

      const separateUplinks = !!this._config?.show_uplinks_separately;
      const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));
      
      const isUplinkPort = (name, id) => {
        return separateUplinks && uplinkSet.size && _ssmIsUplinkPort(uplinkSet, name, id, this);
      };

      // Exclude hidden ports
      const visiblePorts = panelPorts.filter(([id, st]) => {
        const a = st?.attributes || {};
        const name = String(a.Name || id.split(".")[1] || "");
        return !_ssmIsHiddenPort(this._config, name, id);
      });

      const uplinks = visiblePorts.filter(([id, st]) => {
        const a = st?.attributes || {};
        const name = String(a.Name || id.split(".")[1] || "");
        return isUplinkPort(name, id);
      });

      const mainPorts = visiblePorts.filter(([id, st]) => {
        const a = st?.attributes || {};
        const name = String(a.Name || id.split(".")[1] || "");
        return !isUplinkPort(name, id);
      });

      const useBg = !!this._config.background_image;
      const bgUrl = useBg ? this._htmlEscape(this._config.background_image) : "";
      const _scaleCfg = Number(this._config.ports_scale);
      const _autoScaleRequested = (Number.isFinite(_scaleCfg) && _scaleCfg === 0);
      let scale = (Number.isFinite(_scaleCfg) && _scaleCfg > 0) ? _scaleCfg : 1;
      const offX = Number.isFinite(this._config.ports_offset_x) ? this._config.ports_offset_x : 0;
      const offY = Number.isFinite(this._config.ports_offset_y) ? this._config.ports_offset_y : 0;

      const P = Number(this._config.port_size || 18);
      const Gh = Number(this._config.horizontal_port_gap);
      const Gv = Number(this._config.vertical_port_gap);
      const perRowCfg = Math.max(1, this._config.ports_per_row || 24);

      // Use actual physical/main port count (excluding separated uplinks) for main grid sizing
      const portCount = Math.max(1, mainPorts.length || 1);
      const perRowUsed = Math.max(1, Math.min(perRowCfg, portCount));
      const rows = Math.max(1, Math.ceil(portCount / perRowUsed));

      let W = Number(this._config.panel_width);
      if (!Number.isFinite(W)) W = 740;
      const sidePad = 28;

      const labelPos = String(this._config.label_position || "below");

      // Detect whether we have explicit per-port positions; autoscaling the GRID shouldn't fight custom positions.
      // NOTE: This must be computed before auto panel sizing so we can decide whether to honor a stored viewBox.
      const _stored = this._loadCalibMapFromStorage();
      const _storedMap = _stored ? _stored.map : null;
      const _posRaw = (this._isCalibrationEnabled() && this._calibMap && typeof this._calibMap === "object")
        ? this._calibMap
        : ((_storedMap && typeof _storedMap === "object")
            ? _storedMap
            : ((this._config.port_positions && typeof this._config.port_positions === "object")
                ? this._config.port_positions
                : null));
      const _hasPosOverrides = !!(_posRaw && typeof _posRaw === "object" && Object.keys(_posRaw).length);

      // label_size: if set to 0 and port_scale is autoscale, scale label size with ports.
      const _labelSizeCfg = Number(this._config.label_size);
      const _labelBase = (Number.isFinite(_labelSizeCfg) && _labelSizeCfg > 0) ? _labelSizeCfg : Math.max(8, Number(this._config.label_size) || 8);
      let fs0 = _labelBase;

      // Reserve space for labels to keep autoscale layout stable.
      // In autoscale grid mode (port_scale=0 with no custom positions), reserve the label area
      // whether labels are enabled or not, so toggling labels doesn't shift the ports.
      const reserveLabels = (_autoScaleRequested && !_hasPosOverrides) ? true : !!this._config.show_labels;
      const labelPad = (reserveLabels && (labelPos !== "inside") && (labelPos !== "above") && (labelPos !== "split")) ? (fs0 + 10) : 12;

      // Base (unscaled) grid extents, including gaps.
      const baseRowW = perRowUsed * P + Math.max(0, (perRowUsed - 1)) * (Number.isFinite(Gh) ? Gh : 0);
      const baseGridH = rows * P + Math.max(0, (rows - 1)) * (Number.isFinite(Gv) ? Gv : 0);

      let storedVB = null;
      if (W <= 0) {
        // Panel width = 0 means "auto".
        // IMPORTANT: Keep viewBox stable across editor/dashboard layout settling.
        // If the user requested autoscale (port_scale = 0) and we are laying out a simple grid
        // (no explicit per-port positions) and there is no background image, do NOT lock the
        // viewBox to a previously stored value. A stored viewBox can be much larger than the
        // grid, causing ports to render tiny with lots of empty space.
        storedVB = (() => {
          try {
            const s = this._loadCalibMapFromStorage();
            return (s && s.viewbox && Number.isFinite(Number(s.viewbox.w)) && Number.isFinite(Number(s.viewbox.h)))
              ? { w: Number(s.viewbox.w), h: Number(s.viewbox.h) }
              : null;
          } catch (e) {
            return null;
          }
        })();

        const ignoreStoredVBForAutoScale = (!!_autoScaleRequested && !_hasPosOverrides && !useBg);

        if (!ignoreStoredVBForAutoScale && storedVB && storedVB.w > 0) {
          W = storedVB.w;
        } else {
          W = Math.max(360, Math.ceil(baseRowW + 2 * sidePad));
        }
      }

      // Panel height: background image aspect ratio takes priority when known.
      // storedVB is a fallback for when the image hasn't loaded yet (first render).
      // Without a background image, storedVB preserves calibrated viewbox height.
      let H = Math.max(140, Math.ceil(baseGridH + labelPad + 48));
      if (useBg) {
        try { this._maybeLoadBgAspect(); } catch (e) {}
        const asp = this._bgAspectByUrl.get(String(this._config.background_image || "").trim());
        if (Number.isFinite(asp) && asp > 0 && Number.isFinite(W) && W > 0) {
          // Aspect ratio known: use it, ignore stale storedVB height
          H = Math.max(140, Math.round(W / asp));
        } else if (storedVB && Number.isFinite(Number(storedVB.h)) && Number(storedVB.h) > 0) {
          // Aspect ratio not yet loaded: use stored value until image loads
          H = Number(storedVB.h);
        }
        // else: fall through to content-driven H above
      } else if (storedVB && Number.isFinite(Number(storedVB.h)) && Number(storedVB.h) > 0) {
        H = Number(storedVB.h);
      }

      // Autoscale behavior (Port scale = 0): do NOT shrink the content within the viewBox.
      // Instead, rely on the SVG viewBox being sized to the grid and let the browser scale the
      // whole SVG to the card width. This matches the user's expectation: Port scale=0 means
      // "fit to available width" and should not result in tiny ports.
      //
      // We only apply this when there are no explicit per-port overrides; custom layouts should
      // remain stable and not be auto-packed.
      const _autoScaleGrid = false;
      if (_autoScaleRequested && !_hasPosOverrides) {
        scale = 1;
        // Label font size = 0 means "auto"; with viewBox-based scaling we can use the base size
        // and it will scale with the SVG.
        if (Number.isFinite(_labelSizeCfg) && _labelSizeCfg === 0) {
          fs0 = _labelBase;
        }
      }

      // Effective spacing. (No per-element scaling; the SVG scales as a whole.)
      const Pstep = P;
      const autoPad = (_autoScaleRequested && !_hasPosOverrides) ? 12 : 0;
      const padX = sidePad + autoPad;
      const padY = 18 + autoPad;
      const usableW = Math.max(0, W - 2 * padX);
      const usableH = Math.max(0, H - 2 * padY - labelPad);

      let GhStep = Gh;
      let GvStep = Gv;
      const isDynH = !(Gh > 0);
      const isDynV = !(Gv > 0);

      if (isDynH) {
        GhStep = (perRowUsed > 1) ? (usableW - perRowUsed * Pstep) / (perRowUsed - 1) : 4;
        if (GhStep > Pstep * 2) GhStep = Pstep * 2;
        if (GhStep < 2) GhStep = 2;
      }
      if (isDynV) {
        GvStep = (rows > 1) ? (usableH - rows * Pstep) / (rows - 1) : 4;
        if (GvStep > Pstep * 2) GvStep = Pstep * 2;
        if (GvStep < 2) GvStep = 2;
      }

      const totalGridH = rows * Pstep + Math.max(0, rows - 1) * GvStep;
      const totalRowW = perRowUsed * Pstep + Math.max(0, (perRowUsed - 1)) * GhStep;

      let maxBottom = H;
      let maxRight = W;
      let plate = "";
      
      // Expand the viewBox slightly in autoscale mode for breathing room.
      if (autoPad) {
        W = W + 2 * autoPad;
        H = H + 2 * autoPad;
        maxRight = W;
        maxBottom = H;
      }

      const startX = padX + Math.max(0, (usableW - totalRowW) / 2);
      const topPad = padY + Math.max(0, (usableH - totalGridH) / 2);

      const autoPackedMap = new Map();
      mainPorts.sort((a, b) => _ssmNaturalPortCompare(a[1]?.attributes?.Name || a[0].split(".")[1] || "", b[1]?.attributes?.Name || b[0].split(".")[1] || ""));
      mainPorts.forEach(([id, st], idx) => {
        const c = idx % perRowUsed;
        const r = Math.floor(idx / perRowUsed);
        const x = startX + c * (Pstep + GhStep);
        const y = topPad + r * (Pstep + GvStep);
        autoPackedMap.set(id, { x, y });
      });

      const normBox = (b) => {
        if (!b || typeof b !== "object") return null;
        return { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) };
      };

      if (uplinks.length) {
        let ub = normBox(this._calibUplinkBox || (this._config.uplink_box && typeof this._config.uplink_box === "object" ? this._config.uplink_box : null));
        if (!ub) {
          ub = { x: W - sidePad - 120, y: 18, w: 120, h: 90 };
        }
        const n = uplinks.length;
        const spanX = Math.max(0, ub.w - P);
        const spanY = Math.max(0, ub.h - P);
        const ratio = (spanY > 0) ? (spanX / spanY) : (spanX || 1);

        const cols = Math.max(1, Math.round(Math.sqrt(n * ratio)));
        const rowsA = Math.max(1, Math.ceil(n / cols));

        let GhStepA = Gh;
        let GvStepA = Gv;
        const isDynH = !(Gh > 0);
        const isDynV = !(Gv > 0);

        if (isDynH) {
          GhStepA = (cols > 1) ? (ub.w - cols * P) / (cols - 1) : 4;
          if (GhStepA > P * 2) GhStepA = P * 2;
          if (GhStepA < 2) GhStepA = 2;
        }
        if (isDynV) {
          GvStepA = (rowsA > 1) ? (ub.h - rowsA * P) / (rowsA - 1) : 4;
          if (GvStepA > P * 2) GvStepA = P * 2;
          if (GvStepA < 2) GvStepA = 2;
        }

        const gridW = cols * P + Math.max(0, cols - 1) * GhStepA;
        const gridH = rowsA * P + Math.max(0, rowsA - 1) * GvStepA;

        const startXA = Number(ub.x) + Math.max(0, (ub.w - gridW) / 2);
        const startYA = Number(ub.y) + Math.max(0, (ub.h - gridH) / 2);

        uplinks.sort((a, b) => _ssmNaturalPortCompare(a[1]?.attributes?.Name || a[0].split(".")[1] || "", b[1]?.attributes?.Name || b[0].split(".")[1] || ""));
        uplinks.forEach(([id, st], idx) => {
          const c = idx % cols;
          const r = Math.floor(idx / cols);
          const x = startXA + c * (P + GhStepA);
          const y = startYA + r * (P + GvStepA);
          autoPackedMap.set(id, { x, y });
        });
      }

      // If the Layout Editor's "Reset positions" was used (auto grid), re-pack automatically when
      // gap/per-row/order values change, without requiring repeated resets.
      if (this._isCalibrationEnabled() && this._calibAutoGridEnabled) {
        const curMeta = {
          horizontal_port_gap: Number(this._config?.horizontal_port_gap),
          vertical_port_gap: Number(this._config?.vertical_port_gap),
          ports_per_row: parseInt(this._config?.ports_per_row, 10) || 0,
          ports_order: String(this._calibPortsOrder || "numeric"),
        };
        const prevMeta = this._calibAutoGridMeta || null;
        const metaChanged = !prevMeta || Object.keys(curMeta).some(k => String(curMeta[k]) !== String(prevMeta[k]));
        if (metaChanged) {
          try {
            // Build an ordered list of ports (respecting Ports box order setting when present).
            const ordered = visiblePorts.map(([id, st], i) => {
              const a = st?.attributes || {};
              const name = String(a.Name || id.split(".")[1] || "");
              return { id, st, name, i };
            }).filter(p => p.id && p.name && !_ssmIsHiddenPort(this._config, p.name, p.id));

            const separateUplinks = !!this._config?.show_uplinks_separately;
            const uplinkSet = new Set(((this._config?.uplink_ports || [])).map(s => String(s).trim().toLowerCase()).filter(Boolean));

            const uplinks = (separateUplinks && uplinkSet.size) ? ordered.filter(p => _ssmIsUplinkPort(uplinkSet, p.name, p.id, this)) : [];
            const mainPorts = (separateUplinks && uplinks.length) ? ordered.filter(p => !_ssmIsUplinkPort(uplinkSet, p.name, p.id, this)) : ordered;

            const nextMap = {};

            let pb = normBox(this._calibPortsBox);
            if (!pb) {
              pb = { x: sidePad, y: 18, w: usableW, h: usableH };
            }

            const portsOrder = String(this._calibPortsOrder || "numeric");
            const applySnap = (val) => {
              const snap = Number(this._calibSnap) || 0;
              return snap > 0 ? Math.round(val / snap) * snap : val;
            };
            
            if (portsOrder === "odd_even") {
              const odds = [];
              const evens = [];
              mainPorts.forEach(p => {
                const portNum = (name) => {
                  const m = String(name || "").match(/(\d+)(?!.*\d)/);
                  return m ? parseInt(m[1], 10) : NaN;
                };
                const n = portNum(p.name);
                if (Number.isFinite(n) && (n % 2 === 0)) evens.push({ ...p, _n: n });
                else odds.push({ ...p, _n: Number.isFinite(n) ? n : null });
              });

              const cmpNumThenNatural = (a, b) => {
                const an = a._n, bn = b._n;
                if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
                return _ssmNaturalPortCompare(a.name, b.name);
              };

              odds.sort(cmpNumThenNatural);
              evens.sort(cmpNumThenNatural);

              const maxLen = Math.max(odds.length, evens.length);
              const cap = Math.max(1, parseInt(this._config?.ports_per_row, 10) || 24);
              const cols = Math.max(1, Math.min(cap, maxLen || 1));

              const hasEvenRow = evens.length > 0;
              const rowGroupSize = hasEvenRow ? 2 : 1;
              const groups = Math.max(1, Math.ceil(maxLen / cols));
              const rowsA = groups * rowGroupSize;

              let GhStepA = Number(this._config.horizontal_port_gap);
              let GvStepA = Number(this._config.vertical_port_gap);
              const isDynH = !(GhStepA > 0);
              const isDynV = !(GvStepA > 0);

              if (isDynH) {
                GhStepA = (cols > 1) ? (pb.w - cols * P) / (cols - 1) : 4;
                if (GhStepA > P * 2) GhStepA = P * 2;
                if (GhStepA < 2) GhStepA = 2;
              }
              if (isDynV) {
                GvStepA = (rowsA > 1) ? (pb.h - rowsA * P) / (rowsA - 1) : 4;
                if (GvStepA > P * 2) GvStepA = P * 2;
                if (GvStepA < 2) GvStepA = 2;
              }

              const gridW = cols * P + Math.max(0, cols - 1) * GhStepA;
              const gridH = rowsA * P + Math.max(0, rowsA - 1) * GvStepA;

              const startXA = Number(pb.x) + Math.max(0, (pb.w - gridW) / 2);
              const startYA = Number(pb.y) + Math.max(0, (pb.h - gridH) / 2);

              const place = (arr, rowOffset) => {
                arr.forEach((p, i) => {
                  const g = Math.floor(i / cols);
                  const c = i % cols;
                  const r = g * rowGroupSize + rowOffset;
                  const x = startXA + c * (P + GhStepA);
                  const y = startYA + r * (P + GvStepA);
                  const roundedX = applySnap(x);
                  const roundedY = applySnap(y);
                  nextMap[String(p.name)] = { x: roundedX, y: roundedY };
                  nextMap[String(p.id.split(".")[1] || "")] = { x: roundedX, y: roundedY };
                });
              };

              place(odds, 0);
              if (hasEvenRow) place(evens, 1);

            } else {
              mainPorts.sort((a, b) => _ssmNaturalPortCompare(a.name, b.name));

              const n = mainPorts.length;
              const cap = Math.max(1, parseInt(this._config?.ports_per_row, 10) || 24);
              const cols = Math.min(cap, n);
              const rowsA = Math.max(1, Math.ceil(n / cols));

              let GhStepA = Number(this._config.horizontal_port_gap);
              let GvStepA = Number(this._config.vertical_port_gap);
              const isDynH = !(GhStepA > 0);
              const isDynV = !(GvStepA > 0);

              if (isDynH) {
                GhStepA = (cols > 1) ? (pb.w - cols * P) / (cols - 1) : 4;
                if (GhStepA > P * 2) GhStepA = P * 2;
                if (GhStepA < 2) GhStepA = 2;
              }
              if (isDynV) {
                GvStepA = (rowsA > 1) ? (pb.h - rowsA * P) / (rowsA - 1) : 4;
                if (GvStepA > P * 2) GvStepA = P * 2;
                if (GvStepA < 2) GvStepA = 2;
              }

              const gridW = cols * P + Math.max(0, cols - 1) * GhStepA;
              const gridH = rowsA * P + Math.max(0, rowsA - 1) * GvStepA;

              const startXA = Number(pb.x) + Math.max(0, (pb.w - gridW) / 2);
              const startYA = Number(pb.y) + Math.max(0, (pb.h - gridH) / 2);

              mainPorts.forEach((p, idx) => {
                const c = idx % cols;
                const r = Math.floor(idx / cols);
                const x = startXA + c * (P + GhStepA);
                const y = startYA + r * (P + GvStepA);
                const roundedX = applySnap(x);
                const roundedY = applySnap(y);
                nextMap[String(p.name)] = { x: roundedX, y: roundedY };
                nextMap[String(p.id.split(".")[1] || "")] = { x: roundedX, y: roundedY };
              });
            }

            // Separated Uplinks Box layout re-packer
            let ub = normBox(this._calibUplinkBox);
            if (uplinks.length) {
              if (!ub) {
                ub = { x: W - sidePad - 120, y: 18, w: 120, h: 90 };
              }
              const n = uplinks.length;
              const spanX = Math.max(0, ub.w - P);
              const spanY = Math.max(0, ub.h - P);
              const ratio = (spanY > 0) ? (spanX / spanY) : (spanX || 1);

              const cols = Math.max(1, Math.round(Math.sqrt(n * ratio)));
              const rowsA = Math.max(1, Math.ceil(n / cols));

              let GhStepA = Number(this._config.horizontal_port_gap);
              let GvStepA = Number(this._config.vertical_port_gap);
              const isDynH = !(GhStepA > 0);
              const isDynV = !(GvStepA > 0);

              if (isDynH) {
                GhStepA = (cols > 1) ? (ub.w - cols * P) / (cols - 1) : 4;
                if (GhStepA > P * 2) GhStepA = P * 2;
                if (GhStepA < 2) GhStepA = 2;
              }
              if (isDynV) {
                GvStepA = (rowsA > 1) ? (ub.h - rowsA * P) / (rowsA - 1) : 4;
                if (GvStepA > P * 2) GvStepA = P * 2;
                if (GvStepA < 2) GvStepA = 2;
              }

              const gridW = cols * P + Math.max(0, cols - 1) * GhStepA;
              const gridH = rowsA * P + Math.max(0, rowsA - 1) * GvStepA;

              const startXA = Number(ub.x) + Math.max(0, (ub.w - gridW) / 2);
              const startYA = Number(ub.y) + Math.max(0, (ub.h - gridH) / 2);

              uplinks.forEach((p, idx) => {
                const c = idx % cols;
                const r = Math.floor(idx / cols);
                const x = startXA + c * (P + GhStepA);
                const y = startYA + r * (P + GvStepA);
                const roundedX = applySnap(x);
                const roundedY = applySnap(y);
                nextMap[String(p.name)] = { x: roundedX, y: roundedY };
                nextMap[String(p.id.split(".")[1] || "")] = { x: roundedX, y: roundedY };
              });
            }

            this._calibMap = nextMap;
            this._calibAutoGridMeta = curMeta;
            this._persistCalibDraftToStorage();
          } catch (e) {
            // If anything goes sideways, fall back to leaving the existing map as-is.
          }
        }
      }

      // Optional per-port positioning overrides (panel view)
      // Map keys are interface Names (e.g. "Gi1/0/1"). Matching is case-insensitive.
      // When calibration mode is enabled we may have a live (in-memory) map that differs from
      // config.port_positions. Use the live map so drag/drop doesn't snap back on refresh.
      const storedMap2 = _stored ? _stored.map : null;
      const portPosRaw = (this._isCalibrationEnabled() && this._calibMap && typeof this._calibMap === "object")
        ? this._calibMap
        : ((storedMap2 && typeof storedMap2 === "object")
            ? storedMap2
            : ((this._config.port_positions && typeof this._config.port_positions === "object")
                ? this._config.port_positions
                : null));
      const portPos = portPosRaw
        ? new Map(Object.entries(portPosRaw).map(([k, v]) => {
            const name = String(k).trim().toLowerCase();
            if (v && typeof v === "object") {
              const x = Number(v.x);
              const y = Number(v.y);
              if (Number.isFinite(x) && Number.isFinite(y)) {
                return [name, { x, y }];
              }
            }
            return [name, v];
          }))
        : null;

      const labels = [];

      // For "Split (2 row)" labels, decide above/below by actual Y position (top vs bottom row),
      // rather than by i/perRow (which can be wrong when portsPerRow doesn't match the rendered rows).
      let _splitMidY = null;
      const _labelPosMode = (this._config.label_position || "below");
      if (this._config.show_labels && _labelPosMode === "split") {
        let _minY = Infinity;
        let _maxY = -Infinity;
        for (let _i = 0; _i < visiblePorts.length; _i++) {
          const [_id, _st] = visiblePorts[_i];
          const _a = (_st && _st.attributes) ? _st.attributes : {};
          const _name = String(_a.Name || String(_id || "").split(".")[1] || "");
          
          let _x = 0, _y = 0;
          let _hasPos = false;
          if (portPos) {
            const _key = String(_name).trim().toLowerCase();
            const _ov = portPos.get(_key) || portPos.get(String(((_id || "").split(".")[1] || "")).trim().toLowerCase());
            if (_ov && typeof _ov === "object") {
              const _ox = Number(_ov.x);
              const _oy = Number(_ov.y);
              if (Number.isFinite(_ox)) { _x = _ox; _hasPos = true; }
              if (Number.isFinite(_oy)) { _y = _oy; _hasPos = true; }
            }
          }
          if (!_hasPos) {
            const _pt = autoPackedMap.get(_id);
            if (_pt) {
              _x = _pt.x;
              _y = _pt.y;
            } else {
              const _idx = _i % perRowUsed, _row = Math.floor(_i / perRowUsed);
              _x = startX + _idx * (Pstep + GhStep);
              _y = topPad + _row * (Pstep + GvStep);
            }
          }

          _x += offX;
          _y += offY;

          if (Number.isFinite(_y)) {
            if (_y < _minY) _minY = _y;
            if (_y > _maxY) _maxY = _y;
          }
        }
        if (Number.isFinite(_minY) && Number.isFinite(_maxY) && _maxY > _minY) {
          _splitMidY = (_minY + _maxY) / 2;
        }
      }
      const rects = visiblePorts.map(([id, st], i) => {
        const a = st.attributes || {};
        const name = String(a.Name || id.split(".")[1] || "");
        if (_ssmIsHiddenPort(this._config, name, id)) return "";
        const alias = a.Alias;
        
        let x = 0, y = 0;
        let hasPos = false;
        if (portPos) {
          const key = String(name).trim().toLowerCase();
          const ov = portPos.get(key) || portPos.get(String((id || "").split(".")[1] || "").trim().toLowerCase());
          if (ov && typeof ov === "object") {
            const ox = Number(ov.x);
            const oy = Number(ov.y);
            if (Number.isFinite(ox)) { x = ox; hasPos = true; }
            if (Number.isFinite(oy)) { y = oy; hasPos = true; }
          }
        }
        if (!hasPos) {
          const pt = autoPackedMap.get(id);
          if (pt) {
            x = pt.x;
            y = pt.y;
          } else {
            const idx = i % perRowUsed, row = Math.floor(i / perRowUsed);
            x = startX + idx * (Pstep + GhStep);
            y = topPad + row * (Pstep + GvStep);
          }
        }

        // Global offsets (px) are applied after any per-port overrides.
        x += offX;
        y += offY;
        const fill = this._colorFor(st);
        const Ps = _autoScaleGrid ? Pstep : (P * scale);
        // Ensure the SVG viewBox grows to include any custom-positioned ports.
        // (Label extents are accounted for after label geometry is computed.)
        if (Number.isFinite(y) && Number.isFinite(Ps)) {
          maxBottom = Math.max(maxBottom, y + Ps + 12);
          maxRight = Math.max(maxRight, x + Ps + 12);
        }
        const labelColor = this._config.label_color || this._config.label_font_color || "var(--primary-text-color)";
        const labelBg = this._config.label_bg_color || this._config.label_background_color || "";
        if (this._config.show_labels) {
          const fs = Math.max(1, Number(this._config.label_size) || 8);
          const rawNm = String(name);
          const numbersOnly = !!this._config.label_numbers_only;
          const nm = (() => {
            if (!numbersOnly) return rawNm;
            const s = rawNm;
            // Numbers-only labels: choose source
            const from = String(this._config.label_numbers_from ?? "index").toLowerCase();
            if (from === "index") {
              const ifidx = (a.Index ?? a.IfIndex ?? a.ifIndex ?? a.ifindex ?? null);
              const v = Number.isFinite(Number(ifidx)) ? Number(ifidx) : (i + 1);
              return String(v);
            }
            // Port name: use the right-most number anywhere in the port name (e.g. "GigabitEthernet 3" -> "3", "Gi1/0/47" -> "47")
            const nums = s.match(/\d+/g);
            return (nums && nums.length) ? nums[nums.length - 1] : s;
          })();
          // Make the background as tight as practical while staying readable.
          // SVG text is proportional; this is an estimate, not a measurement.
          const padX = 1.2;
          const padY = 1.4;
          const estW = Math.max(6, (nm.length * fs * 0.48) + (padX * 2));
          const rectX = (x + Ps / 2) - (estW / 2);
          const rectH = fs + (padY * 2);
          let pos = (this._config.label_position || "below");
          if (pos === "split") {
            // Split (2 row): top row labels above, bottom row labels below.
            // Use actual Y midpoint so we split by rendered rows even with non-standard perRow.
            pos = (_splitMidY != null && y <= _splitMidY) ? "above" : "below";
          }
          // Labels are overlay-only. We keep them inside the existing SVG bounds so they do not
          // change panel height (unless the user explicitly makes the panel smaller than labels).

          // Keep labels perfectly centered when position is "inside" by anchoring to the port center.
          const isInside = (pos === "inside");
          const desiredY = (pos === "above")
            ? (y - rectH - 2)
            : isInside
              ? (y + (Ps - rectH) / 2)
              : (y + Ps + 2);

          // Clamp above/below labels to the viewBox bounds; for inside, allow natural centering.
          const rectY = isInside
            ? desiredY
            : Math.min(Math.max(desiredY, 2), Math.max(2, H - rectH - 2));

          const bg = String(labelBg || "").trim();
          const bgRect = bg
            ? `<rect class="portlabel-bg" data-entity="${id}" x="${rectX}" y="${rectY}" width="${estW}" height="${rectH}" rx="2" ry="2" fill="${bg}" style="pointer-events:none"></rect>`
            : "";

          const textX = (x + Ps / 2);
          // "dominant-baseline: middle" can render a hair high depending on font metrics.
          // Nudge down slightly for consistent visual centering in the port.
          const insideNudge = Math.max(0.5, fs * 0.12);
          const textY = isInside ? (y + Ps / 2 + insideNudge) : (rectY + fs + padY - 0.5);
          const dominant = isInside ? "middle" : "alphabetic";

          labels.push(`${bgRect}<text class="portlabel" data-entity="${id}" x="${textX}" y="${textY}" text-anchor="middle" dominant-baseline="${dominant}" style="${(this._config.label_outline) ? 'paint-order:stroke fill;stroke:#000;stroke-width:2px;stroke-linejoin:round;' : ''} pointer-events:none; fill:${labelColor};" fill="${labelColor}">${nm}</text>`);
        }
        const titleParts = [];
        if (alias) titleParts.push(`${alias}`);
        titleParts.push(name);
        const title = this._htmlEscape(titleParts.join(" • "));

        const hasPoe = (a && Number(a["PoE Power (W)"]) > 0);
        const operState = String(a.Oper || "").toLowerCase();
        const hasLink = (operState === "up" || operState === "1");
        
        let ledColor = "transparent";
        let ledGlow = "";
        
        if (hasLink) {
          const speed = String(a.Speed || "").toLowerCase();
          if (speed.includes("gbps") || speed.includes("g")) {
            ledColor = "#22c55e"; // bright emerald green
            ledGlow = "filter:drop-shadow(0 0 2px #22c55e);";
          } else if (speed.includes("mbps") || speed.includes("m")) {
            ledColor = "#f59e0b"; // amber orange
            ledGlow = "filter:drop-shadow(0 0 2px #f59e0b);";
          } else {
            ledColor = "#22c55e"; // default active green
            ledGlow = "filter:drop-shadow(0 0 2px #22c55e);";
          }
        } else if (operState === "down" || operState === "2") {
          ledColor = "#ef4444"; // red for admin down/disconnected
          ledGlow = "opacity:0.35;";
        } else {
          ledColor = "#4b5563"; // offline charcoal
          ledGlow = "opacity:0.25;";
        }

        const ledSize = Math.max(3, Math.round(Ps * 0.18));
        const r_led = ledSize / 2;
        const offset = r_led + 1.2;
        const linkLed = `
          <circle class="link-led" cx="${x + Ps - offset}" cy="${y + offset}" r="${r_led}"
            fill="${ledColor}" stroke="rgba(0,0,0,0.8)" stroke-width="0.8" style="${ledGlow} pointer-events:none"/>
        `;
        const poeLed = hasPoe ? `
          <circle class="poe-led" cx="${x + offset}" cy="${y + offset}" r="${r_led}"
            fill="#3b82f6" stroke="rgba(0,0,0,0.8)" stroke-width="0.8" style="filter:drop-shadow(0 0 2px #3b82f6); pointer-events:none"/>
        ` : "";

        return `
          <g class="port-svg" data-entity="${id}" data-portname="${this._htmlEscape(name)}" tabindex="0" style="cursor:pointer">
            <title>${title}</title>
            <rect x="${x}" y="${y}" width="${Ps}" height="${Ps}" rx="${Math.round(Ps * 0.2)}"
              fill="${fill}" stroke="rgba(0,0,0,.35)"/>
            ${poeLed}
            ${linkLed}
            </g>`;
      }).join("");

      // Expand viewBox height if custom positions extend beyond the default grid.
      H = Math.max(H, Math.ceil(maxBottom));

      // Expand viewBox width if custom positions or Layout Editor boxes extend beyond the default grid.
      // IMPORTANT: when Panel width is 0 (auto), expanding the viewBox during editing changes the
      // scale between Layout Editor and normal view, which makes ports appear to “move/resize”
      // after exiting the editor. So only expand for boxes when the user has an explicit panel width.
      const _panelWCfg = Number(this._config.panel_width);
      if (this._isCalibrationEnabled() && Number.isFinite(_panelWCfg) && _panelWCfg > 0) {
        const bump = (b) => {
          if (!b || typeof b !== "object") return;
          const bx = Number(b.x), by = Number(b.y), bw = Number(b.w), bh = Number(b.h);
          if (Number.isFinite(bx) && Number.isFinite(bw)) maxRight = Math.max(maxRight, bx + bw + 20);
          if (Number.isFinite(by) && Number.isFinite(bh)) maxBottom = Math.max(maxBottom, by + bh + 20);
        };
        bump(this._calibPortsBox);
        bump(this._calibUplinkBox);
      }
      W = Math.max(W, Math.ceil(maxRight));
      H = Math.max(H, Math.ceil(maxBottom));

      // Remember the final panel viewBox so the Save button can persist it.
      // This keeps autoscale stable across HA Edit mode vs normal mode.
      this._ssmLastViewBox = { w: W, h: H };

      plate = useBg ? "" : `<rect x="10" y="10" width="${W - 20}" height="${H - 20}" rx="8"
        fill="var(--ha-card-background, var(--card-background-color, #1f2937))" stroke="var(--divider-color, #4b5563)"/>`;

      const _wrapStyles = [];
      if (useBg) _wrapStyles.push(`background-image:url(${bgUrl})`);
      // In auto mode, do NOT force an explicit pixel width on the panel wrapper.
      // We want it to naturally fill the available card width (responsive), matching fixed-width behavior.
      
      // Ensure background wrapper uses the same aspect ratio as the panel viewBox (prevents letterboxing gaps).
      if (useBg) {
        _wrapStyles.push(`--ssm-ar:${W} / ${H}`);
      }

      const _wrapStyleAttr = _wrapStyles.length ? ` style="${_wrapStyles.join(';')}"` : "";

      const svg = `
        <div class="panel-wrap${useBg ? " bg" : ""}"${_wrapStyleAttr}>
          <svg data-ssm-panel="1" viewBox="0 0 ${W} ${H}" width="100%" preserveAspectRatio="xMidYMid meet" style="display:block;width:100%;height:auto;--ssm-label-size:${fs0}px;">

            ${this._isCalibrationEnabled() ? `
              <!-- Background hit-target must be BEHIND ports so port dragging/selection works -->
              <rect id="ssm-calib-hit" x="0" y="0" width="${W}" height="${H}" fill="rgba(0,0,0,0.001)" style="pointer-events:all"></rect>
            ` : ``}

            ${plate}
            ${rects}
            <g id="ssm-label-layer" style="pointer-events:none">
              ${labels.join("")}
            </g>
            ${this._isCalibrationEnabled() ? `
              <g id="ssm-calib-layer" style="pointer-events:none"><rect id="ssm-calib-marquee" x="0" y="0" width="0" height="0" fill="rgba(0,150,255,.15)" stroke="rgba(0,150,255,.6)" stroke-width="1" style="display:none"></rect>
                <line id="ssm-calib-cross-v" x1="0" y1="0" x2="0" y2="${H}" stroke="rgba(255,255,255,.35)" stroke-width="1"></line>
                <line id="ssm-calib-cross-h" x1="0" y1="0" x2="${W}" y2="0" stroke="rgba(255,255,255,.35)" stroke-width="1"></line>
              </g>

              <g id="ssm-portsbox-layer" style="pointer-events:none">
                <rect id="ssm-portsbox-rect" x="0" y="0" width="0" height="0"
                  fill="rgba(0,150,255,0.08)" stroke="rgba(0,150,255,0.75)" stroke-width="2"
                  stroke-dasharray="6 4" rx="6" ry="6" style="display:none"></rect>
                <!-- 8 resize handles -->
                <rect class="ssm-portsbox-handle" data-h="nw" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="n"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="ne" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="e"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="se" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="s"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="sw" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-portsbox-handle" data-h="w"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.85)" stroke="rgba(255,255,255,0.75)" stroke-width="1" style="display:none"></rect>
              </g>
            
              ${this._config.show_uplinks_separately ? `
              <g id="ssm-uplinkbox-layer" style="pointer-events:none">
                <rect id="ssm-uplinkbox-rect" x="0" y="0" width="0" height="0"
                  fill="rgba(0,150,255,0.10)" stroke="rgba(0,150,255,0.85)" stroke-width="2"
                  stroke-dasharray="6 4" rx="6" ry="6" style="display:none"></rect>
                <!-- 8 resize handles -->
                <rect class="ssm-uplinkbox-handle" data-h="nw" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="n"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="ne" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="e"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="se" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="s"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="sw" x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
                <rect class="ssm-uplinkbox-handle" data-h="w"  x="0" y="0" width="10" height="10" rx="2" ry="2" fill="rgba(0,150,255,0.95)" stroke="rgba(255,255,255,0.85)" stroke-width="1" style="display:none"></rect>
              </g>
              ` : ``}
            ` : ``}
          </svg>
        </div>`;

      return `
        ${this._config.info_position === "above" ? infoGrid : ""}
        <div class="panel">${svg}</div>
        ${this._isCalibrationEnabled() ? `
          <div class="calib-tools">
            <div class="calib-row">
              <div class="calib-title">Layout Editor</div>
              <div class="calib-status">
                Selected: <span id="ssm-calib-selected-count">0</span>
                • Cursor: <span id="ssm-calib-xy">-</span>
                <span id="ssm-calib-msg" class="calib-msg"></span>
              </div>
            </div>

            <div class="calib-hint">
              Drag ports to reposition • Ctrl-click to multi-select • Drag empty space to box-select.
              Use Align/Distribute for clean rows/columns. Click Save to persist locally.
            </div>

            <div class="calib-actions">
              <button class="iconbtn" id="ssm-calib-save" type="button" title="Save"><ha-icon icon="mdi:content-save"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-reset" type="button" title="Reset"><ha-icon icon="mdi:restore"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-undo" type="button" title="Undo"><ha-icon icon="mdi:undo"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-redo" type="button" title="Redo"><ha-icon icon="mdi:redo"></ha-icon></button>

              <button class="iconbtn ${this._calibPortsBoxMode ? "active" : ""}" id="ssm-calib-portsbox" type="button" title="Ports"><ha-icon icon="mdi:ethernet"></ha-icon></button>
              ${this._config.show_uplinks_separately ? `<button class="iconbtn ${this._calibUplinkBoxMode ? "active" : ""}" id="ssm-calib-uplinkbox" type="button" title="Uplinks"><ha-icon icon="mdi:arrow-up-bold"></ha-icon></button>` : ``}

              <label class="calib-inline">
                Snap (px)
                <input id="ssm-calib-snap" class="calib-snap-input" type="number" inputmode="numeric" min="0" step="1" title="0 = Off" />
              </label>

              <label class="calib-inline" id="ssm-calib-order-wrap" style="display:none">
                Order
                <select id="ssm-calib-order">
                  <option value="numeric">Numeric</option>
                  <option value="odd_even">Odd/Even</option>
                </select>
              </label>

              <button class="iconbtn" id="ssm-calib-align-row" type="button" title="Align row"><ha-icon icon="mdi:table-row"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-align-col" type="button" title="Align column"><ha-icon icon="mdi:table-column"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-dist-h" type="button" title="Distribute horizontally"><ha-icon icon="mdi:arrow-left-right-bold"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-dist-v" type="button" title="Distribute vertically"><ha-icon icon="mdi:arrow-up-down-bold"></ha-icon></button>

              <button class="iconbtn" id="ssm-calib-advanced-toggle" type="button" title="Advanced"><ha-icon icon="mdi:cog"></ha-icon></button>
              <button class="iconbtn" id="ssm-calib-close" type="button" title="Exit Layout Editor"><ha-icon icon="mdi:close"></ha-icon></button>
            </div>

            <div id="ssm-calib-advanced" style="display:none">
              <div class="calib-hint" style="margin-top:8px">
                Advanced layout JSON (optional). Edit and click Apply to preview. Click Save to persist.
              </div>
              <textarea id="ssm-calib-json" rows="10" spellcheck="false"></textarea>
              <div id="ssm-calib-json-error" class="calib-hint" style="margin-top:6px; color: var(--error-color); display:none"></div>
              <div class="calib-actions" style="margin-top:8px; display:flex; gap:8px; flex-wrap:wrap">
                <button class="btn" id="ssm-calib-apply-json" type="button">Apply</button>
                <button class="btn" id="ssm-calib-format-json" type="button">Format</button>
                <button class="btn" id="ssm-calib-clear-json" type="button">Reset positions</button>
                <button class="btn" id="ssm-calib-copy-json" type="button">Copy JSON</button>
              </div>
            </div>
          </div>
        ` : ``}

        ${this._config.info_position === "below" ? infoGrid : ""}`;
    };

    const body = this._config.view === "panel" ? panelView() : listView();

    if (!this._cardEl) {
      this._cardEl = document.createElement("ha-card");
      this.shadowRoot.appendChild(this._cardEl);
    }
    this._cardEl.innerHTML = `
      <style>${style}</style>
      ${header}
      ${offlineBanner}
      ${body}
    `;


    // Ensure Home Assistant UI elements (ha-icon-button/ha-icon) render correctly
    // by passing the hass object into them.
    this.shadowRoot.querySelectorAll("ha-icon").forEach((el) => {
      try { el.hass = this._hass; } catch (e) {}
    });

    // wire list + virtual toggle buttons (keep click)
    this._cardEl.querySelectorAll(".btn[data-entity]").forEach(btn => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const id = ev.currentTarget.getAttribute("data-entity");
        if (id) this._toggle(id);
      });
    });

    // list + virtual name click: list opens the same modal as panel; virtual keeps alias prompt
    this._cardEl.querySelectorAll("[data-alias-entity]").forEach(el => {
      el.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const id = el.getAttribute("data-alias-entity");
        if (!id) return;
        if (el.classList.contains("name")) {
          if ((this._config?.color_mode || "state") === "speed" && this._config?.speed_click_opens_graph) {
            if (this._maybeOpenBandwidthGraphForPort(id)) return;
          }
          this._openDialog(id);
          return;
        }
        const st = this._hass?.states?.[id];
        const currentAlias = st?.attributes?.Alias;
        this._promptAlias(id, currentAlias);
      });
      el.addEventListener("keypress", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          const id = el.getAttribute("data-alias-entity");
          if (!id) return;
          if (el.classList.contains("name")) {
            if ((this._config?.color_mode || "state") === "speed" && this._config?.speed_click_opens_graph) {
              if (this._maybeOpenBandwidthGraphForPort(id)) return;
            }
            this._openDialog(id);
            return;
          }
          const st = this._hass?.states?.[id];
          const currentAlias = st?.attributes?.Alias;
          this._promptAlias(id, currentAlias);
        }
      });
    });

    // wire panel ports -> modal (pointerdown for reliability)
    this._cardEl.querySelectorAll(".port-svg[data-entity]").forEach(g => {
      g.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const id = g.getAttribute("data-entity");
        if (!id) return;
        if (this._isCalibrationEnabled()) return; // handled by calibration helper
        if ((this._config?.color_mode || "state") === "speed" && this._config?.speed_click_opens_graph) {
          if (this._maybeOpenBandwidthGraphForPort(id)) return;
        }
        this._openDialog(id);
      });
      g.addEventListener("keypress", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          const id = g.getAttribute("data-entity");
          if (!id) return;
          if (this._isCalibrationEnabled()) return; // handled by calibration helper
          if ((this._config?.color_mode || "state") === "speed" && this._config?.speed_click_opens_graph) {
            if (this._maybeOpenBandwidthGraphForPort(id)) return;
          }
          this._openDialog(id);
        }
      });
    });

    // Calibration overlay/tools (panel view)
    this._setupCalibrationUI();

    // Re-attach modal AND style if they exist (so it stays styled and centered)
    if (this._modalStyle && !this._modalStyle.parentNode) this.shadowRoot.appendChild(this._modalStyle);
    if (this._modalEl && !this._modalEl.parentNode) this.shadowRoot.appendChild(this._modalEl);

    this._reattachTransientModals();
  }
}

customElements.get("snmp-switch-manager-card") || customElements.define("snmp-switch-manager-card", SnmpSwitchManagerCard);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "snmp-switch-manager-card")) {
  window.customCards.push({
    type: "snmp-switch-manager-card",
    name: "SNMP Switch Manager Card",
    description: "Auto-discovers SNMP Switch Manager ports with panel/list views, safe modal toggles, and diagnostics.",
    preview: true
  });
}
const _ssmCardVersion = (() => {
  try {
    return new URL(import.meta.url).searchParams.get("v") || "unknown";
  } catch {
    return "unknown";
  }
})();
console.info(`%c[SNMP Switch Manager Card] %cVersion ${_ssmCardVersion}`, "color: #41BDF5; font-weight: bold;", "color: default;");

// ------------------------------------------------------------
// Embedded GUI editor
//
// Home Assistant's Lovelace UI needs a config editor element to be registered
// *from the same Resource URL* as the card, so users only add a single
// dashboard resource (the HACS-installed one).
//
// NOTE: We keep this fully self-contained and guarded so that if a user still
// has the legacy editor resource installed, it won't break anything.
// ------------------------------------------------------------

