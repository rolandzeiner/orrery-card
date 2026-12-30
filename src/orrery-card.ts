import { LitElement, html, nothing, type PropertyValues, type TemplateResult } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { classMap } from "lit/directives/class-map.js";

import { PLANET_BY_KEY, type PlanetKey } from "./astro/bodies";
import {
  homeView,
  nextEclipse,
  previousEclipse,
  type Eclipse,
  type HomeView,
} from "./astro/eclipses";
import { helio, planetDetails } from "./astro/ephemeris";
import { resolveHome } from "./astro/home";
import { DEFAULTS, resolveConfig } from "./config";
import { CARD_NAME, CARD_TAG, CARD_VERSION } from "./const";
import "./editor";
import {
  CardFormat,
  DEFAULT_SPEED,
  resolveDateOrder,
  resolveHour12,
  resolveTimeZone,
  SPEEDS,
  speedDays,
  type SpeedKey,
} from "./format";
import { advanceTime, keyCommand, moveToDate, stepTime, ViewGesture } from "./interaction";
import { resolveLang } from "./localize/localize";
import {
  azimuthFacing,
  clampElevation,
  clampZoom,
  DEFAULT_ELEVATION,
  fitSquare,
  VIEW_PRESETS,
  type Camera,
} from "./render/camera";
import { PROBE_TOKENS, readPalette } from "./render/palette";
import { OrreryRenderer, type RenderOptions } from "./render/renderer";
import { cardStyles } from "./styles";
import type { HomeAssistant, ResolvedConfig } from "./types";

console.info(
  `%c ORRERY-CARD %c ${CARD_VERSION} `,
  "color:#0a0e18;background:#48c9e6;font-weight:600",
  "color:#48c9e6;background:#0a0e18",
);

/** Frame budget for the ambient Sun spin when nothing else is moving. */
const AMBIENT_FRAME_MS = 50;
/** How often live mode checks the clock. The date line shows minutes. */
const LIVE_TICK_MS = 15_000;
/** Retry cadence and cap (about 5 s) for a palette read that failed on a connected card. */
const PALETTE_RETRY_MS = 250;
const PALETTE_RETRY_LIMIT = 20;

/** The eclipse the card jumped to, and how it looks from home (null
 *  when HA has no home location). */
interface EclipseStop {
  event: Eclipse;
  home: HomeView | null;
}

/** Splits a translated sentence on its `{name}` slot, so the name can be
 *  emphasised without putting markup into the translation. */
function aroundName(
  translate: (vars: Record<string, string>) => string,
): readonly [string, string] {
  const MARK = "\u0000";
  const [before = "", after = ""] = translate({ name: MARK }).split(MARK);
  return [before, after];
}

@customElement(CARD_TAG)
export class OrreryCard extends LitElement {
  static override styles = cardStyles;

  @property({ attribute: false }) public hass?: HomeAssistant;

  // Set by HA: "grid" in a sections view and its edit dialog, "panel" in a
  // panel view, unset in
  // the add-card picker and masonry. Reflected so the styles can fill the
  // cell only when there is one -- see the grid-cell rules in styles.ts.
  @property({ reflect: true }) public layout?: string;

  @state() private _config: ResolvedConfig = DEFAULTS;
  @state() private _playing = false;
  @state() private _live = true;
  @state() private _selected: PlanetKey | null = null;
  @state() private _speed: SpeedKey = DEFAULT_SPEED;
  @state() private _toast = false;
  /** Set by an eclipse jump; any other move in time clears it. */
  @state() private _eclipse: EclipseStop | null = null;

  @query("canvas") private _canvas?: HTMLCanvasElement;
  @query(".stage") private _stage?: HTMLElement;
  @query(".probe") private _probe?: HTMLElement;

  private _t = OrreryCard._liveTime();
  private _cam: Camera = { az: 0, el: DEFAULT_ELEVATION, zoom: 1 };
  private _viewPreset = 0;
  private _renderer?: OrreryRenderer;
  private _format?: CardFormat;
  private _formatKey = "";
  private _hassKey = "";
  private _paletteKey = "";
  private _paletteRetry: ReturnType<typeof setTimeout> | undefined;
  private _paletteRetries = 0;
  private _uiKey = "";

