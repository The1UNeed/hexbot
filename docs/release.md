# Release process

For maintainers. `docs/channels.md` explains Stable, Nightly, and Dev; this
page is the procedure and the one-time setup. Modelled on T3 Code's
`docs/operations/release.md`.

## iOS TestFlight

iOS beta releases build on GitHub and upload through Expo. The GitHub Release
action's `testflight` job runs after release checks pass when the resolved
channel is nightly. Manual nightlies and scheduled nightlies with new commits
include iOS; stable releases and ordinary pushes to `main` do nothing for iOS.
On a `macos-26` runner it builds the release checkout with
`eas build --local` and the production profile, then uploads that `.ipa` to
App Store Connect with `eas submit`. Once Apple has processed it, Apple's
upload event starts `testflight-testers.yml` in Expo, whose `testflight` job
adds the build to the external group `Website0`, which holds the public link
on hexbot.app, and submits it for Beta App Review. The GitHub job waits for
the build and the upload only: success means Apple accepted the upload. The
tester step reports in Expo's Workflows page and emails, and public testers
get the build once Apple approves it.

The Expo account is on the free plan, which allows 15 iOS cloud builds a
month, fewer than one a night; once they are used, Expo refuses to start a
build until the month resets. Nightlies therefore build on GitHub's macOS
runner, free for this public repository, and Expo only keeps the signing
credentials and build number and uploads. Expo also starts a `testflight` job
that takes an EAS build (`build_id`) only on paid plans, so uploads use
`submit` and the `testflight` job takes the App Store Connect build
(`asc_build_id`) from Apple's event. `scripts/desktop/testflight-release.test.mjs`
keeps it that way. The tester workflow needs the App Store Connect connection
in the Expo project (Project settings, General, Connections), made with the
submission API key.
Build numbers increment remotely, for local builds too. The app version
remains in `apps/mobile/app.config.ts`.

Add an Expo access token for the owning account as the `EXPO_TOKEN` GitHub
repository secret. Nightly preflight requires it; stable does not. The job
runs in parallel with desktop packaging and needs fastlane and CocoaPods on
the runner, which it installs with Homebrew if the image lacks them. A failed iOS job fails
the Release run; desktop publishing is independent of that job.
The existing EAS signing credentials and assigned App Store Connect API key
are used; the production submit profile targets Apple app `6824190699`.
The internal group `Team (Expo)` receives every build through automatic
distribution. `Website0` must keep its name (it is set in `testflight-testers.yml`)
and TestFlight's Test Information must stay filled in for Beta App Review.

When the job fails, its GitHub log has the reason. Re-run the job to retry:
a local build costs nothing and takes a new build number. Do not retry an
already accepted build: if the upload worked and only the group or review
step failed, add that build to `Website0` in App Store Connect instead. A
successful build is not proof of a successful upload, and a workflow cannot
guarantee Apple approval.

`pnpm mobile:testflight` still runs the Expo cloud workflow
(`apps/mobile/.eas/workflows/testflight.yml`) from a checkout and uses one of
the month's 15 cloud builds. If only its upload failed,
`pnpm mobile:testflight:upload --input build_id=YOUR_EAS_BUILD_ID` retries
that build without starting another. Both print the run link and return
nonzero on failure; read the reason on that link or with
`pnpm exec eas workflow:view RUN_ID --json` in `apps/mobile`, under the job's
`errors`. Full setup is in `apps/mobile/README.md`.

## What `release.yml` does

- Triggers: a `v*` tag push (stable), the 09:00 UTC schedule (nightly), or a
  manual dispatch (either channel).
- `preflight` picks the channel, checks that a stable tag matches
  `apps/desktop/package.json` (a manual stable run takes the version from
  that file and refuses one that is already tagged), computes the nightly
  version, refuses an empty `HEXBOT_UPDATE_SIGNING_KEY` before builds or tag
  creation, and stops a scheduled nightly when no commit since the last one changes a
  file that ships (`scripts/desktop/nightly-changes.mjs`).
