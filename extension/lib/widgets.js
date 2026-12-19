// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 GitHub Home Widgets contributors
//
// The widget cards. Each one is a draggable glass card drawn with St + Cairo.
// They only repaint when the store reports new data, so they cost nothing
// between refreshes.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import St from 'gi://St';
import Cairo from 'cairo';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {langColor, languageSlices} from './parse.js';

const DRAG_THRESHOLD = 6;
const PAD = 18;

// ---- drawing helpers ------------------------------------------------------

function hex(h, a = 1) {
    const n = parseInt(h.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, a];
}

function setColor(cr, c) {
    cr.setSourceRGBA(c[0], c[1], c[2], c[3]);
}

const LEVELS = [
    [1, 1, 1, 0.07],
    hex('#0e4429'),
    hex('#006d32'),
    hex('#26a641'),
    hex('#39d353'),
];
const GREEN = hex('#3fdc6a');
const MUTED_TEXT = [0.86, 0.9, 0.94, 0.62];

function roundRect(cr, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    cr.newPath();
    cr.moveTo(x + r, y);
    cr.lineTo(x + w - r, y);
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.lineTo(x + w, y + h - r);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.lineTo(x + r, y + h);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.lineTo(x, y + r);
    cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
    cr.closePath();
}

function clamp(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
}

function text(cr, str, x, y, size, align = 'left') {
    cr.selectFontFace('Ubuntu', Cairo.FontSlant.NORMAL, Cairo.FontWeight.NORMAL);
    cr.setFontSize(size);
    setColor(cr, MUTED_TEXT);
    const w = cr.textExtents(str).width;
    const px = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
    cr.moveTo(px, y);
    cr.showText(str);
}

function ellipsize(str, max) {
    return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

function smoothPath(cr, pts, top, bottom) {
    cr.moveTo(pts[0].x, pts[0].y);
    const t = 0.2;
    for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i - 1] ?? pts[i];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[i + 2] ?? p2;
        cr.curveTo(
            p1.x + (p2.x - p0.x) * t, clamp(p1.y + (p2.y - p0.y) * t, top, bottom),
            p2.x - (p3.x - p1.x) * t, clamp(p2.y - (p3.y - p1.y) * t, top, bottom),
            p2.x, p2.y);
    }
}

function glowDot(cr, x, y, r, color) {
    cr.setSourceRGBA(color[0], color[1], color[2], 0.22);
    cr.arc(x, y, r * 2.1, 0, 2 * Math.PI);
    cr.fill();
    setColor(cr, color);
    cr.arc(x, y, r, 0, 2 * Math.PI);
    cr.fill();
}

function paintHeatmap(area, cal) {
    const cr = area.get_context();
    try {
        const [w, h] = area.get_surface_size();
        const columns = cal?.columns ?? Array.from({length: 53}, () => new Array(7).fill({l: 0}));
        const n = Math.max(columns.length, 1);
        const top = 15;
        const pitch = Math.min(w / n, (h - top) / 7);
        const cell = pitch - 1.8;

        for (const lab of cal?.monthLabels ?? [])
            text(cr, lab.text, lab.col * pitch, 10, 9.5);

        for (let c = 0; c < columns.length; c++) {
            for (let r = 0; r < 7; r++) {
                const day = columns[c][r];
                if (!day)
                    continue;
                setColor(cr, LEVELS[day.l] ?? LEVELS[0]);
                roundRect(cr, c * pitch, top + r * pitch, cell, cell, 1.8);
                cr.fill();
            }
        }
    } finally {
        cr.$dispose();
    }
}