  private _resizeObserver?: ResizeObserver;
  private _intersection?: IntersectionObserver;
  private _visible = true;
  private _raf = 0;
  private _dirty = true;
  private _lastFrame = 0;
  private _lastDraw = 0;
  private _lastUiSync = 0;
  private _liveTimer?: ReturnType<typeof setInterval>;
  private _toastTimer?: ReturnType<typeof setTimeout>;
  private readonly _reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  private readonly _gesture = new ViewGesture();

  // ── HA card contract ───────────────────────────────────────────────────

  public setConfig(config: unknown): void {
    const next = resolveConfig(config);
    const prev = this._config;
    this._config = next;
    // A hidden body can't stay selected: the readout would keep describing it.
    if (!next.showPluto && this._selected === "pluto") this._selected = null;
    if (!next.showEclipses) this._eclipse = null;
    if (next.scale !== prev.scale || next.tilt !== prev.tilt || next.view !== prev.view) {
      this._applyOptions();
      this._cam.zoom = this._openingZoom();
    } else {
      this._applyOptions();
    }
    this._requestDraw();
  }

  public getCardSize(): number {
    return this._config.showControls ? 12 : 10;
  }

  public getGridOptions(): Record<string, number> {
    return {
      columns: 12,
      rows: this._config.showControls ? 10 : 8,
      min_columns: 6,
      min_rows: 6,
    };
  }

  public static getStubConfig(): Record<string, unknown> {
    return {};
  }