- `check` runs `ci.yml`: Rust/Pi, Rust installer tests and clippy on macOS and
  Linux, POSIX bootstrap syntax and ShellCheck, service handoff, web, desktop,
  site, Connect, and the desktop script tests. Windowed installer typecheck
  and tests run when its package exists. Nothing is built until CI passes.
- `testflight` (nightly only) builds iOS for the release commit on a macOS
  runner and uploads it to TestFlight through Expo, using `EXPO_TOKEN`.
- `build` makes six packages in parallel: full and client for macOS arm64,
  macOS x64, and Linux x64, signed and notarized when the Apple secrets are
  present.
- `installer` builds `hexbot-install` for the same three targets. When
  `apps/installer/package.json` exists it also builds Hexbot Installer with
  Tauri as a DMG or AppImage. macOS terminal binaries use the same Developer
  ID certificate as the app and are notarized when the Apple API secrets
  exist. Tauri uses the same secrets; builds without a certificate are ad-hoc
  signed. Linux installs WebKitGTK 4.1 and the other Tauri build dependencies.
- `publish` builds the update feed, uploads it to `updates.hexbot.app` when
  the R2 secrets are present, reads the feed back through the public URL to
  confirm it announces the new version, then creates the GitHub release with
  every DMG, ZIP, AppImage, deb, blockmap and installer. It also builds
  `install/<channel>.json` and `.txt` from the collected update tree, verifies
  the payloads, publishes versioned installers under `install/<version>/`,
  and rewrites the channel files with `no-cache`. The public install JSON
  must announce the release version too. Stable notes come from
  `docs/releases/<version>.md`, or GitHub generates them from the commits
  since the previous stable release. A nightly also prepends itself to
  `nightlies.json` in the bucket, which hexbot.app lists as earlier builds;
  the packages themselves are never deleted from the bucket. GitHub
  releases beyond the last 14 nightlies are deleted, and a nightly ends by
  asking Vercel to rebuild hexbot.app through `SITE_DEPLOY_HOOK_URL`,
  because the download page reads the nightly feed while it builds.
- `finalize` (stable only) runs `scripts/desktop/finalize-release.mjs` and
  commits `apps/site/public/downloads/manifest.json` and both Homebrew casks
  to `main` as `github-actions[bot]`. That push does not trigger CI, but it
  does trigger a production build of hexbot.app on Vercel (`docs/deploy.md`).

`ci.yml` runs `scripts/desktop/release-smoke.mjs` on every pull request and
push to `main`: the version resolution, feed, manifest, and cask scripts
against synthetic packages, so a broken release script fails before tag day.

Full packages bundle the native daemon, pinned Node and Pi, checksum-verified
ripgrep and fd, web assets and skills. Targets are macOS arm64, macOS x64 and Linux x64. Both macOS jobs use
the arm64 `macos-26` runner; the Intel job builds with Cargo's
`x86_64-apple-darwin` target, downloads darwin-x64 Node and installs npm
packages with `--cpu=x64 --os=darwin`. Rosetta runs the Intel runtime probe.
`rust-toolchain.toml` is the single toolchain pin. CI and releases cache Cargo
artifacts with `Swatinem/rust-cache`. Third-party actions are pinned to commit SHAs.
Node archive SHA-256 values are pinned beside `NODE_VERSION` in
`scripts/desktop/native-runtime.mjs` and must change with each Node bump.

The pinned agent still loads extensions through jiti. Precompiling our extension
alone would not remove that runtime dependency, so the loaders remain bundled.

