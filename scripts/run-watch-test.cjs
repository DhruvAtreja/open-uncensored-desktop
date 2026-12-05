// Checks electron/run-watch.cjs, which tells a stuck agent run from a busy one (2026-12-05: a Windows
// conversation sat on "Thinking" for over 1.5 hours with nothing in flight).
//   node scripts/run-watch-test.cjs
const assert = require("node:assert/strict");
const { createRunWatch } = require("../electron/run-watch.cjs");

let t = 0;
const now = () => t;
const tick = (ms) => (t += ms);
const STALL = 120_000;

// Silent with nothing in flight: stalled only after the limit.
let w = createRunWatch({ stallMs: STALL, now });
tick(STALL);
assert.equal(w.stalled(), false, "not before the limit");
tick(1);
assert.equal(w.stalled(), true, "silent and waiting on nothing past the limit");

// A model request in flight is never a stall, however long it takes; its end restarts the clock.
t = 0;
w = createRunWatch({ stallMs: STALL, now });
const end = w.requestStarted();
tick(10 * STALL);
assert.equal(w.stalled(), false, "waiting on the model");
end();
end(); // ending twice counts once
tick(STALL);
assert.equal(w.stalled(), false, "clock restarted when the reply ended");
tick(1);
assert.equal(w.stalled(), true, "then silent past the limit");
assert.equal(w.requests, 1);

// A running command or MCP tool is never a stall; a plan's todo_list item (open all turn) does not count.
t = 0;
w = createRunWatch({ stallMs: STALL, now });
w.event({ type: "item.started", item: { id: "c1", type: "command_execution" } });
w.event({ type: "item.started", item: { id: "m1", type: "mcp_tool_call" } });
w.event({ type: "item.started", item: { id: "p1", type: "todo_list" } });
tick(10 * STALL);
assert.equal(w.stalled(), false, "tools running");
w.event({ type: "item.completed", item: { id: "c1", type: "command_execution" } });
tick(10 * STALL);
assert.equal(w.stalled(), false, "one tool still running");
w.event({ type: "item.completed", item: { id: "m1", type: "mcp_tool_call" } });
tick(STALL + 1);
assert.equal(w.stalled(), true, "the plan alone does not keep the run alive");

// Events and reply bytes are signs of life.
t = 0;
w = createRunWatch({ stallMs: STALL, now });
tick(STALL - 1);
w.event({ type: "turn.started" });
tick(STALL - 1);
w.activity();
tick(STALL);
assert.equal(w.stalled(), false, "each sign of life restarts the clock");

// reset() starts the next attempt clean: the dead attempt's request ending late changes nothing.
t = 0;
w = createRunWatch({ stallMs: STALL, now });
const late = w.requestStarted();
w.event({ type: "item.started", item: { id: "c2", type: "command_execution" } });
w.reset();
assert.equal(w.requests, 0, "requests counted per attempt");
late();
const next = w.requestStarted();
tick(10 * STALL);
assert.equal(w.stalled(), false, "the new attempt's request is still in flight");
next();
tick(STALL + 1);
assert.equal(w.stalled(), true, "the dead attempt's command does not keep the new one alive");

console.log("PASS: run-watch tells stuck runs from busy ones");
