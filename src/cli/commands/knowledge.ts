// Knowledge bases (RAG) and skills.
import fs from "node:fs";
import { c, CliError, EXIT, fields, out, print, printJson, table, termWidth, truncate, usageError, when, wrap } from "../core/output";
import type { CommandGroup, Ctx } from "../core/registry";
import { arg, confirm, csv, find, flag, int, readStdin, str } from "../core/util";

const findKb = (ctx: Ctx, ref: string) => find(ctx.backend, "kbs", ref, "Base");

async function kbList(ctx: Ctx) {
  const rows = await ctx.backend.list("kbs");
  const counts = await Promise.all(rows.map((k) => ctx.backend.kbDocs(k.id).then((d) => d.length).catch(() => 0)));
  if (out.json) return printJson(rows.map((k, i) => ({ ...k, docs: counts[i] })));
  table(
    rows.map((k, i) => ({ id: k.id, nom: k.name, docs: counts[i], description: k.description })),
    [
      { key: "id", label: "ID" },
      { key: "nom", label: "NOM", max: 28 },
      { key: "docs", label: "DOCS" },
      { key: "description", label: "DESCRIPTION" },
    ],
  );
}

async function kbCreate(ctx: Ctx) {
  const name = ctx.args.join(" ").trim();
  if (!name) throw usageError("Nom de la base manquant");
  const k = await ctx.backend.save("kbs", { name, description: str(ctx, "description") ?? "" });
  if (out.json) return printJson(k);
  print(out.quiet ? k.id : `${c.green("✓")} Base créée : ${name} (${k.id})`);
}

async function kbDelete(ctx: Ctx) {
  const k = await findKb(ctx, arg(ctx, 0, "<base>"));
  await confirm(ctx, `Supprimer la base « ${k.name} » et tous ses documents ?`);
  await ctx.backend.remove("kbs", k.id);
  if (!out.quiet) print("Base supprimée.");
}

async function kbDocs(ctx: Ctx) {
  const k = await findKb(ctx, arg(ctx, 0, "<base>"));
  const docs = await ctx.backend.kbDocs(k.id);
  if (out.json) return printJson(docs);
  table(
    docs.map((d) => ({ id: d.id, nom: d.name, morceaux: d.chunks, caracteres: d.chars, tags: ((d.tags as string[]) ?? []).join(","), ajout: when(d.created_at as number) })),
    [
      { key: "id", label: "ID" },
      { key: "nom", label: "NOM", max: 36 },
      { key: "morceaux", label: "MORCEAUX" },
      { key: "caracteres", label: "CARACTÈRES" },
      { key: "ajout", label: "AJOUT" },
      { key: "tags", label: "TAGS" },
    ],
  );
}

async function kbAdd(ctx: Ctx) {
  const k = await findKb(ctx, arg(ctx, 0, "<base>"));
  const tags = csv(ctx.opts.tags);
  const files = ctx.args.slice(1);
  let results: Record<string, unknown>[];
  if (flag(ctx, "text") || files[0] === "-" || (!files.length && !process.stdin.isTTY)) {
    const text = typeof ctx.opts.text === "string" ? ctx.opts.text : await readStdin();
    if (!text.trim()) throw usageError("Texte vide");
    results = await ctx.backend.kbAddText(k.id, str(ctx, "name") ?? "Texte collé", text, tags);
  } else {
    if (!files.length) throw usageError("Fichier(s) manquant(s) (ou --text / stdin)");
    for (const f of files) if (!fs.existsSync(f)) throw new CliError(`Fichier introuvable : ${f}`, EXIT.notFound);
    results = await ctx.backend.kbAddFiles(k.id, files, tags);
  }
  if (out.json) return printJson(results);
  let failed = 0;
  for (const r of results) {
    if (r.error) failed++;
    print(r.error ? `${c.red("✗")} ${r.name} : ${r.error}` : `${c.green("✓")} ${r.name} : ${r.chunks} morceau(x)${(r.tags as string[])?.length ? ` · tags ${(r.tags as string[]).join(", ")}` : ""}`);
  }
  return failed ? EXIT.error : EXIT.ok;
}