Native archives and SHA-256 manifests live under
`daemon/native/<version>/<os>-<arch>/`. Every release also publishes
`daemon/hexbot-src-<version>.tar.gz` using `stage-python-src --native-transition`.
A client asks an old Python service to update to the client's own version, so
each version needs its own archive for as long as such services may exist.
The archive contains only `backend/python-handoff/` plus transition and build
metadata, with no runtime dependencies. Its empty `all` extra accepts the old
updater's `uv sync --extra all --locked`. Existing Python background services
follow that source feed, validate the native
bundle and version, then replace their process with the native daemon. Their
home, conversations and bot memory stay in place. If the native download or
validation fails, the version probe exits non-zero and the installed old
daemon reports failure without restarting. The old updater has already synced
its venv to the handoff package by then, so before failing the probe re-syncs
the legacy sources in `runtime/src/`, newest first, until one syncs, and the
Python daemon keeps its packages and survives a restart. A `serve` that finds the
handoff package installed tries the native install, then the same restore,
and execs the restored Python daemon. If both fail, `serve` stays up and
retries with backoff (30 seconds, doubling to an hour) rather than exiting
into a launchd or systemd restart loop. Native startup refuses a home
whose previous listener is still reachable. Python rollback packages,
`HEXBOT_BACKEND` selection and `pnpm dev --backend python` are removed.

Activation retains the selected runtime and the previous one, plus any older
runtime still in use. Failed validation leaves the selection alone. Successful
handoff removes the old Python environment and source copies. A small forwarding
script can remain at the old launchd path until the app reloads the service.
Bootstrap rewrites old launchd/systemd definitions and removes the venv PATH.

Native manifests are signed like install manifests (see "Update signing"). The
handoff checks that signature after the legacy updater has downloaded and run
the unsigned handoff source package. That first download still trusts HTTPS.

Native staging and the dev runner share the pins in
`apps/desktop/src/main/backend/tools.ts`. They verify ripgrep 15.2.0 and fd
10.5.0 against the pinned archive SHA-256. Native bundles include both tools,
including archives used by headless installs and Python service handoff. Before
each bot starts, its launcher copies these verified tools into Pi's managed
bin directory unless the same size and SHA-256 are already there; a failed
copy is logged and skipped when PATH already has the verified tool. The
desktop app no longer downloads search tools on first launch. First launch installs uv 0.12.18 from its pinned archive,
managed Python 3.11 for code tools and edge-tts 7.2.7 for voice, with every Python package pinned by hash in
`apps/desktop/src/main/backend/edge-tts.requirements.txt`, the independent voice dependency lock.
These are not daemon dependencies.

The bundled Node is the Node 22 LTS line, because Node 23 and later need macOS
13.5 and the app runs on macOS 12. The release packaged-app test below checks that
bundled executables need no newer macOS than the packaged Electron app.
Linux daemons are built on Ubuntu 22.04 and need glibc 2.35 or later; bootstrap runs both bundled
executables before it selects a runtime and reports a system it cannot run on.

Developer ID builds use the hardened runtime. Electron and its helpers inherit
`allow-jit`; only bundled Node receives `allow-unsigned-executable-memory`, through
`apps/desktop/scripts/mac-sign.cjs` and `apps/desktop/entitlements.node.plist`. Intel
Node 22 LTS needs that exception: the pinned x64 probe under Rosetta traps in V8's
`OS::SetPermissions` with `allow-jit` alone. Only the daemon, `hexbot-core`,
receives `disable-library-validation` (`apps/desktop/entitlements.core.plist`):
its `voice-worker` loads the Voice engines the user downloads, sherpa-onnx and
whisper.cpp, which another team signed, and the hardened runtime refuses them
otherwise. Client-only builds have neither exception. Ad-hoc Dev builds omit the hardened runtime so Electron's
frameworks can load without a Team ID.

Release jobs inspect the signatures and entitlements inside the packaged app,
check the packaged macOS minimum, launch Electron, run a Node JIT loop and probe
the packaged Pi and daemon versions.
They do not re-sign the binaries being checked:

```sh
HEXBOT_PACKAGED_TEST_DIR="$PWD/apps/desktop/release" \
  node --test scripts/desktop/runtime-signing.test.mjs
```

Use `stage-runtime.mjs` to stage a runtime and `make-native-update.mjs` to create
its update archive and manifest. macOS archives exclude AppleDouble files and
extended attributes. Release jobs archive the runtime inside the signed `.app`,
so daemon self-updates carry the same signatures as the full package. Archiving
recomputes the runtime manifest's file hashes after signing without changing the
signed app. Activation preserves those hashes for desktop verification. The
service updater needs a strictly newer positive `builtAt` than every runtime
floor it knows, across Stable and Nightly. Explicit packaged POSIX selection may
also accept an equal positive `builtAt`: a later canonical Nightly of the same
`X.Y.Z` and target, over a fully verified selection at that floor. Equal `builtAt`
does not establish a common commit.

