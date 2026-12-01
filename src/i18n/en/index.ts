// English dictionary, keyed by the French source text. One file per area keeps parallel edits apart.
import { admin } from "./admin";
import { agents } from "./agents";
import { app } from "./app";
import { bench } from "./bench";
import { chat } from "./chat";
import { knowledge } from "./knowledge";
import { loadtest } from "./loadtest";
import { localOnly } from "./localOnly";
import { machine } from "./machine";
import { models } from "./models";
import { parallel } from "./parallel";
import { pilot } from "./pilot";
import { projects } from "./projects";

export const EN: Record<string, string> = { ...app, ...admin, ...agents, ...chat, ...knowledge, ...models, ...projects, ...machine, ...pilot, ...bench, ...loadtest, ...parallel, ...localOnly };
