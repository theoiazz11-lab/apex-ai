import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const path = "/api/v1/video-analyses";
let server;
let base;
let stagingRoot;

before(async () => {
  stagingRoot = await mkdtemp(join(tmpdir(), "apex-api-tests-"));
  server = spawn(process.execPath, [
    "node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", "0",
  ], {
    env: {
      ...process.env,
      TMPDIR: stagingRoot,
      APEX_VIDEO_UPLOAD_TIMEOUT_MS: "500",
      NEXT_TELEMETRY_DISABLED: "1",
      APEX_VIDEO_API_ENABLED: "1",
      APEX_VIDEO_MAX_BYTES: "65536",
      APEX_VIDEO_MAX_FRAMES: "2",
      APEX_VIDEO_MIN_CONFIDENCE: "70",
      APEX_VIDEO_MAX_JOBS: "4",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(output)), 30_000);
    const capture = (chunk) => {
      output += chunk;
      const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (address && output.includes("Ready in")) {
        clearTimeout(timer);
        base = address;
        resolve();
      }
    };
    server.stdout.on("data", capture);
    server.stderr.on("data", capture);
    server.once("exit", () => {
      clearTimeout(timer);
      reject(new Error(output));
    });
  });
});

after(async () => {
  if (server?.exitCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true });
});

const post = (suffix = "", options = {}) =>
  fetch(base + path + suffix, { method: "POST", ...options });

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.apiVersion, "v1");
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
}

async function pollAccepted(response, mode) {
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const job = await response.json();
  assert.match(job.id, /^[a-f0-9-]{36}$/);
  assert.equal(job.apiVersion, "v1");
  assert.equal(job.status, "queued");
  assert.equal(job.mode, mode);
  assert.equal(job.result, null);
  const location = response.headers.get("location");
  assert.equal(location, path + "/" + job.id);
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = await fetch(base + location);
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("cache-control"), "no-store");
    const current = await status.json();
    assert.equal(current.id, job.id);
    if (!["queued", "processing"].includes(current.status)) return current;
    await delay(50);
  }
  assert.fail("O trabalho não chegou a um estado terminal");
}

async function expectNoStagedVideos() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const staged = (await readdir(stagingRoot)).filter((name) => name.startsWith("apex-video-"));
    if (staged.length === 0) return;
    await delay(25);
  }
  assert.fail("Há diretórios de mídia que não foram removidos");
}

const mp4Header = Buffer.from("000000186674797069736f6d0000020069736f6d6d703431", "hex");
const mp4 = (body) => ({ headers: { "Content-Type": "video/mp4" }, body });

test("rejeita upload vazio", async () => {
  await expectError(await post("", mp4("")), 400, "empty_upload");
});

test("rejeita MIME não suportado", async () => {
  await expectError(await post("", { body: "text" }), 415, "unsupported_media_type");
});

test("rejeita assinatura incompatível com MP4", async () => {
  await expectError(await post("", mp4(Buffer.alloc(24))), 422, "invalid_video");
});

test("rejeita cabeçalho MP4 truncado", async () => {
  await expectError(await post("", mp4(mp4Header.subarray(0, 16))), 422, "invalid_video");
});

test("rejeita tamanho anunciado acima do limite", async () => {
  await expectError(await post("", mp4(Buffer.alloc(65537))), 413, "upload_too_large");
});

test("aplica o limite ao fluxo sem Content-Length", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(mp4Header);
      controller.enqueue(new Uint8Array(65536));
      controller.close();
    },
  });
  await expectError(await post("", { ...mp4(body), duplex: "half" }), 413, "upload_too_large");
});

test("encerra upload interrompido pelo prazo e libera o worker e a mídia", async () => {
  const response = await new Promise((resolve, reject) => {
    const upload = httpRequest(base + path, {
      method: "POST",
      headers: { "Content-Type": "video/mp4", "Transfer-Encoding": "chunked" },
    }, async (incoming) => {
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: incoming.headers }));
      } catch (error) {
        reject(error);
      } finally {
        upload.destroy();
      }
    });
    upload.setTimeout(2_000, () => upload.destroy(new Error("O servidor continuou esperando o upload")));
    upload.on("error", reject);
    upload.write(mp4Header);
  });
  await expectError(response, 408, "upload_timeout");
  await expectNoStagedVideos();
  await expectError(await post("", mp4("")), 400, "empty_upload");
});

test("rejeita modos desconhecidos e fixture com corpo", async () => {
  await expectError(await post("?mode=unknown"), 400, "invalid_mode");
  await expectError(await post("?mode=fixture", mp4(mp4Header)), 400, "unexpected_body");
});

