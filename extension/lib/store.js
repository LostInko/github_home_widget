// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 GitHub Home Widgets contributors
//
// Data layer. Fetches from GitHub at most once per refresh interval, keeps the
// result in a cache file, and tells the widgets when something changed.
//
// Why this stays light on battery and free of sync problems:
//  * every section (calendar, repo list, repo details) has its own "fetched at"
//    wall-clock timestamp, so a stale check survives suspend, lock and restarts;
//  * one timer, scheduled for the moment the oldest section goes stale
//    (GLib's seconds timer, so the OS can batch the wake-up);
//  * nothing is fetched while offline; failures back off (5, 10, 20... minutes);
//  * overlapping refreshes are impossible: one runs, at most one more is queued;
//  * results that arrive after the user or extension changed are discarded.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {buildWeeks, parseContributions, pickLatestMerged, summarize, toISODate} from './parse.js';

const CACHE_VERSION = 1;
const USER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const USER_AGENT = 'github-home-widgets (GNOME Shell extension)';
const HTTP_TIMEOUT_S = 20;
const GH_TIMEOUT_S = 30;
const RETRY_BASE_S = 300;
const MIN_DELAY_S = 30;
const FORCE_COOLDOWN_MS = 15000;
const MAX_DETAILS = 12;

class FetchError extends Error {
    constructor(message, kind = 'other') {
        super(message);
        this.kind = kind;
    }
}

function ghError(stderr) {
    const s = String(stderr ?? '').trim();
    if (/auth login|not logged in|HTTP 401|GH_TOKEN|authentication/i.test(s))
        return new FetchError('GitHub CLI is not signed in', 'auth');
    if (/rate limit|HTTP 403|HTTP 429/i.test(s))
        return new FetchError('GitHub rate limit reached', 'rate');
    if (/HTTP 404|Not Found/i.test(s))
        return new FetchError('Not found', 'notfound');
    if (/dial tcp|no such host|lookup|connection|timeout|network|resolve/i.test(s))
        return new FetchError('Network unavailable', 'offline');
    return new FetchError(s.split('\n')[0] || 'GitHub CLI failed', 'other');
}

export class Store {
    constructor(settings) {
        this._settings = settings;
        this._cache = {v: CACHE_VERSION};
        this._listeners = new Set();
        this._cancellable = new Gio.Cancellable();
        this._session = new Soup.Session({timeout: HTTP_TIMEOUT_S, user_agent: USER_AGENT});
        this._cachePath = GLib.build_filenamev([GLib.get_user_cache_dir(), 'github-home-widgets', 'cache.json']);

        this._busy = false;
        this._busyVisible = false;
        this._queued = false;
        this._queuedForce = false;
        this._didWork = false;
        this._failures = 0;
        this._lastError = null;
        this._noUser = false;
        this._lastForced = 0;
        this._calMemo = null;
        this._ghPath = undefined;
        this._ghBroken = false;
        this._ghLoginTried = false;
        this._timer = 0;
        this._wakeTimer = 0;
        this._sigIds = [];
        this._netId = 0;
        this._sleepId = 0;
        this._monitor = null;
        this._destroyed = false;
    }

    // ---- public API -------------------------------------------------------

    async init() {
        await this._loadCache();
        this._checkUser();
        const s = this._settings;
        this._sigIds.push(
            s.connect('changed::github-user', () => this._onUserChanged()),
            s.connect('changed::refresh-minutes', () => {
                this._emit();
                this._schedule();
            }),
            s.connect('changed::selected-repo', () => this._onSelectedChanged()),
            s.connect('changed::use-gh', () => {
                this._ghBroken = false;
                this.refresh(true);
            })
        );
    }

