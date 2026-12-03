import { connection } from "next/server";
import { checkAccess, getJob, json, problem } from "@/lib/server/video-jobs";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  await connection();
  const denied = checkAccess();
  if (denied) return denied;

  const job = getJob((await params).id);
  return job ? json(job) : problem(404, "job_not_found", "Trabalho desconhecido ou expirado.");
}
