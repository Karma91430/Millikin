import { withAccess } from "@/lib/access";
import { installLibrarySkills, librarySkills } from "@/lib/skills";

/** The built-in skills, with their install state (matched by name) and whether the library has a newer text. */
export async function GET() {
  return Response.json(librarySkills());
}

/** Install library skills: all, or `names`; `update` replaces installed texts; `assign` gives them to matching agents. */
async function handlePOST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { names?: string[]; update?: string[]; assign?: boolean };
  return Response.json(installLibrarySkills(body));
}

export const POST = withAccess("agents", handlePOST, {});
