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

// Roughly how many tokens the model has to read before it can answer a request: the instructions, the
// tools and the whole conversation, at about 4 characters a token, and ~1,000 tokens for each attached
// image (sent as a data: URL, whose characters are not tokens). Reasoning the API returned encrypted is
// not counted. Only for telling the user how much a model switch makes the next reply read again (main.cjs
// relayRequest, "live.size"): billing uses the API's own count.
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKENS = 1000;

/** The estimated prompt tokens of a /responses request body, or 0 when it is not one. */
function estimateTokens(body) {
  if (!body || !body.length || body[0] !== 0x7b /* { */) return 0;
  let json;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return 0;
  }
  if (!json || typeof json !== "object") return 0;
  let chars = 0;
  let images = 0;
  const walk = (value, key) => {
    if (typeof value === "string") {
      if (key === "encrypted_content") return;
      if (value.startsWith("data:") && /^data:[\w/+.-]+;base64,/.test(value.slice(0, 80))) images++;
      else chars += value.length;
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v, key);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    }
  };
  walk(json.instructions);
  walk(json.input);
  // Tool definitions reach the model as their JSON schema, names and all.
  if (Array.isArray(json.tools)) chars += JSON.stringify(json.tools).length;
  return Math.round(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKENS;
}

module.exports = { trimApprovalFields, APPROVAL_FIELDS, estimateTokens };
