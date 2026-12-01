// Small pure readings of a session for the renderer, kept apart from the DOM
// code so they can be tested in Node.

(function (root) {
  'use strict';

  const LOOP_ROUND = 3; // the same step this many times on one task: worth a look

  const teamState = (a) => (a.status === 'running' ? 'run' : a.status === 'failed' ? 'fail' : a.verdict || 'done');

  // The ask box is rebuilt only when a different request is at the front, so a
  // half-typed answer survives other agents' requests coming and going.
  function askKey(s) {
    const p = s.pending[0] || null;
    return p ? String(p.id) : null;
  }

  // The dots are redrawn only when this changes (a label or model can arrive late).
  function dotsKey(team) {
    return team.map((a) => `${teamState(a)}${a.round >= LOOP_ROUND ? '!' : ''}:${a.uid ?? ''}:${a.label || ''}:${a.model || ''}`).join('|');
  }

  // Who asked: a subagent's request names its task (its team row) when known, else its type.
  function askAgent(s, p) {
    const row = p.agentId ? (s.team || []).find((a) => a.id === p.agentId) : null;
    return (row && row.label) || p.agent || '';
  }

  // Subagents of the current piece of work, with finished ones that no longer fit the list.
  function teamCounts(s) {
    const t = s.team || [];
    const listed = t.filter((a) => a.status === 'running').length;
    return { running: listed + (s.teamGoneRunning || 0), done: t.length - listed + (s.teamGone || 0) };
  }

  function teamCountText(s) {
    const { running, done } = teamCounts(s);
    return `${running} running, ${done} done`;
  }

  const api = { LOOP_ROUND, teamState, askKey, dotsKey, askAgent, teamCounts, teamCountText };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.HuddleView = api;
})(typeof window !== 'undefined' ? window : globalThis);
