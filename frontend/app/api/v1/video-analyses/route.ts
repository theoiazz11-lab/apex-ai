import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "next/server";
import { inspectMp4, readUpload } from "@/lib/server/mp4-upload";
import { checkAccess, jobPath, json, problem, processJob, reserveJob } from "@/lib/server/video-jobs";

let videoBusy = false;

export async function POST(request: Request) {
  const denied = checkAccess();
  if (denied) return denied;

  const mode = new URL(request.url).searchParams.get("mode") ?? "video";
  if (mode !== "fixture" && mode !== "video") {
    return problem(400, "invalid_mode", "Use o modo video ou fixture.");
  }
  if (mode === "video") return submitVideo(request);

  const upload = await readUpload(request, 0, () =>
    problem(400, "unexpected_body", "O modo fixture aceita apenas requisições sem corpo."),
  );
  if (upload instanceof Response) return upload;
  const job = reserveJob(mode);
  if (!job) return capacityReached();

  after(() => processJob(job.id, { mode }));
  return accepted(job);
}

async function submitVideo(request: Request) {
  if (videoBusy) return problem(429, "video_worker_busy", "Aguarde o trabalho de vídeo atual terminar.");
  videoBusy = true;
  let directory: string | undefined;
  let queued = false;

  try {
    const staging = await mkdtemp(join(tmpdir(), "apex-video-"));
    directory = staging;
    const file = await open(join(staging, "upload.mp4"), "wx", 0o600);
    let bytes;
    try {
      bytes = await inspectMp4(request, (chunk) => file.writeFile(chunk));
    } finally {
      await file.close();
    }
    if (bytes instanceof Response) return bytes;

    const job = reserveJob("video");
    if (!job) return capacityReached();

    after(async () => {
      try {
        await processJob(job.id, { mode: "video", bytes, directory: staging });
      } finally {
        await releaseVideo(staging);
      }
    });
    queued = true;
    return accepted(job);
  } catch {
    return problem(500, "video_staging_failed", "Não foi possível preparar o vídeo para o OCR local.");
  } finally {
    if (!queued) await releaseVideo(directory);
  }
}

async function releaseVideo(directory: string | undefined) {
  try {
    if (directory) await rm(directory, { recursive: true, force: true });
  } finally {
    videoBusy = false;
  }
}

function capacityReached() {
  return problem(429, "job_capacity_reached", "O armazenamento local de trabalhos está cheio.");
}

function accepted(job: NonNullable<ReturnType<typeof reserveJob>>) {
  return json(job, 202, { Location: jobPath + "/" + job.id });
}
