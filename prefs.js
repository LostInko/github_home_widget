// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 GitHub Home Widgets contributors

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const WIDGETS = [
    ['calendar', 'Contribution calendar', 'Last year of contributions, total and longest streak'],
    ['analyser', 'Repo analyser', 'Latest merged pull request, languages'],
    ['sparkline', 'Activity sparkline', '52 weeks of contributions'],
    ['repos', 'Repository list', 'Pick which repo the analyser shows'],
    ['refresh', 'Refresh tile', 'Tap to refresh now'],
];

// The extension keeps the repos it found in its cache file; the settings window reads them from there.
function cachedRepos() {
    try {
        const path = GLib.build_filenamev([GLib.get_user_cache_dir(), 'github-home-widgets', 'cache.json']);
        const [, bytes] = GLib.file_get_contents(path);
        const list = JSON.parse(new TextDecoder().decode(bytes))?.repos?.list;
        return Array.isArray(list) ? list.filter(r => REPO_RE.test(r?.full ?? '')) : [];
    } catch {
        return [];
    }
}

function loadScales(settings) {
    try {
        const obj = JSON.parse(settings.get_string('widget-scales'));
        return obj && typeof obj === 'object' ? obj : {};
    } catch {
        return {};
    }
}

export default class GithubHomeWidgetsPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;   // keep alive as long as the window

        const page = new Adw.PreferencesPage({title: 'GitHub Home Widgets', icon_name: 'preferences-system-symbolic'});
        window.add(page);

        // Account
        const account = new Adw.PreferencesGroup({
            title: 'Account',
            description: 'Leave the username empty to use the account signed in to the GitHub CLI (gh).',
        });
        page.add(account);

        const user = new Adw.EntryRow({title: 'GitHub username', show_apply_button: true});
        user.text = settings.get_string('github-user');
        user.connect('apply', () => settings.set_string('github-user', user.text.trim().replace(/^@/, '')));
        account.add(user);

        const useGh = new Adw.SwitchRow({
            title: 'Use the GitHub CLI when available',
            subtitle: 'Includes your private repositories (their names will be visible on the desktop). Without it, only public data is shown.',
        });
        settings.bind('use-gh', useGh, 'active', Gio.SettingsBindFlags.DEFAULT);
        account.add(useGh);

        // Repository for the analyser
        const repoGroup = new Adw.PreferencesGroup({
            title: 'Repo analyser',
            description: 'Choose which repository the analyser widget shows. You can also change it from the top bar menu.',
        });
        page.add(repoGroup);

        const repos = cachedRepos();
        const values = [''];                       // '' = automatic
        const names = ['Auto (most recently pushed)'];
        for (const r of repos) {
            values.push(r.full);
            names.push(r.priv ? `${r.full}  (private)` : r.full);
        }
        const stringList = new Gtk.StringList({strings: names});

        const combo = new Adw.ComboRow({
            title: 'Repository',
            subtitle: repos.length
                ? 'Loaded from the last refresh.'
                : 'Your repositories appear here after the first refresh. Meanwhile, you can type one below.',
            model: stringList,
        });
        let syncing = false;
        const syncCombo = () => {
            const cur = settings.get_string('selected-repo').trim();
            let idx = values.indexOf(cur);
            if (idx < 0) {                          // a repo typed by hand, not in the list
                values.push(cur);
                stringList.append(cur);
                idx = values.length - 1;
            }
            syncing = true;
            combo.selected = idx;
            syncing = false;
        };
        combo.connect('notify::selected', () => {
            if (syncing)
                return;
            settings.set_string('selected-repo', values[combo.selected] ?? '');
        });
        repoGroup.add(combo);

        const manual = new Adw.EntryRow({title: 'Or any public repository (owner/name)', show_apply_button: true});
        manual.connect('apply', () => {
            const value = manual.text.trim();
            if (value === '' || REPO_RE.test(value)) {
                manual.remove_css_class('error');
                settings.set_string('selected-repo', value);
                manual.text = '';
            } else {
                manual.add_css_class('error');
            }
        });
        repoGroup.add(manual);

        const selId = settings.connect('changed::selected-repo', syncCombo);
        window.connect('close-request', () => {
            settings.disconnect(selId);
            return false;
        });
        syncCombo();

        // Updates
        const updates = new Adw.PreferencesGroup({
            title: 'Updates',
            description: 'Between refreshes the widgets use a local cache and do no work, so a longer interval saves battery.',
        });
        page.add(updates);

        const interval = new Adw.SpinRow({
            title: 'Refresh every (minutes)',
            subtitle: 'Default 60, minimum 15.',
            adjustment: new Gtk.Adjustment({lower: 15, upper: 1440, step_increment: 15, page_increment: 60}),
        });
        settings.bind('refresh-minutes', interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        updates.add(interval);

        // Widgets
        const widgets = new Adw.PreferencesGroup({
            title: 'Widgets',
            description: 'Choose which widgets are shown. Right-click a widget on the desktop for more options.',
        });
        page.add(widgets);

        for (const [id, title, subtitle] of WIDGETS) {
            const row = new Adw.SwitchRow({title, subtitle});
            row.active = settings.get_strv('enabled-widgets').includes(id);
            row.connect('notify::active', () => {
                const current = new Set(settings.get_strv('enabled-widgets'));
                if (row.active)
                    current.add(id);
                else
                    current.delete(id);
                settings.set_strv('enabled-widgets', WIDGETS.map(w => w[0]).filter(w => current.has(w)));
            });
            widgets.add(row);
        }

        const panelIcon = new Adw.SwitchRow({
            title: 'Top bar menu',
            subtitle: 'Show a GitHub icon in the top bar to switch repository and refresh.',
        });
        settings.bind('show-panel-icon', panelIcon, 'active', Gio.SettingsBindFlags.DEFAULT);
        widgets.add(panelIcon);

        // Positions
        const layout = new Adw.PreferencesGroup({
            title: 'Position',
            description: 'Widgets are fixed on the desktop. Turn off the lock to drag them with the mouse.',
        });
        page.add(layout);

        const locked = new Adw.SwitchRow({
            title: 'Lock positions',
            subtitle: 'Keep the widgets where they are. Turn off to move them by dragging.',
        });
        settings.bind('locked', locked, 'active', Gio.SettingsBindFlags.DEFAULT);
        layout.add(locked);

        const reset = new Adw.ActionRow({title: 'Reset layout', subtitle: 'Put every widget back in its default place.'});
        const button = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});
        button.connect('clicked', () => settings.set_string('positions', '{}'));
        reset.add_suffix(button);
        layout.add(reset);

        // Per-widget sizes
        const sizeGroup = new Adw.PreferencesGroup({
            title: 'Widget sizes',
            description: 'Adjust the scale of each widget individually (1.0 = default).',
        });
        page.add(sizeGroup);

        const saved = loadScales(settings);
        for (const [id, title] of WIDGETS) {
            const row = new Adw.SpinRow({
                title,
                digits: 1,
                adjustment: new Gtk.Adjustment({
                    lower: 0.7,
                    upper: 2.0,
                    step_increment: 0.1,
                    page_increment: 0.2,
                    value: Number.isFinite(saved[id]) ? saved[id] : 1.0,
                }),
            });
            row.connect('notify::value', () => {
                const all = loadScales(settings);
                all[id] = Math.round(row.value * 10) / 10;
                settings.set_string('widget-scales', JSON.stringify(all));
            });
            sizeGroup.add(row);
        }
    }
}