function paintSparkline(area, weekly) {
    const cr = area.get_context();
    try {
        const [w, h] = area.get_surface_size();
        const padT = 8, padB = 8, padL = 2, padR = 8;
        const top = padT, bottom = h - padB;

        // faint grid
        cr.setSourceRGBA(1, 1, 1, 0.05);
        cr.setLineWidth(1);
        for (let x = 0; x <= w; x += 18) {
            cr.moveTo(x + 0.5, 0);
            cr.lineTo(x + 0.5, h);
        }
        for (let y = top; y <= bottom + 1; y += 18) {
            cr.moveTo(0, y + 0.5);
            cr.lineTo(w, y + 0.5);
        }
        cr.stroke();

        const data = (weekly ?? []).slice(-52);
        if (data.length < 2)
            return;
        const max = Math.max(1, ...data);
        const step = (w - padL - padR) / (data.length - 1);
        const pts = data.map((v, i) => ({x: padL + i * step, y: bottom - (v / max) * (bottom - top)}));

        // fill under the curve
        smoothPath(cr, pts, top, bottom);
        cr.lineTo(pts[pts.length - 1].x, bottom);
        cr.lineTo(pts[0].x, bottom);
        cr.closePath();
        const grad = new Cairo.LinearGradient(0, top, 0, bottom);
        grad.addColorStopRGBA(0, GREEN[0], GREEN[1], GREEN[2], 0.22);
        grad.addColorStopRGBA(1, GREEN[0], GREEN[1], GREEN[2], 0.0);
        cr.setSource(grad);
        cr.fill();

        // glowing line
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        smoothPath(cr, pts, top, bottom);
        cr.setLineWidth(8);
        cr.setSourceRGBA(GREEN[0], GREEN[1], GREEN[2], 0.10);
        cr.strokePreserve();
        cr.setLineWidth(4);
        cr.setSourceRGBA(GREEN[0], GREEN[1], GREEN[2], 0.22);
        cr.strokePreserve();
        cr.setLineWidth(1.8);
        setColor(cr, GREEN);
        cr.stroke();

        const last = pts[pts.length - 1];
        glowDot(cr, last.x, last.y, 3.6, hex('#4ade80'));
    } finally {
        cr.$dispose();
    }
}

function paintBranch(area, pr) {
    const cr = area.get_context();
    try {
        const [w, h] = area.get_surface_size();
        const yMain = h - 24;
        const yTop = 24;
        const xl = w * 0.07;
        const xe = w * 0.95;

        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);

        // the "main" track
        cr.setSourceRGBA(1, 1, 1, 0.16);
        cr.setLineWidth(3);
        cr.moveTo(4, yMain);
        cr.lineTo(w - 4, yMain);
        cr.stroke();

        const drawGreen = () => {
            cr.setLineWidth(9);
            cr.setSourceRGBA(GREEN[0], GREEN[1], GREEN[2], 0.10);
            cr.strokePreserve();
            cr.setLineWidth(5);
            cr.setSourceRGBA(GREEN[0], GREEN[1], GREEN[2], 0.22);
            cr.strokePreserve();
            cr.setLineWidth(2.4);
            setColor(cr, GREEN);
            cr.stroke();
        };

        if (!pr) {
            cr.moveTo(xl, yMain);
            cr.lineTo(xe, yMain);
            drawGreen();
            glowDot(cr, xl, yMain, 4.2, GREEN);
            glowDot(cr, xe, yMain, 6.5, GREEN);
            text(cr, 'main', xl, h - 6, 11, 'center');
            text(cr, 'No merged pull requests yet', xe + 6, h - 6, 11, 'right');
            return;
        }

        const xr = w * 0.80;          // merge point back on main
        const lc = w * 0.10;          // curve length
        const x1 = xl + lc;
        const x2 = xr - lc;

        cr.moveTo(xl, yMain);
        cr.curveTo(xl + lc / 2, yMain, x1 - lc / 2, yTop, x1, yTop);
        cr.lineTo(x2, yTop);
        cr.curveTo(x2 + lc / 2, yTop, xr - lc / 2, yMain, xr, yMain);
        cr.lineTo(xe, yMain);
        drawGreen();

        glowDot(cr, xl, yMain, 4.2, GREEN);
        glowDot(cr, (x1 + x2) / 2, yTop, 4.2, GREEN);
        glowDot(cr, xr, yMain, 4.2, GREEN);
        glowDot(cr, xe, yMain, 6.5, GREEN);

        text(cr, ellipsize(pr.head || 'branch', 28), (x1 + x2) / 2, yTop - 9, 11, 'center');
        text(cr, ellipsize(pr.base || 'main', 14), xl, h - 6, 11, 'center');
        text(cr, `#${pr.num} merged`, xe + 6, h - 6, 11, 'right');
    } finally {
        cr.$dispose();
    }
}

