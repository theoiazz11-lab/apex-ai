import { problem, setting } from "./video-jobs";

export async function inspectMp4(request: Request, writeChunk: (chunk: Uint8Array) => Promise<void>) {
  const mediaType = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "video/mp4") {
    return problem(415, "unsupported_media_type", "Envie o MP4 como corpo com Content-Type: video/mp4.");
  }

  const limit = setting("APEX_VIDEO_MAX_BYTES", 20 * 1024 ** 2, 500 * 1024 ** 2);
  const tooLarge = () => problem(413, "upload_too_large", "O upload excede o limite de bytes configurado.");
  const upload = await readUpload(request, limit, tooLarge, writeChunk);
  if (upload instanceof Response) return upload;
  const { bytes, header } = upload;
  if (bytes === 0) return problem(400, "empty_upload", "Envie um arquivo MP4.");

  const boxSize = new DataView(header.buffer).getUint32(0);
  const boxType = String.fromCharCode(...header.subarray(4, 8));
  if (boxType !== "ftyp" || boxSize < 16 || boxSize > bytes || boxSize % 4 !== 0) {
    return problem(422, "invalid_video", "O cabeçalho inicial ftyp do MP4 é inválido ou está truncado.");
  }

  return bytes;
}

export async function readUpload(
  request: Request,
  limit: number,
  overflow: () => Response,
  writeChunk?: (chunk: Uint8Array) => Promise<void>,
) {
  const header = new Uint8Array(16);
  if (Number(request.headers.get("content-length")) > limit) return overflow();
  if (!request.body) return { bytes: 0, header };

  let bytes = 0;
  const reader = request.body.getReader();
  let expired = false;
  const timeout = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, setting("APEX_VIDEO_UPLOAD_TIMEOUT_MS", 30_000, 600_000));
  const timeoutResponse = () =>
    problem(408, "upload_timeout", "O upload não foi concluído no prazo configurado.");
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (expired) return timeoutResponse();
      if (done) break;
      const offset = bytes;
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        return overflow();
      }
      await writeChunk?.(value);
      if (offset < header.length) {
        header.set(value.subarray(0, header.length - offset), offset);
      }
    }
  } catch {
    if (expired) return timeoutResponse();
    return problem(400, "upload_read_failed", "Não foi possível ler o upload.");
  } finally {
    clearTimeout(timeout);
    reader.releaseLock();
  }

  return { bytes, header };
}