The durable record's `builtAt` is a historical floor. Existing explicit
`setup --activate` can select an intact older bundle without lowering a readable
floor; its manifest still records the bundle's own chronology. From a verified
bundle, this unchecked installer path can rewrite damaged metadata and retains
the highest valid floor it can still read independently. The installer invokes
it for Headless Update or repair, not Full runtime repair. Automatic and packaged
selection keep their stricter checks.

On macOS and Linux the app selects its runtime with
`hexbot setup --select-runtime --manifest ABSOLUTE_FILE --json`. This mode
verifies the bundle, copies it only when it must publish it, and selects it
under `activate.lock`. It installs no code tools, CLI wrapper or service. The app
passes a temporary manifest describing its bundled bytes. Version, target,
`builtAt` and the file list must match the bundle's manifest. On macOS only the
hashes of `node`, `hexbot-core`, `bin/rg` and `bin/fd`, which signing changes, may
differ; on Linux every hash must match. Rust verifies the source, writes the
effective manifest only into the staged copy, and verifies the copy again.
Required executable files must be readable and executable by the effective user,
including when retaining a selected runtime. The signed app is never modified.
Legacy Python handoff records omit `files` and `builtAt`. Packaged selection
verifies them against the complete selected manifest, actual bytes and executable
access, deriving chronology from that manifest without losing any other known
floor. A present invalid or conflicting hash map still fails. Missing records or
selected manifests and conflicting identities are refused. This can also block
Full from starting or attaching to its local daemon. Existing `setup --activate`
from a verified bundle can repair damaged metadata through the Headless installer;
Full has no installer repair for these records.

The September 27 darwin-arm64 staging check reduced dependency files from
463,982,503 to 86,636,413 bytes, about 81%. The complete bundle contains
259,448,216 bytes, down from 636,794,306 before pruning; its archive is
75,642,999 bytes. An Intel cross-build on the same Apple Silicon host also
stages successfully and passes its runtime probe. Both updaters allow 1 GiB of
compressed data and 4 GiB unpacked, with archive path/type checks unchanged.

Local native package verification does not publish:

```sh
node scripts/desktop/dist.mjs --mac --dir
```

## Cut a stable release

1. `main` is green.
2. Pick the version. While Hexbot is `0.x` it is `0.x.y-alpha.N`. Run
   `node scripts/desktop/set-version.mjs 0.x.y-alpha.N`; it writes
   `apps/desktop/package.json`, which Rust reads at build time.
3. Write `docs/releases/0.x.y-alpha.N.md`: user-visible changes, upgrade
   concerns, known issues. Without it GitHub generates notes from commits.
   hexbot.app renders every file in that directory at `/changelog/`.
4. If `apps/desktop/build/Hexbot.icon` changed, run
   `uv run --no-project --with pillow python scripts/desktop/make-icons.py` and commit the icons.
5. Run the desktop suite and the script tests (`docs/testing.md`). Build one
   package locally if the packaging changed:
   `node scripts/desktop/dist.mjs --mac --channel stable`.
6. Commit and push `main`, then start the release one of two ways:

   - Actions, Release, "Run workflow" on `main`, channel `stable` (or
     `gh workflow run release.yml --ref main -f channel=stable`). The run
     releases the version in `apps/desktop/package.json` and creates the
     `v0.x.y-alpha.N` tag on the commit it built.
   - Or tag and push: `git tag v0.x.y-alpha.N && git push origin v0.x.y-alpha.N`.

7. Watch the run: preflight, check, six package builds, three installer builds,
   publish, finalize. Confirm the GitHub release lists 4 package DMGs, 4 ZIPs,
   2 AppImages and 2 debs. It also lists three terminal installers and, once
   the Tauri app exists, two installer DMGs and one installer AppImage.
   Confirm `finalize` pushed a commit to `main`.
