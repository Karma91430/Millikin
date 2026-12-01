import { withAccess } from "@/lib/access";
import { testModel } from "@/lib/gateway";

async function handlePOST(req: Request) {
  const { model } = (await req.json()) as { model: string };
  return Response.json(await testModel(model));
}

export const POST = withAccess("admin", handlePOST, {});
