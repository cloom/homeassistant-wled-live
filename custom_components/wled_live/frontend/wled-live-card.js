/* WLED Live Card - Generic Lovelace visualizer (strip, matrix, custom + layout_url)
 * Supports Home Assistant wled_live relay (HTTPS/remote safe) and direct local WS fallback.
 */
(() => {
  "use strict";

  const cleanHost = (raw) =>
    String(raw || "")
      .trim()
      .replace(/^(https?|wss?):\/\//i, "")
      .replace(/\/+.*$/, "");
  const lift = (v) => (v <= 0 ? 0 : Math.round(255 * Math.pow(v / 255, 0.58)));
  const hex = (r, g, b) =>
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const b64ToBytes = (b64) => {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };

  function normalizeLedList(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    return raw.map((it, phys) =>
      Array.isArray(it)
        ? { phys, x: Number(it[0]) || 0, y: Number(it[1]) || 0, label: it[2] || `LED ${phys}` }
        : { phys, x: Number(it.x) || 0, y: Number(it.y) || 0, label: it.label || `LED ${phys}` }
    );
  }

  class WledLiveCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" });
      this._config = null;
      this._hass = null;
      this._mounted = false;
      this._started = false;
      this._mode = null; // "ha" | "direct"
      this._token = 0;

      // Live WLED state
      this._info = null;
      this._state = null;
      this._presets = {};
      this._ledmap = null;
      this._physToLogical = new Map();
      this._logicalColors = new Uint8Array(0);
      this._physColors = new Uint8Array(0);
      this._fps = 0;
      this._frameTimes = [];
      this._lastBinTime = 0;
      this._lastLvTime = 0;
      this._backoff = 1000;

      // Custom layout data (from config.leds or config.layout_url)
      this._customLayout = null;
      this._layoutLoadedUrl = null;

      // Transport handles
      this._ws = null;
      this._unsubHa = null;
      this._retryTimer = null;
      this._watchdog = null;
      this._briTimer = null;
      this._draggingBri = false;
      this._onVis = this._handleVisibility.bind(this);

      // Render state
      this._raf = null;
      this._ro = null;
      this._bgMode = "minimal";
      this._labelMode = "none";
      this._bloom = 1.15;
      this._hoverLed = null;
      this._hitTargets = [];
      this._view = { w: 400, h: 300, ox: 0, oy: 0, s: 1, cssW: 400, cssH: 150, dpr: 1 };
    }

    static getStubConfig() {
      return {
        host: "192.168.1.50",
        title: "My WLED",
        layout: "strip",
        split_segments: true,
        show_controls: true,
      };
    }

    setConfig(config) {
      if (!config || !config.host) {
        throw new Error("Please define 'host' (e.g. 192.168.1.50).");
      }
      const layout = ["strip", "matrix", "custom"].includes(config.layout)
        ? config.layout
        : config.leds || config.layout_url
          ? "custom"
          : "strip";

      const hasOutline = config.outline_segment != null || Boolean(config.layout_url);
      this._config = {
        host: cleanHost(config.host),
        title: config.title || "",
        layout,
        layout_url: config.layout_url || "",
        leds: Array.isArray(config.leds) ? config.leds : null,
        viewBox: Array.isArray(config.viewBox) && config.viewBox.length === 2 ? config.viewBox.map(Number) : null,
        outline_segment: config.outline_segment != null ? Number(config.outline_segment) : null,
        outline_color: config.outline_color || null,
        outline_fill: Array.isArray(config.outline_fill) ? config.outline_fill : null,
        star_leds: Array.isArray(config.star_leds) ? config.star_leds.map(Number) : null,
        shapes: Array.isArray(config.shapes) ? config.shapes : null,
        default_ledmap: Array.isArray(config.default_ledmap) ? config.default_ledmap.map(Number) : null,
        bg_mode: config.bg_mode || (layout === "custom" && hasOutline ? "silhouette" : "minimal"),
        label_mode: config.label_mode || "none",
        split_segments: config.split_segments !== false,
        width: Number(config.width) || 0,
        height: Number(config.height) || 0,
        serpentine: Boolean(config.serpentine),
        bloom: typeof config.bloom === "number" ? config.bloom : 1.15,
        show_controls: config.show_controls !== false,
        show_view_toggles:
          config.show_view_toggles != null ? Boolean(config.show_view_toggles) : layout === "custom",
        transport: ["auto", "ha", "direct"].includes(config.transport) ? config.transport : "auto",
      };

      this._bgMode = this._config.bg_mode;
      this._labelMode = this._config.label_mode;
      this._bloom = this._config.bloom;
      this._customLayout = this._buildInlineCustomLayout();
      if (this._customLayout?.default_ledmap) {
        this._applyLedmap(this._customLayout.default_ledmap);
      } else {
        this._applyLedmap(null);
      }

      if (this._mounted) {
        this._buildDom();
        this._loadExternalLayout();
        this._restart();
      }
    }

    set hass(hass) {
      this._hass = hass;
      if (this._mounted && !this._started && this._config) this._start();
    }

    getCardSize() {
      if (!this._config) return 4;
      return this._config.layout === "custom" ? 7 : this._config.layout === "matrix" ? 6 : 4;
    }

    connectedCallback() {
      this._mounted = true;
      document.addEventListener("visibilitychange", this._onVis);
      if (this._config) {
        this._buildDom();
        this._loadExternalLayout();
        if (this._hass || this._config.transport === "direct") this._start();
      }
    }

    disconnectedCallback() {
      this._mounted = false;
      document.removeEventListener("visibilitychange", this._onVis);
      this._stopTransport();
      if (this._raf != null) {
        cancelAnimationFrame(this._raf);
        this._raf = null;
      }
      if (this._ro) {
        this._ro.disconnect();
        this._ro = null;
      }
      clearTimeout(this._briTimer);
    }

    _buildInlineCustomLayout(external = null) {
      const c = this._config || {};
      const ext = external && typeof external === "object" ? external : {};
      const leds = normalizeLedList(c.leds || ext.leds);
      const viewBox = c.viewBox || (Array.isArray(ext.viewBox) && ext.viewBox.length === 2 ? ext.viewBox.map(Number) : null);
      const outlineSegment =
        c.outline_segment != null
          ? c.outline_segment
          : ext.outline_segment != null
            ? Number(ext.outline_segment)
            : null;
      const starLeds = new Set(
        (c.star_leds || (Array.isArray(ext.star_leds) ? ext.star_leds.map(Number) : [])).filter((n) =>
          Number.isInteger(n)
        )
      );
      const defaultLedmap =
        c.default_ledmap ||
        (Array.isArray(ext.default_ledmap) ? ext.default_ledmap.map(Number) : null);

      return {
        leds,
        viewBox,
        outline_segment: outlineSegment,
        outline_color: c.outline_color || ext.outline_color || "rgba(52, 211, 153, 0.24)",
        outline_fill:
          c.outline_fill ||
          (Array.isArray(ext.outline_fill) && ext.outline_fill.length >= 2
            ? ext.outline_fill
            : ["rgba(16, 120, 74, 0.18)", "rgba(6, 48, 34, 0.20)"]),
        star_leds: starLeds,
        shapes: c.shapes || (Array.isArray(ext.shapes) ? ext.shapes : []),
        default_ledmap: defaultLedmap,
      };
    }

    async _loadExternalLayout() {
      const url = this._config?.layout_url;
      if (!url || this._layoutLoadedUrl === url) return;
      try {
        const resp = await fetch(url, { cache: "no-store" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const json = await resp.json();
        if (this._config?.layout_url !== url) return;
        this._layoutLoadedUrl = url;
        this._customLayout = this._buildInlineCustomLayout(json);
        if (!this._ledmap && this._customLayout.default_ledmap) {
          this._applyLedmap(this._customLayout.default_ledmap);
        }
        this._applyCanvasAspect();
      } catch (err) {
        this._setError(`Erreur chargement layout_url (${url}) : ${err.message}`);
      }
    }

    _restart() {
      this._stopTransport();
      this._info = null;
      this._state = null;
      this._presets = {};
      this._logicalColors = new Uint8Array(0);
      this._physColors = new Uint8Array(0);
      if (this._hass || this._config.transport === "direct") this._start();
    }

    _stopTransport() {
      this._token++;
      this._started = false;
      this._mode = null;
      clearTimeout(this._retryTimer);
      clearInterval(this._watchdog);
      this._retryTimer = null;
      this._watchdog = null;
      if (this._unsubHa) {
        try {
          this._unsubHa();
        } catch {}
        this._unsubHa = null;
      }
      if (this._ws) {
        try {
          if (this._ws.readyState === WebSocket.OPEN) this._ws.send('{"lv":false}');
          this._ws.onopen = this._ws.onmessage = this._ws.onerror = this._ws.onclose = null;
          this._ws.close();
        } catch {}
        this._ws = null;
      }
      this._fps = 0;
      this._frameTimes = [];
    }

    _applyLedmap(arr) {
      if (Array.isArray(arr) && arr.length > 0) {
        this._ledmap = arr.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v >= 0);
      } else {
        this._ledmap = null;
      }
      this._physToLogical.clear();
      if (this._ledmap) {
        this._ledmap.forEach((p, l) => this._physToLogical.set(p, l));
      }
    }

    _clearColors() {
      this._logicalColors.fill(0);
      this._physColors.fill(0);
      this._fps = 0;
      this._frameTimes = [];
    }

    _recordFrame(rgbBytes) {
      const len = rgbBytes.length;
      if (this._logicalColors.length < len) {
        this._logicalColors = new Uint8Array(len);
      }
      this._logicalColors.set(rgbBytes, 0);

      const ledCount = Math.floor(len / 3);
      const map = this._ledmap;
      let maxPhys = ledCount;
      if (map) {
        for (let i = 0; i < map.length; i++) {
          if (map[i] + 1 > maxPhys) maxPhys = map[i] + 1;
        }
      }
      if (this._physColors.length < maxPhys * 3) {
        this._physColors = new Uint8Array(maxPhys * 3);
      } else {
        this._physColors.fill(0);
      }
      if (map) {
        const n = Math.min(map.length, ledCount);
        for (let l = 0; l < n; l++) {
          const p = map[l] * 3;
          const s = l * 3;
          this._physColors[p] = rgbBytes[s];
          this._physColors[p + 1] = rgbBytes[s + 1];
          this._physColors[p + 2] = rgbBytes[s + 2];
        }
      } else {
        this._physColors.set(rgbBytes.subarray(0, ledCount * 3), 0);
      }

      const now = performance.now();
      this._lastBinTime = Date.now();
      this._frameTimes.push(now);
      const cut = now - 1000;
      while (this._frameTimes.length && this._frameTimes[0] < cut) this._frameTimes.shift();
      this._fps = this._frameTimes.length;
    }

    _applyCanvasAspect() {
      if (!this._els?.wrap || !this._config) return;
      const c = this._config;
      const wrap = this._els.wrap;
      if (c.layout === "custom") {
        const vb = this._customLayout?.viewBox;
        wrap.style.height = "";
        wrap.style.maxWidth = "440px";
        wrap.style.aspectRatio = vb ? `${vb[0]} / ${vb[1]}` : "4 / 3";
      } else if (c.layout === "matrix") {
        wrap.style.height = "";
        wrap.style.maxWidth = "440px";
        wrap.style.aspectRatio = "1 / 1";
      } else {
        wrap.style.aspectRatio = "";
        wrap.style.maxWidth = "";
        wrap.style.height = "150px";
      }
      this._resize();
    }

    _buildDom() {
      const c = this._config;
      const viewToggles = c.show_view_toggles
        ? `
        <div class="row toggles">
          <div class="pills" data-g="bg">
            <button class="pill" data-bg="silhouette">Silhouette</button>
            <button class="pill" data-bg="wiring">Câblage</button>
            <button class="pill" data-bg="minimal">Épuré</button>
          </div>
          <div class="pills" data-g="lbl">
            <button class="pill" data-lbl="none">Aucun</button>
            <button class="pill" data-lbl="logical">L</button>
            <button class="pill" data-lbl="physical">P</button>
            <button class="pill" data-lbl="both">P/L</button>
          </div>
        </div>`
        : "";
      const controls = c.show_controls
        ? `
        <div class="controls">
          <div class="row">
            <button class="pwr" id="pwr"><span class="pdot"></span><span id="pwrTxt">Éteint</span></button>
            <div class="slwrap"><span class="lbl">LUM</span><input id="bri" type="range" min="0" max="255" value="128"><span class="val" id="briVal">128</span></div>
          </div>
          <div class="presets" id="presets"></div>
        </div>`
        : "";

      this.shadowRoot.innerHTML = `
        <style>
          :host{display:block}
          ha-card{overflow:hidden;padding:12px 14px 14px;display:flex;flex-direction:column;gap:10px;
            background:var(--ha-card-background,var(--card-background-color,#111827));
            color:var(--primary-text-color,#e2e8f0);
            border:1px solid var(--ha-card-border-color,var(--divider-color,rgba(148,163,184,.16)));
            border-radius:var(--ha-card-border-radius,14px)}
          .hdr,.row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
          .title{font-size:15px;font-weight:600;line-height:1.2}
          .sub{font-size:11px;color:var(--secondary-text-color,#94a3b8);margin-top:1px}
          .badge{display:inline-flex;align-items:center;gap:6px;padding:4px 9px;border-radius:999px;font-size:11px;font-weight:600;
            border:1px solid var(--divider-color,rgba(148,163,184,.25));background:var(--secondary-background-color,rgba(148,163,184,.14));color:var(--secondary-text-color,#64748b);white-space:nowrap;font-variant-numeric:tabular-nums}
          .dot{width:7px;height:7px;border-radius:50%;background:#64748b}
          .badge.ok{color:#10b981;border-color:rgba(16,185,129,.45);background:rgba(16,185,129,.14)}
          .badge.ok .dot{background:#10b981;box-shadow:0 0 8px rgba(16,185,129,.65)}
          .badge.warn{color:#d97706;border-color:rgba(245,158,11,.45);background:rgba(245,158,11,.14)}
          .badge.warn .dot{background:#f59e0b}
          .badge.err{color:#ef4444;border-color:rgba(239,68,68,.45);background:rgba(239,68,68,.14)}
          .badge.err .dot{background:#ef4444}
          .stage{position:relative;border-radius:12px;padding:8px;display:flex;align-items:center;justify-content:center;overflow:hidden;
            background:radial-gradient(circle at 50% 48%,rgba(22,33,52,.92) 0%,rgba(8,12,21,.98) 65%,rgba(5,8,14,1) 100%);
            border:1px solid rgba(148,163,184,.14)}
          .wrap{position:relative;width:100%;display:flex;align-items:center;justify-content:center}
          canvas{width:100%;height:100%;display:block;cursor:crosshair;touch-action:manipulation}
          .offpill{position:absolute;top:7px;left:50%;transform:translateX(-50%);font-size:10.5px;font-weight:600;padding:2px 9px;border-radius:999px;
            background:rgba(15,23,42,.86);border:1px solid rgba(148,163,184,.28);color:#cbd5e1;opacity:0;transition:opacity .15s;pointer-events:none}
          .offpill.show{opacity:1}
          .tip{position:absolute;z-index:5;pointer-events:none;opacity:0;padding:6px 9px;border-radius:8px;font-size:11px;line-height:1.35;
            background:rgba(7,11,18,.94);border:1px solid rgba(148,163,184,.3);color:#e2e8f0;box-shadow:0 8px 22px rgba(0,0,0,.6);min-width:130px}
          .tip.show{opacity:1}
          .tip-h{display:flex;justify-content:space-between;align-items:center;gap:8px;font-weight:600;margin-bottom:2px}
          .sw{width:11px;height:11px;border-radius:3px;border:1px solid rgba(255,255,255,.35)}
          .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;color:#cbd5e1}
          .pills{display:inline-flex;background:var(--secondary-background-color,rgba(148,163,184,.16));border:1px solid var(--divider-color,rgba(148,163,184,.25));border-radius:999px;padding:2px;gap:2px}
          .pill{background:none;border:none;color:var(--primary-text-color,#e2e8f0);opacity:.78;font-size:11px;font-weight:550;padding:3px 9px;border-radius:999px;cursor:pointer}
          .pill.active{opacity:1;background:var(--primary-color,#0284c7);color:#fff;box-shadow:none}
          .controls{display:flex;flex-direction:column;gap:8px;padding-top:2px}
          .pwr{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:11.5px;font-weight:600;cursor:pointer;
            border:1px solid var(--divider-color,rgba(148,163,184,.32));background:var(--secondary-background-color,rgba(148,163,184,.16));color:var(--primary-text-color,#e2e8f0)}
          .pwr.on{color:#10b981;background:rgba(16,185,129,.16);border-color:rgba(16,185,129,.48)}
          .pdot{width:7px;height:7px;border-radius:50%;background:currentColor}
          .slwrap{display:flex;align-items:center;gap:7px;flex:1;min-width:130px}
          .lbl{font-size:10px;font-weight:600;letter-spacing:.05em;color:var(--secondary-text-color,#94a3b8)}
          .val{font-family:ui-monospace,monospace;font-size:11px;min-width:26px;text-align:right;color:var(--secondary-text-color,#94a3b8)}
          input[type=range]{flex:1;accent-color:var(--primary-color,#38bdf8);cursor:pointer;height:5px}
          .presets{display:flex;flex-wrap:wrap;gap:5px}
          .pp{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:3px 9px;border-radius:999px;cursor:pointer;
            border:1px solid var(--divider-color,rgba(148,163,184,.28));background:var(--secondary-background-color,rgba(148,163,184,.16));color:var(--primary-text-color,#e2e8f0)}
          .pp.active{color:#d97706;border-color:rgba(245,158,11,.55);background:rgba(245,158,11,.18);font-weight:600}
          .pp.pl.active{color:#a855f7;border-color:rgba(168,85,247,.55);background:rgba(168,85,247,.16);font-weight:600}
          .msg{font-size:11px;color:#dc2626;display:none}
          .msg.show{display:block}
        </style>
        <ha-card>
          <div class="hdr">
            <div>
              <div class="title" id="title">${esc(c.title || c.host)}</div>
              <div class="sub" id="sub">${esc(c.host)}</div>
            </div>
            <div class="badge warn" id="badge"><span class="dot"></span><span id="badgeTxt">Connexion…</span></div>
          </div>
          <div class="stage" id="stage">
            <div class="offpill" id="offpill">Éteint</div>
            <div class="wrap" id="wrap"><canvas id="cv"></canvas></div>
            <div class="tip" id="tip"></div>
          </div>
          ${viewToggles}
          ${controls}
          <div class="msg" id="msg"></div>
        </ha-card>`;

      const $ = (id) => this.shadowRoot.getElementById(id);
      this._els = {
        title: $("title"),
        sub: $("sub"),
        badge: $("badge"),
        badgeTxt: $("badgeTxt"),
        stage: $("stage"),
        wrap: $("wrap"),
        cv: $("cv"),
        offpill: $("offpill"),
        tip: $("tip"),
        pwr: $("pwr"),
        pwrTxt: $("pwrTxt"),
        bri: $("bri"),
        briVal: $("briVal"),
        presets: $("presets"),
        msg: $("msg"),
      };

      this._ctx = this._els.cv.getContext("2d");
      this._applyCanvasAspect();

      if (this._ro) this._ro.disconnect();
      this._ro = new ResizeObserver(() => this._resize());
      this._ro.observe(this._els.wrap);

      this.shadowRoot.querySelectorAll(".pill[data-bg]").forEach((b) => {
        b.onclick = () => {
          this._bgMode = b.dataset.bg;
          this._syncPills();
        };
      });
      this.shadowRoot.querySelectorAll(".pill[data-lbl]").forEach((b) => {
        b.onclick = () => {
          this._labelMode = b.dataset.lbl;
          this._syncPills();
        };
      });
      this._syncPills();

      if (this._els.pwr) {
        this._els.pwr.onclick = () => this._sendState({ on: !Boolean(this._state?.on) });
      }
      if (this._els.bri) {
        this._els.bri.onpointerdown = () => {
          this._draggingBri = true;
        };
        this._els.bri.onpointerup = this._els.bri.onchange = () => {
          this._draggingBri = false;
        };
        this._els.bri.oninput = () => {
          const v = Number(this._els.bri.value);
          this._els.briVal.textContent = String(v);
          clearTimeout(this._briTimer);
          this._briTimer = setTimeout(() => this._sendState({ bri: v }), 90);
        };
      }

      this._els.cv.onpointermove = (e) => this._handleHover(e);
      this._els.cv.onpointerleave = () => {
        this._hoverLed = null;
        this._els.tip.classList.remove("show");
      };

      if (this._raf == null) {
        const tick = () => {
          this._render();
          this._raf = requestAnimationFrame(tick);
        };
        this._raf = requestAnimationFrame(tick);
      }
      this._syncStateUi();
    }

    _syncPills() {
      this.shadowRoot
        .querySelectorAll(".pill[data-bg]")
        .forEach((b) => b.classList.toggle("active", b.dataset.bg === this._bgMode));
      this.shadowRoot
        .querySelectorAll(".pill[data-lbl]")
        .forEach((b) => b.classList.toggle("active", b.dataset.lbl === this._labelMode));
    }

    _setStatus(cls, text) {
      if (!this._els) return;
      this._els.badge.className = "badge " + cls;
      this._els.badgeTxt.textContent = text;
    }

    _updateConnectedBadge() {
      const label = this._mode === "ha" ? "Relais HA" : "Direct";
      const isOff = this._state?.on === false;
      this._setStatus("ok", !isOff && this._fps > 0 ? `${label} · ${this._fps} FPS` : label);
    }

    _setError(msg) {
      if (!this._els) return;
      this._els.msg.textContent = msg || "";
      this._els.msg.classList.toggle("show", Boolean(msg));
    }

    async _start() {
      this._started = true;
      const token = ++this._token;
      const c = this._config;
      this._setError("");
      this._setStatus("warn", "Connexion…");

      if (c.transport !== "direct" && this._hass?.callWS && this._hass?.connection?.subscribeMessage) {
        try {
          const meta = await this._hass.callWS({ type: "wled_live/metadata", host: c.host });
          if (token !== this._token) return;
          this._mode = "ha";
          this._applyMeta(meta.ledmap, meta.info, meta.state, meta.presets);
          const unsub = await this._hass.connection.subscribeMessage(
            (ev) => this._onRelayEvent(ev),
            { type: "wled_live/subscribe", host: c.host }
          );
          if (token !== this._token) {
            try {
              unsub();
            } catch {}
            return;
          }
          this._unsubHa = unsub;
          this._startWatchdog();
          return;
        } catch (err) {
          if (token !== this._token) return;
          const code = err?.code || "";
          if (code === "not_allowed") {
            this._setStatus("err", "IP non autorisée (wled_live)");
            return;
          }
          if (code === "unknown_command" || code === "not_configured") {
            if (c.transport === "ha") {
              this._setStatus("err", "Relais wled_live indisponible");
              return;
            }
            if (location.protocol === "https:") {
              this._setStatus("warn", "Relais wled_live requis (HTTPS)");
              return;
            }
            this._startDirect(token);
            return;
          }
          this._setStatus("err", "WLED hors ligne (relais)");
          this._retryTimer = setTimeout(() => {
            if (token === this._token) this._start();
          }, 5000);
          return;
        }
      }

      if (location.protocol === "https:") {
        this._setStatus("warn", "Relais wled_live requis (HTTPS)");
        return;
      }
      this._startDirect(token);
    }

    _onRelayEvent(ev) {
      if (!ev) return;
      if (ev.kind === "status") {
        if (ev.status === "connected") this._updateConnectedBadge();
        else if (ev.status === "reconnecting" || ev.status === "connecting")
          this._setStatus("warn", "Relais : reconnexion…");
        else this._setStatus("err", "Relais déconnecté");
      } else if (ev.kind === "state") {
        if (ev.info) this._info = ev.info;
        if (ev.state) {
          this._state = ev.state;
          if (ev.state.on === false) this._clearColors();
        }
        this._syncStateUi();
      } else if (ev.kind === "frame" && ev.b64) {
        if (this._state?.on === false) return;
        this._recordFrame(b64ToBytes(ev.b64));
      }
    }

    _startDirect(token) {
      this._mode = "direct";
      const base = `http://${this._config.host}`;
      const get = (p) =>
        fetch(base + p, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
      Promise.all([get("/ledmap.json"), get("/json/info"), get("/json/state"), get("/presets.json")]).then(
        ([lm, info, st, pr]) => {
          if (token !== this._token) return;
          this._applyMeta(lm?.map || null, info, st, pr || {});
        }
      );
      this._openDirectWs(token);
      this._startWatchdog();
    }

    _openDirectWs(token) {
      if (token !== this._token || !this._mounted) return;
      if (this._ws) {
        try {
          this._ws.onopen = this._ws.onmessage = this._ws.onerror = this._ws.onclose = null;
          this._ws.close();
        } catch {}
      }
      const ws = new WebSocket(`ws://${this._config.host}/ws`);
      ws.binaryType = "arraybuffer";
      this._ws = ws;

      ws.onopen = () => {
        if (token !== this._token) return;
        this._backoff = 1000;
        this._lastBinTime = Date.now();
        if (this._state?.on !== false) this._sendLv(true);
        this._setStatus("ok", "Direct");
      };
      ws.onmessage = (e) => {
        if (token !== this._token) return;
        if (typeof e.data === "string") {
          try {
            const msg = JSON.parse(e.data);
            if (msg.info) this._info = msg.info;
            if (msg.state) {
              this._state = msg.state;
              if (msg.state.on === false) {
                this._clearColors();
                this._sendLv(false);
              } else {
                this._sendLv(true);
              }
            } else if (typeof msg.on === "boolean" && Array.isArray(msg.seg)) {
              this._state = msg;
              if (msg.on === false) {
                this._clearColors();
                this._sendLv(false);
              } else {
                this._sendLv(true);
              }
            }
            this._syncStateUi();
          } catch {}
        } else if (e.data instanceof ArrayBuffer) {
          if (this._state?.on === false) return;
          const b = new Uint8Array(e.data);
          if (b.length >= 5 && b[0] === 0x4c) {
            const off = b[1] === 2 ? 4 : 2;
            if (b.length > off) this._recordFrame(b.subarray(off));
          }
        }
      };
      ws.onclose = () => {
        if (token !== this._token || !this._mounted) return;
        this._ws = null;
        this._fps = 0;
        this._frameTimes = [];
        const d = this._backoff;
        this._backoff = Math.min(5000, d * 2);
        this._setStatus("warn", `Reconnexion (${Math.round(d / 1000)}s)…`);
        this._retryTimer = setTimeout(() => this._openDirectWs(token), d);
      };
    }

    _sendLv(on) {
      if (this._ws?.readyState === WebSocket.OPEN) {
        try {
          this._ws.send(JSON.stringify({ lv: !!on }));
          if (on) this._lastLvTime = Date.now();
        } catch {}
      }
    }

    _startWatchdog() {
      clearInterval(this._watchdog);
      this._watchdog = setInterval(() => {
        if (!this._mounted || document.visibilityState !== "visible") return;
        const cut = performance.now() - 1000;
        while (this._frameTimes.length && this._frameTimes[0] < cut) this._frameTimes.shift();
        this._fps = this._frameTimes.length;
        if (this._mode === "ha" && this._unsubHa) {
          this._updateConnectedBadge();
          return;
        }
        if (this._mode === "direct" && this._ws?.readyState === WebSocket.OPEN) {
          this._updateConnectedBadge();
          if (this._state?.on === false) return;
          const silent = Date.now() - this._lastBinTime;
          if (silent > 9000) this._openDirectWs(this._token);
          else if (silent > 4000 && Date.now() - this._lastLvTime > 3000) this._sendLv(true);
        }
      }, 1000);
    }

    _handleVisibility() {
      if (!this._mounted || document.visibilityState !== "visible") return;
      if (this._mode === "direct") {
        if (!this._ws || this._ws.readyState !== WebSocket.OPEN) this._openDirectWs(this._token);
        else if (this._state?.on !== false && Date.now() - this._lastBinTime > 2000) this._sendLv(true);
      }
    }

    _applyMeta(ledmap, info, state, presets) {
      if (Array.isArray(ledmap) && ledmap.length > 0) this._applyLedmap(ledmap);
      else if (this._customLayout?.default_ledmap) this._applyLedmap(this._customLayout.default_ledmap);
      else this._applyLedmap(null);

      if (info) this._info = info;
      if (state) {
        this._state = state;
        if (state.on === false) this._clearColors();
      }
      if (presets && typeof presets === "object") this._presets = presets;
      this._syncStateUi();
    }

    async _sendState(patch) {
      this._setError("");
      try {
        if (this._mode === "ha" && this._hass?.callWS) {
          const data = await this._hass.callWS({
            type: "wled_live/set_state",
            host: this._config.host,
            state: patch,
          });
          if (data && typeof data.on === "boolean") this._state = data;
          else if (this._state) Object.assign(this._state, patch);
        } else if (this._mode === "direct") {
          const r = await fetch(`http://${this._config.host}/json/state`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(patch),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          if (this._state) Object.assign(this._state, patch);
        }
        if (this._state?.on === false) this._clearColors();
        this._syncStateUi();
      } catch (err) {
        this._setError(`Erreur commande WLED : ${err.message || err}`);
      }
    }

    _syncStateUi() {
      if (!this._els) return;
      const c = this._config;
      const name = c.title || this._info?.name?.trim() || c.host;
      this._els.title.textContent = name;
      const count = this._info?.leds?.count;
      const rssi = this._info?.wifi?.rssi;
      this._els.sub.textContent = [c.host, count ? `${count} LEDs` : "", rssi != null ? `${rssi} dBm` : ""]
        .filter(Boolean)
        .join(" · ");

      const isOn = Boolean(this._state?.on);
      this._els.offpill.classList.toggle("show", this._state != null && !isOn);
      if (this._els.pwr) {
        this._els.pwr.classList.toggle("on", isOn);
        this._els.pwrTxt.textContent = isOn ? "Allumé" : "Éteint";
      }
      if ((this._mode === "ha" && this._unsubHa) || (this._mode === "direct" && this._ws?.readyState === WebSocket.OPEN)) {
        this._updateConnectedBadge();
      }
      if (this._els.bri && !this._draggingBri && typeof this._state?.bri === "number") {
        this._els.bri.value = String(this._state.bri);
        this._els.briVal.textContent = String(this._state.bri);
      }
      if (this._els.presets) {
        const entries = Object.entries(this._presets || {})
          .filter(([k, v]) => k !== "0" && v && typeof v === "object" && Object.keys(v).length > 0)
          .sort((a, b) => Number(a[0]) - Number(b[0]));
        this._els.presets.innerHTML = "";
        const ps = this._state?.ps ?? -1;
        const pl = this._state?.pl ?? -1;
        for (const [k, p] of entries) {
          const id = Number(k);
          const isPl = Boolean(p.playlist);
          const b = document.createElement("button");
          b.type = "button";
          b.className = "pp" + (isPl ? " pl" : "") + ((isPl ? pl === id : ps === id) ? " active" : "");
          b.textContent = `${isPl ? "▶ " : "#" + id + " "}${p.n || "Preset " + id}`;
          b.onclick = () => this._sendState({ ps: id });
          this._els.presets.appendChild(b);
        }
      }
    }

    _resize() {
      if (!this._els) return;
      const rect = this._els.wrap.getBoundingClientRect();
      const cssW = Math.max(120, rect.width || 320);
      const cssH = Math.max(80, rect.height || 150);
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      const tw = Math.round(cssW * dpr);
      const th = Math.round(cssH * dpr);
      if (this._els.cv.width !== tw || this._els.cv.height !== th) {
        this._els.cv.width = tw;
        this._els.cv.height = th;
      }
      this._view.cssW = cssW;
      this._view.cssH = cssH;
      this._view.dpr = dpr;
    }

    _segName(logIdx) {
      const segs = Array.isArray(this._state?.seg) ? this._state.seg : [];
      for (const s of segs) {
        if (s && s.stop > s.start && logIdx >= s.start && logIdx < s.stop) {
          return s.n || `Segment ${s.id ?? ""}`;
        }
      }
      return "—";
    }

    _getLogColor(l) {
      const i = l * 3;
      return i + 2 < this._logicalColors.length
        ? [this._logicalColors[i], this._logicalColors[i + 1], this._logicalColors[i + 2]]
        : [0, 0, 0];
    }

    _getPhysColor(p) {
      const i = p * 3;
      return i + 2 < this._physColors.length
        ? [this._physColors[i], this._physColors[i + 1], this._physColors[i + 2]]
        : [0, 0, 0];
    }

    _render() {
      if (!this._ctx || !this._config) return;
      const ctx = this._ctx;
      const { cssW, cssH, dpr } = this._view;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
      this._hitTargets = [];

      const l = this._config.layout;
      if (l === "custom") this._renderCustom(ctx);
      else if (l === "matrix") this._renderMatrix(ctx, cssW, cssH);
      else this._renderStrip(ctx, cssW, cssH);
    }

    _renderCustom(ctx) {
      const lay = this._customLayout;
      if (!lay || !lay.leds || lay.leds.length === 0) {
        this._renderStrip(ctx, this._view.cssW, this._view.cssH);
        return;
      }

      let pts = lay.leds;
      let lw, lh;
      if (lay.viewBox) {
        [lw, lh] = lay.viewBox;
      } else {
        const minX = Math.min(...pts.map((p) => p.x));
        const maxX = Math.max(...pts.map((p) => p.x));
        const minY = Math.min(...pts.map((p) => p.y));
        const maxY = Math.max(...pts.map((p) => p.y));
        const dx = Math.max(1, maxX - minX);
        const dy = Math.max(1, maxY - minY);
        const sc = Math.min(310 / dx, 240 / dy);
        lw = dx * sc + 90;
        lh = dy * sc + 80;
        pts = pts.map((p) => ({
          ...p,
          x: 45 + (p.x - minX) * sc,
          y: 40 + (p.y - minY) * sc,
        }));
      }

      const { cssW, cssH } = this._view;
      const s = Math.min(cssW / lw, cssH / lh);
      const ox = (cssW - lw * s) / 2;
      const oy = (cssH - lh * s) / 2;
      this._view = { ...this._view, w: lw, h: lh, s, ox, oy };
      ctx.save();
      ctx.translate(ox, oy);
      ctx.scale(s, s);

      const bloom = this._bloom;
      const map = this._ledmap;
      const starSet = lay.star_leds || new Set();

      // Background overlay: Silhouette (declarative shapes + outline_segment polygon) or Wiring
      if (this._bgMode === "silhouette") {
        ctx.save();
        for (const sh of lay.shapes || []) {
          if (sh.type === "rect") {
            ctx.beginPath();
            ctx.roundRect(sh.x, sh.y, sh.w, sh.h, sh.r || 0);
            if (sh.fill) {
              ctx.fillStyle = sh.fill;
              ctx.fill();
            }
            if (sh.stroke) {
              ctx.strokeStyle = sh.stroke;
              ctx.lineWidth = sh.lineWidth || 1.2;
              ctx.stroke();
            }
          }
        }
        if (lay.outline_segment != null) {
          const segs = Array.isArray(this._state?.seg) ? this._state.seg : [];
          const seg = segs.find((sg) => sg && sg.stop > sg.start && sg.id === lay.outline_segment);
          const start = seg ? seg.start : 0;
          const stop = seg ? seg.stop : map ? map.length : pts.length;
          if (stop - start >= 3) {
            ctx.beginPath();
            let started = false;
            for (let i = start; i < stop; i++) {
              const phys = map ? map[i] : i;
              const pt = pts[phys];
              if (!pt) continue;
              if (!started) {
                ctx.moveTo(pt.x, pt.y);
                started = true;
              } else {
                ctx.lineTo(pt.x, pt.y);
              }
            }
            ctx.closePath();
            const grad = ctx.createLinearGradient(lw / 2, 40, lw / 2, lh - 40);
            grad.addColorStop(0, lay.outline_fill[0]);
            grad.addColorStop(1, lay.outline_fill[1]);
            ctx.fillStyle = grad;
            ctx.fill();
            ctx.strokeStyle = lay.outline_color;
            ctx.lineWidth = 1.6;
            ctx.lineJoin = "round";
            ctx.stroke();
          }
        }
        ctx.restore();
      } else if (this._bgMode === "wiring" && pts.length > 1) {
        ctx.save();
        ctx.beginPath();
        pts.forEach((pt, i) => (i ? ctx.lineTo(pt.x, pt.y) : ctx.moveTo(pt.x, pt.y)));
        ctx.strokeStyle = "rgba(56,189,248,.45)";
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "rgba(125,211,252,.78)";
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          if (Math.hypot(b.x - a.x, b.y - a.y) < 16) continue;
          ctx.save();
          ctx.translate((a.x + b.x) / 2, (a.y + b.y) / 2);
          ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
          ctx.beginPath();
          ctx.moveTo(4, 0);
          ctx.lineTo(-3, -2.8);
          ctx.lineTo(-1.6, 0);
          ctx.lineTo(-3, 2.8);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }
        const a = pts[0];
        const z = pts[pts.length - 1];
        ctx.font = "600 9.5px ui-monospace,monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.strokeStyle = "rgba(52,211,153,.88)";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(a.x, a.y, 13, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = "rgba(52,211,153,.95)";
        ctx.fillText("DÉBUT", a.x, a.y - 20);
        ctx.strokeStyle = "rgba(251,191,36,.75)";
        ctx.beginPath();
        ctx.arc(z.x, z.y, 12.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = "rgba(253,224,71,.9)";
        ctx.fillText("FIN", z.x, z.y - 20);
        ctx.restore();
      }

      // Additive glow pass
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      for (const pt of pts) {
        const [r, g, b] = this._getPhysColor(pt.phys);
        if (!r && !g && !b) continue;
        const inten = Math.max(r, g, b) / 255;
        const lr = lift(r);
        const lg = lift(g);
        const lb = lift(b);
        const isStar = starSet.has(pt.phys);
        const rad = (isStar ? 46 : 35) * (0.58 + 0.5 * inten) * bloom;
        const al = Math.min(0.95, (0.28 + 0.52 * inten) * Math.min(1.3, bloom * 0.85));
        const gr = ctx.createRadialGradient(pt.x, pt.y, 1, pt.x, pt.y, rad);
        gr.addColorStop(0, `rgba(${lr},${lg},${lb},${al})`);
        gr.addColorStop(0.35, `rgba(${lr},${lg},${lb},${al * 0.38})`);
        gr.addColorStop(1, `rgba(${lr},${lg},${lb},0)`);
        ctx.fillStyle = gr;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rad, 0, Math.PI * 2);
        ctx.fill();
        if (isStar && inten > 0.08) {
          for (let k = 0; k < 2; k++) {
            ctx.save();
            ctx.translate(pt.x, pt.y);
            if (k) ctx.rotate(Math.PI / 2);
            const arm = 26 * bloom * (0.9 + 0.4 * inten);
            const sg = ctx.createLinearGradient(-arm, 0, arm, 0);
            sg.addColorStop(0, `rgba(${lr},${lg},${lb},0)`);
            sg.addColorStop(0.5, `rgba(255,255,230,${0.55 * inten})`);
            sg.addColorStop(1, `rgba(${lr},${lg},${lb},0)`);
            ctx.fillStyle = sg;
            ctx.beginPath();
            ctx.ellipse(0, 0, arm, 2.2, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }
      ctx.restore();

      // Bulb cores, hit targets & optional labels
      for (const pt of pts) {
        const [r, g, b] = this._getPhysColor(pt.phys);
        const isStar = starSet.has(pt.phys);
        const br = isStar ? 8 : 6.6;
        if (!r && !g && !b) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, br, 0, Math.PI * 2);
          ctx.fillStyle = "rgba(255,255,255,.06)";
          ctx.fill();
          ctx.strokeStyle = "rgba(255,255,255,.18)";
          ctx.lineWidth = 1.1;
          ctx.stroke();
        } else {
          const inten = Math.max(r, g, b) / 255;
          const lr = lift(r);
          const lg = lift(g);
          const lb = lift(b);
          const m = Math.min(0.84, 0.28 + 0.54 * inten);
          const cr = Math.round(lr + (255 - lr) * m);
          const cg = Math.round(lg + (255 - lg) * m);
          const cb = Math.round(lb + (255 - lb) * m);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, br, 0, Math.PI * 2);
          ctx.fillStyle = `rgb(${lr},${lg},${lb})`;
          ctx.fill();
          const cg2 = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, br * 0.85);
          cg2.addColorStop(0, `rgba(${cr},${cg},${cb},.96)`);
          cg2.addColorStop(1, `rgba(${lr},${lg},${lb},0)`);
          ctx.fillStyle = cg2;
          ctx.fill();
        }
        const logIdx = map ? this._physToLogical.get(pt.phys) : pt.phys;
        this._hitTargets.push({
          cx: ox + pt.x * s,
          cy: oy + pt.y * s,
          rad: 18 * s,
          phys: pt.phys,
          log: logIdx,
          label: pt.label || `LED ${pt.phys}`,
          rgb: [r, g, b],
        });
        if (this._hoverLed && this._hoverLed.phys === pt.phys) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, br + 5, 0, Math.PI * 2);
          ctx.strokeStyle = "rgba(226,232,240,.9)";
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        if (this._labelMode !== "none") {
          const txt =
            this._labelMode === "physical"
              ? `P${pt.phys}`
              : this._labelMode === "logical"
                ? `L${logIdx ?? "?"}`
                : `P${pt.phys}/L${logIdx ?? "?"}`;
          ctx.font = "600 9.5px ui-monospace,monospace";
          const tw = ctx.measureText(txt).width + 9;
          const bx = Math.max(4, Math.min(lw - tw - 4, pt.x - tw / 2));
          const by = Math.max(4, Math.min(lh - 18, pt.y + (isStar ? -27 : 11)));
          ctx.fillStyle = "rgba(7,11,18,.88)";
          ctx.strokeStyle = "rgba(148,163,184,.36)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(bx, by, tw, 14.5, 4);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = "#e2e8f0";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(txt, bx + tw / 2, by + 7.5);
        }
      }
      ctx.restore();
    }

    _renderStrip(ctx, w, h) {
      const total = this._info?.leds?.count || Math.floor(this._logicalColors.length / 3) || 60;
      const activeSegs = Array.isArray(this._state?.seg)
        ? this._state.seg.filter((s) => s && s.stop > s.start)
        : [];
      const bars =
        this._config.split_segments && activeSegs.length > 0
          ? activeSegs
          : [{ id: 0, start: 0, stop: total, n: this._config.title || "Strip" }];

      const padX = 14;
      const padY = this._state?.on === false ? 28 : 16;
      const availW = Math.max(60, w - padX * 2);
      const rowH = Math.max(42, (h - padY * 2) / bars.length);

      bars.forEach((seg, idx) => {
        const len = Math.max(1, seg.stop - seg.start);
        const cy = padY + rowH * (idx + 0.5) + 5;
        const bh = Math.min(18, Math.max(11, rowH * 0.3));
        const by = cy - bh / 2;

        ctx.font = "600 10.5px ui-sans-serif,system-ui,sans-serif";
        ctx.fillStyle = "#94a3b8";
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        ctx.fillText(seg.n || `Segment ${seg.id ?? idx}`, padX, by - 5);
        ctx.font = "500 10px ui-monospace,monospace";
        ctx.fillStyle = "#64748b";
        ctx.textAlign = "right";
        ctx.fillText(`${len} LEDs (L${seg.start}..${seg.stop - 1})`, padX + availW, by - 5);

        ctx.fillStyle = "rgba(255,255,255,.05)";
        ctx.strokeStyle = "rgba(148,163,184,.22)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(padX, by, availW, bh, bh / 2);
        ctx.fill();
        ctx.stroke();

        const step = availW / len;
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        for (let k = 0; k < len; k += Math.max(1, Math.floor(len / 48))) {
          const [r, g, b] = this._getLogColor(seg.start + k);
          if (!r && !g && !b) continue;
          const x = padX + (k + 0.5) * step;
          const lr = lift(r);
          const lg = lift(g);
          const lb = lift(b);
          const rad = Math.max(16, step * 1.4) * this._bloom * 0.85;
          const gr = ctx.createRadialGradient(x, cy, 1, x, cy, rad);
          gr.addColorStop(0, `rgba(${lr},${lg},${lb},.36)`);
          gr.addColorStop(1, `rgba(${lr},${lg},${lb},0)`);
          ctx.fillStyle = gr;
          ctx.beginPath();
          ctx.arc(x, cy, rad, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(padX + 1, by + 1, availW - 2, bh - 2, (bh - 2) / 2);
        ctx.clip();
        for (let k = 0; k < len; k++) {
          const [r, g, b] = this._getLogColor(seg.start + k);
          if (!r && !g && !b) continue;
          const x = padX + k * step;
          ctx.fillStyle = `rgb(${lift(r)},${lift(g)},${lift(b)})`;
          if (len <= 40) {
            ctx.beginPath();
            ctx.arc(x + step / 2, cy, Math.min(bh * 0.42, step * 0.38), 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.fillRect(x, by + 1, Math.ceil(step) + 0.5, bh - 2);
          }
        }
        ctx.restore();

        this._hitTargets.push({
          strip: true,
          x0: padX,
          x1: padX + availW,
          y0: by - 4,
          y1: by + bh + 4,
          start: seg.start,
          len,
          segName: seg.n || `Segment ${seg.id ?? idx}`,
        });
      });
    }

    _renderMatrix(ctx, w, h) {
      const total = this._info?.leds?.count || Math.floor(this._logicalColors.length / 3) || 64;
      const cols = this._config.width || this._info?.leds?.matrix?.w || Math.ceil(Math.sqrt(total));
      const rows = this._config.height || this._info?.leds?.matrix?.h || Math.ceil(total / cols);
      const pad = 16;
      const cell = Math.min((w - pad * 2) / cols, (h - pad * 2) / rows);
      const ox = (w - cell * cols) / 2;
      const oy = (h - cell * rows) / 2;

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const colEff = this._config.serpentine && r % 2 === 1 ? cols - 1 - c : c;
          const phys = r * cols + colEff;
          if (phys >= total) continue;
          const [rr, gg, bb] = this._getPhysColor(phys);
          const cx = ox + (c + 0.5) * cell;
          const cy = oy + (r + 0.5) * cell;
          if (rr || gg || bb) {
            const lr = lift(rr);
            const lg = lift(gg);
            const lb = lift(bb);
            const rad = cell * 0.85 * this._bloom * 0.7;
            ctx.save();
            ctx.globalCompositeOperation = "lighter";
            const gr = ctx.createRadialGradient(cx, cy, 1, cx, cy, rad);
            gr.addColorStop(0, `rgba(${lr},${lg},${lb},.6)`);
            gr.addColorStop(1, `rgba(${lr},${lg},${lb},0)`);
            ctx.fillStyle = gr;
            ctx.beginPath();
            ctx.arc(cx, cy, rad, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
            ctx.fillStyle = `rgb(${lr},${lg},${lb})`;
          } else {
            ctx.fillStyle = "rgba(255,255,255,.06)";
          }
          ctx.beginPath();
          ctx.arc(cx, cy, cell * 0.32, 0, Math.PI * 2);
          ctx.fill();
          const logIdx = this._ledmap ? this._physToLogical.get(phys) : phys;
          this._hitTargets.push({
            cx,
            cy,
            rad: cell * 0.5,
            phys,
            log: logIdx,
            label: `(${c}, ${r})`,
            rgb: [rr, gg, bb],
          });
        }
      }
    }

    _handleHover(e) {
      const rect = this._els.cv.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      let hit = null;

      for (const t of this._hitTargets) {
        if (t.strip) {
          if (x >= t.x0 && x <= t.x1 && y >= t.y0 && y <= t.y1) {
            const k = Math.max(0, Math.min(t.len - 1, Math.floor(((x - t.x0) / (t.x1 - t.x0)) * t.len)));
            const logIdx = t.start + k;
            const physIdx = this._ledmap ? (this._ledmap[logIdx] ?? logIdx) : logIdx;
            hit = {
              cx: x,
              cy: (t.y0 + t.y1) / 2,
              phys: physIdx,
              log: logIdx,
              label: t.segName,
              rgb: this._getLogColor(logIdx),
              segName: t.segName,
            };
            break;
          }
        } else if (Math.hypot(x - t.cx, y - t.cy) <= Math.max(12, t.rad)) {
          hit = t;
          break;
        }
      }

      this._hoverLed = hit;
      const tip = this._els.tip;
      if (!hit) {
        tip.classList.remove("show");
        return;
      }

      const [r, g, b] = hit.rgb;
      const seg = hit.segName || (hit.log != null ? this._segName(hit.log) : "—");
      tip.innerHTML = `<div class="tip-h"><span>${esc(seg)}</span><span class="sw" style="background:rgb(${lift(r)},${lift(g)},${lift(b)})"></span></div>
        <div class="mono">P${hit.phys} · L${hit.log ?? "?"} · ${esc(hit.label)}</div>
        <div class="mono">RGB ${r},${g},${b} · ${hex(r, g, b)}</div>`;
      const sr = this._els.stage.getBoundingClientRect();
      const wr = this._els.wrap.getBoundingClientRect();
      const tw = tip.offsetWidth || 150;
      const th = tip.offsetHeight || 56;
      let left = wr.left - sr.left + hit.cx + 12;
      if (left + tw > sr.width - 8) left = wr.left - sr.left + hit.cx - tw - 12;
      const top = wr.top - sr.top + hit.cy - th / 2;
      tip.style.left = Math.max(8, Math.min(sr.width - tw - 8, left)) + "px";
      tip.style.top = Math.max(8, Math.min(sr.height - th - 8, top)) + "px";
      tip.classList.add("show");
    }
  }

  if (!customElements.get("wled-live-card")) {
    customElements.define("wled-live-card", WledLiveCard);
  }
  window.customCards = window.customCards || [];
  if (!window.customCards.some((c) => c.type === "wled-live-card")) {
    window.customCards.push({
      type: "wled-live-card",
      name: "WLED Live Card",
      description:
        "Real-time WLED LED visualizer (strip, matrix, custom 2D shapes via YAML or JSON) with HA WebSocket relay.",
    });
  }
})();