test("retorna erro para ID inexistente", async () => {
  await expectError(await fetch(base + path + "/00000000-0000-4000-8000-000000000000"), 404, "job_not_found");
});

test("fixture explícita identifica a origem e retorna observações do analisador", async () => {
  const job = await pollAccepted(await post("?mode=fixture"), "fixture");
  assert.equal(job.status, "completed", JSON.stringify(job.result));
  assert.equal(job.result.source, "synthetic_hud");
  assert.equal(job.result.simulated, true);
  assert.equal(job.result.car, null);
  assert.equal(job.result.track, null);
  assert.deepEqual(
    job.result.evidence.map(({ type, value }) => [type, value]),
    [["speed-increase", 20], ["gear-change", 1]],
  );
  assert.ok(job.result.recommendations.length);
  assert.ok(job.result.limitations.length);
});

test("upload relata apenas validação parcial, sem fabricar leituras", async () => {
  const job = await pollAccepted(await post("", mp4(mp4Header)), "video");
  assert.equal(job.status, "limited");
  assert.deepEqual(job.result.evidence, [{ type: "container_header", format: "mp4", bytes: 24 }]);
  assert.equal(job.result.source, "uploaded_video");
  assert.deepEqual(job.result.readings, []);
  assert.ok(job.result.limitations.some((message) => message.includes("decodificar")));
  assert.ok(job.result.limitations.every((message) => !message.startsWith("HUD ausente")));
  assert.equal(job.result.simulated, false);
  assert.equal(job.result.car, null);
  assert.equal(job.result.track, null);
  assert.ok(job.result.limitations.length);
});

// Pixels known in advance, encoded to MP4 and decoded by the real worker.
async function encodeHudClip(visible) {
  const directory = await mkdtemp(join(tmpdir(), "apex-test-hud-"));
  const file = join(directory, "reference.mp4");
  const font = process.env.APEX_TEST_FONT ?? "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf";
  const overlay = [
    `drawtext=fontfile=${font}:text=3:enable='lt(t,1)':fontsize=38:fontcolor=white:x=1110:y=603`,
    `drawtext=fontfile=${font}:text=4:enable='gte(t,1)':fontsize=38:fontcolor=white:x=1110:y=603`,
    `drawtext=fontfile=${font}:text=108:enable='lt(t,1)':fontsize=24:fontcolor=white:x=1173:y=628`,
    `drawtext=fontfile=${font}:text=122:enable='gte(t,1)':fontsize=24:fontcolor=white:x=1173:y=628`,
  ].join(",");
  try {
    execFileSync("ffmpeg", [
      "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=1280x720:r=4:d=3",
      ...(visible ? ["-vf", overlay] : []),
      "-c:v", "mpeg4", "-threads", "1", file,
    ], { timeout: 15_000 });
    return await readFile(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("lê velocidade e marcha de pixels verificados em dois quadros MP4", async () => {
  const job = await pollAccepted(await post("", mp4(await encodeHudClip(true))), "video");
  assert.equal(job.status, "completed", JSON.stringify(job.result));
  assert.equal(job.result.simulated, false);
  assert.deepEqual(
    job.result.readings.map(({ timeSeconds, speed, gear }) => [timeSeconds, speed.value, gear.value]),
    [[0, 108, 3], [1, 122, 4]],
  );
  for (const { speed, gear } of job.result.readings) {
    for (const reading of [speed, gear]) {
      assert.equal(reading.source, "acc_hud_tesseract");
      assert.ok(reading.confidence >= 70 && reading.confidence <= 100);
    }
  }
  assert.ok(job.result.evidence.some(({ type }) => type === "gear-change"));
});

test("MP4 sem HUD mantém valores nulos e explica a limitação", async () => {
  const job = await pollAccepted(await post("", mp4(await encodeHudClip(false))), "video");
  assert.equal(job.status, "limited");
  assert.equal(job.result.readings.length, 2);
  for (const { speed, gear } of job.result.readings) {
    assert.equal(speed.value, null);
    assert.equal(gear.value, null);
    assert.equal(speed.confidence, null);
    assert.equal(gear.confidence, null);
  }
  assert.ok(job.result.limitations.some((message) => message.includes("HUD")));
});

test("remove os temporários após rejeição, falha na decodificação e conclusão do OCR", async () => {
  await expectNoStagedVideos();
});

test("recusa novo trabalho quando o armazenamento local atinge o limite", async () => {
  await expectError(await post("?mode=fixture"), 429, "job_capacity_reached");
});