8. The site rebuilds on its own from the `finalize` commit (`docs/deploy.md`).
   Publish the updated casks through the Homebrew tap.
9. Smoke test (below).

## Cut a nightly by hand

Actions, Release, "Run workflow", channel `nightly`. This publishes a real
nightly (GitHub prerelease and the nightly feed) even when `main` has not
moved. Use it to exercise the whole release graph without touching the
stable track; there is no dry-run mode, and channel `stable` or a test tag
such as `v0.0.0-test.1` would be a real stable release.

## One-time setup

### Update server (Cloudflare R2)

1. In the Cloudflare account that holds the `hexbot.app` zone, create an R2
   bucket named `hexbot-updates` (or set the repository variable
   `R2_UPDATES_BUCKET`).
2. Add the custom domain `updates.hexbot.app` to the bucket (R2, Settings,
   Custom Domains). Cloudflare creates the DNS record.
3. Create an R2 API token with Object Read & Write on that bucket.
4. Add the GitHub Actions secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, and
   `R2_SECRET_ACCESS_KEY`:

   ```sh
   gh secret set R2_ACCOUNT_ID
   gh secret set R2_ACCESS_KEY_ID
   gh secret set R2_SECRET_ACCESS_KEY
   ```

Until these exist the `publish` job skips the upload and the release is only
on GitHub; installed apps then find no update. The bucket layout is in
`docs/channels.md`. Versioned packages are immutable. The `.yml` feeds,
`nightlies.json`, and `install/<track>.json` and `.txt` are rewritten, so a
bad release is fixed by cutting the next one.

### Update signing

Install and native daemon manifests carry Ed25519 signatures from the release
key: `daemon/native/<version>/<target>/manifest.json.sig` beside each native
manifest, and `install/<version>/<track>.json.sig` for the install manifest.
The install signature uses an immutable versioned path, so replacing
`install/<track>.json` never races it. The installer engine and native daemon
updater refuse manifests without a trusted signature. The Python handoff also
checks the native manifest, subject to the source-package limitation below.
Signed checksums pin the packages downloaded through these paths. Controlling
the update origin alone cannot replace packages accepted by an already-trusted
installer or native updater.

Signed JSON keeps each artifact's absolute `url` for already-published clients
and adds a relative `path`. New clients prefer `path`, resolving it against
`HEXBOT_UPDATE_URL`, including any base path prefix. Without `path`, they use
`url` with the original same-origin checks. Paths cannot contain traversal or
URL syntax. An HTTPS mirror serves the same manifest bytes and signatures;
downloads and redirects must stay on its origin. The unsigned bootstrap `.txt`
index keeps absolute URLs.
The installer refuses versions below the highest valid version in its receipt,
installed apps, or native runtime on the same track, including Update or
repair. An app's version, not its app id, decides its track, since Settings can
move an app to the other track. The native runtime counts both the package
`runtime/native-executable` selects and the one `native-current.json` names,
so a crash between the two writes of an activation keeps the floor. The
installer rechecks after downloading while holding a shared installation lock
(`~/Library/Application Support/Hexbot/installer.lock` on macOS,
`~/.local/state/hexbot/installer.lock` on Linux) through replacement and
receipt writing, and reports "Waiting for another Hexbot installer to finish."
while another installer holds it. Uninstall with data removal refuses a
`HEXBOT_HOME` that contains the lock. Headless also rechecks under the daemon's
`runtime/activate.lock` and keeps it through `hexbot setup --activate`, which
inherits the locked descriptor in `HEXBOT_ACTIVATION_LOCK_FD`, so a native
auto-update cannot land between the check and activation. The reverse holds
too: the daemon's native updater checks the build against the one it runs
before downloading, then again under `runtime/activate.lock` against the build
`runtime/native-executable` selects, so a newer build that setup or the
installer selected meanwhile is not replaced by an older one. Uninstall removes
Hexbot apps a killed install left in `.tmp*/previous.app` staging on macOS.
Installers released before this lock and the Electron app updater do not take
the installer lock. The native updater and packaged POSIX runtime selection take
`runtime/activate.lock`, but not the installer lock. Fresh installs and explicit
track changes may install an older version.

