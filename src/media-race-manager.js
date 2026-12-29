import { P2P_CONNECT_TIMEOUT_MS } from './fallback-policy.js';

const VDO_DELAY_MS = 3_000;
const P2P_TIE_WINDOW_MS = 250;
const STABILITY_GUARD_MS = 1_000;
let nextGeneration = 1;

const otherRoute = route => route === 'p2p' ? 'vdo' : 'p2p';

export function createMediaRaceCoordinator({ startVdo, onSelected, cleanup, onExhausted, onWinnerFailed }) {
  const playable = new Map();
  const failed = new Set();
  let selected = null;
  let stable = false;
  let vdoStarted = false;
  let closed = false;
  let deadlineExpired = false;
  let vdoTimer, tieTimer, stabilityTimer, deadlineTimer;

  function close(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(vdoTimer);
    clearTimeout(tieTimer);
    clearTimeout(stabilityTimer);
    clearTimeout(deadlineTimer);
    playable.clear();
    cleanup('p2p', reason);
    cleanup('vdo', reason);
  }

  function exhaust(reason) {
    close(`race-exhausted:${reason}`);
    onExhausted();
  }

  function select(route) {
    clearTimeout(tieTimer);
    selected = route;
    stabilityTimer = setTimeout(() => {
      stable = true;
      clearTimeout(deadlineTimer);
      const loser = otherRoute(route);
      playable.delete(loser);
      cleanup(loser, 'race-loser-after-stability-guard');
    }, STABILITY_GUARD_MS);
    onSelected(playable.get(route));
  }

  function launchVdo() {
    clearTimeout(vdoTimer);
    vdoStarted = true;
    startVdo();
  }

  function start() {
    vdoTimer = setTimeout(launchVdo, VDO_DELAY_MS);
    deadlineTimer = setTimeout(() => {
      deadlineExpired = true;
      if (selected) return;
      if (playable.has('vdo')) select('vdo');
      else exhaust('timeout');
    }, P2P_CONNECT_TIMEOUT_MS);
  }

  function markPlayable(attempt) {
    const { route } = attempt;
    if (closed || stable || failed.has(route)) return;
    playable.set(route, attempt);
    if (route === 'p2p') clearTimeout(vdoTimer);
    if (selected) return;
    if (route === 'p2p' || failed.has('p2p')) select(route);
    else tieTimer = setTimeout(() => select('vdo'), P2P_TIE_WINDOW_MS);
  }

  function markFailed(route) {
    if (closed || failed.has(route)) return;
    const other = otherRoute(route);
    failed.add(route);
    playable.delete(route);
    if (stable) {
      if (route === selected) onWinnerFailed(route, failed.has(other));
      return;
    }
    if (route === 'vdo') {
      clearTimeout(vdoTimer);
      clearTimeout(tieTimer);
    }
    if (route === selected) {
      clearTimeout(stabilityTimer);
      selected = null;
    }
    if (selected) return;
    if (playable.has(other)) select(other);
    else if (failed.has(other)) exhaust('both-failed');
    else if (deadlineExpired) exhaust('timeout');
    else if (route === 'p2p' && !vdoStarted) launchVdo();
  }

  return {
    generation: nextGeneration++,
    get racing() { return !closed && !selected && !playable.size; },
    start, markPlayable, markFailed, close,
  };
}
