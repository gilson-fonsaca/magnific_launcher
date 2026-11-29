// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Gilson Fonseca

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {scaleAtDistance, spreadOffsets, waveTopEdge} from './magnification.js';

const UUIDS = ['ubuntu-dock@ubuntu.com', 'dash-to-dock@micxgx.gmail.com'];
const MIN_SCALE = 1.0;
const MAX_SCALE_LIMIT = 1.6;
const MIN_ICON_SIZE = 8;
const MAX_ICON_SIZE = 512;

// GJS does not throw when a disposed actor is accessed; it only logs a
// critical. Track destruction explicitly so we never touch dead actors.
const _destroyedActors = new WeakSet();
const _watchedActors = new WeakMap();

function _watchDestroy(actor) {
    if (!actor || _watchedActors.has(actor) || _destroyedActors.has(actor)) return;
    try {
        const id = actor.connect('destroy', () => {
            _destroyedActors.add(actor);
            _watchedActors.delete(actor);
        });
        _watchedActors.set(actor, id);
    } catch (_) {}
}

function _unwatchDestroy(actor) {
    const id = _watchedActors.get(actor);
    if (!id) return;
    _watchedActors.delete(actor);
    if (!_destroyedActors.has(actor)) {
        try { actor.disconnect(id); } catch (_) {}
    }
}

export default class MagnificLauncher extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._controllers = [];
        this._attachIdleId = 0;
        this._attachToDocks();

        this._overviewHiddenId = Main.overview.connect('hidden', () => {
            this._scheduleAttach();
        });
        this._monitorChangedId = Main.layoutManager.connect('monitors-changed', () => {
            this._scheduleAttach();
        });
        this._extensionChangedId = Main.extensionManager.connect('extension-state-changed',
            (_manager, extension) => {
                if (UUIDS.includes(extension.uuid))
                    this._scheduleAttach();
                this._connectDockManager();
            });
        // Ubuntu Dock finishes setting up its docks (re-adds them to the chrome
        // and initializes them) on startup-complete. A connection made before
        // that never receives hover changes, so attach again afterwards.
        this._startupCompleteId = Main.layoutManager._startingUp
            ? Main.layoutManager.connect('startup-complete', () => this._scheduleAttach())
            : 0;
        this._dockManager = null;
        this._docksReadyId = 0;
        this._connectDockManager();
    }

    _connectDockManager() {
        // Ubuntu Dock / Dash to Dock keep their DockManager in a module-level
        // variable. Importing the same docking.js URL returns the already
        // loaded module instance, from which DockManager.getDefault() works.
        let ext = null;
        for (const uuid of UUIDS) {
            const candidate = Main.extensionManager?.lookup(uuid);
            if (candidate?.state === 1 && candidate.dir) {
                ext = candidate;
                break;
            }
        }
        if (!ext) {
            this._disconnectDockManager();
            return;
        }
        const uri = ext.dir.get_child('docking.js').get_uri();
        import(uri).then(module => {
            if (!this._settings) return;
            const manager = module?.DockManager?.getDefault?.() ?? null;
            if (!manager || manager === this._dockManager) return;
            this._disconnectDockManager();
            try {
                this._docksReadyId = manager.connect('docks-ready', () => this._scheduleAttach());
                this._dockManager = manager;
            } catch (_) {
                this._docksReadyId = 0;
            }
        }).catch(error => {
            if (this._settings?.get_boolean('debug-logging'))
                log(`[MagnificLauncher] dock manager unavailable: ${error}`);
        });
    }

    _disconnectDockManager() {
        if (this._dockManager && this._docksReadyId) {
            try { this._dockManager.disconnect(this._docksReadyId); } catch (_) {}
        }
        this._dockManager = null;
        this._docksReadyId = 0;
    }

    disable() {
        for (const [object, id] of [
            [Main.overview, this._overviewHiddenId],
            [Main.layoutManager, this._monitorChangedId],
            [Main.extensionManager, this._extensionChangedId],
            [Main.layoutManager, this._startupCompleteId],
        ]) {
            if (id) {
                try { object.disconnect(id); } catch (_) {}
            }
        }
        this._overviewHiddenId = this._monitorChangedId = this._extensionChangedId = 0;
        this._startupCompleteId = 0;
        this._disconnectDockManager();
        if (this._attachIdleId) {
            GLib.source_remove(this._attachIdleId);
            this._attachIdleId = 0;
        }
        this._detachAll();
        this._settings = null;
    }

    _scheduleAttach() {
        if (this._attachIdleId) return;
        this._attachIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._attachIdleId = 0;
            this._detachAll();
            this._attachToDocks();
            return GLib.SOURCE_REMOVE;
        });
    }

    _attachToDocks() {
        for (const {eventActor, iconsActor, dockActor, backgroundActor} of _findDashContainers()) {
            if (!eventActor || this._controllers.some(c => c.eventActor === eventActor)) continue;
            const controller = new DockMagnifier(eventActor, iconsActor, this._settings,
                () => this._scheduleAttach(), {dockActor, backgroundActor});
            if (controller.attach()) this._controllers.push(controller);
        }
    }

    _detachAll() {
        for (const controller of this._controllers) controller.detach();
        this._controllers = [];
    }
}

