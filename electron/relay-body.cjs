// Agent requests as the relay (main.cjs relayRequest) forwards them to the API.
//
// Codex offers the model a shell tool (exec_command) with sandbox approval fields: justification,
// sandbox_permissions and prefix_rule. The app runs the agent with full access and no approvals, so they
// do nothing, and Codex 0.163.0 keeps them in the tool whatever the config says (approval_policy = "never",
// no feature flag drops them). Models fill them anyway: DeepSeek sends "justification": "" and Codex rejects
// the call ("`justification` requires an explicit `sandbox_permissions`"), a wasted turn each time
// (2026-12-04: 6 of 75 commands in one run). So they are taken out of the tool before the model sees it.
// Plain Node, no Electron: scripts/relay-body-test.cjs checks it.
"use strict";

const APPROVAL_FIELDS = ["justification", "sandbox_permissions", "prefix_rule"];

/**
 * The request body with the approval fields removed from every function tool that has them (the shell
 * tool on any platform). Anything that is not a JSON body with tools, or has none of those fields, is
 * returned as it came, byte for byte.
 */
function trimApprovalFields(body) {
  if (!body || !body.length || body[0] !== 0x7b /* { */ || !body.includes("sandbox_permissions")) return body;
  let json;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return body;
  }
  if (!Array.isArray(json.tools)) return body;
  let changed = false;
  for (const tool of json.tools) {
    const params = tool && tool.type === "function" ? tool.parameters : null;
    const props = params && params.properties;
    if (!props || !props.sandbox_permissions) continue;
    for (const field of APPROVAL_FIELDS) delete props[field];
    if (Array.isArray(params.required)) params.required = params.required.filter((f) => !APPROVAL_FIELDS.includes(f));
    changed = true;
  }
  return changed ? Buffer.from(JSON.stringify(json)) : body;
}

module.exports = { trimApprovalFields, APPROVAL_FIELDS };
