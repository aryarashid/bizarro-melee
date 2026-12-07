# Bizarro Melee

A browser platform fighter with Melee-style physics. 28 parody fighters, 29 stages, up to 4 players on one machine. 3D WebGL with a 2D fallback, and no build step.

## Play

**In the browser:** https://bizarro-melee.vercel.app

**Locally** (needs only Python 3):

```bash
git clone https://github.com/aryarashid/bizarro-melee.git
cd bizarro-melee
python3 -m http.server 4173 --bind 127.0.0.1 --directory web
```

Then open http://127.0.0.1:4173/ and press **Quick Fight**.

## Controls

| Action  | Player 1 keyboard | Player 2 keyboard |
| ------- | ----------------- | ----------------- |
| Move    | WASD              | Arrow keys        |
| Jump    | W, Space or I     | Right Shift       |
| Attack  | J or Z            | `.` (period)      |
| Special | K or X            | `/` or `,`        |
| Shield  | L, Left Shift or C | `'` (quote)      |
| Grab    | U, E or V         | `;`               |
| Pause   | Esc or Enter      | Numpad Enter      |

Gamepads (Xbox, PlayStation, Switch, GameCube adapters, 8BitDo) and on-screen touch controls also work. **Controller & Combos** on the title screen lists the controls and lets you rebind keys and controller buttons.

## What's in it

- **28 fighters**, each with 4 costumes, illustrated portraits, Blender-made 3D models (`web/assets/models/`) and their own specials. Physics covers knockback, hitlag, DI/SDI, short hops, L-canceling, wavedashing and ledge options.
- **29 stages plus 2 special arenas**, with slopes, moving platforms, stage gimmicks and 5 battle themes.
- **Modes**: VS Stock, VS Time (with Sudden Death), Team Battle, Classic Arcade with a boss fight, 9 Event Matches, Break the Targets, Home-Run Derby, Multi-Man Brawl, Training Lab, and 2-player online lobbies when hosted on dpad.games.
- **Settings** to turn off screen shake and hit flash.
- **Offline**: the standalone web build makes no external network requests. When hosted on [dpad.games](https://dpad.games), optional platform features (online multiplayer lobbies, cloud saves, stats, achievements, and leaderboards) communicate through the host platform SDK. It also ships as a self-contained ZIP (`dist/bizarro-melee-dpad.zip`) packaged for [dpad.games](https://dpad.games).

## Build and verify

There is no `package.json`. The build uses Python 3 and the checks use Node (tested on Node 22) with Playwright.

```bash
# Build the dpad.games ZIP (writes dist/bizarro-melee-dpad.zip)
python3 scripts/build-dpad.py

# One-time: install Playwright and its Chromium (node_modules/ is gitignored)
npm install --no-save playwright
npx playwright install chromium

# Run unit, simulation and sandboxed browser checks; screenshots go to /tmp/bizarro-proof
node scripts/verify-dpad.mjs /tmp/bizarro-proof
```

If Playwright is installed somewhere else, point to it with `PLAYWRIGHT_MODULE=/path/to/node_modules/playwright`. Without Playwright, the script runs the unit and simulation checks and skips the browser proof.

See `web/ARCHITECTURE.md` for how the code is laid out.
