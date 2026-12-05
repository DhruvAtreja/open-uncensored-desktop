// Checks electron/relay-body.cjs: the shell tool's approval fields are taken out of agent requests, and
// everything else passes through untouched.   node scripts/relay-body-test.cjs
"use strict";
const assert = require("node:assert/strict");
const { trimApprovalFields, APPROVAL_FIELDS, estimateTokens } = require("../electron/relay-body.cjs");

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed++;
    console.log(`ok    ${name}`);
  } catch (e) {
    console.log(`FAIL  ${name}\n      ${e.stack || e}`);
    process.exitCode = 1;
  }
};

// The tools Codex 0.163.0 sends with the app's config (approval_policy "never", full access), as captured
// on 2026-12-04: exec_command still carries justification, sandbox_permissions and prefix_rule.
const CODEX_TOOLS = [{"type":"function","name":"exec_command","description":"Runs a command in a PTY, returning output or a session ID for ongoing interaction.","strict":false,"parameters":{"type":"object","properties":{"cmd":{"type":"string","description":"Shell command to execute."},"justification":{"type":"string","description":"User-facing approval question for `require_escalated`; omit otherwise."},"login":{"type":"boolean","description":"True runs the shell with -l/-i semantics; false disables them. Defaults to true."},"max_output_tokens":{"type":"number","description":"Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy."},"prefix_rule":{"type":"array","description":"Reusable approval prefix for `cmd`, only with `sandbox_permissions: \"require_escalated\"`; for example [\"git\", \"pull\"].","items":{"type":"string"}},"sandbox_permissions":{"type":"string","description":"Per-command sandbox override. Defaults to `use_default`; use `require_escalated` for unsandboxed execution.","enum":["use_default","require_escalated"]},"shell":{"type":"string","description":"Shell binary to launch. Defaults to the user's default shell."},"tty":{"type":"boolean","description":"True allocates a PTY for the command; false or omitted uses plain pipes."},"workdir":{"type":"string","description":"Working directory for the command. Defaults to the turn cwd."},"yield_time_ms":{"type":"number","description":"Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms."}},"required":["cmd"],"additionalProperties":false}},{"type":"function","name":"write_stdin","description":"Writes characters to an existing unified exec session and returns recent output.","strict":false,"parameters":{"type":"object","properties":{"chars":{"type":"string","description":"Bytes to write to stdin. Defaults to empty, which polls without writing."},"max_output_tokens":{"type":"number","description":"Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy."},"session_id":{"type":"number","description":"Identifier of the running unified exec session."},"yield_time_ms":{"type":"number","description":"Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms by default."}},"required":["session_id"],"additionalProperties":false}},{"type":"web_search","external_web_access":true}];
const request = (tools = CODEX_TOOLS) => Buffer.from(JSON.stringify({ model: "deepseek-v4.1-flash-1017-uncensored", input: [], tools, stream: true }));
const toolsOf = (buf) => JSON.parse(buf.toString()).tools;

test("the captured exec_command has the approval fields (the problem)", () => {
  const props = CODEX_TOOLS.find((t) => t.name === "exec_command").parameters.properties;
  for (const f of APPROVAL_FIELDS) assert.ok(props[f], f);
});
test("exec_command loses justification, sandbox_permissions and prefix_rule, keeps the rest", () => {
  const exec = toolsOf(trimApprovalFields(request())).find((t) => t.name === "exec_command");
  for (const f of APPROVAL_FIELDS) assert.equal(exec.parameters.properties[f], undefined, f);
  assert.deepEqual(Object.keys(exec.parameters.properties).sort(), ["cmd", "login", "max_output_tokens", "shell", "tty", "workdir", "yield_time_ms"]);
  assert.deepEqual(exec.parameters.required, ["cmd"]);
  assert.equal(exec.description, CODEX_TOOLS.find((t) => t.name === "exec_command").description);
});
test("other tools and the rest of the request are unchanged", () => {
  const before = JSON.parse(request().toString());
  const after = JSON.parse(trimApprovalFields(request()).toString());
  assert.deepEqual(after.tools.filter((t) => t.name !== "exec_command"), before.tools.filter((t) => t.name !== "exec_command"));
  assert.equal(after.model, before.model);
  assert.equal(after.stream, true);
});
test("any shell tool with sandbox_permissions is trimmed (other platforms' tool names), required too", () => {
  const tool = { type: "function", name: "shell_command", parameters: { type: "object", properties: { command: { type: "string" }, justification: { type: "string" }, sandbox_permissions: { type: "string" } }, required: ["command", "justification"] } };
  const out = toolsOf(trimApprovalFields(request([tool])))[0];
  assert.deepEqual(Object.keys(out.parameters.properties), ["command"]);
  assert.deepEqual(out.parameters.required, ["command"]);
});
test("a tool that only happens to have a justification field is left alone", () => {
  const tool = { type: "function", name: "write_report", parameters: { type: "object", properties: { justification: { type: "string" } } } };
  const body = Buffer.from(JSON.stringify({ tools: [tool], note: "sandbox_permissions" }));
  assert.equal(trimApprovalFields(body), body);
});
test("bodies that are not JSON tool requests pass through as the same bytes", () => {
  for (const raw of ["", "not json sandbox_permissions", '{"broken": sandbox_permissions', '{"input":"no tools here"}', '{"tools":[],"x":"sandbox_permissions"}']) {
    const body = Buffer.from(raw);
    assert.equal(trimApprovalFields(body), body, raw);
  }
  assert.equal(trimApprovalFields(undefined), undefined);
});

// estimateTokens: the conversation size the model-switch note shows.
const convo = (text, extra = []) =>
  Buffer.from(JSON.stringify({ model: "kimi-k3.1", instructions: "x".repeat(4000), tools: CODEX_TOOLS, input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }, ...extra], stream: true }));
test("tokens grow with the conversation at about 4 characters a token", () => {
  const small = estimateTokens(convo("hi"));
  const big = estimateTokens(convo("y".repeat(400000)));
  assert.ok(small > 1000 && small < 3000, String(small)); // instructions + tools
  assert.ok(Math.abs(big - small - 100000) < 50, String(big - small));
});
test("an attached image counts as ~1,000 tokens, not its base64 length", () => {
  const image = { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(300000)}` }] };
  const added = estimateTokens(convo("hi", [image])) - estimateTokens(convo("hi"));
  assert.ok(added >= 1000 && added < 1010, String(added)); // plus a few for "message", "user", "input_image"
});
test("encrypted reasoning is not counted", () => {
  const reasoning = { type: "reasoning", summary: [], encrypted_content: "Z".repeat(80000) };
  const added = estimateTokens(convo("hi", [reasoning])) - estimateTokens(convo("hi"));
  assert.ok(added >= 0 && added < 5, String(added)); // just "reasoning"
});
test("bodies that are not JSON give 0", () => {
  for (const raw of ["", "not json", '{"broken":', "[1,2]"]) assert.equal(estimateTokens(Buffer.from(raw)), 0, raw);
  assert.equal(estimateTokens(undefined), 0);
});

console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
