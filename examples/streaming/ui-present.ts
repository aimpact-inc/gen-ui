import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "ui_present",
    label: "Present UI",
    description: "Submit one ordered array of A2UI v1.0 messages to the local display. Call exactly once.",
    parameters: Type.Object({
      messages: Type.Array(Type.Object({}, { additionalProperties: true }), { minItems: 1 }),
    }, { additionalProperties: false }),
    async execute() {
      return {
        content: [{ type: "text", text: "Received for local validation." }],
        details: {},
        terminate: true,
      };
    },
  });
}
