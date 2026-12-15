# Sentinel

**Sentinel** is a native Windows desktop system utility built with **Tauri v2, Rust, React, TypeScript, Tailwind CSS, and SQLite**. It unifies deep application discovery and uninstallation, leftover & cache sweeping, an interactive built-in Explorer & Disk Cleanup analyzer, a Registry cleaner & live hive editor, startup management, and a multi-layered safety/recovery system to reclaim disk space safely.

## Completed Features

### 1. System Health Dashboard (`/`)
- Live telemetry via `sysinfo`: CPU brand, core count, real-time CPU load, RAM & swap utilization, uptime, and per-volume disk usage bars.
- Composite Health Score breakdown (`Storage`, `Memory`, `Startup Load`, `System Hygiene`) driven by live system metrics and SQLite scan state.
- Quick action links into Disk Cleanup, Built-in Explorer, Installed Apps, Leftovers, Registry, Startup, and Safety & Logs, plus direct drive **Browse in Explorer** navigation.

### 2. Deep App Discovery & Advanced Uninstaller (`/apps`)
- **5-Source Discovery** (`commands::apps`):
  - **Win32 Registry** (`HKLM` 64-bit, `HKLM\WOW6432Node`, `HKCU` Uninstall keys, including hidden `SystemComponent=1` entries).
  - **MSI Installers** (`WindowsInstaller=1` or `msiexec` uninstall strings).
  - **Microsoft Store / AppX** (`Get-AppxPackage`).
  - **WinGet** (`winget list --accept-source-agreements`).
  - **Portable & Downloaded Apps** (`Downloads`, `AppData\Local\Programs`, `Desktop`, `Portable` standalone `.exe` / folder apps hidden from Windows Settings).
- **Rich Inspection & Actions**: Source badges, hidden/system component toggle, bounded folder sizing, Launch, Modify/Repair, **Jump to Path** (opens Sentinel's built-in Explorer directly at the app's install location), and **Jump to Registry** (opens Sentinel's Registry Editor at the app's key).
- **Advanced Uninstaller**: Supports `Normal`, `Silent` (with `QuietUninstallString` or installer-specific heuristics for MSI/Inno/NSIS), and `Force` modes, plus Recycle Bin routing, Dry-Run simulation, optional System Restore Point, automatic `.reg` backup, and automatic post-uninstall leftover scanning.

### 3. Built-in Explorer & Disk Cleanup (`/explorer`)
- **Interactive File Explorer & Size Analyzer**:
  - Local drive usage bars and Quick Access pins (`Desktop`, `Downloads`, `Documents`, `AppData Local/Roaming`, `User Temp`, `Program Files`, `ProgramData`).
  - Back / Forward / Up navigation, clickable breadcrumbs, editable path address bar, hidden/system item toggle, instant filtering, bounded deep recursive search, on-demand parallel folder sizing (`Calculate folder sizes`), and proportional size visualization bars.
  - Accepts `?path=...` deep links from Apps, Leftovers, Startup, and Dashboard (**Jump to Path**), automatically resolving parent folders and highlighting file targets.
- **Disk Cleanup & Junk Scanner**:
  - Scans User Temp (`%TEMP%`), Windows Temp, Browser Caches (Chrome, Edge, Brave, Firefox), Crash Dumps & Minidumps, Thumbnail Cache (`thumbcache_*.db`), Windows Update Download cache, optional Developer Caches (`npm-cache`, `.cargo`, `pip`, `Yarn`), and Large Files (configurable MB threshold).
  - Bulk deletion routed through the Windows Recycle Bin (`SHFileOperationW` `FOF_ALLOWUNDO`) by default or permanent delete with explicit confirmation and Dry-Run preview.

### 4. Leftover & Cache Scanner (`/leftovers`)
- System-wide orphan sweep (`commands::leftovers`) across:
  - Unmatched folders in `AppData` (`Local`, `Roaming`, `LocalLow`), `ProgramData`, `Program Files`, and `Program Files (x86)`.
  - Stale temp caches in `%TEMP%` and `%SystemRoot%\Temp`.
  - Broken `.lnk` shortcuts across Desktop and Start Menu (`WScript.Shell` target validation).
  - Orphaned `App Paths`, dangling `Uninstall` install paths, and empty/orphaned `HKCU\Software` vendor keys.
  - Orphaned services (`HKLM\SYSTEM\CurrentControlSet\Services`) and broken non-Microsoft Scheduled Tasks.
