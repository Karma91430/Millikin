// Command groups, in the order of the help. To add a group: create src/cli/commands/<group>.ts exporting a
// CommandGroup (see core/registry.ts) and list it here; parsing, help and --server checks follow.
import type { CommandGroup } from "../core/registry";
import { chatGroup } from "./chat";
import { knowledgeGroup } from "./knowledge";
import { libraryGroup } from "./library";
import { loadtestGroup } from "./loadtest";
import { modelsGroup } from "./models";
import { parallelGroup } from "./parallel";
import { projectsGroup } from "./projects";
import { runsGroup } from "./runs";
import { setupGroup } from "./setup";
import { sprintsGroup } from "./sprints";
import { systemGroup } from "./system";
import { tasksGroup } from "./tasks";
import { teamGroup } from "./team";

export const groups: CommandGroup[] = [chatGroup, projectsGroup, tasksGroup, sprintsGroup, runsGroup, teamGroup, modelsGroup, libraryGroup, setupGroup, loadtestGroup, parallelGroup, knowledgeGroup, systemGroup];

export const commands = groups.flatMap((g) => g.commands);
