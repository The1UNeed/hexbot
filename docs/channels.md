# Channels

Hexbot ships in three channels. All three build from the same `main` branch
and the same code; a channel changes the name, the version suffix, where the
build is published, and who it is for. The model is the one T3 Code uses for
its desktop app (see "Borrowed from T3 Code" at the end).

| | Stable | Nightly | Dev |
| --- | --- | --- | --- |
| Who | Users. Early ones while the version is `0.x` | Testers who want yesterday's fixes | Contributors and agents working on the code |
| App name | `Hexbot [alpha]`, `Hexbot Client [alpha]` until 1.0, then `Hexbot`, `Hexbot Client` | `Hexbot Nightly`, `Hexbot Client Nightly` | `Hexbot (dev)` (packaged) or the source tree |
| Version | `X.Y.Z` or `X.Y.Z-alpha.N`, from `apps/desktop/package.json` | `X.Y.Z-nightly.YYYYMMDD.<run>` | whatever `apps/desktop/package.json` says |
| App id | `app.hexbot.desktop`, `app.hexbot.client` | `app.hexbot.desktop.nightly`, `app.hexbot.client.nightly` | `app.hexbot.desktop.dev`, `app.hexbot.client.dev` |
| Trigger | Push of a `v<version>` tag, or by hand on `main` | 09:00 UTC daily when `main` changed a package, or by hand | You |
| GitHub release | `v<version>`; "latest" for a plain `X.Y.Z`, prerelease otherwise | `v<version>` prerelease, last 14 kept | None |
| Update feed | `latest-*.yml` on `updates.hexbot.app` | `nightly-*.yml` and `nightlies.json` on `updates.hexbot.app` | None |
| Auto-updates | Yes, stable track | Yes, nightly track | No |
| Website | hexbot.app/download once published, Homebrew casks | hexbot.app/download until the first stable release, read from the nightly feed at build time | `README.md`, "Develop" |
| Data directory | `~/.hexbot` | `~/.hexbot` (shared with stable; back it up) | `<checkout>/.hexbot`, never `~/.hexbot` |

Stable and Nightly can be installed side by side because their app ids
differ. They share `~/.hexbot`, so a nightly can migrate state a stable build
cannot read back. Back up the directory before opening a nightly.
They also share one daemon runtime under `~/.hexbot/runtime`, which keeps the
highest source time (`builtAt`) recorded there by any build, on either track.
A daemon service updates only to a strictly newer positive `builtAt`. An app
restarting its own daemon may also move from one canonical release Nightly to a
later one with the same `builtAt`, `X.Y.Z` and target, such as `.58` to `.59`.
Equal `builtAt` does not show that both came from one commit. An earlier app keeps
a later verified selection. Damaged or conflicting recorded identity stops app
selection instead of counting as a new installation.

`hexbot setup --activate` from a verified bundle, which the installer's Headless
Update or repair runs, rewrites damaged metadata and keeps the highest valid
`builtAt` it can still read. Explicit installer selection can choose an older
bundle. The historical floor stays separate from that bundle's manifest;
a packaged tie requires the selected bundle itself to be at the floor.

## Which files belong to which channel

The native daemon under `backend/` and clients under `apps/` are shared.
`backend/python-handoff/` provides the service handoff. Channel behaviour
lives in a small set of files:

| File | Channel | Role |
| --- | --- | --- |
| `.github/workflows/ci.yml` | all | Tests and builds on every pull request and push to `main`; all macOS checks share one job. Publishes nothing. Also called by `release.yml`. Ends with `release-smoke.mjs` |
| `.github/workflows/release.yml` | stable, nightly | One workflow for both channels: `preflight` picks the channel and version, `check` runs CI, `build` makes six packages, `installer` builds terminal and windowed installers, `publish` uploads the feeds and installers, creates the GitHub release, and after a nightly redeploys the site, `finalize` (stable only) commits the website manifest and casks |
| `scripts/desktop/release-version.mjs` | stable, nightly | Channel and version rules: tag must match `package.json`, nightly version format, product names. Tested in `packaging.test.mjs` |
| `scripts/desktop/set-version.mjs` | all | Writes one version into `apps/desktop/package.json`, which Rust reads at build time |
| `scripts/desktop/nightly-changes.mjs` | nightly | Decides whether a scheduled nightly has anything to ship: commits since the last nightly that change a file outside `docs/`, the site, Connect, `scripts/dev/` and the agent guides. Tested in `nightly-changes.test.mjs` |
| `scripts/desktop/dist.mjs` | all | `--channel stable\|nightly\|dev` sets the product name and app id passed to electron-builder |
| `scripts/desktop/make-update-feed.mjs` | stable, nightly | Builds the `updates.hexbot.app` directory tree from a build output: artifacts plus `latest-*.yml` or `nightly-*.yml` |
| `scripts/desktop/make-install-manifest.mjs` | stable, nightly | Reads the update tree and writes `install/<track>.json` for Headless, Client and Full, plus `install/<track>.txt` with terminal installer URLs and SHA-256 checksums |
| `install/<track>.json`, `install/<track>.txt` on the update server | stable, nightly | Current installer manifest and POSIX bootstrap index, rewritten with `no-cache` |
| `install/<version>/` on the update server | stable, nightly | Immutable terminal installer binaries and Hexbot Installer DMG/AppImage files for each target |
| `scripts/desktop/finalize-release.mjs` | stable | Rewrites `apps/site/public/downloads/manifest.json` and both Homebrew casks for a version |
| `scripts/desktop/release-smoke.mjs` | stable, nightly | Runs the scripts above the way `release.yml` does, against synthetic packages. CI runs it on every pull request and push to `main` |
| `scripts/dev/run.mjs` | dev | `pnpm dev`: daemon and web bundle (or Electron) from the checkout with a per-checkout home and ports |
| `.devcontainer/devcontainer.json` | dev | Rust from `rust-toolchain.toml`, Node 26 and locked agent dependencies; Python 3.11 and uv for handoff tests |
| `apps/desktop/electron-builder.yml`, `electron-builder.client.yml` | all | Full and client-only package definitions and their feed URLs; channel flags override `productName` and `appId` |
| `apps/desktop/src/main/updater.ts`, `update-state.ts`, `desktop-state.ts` | stable, nightly | The in-app updater: a check 15 s after launch and every 4 minutes, one action at a time, logged to `<home>/logs/desktop.log`. The track defaults to the one the build came from and can be switched in Settings, Updates |
| `apps/desktop/src/main/remote-update.ts`, `backend/hexbot-core/src/services.rs` | stable, nightly | A daemon updating on a client's request: the app that runs it updates itself, or a service-run daemon verifies `daemon/native/<v>/<target>/manifest.json` and its archive, then restarts |
| `apps/web/src/app/update-pill.tsx`, `stores/updates.ts` | all | The roster pill and the Settings, Updates page: download, restart, and "Update daemon" |
| `apps/site/public/downloads/manifest.json` | stable | Names the downloadable artifacts on hexbot.app; written by `finalize` |
| `scripts/desktop/update-nightly-index.mjs` | nightly | Prepends each nightly to `nightlies.json` on `updates.hexbot.app` (last 30) so hexbot.app can list earlier builds. Tested in `packaging.test.mjs` |
| `apps/site/src/lib/nightly.ts` | nightly | Reads the `nightly-*.yml` feed on `updates.hexbot.app` while the site builds, so the download page can offer the current nightly before the first stable release |
| `apps/site/src/lib/installers.ts` | stable, nightly | Reads `install/stable.json`, or `install/nightly.json` until stable is published, while the site builds, so the download page offers the Hexbot Installer for each computer. Without it the page offers the packages alone |
| `apps/site/public/install.sh` | stable, nightly | The `curl -fsSL https://hexbot.app/install.sh \| sh` bootstrap. Served by the site, so a change ships with the next site deploy, not with a release |
| `packaging/homebrew/*.rb` | stable | Homebrew casks pointing at `updates.hexbot.app`; written by `finalize` |
| `docs/releases/<version>.md` | stable | Release notes; `release.yml` uses this file as the GitHub release body when it exists, otherwise GitHub generates notes |

## Stable