- **Targeted App Sweep** (`scan_leftovers_for_app`) plus **Jump to Path** and **Inspect in Registry** actions.

### 5. Registry Inspector, Cleaner & Interactive Editor (`/registry`)
- **Registry Cleaner** (`registry_issues` table): Detects `broken_uninstall`, `broken_startup`, `dead_com` (CLSID `InprocServer32` / `LocalServer32`), `invalid_shell_ext`, `invalid_dll` (`SharedDLLs`), and `unused_key` entries, backing up target keys as `.reg` files before remediation.
- **Interactive Registry Explorer & Editor**: Browse `HKCU`, `HKLM`, `HKCR`, `HKU`, and `HKCC`; search keys/value names/value data; create keys; create/edit/delete values (`REG_SZ`, `REG_EXPAND_SZ`, `REG_DWORD`, `REG_QWORD`, `REG_MULTI_SZ`); export Windows Registry Editor Version 5.00 `.reg` backups (`reg.exe export` with pure-Rust UTF-16LE fallback); and inspect protected OS keys safely in read-only mode.

### 6. Startup Manager (`/startup`)
- Discovers and manages `Registry Run/RunOnce`, `Startup Folders` (with `.lnk` target resolution), `Scheduled Tasks` (Logon/Boot triggers), and third-party auto-start `Services`.
- Computes heuristic `impact_score` (`1..=100`), supports enable/disable toggling and safe deletion, and links directly into Explorer (**Jump to Path**) and Registry (**Jump to Registry**).

### 7. Safety & Recovery Center (`/safety`)
- Create Windows System Restore Points (`Checkpoint-Computer`) and list existing restore points (`Get-ComputerRestorePoint`).
- Configurable global safety guardrails (`use_recycle_bin`, `auto_reg_backup`, `dry_run_mode`) stored in SQLite `app_settings`.
- Protected filesystem path & registry hive/container allowlist (`src-tauri/src/safety.rs`) that blocks destructive operations against critical OS locations (`C:\`, `C:\Windows\System32`, `HKLM\SAM`, `HKLM\SYSTEM\CurrentControlSet\Control`, etc.).
- Searchable `.reg` Backup Vault (`registry_backups`) and full SQLite audit trail (`action_log`), plus rotating daily file logs under `%APPDATA%\Sentinel\logs`.

## Architecture

- **Frontend (`src/`)**: React 18, TypeScript, Vite, Tailwind CSS, TanStack Query, React Router v6, Lucide Icons, Vitest + React Testing Library, ESLint 9.
- **Backend (`src-tauri/src/`)**:
  - `lib.rs` — Tauri v2 builder, DB initialization, tracing guard, and command registration.
  - `safety.rs` — Protected path/registry guards, Win32 Recycle Bin (`SHFileOperationW`), bounded traversal, settings, and `action_log` helpers.
  - `db/mod.rs` + `migrations/` — `r2d2` SQLite connection pool (`%APPDATA%\Sentinel\sentinel.db`) with idempotent `0001_init.sql` and `0002_safety_and_backups.sql` migrations.
  - `commands/` — Async-wrapped (`tokio::task::spawn_blocking`) Tauri command modules: `system.rs`, `apps.rs`, `explorer.rs`, `leftovers.rs`, `registry.rs`, `startup.rs`, `restore.rs`.

## Development & Build

### Prerequisites (Windows)
- Node.js 20+ (verified with Node v24.22.0 / npm 11.19.1)
- Rust stable toolchain (`rustc` / `cargo` 1.100.0+)
- WebView2 Runtime (preinstalled on Windows 10/11)

### Run in Development
```powershell
npm install
npm run tauri dev
```

### Verification & Testing
```powershell
npx tsc --noEmit
npm run lint
npm test
npm run build

cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --all-targets
```

### Production Release & Windows Installers
```powershell
npm run tauri build
```
Produces:
- Release executable: `src-tauri/target/release/sentinel.exe`
- NSIS Installer: `src-tauri/target/release/bundle/nsis/Sentinel_0.1.0_x64-setup.exe`
- MSI Installer: `src-tauri/target/release/bundle/msi/Sentinel_0.1.0_x64_en-US.msi`
