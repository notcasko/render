# FGO NP Renderer

A client-side web application for downloading, parsing, skinning, and rasterizing Fate/Grand Order (FGO) Noble Phantasm 3D character and weapon models directly in the browser.

---

## Features

- **In-Browser UnityFS Unpacking**: Reads and parses binary UnityFS asset bundles client-side.
- **WASM Texture Decoding**: Decodes ASTC, ETC, Crunch, and DXT textures in the browser via WebAssembly (`texture2ddecoder`).
- **Exact Software CPU Rasterizer**: Implements the reference Python/Numba software rendering loop with back-to-front triangle depth sorting, alpha-weighted bilinear texture filtering, and Porter-Duff Over compositing.
- **32-Bit Lossless Animated PNG (APNG)**: Exports multi-frame animation sequences to high-fidelity 32-bit truecolor APNG (or 8-bit palette GIF) with zero color degradation.
- **Camera Autofocus & Transparent Trimming**: Automatically frames characters across animations and provides ImageMagick-equivalent transparent border trimming.
- **Interactive Viewport**: 60 FPS hardware-accelerated canvas panning, mouse wheel zooming, 100% pixel inspection, and fit-to-screen toggle.
- **Real-Time Streaming Logs**: Non-blocking asynchronous rasterization streaming live step progress without freezing the UI.

---

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v18 or newer recommended)
- `npm`

### Installation

```bash
npm install
```

### Development Server

```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173) in your browser.

### Experimental NP sequence for 406000

Load the local `406000` bundle or download it in the app. Loading this bundle
starts fetching its timeline and opening servant model from Atlas Academy.
Choose **Clip & NP format** and **WebP Mode** in Render Parameters before
clicking **NP Sequence**. The shared controls default to Compact HQ for
`406000` unless you have already chosen a mode. Compact WebP uses quality
80 for NP and 95 for clips, both with lossless alpha. Lossless WebP and
APNG are available for both.

**NP opening** defaults to **White**. Select **Transparent** to show the
servant from the first frame without the opening white fade. The closing
fade, sequence duration and individual clips are unchanged.

The canvas shows frames as they encode. **Pause** freezes the preview while
encoding continues. The Fast Preview card returns when rendering finishes.
The completed animation loops, appears in history, and shows its file size
on **Save**. Saving downloads those exact bytes. Changing settings affects
the next render. For a smaller file, choose a smaller widescreen size such
as 480 × 270 before rendering.

- `sequence.ts` renders all 720 frames once. Preview speed depends on the
  device. The completed animation runs for 24 seconds at 30 fps.
- `sequencer.ts` uses the separate `NoblePhantasm/Sequence/406000` bundle.
  Its 29 tracks contain 185 events. Clip names repeat across rigs, so each
  rig resolves its own SimpleAnimation references and start/stop times.
  The cut-in body plays clips 3, 4, 6 and 7. FoxNeck plays 3 and 4 independently.
- `sceneRasterizer.ts` draws the battle and cut-in camera passes, then applies
  the fade. It uses WebGL2 when available and falls back to CPU rendering.
  CPU rendering can take several minutes even at low resolutions.

The result is experimental. Neck placement during the close-up, reflection
of the main model, camera shake, particle simulation and custom shaders
are approximations. The scene does not supply the enemy party or complete
battle stage. The game DLL is not required.

Run `node --test tests/sequence.test.mjs` with Node 24 for asset-free tests.
To include the integration test, set `NP406000_DIR` to a directory with
the NP bundle named `406000`, the Atlas timeline named `events406` and the
servant bundle named `actor406`. The test uses local files only.

### Cutting parts from clips and NP sequences

After rendering, open **Undress / Cut Parts** on the right. The current result
determines whether you edit the clip or the NP. Each has its own cuts.
Choose a texture tab to work on a single atlas, or use **All textures**.
The search field remembers its text for this browser tab.

- Click a part to toggle it. NP character parts follow their mesh throughout
  the sequence. A particle entry controls one emitter on that texture across
  all frames, including its animated sprites.
- **Hide Filtered**, **Show Filtered**, and **Invert** affect only the current
  texture, search results and visibility filter. To hide a whole texture,
  select it, clear the search, choose **All**, then **Hide Filtered**.
- Press **Render NP** or **Render** to apply. **Cancel** discards pending edits.
  To restore everything, clear the search, choose **All textures** and **All**,
  then **Show Filtered** and render again.

### Production Build

```bash
npm run build
```

The compiled assets will be generated in the `dist/` directory.

---

## Tech Stack

- **Framework**: React 19 + TypeScript
- **Bundler**: Vite
- **Styling**: Tailwind CSS v4
- **Image Encoders**: `upng-js` (Lossless APNG), `gifenc` (GIF)
- **Texture Decoder**: WebAssembly (`texture2ddecoder.wasm`)