async function kbRemove(ctx: Ctx) {
  const id = arg(ctx, 0, "<document>");
  await confirm(ctx, `Retirer le document ${id} de sa base ?`);
  await ctx.backend.kbRemoveDoc(id);
  if (!out.quiet) print("Document retiré.");
}

async function kbSearch(ctx: Ctx) {
  const refs = csv(arg(ctx, 0, "<base[,base]>"));
  const kbIds = [];
  for (const r of refs) kbIds.push((await findKb(ctx, r)).id);
  const query = ctx.args.slice(1).join(" ").trim();
  if (!query) throw usageError("Requête manquante");
  const hits = await ctx.backend.kbSearch(kbIds, query, int(ctx, "k", 5)!, csv(ctx.opts.tags));
  if (out.json) return printJson(hits);
  if (!hits.length) return print(c.dim("(aucun passage)"));
  for (const h of hits) {
    print(`${c.bold(String(h.doc))} ${c.dim(`score ${Number(h.score).toFixed(3)}${(h.tags as string[])?.length ? ` · ${(h.tags as string[]).join(", ")}` : ""}`)}`);
    print(wrap(truncate(String(h.text), 600), termWidth(), "  "));
    print();
  }
}

async function kbTags(ctx: Ctx) {
  const ids = [];
  for (const r of csv(ctx.args[0])) ids.push((await findKb(ctx, r)).id);
  const tags = await ctx.backend.kbTags(ids.length ? ids : undefined);
  if (out.json) return printJson(tags);
  table(tags.map((t) => ({ tag: t.tag, docs: t.count })), [
    { key: "tag", label: "TAG" },
    { key: "docs", label: "DOCS" },
  ]);
}

async function skillsList(ctx: Ctx) {
  const rows = await ctx.backend.list("skills");
  if (out.json) return printJson(rows);
  table(rows.map((s) => ({ id: s.id, nom: s.name, categorie: s.category, description: s.description })), [
    { key: "id", label: "ID" },
    { key: "nom", label: "NOM", max: 30 },
    { key: "categorie", label: "CATÉGORIE", max: 20 },
    { key: "description", label: "DESCRIPTION" },
  ]);
}

async function skillShow(ctx: Ctx) {
  const s = await find(ctx.backend, "skills", arg(ctx, 0, "<compétence>"), "Compétence");
  if (out.json) return printJson(s);
  fields([
    ["Compétence", s.name],
    ["ID", s.id],
    ["Catégorie", s.category],
    ["Description", s.description],
  ]);
  print();
  print(wrap(String(s.content ?? ""), termWidth()));
}

async function skillsLibrary(ctx: Ctx) {
  const rows = await ctx.backend.librarySkills();
  if (out.json) return printJson(rows);
  table(
    rows.map((s) => ({ nom: s.name, categorie: s.category, etat: s.installed ? (s.outdated ? c.yellow("à mettre à jour") : c.green("installée")) : c.dim("—"), profils: ((s.profiles as string[]) ?? []).join(", ") })),
    [
      { key: "nom", label: "NOM", max: 30 },
      { key: "categorie", label: "CATÉGORIE", max: 20 },
      { key: "etat", label: "ÉTAT" },
      { key: "profils", label: "PROFILS RECOMMANDÉS" },
    ],
  );
}

async function skillsInstall(ctx: Ctx) {
  const names = ctx.args.length ? ctx.args : undefined;
  const r = await ctx.backend.installSkills({ names: flag(ctx, "update") ? undefined : names, update: flag(ctx, "update") ? (names ?? (await ctx.backend.librarySkills()).filter((s) => s.outdated).map((s) => String(s.name))) : undefined, assign: flag(ctx, "assign") });
  if (out.json) return printJson(r);
  print(`${c.green("✓")} ${r.added} ajoutée(s), ${r.updated} mise(s) à jour, ${r.assigned} agent(s) équipé(s) — ${r.total} compétence(s) concernée(s).`);
}

