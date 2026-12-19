// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 GitHub Home Widgets contributors

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Store} from './lib/store.js';
import {ContextMenu, LAYOUT_SIZE, WIDGETS, WIDGET_ORDER} from './lib/widgets.js';

export default class GithubHomeWidgets extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._store = new Store(this._settings);
        this._widgets = new Map();
        this._connections = [];
        this._selfWrite = false;

        // A layer inside the window group, just above the wallpaper and below every
        // window: widgets sit on the desktop like Android home-screen widgets.
        this._layer = new St.Widget({
            name: 'ghw-layer',
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
        });
        // The layer lives in the window group, stacked just above the wallpaper and any
        // desktop-icon window (Ubuntu's Desktop Icons covers the whole desktop and would
        // otherwise swallow every click), and below all normal windows.
        this._bgGroup = Main.layoutManager._backgroundGroup;
        this._bgGroup.add_child(this._layer);
        this._resizeLayer();
        this._connectStageInput();

        this._menu = new ContextMenu();

        this._syncWidgets();
        this._indicator = null;
        this._indicatorSig = null;
        this._syncIndicator();

        const store = this._store;
        this._unsubscribe = store.subscribe(model => this._push(model));

        
        this._connect(this._settings, 'changed::enabled-widgets', () => this._syncWidgets());
        this._connect(this._settings, 'changed::show-panel-icon', () => this._syncIndicator());
        this._connect(this._settings, 'changed::positions', () => {
            if (!this._selfWrite)
                this._relayout();
        });
        this._connect(this._settings, 'changed::widget-scales', () => {
            for (const w of this._widgets.values())
                w.destroy();
            this._widgets.clear();
            this._syncWidgets();
        });
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            this._resizeLayer();
            this._relayout();
        });
       
        // Hide the widgets the instant the Overview starts, and bring them back only once it is
        // fully closed. No fades: a fade is exactly what made them flash under other windows
        // every time the hot corner was touched.
        this._connect(Main.overview, 'showing', () => this._setLayerShown(false));
        this._connect(Main.overview, 'hidden', () => this._setLayerShown(true));
        if (Main.overview.visible)
            this._layer.hide();

        store.init().then(() => {
            if (this._store !== store)
                return;
            this._push();
            store.start();
        }).catch(e => console.error(`github-home-widgets: ${e}`));
    }

    disable() {
        for (const [obj, id] of this._connections ?? [])
            obj.disconnect(id);
        this._connections = null;

        if (this._stageCaptureId) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
        this._bgGroup = null;

        this._indicator?.destroy();
        this._indicator = null;

        this._unsubscribe?.();
        this._unsubscribe = null;

        this._store?.destroy();
        this._store = null;

        this._menu?.destroy();
        this._menu = null;

        for (const w of this._widgets?.values() ?? [])
            w.cancelDrag();
        this._widgets?.clear();
        this._widgets = null;

        this._layer?.remove_all_transitions();
        this._layer?.destroy();
        this._layer = null;

        this._settings = null;
    }

    // ---- plumbing ---------------------------------------------------------

    _connect(obj, signal, cb) {
        this._connections.push([obj, obj.connect(signal, cb)]);
    }

    _push(model = this._store?.model) {
        if (!model)
            return;
        for (const w of this._widgets.values())
            w.update(model);
        this._rebuildIndicator(model);
    }

    // ---- top bar menu -----------------------------------------------------

    _syncIndicator() {
        const want = this._settings.get_boolean('show-panel-icon');
        if (want && !this._indicator) {
            const button = new PanelMenu.Button(0.5, this.metadata.name, false);
            button.add_child(new St.Icon({
                gicon: Gio.FileIcon.new(Gio.File.new_for_path(GLib.build_filenamev([this.path, 'assets', 'github-mark.svg']))),
                style_class: 'system-status-icon',
            }));
            Main.panel.addToStatusArea(this.uuid, button);
            this._indicator = button;
            this._indicatorSig = null;
            this._rebuildIndicator(this._store.model);
        } else if (!want && this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    // Rebuilt only when the repo list or the selection changes, so it costs nothing otherwise.
    _rebuildIndicator(model) {
        if (!this._indicator)
            return;
        const raw = this._settings.get_string('selected-repo').trim();
        const sig = JSON.stringify([raw, model.repos.map(r => r.full)]);
        if (sig === this._indicatorSig)
            return;
        this._indicatorSig = sig;

        const menu = this._indicator.menu;
        menu.removeAll();
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Repository shown in the analyser'));

        const addChoice = (label, value) => {
            const item = new PopupMenu.PopupMenuItem(label);
            item.setOrnament(raw === value ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            item.connect('activate', () => this._settings.set_string('selected-repo', value));
            menu.addMenuItem(item);
        };

        addChoice('Auto (most recently pushed)', '');
        for (const repo of model.repos)
            addChoice(repo.priv ? `${repo.name}  (private)` : repo.name, repo.full);
        if (raw && !model.repos.some(r => r.full === raw))
            addChoice(raw, raw);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const refresh = new PopupMenu.PopupMenuItem('Refresh now');
        refresh.connect('activate', () => this._store.refresh(true));
        menu.addMenuItem(refresh);
        const prefs = new PopupMenu.PopupMenuItem('Settings…');
        prefs.connect('activate', () => this.openPreferences());
        menu.addMenuItem(prefs);
    }

    _isWindowCovering(x, y) {
        const ws = global.workspace_manager.get_active_workspace();
        for (const win of global.get_window_actors()) {
            const meta = win.meta_window;
            if (!meta || meta.get_workspace() !== ws || meta.minimized || !win.visible)
                continue;
            const type = meta.get_window_type();
            if (type === Meta.WindowType.DESKTOP || type === Meta.WindowType.DOCK)
                continue;
            const wmClass = (meta.get_wm_class() ?? '').toLowerCase();
            if (wmClass.includes('ding') || wmClass.includes('desktopicons') || wmClass.includes('gjs'))
                continue;
            const r = meta.get_frame_rect();
            if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)
                return true;
        }
        return false;
    }

    _widgetAt(x, y) {
        for (const w of [...this._widgets.values()].reverse()) {
            if (!w.actor.visible)
                continue;
            const [wx, wy] = w.actor.get_transformed_position();
            const [ww, wh] = w.actor.get_transformed_size();
            if (x >= wx && x <= wx + ww && y >= wy && y <= wy + wh)
                return w;
        }
        return null;
    }

    _connectStageInput() {
        this._activeDragWidget = null;
        this._stageCaptureId = global.stage.connect('captured-event', (_stage, ev) => {
            if (!this._layer?.visible || Main.overview.visible || this._menu?.actor?.visible)
                return Clutter.EVENT_PROPAGATE;

            const type = ev.type();
            if (this._activeDragWidget) {
                if (type === Clutter.EventType.MOTION)
                    return this._activeDragWidget._onMotion(ev);
                if (type === Clutter.EventType.BUTTON_RELEASE) {
                    const res = this._activeDragWidget._onRelease(ev);
                    this._activeDragWidget = null;
                    return res;
                }
                return Clutter.EVENT_PROPAGATE;
            }

            if (type !== Clutter.EventType.BUTTON_PRESS && type !== Clutter.EventType.SCROLL)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = ev.get_coords();
            if (this._isWindowCovering(x, y))
                return Clutter.EVENT_PROPAGATE;
            console.log(`ghw: type=${type} (${Math.round(x)},${Math.round(y)}) covering=${this._isWindowCovering(x, y)} widget=${this._widgetAt(x, y)?.id ?? 'none'} locked=${this._settings.get_boolean('locked')}`);
            const w = this._widgetAt(x, y);
            if (!w)
                return Clutter.EVENT_PROPAGATE;

            if (type === Clutter.EventType.SCROLL && typeof w._onScroll === 'function')
                return w._onScroll(ev);

            if (type === Clutter.EventType.BUTTON_PRESS) {
                const res = w._onPress(ev);
                if (res === Clutter.EVENT_STOP && ev.get_button() === Clutter.BUTTON_PRIMARY)
                    this._activeDragWidget = w;
                return res;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _resizeLayer() {
        const [w, h] = global.stage.get_size();
        this._layer.set_position(0, 0);
        this._layer.set_size(w, h);
        const panelH = Main.panel?.height ?? 0;
        this._layer.set_clip(0, panelH, w, Math.max(0, h - panelH));
    }
    _setLayerShown(shown) {
        if (!this._layer)
            return;
        this._menu?.close();
        for (const w of this._widgets.values())
            w.cancelDrag();
        this._layer.remove_all_transitions();
        this._layer.opacity = 255;
        this._layer.visible = shown;
    }

    // ---- widgets ----------------------------------------------------------

    _syncWidgets() {
        const wanted = new Set(this._settings.get_strv('enabled-widgets'));

        for (const [id, w] of [...this._widgets]) {
            if (!wanted.has(id)) {
                w.destroy();
                this._widgets.delete(id);
            }
        } 

        const ctx = {
            iconPath: GLib.build_filenamev([this.path, 'assets', 'github-mark.svg']),
            isLocked: () => this._settings.get_boolean('locked'),
            clamp: (x, y, w, h) => this._clamp(x, y, w, h),
            onMoved: (id, x, y) => this._savePosition(id, x, y),
            onMenu: (widget, x, y) => this._openMenu(widget, x, y),
            onRefresh: () => this._store.refresh(true),
            onSelectRepo: full => this._store.selectRepo(full),
        };

        const scales = this._scales();
        for (const id of WIDGET_ORDER) {
            if (!wanted.has(id) || this._widgets.has(id))
                continue;
            const s = Number.isFinite(scales[id]) ? scales[id] : 1.0;
            const w = new WIDGETS[id].cls({...ctx, scale: s});
            this._widgets.set(id, w);
            this._layer.add_child(w.actor);
            this._place(id, w);
            w.update(this._store.model);
        }
    }

    _monitor() {
        return Main.layoutManager.primaryMonitor ?? {x: 0, y: 0, width: 1280, height: 720};
    }

    _clamp(x, y, w, h) {
        const m = this._monitor();
        return [
            Math.round(clamp(x, m.x, Math.max(m.x, m.x + m.width - w))),
            Math.round(clamp(y, m.y, Math.max(m.y, m.y + m.height - h))),
        ];
    }

    _positions() {
        try {
            const obj = JSON.parse(this._settings.get_string('positions'));
            return obj && typeof obj === 'object' ? obj : {};
        } catch (e) {
            return {};
        }
    }
    _scales() {
        try {
            const obj = JSON.parse(this._settings.get_string('widget-scales'));
            return obj && typeof obj === 'object' ? obj : {};
        } catch (e) {
            return {};
        }
    }

    _defaultOrigin() {
        const m = this._monitor();
        const panel = Math.max(Main.panel?.height ?? 0, 32);
        return {
            x: Math.max(16, m.width - LAYOUT_SIZE.width - 28),
            y: panel + 24,
        };
    }

    _place(id, w) {
        const m = this._monitor();
        const saved = this._positions()[id];
        let rx, ry;
        if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
            rx = saved.x;
            ry = saved.y;
        } else {
            const o = this._defaultOrigin();
            rx = o.x + WIDGETS[id].dx;
            ry = o.y + WIDGETS[id].dy;
        }
        const [x, y] = this._clamp(m.x + rx, m.y + ry, w.width, w.height);
        w.actor.set_position(x, y);
    }

    _relayout() {
        if (!this._widgets)
            return;
        for (const [id, w] of this._widgets)
            this._place(id, w);
    }

    _savePosition(id, x, y) {
        const m = this._monitor();
        const all = this._positions();
        all[id] = {x: Math.round(x - m.x), y: Math.round(y - m.y)};
        this._selfWrite = true;
        try {
            this._settings.set_string('positions', JSON.stringify(all));
        } finally {
            this._selfWrite = false;
        }
    }

    // ---- context menu -----------------------------------------------------

    _openMenu(widget, x, y) {
        const model = this._store.model;
        const user = model.user;
        const items = [];

        if (model.status.error && model.status.error.kind !== 'cancelled' && model.status.error.kind !== 'nouser')
            items.push({info: true, label: `Last update failed: ${model.status.error.message}`});

        items.push({label: 'Refresh now', action: () => this._store.refresh(true)});
        if (user) {
            items.push({
                label: 'Open GitHub profile',
                action: () => this._open(`https://github.com/${encodeURIComponent(user)}`),
            });
        }
        if (widget.id === 'analyser' && model.selected) {
            items.push({
                label: 'Open repository',
                action: () => this._open(`https://github.com/${model.selected}`),
            });
        }
        items.push({separator: true});

        const locked = this._settings.get_boolean('locked');
        items.push({
            label: locked ? 'Unlock positions' : 'Lock positions',
            action: () => this._settings.set_boolean('locked', !locked),
        });
        items.push({label: 'Reset layout', action: () => this._settings.set_string('positions', '{}')});
        items.push({
            label: 'Hide this widget',
            action: () => this._settings.set_strv('enabled-widgets',
                this._settings.get_strv('enabled-widgets').filter(id => id !== widget.id)),
        });
        items.push({separator: true});
        items.push({label: 'Settings…', action: () => this.openPreferences()});

        this._menu.open(items, x, y);
    }

    _open(uri) {
        try {
            Gio.AppInfo.launch_default_for_uri(uri, global.create_app_launch_context(0, -1));
        } catch (e) {
            console.error(`github-home-widgets: cannot open ${uri}: ${e}`);
        }
    }
}

function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}