function _findDashContainers() {
    const results = [];
    const tracked = Main.layoutManager?._trackedActors ?? [];
    const ubuntu = Main.extensionManager?.lookup('ubuntu-dock@ubuntu.com');
    const dtd = Main.extensionManager?.lookup('dash-to-dock@micxgx.gmail.com');
    if (ubuntu?.state === 1 || dtd?.state === 1) {
        for (const {actor} of tracked) {
            if (actor?._box && actor?.dash?._box)
                results.push({eventActor: actor._box, iconsActor: actor.dash._box, ..._overlayTargetsFor(actor)});
        }
    }
    if (!results.length && dtd?.state === 1 && dtd.stateObj?.dockManager) {
        const docks = dtd.stateObj.dockManager._allDocks ?? dtd.stateObj.dockManager.docks ?? [];
        for (const dock of docks) {
            if (dock?._box && dock?.dash?._box)
                results.push({eventActor: dock._box, iconsActor: dock.dash._box, ..._overlayTargetsFor(dock)});
        }
    }
    if (!results.length) {
        const dtp = Main.extensionManager?.lookup('dash-to-panel@jderose9.github.com');
        if (dtp?.state === 1) {
            for (const panel of dtp.stateObj?.taskbarManager?._panels ?? []) {
                const box = panel.taskbar?._box ?? panel.taskbar?.actor;
                if (box) results.push({eventActor: box, iconsActor: box});
            }
        }
    }
    if (!results.length) {
        const box = Main.overview?._overview?._controls?.dash?._box;
        if (box) results.push({eventActor: box, iconsActor: box});
    }
    return results;
}

// Ubuntu Dock clips the dock to its own bounds (the slide container sets a
// clip and `dash` is painted into an offscreen buffer of its exact size), and
// any change to the dock's size is propagated to Desktop Icons (usable area
// margins) and to intellihide. So the dock is never resized: while the effect
// is active, the icons are shown through live clones in an overlay placed just
// below the dock, together with a wave-shaped background drawn there. Only
// bottom docks use the overlay; other positions only scale icons in place.
function _overlayTargetsFor(dock) {
    const none = {dockActor: null, backgroundActor: null};
    try {
        const name = dock.get_style_class_name?.() ?? '';
        if (!name.split(/\s+/).includes('bottom')) return none;
    } catch (_) {
        return none;
    }
    return {dockActor: dock, backgroundActor: dock?.dash?._background ?? null};
}

class DockMagnifier {
    constructor(eventActor, iconsActor, settings, onDestroyed, {dockActor = null, backgroundActor = null} = {}) {
        this._dockActor = dockActor;
        this._backgroundActor = backgroundActor;
        this._overlay = null;
        this._waveArea = null;
        this._waveGeometry = null;
        this._clones = new Map();
        this._hidden = new Map();
        this._lastTick = 0;
        this.eventActor = eventActor;
        this._iconsActor = iconsActor ?? eventActor;
        this._settings = settings;
        this._onDestroyedCallback = onDestroyed;
        this._items = [];
        this._connections = [];
        this._destroyed = false;
        this._lastMotionEventLogTime = 0;
        this._lastScaleLogTime = 0;
        this._trackId = 0;
        this._lastPointer = null;
    }

    attach() {
        if (!_alive(this.eventActor) || !_alive(this._iconsActor)) return false;
        _watchDestroy(this.eventActor);
        _watchDestroy(this._iconsActor);
        for (const actor of [this._dockActor, this._backgroundActor])
            if (_alive(actor)) _watchDestroy(actor);
        // St only maintains `hover` when track_hover is on. Ubuntu Dock sets
        // it; the GNOME dash and Dash to Panel boxes do not.
        this._originalTrackHover = undefined;
        try {
            if (!this.eventActor.track_hover) {
                this._originalTrackHover = false;
                this.eventActor.track_hover = true;
            }
        } catch (_) {}
        this._side = this._dockSide();
        this._refreshItems();
        try {
            this._connect(this.eventActor, 'destroy', () => this._onDestroyed());
            // GNOME Shell 50 does not deliver motion-event signals from Ubuntu
            // Dock's box to us. Its `hover` property (maintained by St through
            // vfuncs, and used by the dock's own autohide) is reliable, so
            // track the pointer per frame only while the dock is hovered.
            this._connect(this.eventActor, 'notify::hover', () => this._onHoverChanged());
            if (this.eventActor.hover) this._startTracking();
            for (const signal of ['child-added', 'child-removed']) {
                try { this._connect(this._iconsActor, signal, () => this._refreshItems()); } catch (_) {}
            }
        } catch (error) {
            logError(error, '[MagnificLauncher] Could not attach to dock');
            this.detach();
            return false;
        }
        this._log('attached to dock actors');
        return true;
    }

    _connect(actor, signal, callback) {
        this._connections.push([actor, actor.connect(signal, callback)]);
    }

