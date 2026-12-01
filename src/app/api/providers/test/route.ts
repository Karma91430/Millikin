import { withAccess } from "@/lib/access";
import { get, type Provider } from "@/lib/db";
import { testProvider } from "@/lib/gateway";

/** Check a provider: the CLI is installed, or the API answers (and sync its model list). */
async function handlePOST(req: Request) {
  const { providerId } = (await req.json()) as { providerId: string };
  const p = get<Provider>("providers", providerId);
  if (!p) return Response.json({ error: "Fournisseur introuvable" }, { status: 404 });
  return Response.json(await testProvider(p));
}

export const POST = withAccess("admin", handlePOST, {});