export const knowledgeGroup: CommandGroup = {
  id: "knowledge",
  title: "Connaissances et compétences",
  description: "Bases de connaissances (RAG : documents découpés et vectorisés avec le modèle d'embedding) et compétences (instructions réutilisables données aux agents).",
  commands: [
    { name: "kb", aliases: ["kb list"], usage: "kb", summary: "Lister les bases de connaissances", run: kbList },
    { name: "kb create", aliases: ["kb new"], usage: "kb create <nom…> [--description <texte>]", summary: "Créer une base", options: [{ name: "description", short: "d", value: "<texte>", description: "Description." }], run: kbCreate },
    { name: "kb delete", aliases: ["kb rm"], usage: "kb delete <base> [--yes]", summary: "Supprimer une base et ses documents", run: kbDelete },
    { name: "kb docs", usage: "kb docs <base>", summary: "Documents d'une base", run: kbDocs },
    {
      name: "kb add",
      usage: "kb add <base> <fichier…> | --text <texte> | - [--tags <a,b>] [--name <nom>]",
      summary: "Ajouter des documents (PDF, texte, Markdown, code…) ou du texte",
      description: "Les documents sont découpés et vectorisés avec le modèle d'embedding (réglage embedding_model) : il doit être disponible.",
      options: [
        { name: "tags", short: "t", value: "<a,b>", repeat: true, description: "Tags à poser." },
        { name: "text", value: "<texte>", description: "Ajouter ce texte (ou stdin avec « - »)." },
        { name: "name", value: "<nom>", description: "Nom du document texte." },
      ],
      examples: ["millikin kb add Docs ./guide.pdf ./notes.md --tags produit", 'cat spec.txt | millikin kb add Docs - --name "Spécification"'],
      run: kbAdd,
    },
    { name: "kb remove", aliases: ["kb rmdoc"], usage: "kb remove <document> [--yes]", summary: "Retirer un document (par son identifiant)", run: kbRemove },
    {
      name: "kb search",
      usage: "kb search <base[,base]> <requête…> [--k <n>] [--tags <a,b>]",
      summary: "Chercher les passages les plus proches d'une requête",
      options: [
        { name: "k", value: "<n>", description: "Nombre de passages (5 par défaut)." },
        { name: "tags", short: "t", value: "<a,b>", repeat: true, description: "Restreindre à ces tags." },
      ],
      examples: ['millikin kb search Docs "politique de remboursement" --k 3'],
      run: kbSearch,
    },
    { name: "kb tags", usage: "kb tags [base[,base]]", summary: "Tags utilisés et nombre de documents", run: kbTags },
    { name: "skills", aliases: ["skills list", "skill list", "competences"], usage: "skills", summary: "Lister les compétences installées", run: skillsList },
    { name: "skills show", aliases: ["skill show", "skill"], usage: "skills show <compétence>", summary: "Texte d'une compétence", run: skillShow },
    { name: "skills library", aliases: ["skill library"], usage: "skills library", summary: "Bibliothèque intégrée : installées, à mettre à jour, profils recommandés", run: skillsLibrary },
    {
      name: "skills install",
      aliases: ["skill install"],
      usage: "skills install [nom…] [--update] [--assign]",
      summary: "Installer des compétences de la bibliothèque (toutes sans nom)",
      options: [
        { name: "update", short: "u", description: "Remplacer le texte des compétences installées par la version de la bibliothèque (celles qui ont changé sans nom)." },
        { name: "assign", short: "a", description: "Les donner aux agents dont le nom correspond à un profil recommandé." },
      ],
      examples: ["millikin skills install --assign", 'millikin skills install "Revue de code" --update'],
      run: skillsInstall,
    },
  ],
};
