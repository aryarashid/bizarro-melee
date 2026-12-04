// First-match keyboard controls cue for single-player Quick Fight.
// Pure presentation logic: no DOM access, no input capture, no storage writes.

export const KB_CUE_MIN_PLAYING_FRAMES = 120; // 2.0s readability floor once the player has moved and acted
export const KB_CUE_MAX_PLAYING_FRAMES = 360; // 6.0s of active (unpaused) play

const CORE_ACTIONS = ['jump', 'attack', 'special', 'shield'];
const DIRECTIONAL_JUMP_CODES = new Set(['KeyW', 'ArrowUp']);
// Screens reachable from the pause menu while the match is still alive.
const SUSPEND_SCREENS = new Set(['pause', 'controller', 'settings']);

const NAMED_CODES = {
  Space: 'Space', Enter: 'Enter', Escape: 'Esc', Tab: 'Tab', Backspace: 'Backspace',
  ShiftLeft: 'Shift', ShiftRight: 'R-Shift', ControlLeft: 'Ctrl', ControlRight: 'R-Ctrl',
  AltLeft: 'Alt', AltRight: 'R-Alt', MetaLeft: 'Meta', MetaRight: 'R-Meta', CapsLock: 'Caps',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
  Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\',
  BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Backquote: '`',
  NumpadAdd: 'Num +', NumpadSubtract: 'Num -', NumpadMultiply: 'Num *', NumpadDivide: 'Num /',
  NumpadDecimal: 'Num .', NumpadEnter: 'Num Enter',
};

export function formatKeyCode(code) {
  if (typeof code !== 'string' || !code) return '?';
  if (NAMED_CODES[code]) return NAMED_CODES[code];
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^Digit(\d)$/.exec(code);
  if (m) return m[1];
  m = /^Numpad(\d)$/.exec(code);
  if (m) return `Num ${m[1]}`;
  if (/^F\d{1,2}$/.test(code)) return code;
  return code;
}

const sameCodes = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((c, i) => c === b[i]);

/**
 * Builds the cue content from the live input config.
 * Mirrors InputManager.poll() for 1P: W / ArrowUp only jump through tap-jump,
 * so they are left out of the dedicated Jump keys and only shown while tapJump is on.
 */
export function buildKeyboardCue(config, defaults) {
  const binds = config?.keyBinds || {};
  const defBinds = defaults?.keyBinds || {};
  const custom = CORE_ACTIONS.some((action) => !sameCodes(binds[action], defBinds[action]));
  const first = (action) => (Array.isArray(binds[action]) && binds[action].length ? formatKeyCode(binds[action][0]) : null);

  const jumpKeys = [];
  if (config?.tapJump !== false) jumpKeys.push('W');
  const dedicated = (binds.jump || []).find((code) => !DIRECTIONAL_JUMP_CODES.has(code));
  if (dedicated) {
    const label = formatKeyCode(dedicated);
    if (!jumpKeys.includes(label)) jumpKeys.push(label);
  }

  const items = [
    { action: 'move', label: 'Move', keys: ['WASD', 'Arrows'] },
    { action: 'jump', label: 'Jump', keys: jumpKeys.length ? jumpKeys : ['Unbound'] },
    { action: 'attack', label: 'Attack', keys: [first('attack') || 'Unbound'] },
    { action: 'special', label: 'Special', keys: [first('special') || 'Unbound'] },
    { action: 'shield', label: 'Shield', keys: [first('shield') || 'Unbound'] },
    { action: 'pause', label: 'Pause', keys: ['Esc'] },
  ];
  const title = custom ? 'CUSTOM KEYS' : 'KEYS';
  const text = `${title}  ${items.map((it) => `${it.label} ${it.keys.join(' / ')}`).join(' · ')}`;
  return { custom, title, items, text };
}

/**
 * Tracks whether the cue should be visible. One instance lives for the whole session.
 * arm(match) is called only for a Quick Fight launch; any other match is never armed.
 */
export class KeyboardCueTracker {
  constructor() {
    this.shownThisSession = false;
    this.match = null;
    this.done = true;
    this.visible = false;
    this.playingFrames = 0;
    this.sawMove = false;
    this.sawAction = false;
    this.shownThisMatch = false;
  }

  arm(match) {
    this.match = match || null;
    this.visible = false;
    this.playingFrames = 0;
    this.sawMove = false;
    this.sawAction = false;
    this.shownThisMatch = false;
    this.done = !match || this.shownThisSession;
    return !this.done;
  }

  dismiss() {
    this.done = true;
    this.visible = false;
  }

  /**
   * ctx: { match, screen, inputMode, touchUi, p1Input?, advance? }
   * advance is true only once per simulated frame (after stepMatch), so the dwell
   * timer never moves while the match is paused or a menu is open.
   */
  update(ctx = {}) {
    if (this.done) return (this.visible = false);
    const { match, screen, inputMode, touchUi, p1Input, advance } = ctx;
    if (!match || match !== this.match || match.status === 'ended') {
      this.dismiss();
      return false;
    }
    if (screen !== 'match') {
      if (!SUSPEND_SCREENS.has(screen)) this.dismiss();
      return (this.visible = false);
    }
    if (inputMode !== 'keyboard' || touchUi) {
      // Before the cue has been seen (e.g. a touch laptop clicked with the mouse), wait for
      // a physical key. Once it has been seen, a switch to touch/gamepad ends it for good.
      if (this.shownThisMatch) this.dismiss();
      return (this.visible = false);
    }
    if (match.status !== 'intro' && match.status !== 'playing') return (this.visible = false);

    if (advance) {
      if (p1Input) {
        if (p1Input.moveX || p1Input.moveY) this.sawMove = true;
        if (p1Input.jumpPressed || p1Input.attackPressed || p1Input.specialPressed || p1Input.shieldPressed) this.sawAction = true;
      }
      if (match.status === 'playing') this.playingFrames++;
      if (this.playingFrames >= KB_CUE_MAX_PLAYING_FRAMES ||
          (this.playingFrames >= KB_CUE_MIN_PLAYING_FRAMES && this.sawMove && this.sawAction)) {
        this.dismiss();
        return false;
      }
    }
    this.visible = true;
    this.shownThisMatch = true;
    this.shownThisSession = true;
    return true;
  }
}
