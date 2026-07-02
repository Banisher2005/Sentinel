# Sentinel

Professional Windows System Auditor & Uninstaller.

## Status

Foundation + Feature: **System Health Dashboard** (live CPU/RAM/disk/OS metrics, health score, SQLite-backed counts for features not yet built).

Sidebar shows the full planned module list; only implemented routes are clickable. Everything marked "soon" is intentionally absent rather than faked.

## Verified in this build environment (Linux sandbox, no Windows/Tauri runtime available)

- Frontend: `npm install && npx tsc --noEmit` → 0 errors. `npm run build` → succeeds, produces `dist/`.
- Backend: Rust module logic (error types, DB pool/migrations, system-metrics collection against the real `sysinfo`/`rusqlite` APIs) was checked for API-correctness against pinned crate versions. Full `cargo check` of the Tauri binary could **not** be run here because this sandbox's apt-provided `rustc` (1.75) predates the MSRV of Tauri v2's dependency tree (needs a modern stable toolchain, e.g. via `rustup`, which any real dev machine will have).

## What needs runtime verification on an actual Windows machine

- `cargo tauri dev` / `cargo tauri build` with a current Rust toolchain (`rustup update stable`).
- That `sysinfo` reports plausible values for CPU/RAM/disks on the target Windows version.
- Bundler output (`msi`/`nsis`) actually produces an installable package — untested here.

Everything under `src-tauri/src/**` other than the `windows` crate dependency declaration in `Cargo.toml` is plain cross-platform Rust; nothing Windows-specific has been written into the code yet (that starts with Feature 1: Installed Applications, which needs the Registry APIs).

## Getting started (on Windows, with Rust + Node installed)

```powershell
npm install
npm run tauri dev
```

## Architecture

- `src/` — React + TypeScript frontend (Vite, Tailwind, shadcn-style components, TanStack Query, react-router).
- `src-tauri/src/commands/` — one module per feature area, each exposing `#[tauri::command]` functions. Only `system.rs` exists so far.
- `src-tauri/src/db/` — SQLite connection pool (r2d2) + migration runner. Schema in `src-tauri/migrations/0001_init.sql` covers tables for every planned feature so later work doesn't require repeated migrations.
- `src-tauri/src/logging/` — `tracing` initialized to a daily-rotating file under `%APPDATA%/Sentinel/logs`.
- `src-tauri/src/error.rs` — single `SentinelError` type returned by all commands, serialized to the frontend as a string message.

## Database

SQLite file at `%APPDATA%/Sentinel/sentinel.db`. Migrations are tracked in a `schema_migrations` table and applied idempotently at startup.
