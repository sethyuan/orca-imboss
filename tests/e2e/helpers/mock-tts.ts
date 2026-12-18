import { createServer, type Server } from "node:http";

/**
 * A minimal OpenAI-compatible speech server for the read-aloud tests:
 * `GET /v1/models`, `GET /v1/audio/voices` and `POST /v1/audio/speech`, all on
 * 127.0.0.1 with an ephemeral port. Every request is recorded (headers + JSON
 * body) so tests can assert what the app actually sent — the text, the voice,
 * the format, that `speed` is absent and whether `Authorization` was attached.
 */

export interface MockTtsRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: Record<string, unknown> | null;
}

export interface MockTts {
  port: number;
  baseUrl: string;
  requests: MockTtsRequest[];
  /** Only the `POST /v1/audio/speech` requests, in arrival order. */
  speechRequests(): MockTtsRequest[];
  /** HTTP status for `/v1/audio/speech`; `0` = answer normally with audio. */
  failStatus: number;
  /** Body returned with `failStatus`. */
  failBody: string;
  /** When true, an mp3 request is rejected as an unsupported `response_format`. */
  rejectMp3: boolean;
  /** Delay before answering `/v1/audio/speech` (keeps an utterance alive). */
  speechDelayMs: number;
  /** Voice list reported by `/v1/audio/voices`; `null` → that endpoint 404s. */
  voices: string[] | null;
  close(): Promise<void>;
}

/** A tiny silent 16-bit mono WAV. */
function silentWav(seconds = 0.05, sampleRate = 8000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

export function startMockTts(): Promise<MockTts> {
  const requests: MockTtsRequest[] = [];

  const state: MockTts = {
    port: 0,
    baseUrl: "",
    requests,
    speechRequests: () =>
      requests.filter(
        (r) => r.method === "POST" && r.path.startsWith("/v1/audio/speech"),
      ),
    failStatus: 0,
    failBody: "",
    rejectMp3: false,
    speechDelayMs: 0,
    voices: ["serena", "vivian"],
    close: async () => {},
  };

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = request.url ?? "";
      const path = url.split("?")[0];
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> | null = null;
      if (rawBody.length > 0) {
        try {
          body = JSON.parse(rawBody) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      const authorization = request.headers["authorization"] ?? null;
      requests.push({
        method: request.method ?? "GET",
        path,
        authorization: typeof authorization === "string" ? authorization : null,
        body,
      });

      const json = (status: number, payload: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(payload));
      };

      if (request.method === "GET" && path === "/v1/models") {
        json(200, {
          object: "list",
          // Deliberately the oMLX ordering: a non-TTS audio model first.
          data: [
            { id: "mock-asr", object: "model", model_type: "audio_stt" },
            { id: "mock-tts", object: "model", model_type: "audio_tts" },
            { id: "mock-chat", object: "model", model_type: "llm" },
          ],
        });
        return;
      }

      if (request.method === "GET" && path === "/v1/audio/voices") {
        if (state.voices === null) {
          json(404, { error: { message: "not found" } });
          return;
        }
        const model = new URL(url, "http://127.0.0.1").searchParams.get(
          "model",
        );
        if (model === null || model.length === 0) {
          json(400, {
            error: { message: "'model' query parameter is required" },
          });
          return;
        }
        json(200, { model, voices: state.voices });
        return;
      }

      if (request.method === "POST" && path === "/v1/audio/speech") {
        const reply = (): void => {
          if (state.failStatus !== 0) {
            json(state.failStatus, {
              error: {
                message: state.failBody.length > 0 ? state.failBody : "failure",
                type: "server_error",
              },
            });
            return;
          }
          if (state.rejectMp3 && body?.["response_format"] === "mp3") {
            json(400, {
              error: {
                message:
                  "response_format 'mp3' is not supported; use wav instead",
                type: "invalid_request_error",
              },
            });
            return;
          }
          // Always valid WAV bytes: the stubbed `play()` never really decodes,
          // and a decodable payload keeps the element from firing `error` (which
          // would drain the queue early).
          const audio = silentWav(0.5);
          response.writeHead(200, {
            "content-type": "audio/wav",
            "content-length": String(audio.length),
          });
          response.end(audio);
        };
        if (state.speechDelayMs > 0) setTimeout(reply, state.speechDelayMs);
        else reply();
        return;
      }

      json(404, { error: { message: "not found" } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      state.port = port;
      state.baseUrl = `http://127.0.0.1:${port}/v1`;
      state.close = async () => {
        await new Promise<void>((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        });
      };
      resolve(state);
    });
  });
}
