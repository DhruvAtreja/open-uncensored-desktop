// Tells a stuck agent run from a busy one (main.cjs startAgent).
//
// 2026-12-05: a Windows user's conversation showed "Thinking" for over 1.5 hours. The API got the turn's
// first request, saw the app drop it within 8 seconds, and then heard nothing more from that conversation:
// the agent process was still alive (the window stays busy until it exits) but was neither asking the model
// nor running a tool, and nothing in the app noticed.
//
// An agent run is always waiting on something: a model request (through the relay, main.cjs relayRequest)
// or a tool it started (a command, an MCP tool such as images or the web). Between those, Codex only does
// local work that takes milliseconds. So a run that has had neither in flight, and has said nothing, for
// STALL_MS has stopped, and main.cjs ends it and starts it again from the saved conversation.
// Plain Node, no Electron: scripts/run-watch-test.cjs checks it.
"use strict";

const STALL_MS = 120_000;

// Items that are work in progress between item.started and item.completed. Others (a plan's todo_list stays
// "started" for the whole turn; messages and reasoning arrive complete) say nothing about waiting.
const WAITING_ITEMS = new Set(["command_execution", "mcp_tool_call", "web_search"]);

function createRunWatch({ stallMs = STALL_MS, now = Date.now } = {}) {
  let last = now();
  let inflight = 0; // relay requests not yet answered in full
  let requests = 0; // relay requests this run has made
  let generation = 0; // bumped by reset(): a dead attempt's requests ending late do not count
  const running = new Set(); // ids of tool items started and not completed

  return {
    /** Any sign of life: an event from the agent, bytes of a model reply. */
    activity() {
      last = now();
    },
    /** A model request starts through the relay; call the returned function once when it ends, however it ends. */
    requestStarted() {
      inflight++;
      requests++;
      last = now();
      const gen = generation;
      let done = false;
      return () => {
        if (done || gen !== generation) return;
        done = true;
        inflight--;
        last = now();
      };
    },
    /** An event line from the agent (codex exec --json). */
    event(ev) {
      last = now();
      const item = ev && ev.item;
      if (!item || !WAITING_ITEMS.has(item.type)) return;
      if (ev.type === "item.started") running.add(item.id);
      else if (ev.type === "item.completed") running.delete(item.id);
    },
    /** Whether the run has been waiting on nothing, and silent, for longer than stallMs. */
    stalled() {
      return inflight === 0 && running.size === 0 && now() - last > stallMs;
    },
    /** Model requests made so far: 0 means the run never started its turn. */
    get requests() {
      return requests;
    },
    /** For the next attempt of the same run: forget the dead process's state. */
    reset() {
      generation++;
      last = now();
      inflight = 0;
      requests = 0;
      running.clear();
    },
  };
}

module.exports = { createRunWatch, STALL_MS, WAITING_ITEMS };