  public static getConfigElement(): HTMLElement {
    // Synchronous on purpose: the editor module is imported at the top of
    // this file, so the element is always registered by now.
    return document.createElement(`${CARD_TAG}-editor`);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  override connectedCallback(): void {
    super.connectedCallback();
    this._liveTimer = setInterval(() => {
      if (!this._live || this._playing) return;
      const t = OrreryCard._liveTime();
      if (t !== this._t) {
        this._t = t;
        this._requestDraw();
      }
    }, LIVE_TICK_MS);
    document.addEventListener("visibilitychange", this._onVisibility);
    this._reducedMotion.addEventListener("change", this._onMotionPref);
    this._paletteRetries = 0;
    if (this._renderer) {
      this._observe();
      // The theme may have changed while the card was detached, and a card
      // moved before its first update never got a palette at all.
      void this.updateComplete.then(() => this._refreshPalette(true));
    }
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    clearInterval(this._liveTimer);
    clearTimeout(this._toastTimer);
    clearTimeout(this._paletteRetry);
    this._paletteRetry = undefined;
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._lastFrame = 0;
    document.removeEventListener("visibilitychange", this._onVisibility);
    this._reducedMotion.removeEventListener("change", this._onMotionPref);
    this._resizeObserver?.disconnect();
    this._intersection?.disconnect();
  }

  /** Re-render the template only when something the card shows changed.
   *  HA reassigns `hass` on every state change in the house. */
  protected override shouldUpdate(changed: PropertyValues<this>): boolean {
    if (changed.size === 1 && changed.has("hass")) {
      const key = this._hassFingerprint();
      if (key === this._hassKey) return false;
    }
    return true;
  }

  protected override firstUpdated(): void {
    const canvas = this._canvas;
    if (!canvas) return;
    this._renderer = new OrreryRenderer(canvas, this._fmt());
    this._renderer.setHome(resolveHome(this.hass));
    this._applyOptions();
    const earth = helio(PLANET_BY_KEY.earth.body, this._t);
    this._cam.az = azimuthFacing(Math.atan2(earth[1], earth[0]));
    this._cam.zoom = this._openingZoom();
    this._observe();
  }

  protected override updated(changed: PropertyValues<this>): void {
    if (changed.has("hass")) this._hassKey = this._hassFingerprint();
    this._refreshPalette(false);
    // The formatter depends on hass (language, zone, date order, clock); swap it in.
    if (this._renderer && changed.has("hass")) {
      this._renderer.setTexts(this._fmt());
      this._renderer.setHome(resolveHome(this.hass));
      this._requestDraw();
    }
  }

  /** Re-read the canvas colours when the appearance or theme changed, or
   *  when an earlier read failed. The key is only stored on success, so a
   *  read that happened while the card was detached is retried. */
  private _refreshPalette(force: boolean): void {
    const renderer = this._renderer;
    const probe = this._probe;
    if (!renderer || !probe) return;
    const key = `${this._config.appearance}|${this._config.colorTheme}|${this._hassKey}`;
    if (!force && key === this._paletteKey && renderer.hasPalette) return;
    const palette = readPalette(probe);
    if (!palette) {
      this._paletteKey = "";
      this._schedulePaletteRetry();
      return;
    }
    clearTimeout(this._paletteRetry);
    this._paletteRetry = undefined;
    this._paletteRetries = 0;
    this._paletteKey = key;
    renderer.setPalette(palette);
    this._requestDraw();
  }

  /** A failed read may get no later update, resize or reconnect to retry
   *  it, so retry on a short timer for a few seconds. Past that, the next
   *  update or resize tries once more, and a reconnect restarts the count. */
  private _schedulePaletteRetry(): void {
    if (this._paletteRetry !== undefined || !this.isConnected) return;
    if (this._paletteRetries >= PALETTE_RETRY_LIMIT) return;
    this._paletteRetries++;
    this._paletteRetry = setTimeout(() => {
      this._paletteRetry = undefined;
      this._refreshPalette(true);
    }, PALETTE_RETRY_MS);
  }

  private _observe(): void {
    const stage = this._stage;
    if (!stage) return;
    this._resizeObserver?.disconnect();
    this._resizeObserver = new ResizeObserver((entries) =>
      this._onStageResize(entries[0]?.contentRect),
    );
    this._resizeObserver.observe(stage);
    this._intersection?.disconnect();
    this._intersection = new IntersectionObserver((entries) => {
      this._visible = entries.some((e) => e.isIntersecting);
      if (this._visible) this._requestDraw();
    });
    this._intersection.observe(stage);
  }

  private _onStageResize(box: DOMRectReadOnly | undefined): void {
    const renderer = this._renderer;
    if (!box || !renderer) return;
    // Being laid out means being in the document: a good moment to retry
    // a palette read that failed earlier.
    if (!renderer.hasPalette) this._refreshPalette(true);
    const size = Math.floor(fitSquare(box.width, box.height));
    if (size <= 0 || Math.abs(size - renderer.cssSize) < 1) return;
    renderer.resize(size, window.devicePixelRatio);
    this._draw(performance.now());
  }

  // ── Drawing ────────────────────────────────────────────────────────────

  private static _liveTime(): number {
    // Minute resolution: the date line shows minutes, and a steady t lets
    // the sky snapshot stay cached while the Sun spins.
    return Math.floor(Date.now() / 60_000) * 60_000;
  }

  private _ambient(): boolean {
    return this._config.ambientMotion && !this._reducedMotion.matches;
  }

  private _loopWanted(): boolean {
    return this._visible && !document.hidden && (this._playing || this._ambient());
  }

  private _requestDraw(): void {
    this._dirty = true;
    if (!this._raf && this.isConnected) this._raf = requestAnimationFrame(this._frame);
  }

  private readonly _frame = (ts: number): void => {
    this._raf = 0;
    const dt = this._lastFrame ? Math.min(ts - this._lastFrame, 100) : 16;
    this._lastFrame = ts;
    if (this._playing) this._advance(dt);
    if (this._dirty || this._playing || ts - this._lastDraw >= AMBIENT_FRAME_MS) this._draw(ts);
    if (this._loopWanted()) this._raf = requestAnimationFrame(this._frame);
    else this._lastFrame = 0;
  };

  /** One playback step; playback stops at either end of the range. */
  private _advance(dtMs: number): void {
    const { t, ended } = advanceTime(this._t, speedDays(this._speed), dtMs);
    this._t = t;
    if (ended) this._playing = false;
  }

  private _draw(ts: number): void {
    const renderer = this._renderer;
    if (!renderer) return;
    this._dirty = false;
    this._lastDraw = ts;
    const fmt = this._fmt();
    const eclipse = this._eclipse?.event;
    renderer.draw({
      t: this._t,
      ts,
      cam: this._cam,
      selected: this._selected,
      date: fmt.dateLine(this._t, {
        live: this._live,
        playing: this._playing,
        speed: this._speed,
        now: Date.now(),
        ...(eclipse ? { eclipse } : {}),
      }),
      rate: this._playing ? speedDays(this._speed) : 0,
      eclipse: eclipse?.body ?? null,
    });
    this._syncUi(ts, fmt);
  }

  /** Throttled bridge from the canvas clock to the Lit template: the date
   *  input and the readout sentence. */
  private _syncUi(ts: number, fmt: CardFormat): void {
    if (this._playing && ts - this._lastUiSync < 100) return;
    this._lastUiSync = ts;
    const key = `${fmt.isoDate(this._t)}|${this._selected}|${Math.floor(this._t / 3_600_000)}|${this._live}`;
    if (key !== this._uiKey) {
      this._uiKey = key;
      // By name, so that it counts as a change of its own next to `hass`,
      // which shouldUpdate skips when it comes alone.
      this.requestUpdate("_t");
    }
  }

  private _renderOptions(): RenderOptions {
    const c = this._config;
    return {
      scale: c.scale,
      tilt: c.tilt,
      showDate: c.showDate,
      showReadouts: c.showReadouts,
      showLabels: c.showLabels,
      showTicks: c.showTicks,
      showTrails: c.showTrails,
      showBelt: c.showBelt,
      showMoon: c.showMoon,
      showPluto: c.showPluto,
      showJupiterMoons: c.showJupiterMoons,
      showHome: c.showHome,
      ambient: this._ambient(),
    };
  }

  private _applyOptions(): void {
    this._renderer?.setOptions(this._renderOptions());
  }

  private _openingZoom(): number {
    return this._config.view === "inner" && this._renderer ? this._renderer.innerZoom() : 1;
  }

  private _fmt(): CardFormat {
    const lang = resolveLang(this.hass);
    const tz = resolveTimeZone(this.hass);
    const hour12 = resolveHour12(this.hass);
    const dateOrder = resolveDateOrder(this.hass);
    const key = `${lang}|${tz}|${hour12}|${dateOrder}`;
    if (!this._format || key !== this._formatKey) {
      this._format = new CardFormat(lang, tz, hour12, dateOrder);
      this._formatKey = key;
    }
    return this._format;
  }

  private _hassFingerprint(): string {
    const h = this.hass;
    return [
      h?.config?.latitude,
      h?.config?.longitude,
      h?.config?.elevation,
      resolveLang(h),
      resolveTimeZone(h),
      resolveHour12(h),
      resolveDateOrder(h),
      h?.themes?.darkMode,
      h?.themes?.theme,
      h?.selectedTheme?.theme,
    ].join("|");
  }

  private _isDark(): boolean {
    return this.hass?.themes?.darkMode ?? window.matchMedia("(prefers-color-scheme: dark)").matches;
  }

  // ── Events ─────────────────────────────────────────────────────────────

  private readonly _onVisibility = (): void => {
    if (!document.hidden) this._requestDraw();
  };

  private readonly _onMotionPref = (): void => {
    this._applyOptions();
    this._requestDraw();
  };

  private readonly _onPointerDown = (e: PointerEvent): void => {
    (e.currentTarget as HTMLCanvasElement).setPointerCapture?.(e.pointerId);
    this._gesture.down(e.pointerId, e.clientX, e.clientY, this._cam);
  };

  private readonly _onPointerMove = (e: PointerEvent): void => {
    const update = this._gesture.move(e.pointerId, e.clientX, e.clientY);
    if (!update) return;
    if ("zoom" in update) {
      this._setZoom(update.zoom);
      return;
    }
    this._cam.az = update.az;
    this._cam.el = update.el;
    this._requestDraw();
  };

  private readonly _onPointerUp = (e: PointerEvent): void => {
    // Selection fires on release, and only for a tap that didn't become a
    // drag — so a press can always be cancelled by moving away (WCAG 2.5.2).
    if (!this._gesture.up(e.pointerId, e.type !== "pointerup") || !this._renderer) return;
    const rect = (e.currentTarget as HTMLCanvasElement).getBoundingClientRect();
    this._select(this._renderer.pick(e.clientX - rect.left, e.clientY - rect.top));
  };

  /** Tapping a planet selects it; tapping it again, or empty sky, clears. */
  private _select(hit: PlanetKey | null): void {
    this._selected = hit && hit !== this._selected ? hit : null;
    this._uiKey = "";
    this._requestDraw();
  }

  private readonly _wheel = {
    handleEvent: (e: WheelEvent): void => {
      // Plain scrolling belongs to the dashboard. Zoom only with Ctrl (a
      // trackpad pinch arrives as Ctrl + wheel, so that works too).
      if (!(e.ctrlKey || e.metaKey)) {
        this._toast = true;
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => (this._toast = false), 1400);
        return;
      }
      e.preventDefault();
      this._setZoom(this._cam.zoom * Math.exp(-e.deltaY * 0.004));
    },
    passive: false,
  };

