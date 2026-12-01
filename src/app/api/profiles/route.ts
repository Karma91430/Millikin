import { allProfiles } from "@/lib/entities";

/** Built-in profiles followed by the user's own (editable) profiles. */
export async function GET() {
  return Response.json(allProfiles());
}
