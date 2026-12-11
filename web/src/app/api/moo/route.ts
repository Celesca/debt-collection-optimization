// POST /api/moo — Phase II multi-objective search, one method per request.
// Body: { cfg, strategies, method, settings, ref } (see parseMooInput). Streams NDJSON progress
// (with the current front as [cost, gross] pairs) and then the final front with every plan's assignment.
import { parseMooInput, runMoo } from "@/lib/optimizer/run";
import { ndjsonStream, readJson } from "@/lib/stream";

export const maxDuration = 60;

export async function POST(req: Request) {
  const input = parseMooInput(await readJson(req));
  return ndjsonStream((emit) => runMoo(input, emit));
}