  private readonly _onKeyDown = (e: KeyboardEvent): void => {
    const command = keyCommand(e.key);
    if (!command) return;
    e.preventDefault();
    if (command.kind === "reset") {
      this._resetView();
    } else if (command.kind === "zoom") {
      this._setZoom(this._cam.zoom * command.factor);
    } else {
      this._cam.az += command.az;
      this._cam.el = clampElevation(this._cam.el + command.el);
      this._requestDraw();
    }
  };

  private _setZoom(z: number): void {
    this._cam.zoom = clampZoom(z);
    this._requestDraw();
  }

  private readonly _resetView = (): void => {
    const earth = helio(PLANET_BY_KEY.earth.body, this._t);
    this._cam.az = azimuthFacing(Math.atan2(earth[1], earth[0]));
    this._cam.el = DEFAULT_ELEVATION;
    this._cam.zoom = this._openingZoom();
    this._viewPreset = 0;
    this._requestDraw();
  };

  private _cycleView(): void {
    this._viewPreset = (this._viewPreset + 1) % VIEW_PRESETS.length;
    this._cam.el = VIEW_PRESETS[this._viewPreset] ?? DEFAULT_ELEVATION;
    this._requestDraw();
  }

  private readonly _togglePlay = (): void => {
    this._playing = !this._playing;
    if (this._playing) {
      this._live = false;
      this._eclipse = null;
    }
    this._requestDraw();
  };

