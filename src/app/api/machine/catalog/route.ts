import { withAccess } from "@/lib/access";
import { dataDir } from "@/lib/db";
import { catalogSyncStatus, loadCatalog, startCatalogSync } from "@/lib/modelCatalog";

/** Origin and size of the model catalogue, and the state of the last resync. */
export async function GET() {
  return Response.json({ catalog: loadCatalog(dataDir()).info, sync: catalogSyncStatus() });
}

/** Resyncs the catalogue from the public sources (metadata only) in the background; poll GET for the progress. */
async function handlePOST() {
  return Response.json({ sync: startCatalogSync(dataDir()) }, { status: 202 });
}

export const POST = withAccess("admin", handlePOST);