A stable release is a `v<version>` tag on `main`, where `<version>` is
exactly what `apps/desktop/package.json` says (`release.yml` refuses any
other tag). While Hexbot is `0.x`, every version carries a suffix such as
`-alpha.1`, the app is named `Hexbot [alpha]`, and the GitHub release is a
prerelease. The first plain `X.Y.Z` becomes the repository's "latest"
release and drops the suffix from the app name; `productName()` in
`release-version.mjs` encodes that rule, so nobody removes `[alpha]` by hand.

Release steps are in `docs/release.md`. In short: `node
scripts/desktop/set-version.mjs 0.x.y-alpha.N`, write
`docs/releases/0.x.y-alpha.N.md`, commit, then either run the Release
workflow on `main` with channel `stable` (it creates the tag) or push the
`v0.x.y-alpha.N` tag yourself. The workflow does the rest, including the update feed, the website manifest,
and the casks.

## Nightly

`release.yml` runs at 09:00 UTC. If no commit since the last nightly
changes a file that ships, it stops in `preflight`
(`scripts/desktop/nightly-changes.mjs`): commits that touch only `docs/`, the
site, Connect, `scripts/dev/` or the agent guides publish nothing, since they
ship separately or not at all. A run by hand always builds. Otherwise it builds all six packages as
`<base>-nightly.<YYYYMMDD>.<run number>` and publishes a GitHub prerelease
with that tag. `<base>` is the version the nightly leads to: the next patch
after a plain `X.Y.Z` in `package.json`, or the same `X.Y.Z` when
`package.json` already carries a suffix (`0.1.5-alpha.1` builds
`0.1.5-nightly.20260906.42`). SemVer orders `nightly` after `alpha`, so a
nightly always sorts above the stable build it was cut from and the nightly
track never sees a downgrade.

A manual nightly run (`workflow_dispatch`) builds even when nothing changed. Only the
last 14 nightlies are kept on GitHub; the update feed keeps every artifact.

Nightly packages carry the purple icon from
`apps/desktop/build/icon-nightly.icon`, so a nightly install is easy to tell
apart from stable in the Dock.

Nightly macOS packages are code-signed when the Apple signing secrets are
present and ad-hoc signed otherwise. The packages are notarized only when the
Apple secrets are set. Update manifests require the release key.

## Dev

The dev channel is the source tree. `--backend python` is removed.
`pnpm dev` starts the daemon and the web bundle from the checkout with `HEXBOT_HOME=<checkout>/.hexbot` and ports
derived from the checkout path; `pnpm dev --desktop` starts the Electron
app as `Hexbot (dev)` instead (it runs the daemon itself). Its window, app
menus, Dock, and app switcher use this name and the blue icon from the
`apps/desktop/build/icon-dev.icon` bundle. Its data stays in the checkout's
`.hexbot` directory.
On macOS, `scripts/dev/electron-launcher.mjs` creates an ad-hoc signed copy
of Electron under `apps/desktop/.electron-runtime/` with a bundle id unique
to the checkout and edition. The installed Electron dependency stays unchanged.
From Electron 42, macOS shows notifications only from a signed app, so Dev
notifications need this copy: the downloaded `Electron.app` in
`node_modules` does not pass `codesign --verify`, and the OS rejects its
notifications. macOS asks for permission for `Hexbot (dev)` as its window
first opens, and hides its notifications until you choose Allow.
See `README.md`, "Develop", and
`scripts/dev/run.mjs`. Or open the repository in the dev container.

A packaged dev build (`node scripts/desktop/dist.mjs --mac` without
`--channel`) is named `Hexbot (dev)` and uses its own app id so it never
collides with an installed stable or nightly build. Both editions use the Dev
icon; the client-only app is named
`Hexbot Client (dev)`. Dev builds do not check for updates, including packaged
builds. `HEXBOT_CHANNEL` is set at build time by `dist.mjs`.

## The update server

`updates.hexbot.app` is a Cloudflare R2 bucket behind a custom domain. The
desktop app's electron-updater uses the generic provider against it, so
updates do not depend on the GitHub repository being public and no code runs
on the server. `release.yml` uploads this tree on every stable and nightly
release:

