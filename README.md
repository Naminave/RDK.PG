# RDK.PG

Static, browser-based workbench for inspecting game disc images and standalone assets. Files are read locally in the browser; this app does not upload them.

## Live App

- **GitHub Pages:** https://naminave.github.io/RDK.PG/

## How It Works

1. Select a disc image (`.bin`, `.img`, or `.iso`) or a supported standalone asset.
2. The browser reads the selected file locally and prepares the available asset views.
3. Inspect assets in the 2D, 3D, audio, video, and animation workspaces.

Optional URL parameters (`index.html` and standalone `embed.html`):

- `?preset=<id>` or `#/preset/<id>` — Select a preset entry defined in `presets.json`.
- `?config=<url>` — Load a specific `config.json` conforming to `rdk-playground-config/v3` (`schema_version: 3`).
- `?parser=<url>` — Override the ES module parser URL exporting `{ id, version, platform, canMount, mount }`.
- `?file=<https-url>` — Open a remote disc image (`.bin` with CORS + HTTP `Range` / `206`, or up to 96 MB fallback), standalone media, or PLOTSuite bundle.
- `?asset=<name>` / `?type=3d|2d|audio|video|reader` — Focus a specific asset and viewer mode.
- `?mode=textured|flat|normals|wireframe` / `?bg=dark|slate|light` — Initial 3D render style and backdrop.
- `?expression=<index>` — Initial facial material expression index for 3D animated actors.
- `?board=<id>` / `?teleprompter=1` — Target board and Teleprompter mode when opening PLOTSuite bundles.
- `?experimental=1` — Enable experimental profiles/parsers inside embed/standalone sessions when explicitly requested.
- `?renderer=webgl2|webgpu` — Initial 3D renderer; WebGPU falls back to WebGL2 when unavailable or if initialization fails.
- `?ui=minimal|none` / `?open=0|1` / `?openUrl=<https-url>` — Customize minimal HUD and the independent `Open ↗` button on `embed.html`.
- `?origin=<https-origin>` — Restrict accepted `window.postMessage` command origins.

## Interface

- **Top bar:** Active module badge, BSO floating tray trigger (with live harmonic fluid wave & 3-bar EQ), catalog browser, Edge-Slide HUD panel toggles, disc loader, theme switcher (*Obsidian Carbon* + 5 palettes / Light), and language switcher (`ES` / `EN` / `PT-BR`).
- **Left Edge-Slide HUD (`#pane-left`):** Live **Hierarchy** (Parent/Child scene graph with non-truncating long identifiers, highlight-on-select, collapse, and visibility toggles).
- **Center viewport & Slide Bottom Dock:** Three.js `0.172.0` full-bleed viewport (`WebGPU` with automatic `WebGL2` fallback), **Quick Edge-Slide HUD** (`#vp-slide-hud` scoped strictly to 3D camera/projection/bounds), **Dual-Mode 3D Picture-in-Picture** (OS Document PiP adopting the live 3D mount or interactive Docked Mini-PiP), smooth slide **Bottom Dock** (unified **Assets**, **Textures**, **Animation**, **Audio Player**), dedicated **Audio** & **Video / UI** views, and clean drop overlay with dynamic game branding card (`#drop-branding-card`).
- **Animation controls:** The FPS dropdown uses the profile default and configured manual FPS options. It is locked until **Manual FPS** is enabled; turning it off restores the default. Pause, expression selector (`#m3a-expression`), and frame scrubber remain independent; 2D animated sprites expose playback transport controls in both the lightbox and `embed.html`.
- **Right Edge-Slide HUD (`#pane-right`):** Collapsible **Inspector** & **Settings** with horizontal tab transition (DoubleSide, grid, wire overlay, HUD opacity slider, GPU solid/no-anim performance profiles, custom local/remote metadata and parser URL loader, soft runtime reload, cache purge, and the **Dev Diagnostics** toggle).
- **Texture inspector:** The texture strip can overlay PSX UV0 triangles and follows active UVs when material tracks change a model frame.
- **Dev Diagnostics (hidden by default):** Enabling *Settings → 3D Viewport → Dev diagnostics* reveals runtime diagnostics and **Metadata Studio** (dependency graph, SHA-256 verification status, unified asset table, and JSON export).
- **Share / Embed:** Available from the 3D HUD, 2D lightbox, Audio Deck, and Inspector to generate shareable `embed.html` links and `<iframe>` snippets forwarding active expression, board, teleprompter, and experimental parameters while never leaking local `blob:`/`local:`/`inline:` resources.
- **Internal code architecture:** Frontend subsystems (`core/*`, `runtime/*`, `editor/*`) are registered in `rdk-pg-modules.json` and managed by `core/moduleRegistry.js` so hot-reloadable code and catalogs refresh without full page reloads, while shell-level updates trigger clean Service Worker + cache updates (`sw.js`).

### Experimental transcript authoring

`Settings → Experimental → Show experimental PLOTSuite tools` is off by default. Transcript JSON files can still be loaded for reading; when the toggle is off, editing tools and experimental catalog entries remain hidden. The `.plottheme.json` importer applies a theme to PlayGround's Appearance settings; it is separate from transcript editing.

## Scope

This repository contains the browser workbench, its embed host, and its user-facing asset inspection workflows. It does not host game disc images or converted game assets. Related companion packages include `RDK.PG.Modules` (parsers/schemas), `RDK.PG.Configs` (declarative profiles), and the upcoming [`RDK.Generate`](../RDK.Generate/README.md) scaffold (static decompiler — not yet published).

## Licensing

No license file or license declaration is present in this repository.
