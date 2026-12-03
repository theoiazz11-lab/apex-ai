import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ACC_HUD_REGIONS, getHudRegionPixels } from "../video/hudDetector";
import { parseOcrValue } from "../video/hud-value";

const exec = promisify(execFile);
const localMovInput = [
  "-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0",
];
const width = 1280;
const height = 720;

export type HudValue = {
  value: number | null;
  confidence: number | null;
  source: "acc_hud_tesseract";
};

export type HudFrame = {
  timeSeconds: number;
  speed: HudValue;
  gear: HudValue;
};

type Sample = {
  number: number;
  timeSeconds: number;
};

export async function readAccVideo(
  directory: string,
  maxFrames: number,
  minConfidence: number,
): Promise<{ readings: HudFrame[]; limitation?: string }> {
  const input = join(directory, "upload.mp4");
  let samples: Sample[];
  try {
    const { stdout } = await exec("ffprobe", [
      "-v", "error", ...localMovInput,
      "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_disposition=attached_pic",
      "-of", "json", input,
    ], { killSignal: "SIGKILL", timeout: 4_000, maxBuffer: 16_384 });
    const stream = JSON.parse(stdout).streams?.[0];
    if (!stream || stream.disposition?.attached_pic || stream.width < 640 || stream.height < 360 ||
        stream.width > 3840 || stream.height > 2160 ||
        Math.abs(stream.width / stream.height - 16 / 9) > 0.02) {
      return { readings: [], limitation: "O OCR inicial requer uma trilha de vídeo 16:9 entre 640×360 e 3840×2160." };
    }

    const { stderr } = await exec("ffmpeg", [
      "-nostdin", "-hide_banner", "-nostats", "-loglevel", "info",
      ...localMovInput, "-threads", "1",
      "-max_pixels", String(3840 * 2160), "-noautorotate", "-t", "8", "-i", input,
      "-map", "0:v:0", "-filter_threads", "1",
      "-vf", "select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,1),showinfo,scale=1280:720,format=gray",
      "-fps_mode", "passthrough", "-frames:v", String(maxFrames), "-threads", "1",
      "-f", "rawvideo", join(directory, "frames.gray"),
    ], { killSignal: "SIGKILL", timeout: 10_000, maxBuffer: 128 * 1024 });

    samples = [...stderr.matchAll(/showinfo[^\n]*?\bn:\s*(\d+)[^\n]*?\bpts_time:\s*([\d.eE+-]+)/g)]
      .slice(0, maxFrames)
      .map(([, number, time]) => ({ number: Number(number), timeSeconds: Number(time) }));
    if (!samples.length || samples.some(({ number, timeSeconds }, index) =>
      number !== index || !Number.isFinite(timeSeconds) || timeSeconds < 0 || timeSeconds >= 8)) {
      return { readings: [], limitation: "Não foi possível obter quadros com instantes verificáveis." };
    }
  } catch {
    return { readings: [], limitation: "Não foi possível decodificar o MP4 localmente. Verifique o arquivo e a disponibilidade do FFmpeg." };
  }

  const readings: HudFrame[] = [];
  try {
    const pixels = await readFile(join(directory, "frames.gray"));
    if (pixels.length !== width * height * samples.length) {
      return { readings: [], limitation: "Os quadros decodificados não correspondem aos instantes extraídos." };
    }
    for (const { number, timeSeconds } of samples) {
      const start = number * width * height;
      const frame = pixels.subarray(start, start + width * height);
      const speed = await recognize(frame, "speed", directory, minConfidence);
      const gear = await recognize(frame, "gear", directory, minConfidence);
      readings.push({ timeSeconds, speed, gear });
    }
  } catch {
    return { readings, limitation: "O OCR local não concluiu a leitura do HUD. Verifique o Tesseract e o modelo eng." };
  }
  return { readings };
}

function crop(frame: Buffer, type: "speed" | "gear") {
  const region = ACC_HUD_REGIONS.find(({ name }) => name === type)!;
  const box = getHudRegionPixels(region, width, height);
  // Use the narrower speed window used by the browser recognizer. Exclude it from the gear crop.
  const x = box.x + (type === "speed" ? Math.floor(box.width * 0.36) : 0);
  const y = box.y + (type === "speed" ? Math.floor(box.height * 0.31) : 0);
  const columns = Math.floor(box.width * (type === "speed" ? 0.57 : 0.68));
  const rows = Math.floor(box.height * (type === "speed" ? 0.40 : 1));
  const padding = 12;
  const stride = columns * 2 + 2 * padding;
  const lines = rows * 2 + 2 * padding;
  const pixels = Buffer.alloc(stride * lines, 255);
  let minimum = 255;
  let maximum = 0;
  for (let row = 0; row < rows * 2; row++) {
    for (let column = 0; column < columns * 2; column++) {
      const sample = frame[(y + Math.floor(row / 2)) * width + x + Math.floor(column / 2)];
      minimum = Math.min(minimum, sample);
      maximum = Math.max(maximum, sample);
      pixels[(row + padding) * stride + column + padding] = 255 - sample;
    }
  }
  if (maximum - minimum < 25) return null;
  return Buffer.concat([Buffer.from(`P5\n${stride} ${lines}\n255\n`), pixels]);
}

async function recognize(frame: Buffer, type: "speed" | "gear", directory: string, minimum: number): Promise<HudValue> {
  const source = "acc_hud_tesseract";
  const image = crop(frame, type);
  if (!image) return { value: null, confidence: null, source };

  const path = join(directory, "crop.pgm");
  await writeFile(path, image);
  const { stdout } = await exec("tesseract", [
    path, "stdout", "-l", "eng", "--psm", type === "gear" ? "10" : "7", "tsv",
  ], { killSignal: "SIGKILL", timeout: 2_000, maxBuffer: 16_384, env: { ...process.env, OMP_THREAD_LIMIT: "1" } });
  const words = stdout.split(/\r?\n/).map((line) => line.split("\t"))
    .filter((cells) => cells[0] === "5" && cells[11]?.trim());
  if (words.length !== 1) return { value: null, confidence: null, source };
  const confidence = Number(words[0][10]);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 100) {
    return { value: null, confidence: null, source };
  }

  const parsed = parseOcrValue(words[0][11], confidence, type, minimum);
  return { value: confidence >= minimum ? parsed.value : null, confidence, source };
}
