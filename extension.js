// SPDX-License-Identifier: GPL-3.0-or-later
// SPDX-FileCopyrightText: 2026 Gilson Fonseca

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {scaleAtDistance} from './magnification.js';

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
            });
    }

    disable() {
        for (const [object, id] of [
            [Main.overview, this._overviewHiddenId],
            [Main.layoutManager, this._monitorChangedId],
            [Main.extensionManager, this._extensionChangedId],
        ]) {
            if (id) {
                try { object.disconnect(id); } catch (_) {}
            }
        }
        this._overviewHiddenId = this._monitorChangedId = this._extensionChangedId = 0;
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
        for (const {eventActor, iconsActor} of _findDashContainers()) {
            if (!eventActor || this._controllers.some(c => c.eventActor === eventActor)) continue;
            const controller = new DockMagnifier(eventActor, iconsActor, this._settings,
                () => this._scheduleAttach());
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
                results.push({eventActor: actor._box, iconsActor: actor.dash._box});
        }
    }
    if (!results.length && dtd?.state === 1 && dtd.stateObj?.dockManager) {
        const docks = dtd.stateObj.dockManager._allDocks ?? dtd.stateObj.dockManager.docks ?? [];
        for (const dock of docks) {
            if (dock?._box && dock?.dash?._box)
                results.push({eventActor: dock._box, iconsActor: dock.dash._box});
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

class DockMagnifier {
    constructor(eventActor, iconsActor, settings, onDestroyed) {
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
        for (const button of this._iconsActor.get_children()) {
            if (!_alive(button) || !button.visible) continue;
            // Never animate the dock item itself: Magic Lamp and the dock use it
            // for window geometry. Animate only its icon graphic when exposed.
            const graphic = _graphicActor(button);
            if (!_validDimensions(graphic)) continue;
            _watchDestroy(graphic);
            _watchDestroy(button);
            const [x, y] = button.get_position();
            const width = button.get_width();
            const height = button.get_height();
            if (![x, y, width, height].every(Number.isFinite) || width < MIN_ICON_SIZE || height < MIN_ICON_SIZE)
                continue;
            let pivot = [0.5, 0.5];
            try { pivot = graphic.get_pivot_point(); } catch (_) {}
            items.push({button, actor: graphic, x, y, width, height,
                baseWidth: graphic.get_width(), baseHeight: graphic.get_height(),
                originalScaleX: graphic.scale_x, originalScaleY: graphic.scale_y,
                originalPivot: pivot, target: 1});
            previous.delete(graphic);
        }
        for (const [actor, item] of previous) {
            _resetGraphic(actor, item);
            _unwatchDestroy(actor);
            if (!items.some(i => i.button === item.button)) _unwatchDestroy(item.button);
        }
        this._items = items;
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

    _update(stageX, stageY) {
        if (!Number.isFinite(stageX) || !Number.isFinite(stageY) || !_alive(this._iconsActor)) return;
        const [ok, x, y] = this._iconsActor.transform_stage_point(stageX, stageY);
        if (!ok || !Number.isFinite(x) || !Number.isFinite(y)) return;
        const maxScale = _bounded(this._settings.get_double('max-scale'), 1.0, MAX_SCALE_LIMIT, 1.30);
        const radius = _bounded(this._settings.get_double('influence-radius'), 0.5, 4.0, 1.7);
        const duration = _boundedInt(this._settings.get_int('transition-duration'), 0, 1000, 150);
        const curve = Math.max(1, Math.min(4, this._settings.get_int('curve-power')));
        const shouldLogScale = this._settings.get_boolean('debug-logging') &&
            GLib.get_monotonic_time() - this._lastScaleLogTime >= 500000;
        let nearestDistance = Infinity;
        let nearestScale = MIN_SCALE;

        for (const item of this._items) {
            if (!_alive(item.actor) || !_alive(item.button)) continue;
            const cx = item.x + item.width / 2;
            const cy = item.y + item.height / 2;
            // Scale distance by the stable layout allocation, never by the
            // transformed graphic's bounds. Radius is expressed in icon widths.
            const nx = (x - cx) / Math.max(item.width, MIN_ICON_SIZE);
            const ny = (y - cy) / Math.max(item.height, MIN_ICON_SIZE);
            const d = Math.hypot(nx, ny);
            const scale = scaleAtDistance(d, maxScale, radius, curve);
            if (d < nearestDistance) {
                nearestDistance = d;
                nearestScale = scale;
            }
            if (Math.abs(scale - item.target) < 0.003) continue;
            item.target = scale;
            _animateGraphic(item.actor, scale, duration, item);
        }
        if (shouldLogScale) {
            this._lastScaleLogTime = GLib.get_monotonic_time();
            this._log(`pointer local=${Math.round(x)},${Math.round(y)} icons=${this._items.length} nearest-distance=${Number.isFinite(nearestDistance) ? nearestDistance.toFixed(2) : 'none'} target=${nearestScale.toFixed(3)}`);
        }
    }

    _onHoverChanged() {
        if (!_alive(this.eventActor)) return;
        const hovered = this.eventActor.hover;
        this._log(`hover=${hovered}`);
        if (hovered) {
            this._startTracking();
        } else {
            this._stopTracking();
            this._scheduleRestore();
        }
    }

    _startTracking() {
        if (this._trackId) return;
        this._lastPointer = null;
        this._trackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            if (!_alive(this.eventActor) || !this.eventActor.hover) {
                this._trackId = 0;
                this._scheduleRestore();
                return GLib.SOURCE_REMOVE;
            }
            const [x, y] = global.get_pointer();
            if (this._lastPointer?.[0] !== x || this._lastPointer?.[1] !== y) {
                this._lastPointer = [x, y];
                this._logMotionEvent(x, y);
                this._update(x, y);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopTracking() {
        if (!this._trackId) return;
        GLib.source_remove(this._trackId);
        this._trackId = 0;
    }

    _logMotionEvent(x, y) {
        if (!this._settings.get_boolean('debug-logging')) return;
        const now = GLib.get_monotonic_time();
        if (now - this._lastMotionEventLogTime < 500000) return;
        this._lastMotionEventLogTime = now;
        this._log(`pointer stage=${Math.round(x)},${Math.round(y)}`);
    }

    _scheduleRestore() {
        const delay = _boundedInt(this._settings.get_int('restore-duration'), 0, 1000, 150);
        // Restoration is an animation itself. No extra delay/polling source.
        for (const item of this._items) {
            item.target = 1;
            _animateGraphic(item.actor, 1, delay, item);
        }
    }

    _onDestroyed() {
        this._stopTracking();
        this._destroyed = true;
        this._connections = [];
        this._items = [];
        this._onDestroyedCallback();
    }

    _log(message) {
        if (this._settings.get_boolean('debug-logging'))
            log(`[MagnificLauncher] ${message}`);
    }

    detach() {
        this._stopTracking();
        for (const item of this._items) {
            _resetGraphic(item.actor, item);
            _unwatchDestroy(item.actor);
            _unwatchDestroy(item.button);
        }
        _unwatchDestroy(this.eventActor);
        _unwatchDestroy(this._iconsActor);
        for (const [actor, id] of this._connections) {
            if (_alive(actor)) {
                try { actor.disconnect(id); } catch (_) {}
            }
        }
        this._connections = [];
        this._items = [];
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

function _animateGraphic(actor, scale, duration, item = null) {
    if (!_validDimensions(actor)) return;
    const factor = _bounded(scale, MIN_SCALE, MAX_SCALE_LIMIT, MIN_SCALE);
    const targetX = (item?.originalScaleX ?? 1) * factor;
    const targetY = (item?.originalScaleY ?? 1) * factor;
    try {
        actor.set_pivot_point(0.5, 1.0);
        if (Math.abs(actor.scale_x - targetX) < 0.002 && Math.abs(actor.scale_y - targetY) < 0.002)
            return;
        actor.ease({
            scale_x: targetX,
            scale_y: targetY,
            duration: _boundedInt(duration, 0, 1000, 150),
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    } catch (_) {}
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
