---
name: lmo-audio-release-build
description: Build, package, and verify this repository's Windows desktop, local engine, and web releases. Use when building public GitHub Actions candidates, packaging portable releases or updates, or checking the release flow.
---

# LMO Audio Release Build

Use this skill only inside this repository. The repository folder name can differ between PCs; use the current repository root, not a hard-coded absolute path. Stay Windows-native.

## User-Facing Package Names

Use `업데이트 패키지` for an existing-install update and `신규 설치 패키지` for a new-PC/new-folder setup. ZIP is the archive format, not the package purpose. Do not label the latter as `전달 ZIP`, `전달용 슬림 zip`, or `handoff zip` in reports. Keep technical identifiers (`package:handoff`, scripts, paths, and schema fields) unchanged.

The core app/backend files largely overlap. The update package preserves existing settings, models, and records and includes update/verification scripts. The current slim new-install package supplies default settings and the diarization model; Whisper, the Ollama executable, and Ollama summary model data must be prepared separately. Do not imply that it is ready for fully offline analysis immediately after extraction.

## Build Scope

For a public release in this Windows checkout, use the GitHub Actions handoff under `AGENTS.md`. The local portable workflow below applies only to in-scope local builds and allowed packaging environments.

## Public GitHub Actions Handoff

1. Dispatch the reviewed `main` commit with the target and engine version specified in [the release checklist](../../../docs/release-checklist.md#github-actions-후보-사전-검사와-전송-복구). Keep the candidate SHA and run attempt with the result.
2. For `engine` and `both`, run the lightweight Windows Shell check before build dependencies, models, and packaging. Follow it with actual installation, upgrade, and data-preservation checks on the completed installer.
3. If the transfer is interrupted, let the sender retry the affected part or R2 read-back using the verified file or existing object from the same run attempt. Check the outcome and hash before considering another dispatch. The repository is public, so keep installer and desktop archives out of GitHub Actions artifact storage. If the run ends before R2 verification succeeds, follow the checklist for a new candidate.
4. Review build and transfer failures monthly. Use the project's checklist to record repeated symptoms, their confirmed cause, and evidence that the remedy works. Keep the release approval and downstream verification separate from this review.

Treat an unqualified request such as "build", "release build", "portable build", or "make it runnable for normal users" as a user-ready portable desktop release.

Do not use `corepack pnpm --dir desktop-app build` for that request. It only creates Vite web assets and does not update the executable, sidecar, models, or `releases\lmo_audio`.

If the request implies sharing, handoff, company delivery, another PC, or a zip file, the normal transfer artifact is the slim new-install package (`신규 설치 패키지`, ZIP), not the full `releases\lmo_audio` folder. Build and verify the clean portable folder first, then run `corepack pnpm package:handoff` and report the zip path and size.

## Required Workflow

1. Read `AGENTS.md` and `docs\release-checklist.md`.
2. Run `git -c core.excludesFile= status --short --branch --untracked-files=all` and note whether the manifest will be dirty.
3. Build from the repository root:

```powershell
corepack pnpm build
```

4. If the root package script is unavailable, use the direct fallback:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build_user_release.ps1
```

5. Treat only `releases\lmo_audio` as the user-ready output. Treat `desktop-app\dist`, `desktop-app\src-tauri\target`, and `desktop-app\src-tauri\target\release\portable\lmo_audio` as intermediate outputs.
6. The build already runs the runtime smoke on its clean build folder and then checks `releases\lmo_audio` read-only. To recheck the deploy folder afterwards, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_portable.ps1 -PortableDir releases\lmo_audio -ExistingInstallation
```

Do not run the default runtime smoke against `releases\lmo_audio`: the folder can hold user records, and the smoke refuses it. Never delete records, logs, or settings to make a check pass.

7. Inspect `releases\lmo_audio\release-manifest.json` and report:
   - `commit`
   - `dirty`
   - frontend asset names
   - whether the manifest commit matches `git rev-parse HEAD`
8. If the user is likely to transfer the build to another PC, run `corepack pnpm package:handoff` and report the resulting `releases\handoff\lmo_audio_no_ollama_no_whisper_<commit>.zip` size separately from the full portable folder size.

## Manual Update Package

For an update, first complete the clean portable build and create the same-commit new-install ZIP with `corepack pnpm package:handoff`. Use that verified archive as the update source. The full build can contain extra root DLL copies that add about 141 MB to an update. Extract the trusted ZIP to a new, short, empty directory inside the worktree, e.g. `.tmp\s1`. Never use an installed or previously launched copy. Verify the extracted folder before packaging:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify_portable.ps1 -PortableDir .tmp\s1\lmo_audio -Handoff
corepack pnpm package:update -PortableDir .tmp\s1\lmo_audio
```

The package output is `releases\updates\lmo_audio_update_<commit>`. It must preserve the target PC's existing `models`, `backend\config.json`, `backend\outputs`, and `backend\temp`. Verify that the package does not contain `payload\models` or `payload\backend\config.json`.

`create_update_package.ps1` rejects stale portable builds by default: `release-manifest.json` must match current `HEAD`. Use `-AllowStale` only for local script tests.

For a local target-folder smoke test, apply the package with:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File releases\updates\lmo_audio_update_<commit>\update_lmo_audio.ps1 -TargetDir <existing-lmo_audio-folder>
```

## Before uploading desktop ZIPs

Use the verified project Python (3.11+) to run `scripts/check_desktop_zip_size.py <install.zip> [<update.zip>]` on the actual archives. Report both compressed sizes, changes from the current public packages, and duplicate DLL groups. Investigate any update at least as large as the install ZIP before staging it. Resolve listed, hash-matched copies at packaging time via the handoff flow. Keep unreviewed DLLs until loading is verified. Never delete libraries by filename alone. Do not ship a full build folder or include user data.

The size comparison supplements the release checklist. Verify archive contents, manifests, hashes and actual Nano-only and Whisper-only updates with saved records, playback and diarization. Recheck the final ZIP after any repack. Preserve an existing public download until the replacement passes verification.

## Failure Handling

- Use `backend\.venv-desktop\Scripts\python.exe` as the normal repeated release build Python. If it is missing or broken, prefer stopping and reporting the venv recovery command from the checklist. A local one-off build may use an explicitly supplied Python path only when its backend build requirements pass; call this out in the final summary and restore `.venv-desktop` before treating the setup as the clean repeated release path.
- If model markers are missing, stop and report the missing model folder or marker files.
- If Windows process inspection fails with access denied, prefer the script fallback or `Get-Process` when executable path is enough. Rerun with escalation only when command-line inspection is required. Do not switch to WSL.
- Treat a dirty manifest as a local test build unless the user explicitly accepts it. For a normal user-ready release, commit the release-script/docs changes first, rebuild without `-AllowDirty`, and verify that `manifest clean` passes.
- Do not leave dev servers running for release builds.

## Final Response

State whether the release is ready for a normal user PC, give the path `releases\lmo_audio`, and mention residual risk such as a dirty manifest or a clean-room zip test that was not performed.

For delivery/handoff work, lead with the new-install package (`신규 설치 패키지`, ZIP) path and size. Mention the full portable folder only as the local source/verification folder, because it includes large embedded model files and is not the usual transfer artifact.
