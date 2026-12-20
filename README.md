# GitHub Home Widgets

Glass-style GitHub widgets that live on your GNOME desktop, like home-screen widgets on a phone. They sit on the wallpaper, below your windows, and are not windows themselves.

![GitHub Home Widgets on the desktop](assets/screen1.png)

----------------------------------------------------------------------------------------

## Widgets

A closer look to all the widgets!

![With all Widgets](assets/image1.png)

- **Contribution calendar**: your last year of contributions, the total and your longest streak.
- **Repo analyser**: the latest merged pull request of a repository and its language breakdown.
- **Activity sparkline**: 52 weeks of contributions as a small graph.
- **Repository list**: your repositories; pick which one the analyser shows.
- **Refresh tile**: shows the refresh interval; tap it to refresh now.

A GitHub icon in the top bar (optional) lets you switch the analyser's repository and refresh.

## Requirements

- GNOME Shell 46 or newer (see `metadata.json` for the tested versions).
- Optional: the [GitHub CLI](https://cli.github.com/) (`gh`), signed in, to include your private repositories.

## Installation

### From extensions.gnome.org

Search for "GitHub Home Widgets" in the Extension Manager app, or install it from the extensions.gnome.org website.

### From a release

1. Download the `.shell-extension.zip` from the [Releases](https://github.com/LostInko/github-home-widgets/releases) page.
2. Install it and log out and back in:
   ```bash
   gnome-extensions install --force github-home-widgets@*.shell-extension.zip
   gnome-extensions enable <uuid-from-metadata.json>
   ```

### From source

```bash
git clone https://github.com/LostInko/github-home-widgets.git
cd github-home-widgets
gnome-extensions pack . --extra-source=lib --extra-source=assets --force
gnome-extensions install --force *.shell-extension.zip
```

Then log out and back in (on Wayland, GNOME Shell cannot be restarted in place).

## Usage

Open the extension's settings from the Extension Manager (or right-click a widget → Settings).

- **Account**: leave the username empty to use the account signed in to `gh`, or type any GitHub username to show public data.
- **Repo analyser**: choose a repository, or type any public `owner/name`.
- **Updates**: refresh interval, 15 minutes to 24 hours (default 60).
- **Widgets**: choose which widgets are shown, and whether the top bar icon is shown.
- **Position**: widgets are locked by default. Turn off "Lock positions" to drag them, then lock them again. "Reset layout" restores the default places.
- **Widget sizes**: scale each widget from 0.7 to 2.0.

Right-clicking a widget opens a menu with refresh, links to your profile and repository, lock/unlock, reset layout and hide.

## Privacy and network use

- The extension contacts only `github.com` (the public contributions page) and `api.github.com`.
- With "Use the GitHub CLI" on and `gh` installed, it runs `gh api` as a subprocess to read your repositories, including private ones. **Private repository names are then shown on your desktop.** Turn that option off to use public data only.
- No tokens are read or stored by the extension. Authentication is handled entirely by `gh`.
- Fetched data is cached in `~/.cache/github-home-widgets/cache.json`, which contains your username and repository names. Delete it any time.
- Between refreshes the widgets do no network work.

## Troubleshooting

- Nothing appears after installing: log out and back in.
- Look for errors with `journalctl -f -o cat /usr/bin/gnome-shell`.
- "Rate limited": GitHub limits unauthenticated requests. Sign in with `gh`, or raise the refresh interval.
- Reset all settings: `dconf reset -f /org/gnome/shell/extensions/github-home-widgets/`

## Disclaimer

This is an unofficial extension. It is not affiliated with, endorsed by or sponsored by GitHub, Inc. "GitHub" and the GitHub logo are trademarks of GitHub, Inc.

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