function paintLangBar(area, slices) {
    const cr = area.get_context();
    try {
        const [w, h] = area.get_surface_size();
        roundRect(cr, 0, 0, w, h, h / 2);
        cr.clip();
        if (!slices.length) {
            cr.setSourceRGBA(1, 1, 1, 0.10);
            cr.rectangle(0, 0, w, h);
            cr.fill();
            return;
        }
        let x = 0;
        for (const s of slices) {
            const sw = (s.pct / 100) * w;
            setColor(cr, hex(s.color));
            cr.rectangle(x, 0, sw + 0.5, h);
            cr.fill();
            x += sw;
        }
    } finally {
        cr.$dispose();
    }
}

// ---- small UI helpers -----------------------------------------------------

function label(textValue, styleClass = '', extra = {}) {
    const l = new St.Label({text: textValue, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER, ...extra});
    l.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return l;
}

function spacer() {
    return new St.Widget({x_expand: true});
}

function dot(color) {
    return new St.Widget({
        style: `background-color: ${color}; border-radius: 4px; width: 8px; height: 8px;`,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

function clockText(ms) {
    return GLib.DateTime.new_from_unix_local(Math.floor(ms / 1000)).format('%H:%M');
}

function statusText(model) {
    if (model.noUser)
        return 'Set GitHub user';
    if (model.status.loading)
        return 'Updating…';
    switch (model.status.error?.kind) {
    case undefined:
    case null:
        return '';
    case 'offline': return 'Offline';
    case 'rate': return 'Rate limited';
    case 'notfound': return 'Not found';
    case 'auth': return 'Sign-in needed';
    case 'cancelled': return '';
    default: return 'Update failed';
    }
}

function intervalWord(min) {
    if (min === 60)
        return 'Hourly';
    if (min % 60 === 0)
        return `Every ${min / 60} h`;
    return `Every ${min} min`;
}

// ---- base card ------------------------------------------------------------
class GlassWidget {
    constructor(id, w, h, extraClass, ctx) {
        const s = ctx.scale ?? 1;
        this.id = id;
        this.scale = s;
        this.width = Math.round(w * s);
        this.height = Math.round(h * s);
        this._ctx = ctx;
        this._press = null;
        this._grab = null;

        this.actor = new St.BoxLayout({
            name: `ghw-${id}`,
            style_class: `ghw-card ${extraClass}`,
            vertical: true,
            reactive: true,
            clip_to_allocation: true,
            width: this.width,
            height: this.height,
        });
        this.actor.connect('button-press-event', (_a, ev) => this._onPress(ev));
        this.actor.connect('motion-event', (_a, ev) => this._onMotion(ev));
        this.actor.connect('button-release-event', (_a, ev) => this._onRelease(ev));
    }

    get innerWidth() {
        return this.width - PAD * 2;
    }

    update(_model) {}

    onTap() {}

    cancelDrag() {
        this._endGrab();
        this._press = null;
    }

    destroy() {
        this._endGrab();
        this.actor.destroy();
    }

    _endGrab() {
        if (this._grab) {
            try {
                this._grab.dismiss();
            } catch (e) {
                // already gone
            }
            this._grab = null;
        }
    }

    _onPress(ev) {
        const button = ev.get_button();
        if (button === Clutter.BUTTON_SECONDARY) {
            const [x, y] = ev.get_coords();
            this._ctx.onMenu(this, x, y);
            return Clutter.EVENT_STOP;
        }
        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        const [x, y] = ev.get_coords();
        this._press = {x, y, ax: this.actor.x, ay: this.actor.y, moved: false};
        return Clutter.EVENT_STOP;
    }
    

    _onMotion(ev) {
        if (!this._press)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = ev.get_coords();
        const dx = x - this._press.x;
        const dy = y - this._press.y;
        if (!this._press.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD)
            this._press.moved = true;
        if (this._press.moved && !this._ctx.isLocked()) {
            const [nx, ny] = this._ctx.clamp(this._press.ax + dx, this._press.ay + dy, this.width, this.height);
            this.actor.set_position(nx, ny);
        }
        return Clutter.EVENT_STOP;
    }

    _onRelease(ev) {
        if (!this._press || ev.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const {moved} = this._press;
        this._press = null;
        this._endGrab();
        if (!moved)
            this.onTap();
        else if (!this._ctx.isLocked())
            this._ctx.onMoved(this.id, this.actor.x, this.actor.y);
        return Clutter.EVENT_STOP;
    }
}

function header(iconPath, ...children) {
    const row = new St.BoxLayout({style_class: 'ghw-header', x_expand: true});
    if (iconPath) {
        row.add_child(new St.Icon({
            gicon: Gio.FileIcon.new(Gio.File.new_for_path(iconPath)),
            icon_size: 22,
            y_align: Clutter.ActorAlign.CENTER,
        }));
    }
    for (const c of children)
        row.add_child(c);
    return row;
}

// ---- contribution calendar ------------------------------------------------

export class CalendarWidget extends GlassWidget {
    constructor(ctx) {
        super('calendar', 470, 190, 'ghw-calendar', ctx);
        this._title = label('GitHub', 'ghw-title');
        this._status = label('', 'ghw-status');
        this.actor.add_child(header(ctx.iconPath, this._title, spacer(), this._status));

        const heatH = Math.ceil(15 + 7 * (this.innerWidth / 53)) + 2;   // exact height the grid needs
        this._heat = new St.DrawingArea({
            width: this.innerWidth,
            height: heatH,
            style: 'margin-top: 8px;',
        });
        // Header, footer and padding don't grow with the scale (only the grid does),
        // so the card height is that fixed part (110px) plus the grid height.
        this.height = 110 + heatH;
        this.actor.set_height(this.height);
        this._cal = null;

        this._heat.connect('repaint', () => paintHeatmap(this._heat, this._cal));
        this.actor.add_child(this._heat);                       // <-- this line was missing
        this.actor.add_child(new St.Widget({y_expand: true}));  

        this._total = label('–', 'ghw-stat-val');
        this._longest = label('–', 'ghw-stat-val');
        const footer = new St.BoxLayout({style_class: 'ghw-footer', x_expand: true});
        const a = new St.BoxLayout({vertical: true, style_class: 'ghw-stat', x_expand: true});
        a.add_child(label('Contributions (last year)', 'ghw-stat-cap'));
        a.add_child(this._total);
        const b = new St.BoxLayout({vertical: true, style_class: 'ghw-stat ghw-stat-right', x_expand: true});
        b.add_child(label('Longest streak', 'ghw-stat-cap'));
        b.add_child(this._longest);
        footer.add_child(a);
        footer.add_child(b);
        this.actor.add_child(footer);


    }

    update(model) {
        this._title.text = model.user ? `GitHub · ${model.user}` : 'GitHub';
        this._status.text = statusText(model);
        this._cal = model.cal;
        this._total.text = model.cal ? String(model.cal.total) : '–';
        this._longest.text = model.cal ? `${model.cal.longest} day${model.cal.longest === 1 ? '' : 's'}` : '–';
        this._heat.queue_repaint();
    }
}

// ---- 52-week sparkline ----------------------------------------------------

export class SparklineWidget extends GlassWidget {
    constructor(ctx) {
        super('sparkline', 220, 105, 'ghw-spark', ctx);
        this.actor.add_child(header(null, label('Contributions', 'ghw-title-sm'), spacer(), label('52 weeks', 'ghw-status')));
        this._weekly = [];
        const s = ctx.scale ?? 1;
        this._area = new St.DrawingArea({
            width: Math.round((220 - 28) * s),
            height: Math.round((105 - 56) * s),
            style: 'margin-top: 6px;',
        }); 
        this._area.connect('repaint', () => paintSparkline(this._area, this._weekly));
        this.actor.add_child(this._area);
    }

    update(model) {
        this._weekly = model.cal?.weekly ?? [];
        this._area.queue_repaint();
    }
}


// ---- repo list ------------------------------------------------------------

export class ReposWidget extends GlassWidget {
    constructor(ctx) {
        super('repos', 220, 118, 'ghw-repos', ctx);
        this._rows = new St.BoxLayout({vertical: true, x_expand: true, y_expand: true});
        this.actor.add_child(this._rows);
        this._model = null;
        this._offset = 0;
        this.actor.connect('scroll-event', (_a, ev) => this._onScroll(ev));
    }

    _onScroll(ev) {
        const list = this._model?.repos ?? [];
        let dir = 0;
        const d = ev.get_scroll_direction();
        if (d === Clutter.ScrollDirection.UP)
            dir = -1;
        else if (d === Clutter.ScrollDirection.DOWN)
            dir = 1;
        else if (d === Clutter.ScrollDirection.SMOOTH)
            dir = Math.sign(ev.get_scroll_delta()[1]);
        if (!dir || list.length <= 3)
            return Clutter.EVENT_PROPAGATE;
        this._offset = clamp(this._offset + dir, 0, list.length - 3);
        this._render();
        return Clutter.EVENT_STOP;
    }

    update(model) {
        this._model = model;
        this._render();
    }

    _render() {
        this._rows.destroy_all_children();
        const model = this._model;
        if (!model)
            return;
        const list = model.repos;
        if (!list.length) {
            this._rows.add_child(label(model.noUser ? 'Set your GitHub user in settings' : model.status.loading ? 'Loading repositories…' : 'No repositories', 'ghw-muted ghw-empty'));
            return;
        }
        this._offset = clamp(this._offset, 0, Math.max(0, list.length - 3));
        for (const repo of list.slice(this._offset, this._offset + 3)) {
            const row = new St.BoxLayout({
                style_class: `ghw-repo-row${repo.full === model.selected ? ' selected' : ''}`,
                reactive: true,
                track_hover: true,
                x_expand: true,
            });
            row.add_child(dot(langColor(repo.lang)));
            row.add_child(label(repo.name, 'ghw-repo-name', {x_expand: true}));
            row.add_child(label(repo.lang ?? '', 'ghw-repo-lang'));
            // Press is swallowed so the card does not start dragging; selection happens on release.
            row.connect('button-press-event', (_r, ev) =>
                ev.get_button() === Clutter.BUTTON_PRIMARY ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE);
            row.connect('button-release-event', (_r, ev) => {
                if (ev.get_button() !== Clutter.BUTTON_PRIMARY)
                    return Clutter.EVENT_PROPAGATE;
                this._ctx.onSelectRepo(repo.full);
                return Clutter.EVENT_STOP;
            });
            this._rows.add_child(row);
        }
    }
}

// ---- repo analyser --------------------------------------------------------

export class AnalyserWidget extends GlassWidget {
    constructor(ctx) {
        super('analyser', 470, 168, 'ghw-analyser', ctx);
        this._name = label('Repository', 'ghw-title', {style: 'max-width: 170px;'});
        this._sub = label('', 'ghw-muted ghw-sub', {x_expand: true});
        this._badge = label('', 'ghw-badge');
        this.actor.add_child(header(ctx.iconPath, this._name, this._sub, this._badge));

        this._pr = null;
        const s = ctx.scale ?? 1;
        this._graph = new St.DrawingArea({
            width: this.innerWidth,
            height: Math.round(74 * s),
            style: 'margin-top: 4px;',
        });
        this._graph.connect('repaint', () => paintBranch(this._graph, this._pr));
        this.actor.add_child(this._graph);

        this._slices = [];
        this._bar = new St.DrawingArea({width: this.innerWidth, height: 6, style: 'margin-top: 6px;'});
        this._bar.connect('repaint', () => paintLangBar(this._bar, this._slices));
        this.actor.add_child(this._bar);

        this._legend = new St.BoxLayout({style_class: 'ghw-legend', x_expand: true});
        this.actor.add_child(this._legend);
    }

    update(model) {
        const repo = model.repos.find(r => r.full === model.selected) ??
            (model.selected ? {name: model.selected.split('/')[1], full: model.selected, branch: null} : null);
        const detail = model.detail;
        const pr = detail?.pr ?? null;

        this._name.text = repo ? repo.name : model.noUser ? 'No GitHub user' : 'Repository';
        const bits = [];
        if (model.user)
            bits.push(model.user);
        if (pr?.base || repo?.branch)
            bits.push(pr?.base || repo.branch);
        if (pr?.commits)
            bits.push(`${pr.commits} commit${pr.commits === 1 ? '' : 's'}`);
        this._sub.text = repo ? bits.join(' · ') : (model.noUser ? 'Open the widget menu → Settings' : '');

        const status = statusText(model);
        if (pr) {
            this._badge.text = 'Merged';
            this._badge.style_class = 'ghw-badge';
        } else if (detail || !repo) {
            this._badge.text = status || (repo ? 'No PRs' : '');
            this._badge.style_class = 'ghw-badge ghw-badge-muted';
        } else {
            this._badge.text = status || 'Loading…';
            this._badge.style_class = 'ghw-badge ghw-badge-muted';
        }
        this._badge.visible = this._badge.text !== '';

        this._pr = detail ? pr : null;
        this._slices = languageSlices(detail?.langs);
        this._graph.queue_repaint();
        this._bar.queue_repaint();

        this._legend.destroy_all_children();
        for (const s of this._slices) {
            const item = new St.BoxLayout({style_class: 'ghw-legend-item'});
            item.add_child(dot(s.color));
            item.add_child(label(`${s.name} ${s.pct.toFixed(1)}%`, 'ghw-legend-text'));
            this._legend.add_child(item);
        }
    }
}

// ---- refresh tile ---------------------------------------------------------

export class TileWidget extends GlassWidget {
    constructor(ctx) {
        super('refresh', 220, 123, 'ghw-tile', ctx);
        this.actor.add_child(new St.Icon({
            icon_name: 'view-refresh-symbolic',
            icon_size: 26,
            style_class: 'ghw-tile-icon',
            x_align: Clutter.ActorAlign.START,
        }));
        this.actor.add_child(new St.Widget({y_expand: true}));
        this._big = label('Hourly', 'ghw-tile-big');
        this._small = label('refresh', 'ghw-tile-small');
        this.actor.add_child(this._big);
        this.actor.add_child(this._small);
    }

    onTap() {
        this._ctx.onRefresh();
    }

    update(model) {
        this._big.text = intervalWord(model.status.intervalMin);
        if (model.status.loading)
            this._small.text = 'Updating…';
        else if (model.noUser)
            this._small.text = 'Set GitHub user';
        else if (model.status.error && model.status.error.kind !== 'cancelled')
            this._small.text = `${statusText(model)} · tap to retry`;
        else if (model.status.at)
            this._small.text = `refresh · updated ${clockText(model.status.at)}`;
        else
            this._small.text = 'refresh';
    }
}

export const WIDGETS = {
    calendar: {cls: CalendarWidget, title: 'Contribution calendar', dx: 0, dy: 0},
    analyser: {cls: AnalyserWidget, title: 'Repo analyser', dx: 0, dy: 202},
    sparkline: {cls: SparklineWidget, title: 'Activity sparkline', dx: 482, dy: 0},
    repos: {cls: ReposWidget, title: 'Repository list', dx: 482, dy: 117},
    refresh: {cls: TileWidget, title: 'Refresh tile', dx: 482, dy: 247},
};
export const WIDGET_ORDER = ['calendar', 'analyser', 'sparkline', 'repos', 'refresh'];
export const LAYOUT_SIZE = {width: 702, height: 370};

// ---- right-click menu -----------------------------------------------------

export class ContextMenu {
    constructor() {
        this.actor = new St.BoxLayout({style_class: 'ghw-menu', vertical: true, reactive: true, visible: false});
        Main.uiGroup.add_child(this.actor);
        this._capture = 0;
    }

    open(items, x, y) {
        this.close();
        this.actor.destroy_all_children();
        for (const item of items) {
            if (item.separator) {
                this.actor.add_child(new St.Widget({style_class: 'ghw-menu-sep'}));
                continue;
            }
            if (item.info) {
                this.actor.add_child(new St.Label({text: item.label, style_class: 'ghw-menu-info'}));
                continue;
            }
            const btn = new St.Button({style_class: 'ghw-menu-item', can_focus: true, reactive: true, x_expand: true});
            btn.set_child(new St.Label({text: item.label, x_align: Clutter.ActorAlign.START, x_expand: true}));
            btn.connect('clicked', () => {
                this.close();
                item.action();
            });
            this.actor.add_child(btn);
        }

        this.actor.show();
        const mon = Main.layoutManager.findMonitorForActor?.(this.actor) ?? Main.layoutManager.primaryMonitor;
        const [, , natW, natH] = this.actor.get_preferred_size();
        this.actor.set_position(
            clamp(Math.round(x), mon.x + 8, mon.x + mon.width - natW - 8),
            clamp(Math.round(y), mon.y + 8, mon.y + mon.height - natH - 8));

        this._capture = global.stage.connect('captured-event', (_s, ev) => {
            const type = ev.type();
            if (type === Clutter.EventType.KEY_PRESS && ev.get_key_symbol() === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN) {
                const src = ev.get_source();
                if (!src || !this.actor.contains(src)) {
                    this.close();
                    return Clutter.EVENT_STOP;
                }
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    close() {
        if (this._capture) {
            global.stage.disconnect(this._capture);
            this._capture = 0;
        }
        this.actor.hide();
    }

    destroy() {
        this.close();
        this.actor.destroy();
    }
}