  private readonly _goNow = (): void => {
    this._playing = false;
    this._live = true;
    this._eclipse = null;
    this._t = OrreryCard._liveTime();
    this._requestDraw();
  };

  private _step(days: number, months: number): void {
    this._t = stepTime(this._t, days, months);
    this._live = false;
    this._eclipse = null;
    this._requestDraw();
  }

  /** Jump to the peak of the previous or next eclipse of either kind.
   *  Past either end of the travel range it does nothing. */
  private _jumpEclipse(direction: -1 | 1): void {
    const event = direction < 0 ? previousEclipse(this._t) : nextEclipse(this._t);
    if (!event) return;
    const home = resolveHome(this.hass);
    this._t = event.peak;
    this._live = false;
    this._playing = false;
    // The readout describes the eclipse now, not a planet picked before.
    this._selected = null;
    this._eclipse = { event, home: home ? homeView(event, home) : null };
    this._requestDraw();
  }

  private readonly _onDateInput = (e: Event): void => {
    const t = moveToDate(this._t, (e.target as HTMLInputElement).value, this._fmt().ymd(this._t));
    if (t === null) return;
    this._t = t;
    this._live = false;
    this._playing = false;
    this._eclipse = null;
    this._requestDraw();
  };

  private readonly _onSpeed = (e: Event): void => {
    const key = (e.target as HTMLSelectElement).value;
    const match = SPEEDS.find((s) => s.key === key);
    if (match) this._speed = match.key;
  };

  // ── Template ───────────────────────────────────────────────────────────

