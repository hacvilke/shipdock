// shipdock_skill — loads a ShipDock skill playbook (ECC-style progressive disclosure).
// Runs locally: no bridge, no network. Returns the skill body for the model to follow.
import { getSkill, listSkills } from "../skills.js";

export function skillTools() {
  return [
    {
      name: "shipdock_skill",
      description:
        "Load a skill playbook (obby, character, UI/HUD, saves, monetization, visuals) BEFORE matching work; follow its exact tool sequences + contracts. See Skills list in system prompt.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Skill name from the Skills list (e.g. 'obby-course')" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      execute(args) {
        const name = String(args.name || "").trim();
        if (!name) return "ERROR: name is required. Available: " + listSkills().map((s) => s.name).join(", ");
        const body = getSkill(name);
        if (!body) {
          return (
            `ERROR: no skill named '${name}'. Available skills: ` +
            listSkills()
              .map((s) => s.name)
              .join(", ")
          );
        }
        return `Skill '${name}' playbook — follow it:\n\n${body}`;
      },
    },
  ];
}