```
full/mac/arm64/latest-mac.yml       stable feed  (electron-updater channel "latest")
full/mac/arm64/nightly-mac.yml      nightly feed
full/mac/arm64/Hexbot-<v>-mac-arm64.zip|.dmg
full/mac/x64/...
full/linux/x64/latest-linux.yml, nightly-linux.yml, Hexbot-<v>-linux-x64.AppImage|.deb
client/...                          the same for HexbotClient-*
daemon/native/<v>/<target>/manifest.json   native archive url/path, version, target and SHA-256
daemon/native/<v>/<target>/manifest.json.sig   immutable release signatures
daemon/native/<v>/<target>/hexbot-native-<v>-<target>.tar.gz
daemon/hexbot-src-<v>.tar.gz               handoff for existing Python services
install/stable.json, install/nightly.json   install options, URLs, sizes and checksums
install/stable.txt, install/nightly.txt     <target> <sha256> <url> for the CLI installer only
install/<v>/<track>.json.sig               immutable install manifest signatures
install/<v>/hexbot-install-<v>-<target>     terminal installer, one per native target
install/<v>/HexbotInstaller-<v>-mac-arm64.dmg|mac-x64.dmg|linux-x86_64.AppImage
```

Versioned artifacts and `.sig` files are immutable; the `.yml` files and
`install/<track>.json` and `.txt` are served with `no-cache` and rewritten each
release. The install JSON uses `application/json`; the text index uses
`text/plain`. After uploading, `release.yml` reads every app feed and the install
JSON back through `updates.hexbot.app` and fails if one does not announce the
new version. The download page and the
Homebrew casks link to the same files. The feed files are not attached to
the GitHub release; the packages are.

## Updating