  protected override render(): TemplateResult {
    const c = this._config;
    const fmt = this._fmt();
    const dark = this._isDark();
    return html`
      <ha-card
        class=${classMap({
          space: c.appearance === "space",
          theme: c.appearance === "theme",
          dark,
          [`ct-${c.colorTheme}`]: true,
        })}
      >
        <span class="probe" aria-hidden="true"
          >${PROBE_TOKENS.map(
            // No transitions on the probe children: under reduced motion the
            // card gives every element a 0.01ms transition-duration (on all
            // properties, the default), and a read taken mid-transition after
            // a theme change returns the old colour. Inline !important beats
            // any stylesheet rule, including a theme's or card-mod's.
            ([key, token]) =>
              html`<span
                data-token=${key}
                style="color: var(${token}); transition: none !important"
              ></span>`,
          )}</span
        >
        ${c.title ? html`<h2 class="title">${c.title}</h2>` : nothing}
        <div class="stage">
          <canvas
            tabindex="0"
            role="img"
            aria-label=${fmt.t("card.canvas_label", { date: fmt.spokenDate(this._t) })}
            @pointerdown=${this._onPointerDown}
            @pointermove=${this._onPointerMove}
            @pointerup=${this._onPointerUp}
            @pointercancel=${this._onPointerUp}
            @dblclick=${this._resetView}
            @wheel=${this._wheel}
            @keydown=${this._onKeyDown}
          ></canvas>
          ${c.showControls ? this._renderViewBar(fmt) : nothing}
          ${this._toast ? html`<div class="toast" role="status">${fmt.t("card.zoom_hint")}</div>` : nothing}
        </div>
        <p class="readout" aria-live="polite">${this._readout(fmt)}</p>
        ${c.showControls ? this._renderControls(fmt) : nothing}
      </ha-card>
    `;
  }

  private _readout(fmt: CardFormat): TemplateResult | string {
    const key = this._selected;
    if (!key) {
      return this._eclipse ? this._eclipseReadout(fmt, this._eclipse) : fmt.t("card.readout_idle");
    }
    const def = PLANET_BY_KEY[key];
    const details = planetDetails(def.body, this._t);
    const name = fmt.planetName(key);
    if (key === "earth") {
      const text = fmt.t("card.readout_earth", {
        sun: fmt.au(details.sunAu, 4),
        light: fmt.lightTime(details.sunAu),
      });
      return html`<strong class="home">${name}</strong> · ${text}`;
    }
    const [before, after] = aroundName((vars) =>
      fmt.t("card.readout_planet", {
        ...vars,
        constellation: details.constellation,
        earth: fmt.au(details.earthAu),
        sun: fmt.au(details.sunAu),
        light: fmt.lightTime(details.earthAu),
      }),
    );
    return html`${before}<strong>${name}</strong>${after}`;
  }

  /** "Total solar eclipse, at its deepest. From your home, …" */
  private _eclipseReadout(fmt: CardFormat, stop: EclipseStop): TemplateResult {
    const [before, after] = aroundName((vars) => fmt.t("card.readout_eclipse", vars));
    const home = stop.home ? ` ${fmt.eclipseFromHome(stop.event, stop.home)}` : "";
    return html`${before}<strong>${fmt.eclipseName(stop.event)}</strong>${after}${home}`;
  }

  private _iconButton(label: string, icon: string, onClick: () => void): TemplateResult {
    return html`
      <button type="button" class="icon" aria-label=${label} title=${label} @click=${onClick}>
        <ha-icon icon=${icon} aria-hidden="true"></ha-icon>
      </button>
    `;
  }

  /** Viewing controls sit on the sky they act on: the single-pointer
   *  alternative to dragging and pinching (WCAG 2.5.1, 2.5.7). */
  private _renderViewBar(fmt: CardFormat): TemplateResult {
    return html`
      <div class="viewbar" role="group" aria-label=${fmt.t("controls.view_group")}>
        ${this._iconButton(fmt.t("controls.view"), "mdi:rotate-3d-variant", () => this._cycleView())}
        ${this._iconButton(fmt.t("controls.zoom_out"), "mdi:minus", () => this._setZoom(this._cam.zoom / 1.3))}
        ${this._iconButton(fmt.t("controls.zoom_in"), "mdi:plus", () => this._setZoom(this._cam.zoom * 1.3))}
      </div>
    `;
  }

