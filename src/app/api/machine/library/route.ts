import { libraryPage } from "@/lib/machineState";

/** The whole model library judged for this machine, filtered, sorted and paged on the server (see libraryPage). */
export async function GET(req: Request) {
  return Response.json(await libraryPage(new URL(req.url).searchParams));
}