Not covered by these manifest signatures:

- Electron's `.yml` app feeds. macOS app updates rely on code signing;
  Linux AppImage updates use checksums only.
- `install.sh`, its `.txt` index, and the initial installer download. These
  trust HTTPS to the site and update server.
- `daemon/hexbot-src-<version>.tar.gz`, the legacy Python handoff source
  package. The legacy updater executes this unsigned package before its
  native-manifest verifier runs. A later native signature check cannot
  authenticate that earlier download.

The public keys are `packaging/update-signing-key.pub`, raw Ed25519 keys in
base64, one per line. Rust binaries compile them in; the handoff keeps a copy
in `backend/python-handoff/hexbot/update_signature.py`. A test checks parity.
Each non-empty `.sig` line is one base64 Ed25519 signature of the exact
manifest bytes. A verifier accepts any line signed by a trusted key.

`HEXBOT_UPDATE_SIGNING_KEY` is the required PKCS#8 PEM secret.
`HEXBOT_UPDATE_SIGNING_KEY_NEXT` is an optional second PEM for key rotation.
The signer writes one line per configured key and checks each against the
committed public keys before upload. When a build is needed, preflight checks
that every configured secret parses as an Ed25519 key and matches a committed
public key. Missing, malformed, and mismatched keys fail before package builds. The post-publish check
verifies signatures again.

```sh
gh secret set HEXBOT_UPDATE_SIGNING_KEY < hexbot-update-signing-key.pem
```

Keep the PEMs offline after storing them. To rotate a key:

1. Run `node scripts/desktop/update-signing.mjs generate NEW-KEY.pem` to add
   the new public key. Copy it into `update_signature.py` too.
2. Keep the old PEM in `HEXBOT_UPDATE_SIGNING_KEY` and store the new PEM in
   `HEXBOT_UPDATE_SIGNING_KEY_NEXT`. Publish with both signatures so clients
   trusting either key can update, even if they skip releases.
3. Continue dual signing for as long as any supported version trusts only
   the old key. One bridge release reaching some users is not a retirement
   condition. Document a supported-versions cutoff and an explicit reinstall
   route for older versions before retiring the old key.
4. Once that cutoff takes effect, move the new PEM to the primary secret,
   clear the optional secret, and remove the old public key from both copies.
   Versions below the cutoff that only trust the old key will need a current
   installer; they cannot verify new releases directly.

Debug builds also trust the public `TEST_KEY` in
`backend/hexbot-core/src/update_signature.rs` for tests and the fake update
server. Release builds never trust it or include the test signing helper.

### Apple signing and notarization