  /** Previous / next eclipse: two round buttons around a quiet label, the
   *  same ghost controls as the rest of the line. */
  private _renderEclipseStepper(fmt: CardFormat): TemplateResult {
    return html`
      <div class="stepper" role="group" aria-label=${fmt.t("controls.eclipse_group")}>
        ${this._iconButton(fmt.t("controls.previous_eclipse"), "mdi:chevron-left", () => this._jumpEclipse(-1))}
        <span class="stepper-label" aria-hidden="true">${fmt.t("controls.eclipse")}</span>
        ${this._iconButton(fmt.t("controls.next_eclipse"), "mdi:chevron-right", () => this._jumpEclipse(1))}
      </div>
    `;
  }

  /** Time controls: a transport strip around one play button, and a quieter
   *  line underneath for speed, date and the way back to now. */
  private _renderControls(fmt: CardFormat): TemplateResult {
    const playLabel = fmt.t(this._playing ? "controls.pause" : "controls.play");
    return html`
      <div class="controls">
        <div class="transport" role="group" aria-label=${fmt.t("controls.time_group")}>
          ${this._iconButton(fmt.t("controls.back_month"), "mdi:chevron-double-left", () => this._step(0, -1))}
          ${this._iconButton(fmt.t("controls.back_day"), "mdi:chevron-left", () => this._step(-1, 0))}
          <button
            type="button"
            class=${classMap({ play: true, active: this._playing })}
            aria-label=${playLabel}
            title=${playLabel}
            @click=${this._togglePlay}
          >
            <ha-icon icon=${this._playing ? "mdi:pause" : "mdi:play"} aria-hidden="true"></ha-icon>
          </button>
          ${this._iconButton(fmt.t("controls.forward_day"), "mdi:chevron-right", () => this._step(1, 0))}
          ${this._iconButton(fmt.t("controls.forward_month"), "mdi:chevron-double-right", () => this._step(0, 1))}
        </div>
        <div class="timeline">
          <label class="chip">
            <select aria-label=${fmt.t("controls.speed")} title=${fmt.t("controls.speed")} @change=${this._onSpeed}>
              ${SPEEDS.map(
                (s) =>
                  html`<option value=${s.key} ?selected=${s.key === this._speed}>${fmt.speedLabel(s.key)}</option>`,
              )}
            </select>
            <ha-icon class="chevron" icon="mdi:chevron-down" aria-hidden="true"></ha-icon>
          </label>
          <label class="chip">
            <input
              type="date"
              aria-label=${fmt.t("controls.go_to_date")}
              title=${fmt.t("controls.go_to_date")}
              min="1800-01-01"
              max="2200-12-31"
              .value=${fmt.isoDate(this._t)}
              @change=${this._onDateInput}
            />
          </label>
          ${this._config.showEclipses ? this._renderEclipseStepper(fmt) : nothing}
          <button
            type="button"
            class="now"
            title=${fmt.t("controls.now_label")}
            aria-pressed=${this._live ? "true" : "false"}
            @click=${this._goNow}
          >
            <span class="dot" aria-hidden="true"></span>${fmt.t("controls.now")}
          </button>
        </div>
      </div>
    `;
  }
}

// ── Picker registration ──────────────────────────────────────────────────

interface CustomCardEntry {
  type: string;
  name: string;
  description?: string;
  preview?: boolean;
  documentationURL?: string;
}
const registry = window as unknown as { customCards?: CustomCardEntry[] };
registry.customCards ??= [];
if (!registry.customCards.some((c) => c.type === CARD_TAG)) {
  registry.customCards.push({
    type: CARD_TAG,
    name: CARD_NAME,
    description: "The solar system in 3D, with real planet positions for any date.",
    preview: true,
    documentationURL: "https://github.com/rolandzeiner/orrery-card",
  });
}

declare global {
  interface HTMLElementTagNameMap {
    "orrery-card": OrreryCard;
  }
}
