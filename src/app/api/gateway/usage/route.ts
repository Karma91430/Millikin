import { denied, guard } from "@/lib/access";
import { usageReport } from "@/lib/usage";

/** Usage of the models (admins see everyone's, other users their own). */
export async function GET(req: Request) {
  let who = "%";
  try {
    const u = guard(req, "read");
    if (u && u.role !== "admin") who = u.id;
  } catch (e) {
    return denied(e);
  }
  return Response.json(usageReport(Number(new URL(req.url).searchParams.get("days") ?? 7), who));
}