    _refreshItems() {
        if (!_alive(this._iconsActor)) return;
        const previous = new Map(this._items.map(item => [item.actor, item]));
        const items = [];
        const previousSpacers = this._spacers ?? [];
        const spacers = [];
        for (const button of this._iconsActor.get_children()) {
            if (!_alive(button) || !button.visible) continue;
            // Never animate the dock item itself: Magic Lamp and the dock use it
            // for window geometry. Animate only its icon graphic when exposed.
            const graphic = _graphicActor(button);
            if (!_validDimensions(graphic)) {
                // Separators have no graphic; they are only moved sideways so
                // the spread icons do not slide under them.
                try {
                    _watchDestroy(button);
                    spacers.push({actor: button, x: button.get_x(), width: button.get_width()});
                } catch (_) {}
                continue;
            }
            _watchDestroy(graphic);
            _watchDestroy(button);
            const [x, y] = button.get_position();
            const width = button.get_width();
            const height = button.get_height();
            if (![x, y, width, height].every(Number.isFinite) || width < MIN_ICON_SIZE || height < MIN_ICON_SIZE)
                continue;
            const known = previous.get(graphic);
            let pivot = [0.5, 0.5];
            try { pivot = graphic.get_pivot_point(); } catch (_) {}
            // Running-window indicators live next to the graphic in the app
            // icon's container; shift that container so they move with it.
            const shiftActor = _shiftActorFor(button, graphic);
            if (shiftActor !== graphic) _watchDestroy(shiftActor);
            // Keep the originals of icons already known: while the effect is
            // active their current scale and pivot are ours, not the dock's.
            items.push({button, actor: graphic, x, y, width, height,
                originalButtonTranslationX: known?.originalButtonTranslationX ?? button.translation_x,
                // Allocation is not affected by our scale, so it is always the
                // dock's current icon size (which the dock may change).
                baseHeight: graphic.get_height(),
                originalScaleX: known?.originalScaleX ?? graphic.scale_x,
                originalScaleY: known?.originalScaleY ?? graphic.scale_y,
                shiftActor,
                originalPivot: known?.originalPivot ?? pivot,
                target: known?.target ?? 1,
                scale: known?.scale ?? 1});
            previous.delete(graphic);
        }
        const showAppsItem = this._showAppsItem(previous);
        if (showAppsItem) {
            items.push(showAppsItem);
            previous.delete(showAppsItem.actor);
        }
        for (const [actor, item] of previous) {
            // Drop the clone and restore opacity before unwatching, so a
            // removed icon is never touched after the dock destroys it.
            if (item.shiftActor && !items.some(i => i.shiftActor === item.shiftActor))
                this._dropClone(item.shiftActor);
            _resetGraphic(actor, item);
            _translateButton(item, 0);
            _unwatchDestroy(actor);
            if (item.shiftActor !== actor && !items.some(i => i.shiftActor === item.shiftActor))
                _unwatchDestroy(item.shiftActor);
            if (!items.some(i => i.button === item.button) && !spacers.some(sp => sp.actor === item.button))
                _unwatchDestroy(item.button);
        }
        items.sort((a, b) => a.x - b.x);
        for (const old of previousSpacers) {
            if (spacers.some(spacer => spacer.actor === old.actor)) continue;
            this._dropClone(old.actor);
            if (!items.some(item => item.button === old.actor)) _unwatchDestroy(old.actor);
        }
        this._spacers = spacers;
        this._items = items;
        // New items start at rest; recompute targets on the next frame even
        // if the pointer has not moved.
        this._lastPointer = null;
        this._log(`cached ${items.length} graphic icons`);
        if (items.length === 0) {
            const sample = this._iconsActor.get_children().slice(0, 4).map(container => {
                const child = container.child ?? null;
                const width = _safeDimension(container, 'get_width');
                const height = _safeDimension(container, 'get_height');
                const childType = child?.constructor?.name ?? 'no-child';
                const iconType = child?.icon?.constructor?.name ?? 'no-icon';
                return `${container.constructor?.name ?? 'actor'} ${width}x${height} child=${childType} icon=${iconType}`;
            }).join('; ');
            if (sample !== this._lastEmptyDiagnostic) {
                this._lastEmptyDiagnostic = sample;
                this._log(`no app icon graphics; direct children=${this._iconsActor.get_n_children?.() ?? 0}; ${sample}`);
            }
        } else {
            this._lastEmptyDiagnostic = null;
        }
    }

    // The "show apps" button lives outside the icon box, at one end of the
    // row. It is animated like any other icon so the wave includes it.
    _showAppsItem(previous = new Map()) {
        const showApps = this._dockActor?.dash?._showAppsIcon ?? null;
        const graphic = showApps?.icon ?? null;
        if (!_alive(showApps) || !showApps.visible || !_validDimensions(graphic)) return null;
        try {
            const known = previous.get(graphic);
            const [x, y] = this._showAppsOffset(showApps);
            let pivot = [0.5, 0.5];
            try { pivot = graphic.get_pivot_point(); } catch (_) {}
            _watchDestroy(showApps);
            _watchDestroy(graphic);
            return {button: showApps, actor: graphic, shiftActor: showApps, isShowApps: true,
                originalButtonTranslationX: known?.originalButtonTranslationX ?? showApps.translation_x,
                x, y, width: showApps.get_width(), height: showApps.get_height(),
                // Allocation is not affected by our scale, so it is always the
                // dock's current icon size (which the dock may change).
                baseHeight: graphic.get_height(),
                originalScaleX: known?.originalScaleX ?? graphic.scale_x,
                originalScaleY: known?.originalScaleY ?? graphic.scale_y,
                originalPivot: known?.originalPivot ?? pivot, target: known?.target ?? 1,
                scale: known?.scale ?? 1};
        } catch (_) {
            return null;
        }
    }

