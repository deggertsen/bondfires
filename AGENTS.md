# AGENTS.md — Bondfires

## What This Is

Video sharing social app — users create "bondfires" (video posts), others respond with video to build connections.

## Tech Stack

React Native (Expo) + Tamagui + Legend State + Convex (backend/DB/auth/file storage) + private R2/HLS video + Turborepo monorepo + Yarn.

## Structure

```
apps/mobile/                    — Expo mobile app
convex/                         — Convex backend, auth, and HTTP actions
infrastructure/terraform/       — Legacy AWS website infra (deprecated)
infrastructure/media/           — Cloudflare media Workers: private segmented video ingest/serve
packages/media/                 — Shared media wire protocol + MP4 segment parsing (Convex ↔ media Worker)
packages/ui/                    — Shared Tamagui components
packages/app/                   — Features, hooks, Legend State stores
packages/config/                — Tamagui configuration
apps/mobile/modules/bondfire-live-publisher/  — Live streaming publisher module
apps/mobile/modules/bondfire-age-signal/  — Native age-range signals (only place native age APIs are called; backs teen gating)
scripts/                        — Release, provisioning, dev helpers
```

Marketing website: separate repo at https://github.com/deggertsen/bondfires-website (Cloudflare Workers with static assets).

## How to Run

```bash
yarn install
yarn dev              # Start dev server
yarn dev:ios          # iOS simulator
yarn dev:android      # Android
```

> **Worktree gotcha:** `apps/mobile/.env` is gitignored, so a fresh `git worktree` (or clone) will **not** have it — only `.env.example`. Metro inlines `EXPO_PUBLIC_*` at bundle time, so a missing `.env` means `EXPO_PUBLIC_CONVEX_URL` is `undefined` and the app crashes on launch with a `ConvexProvider` / "Could not find Convex client" render error. Copy it in before running the app from a worktree: `cp /path/to/main/apps/mobile/.env apps/mobile/.env` (then restart Metro with `--clear`).

## Test Account

Dedicated agent/test login for signing into the mobile app during QA. Use this account for automated and manual testing — do not use personal or production-owner accounts.

Credentials are **not committed** (this is a public repo). They live in the QA machine's macOS login keychain and are read at runtime:

```bash
security find-generic-password -s bondfires-qa-email -w
security find-generic-password -s bondfires-qa-password -w
```

On a new QA machine, create the two items locally (values go only into the interactive prompt — never into files, chat, commits, or PRs):

```bash
security add-generic-password -U -s bondfires-qa-email -a bondfires -w
security add-generic-password -U -s bondfires-qa-password -a bondfires -w
```

The app targets **prod** Convex by default (`apps/mobile/.env`), so actions while logged in create real prod data. Prefer low-impact flows (browsing, drafts, personal camps) unless the task explicitly requires writes.

## Validation (run before every commit)

```bash
yarn format           # Apply formatting
yarn validate         # Typecheck, tests, generated code, invariants, and Biome
```

## Patterns

- Convex for all backend logic (mutations, queries, actions)
- Password hashing goes through hash-wasm's WebAssembly scrypt via the @convex-dev/auth crypto option — lucia's pure-JS Scrypt exceeds the 1s mutation limit in Convex's Wasm UDF runtime (be08a55). Byte-compatible with existing lucia hashes; also verifies LegacyScrypt 2-part and s2-prefixed formats. Do not reintroduce Node crypto or lucia's default Scrypt inside Convex functions.
- Local fragmented MP4 recording and private R2/HLS playback for all videos; Mux is fully retired (PR #268, Oct 2026) — no Mux URLs, credentials, or client fetches remain. See docs/mux-retirement.md
- Main backend: production build profile; isolated video testing: internal profile. See docs/alpha-video-rollout.md.
- Tamagui for UI components (shared via packages/ui/)
- Legend State for client state management
- Expo Router for navigation

## Theming Rules

Bondfires supports light and dark themes. UI work must preserve theme correctness.

- Prefer Tamagui theme tokens for Tamagui components: `$background`, `$backgroundHover`, `$backgroundPress`, `$color`, `$placeholderColor`, `$primary`, `$secondary`, `$borderColor`, `$success`, `$error`, and `$warning`.
- Do not add new hardcoded color literals in app or shared UI components unless the color is intentionally fixed, such as video overlays, translucent scrims, gradients, or external brand colors.
- Do not pass Tamagui token strings to React Native native props that require resolved color strings. This includes `StatusBar.backgroundColor`, `RefreshControl.tintColor`, `RefreshControl.colors`, `TextInput.placeholderTextColor`, and inline `StyleSheet` color values.
- For native color props, use `useAppThemeColors()` for authenticated/main app surfaces and `useSystemThemeColors()` for signed-out/auth surfaces. These hooks live in `packages/app/src/hooks/useThemeColors.ts`.
- Keep shared Tamagui component styling in `packages/ui/` token-based. If a shared component needs a native color string, resolve it through the theme color helpers instead of duplicating hex values.
- Before committing theme or UI changes, search for regressions:

```bash
rg -n "bondfireColors|#[0-9A-Fa-f]{6}|placeholderTextColor=\\{'\\$|tintColor=\\{'\\$|colors=\\{\\['\\$" apps/mobile packages/ui packages/app
```

Hardcoded colors or `bondfireColors` references are not automatically wrong, but they need a clear reason. Token strings in the native props above should be fixed.

## Branch Rules

- Branch naming: `agent/<type>/<description>`
- Always commit and push changes to avoid changes being lost

## Owner

Managed by David + Jacob (Jake). Celeste + Forge supervise agent work.
