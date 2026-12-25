# VisionPilot (`dsh-go-vision-pilot`)

A pure-vision touch-screen agent tool for **dsh-go on Android (local engine)**. Its action schema, 0–1000 relative coordinate grid, `effect` side-effect gating, and anti-repeat checks are adapted from the headless runner concepts of [Opensky](https://github.com/saadkamal/opensky) (MIT).

## What it is for

Operates Android apps via **screenshots → vision model grounding (0–1000 grid) → touch input** when the UI accessibility tree cannot expose buttons or text:

- **Games**: tapping in-game buttons or dialogs in self-rendered 2D/3D UIs.
- **Closed / canvas-rendered screens**: full-screen video players or custom-rendered views with sparse accessibility nodes.
- **Visual-only apps**: maps, canvases, image-heavy layouts where icons matter more than text labels.

## What it is NOT for (please read)

- **Normal list / settings / chat / article screens with readable accessibility nodes**: use dsh-go's built-in native phone-control tools (`screen` + `tap` / `run`) instead. Native control-tree grounding is much faster and more precise than screenshot + VLM inference.
- **Live-moving content (videos, animations)**: the screen may change between capture and model inference, triggering the app's "screen changed near target" anti-misclick protection. The plugin mitigates this with fresh capture right before dispatch, retries, and scroll fallback, but cannot guarantee hitting fast-moving targets.
- **Fully unattended high-stakes tasks**: do not use it for automatic payments or bulk deletions.

## Real-world benchmark note

Tested on dsh-go 2.3.3 (Android 16):
- The full loop works: open target app → capture → vision model (`deepseek-v4.1-flash` via WorkBuddy) plans coordinates → native tap/swipe executes.
- It is **not faster** than native accessibility control on normal apps. Its value is **fallback coverage on inaccessible screens**, not speed.

## Safety model

- Whitelisted touch actions only (`tap`, `long_press`, `swipe`, `text`, `key`, `wait`, `done`).
- Every planned batch carries per-step `effect` labels (`none`, `send`, `delete`, `pay`, `agree`, `move`, `run`). Any batch containing non-`none` risk classes pauses with `need_confirmation` so the assistant must ask the user in chat before continuing.
- Repeated identical batches trigger an anti-loop guard.
- All screen capture and touch dispatch go through the native dsh-go phone bridge, preserving system confirmations, privacy-screen restrictions, and DSH self-screen protection.

## Requirements

- Android local engine in dsh-go with phone control (accessibility) enabled.
- `dsh-go-workbuddy` plugin installed and signed in, with image input enabled for the vision model used (defaults to `deepseek-v4.1-flash`; override with the `model` argument).

## Install & use

1. Install via **Settings → Plugins → Import locally** (`从本地导入`) using the packed `.tgz` (requires `dsh.bundle`), then restart the engine once for new plugins.
2. Just ask in chat: e.g. *"Use vision control to tap the continue button in this game."* The assistant calls `vision_pilot_step` and runs the loop autonomously, pausing to ask you in chat before sensitive actions.