    // Position of the show-apps button in the icon box's coordinates.
    _showAppsOffset(showApps) {
        const [ax, ay] = showApps.get_transformed_position();
        const [bx, by] = this._iconsActor.get_transformed_position();
        if (![ax, ay, bx, by].every(Number.isFinite)) throw new Error('not laid out');
        // Exclude our own translation of the button (used for hit-testing),
        // otherwise its position would feed back into the spread.
        const item = this._items?.find(i => i.button === showApps);
        const own = item ? showApps.translation_x - (item.originalButtonTranslationX ?? 0) : 0;
        return [ax - bx - own, ay - by];
    }

    // Layout positions change after icons are added (they animate in) or
    // resized, without child-added/removed; re-read them every frame.
    _updateItemGeometry() {
        let moved = false;
        for (const item of this._items) {
            if (!_alive(item.button)) continue;
            try {
                let x, y;
                if (item.isShowApps) [x, y] = this._showAppsOffset(item.button);
                else [x, y] = item.button.get_position();
                const width = item.button.get_width();
                const height = item.button.get_height();
                if (![x, y, width, height].every(Number.isFinite)) continue;
                if (_alive(item.actor)) {
                    const baseHeight = item.actor.get_height();
                    if (Number.isFinite(baseHeight) && baseHeight !== item.baseHeight) {
                        item.baseHeight = baseHeight;
                        moved = true;
                    }
                }
                if (x !== item.x || y !== item.y || width !== item.width || height !== item.height) {
                    Object.assign(item, {x, y, width, height});
                    moved = true;
                }
            } catch (_) {}
        }
        for (const spacer of this._spacers ?? []) {
            if (!_alive(spacer.actor)) continue;
            try {
                spacer.x = spacer.actor.get_x();
                spacer.width = spacer.actor.get_width();
            } catch (_) {}
        }
        if (!this._items.some(i => i.isShowApps)) {
            // Not laid out when the items were cached; add it once it is.
            const added = this._showAppsItem();
            if (added) {
                this._items.push(added);
                moved = true;
            }
        }
        if (moved) {
            this._items.sort((a, b) => a.x - b.x);
            this._lastPointer = null;
        }
        return moved;
    }

    _isHorizontal() {
        try {
            const box = this._iconsActor;
            const layout = box.get_layout_manager?.();
            // `orientation` replaces the deprecated `vertical` (GNOME 48+).
            for (const source of [box, layout]) {
                const orientation = source?.orientation;
                if (orientation !== undefined && orientation !== null)
                    return orientation !== Clutter.Orientation.VERTICAL;
            }
            return !layout?.vertical && !box.vertical;
        } catch (_) {
            return true;
        }
    }

    // Screen edge the dock is attached to, so icons grow away from it.
    _dockSide() {
        try {
            const classes = (this._dockActor?.get_style_class_name?.() ?? '').split(/\s+/);
            for (const side of ['bottom', 'top', 'left', 'right'])
                if (classes.includes(side)) return side;
        } catch (_) {}
        return this._isHorizontal() ? 'bottom' : 'left';
    }

    _computeTargets(stageX, stageY) {
        if (!Number.isFinite(stageX) || !Number.isFinite(stageY) || !_alive(this._iconsActor)) return;
        const [ok, x, y] = this._iconsActor.transform_stage_point(stageX, stageY);
        if (!ok || !Number.isFinite(x) || !Number.isFinite(y)) return;
        const maxScale = _bounded(this._settings.get_double('max-scale'), 1.0, MAX_SCALE_LIMIT, 1.30);
        const radius = _bounded(this._settings.get_double('influence-radius'), 0.5, 4.0, 2.5);
        const curve = Math.max(1, Math.min(4, this._settings.get_int('curve-power')));
        const horizontal = this._isHorizontal();
        let nearestDistance = Infinity;
        let nearestScale = MIN_SCALE;

        for (const item of this._items) {
            // Distance along the dock only, in units of the stable layout
            // size of each item (never the transformed graphic's bounds).
            const d = horizontal
                ? Math.abs(x - (item.x + item.width / 2)) / Math.max(item.width, MIN_ICON_SIZE)
                : Math.abs(y - (item.y + item.height / 2)) / Math.max(item.height, MIN_ICON_SIZE);
            item.target = scaleAtDistance(d, maxScale, radius, curve);
            if (d < nearestDistance) {
                nearestDistance = d;
                nearestScale = item.target;
            }
        }
        if (this._settings.get_boolean('debug-logging') &&
            GLib.get_monotonic_time() - this._lastScaleLogTime >= 500000) {
            this._lastScaleLogTime = GLib.get_monotonic_time();
            this._log(`pointer local=${Math.round(x)},${Math.round(y)} icons=${this._items.length} nearest-distance=${Number.isFinite(nearestDistance) ? nearestDistance.toFixed(2) : 'none'} target=${nearestScale.toFixed(3)}`);
        }
    }

    _onHoverChanged() {
        if (!_alive(this.eventActor)) return;
        this._log(`hover=${this.eventActor.hover}`);
        this._startTracking();
    }


