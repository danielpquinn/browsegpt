const Anthropic = require("@anthropic-ai/sdk");
const OpenAI = require("openai");

// MODEL_PROVIDER picks the backend: "anthropic" (default) or "openai".
// MODEL overrides the provider's default model.
const PROVIDER = (process.env.MODEL_PROVIDER || "anthropic").toLowerCase();
const DEFAULT_MODELS = {
  anthropic: "claude-haiku-4-5",
  openai: "gpt-5.4-mini",
};
const MODEL = process.env.MODEL || DEFAULT_MODELS[PROVIDER];

if (!DEFAULT_MODELS[PROVIDER]) {
  throw new Error(`Unknown MODEL_PROVIDER "${PROVIDER}"; use "anthropic" or "openai"`);
}

// Shape consumed by extension/main.js and extension/content.js.
const COMMAND_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reason", "step", "action"],
  properties: {
    reason: { type: "string" },
    step: { type: "string" },
    action: {
      type: "object",
      additionalProperties: false,
      required: ["action", "id", "value"],
      properties: {
        action: { type: "string", enum: ["CLICK", "NAVIGATE", "ENTER_TEXT", "DONE"] },
        id: { anyOf: [{ type: "integer" }, { type: "null" }] },
        value: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
    },
  },
};

const SYSTEM_PROMPT = `You drive a web browser, one action at a time, to accomplish a user's objective.

Each request is a JSON object with:
- objective: what the user wants done.
- url: the current page URL (may be truncated).
- previousSteps: short descriptions of the steps already taken, oldest first. The last one may or may not have succeeded; check the current page to tell.
- html: a simplified view of the page. Each line is \`{id} {ELEMENT} {text}\`, indented to show nesting, e.g. \`5 LINK Buy now\` or \`1 INPUT label=Search destinations, value=None\`. Only the first part of the page is included.

Respond with the single next action that makes the most progress toward the objective:
- CLICK: click element \`id\`. value is null.
- ENTER_TEXT: type \`value\` into element \`id\`, which must be an INPUT (or other text field).
- NAVIGATE: go to the absolute URL in \`value\`. id is null. Prefer this when you know the right site and the current page isn't useful.
- DONE: the objective is complete, or can't go further without the user (e.g. login, payment, or a choice only they can make). id and value are null; explain in reason.

Fields:
- reason: one or two sentences. Say what page this is, what has been done, and why this action comes next.
- step: a short imperative description of this action, e.g. "Search for Seattle listings". It becomes the next entry in previousSteps.
- action.id must be an id that appears in this request's html. Never invent ids.

Don't repeat a step that previousSteps shows already worked. If the same step appears several times in a row, it isn't working; try something else.

Example: objective "Book a place to stay in Seattle for February 22nd", previousSteps ["Navigate to airbnb.com"], html containing \`1 INPUT label=Search destinations, value=None\`:
{"reason": "This is the Airbnb home page with no destination entered. Next, search for Seattle.", "step": "Search for Seattle listings", "action": {"action": "ENTER_TEXT", "id": 1, "value": "Seattle"}}`;

const buildUserMessage = ({ previousSteps = [], url = "", html = "", objective = "" }) =>
  JSON.stringify({ objective, url, previousSteps, html });

let anthropic;
let openai;

const callAnthropic = async (userMessage) => {
  anthropic ??= new Anthropic();
  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 1024,
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: userMessage }],
    output_config: { format: { type: "json_schema", schema: COMMAND_SCHEMA } },
  });
  if (response.stop_reason !== "end_turn") {
    throw new Error(`Model stopped early: ${response.stop_reason}`);
  }
  const text = response.content.find((block) => block.type === "text");
  return text.text;
};

const callOpenAI = async (userMessage) => {
  // OPENAI_KEY is the variable name this project used originally.
  openai ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY || process.env.OPENAI_KEY });
  const completion = await openai.chat.completions.create({
    model: MODEL,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userMessage },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "browser_command", strict: true, schema: COMMAND_SCHEMA },
    },
  });
  const choice = completion.choices[0];
  if (choice.finish_reason !== "stop" || !choice.message.content) {
    throw new Error(`Model stopped early: ${choice.message.refusal || choice.finish_reason}`);
  }
  return choice.message.content;
};

// Returns the command as a JSON string, which the extension parses.
// Errors propagate so the caller returns a failure instead of a made-up action.
module.exports.getCommand = async (input) => {
  console.log(`v${input?.version || "1.0"} [${PROVIDER}/${MODEL}] ${input?.objective}`);
  const userMessage = buildUserMessage(input || {});
  const command = PROVIDER === "openai" ? await callOpenAI(userMessage) : await callAnthropic(userMessage);
  JSON.parse(command); // guard: never forward malformed JSON to the extension
  return command;
};

module.exports.SYSTEM_PROMPT = SYSTEM_PROMPT;
module.exports.COMMAND_SCHEMA = COMMAND_SCHEMA;