Secrets: `CSC_LINK` (base64 Developer ID Application `.p12`),
`CSC_KEY_PASSWORD`, `APPLE_API_KEY` (contents of the App Store Connect `.p8`),
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER`. electron-builder signs when the first
two are set and notarizes when all five are. The workflow writes the `.p8`
contents to a file on the runner because electron-builder expects
`APPLE_API_KEY` to be a path. Without the secrets macOS builds are ad-hoc
signed by `apps/desktop/scripts/after-pack.cjs` so they still launch on Apple
Silicon, but Gatekeeper warns.

```sh
gh secret set CSC_LINK < developer-id.p12.base64
gh secret set CSC_KEY_PASSWORD
gh secret set APPLE_API_KEY < AuthKey_XXXXXXXXXX.p8
gh secret set APPLE_API_KEY_ID
gh secret set APPLE_API_ISSUER
```

Linux packages are not signed.

The installers need no additional secrets or one-time setup. The installer
job imports `CSC_LINK` into a temporary keychain and derives the Developer ID
identity from it. It signs the CLI binary and submits it to notarization in
a ZIP when all Apple API secrets are present. The raw CLI binary cannot have
a stapled ticket. Tauri receives the same certificate and password, the
derived signing identity, and the API key ID, issuer and `.p8` path through
its environment variables. See [Tauri's macOS signing documentation](https://v2.tauri.app/distribute/sign/macos/).

### Google and Microsoft sign-in

The Google and Microsoft connectors sign in through Hexbot's own OAuth
clients, compiled into the daemon by the `build` job. Without them a build
still works; users add their own client when they connect one. One client
per account serves every connector of that account, so it must be allowed
every permission below; a connector asks for its own only (`SERVICES` in
`accounts.rs` is the list the daemon sends).

- **Microsoft**: register a multitenant app in Microsoft Entra that also
  takes personal accounts, turn on **Allow public client flows**, and add
  the delegated Graph permissions `User.Read`, `Mail.ReadWrite`, `Mail.Send`
  (Outlook), `Calendars.ReadWrite`, `MailboxSettings.Read` (Outlook
  Calendar), `Files.ReadWrite` (OneDrive, Word, Excel, PowerPoint) and
  `Tasks.ReadWrite` (Microsoft To Do, with `MailboxSettings.Read`). Save its application (client) ID as
  the repository variable `HEXBOT_MICROSOFT_CLIENT_ID`. Publisher
  verification removes the "unverified" label on the consent screen.
- **Google**: in a Google Cloud project, enable the Gmail, Google Calendar,
  Google Drive, Google Docs, Google Sheets, Google Slides and Tasks APIs,
  and set up the OAuth consent screen with the scopes `gmail.readonly`,
  `gmail.compose` (Gmail), `calendar.readonly`, `calendar.events` (Google
  Calendar), `drive.readonly`, `drive.file` (Google Drive), `documents`,
  `drive.metadata.readonly`, `drive.file` (Google Docs), `spreadsheets`,
  `drive.metadata.readonly` (Google Sheets), `presentations`,
  `drive.metadata.readonly` (Google Slides) and `tasks` (Google Tasks).
  Create a **Desktop app** client. Save its client ID as the variable
  `HEXBOT_GOOGLE_CLIENT_ID` and its client secret as the secret
  `HEXBOT_GOOGLE_CLIENT_SECRET`; Google treats a desktop client's secret as
  public, but it stays out of logs. Then create a **Web application** client
  in the same project with the one authorized redirect URI
  `https://connect.hexbot.app/oauth/google`, and add `hexbot.app` to the
  consent screen's authorized domains. Save its ID as the variable
  `HEXBOT_GOOGLE_WEB_CLIENT_ID` and its secret as the secret
  `HEXBOT_GOOGLE_WEB_CLIENT_SECRET`. A browser or phone on another computer
  comes back through Connect with it (`docs/connect.md`, "Google sign-in
  return"); without it, those sign-ins fall back to pasting the address. Gmail's scopes, `drive.readonly` and
  `drive.metadata.readonly` are restricted: until Google verifies the app
  for every scope it asks for and its yearly security assessment passes,
  only the project's test users (up to 100) can sign in. A scope added to
  the daemon and not yet on the consent screen makes Google refuse that
  connector's sign-in, so add scopes there before a release that uses them.

### Brand permissions

The app shows Google's and Microsoft's own logos for their connectors
(`apps/web/src/assets/brands/README.md` lists the files and their terms).

- **Google**: the Google Drive logo needs no pre-approval. For the other
  product icons (Gmail, Calendar, Docs, Sheets, Slides, Tasks) Google asks
  for permission: create a Partner Marketing Hub account at
  <https://partnermarketinghub.withgoogle.com/> and submit the Plugins page
  for approval. Until Google approves, ship those six with a plain glyph:
  drop `logo` from their `BRAND_ICONS` entries and give the connectors a
  `glyph:` icon in `connectors.json`.
- **Microsoft**: the app icons are licensed by the Microsoft Fabric Assets
  License Agreement to an app that uses a Microsoft API, so no request is
  needed. Read the agreement once (<https://aka.ms/fluentui-assets-license>);
  it lets Microsoft review the use and end it.
- When either company publishes new logos, replace the files. Both require
  the newest version.

### Optional

- `SITE_DEPLOY_HOOK_URL` (secret): the `release-workflow` deploy hook on the
  `hexbot-site` Vercel project, for the `main` branch. A nightly calls it so
  the download page picks up the new feed; without it the page shows the
  previous nightly until the next push to `main`. Recreate it with
  `vercel deploy-hooks create release-workflow --ref main` from `apps/site`
  and `gh secret set SITE_DEPLOY_HOOK_URL`.
- `HEXBOT_CRASH_URL` (variable): the Crashpad endpoint baked into every
  package (`scripts/desktop/README.md`, "Crash reports"). Unset means crash
  reports stay off.
- `R2_UPDATES_BUCKET` (variable): the bucket name when it is not
  `hexbot-updates`.

Secrets and variables live at the repository level (`gh secret list`,
`gh variable list`). No GitHub environment is involved.

## Verify by hand

Build one package locally:

```sh
node scripts/desktop/dist.mjs --mac --channel stable            # full
node scripts/desktop/dist.mjs --mac --channel stable --client   # client
node scripts/desktop/dist.mjs --linux --channel stable
```

Then build the feed from it and inspect the tree:

```sh
node scripts/desktop/make-update-feed.mjs --channel stable apps/desktop/release
node scripts/desktop/make-update-feed.mjs --channel stable --client apps/desktop/release
find dist/updates -type f
```

A nightly needs a nightly version first:
`node scripts/desktop/set-version.mjs 0.1.5-nightly.20260906.1`, then
`--channel nightly`. Do not commit that version.

## Smoke checks

Use clean machines or clean virtual machines, not development hosts.

On macOS arm64 and x64:

- Install the DMG and launch the app through Finder.
- Confirm Gatekeeper accepts the signature and notarization.
- Start the bundled daemon, quit and reopen the app, then pair another client.
- Settings, Updates: "Check now" reports up to date. Switch the track to
  Nightly and check again; a nightly newer than the build is offered.
- Install through the cask and launch the installed app.
- Install the client-only DMG on a second machine, confirm it opens on the
  connect screen with no runtime install, and pair it with the first.

On Linux x86_64:

- Launch the AppImage and install the Debian package on a clean supported
  distribution.
- Launch the full and client-only AppImages on a system without `libfuse2`,
  such as a fresh Ubuntu 24.04 desktop.
- Confirm the application menu entry uses the Hexbot name, Utility category,
  and correct window grouping.
- Start the daemon, pair a client, restart the machine, and confirm saved
  state remains available.
- Check update discovery from the matching track.

## Troubleshooting

- `preflight` fails with "already exists" on a manual stable run: that
  version was released before. Set the next one with `set-version.mjs`,
  commit, and run again.
- `preflight` fails with "needs a v* tag or a manual run on main": a manual
  stable run was started from another branch. Run it on `main`.
- `preflight` fails with "does not match": the tag and
  `apps/desktop/package.json` disagree. Delete the tag, fix the version with
  `set-version.mjs`, commit, re-tag.
- macOS build unsigned when expected signed: check that all five Apple
  secrets are populated.
- macOS build fails in `set-key-partition-list` with "SecKeychainUnlock: The
  user name or passphrase you entered is not correct": the secrets are fine
  (the `.p12` import just before it succeeded). electron-builder older than
  26.16.1 passes the `.p12` password where the keychain's own password
  belongs, and the `macos-26` runner rejects it. Keep electron-builder at
  26.16.1 or newer.
- `publish` skipped the upload: the R2 secrets are missing. Add them and run
  a manual nightly to confirm, then re-run the stable workflow from the tag.
- "does not announce" in `publish`: the upload succeeded but
  `https://updates.hexbot.app/...` serves something else. Check the custom
  domain on the bucket and that `R2_UPDATES_BUCKET` names the same bucket.
- macOS notarization skipped although the secrets exist: the "Prepare macOS
  signing" step lists which of the five it found empty.
- The app says "Up to date" after a release: the `.yml` for that edition,
  OS, and arch was not rewritten. Check
  `https://updates.hexbot.app/full/mac/arm64/latest-mac.yml`.
