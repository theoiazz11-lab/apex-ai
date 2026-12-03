import { randomUUID } from "node:crypto";
import { readAccVideo, type HudFrame } from "./acc-video-ocr";
import {
  analyzeDrivingFromVideo,
  type DrivingObservation,
} from "../video/drivingAnalyzer";

export const jobPath = "/api/v1/video-analyses";

type Input = { mode: "fixture" } | { mode: "video"; bytes: number; directory: string };
type ContainerEvidence = { type: "container_header"; format: "mp4"; bytes: number };
type Result = {
  car: string | null;
  track: string | null;
  recommendations: string[];
  limitations: string[];
} & (
  | { source: "synthetic_hud"; simulated: true; evidence: DrivingObservation[] }
  | { source: "uploaded_video"; simulated: false; evidence: (ContainerEvidence | DrivingObservation)[]; readings: HudFrame[] }
);

type Job = {
  id: string;
  mode: Input["mode"];
} & (
  | { status: "queued" | "processing"; result: null }
  | { status: "completed" | "limited"; result: Result }
  | { status: "failed"; result: null; error: { code: string; message: string } }
);

type Entry = { job: Job; expiresAt: number };

// App Router bundles may load this module independently in the same process.
const local = globalThis as typeof globalThis & { apexVideoJobsV1?: Map<string, Entry> };
const jobs = (local.apexVideoJobsV1 ??= new Map<string, Entry>());

export function setting(name: string, fallback: number, maximum: number) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback;
}

export function reserveJob(mode: Input["mode"]) {
  const now = Date.now();
  for (const [id, entry] of jobs) {
    if (entry.expiresAt <= now) jobs.delete(id);
  }
  if (jobs.size >= setting("APEX_VIDEO_MAX_JOBS", 100, 10_000)) return null;

  const job: Job = { id: randomUUID(), mode, status: "queued", result: null };
  jobs.set(job.id, {
    job,
    expiresAt: now + setting("APEX_VIDEO_JOB_TTL_SECONDS", 900, 86_400) * 1_000,
  });
  return job;
}

export function getJob(id: string) {
  const entry = jobs.get(id);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    jobs.delete(id);
    return null;
  }
  return entry.job;
}

function evaluateFixture(): Result {
  const readings = [
    { timeSeconds: 0, speed: 100, gear: 3 },
    { timeSeconds: 0.5, speed: 110, gear: 3 },
    { timeSeconds: 1, speed: 120, gear: 4 },
  ].map(({ timeSeconds, speed, gear }) => ({
    timeSeconds,
    speed: { value: speed, confidence: 0, rawText: "" },
    gear: { value: gear, confidence: 0, rawText: "" },
  }));
  const analysis = analyzeDrivingFromVideo(readings);

  return {
    source: "synthetic_hud",
    simulated: true,
    car: null,
    track: null,
    evidence: analysis.observations,
    recommendations: ["Use amostras verificadas de um HUD real antes de avaliar a pilotagem."],
    limitations: [
      "As amostras são sintéticas e servem apenas para testar o contrato.",
      "As variações de velocidade e marcha não quantificam uso de pedais ou perda de tempo.",
    ],
  };
}

async function evaluateVideo(input: Extract<Input, { mode: "video" }>) {
  const { readings, limitation } = await readAccVideo(
    input.directory,
    setting("APEX_VIDEO_MAX_FRAMES", 3, 5),
    setting("APEX_VIDEO_MIN_CONFIDENCE", 75, 100),
  );
  const asOcrValue = ({ value, confidence }: HudFrame["speed"]) =>
    ({ value, confidence: confidence ?? 0, rawText: "" });
  const analysis = analyzeDrivingFromVideo(readings.map(({ timeSeconds, speed, gear }) => ({
    timeSeconds, speed: asOcrValue(speed), gear: asOcrValue(gear),
  })));

  const missing = readings.length === 0 ||
    readings.some(({ speed, gear }) => speed.value === null || gear.value === null);
  const limitations = [
    "A amostra usa a posição padrão do HUD do ACC e pressupõe velocidade em km/h. Confira os quadros originais.",
    ...analysis.warnings,
  ];
  if (limitation) limitations.unshift(limitation);
  if (missing) limitations.unshift("HUD ausente ou ilegível em parte ou em toda a amostra.");

  const result: Result = {
    source: "uploaded_video",
    simulated: false,
    car: null,
    track: null,
    readings,
    evidence: [
      { type: "container_header", format: "mp4", bytes: input.bytes },
      ...analysis.observations,
    ],
    recommendations: ["Confirme a posição do HUD e compare as leituras com o vídeo nos instantes informados."],
    limitations,
  };
  return { result, status: missing || limitation ? "limited" as const : "completed" as const };
}

export async function processJob(id: string, input: Input) {
  const entry = jobs.get(id);
  if (!entry) return;

  const identity = { id, mode: input.mode };
  entry.job = { ...identity, status: "processing", result: null };
  try {
    const outcome = input.mode === "fixture"
      ? { status: "completed" as const, result: evaluateFixture() }
      : await evaluateVideo(input);
    entry.job = { ...identity, ...outcome };
  } catch {
    entry.job = {
      ...identity,
      status: "failed",
      result: null,
      error: { code: "analysis_failed", message: "Não foi possível processar o trabalho." },
    };
  }
}

export function json(body: object, status = 200, headers?: Record<string, string>) {
  return Response.json({ apiVersion: "v1", ...body }, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

export function problem(status: number, code: string, message: string) {
  return json({ error: { code, message } }, status);
}

export function checkAccess() {
  if (process.env.APEX_VIDEO_API_ENABLED !== "1") {
    return problem(404, "api_disabled", "API de vídeo desativada.");
  }
}
