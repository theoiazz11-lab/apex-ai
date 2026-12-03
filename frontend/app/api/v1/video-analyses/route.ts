import { after } from "next/server";
import { inspectMp4, readUpload } from "@/lib/server/mp4-upload";
import { checkAccess, jobPath, json, problem, processJob, reserveJob } from "@/lib/server/video-jobs";

export async function POST(request: Request) {
  const denied = checkAccess();
  if (denied) return denied;

  const mode = new URL(request.url).searchParams.get("mode") ?? "video";
  if (mode !== "fixture" && mode !== "video") {
    return problem(400, "invalid_mode", "Use o modo video ou fixture.");
  }
  const input = await readInput(request, mode);
  if (input instanceof Response) return input;

  const job = reserveJob(input.mode);
  if (!job) return problem(429, "job_capacity_reached", "O armazenamento local de trabalhos está cheio.");

  after(() => processJob(job.id, input));
  return json(job, 202, { Location: jobPath + "/" + job.id });
}

async function readInput(request: Request, mode: "fixture" | "video") {
  if (mode === "fixture") {
    const upload = await readUpload(request, 0, () =>
      problem(400, "unexpected_body", "O modo fixture aceita apenas requisições sem corpo."),
    );
    return upload instanceof Response ? upload : { mode } as const;
  }

  const bytes = await inspectMp4(request);
  return bytes instanceof Response ? bytes : { mode: "video", bytes } as const;
}
