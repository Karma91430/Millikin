import { denied, guard } from "@/lib/access";
import { setSettings } from "@/lib/db";
import { localOnlyReport, setLocalOnly } from "@/lib/localOnly";

// Settings of the 100 % local mode besides the switch itself.
const KEYS = ["local_allowlist", "local_package_registry", "local_allow_model_downloads"];

/** State of the 100 % local mode and the compliance report (badge, compliance page, CLI). */
export async function GET(req: Request) {
  try {
    guard(req, "read");
    return Response.json(await localOnlyReport());
  } catch (e) {
    return denied(e);
  }
}

/** { on?: boolean, local_allowlist?, local_package_registry?, local_allow_model_downloads? } */
export async function POST(req: Request) {
  try {
    guard(req, "admin");
    const body = (await req.json()) as Record<string, unknown>;
    if (typeof body.on === "boolean") setLocalOnly(body.on);
    setSettings(Object.fromEntries(KEYS.filter((k) => typeof body[k] === "string").map((k) => [k, body[k] as string])));
    return Response.json(await localOnlyReport());
  } catch (e) {
    return denied(e);
  }
}