The packaged app checks its track 15 seconds after launch and every 4
minutes after that (`apps/desktop/src/main/updater.ts`). It never downloads
on its own: when a version is available, a pill in the roster footer and the
Settings, Updates page offer "Update", which downloads it with progress in
place. Once it is on disk they offer "Restart to update" ("Restart and
install" in Settings), which asks "Are you sure you want to update to version
X?" (`apps/web/src/app/confirm-update.tsx`); Yes shows an "Installing update"
notice with no buttons until the app closes and reopens on the new version.
Every check, download, and failure is written to `<home>/logs/desktop.log`.
A nightly install ignores a stable version in the bucket and the other way
round; switching tracks in Settings runs a check on the new track at once,
with downgrades allowed.

### Updating a daemon from a client

The app and the daemon it talks to can run on different machines and drift
apart. When the daemon is behind the app (two nightlies compare their whole
version, everything else compares `major.minor.patch`), the roster pill says
"Update daemon" and Settings, Updates offers to update it without a shell on
its machine. The daemon says how, through `update_capability` in
`hexbot.info`, read from `HEXBOT_SUPERVISOR`:

- `desktop`: the full package on that machine spawned the daemon
  (`backend/manager.ts` sets the variable). The daemon prints
  `HEXBOT_UPDATE_REQUESTED version=<v>`; the app checks its own track,
  downloads, and installs, writing progress to
  `<home>/runtime/update-status.json` for `hexbot.update.status`, then
  relaunches and starts the new daemon. The app's track decides what is
  installed, so an app on the stable track cannot be pushed a nightly.
- `service`: launchd or systemd runs the daemon. It downloads the manifest at
  `daemon/native/<v>/<target>/manifest.json`, verifies its release signature,
  then downloads the matching archive and checks its SHA-256 and reported
  version. It switches `runtime/native-executable` and restarts. Targets are `macos-aarch64`, `macos-x86_64` and `linux-x86_64`.
  It retains the active runtime and its predecessor, protecting any older
  runtime still used by a running daemon. `HEXBOT_UPDATE_URL` selects an HTTPS
  mirror. Signed manifests retain an absolute `url` for older clients and add
  a relative `path`. New clients prefer `path`, resolved against that base and
  its path prefix; without `path`, they use the absolute `url`. Traversal and
  URL syntax in `path` are rejected. Downloads and redirects must stay on the
  configured origin.
  Copy the manifests, versioned signatures, and artifacts without rewriting
  the signed bytes. Existing Python services use the historical source feed,
  published with every release, to install this native runtime and hand over
  their home.
  A service update starts on trial (below).
- unset: a checkout or a hand-started daemon. The page says to update by
  hand.

### Trial and rollback

A service-run daemon starts each update on trial and goes back to the old
build by itself if the new one can't start (`backend/hexbot-core/src/update_trial.rs`).
This is T3 Code's server update, adapted to a daemon with no separate
launcher process: the service (launchd `KeepAlive`, systemd `Restart=always`)
is what restarts it.

1. While the old daemon still serves, it downloads and checks the new build
   into `runtime/native/.staged-*`. It refuses the update, and keeps serving,
   if there isn't room for twice the size of `hexbot.db`, `hexbot-runtime.db`,
   their write-ahead logs and `config.yaml`, checked before the download and
   again after it.
2. It stops serving, then copies the databases (`VACUUM INTO`) and
   `config.yaml` into `runtime/update-snapshots/<id>/`. Older
   `profiles/*/state.db` files, skills and other files aren't copied.
3. Under the activation lock it checks the staged files and the `builtAt`
   floor again, writes `runtime/update-trial.json`, switches
   `runtime/native-executable` and starts the new build. Paths the old
   bundle's launcher set (`HEXBOT_WEB_DIST`, `HEXBOT_BUNDLED_SKILLS`, `PATH`)
   are not passed on.
4. The new build counts its start in the trial file before it opens a
   database. Once migrations and startup are done and the port is bound, and
   before room recovery, Discord, the scheduler, Connect or any client starts,
   it commits: it writes `committed` to `runtime/update-outcome.json` and
   deletes the trial file and the snapshot. So a trial never runs a scheduled
   job or answers a room that a rollback would then repeat.
5. If it fails before that, starts a second time without committing (a crash
   loop), or hasn't committed after 10 minutes, it points the selection back
   at the old build and exits with status 75. The selection record keeps the
   failed build's `builtAt`, so it is never tried again automatically.
6. The service starts the old build. Before it opens a database it restores
   the snapshot, removing the new build's `-wal` and `-shm` files first, and
   writes `rolled-back` with the reason.

A client reads the result by the update's id in `hexbot.update.status`
(`outcome`). Limits: the first update into a build with this code has no
trial, because the old build doesn't write the trial file; a build that
can't even load is caught by the version check before the switch, not by the
trial; a daemon the Full package runs is restarted by its app and has no
trial; when setup selected another build than the one running, the update
goes ahead without a trial, since only the running build took the snapshot
(the build that starts next still writes the outcome); the trial is POSIX only; and if pointing the selection back fails
(a full disk, say), the failed build is started again and fails again until
the selection is fixed by hand.

The client polls `hexbot.update.status` every two seconds and treats the
connection dropping and coming back on a version no longer older than the client as success,
the same proof T3 Code uses. A failure, including "nothing to install",
stays on the page until dismissed.

### Updating everything at once

With a daemon that has `app_updates`, one Update in the roster pill or in
Settings, Updates updates the daemon and every Hexbot app connected to it.
It is T3 Code's Update everything turned around: there one client updates
many servers, here one daemon has many apps, so the client you click in
plans and drives the run and the daemon passes requests on to the other
apps (`backend/hexbot-core/src/app_updates.rs`). The planner and the run are
pure (`apps/web/src/lib/update-everything.ts`), so the phone runs the same
ones (`apps/mobile/src/UpdateEverything.tsx`).

- **Apps report.** Every desktop app reports its version, track, updater and
  whether it runs the daemon it is connected to (`hexbot.apps.report`),
  again whenever one of them changes. An app too old to report shows as
  "Update on that computer".
- **The plan** has a row for the daemon, this app and each other app, or
  says why it skips one. `hexbot.update.check` says whether the daemon would
  take the newest build on its track, by the same `builtAt` rule the update
  itself applies. A daemon an app runs updates with that app. An app on the
  other track moves onto the daemon's track only in a run where the daemon
  itself moves; a Mac switching tracks from another computer is skipped,
  since Squirrel.Mac can't relaunch a renamed bundle.
- **The run** claims the daemon's one run, then prepares everything at once:
  the daemon stages (`stage_only`), each app downloads without installing.
  A service daemon then restarts on trial and the client reads its outcome
  by update id. If it couldn't download, or it rolled back, every prepared
  app is cancelled and keeps its version and track. Only the run holding the
  claim can prepare or install an app; any client can cancel. Otherwise each other app installs after "Restart in
  10s · Later" on its own screen, the app that runs the daemon last, and this
  app last of all after "Restart in 5s · Later". The run is saved before this
  app relaunches; the relaunched app finishes it and shows one result.
- **On each app** (`apps/desktop/src/main/updater.ts`): a prepared update
  waits 30 minutes for its commit; background checks pause meanwhile; a
  track for the run is switched only in memory until the commit; the
  countdown's deadline runs in the main process, so a hidden window still
  installs; "Later" keeps this version and the earlier track. The version
  being installed is remembered by app id, so a relaunch that didn't apply it
  reports `not_applied`.
- **The track** is the daemon's, in `updates.track` (`hexbot.update.set_track`),
  defaulting to the track of the daemon's own build. It is the fleet's track:
  Settings, Updates and the phone switch it for the daemon and every app at
  once. The daemon moves only to a newer `builtAt`, so after a switch the
  plan either updates everything onto the new track, the apps moving with
  the daemon through `prepare`, or says the daemon "Moves to Stable with the
  next Stable release" and leaves every app where it is. An app on another
  track is never moved in a run where the daemon doesn't move, so the apps
  never end up older than their daemon. The app's own `allowDowngrade` rule
  is unchanged, because 0.x Stable (`-alpha`) sorts below Nightly.
- **Browsers** the daemon served reload onto its new bundle when it comes
  back on another version, except the tab driving a run, which reloads when
  its result is dismissed. The phone updates itself from TestFlight or the App
  Store.

## Borrowed from T3 Code

[T3 Code](https://github.com/pingdotgg/t3code) ships an Electron app plus a
server with the same stable-and-nightly model, and its
`.github/workflows/release.yml` and `docs/operations/release.md` are the
reference for Hexbot's. Kept as-is:

- One release workflow for both channels. `preflight` resolves the channel
  and version, quality checks run before any build, a matrix builds every
  package, `publish` creates the GitHub release, `finalize` commits version
  bookkeeping back to `main` after a stable release.
- Stable is a `vX.Y.Z` tag; a suffix (`-alpha.1`) makes a prerelease and only
  a plain `X.Y.Z` is "latest".
- Nightly is scheduled, skipped when nothing changed, versioned
  `X.Y.Z-nightly.YYYYMMDD.<run>` where `X.Y.Z` is the next release, always a
  prerelease, never "latest", never committed back to `main`.
- Concurrency is per channel and never cancels a running publisher.
- The updater's track defaults to the one the build came from (a nightly
  version means the nightly track) and downgrades are allowed only when the
  user switches tracks. The check cadence (15 s after launch, then every
  4 minutes), the single-action updater, the sidebar pill, and the
  "server behind the client, update it from here" flow are T3 Code's.
- A server update starts on trial: snapshot the databases, record the pending
  update durably, commit only once the new build is ready, and otherwise
  restore the snapshot on the old build and report the outcome by update id.
- Update everything: a pure planner with skip reasons, prepare everything in
  parallel, remote desktop prepare and commit with a 30-minute prepared
  lifetime, a countdown with Later, the run saved across this app's relaunch,
  and one result.
- Apple signing and notarization are optional and detected from secrets. The
  `.p8` key is stored as text and written to a file on the runner.
- Release notes compare against the previous release in the same channel.
- Release-only scripts run in CI against synthetic packages (T3 Code's
  `release-smoke`).
- A private, branded Electron bundle gives the source app its Dev name and
  icon in the Dock. See T3 Code's `apps/desktop/scripts/electron-launcher.mjs`.
- Dev state lives inside the checkout, ports derive from the checkout path,
  and an ambient home variable is ignored so nobody lands on the live install.

Different on purpose:

- The feed is a generic electron-updater feed on `updates.hexbot.app`, not
  GitHub Releases. The repository is private today and Hexbot is
  self-hosted; switching to `provider: github` is a one-line change in
  `electron-builder.base.yml` if that ever makes sense.
- Nightlies run once a day, not every 30 minutes with a six-hour gap.
- Two editions (full and client) instead of one app, and no Windows build
  yet.
- No npm package to publish: the daemon ships inside the full package and the
  app updates it on launch.
- Old nightlies are pruned to the last 14 on GitHub.
