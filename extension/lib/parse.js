// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 GitHub Home Widgets contributors
//
// Pure helpers: no GNOME imports, so they can be unit-tested with plain Node.

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const LANG_COLORS = {
    'TypeScript': '#3178c6',
    'JavaScript': '#f1e05a',
    'Python': '#3572a5',
    'CSS': '#8b5cf6',
    'SCSS': '#c6538c',
    'HTML': '#e34c26',
    'Shell': '#89e051',
    'C': '#8a8f98',
    'C++': '#f34b7d',
    'C#': '#2f9e44',
    'Go': '#00add8',
    'Rust': '#dea584',
    'Java': '#b07219',
    'Kotlin': '#a97bff',
    'Swift': '#f05138',
    'Ruby': '#cc342d',
    'PHP': '#4f5d95',
    'Dart': '#00b4ab',
    'Vue': '#41b883',
    'Svelte': '#ff3e00',
    'Lua': '#5c7cfa',
    'Nix': '#7e7eff',
    'Makefile': '#6aa84f',
    'Dockerfile': '#4b8bbe',
    'Jupyter Notebook': '#da5b0b',
    'Other': '#6e7681',
};

// Used only if GitHub changes the page and the tooltips can no longer be read.
const APPROX_COUNT_BY_LEVEL = [0, 2, 5, 9, 14];

export function langColor(name) {
    if (!name)
        return '#6e7681';
    if (LANG_COLORS[name])
        return LANG_COLORS[name];
    let h = 0;
    for (const ch of name)
        h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return hslToHex(h % 360, 55, 60);
}

function hslToHex(h, s, l) {
    s /= 100;
    l /= 100;
    const k = n => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    const hx = x => Math.round(255 * x).toString(16).padStart(2, '0');
    return `#${hx(f(0))}${hx(f(8))}${hx(f(4))}`;
}

/**
 * Reads the HTML fragment served at github.com/users/<name>/contributions.
 * Returns [{d: 'YYYY-MM-DD', c: count, l: level 0-4}] sorted by date.
 * Understands the current <td>+<tool-tip> markup and the older <rect data-count> one.
 */
export function parseContributions(html) {
    if (typeof html !== 'string' || !html.includes('data-date'))
        throw new Error('Contribution calendar not found in the page');

    const tips = new Map();
    for (const m of html.matchAll(/<tool-tip\b[^>]*\sfor="([^"]+)"[^>]*>([\s\S]*?)<\/tool-tip>/g)) {
        const text = m[2].replace(/\s+/g, ' ').trim();
        const mm = /^(No|[\d,]+)\s+contributions?\b/i.exec(text);
        if (mm)
            tips.set(m[1], /^no$/i.test(mm[1]) ? 0 : parseInt(mm[1].replace(/,/g, ''), 10));
    }

    const byDate = new Map();
    for (const m of html.matchAll(/<(?:td|rect)\b[^>]*\sdata-date="(\d{4}-\d{2}-\d{2})"[^>]*>/g)) {
        const tag = m[0];
        const id = /\sid="([^"]+)"/.exec(tag)?.[1];
        const level = Math.min(4, parseInt(/\sdata-level="(\d)"/.exec(tag)?.[1] ?? '0', 10));
        const attrCount = /\sdata-count="(\d+)"/.exec(tag)?.[1];
        let count;
        if (attrCount !== undefined)
            count = parseInt(attrCount, 10);
        else if (id && tips.has(id))
            count = tips.get(id);
        else
            count = APPROX_COUNT_BY_LEVEL[level] ?? 0;
        byDate.set(m[1], {d: m[1], c: count, l: level});
    }

    if (byDate.size === 0)
        throw new Error('No days found in the contribution calendar');

    return [...byDate.values()].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0)).slice(-371);
}

export function toISODate(date) {
    const p = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

export function summarize(days, todayISO) {
    let total = 0;
    let longest = 0;
    let run = 0;
    for (const day of days) {
        total += day.c;
        run = day.c > 0 ? run + 1 : 0;
        if (run > longest)
            longest = run;
    }

    let idx = days.length - 1;
    if (idx >= 0 && days[idx].d === todayISO && days[idx].c === 0)
        idx--;
    let current = 0;
    while (idx >= 0 && days[idx].c > 0) {
        current++;
        idx--;
    }

    const today = days.find(d => d.d === todayISO)?.c ?? 0;
    return {total, longest, current, today};
}

function utcDow(iso) {
    return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

/** Groups days into Sunday-first week columns, with month labels and weekly sums. */
export function buildWeeks(days) {
    const columns = [];
    let col = null;
    for (const day of days) {
        const dow = utcDow(day.d);
        if (!col || dow === 0) {
            col = new Array(7).fill(null);
            columns.push(col);
        }
        col[dow] = day;
    }

    const labels = [];
    let lastMonth = -1;
    columns.forEach((c, i) => {
        const first = c.find(Boolean);
        if (!first)
            return;
        const month = parseInt(first.d.slice(5, 7), 10) - 1;
        if (month !== lastMonth) {
            labels.push({col: i, text: MONTHS[month]});
            lastMonth = month;
        }
    });
    if (labels.length > 1 && labels[1].col - labels[0].col < 3)
        labels.shift();

    const weekly = columns.map(c => c.reduce((sum, d) => sum + (d ? d.c : 0), 0));
    return {columns, monthLabels: labels, weekly};
}

/** [{name, pct, color}] for the largest languages plus an "Other" slice. */
export function languageSlices(bytes, max = 3) {
    const entries = Object.entries(bytes ?? {})
        .filter(([, v]) => typeof v === 'number' && v > 0)
        .sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((s, [, v]) => s + v, 0);
    if (!total)
        return [];
    const slices = entries.slice(0, max).map(([name, v]) => ({
        name, pct: (v / total) * 100, color: langColor(name),
    }));
    const rest = entries.slice(max).reduce((s, [, v]) => s + v, 0);
    if (rest > 0)
        slices.push({name: 'Other', pct: (rest / total) * 100, color: langColor('Other')});
    return slices;
}

/** Newest merged pull request from a "closed" pull request list, or null. */
export function pickLatestMerged(prs) {
    if (!Array.isArray(prs))
        return null;
    const merged = prs.filter(p => p && p.merged_at);
    merged.sort((a, b) => (a.merged_at < b.merged_at ? 1 : a.merged_at > b.merged_at ? -1 : 0));
    return merged[0] ?? null;
}