    /** Begin scheduled refreshing. Safe to call once after init(). */
    start() {
        if (this._destroyed)
            return;

        this._monitor = Gio.NetworkMonitor.get_default();
        this._netId = this._monitor.connect('network-changed', (_m, available) => {
            if (available && this._failures > 0)
                this._scheduleIn(10);
        });

        // Suspend/resume: the monotonic timer pauses during sleep, so re-check on wake.
        this._sleepId = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1', 'org.freedesktop.login1.Manager', 'PrepareForSleep',
            '/org/freedesktop/login1', null, Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const [suspending] = params.deepUnpack();
                if (!suspending)
                    this._scheduleIn(15);   // give Wi-Fi a moment to come back
            });

        this._schedule(3);
    }

    subscribe(cb) {
        this._listeners.add(cb);
        return () => this._listeners.delete(cb);
    }

    get model() {
        const c = this._cache;
        const selected = this._selectedFull();
        const at = Math.max(c.cal?.at ?? 0, c.repos?.at ?? 0, c.detail?.[selected]?.at ?? 0);
        return {
            user: this._effectiveUser(),
            noUser: this._noUser && !this._effectiveUser(),
            cal: this._calModel(),
            repos: c.repos?.list ?? [],
            selected,
            detail: selected ? c.detail?.[selected] ?? null : null,
            status: {
                loading: this._busy && this._busyVisible,
                error: this._lastError,
                at,
                intervalMin: this._settings.get_int('refresh-minutes'),
            },
        };
    }

    selectRepo(full) {
        if (REPO_RE.test(full))
            this._settings.set_string('selected-repo', full);
    }

    /** Refresh what is stale (or everything with force). Never overlaps itself. */
    async refresh(force = false) {
        if (this._destroyed)
            return;
        if (this._busy) {
            this._queued = true;
            this._queuedForce = this._queuedForce || force;
            return;
        }
        if (force) {
            const now = Date.now();
            if (now - this._lastForced < FORCE_COOLDOWN_MS)
                return;
            this._lastForced = now;
            this._ghBroken = false;
        }

        this._busy = true;
        this._busyVisible = false;
        this._didWork = false;
        const errors = [];

        try {
            let user = this._effectiveUser();
            if (!user)
                user = await this._ghLogin();
            if (!user || !USER_RE.test(user))
                throw new FetchError(user ? 'Invalid GitHub username' : 'No GitHub user set', 'nouser');
            this._noUser = false;

            const wantCal = force || this._stale(this._cache.cal);
            const wantRepos = force || this._stale(this._cache.repos);
            const jobs = [];
            if (wantCal)
                jobs.push(this._guard(errors, () => this._fetchCalendar(user)));
            if (wantRepos)
                jobs.push(this._guard(errors, () => this._fetchRepos(user)));
            if (jobs.length) {
                this._busyVisible = true;
                this._emit();
                await Promise.all(jobs);
            }

            const sel = this._selectedFull();
            if (sel && !this._destroyed && this._effectiveUser() === user &&
                (force || this._stale(this._cache.detail?.[sel]))) {
                this._busyVisible = true;
                this._emit();
                await this._guard(errors, () => this._fetchDetail(sel));
            }
        } catch (e) {
            if (e.kind === 'nouser')
                this._noUser = true;
            errors.push(e instanceof FetchError ? e : new FetchError(e.message ?? String(e)));
        }

        this._busy = false;
        this._busyVisible = false;
        if (this._destroyed)
            return;

        const real = errors.filter(e => e.kind !== 'cancelled');
        const hard = real.filter(e => e.kind !== 'nouser');
        if (hard.length) {
            this._failures++;
            this._lastError = {kind: hard[0].kind, message: hard[0].message};
        } else if (real.length) {
            this._lastError = {kind: real[0].kind, message: real[0].message};
        } else if (!errors.length) {
            this._failures = 0;
            this._lastError = null;
        }

        if (this._didWork)
            await this._saveCache();
        if (this._destroyed)
            return;
        this._emit();

        if (this._queued) {
            const f = this._queuedForce;
            this._queued = false;
            this._queuedForce = false;
            this.refresh(f);
        } else {
            this._schedule();
        }
    }

    destroy() {
        this._destroyed = true;
        this._clearTimers();
        for (const id of this._sigIds)
            this._settings.disconnect(id);
        this._sigIds = [];
        if (this._netId && this._monitor)
            this._monitor.disconnect(this._netId);
        this._netId = 0;
        if (this._sleepId)
            Gio.DBus.system.signal_unsubscribe(this._sleepId);
        this._sleepId = 0;
        this._cancellable.cancel();
        this._session.abort();
        this._listeners.clear();
    }

    // ---- settings reactions ----------------------------------------------

    _onUserChanged() {
        this._checkUser();
        this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();
        this._failures = 0;
        this._lastError = null;
        this._noUser = false;
        this._lastForced = 0;
        this._emit();
        this.refresh(true);
    }

    _onSelectedChanged() {
        this._emit();
        this.refresh(false);   // only fetches the newly selected repo's details
    }

    // ---- helpers ----------------------------------------------------------

    _settingUser() {
        return this._settings.get_string('github-user').trim().replace(/^@/, '');
    }

    _effectiveUser() {
        return this._settingUser() || this._cache.ghLogin || '';
    }

    /** Drop cached data that belongs to a different user. */
    _checkUser() {
        const u = this._settingUser();
        if (this._cache.user !== u) {
            delete this._cache.cal;
            delete this._cache.repos;
            delete this._cache.detail;
            this._cache.user = u;
            this._calMemo = null;
        }
    }

    _selectedFull() {
        const list = this._cache.repos?.list ?? [];
        // Any valid owner/name is allowed, so public repos of other people work too.
        const want = this._settings.get_string('selected-repo').trim();
        if (want && REPO_RE.test(want))
            return want;
        return list[0]?.full ?? '';
    }

    _intervalMs() {
        return this._settings.get_int('refresh-minutes') * 60 * 1000;
    }

    _stale(section) {
        const at = section?.at;
        if (!at)
            return true;
        const age = Date.now() - at;
        return age < -60000 || age >= this._intervalMs() - 5000;   // clock went backwards => refetch
    }

    _calModel() {
        const cal = this._cache.cal;
        if (!cal?.days?.length)
            return null;
        const today = toISODate(new Date());
        if (this._calMemo && this._calMemo.at === cal.at && this._calMemo.today === today)
            return this._calMemo.model;
        const model = {days: cal.days, ...summarize(cal.days, today), ...buildWeeks(cal.days)};
        this._calMemo = {at: cal.at, today, model};
        return model;
    }

    _emit() {
        if (this._destroyed)
            return;
        const model = this.model;
        for (const cb of [...this._listeners]) {
            try {
                cb(model);
            } catch (e) {
                console.error(`github-home-widgets: listener failed: ${e}`);
            }
        }
    }

    async _guard(errors, fn) {
        try {
            await fn();
        } catch (e) {
            errors.push(e instanceof FetchError ? e : new FetchError(e?.message ?? String(e)));
        }
    }

    // ---- scheduling -------------------------------------------------------

    _clearTimers() {
        if (this._timer) {
            GLib.Source.remove(this._timer);
            this._timer = 0;
        }
        if (this._wakeTimer) {
            GLib.Source.remove(this._wakeTimer);
            this._wakeTimer = 0;
        }
    }

    _nextDelaySecs() {
        const intervalS = this._intervalMs() / 1000;
        if (this._noUser)
            return intervalS;
        if (this._failures > 0)
            return Math.min(intervalS, RETRY_BASE_S * 2 ** (this._failures - 1));

        const sel = this._selectedFull();
        const sections = [this._cache.cal, this._cache.repos];
        if (sel)
            sections.push(this._cache.detail?.[sel]);

        let ms = Infinity;
        for (const s of sections) {
            if (!s?.at)
                return MIN_DELAY_S;
            ms = Math.min(ms, s.at + this._intervalMs() - Date.now());
        }
        return Math.max(MIN_DELAY_S, Math.ceil(ms / 1000));
    }

    _schedule(minDelay = MIN_DELAY_S) {
        if (this._destroyed)
            return;
        let secs = this._nextDelaySecs();
        if (secs <= MIN_DELAY_S)
            secs = minDelay;
        this._scheduleIn(secs);
    }

    _scheduleIn(secs) {
        if (this._destroyed)
            return;
        if (this._timer)
            GLib.Source.remove(this._timer);
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, Math.max(1, Math.round(secs)), () => {
            this._timer = 0;
            this.refresh(false);   // checks staleness itself; harmless if not due
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- fetching ---------------------------------------------------------

    async _fetchCalendar(user) {
        const html = await this._httpGet(`https://github.com/users/${encodeURIComponent(user)}/contributions`, 'text/html');
        const days = parseContributions(html);
        if (this._destroyed || this._effectiveUser() !== user)
            return;
        this._cache.cal = {at: Date.now(), days};
        this._calMemo = null;
        this._didWork = true;
        this._emit();
    }

    async _fetchRepos(user) {
        const login = await this._ghLogin();
        const enc = encodeURIComponent(user);
        const publicPath = `users/${enc}/repos?per_page=30&sort=pushed&type=owner`;
        const own = login && login.toLowerCase() === user.toLowerCase();
        const data = await this._api(own ? 'user/repos?per_page=30&sort=pushed&affiliation=owner' : publicPath, publicPath);
        if (!Array.isArray(data))
            throw new FetchError('Unexpected repository list');

        const list = data
            .filter(r => r && !r.fork && !r.archived && !r.disabled && REPO_RE.test(r.full_name ?? ''))
            .slice(0, 20)
            .map(r => ({
                name: r.name,
                full: r.full_name,
                lang: r.language ?? null,
                priv: !!r.private,
                branch: r.default_branch ?? 'main',
            }));

        if (this._destroyed || this._effectiveUser() !== user)
            return;
        this._cache.repos = {at: Date.now(), list};
        this._didWork = true;
        this._emit();
    }

    async _fetchDetail(full) {
        if (!REPO_RE.test(full))
            return;
        const [prs, langs] = await Promise.all([
            this._api(`repos/${full}/pulls?state=closed&sort=updated&direction=desc&per_page=20`),
            this._api(`repos/${full}/languages`),
        ]);

        let pr = null;
        const merged = pickLatestMerged(prs);
        if (merged) {
            let commits = null;
            try {
                const detail = await this._api(`repos/${full}/pulls/${merged.number}`);
                commits = Number.isInteger(detail?.commits) ? detail.commits : null;
            } catch (e) {
                if (e.kind === 'cancelled')
                    throw e;
            }
            pr = {
                num: merged.number,
                head: String(merged.head?.ref ?? ''),
                base: String(merged.base?.ref ?? ''),
                title: String(merged.title ?? ''),
                mergedAt: merged.merged_at,
                commits,
            };
        }

        if (this._destroyed)
            return;
        const details = this._cache.detail ??= {};
        details[full] = {at: Date.now(), pr, langs: langs && typeof langs === 'object' ? langs : {}};

        const keys = Object.keys(details);
        if (keys.length > MAX_DETAILS) {
            keys.sort((a, b) => details[a].at - details[b].at);
            for (const k of keys.slice(0, keys.length - MAX_DETAILS))
                delete details[k];
        }
        this._didWork = true;
        this._emit();
    }

    // ---- GitHub access ----------------------------------------------------

    _ghBin() {
        if (this._ghPath !== undefined)
            return this._ghPath;
        let found = GLib.find_program_in_path('gh');
        if (!found) {
            for (const p of ['/usr/bin/gh', '/snap/bin/gh', '/usr/local/bin/gh', GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin', 'gh'])]) {
                if (GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE)) {
                    found = p;
                    break;
                }
            }
        }
        this._ghPath = found ?? null;
        return this._ghPath;
    }

    _ghUsable() {
        return this._settings.get_boolean('use-gh') && !this._ghBroken && !!this._ghBin();
    }

    /** Login of the signed-in gh account, cached. null when unavailable. */
    async _ghLogin() {
        if (this._cache.ghLogin)
            return this._cache.ghLogin;
        if (this._ghLoginTried || !this._ghUsable())
            return null;
        this._ghLoginTried = true;
        try {
            const out = (await this._runGh(['api', 'user', '--jq', '.login'])).trim();
            if (USER_RE.test(out)) {
                this._cache.ghLogin = out;
                this._didWork = true;
                return out;
            }
        } catch (e) {
            if (e.kind === 'auth')
                this._ghBroken = true;
        }
        return null;
    }

    async _runGh(args) {
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE});
        launcher.setenv('GH_PROMPT_DISABLED', '1', true);
        launcher.setenv('GH_NO_UPDATE_NOTIFIER', '1', true);
        launcher.setenv('NO_COLOR', '1', true);

        let proc;
        try {
            proc = launcher.spawnv([this._ghBin(), ...args]);
        } catch (e) {
            this._ghPath = null;
            throw new FetchError('Could not run the GitHub CLI');
        }

        const cancelId = this._cancellable.connect(() => proc.force_exit());
        let timedOut = false;
        const timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, GH_TIMEOUT_S, () => {
            timedOut = true;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });

        try {
            const [, stdout, stderr] = await new Promise((resolve, reject) => {
                proc.communicate_utf8_async(null, null, (p, res) => {
                    try {
                        resolve(p.communicate_utf8_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            if (this._cancellable.is_cancelled())
                throw new FetchError('cancelled', 'cancelled');
            if (timedOut)
                throw new FetchError('GitHub CLI timed out', 'offline');
            if (!proc.get_successful())
                throw ghError(stderr);
            return stdout ?? '';
        } finally {
            if (!timedOut)
                GLib.Source.remove(timeout);
            this._cancellable.disconnect(cancelId);
        }
    }

    /** JSON from the GitHub REST API: via gh when usable, else unauthenticated HTTP. */
    async _api(path, publicPath = path) {
        if (this._ghUsable()) {
            try {
                return JSON.parse(await this._runGh(['api', path]));
            } catch (e) {
                if (e.kind === 'cancelled' || e.kind === 'offline' || e.kind === 'rate')
                    throw e;
                if (e.kind === 'auth')
                    this._ghBroken = true;       // fall back to public data
                else if (e instanceof SyntaxError)
                    throw new FetchError('Unexpected response from GitHub');
                else
                    throw e;
            }
        }
        const text = await this._httpGet(`https://api.github.com/${publicPath}`, 'application/vnd.github+json');
        try {
            return JSON.parse(text);
        } catch (e) {
            throw new FetchError('Unexpected response from GitHub');
        }
    }

    async _httpGet(url, accept) {
        if (!Gio.NetworkMonitor.get_default().get_network_available())
            throw new FetchError('Network unavailable', 'offline');

        const msg = Soup.Message.new('GET', url);
        const headers = msg.get_request_headers();
        headers.replace('Accept', accept);
        headers.replace('User-Agent', USER_AGENT);
        if (url.startsWith('https://api.github.com/'))
            headers.replace('X-GitHub-Api-Version', '2022-11-28');

        let bytes;
        try {
            bytes = await new Promise((resolve, reject) => {
                this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable, (s, res) => {
                    try {
                        resolve(s.send_and_read_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw new FetchError('cancelled', 'cancelled');
            throw new FetchError(e.message ?? 'Network error', 'offline');
        }

        const status = msg.get_status();
        const text = new TextDecoder().decode(bytes.get_data() ?? new Uint8Array());
        if (status === 404)
            throw new FetchError('Not found', 'notfound');
        if (status === 429 || (status === 403 && /rate limit/i.test(text)))
            throw new FetchError('GitHub rate limit reached', 'rate');
        if (status >= 400)
            throw new FetchError(`GitHub answered HTTP ${status}`);
        return text;
    }

    // ---- cache file -------------------------------------------------------

    async _loadCache() {
        try {
            const file = Gio.File.new_for_path(this._cachePath);
            const [, contents] = await new Promise((resolve, reject) => {
                file.load_contents_async(null, (f, res) => {
                    try {
                        resolve(f.load_contents_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            const obj = JSON.parse(new TextDecoder().decode(contents));
            if (obj && typeof obj === 'object' && obj.v === CACHE_VERSION)
                this._cache = obj;
        } catch (e) {
            // No cache yet, or unreadable: start fresh.
        }
    }

    async _saveCache() {
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this._cachePath), 0o700);
            const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(this._cache)));
            const file = Gio.File.new_for_path(this._cachePath);
            await new Promise((resolve, reject) => {
                file.replace_contents_bytes_async(bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null, (f, res) => {
                    try {
                        resolve(f.replace_contents_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
        } catch (e) {
            console.error(`github-home-widgets: could not write cache: ${e}`);
        }
    }
}