    _startTracking() {
        if (this._trackId) return;
        this._lastPointer = null;
        this._lastTick = 0;
        this._trackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (this._tick()) return GLib.SOURCE_CONTINUE;
            this._trackId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopTracking() {
        if (!this._trackId) return;
        GLib.source_remove(this._trackId);
        this._trackId = 0;
    }

    // One frame of the wave: follow the pointer while hovered, ease every icon
    // (scale and spread) toward its target, and
    // stop once everything is back at rest after the pointer left.
    _tick() {
        if (!_alive(this.eventActor) || !_alive(this._iconsActor)) return false;
        const now = GLib.get_monotonic_time();
        const dt = this._lastTick ? Math.min(100, (now - this._lastTick) / 1000) : 16;
        this._lastTick = now;
        const hovered = this.eventActor.hover;
        const geometryMoved = this._updateItemGeometry();
        // The dock slides when it shows/hides; clones follow its position.
        let dockMoved = false;
        try {
            const [dx, dy] = this._iconsActor.get_transformed_position();
            dockMoved = dx !== this._lastDockPosition?.[0] || dy !== this._lastDockPosition?.[1];
            this._lastDockPosition = [dx, dy];
        } catch (_) {}
        let pointerMoved = false;

        if (hovered) {
            const [x, y] = global.get_pointer();
            if (this._lastPointer?.[0] !== x || this._lastPointer?.[1] !== y) {
                pointerMoved = true;
                this._lastPointer = [x, y];
                this._logMotionEvent(x, y);
                this._computeTargets(x, y);
            }
        } else {
            this._lastPointer = null;
            for (const item of this._items) item.target = 1;
        }

        const duration = hovered
            ? _boundedInt(this._settings.get_int('transition-duration'), 0, 1000, 150)
            : _boundedInt(this._settings.get_int('restore-duration'), 0, 1000, 150);
        // Exponential smoothing; reaches ~95% of the target within `duration`.
        const alpha = duration <= 0 ? 1 : 1 - Math.exp(-3 * dt / duration);
        let settled = true;
        for (const item of this._items) {
            item.scale += (item.target - item.scale) * alpha;
            if (Math.abs(item.target - item.scale) < 0.001) item.scale = item.target;
            else settled = false;
        }

        // Nothing changes while the pointer rests and the wave has settled:
        // skip the frame instead of re-placing clones and repainting at 60 Hz.
        // The settling frame itself is still applied; only later ones skip.
        const idle = hovered && settled && !pointerMoved && !geometryMoved && !dockMoved && !!this._overlay;
        if (!(idle && this._idleApplied)) {
            this._applyFrame();
            this._idleApplied = idle;
        }
        if (!hovered && settled) {
            this._resetAll();
            return false;
        }
        return true;
    }





    _overlayMode() {
        return _alive(this._dockActor) && _alive(this._backgroundActor) && this._isHorizontal();
    }

    _applyFrame() {
        const overlay = this._overlayMode() && this._ensureOverlay();
        const spread = spreadOffsets(this._items.map(item => ({
            x: item.x, width: item.width, extra: overlay ? item.width * (item.scale - 1) : 0,
        })), NaN);
        const used = new Set();
        this._items.forEach((item, index) => {
            // Neighbours are pushed apart by the extra width of every icon on
            // their side; the whole row stays centred on the dock.
            const shift = spread.offsets[index];
            item.shift = shift;
            _applyGraphic(item, item.scale, this._side);
            this._applyOverlays(item);
            if (overlay) {
                // Move the (invisible) real button too, so clicks and tooltips
                // land on the icon that is drawn. Translation does not change
                // the dock's allocation, so Desktop Icons/intellihide are
                // unaffected. The clone then sits at the source's position.
                _translateButton(item, shift);
                const placed = this._placeClone(item.shiftActor, 0);
                if (placed) {
                    used.add(item.shiftActor);
                    item.cloneX = placed[0];
                }
            }
        });
        if (!overlay) return;
        for (const spacer of this._spacers ?? []) {
            const shift = spread.offsetAt(spacer.x + spacer.width / 2);
            if (this._placeClone(spacer.actor, shift)) used.add(spacer.actor);
        }
        // Drop clones whose source left the dock.
        for (const source of [...this._clones.keys()]) {
            if (!used.has(source)) this._dropClone(source);
        }
        this._hide(this._backgroundActor);
        this._updateWave(spread.before, spread.after);
    }

    _ensureOverlay() {
        if (this._overlay && _alive(this._overlay)) return true;
        const dock = this._dockActor;
        const parent = dock?.get_parent?.();
        if (!_alive(dock) || !_alive(parent)) return false;
        try {
            // The overlay must have a real size: an unallocated, empty actor
            // has an undefined transformed position and is culled, so nothing
            // placed in it is painted.
            const overlay = new Clutter.Actor({
                name: 'magnific-launcher-overlay',
                reactive: false,
                x: 0,
                y: 0,
                width: Math.max(1, parent.width || global.stage.width),
                height: Math.max(1, parent.height || global.stage.height),
            });
            parent.insert_child_below(overlay, dock);
            _watchDestroy(overlay);
            const area = new St.DrawingArea({reactive: false});
            area.connect('repaint', () => this._paintWave(area));
            overlay.add_child(area);
            _watchDestroy(area);
            this._overlay = overlay;
            this._waveArea = area;
            this._waveSized = false;
            return true;
        } catch (error) {
            this._log(`overlay unavailable: ${error}`);
            return false;
        }
    }

    // Stage position of the overlay's origin, from its parent (always laid
    // out) rather than from the overlay itself, which may not be allocated yet.
    _overlayOrigin() {
        let x = 0;
        let y = 0;
        try {
            const [px, py] = this._overlay.get_parent().get_transformed_position();
            if (Number.isFinite(px)) x += px;
            if (Number.isFinite(py)) y += py;
            x += this._overlay.x || 0;
            y += this._overlay.y || 0;
        } catch (_) {}
        return [x, y];
    }

    // Shows `source` through a live clone at its resting place plus `shift`,
    // hiding the real actor. A clone paints its source with the clone's own
    // opacity, so it stays visible while the source is transparent.
    _placeClone(source, shift) {
        if (!_alive(source) || !_alive(this._overlay)) return null;
        try {
            let clone = this._clones.get(source);
            if (!clone || !_alive(clone)) {
                clone = new Clutter.Clone({source, reactive: false});
                this._overlay.add_child(clone);
                _watchDestroy(clone);
                this._clones.set(source, clone);
            }
            const [sx, sy] = source.get_transformed_position();
            const [ox, oy] = this._overlayOrigin();
            const [width, height] = source.get_size();
            // Sub-pixel x: rounding made clones step by whole pixels.
            const x = sx - ox + shift;
            clone.set_position(x, Math.round(sy - oy));
            clone.set_size(width, height);
            this._hide(source);
            return [x, sy - oy];
        } catch (error) {
            this._log(`clone failed: ${error}`);
            return null;
        }
    }

    _dropClone(source) {
        const clone = this._clones.get(source);
        this._clones.delete(source);
        if (clone && _alive(clone)) {
            _unwatchDestroy(clone);
            try { clone.destroy(); } catch (_) {}
        }
        this._unhide(source);
    }

    _hide(actor) {
        if (!_alive(actor)) return;
        if (!this._hidden.has(actor)) {
            this._hidden.set(actor, actor.opacity);
            _watchDestroy(actor);
        }
        if (actor.opacity !== 0) actor.opacity = 0;
    }

    _unhide(actor) {
        if (!this._hidden.has(actor)) return;
        const opacity = this._hidden.get(actor);
        this._hidden.delete(actor);
        if (_alive(actor)) {
            try { actor.opacity = opacity; } catch (_) {}
        }
    }

    // Computes, outside the paint cycle, everything the wave repaint needs.
    // The repaint handler must not query actors: queries that force a
    // relayout while the drawing area's buffer is mapped crashed GNOME Shell.
    _updateWave(before, after) {
        const area = this._waveArea;
        const background = this._backgroundActor;
        if (!_alive(area) || !_alive(background)) return;
        try {
            const extents = background.get_transformed_extents();
            const [ox, oy] = this._overlayOrigin();
            const bx = extents.origin.x - ox;
            const by = extents.origin.y - oy;
            const bw = extents.size.width;
            const bh = extents.size.height;
            if (!this._waveSized) {
                // Fixed size for the whole activation, large enough for the
                // widest spread and the tallest icon; only moved afterwards.
                const maxScale = _bounded(this._settings.get_double('max-scale'), 1.0, MAX_SCALE_LIMIT, 1.30);
                const radius = _bounded(this._settings.get_double('influence-radius'), 0.5, 4.0, 2.5);
                const maxWidth = Math.max(0, ...this._items.map(item => item.width));
                const maxHeight = Math.max(0, ...this._items.map(item => item.baseHeight * (item.originalScaleY ?? 1)));
                // The whole spread can fall on one side when anchored at an end.
                this._waveMarginX = Math.ceil(maxWidth * (maxScale - 1) * (2 * radius + 1)) + 8;
                this._waveMarginY = Math.ceil(maxHeight * (maxScale - 1)) + 8;
                area.set_size(Math.ceil(bw) + 2 * this._waveMarginX, Math.ceil(bh) + this._waveMarginY);
                this._waveSized = true;
            }
            const ax = Math.round(bx - this._waveMarginX);
            const ay = Math.round(by - this._waveMarginY);
            area.set_position(ax, ay);

            const node = background.get_theme_node();
            const border = Math.max(0, node.get_border_width(St.Side.TOP));
            const inset = border / 2;
            const left = bx - ax - before + inset;
            const right = bx - ax + bw + after - inset;
            const top = by - ay + inset;
            const bottom = by - ay + bh - inset;
            if (right - left < 1 || bottom - top < 1) {
                this._waveGeometry = null;
                return;
            }
            const radius = Math.max(0, Math.min(node.get_border_radius(St.Corner.TOPLEFT),
                (bottom - top) / 2, (right - left) / 2));
            const peaks = [];
            for (const item of this._items) {
                if (item.cloneX === undefined || !_alive(item.actor)) continue;
                // Centre of the icon graphic inside its (cloned) container.
                let gx = 0;
                for (let actor = item.actor; actor && actor !== item.shiftActor; actor = actor.get_parent())
                    gx += actor.get_x();
                peaks.push({
                    x: item.cloneX + gx + item.actor.get_width() / 2 - ax,
                    lift: item.baseHeight * (item.originalScaleY ?? 1) * (item.scale - 1),
                });
            }
            this._waveGeometry = {
                left, right, top, bottom, radius, border, peaks,
                fill: node.get_background_color(),
                stroke: border > 0 ? node.get_border_color(St.Side.TOP) : null,
            };
            area.queue_repaint();
        } catch (error) {
            this._log(`wave geometry failed: ${error}`);
            this._waveGeometry = null;
        }
    }

    _resetAll() {
        this._resetOverlays();
        for (const item of this._items) {
            _translateButton(item, 0);
            item.scale = item.target = 1;
            item.cloneX = undefined;
            item.shift = 0;
            _resetGraphic(item.actor, item);
        }
        for (const source of [...this._clones.keys()]) this._dropClone(source);
        for (const actor of [...this._hidden.keys()]) this._unhide(actor);
        this._lastDockPosition = null;
        this._idleApplied = false;
        if (this._overlay) {
            const overlay = this._overlay;
            this._overlay = null;
            this._waveArea = null;
            this._waveGeometry = null;
            if (_alive(overlay)) {
                _unwatchDestroy(overlay);
                try { overlay.destroy(); } catch (_) {}
            }
        }
    }

    _paintWave(area) {
        const cr = area.get_context();
        try {
            const g = this._waveGeometry;
            if (!g) return;
            const {left, right, top, bottom, radius} = g;
            const edge = waveTopEdge(g.peaks, left, right, top, radius);
            const first = edge[0];
            const last = edge[edge.length - 1];
            cr.newPath();
            if (radius > 0) {
                // Corners follow the edge height, so an icon at either end of
                // the dock lifts its corner instead of being cut by it.
                cr.moveTo(left, bottom - radius);
                cr.lineTo(left, first.y + radius);
                cr.arc(left + radius, first.y + radius, radius, Math.PI, 1.5 * Math.PI);
                for (const point of edge) cr.lineTo(point.x, point.y);
                cr.arc(right - radius, last.y + radius, radius, -0.5 * Math.PI, 0);
                cr.lineTo(right, bottom - radius);
                cr.arc(right - radius, bottom - radius, radius, 0, 0.5 * Math.PI);
                cr.lineTo(left + radius, bottom);
                cr.arc(left + radius, bottom - radius, radius, 0.5 * Math.PI, Math.PI);
            } else {
                cr.moveTo(left, bottom);
                cr.lineTo(left, first.y);
                for (const point of edge) cr.lineTo(point.x, point.y);
                cr.lineTo(right, last.y);
                cr.lineTo(right, bottom);
            }
            cr.closePath();
            cr.setSourceColor(g.fill);
            if (g.stroke) {
                cr.fillPreserve();
                cr.setSourceColor(g.stroke);
                cr.setLineWidth(g.border);
                cr.stroke();
            } else {
                cr.fill();
            }
        } catch (error) {
            this._log(`wave paint failed: ${error}`);
        } finally {
            cr.$dispose();
        }
    }





    // Badges (notification count) and the progress overlay live beside the
    // icon graphic in its container and are created/destroyed by the dock at
    // any time, so they are looked up every frame. The badge follows the point
    // of the icon it is anchored to without growing; the progress overlay is
    // drawn over the icon and scales with it.
    _applyOverlays(item) {
        const overlays = _overlaysFor(item);
        if (!overlays.length) return;
        this._touchedOverlays ??= new Map();
        const graphic = item.actor;
        const factor = _bounded(item.scale, MIN_SCALE, MAX_SCALE_LIMIT, MIN_SCALE);
        try {
            // Pivot of the scaled graphic, in container space.
            const [px, py] = _pivotForSide(this._side);
            const pivotX = graphic.get_x() + graphic.get_width() * px;
            const pivotY = graphic.get_y() + graphic.get_height() * py;
            for (const {actor, kind} of overlays) {
                if (!this._touchedOverlays.has(actor)) {
                    let pivot = [0.5, 0.5];
                    try { pivot = actor.get_pivot_point(); } catch (_) {}
                    this._touchedOverlays.set(actor, {
                        translationX: actor.translation_x, translationY: actor.translation_y,
                        scaleX: actor.scale_x, scaleY: actor.scale_y, pivot,
                    });
                    _watchDestroy(actor);
                }
                const original = this._touchedOverlays.get(actor);
                const width = actor.get_width();
                const height = actor.get_height();
                if (kind === 'scale' && width > 0 && height > 0) {
                    actor.set_pivot_point((pivotX - actor.get_x()) / width, (pivotY - actor.get_y()) / height);
                    actor.set_scale(original.scaleX * factor, original.scaleY * factor);
                } else if (kind === 'badge') {
                    const centreX = actor.get_x() + width / 2;
                    const centreY = actor.get_y() + height / 2;
                    actor.translation_x = original.translationX + (centreX - pivotX) * (factor - 1);
                    actor.translation_y = original.translationY + (centreY - pivotY) * (factor - 1);
                }
            }
        } catch (_) {}
    }

    _resetOverlays() {
        for (const [actor, original] of this._touchedOverlays ?? []) {
            if (_alive(actor)) {
                try {
                    actor.translation_x = original.translationX;
                    actor.translation_y = original.translationY;
                    actor.set_scale(original.scaleX, original.scaleY);
                    actor.set_pivot_point(original.pivot[0], original.pivot[1]);
                } catch (_) {}
            }
            _unwatchDestroy(actor);
        }
        this._touchedOverlays?.clear();
    }


    _logMotionEvent(x, y) {
        if (!this._settings.get_boolean('debug-logging')) return;
        const now = GLib.get_monotonic_time();
        if (now - this._lastMotionEventLogTime < 500000) return;
        this._lastMotionEventLogTime = now;
        this._log(`pointer stage=${Math.round(x)},${Math.round(y)}`);
    }

    _onDestroyed() {
        this._stopTracking();
        this._destroyed = true;
        this._disconnectAll();
        this._items = [];
        this._spacers = [];
        this._resetAll();
        this._onDestroyedCallback();
    }

    _log(message) {
        if (this._settings.get_boolean('debug-logging'))
            log(`[MagnificLauncher] ${message}`);
    }

    detach() {
        this._stopTracking();
        this._resetAll();
        if (this._originalTrackHover !== undefined && _alive(this.eventActor)) {
            try { this.eventActor.track_hover = this._originalTrackHover; } catch (_) {}
        }
        this._originalTrackHover = undefined;
        _unwatchDestroy(this._backgroundActor);
        _unwatchDestroy(this._dockActor);
        for (const item of this._items) {
            _unwatchDestroy(item.actor);
            _unwatchDestroy(item.button);
            if (item.shiftActor !== item.actor) _unwatchDestroy(item.shiftActor);
        }
        for (const spacer of this._spacers ?? []) _unwatchDestroy(spacer.actor);
        this._spacers = [];
        _unwatchDestroy(this.eventActor);
        _unwatchDestroy(this._iconsActor);
        this._disconnectAll();
        this._items = [];
    }

    _disconnectAll() {
        for (const [actor, id] of this._connections) {
            if (_alive(actor)) {
                try { actor.disconnect(id); } catch (_) {}
            }
        }
        this._connections = [];
    }
}

function _graphicActor(button) {
    // Ubuntu Dock wraps each app icon in a DashItemContainer. Its visual child
    // is the app icon; the separator is a plain St.Widget and has no such child.
    let appIcon = button.child ?? null;
    if (!appIcon) {
        try { appIcon = button.get_child?.() ?? null; } catch (_) {}
    }
    appIcon ??= button;

    // GNOME/Ubuntu dock AppIcon implementations expose their St.Icon through
    // one of these properties. Do not fall back to scaling the full button.
    for (const candidate of [appIcon.icon, appIcon._icon, appIcon._iconContainer]) {
        if (_validDimensions(candidate)) return candidate;
    }
    return null;
}

function _validDimensions(actor) {
    if (!_alive(actor)) return false;
    try {
        const width = actor.get_width();
        const height = actor.get_height();
        return Number.isFinite(width) && Number.isFinite(height) &&
            width >= MIN_ICON_SIZE && height >= MIN_ICON_SIZE &&
            width <= MAX_ICON_SIZE && height <= MAX_ICON_SIZE;
    } catch (_) {
        return false;
    }
}

function _alive(actor) {
    return !!actor && !_destroyedActors.has(actor);
}

function _safeDimension(actor, getter) {
    try {
        const value = actor[getter]();
        return Number.isFinite(value) ? Math.round(value) : 'invalid';
    } catch (_) {
        return 'unavailable';
    }
}

function _bounded(value, min, max, fallback) {
    return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function _boundedInt(value, min, max, fallback) {
    return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
}

function _translateButton(item, shift) {
    if (!_alive(item?.button)) return;
    try {
        const value = (item.originalButtonTranslationX ?? 0) + shift;
        if (item.button.translation_x !== value) item.button.translation_x = value;
    } catch (_) {}
}

// Icons grow away from the screen edge the dock is attached to.
function _pivotForSide(side) {
    switch (side) {
    case 'top': return [0.5, 0.0];
    case 'left': return [0.0, 0.5];
    case 'right': return [1.0, 0.5];
    default: return [0.5, 1.0];
    }
}

function _applyGraphic(item, scale, side = 'bottom') {
    const actor = item.actor;
    if (!_alive(actor)) return;
    const factor = _bounded(scale, MIN_SCALE, MAX_SCALE_LIMIT, MIN_SCALE);
    try {
        const [px, py] = _pivotForSide(side);
        actor.set_pivot_point(px, py);
        actor.set_scale((item.originalScaleX ?? 1) * factor, (item.originalScaleY ?? 1) * factor);
    } catch (_) {}
}

function _overlaysFor(item) {
    const appIcon = item.button?.child ?? null;
    const container = item.shiftActor;
    const overlays = [];
    for (const indicator of appIcon?._indicator?._indicators ?? []) {
        for (const [actor, kind] of [[indicator?._notificationBadgeBin, 'badge'],
            [indicator?._progressOverlayArea, 'scale']]) {
            // Only touch overlays that sit in the container moving with the icon.
            if (_alive(actor) && actor.get_parent?.() === container && actor.visible)
                overlays.push({actor, kind});
        }
    }
    return overlays;
}

function _shiftActorFor(button, graphic) {
    const appIcon = button.child ?? button;
    const container = appIcon?._iconContainer;
    if (!_alive(container) || container === graphic) return graphic;
    // Only use the container if it really holds the graphic.
    for (let actor = graphic.get_parent(); actor && actor !== button; actor = actor.get_parent()) {
        if (actor === container) return container;
    }
    return graphic;
}

function _resetGraphic(actor, original = null) {
    if (!_alive(actor)) return;
    try {
        // Remove only this extension's animated properties, retaining unrelated
        // transitions that may belong to the dock or Magic Lamp.
        actor.remove_transition('scale-x');
        actor.remove_transition('scale-y');
        actor.set_scale(original?.originalScaleX ?? 1, original?.originalScaleY ?? 1);
        const pivot = original?.originalPivot;
        actor.set_pivot_point(pivot?.[0] ?? 0.5, pivot?.[1] ?? 0.5);
    } catch (_) {}
}
