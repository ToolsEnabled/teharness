# TEHarness on macOS

TEHarness ships first-class builds for **Apple Silicon (M1–M4, `arm64`)** and **Intel (`x64`)** Macs, natively qualified on macOS 15 across both architectures.

## Option 1: One-Line Standalone Installer (Recommended — Zero Prerequisites)

Bundles the official Apple-notarized OpenJS Foundation Node.js `24.22.1` runtime (so bundled Fleet V6 works out of the box with no separate Node.js or Homebrew install required), verifies SHA-256 against `SHA256SUMS.txt`, and installs into `~/.local` without `sudo`:

```sh
curl -fsSL https://toolsenabled.ai/download/teharness/install.sh | sh
```

Then start the 24-bit Terminal UI in live CLI mode:

```sh
teharness
```

If `~/.local/bin` is not yet on your `PATH`, add it to `~/.zprofile`:

```sh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile
export PATH="$HOME/.local/bin:$PATH"
```

## Option 2: Direct Standalone Archive (Apple Silicon & Intel)

Download the matching standalone `.tar.gz` from `https://toolsenabled.ai/download/` (or GitHub Releases) and verify its SHA-256 checksum:

- **Apple Silicon (`arm64`):** `TEHarness-0.1.0-macos-arm64.tar.gz`
- **Intel (`x64`):** `TEHarness-0.1.0-macos-x64.tar.gz`

```sh
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
tar -xzf TEHarness-0.1.0-macos-arm64.tar.gz
./TEHarness-0.1.0-macos-arm64/bin/teharness
```

You can also open `TEHarness.command` inside the extracted folder to launch the Terminal UI directly.

## Option 3: Homebrew or npm

```sh
# Homebrew tap (bundles Node 24.22.1)
brew install toolsenabled/tap/teharness

# Or via npm (requires Node.js 20+; Node.js 22.19+ for the bundled Fleet V6 hub)
npm install -g @toolsenabled/teharness
teharness
```

## Running the Hub, Browser App & One-Shot CLI

```sh
teharness --version
teharness doctor
teharness --preview              # Safe preview sandbox (zero CLI quota spend)
teharness serve --host 127.0.0.1 # Foreground REST + SSE hub
```

Open the printed URL in Safari, or use a second Terminal window:

```sh
teharness app --url http://127.0.0.1:45280
teharness run "Hello from my Mac" --url http://127.0.0.1:45280 --mode ask
teharness tui --url http://127.0.0.1:45280
```

The app launcher selects an available browser. Use `TEHARNESS_APP=webkit teharness app --url http://127.0.0.1:45280` to select Safari. To run installed provider CLIs, use `teharness` (live-cli by default) or `teharness serve --live`.

If another application uses port 45280, run `teharness serve --port 0` and use its printed URL. To start a background hub and open its window together, use `teharness app --port 0`.

## macOS Feature Scope

Everything core runs natively on macOS (Apple Silicon & Intel): the 24-bit Terminal UI, REST+SSE Hub, direct CLIs (`claude`, `codex`, `agy`, `grok`, custom CLIs, BYOK keys), bundled Fleet V6, TEVault, TELogins, Autonomous Doctor, optional TECI API calls, Safari/Chromium app launcher, LaunchAgent Connect worker, and multi-computer SSH/Connect workspaces.

Two Linux-kernel-specific features (`/computer` isolated Xvfb/TigerVNC cards and `/passkey` virtual `/dev/uhid` target relays) require a Linux host; on macOS, TEHarness opens your native browser locally or attaches seamlessly to remote Linux hosts over SSH / Connect.

## Update a Staged or Older Install

Wait for running turns to finish and stop the hub (Ctrl+C in its server terminal, or quit the matching TEHarness process in Activity Monitor).

State is stored per user in `~/.local/state/teharness` (or `$XDG_STATE_HOME/teharness` when absolute), so re-running the standalone installer or replacing the npm package preserves your chats, Board notes, and settings.

If upgrading from a legacy npm install that stored a `state` folder *inside* the npm package directory, migrate it first before replacing the package:

```sh
archive="$PWD/toolsenabled-teharness-0.1.0.tgz"
prefix="$HOME/.local"
old="$(npm root --global --prefix "$prefix")/@toolsenabled/teharness/state"

(
  set -e
  if [ -d "$old" ]; then
    staging="$(mktemp -d)"
    tar -xzf "$archive" -C "$staging"
    node "$staging/package/bin/teharness.mjs" migrate-state --from "$old"
  fi
  npm install --global --prefix "$prefix" "$archive"
)
```
