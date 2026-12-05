import {teamPrompt} from '../agents/team-dialogue.ts';
import {employeePrompt} from '../agents/employee-dialogue.ts';
import { readFileSync } from "node:fs";

// Share the default used by the agent editor and fresh installations.
const defaults = JSON.parse(
  readFileSync(new URL("../agents/prompt-defaults.json", import.meta.url), "utf8"),
) as { custom: { retester: string } };

export const RETESTER_PROMPT = teamPrompt('retester',employeePrompt('retester',defaults.custom.retester));
