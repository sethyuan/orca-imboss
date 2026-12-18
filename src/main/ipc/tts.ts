import { TTS_MAX_API_KEY_LENGTH } from "@shared/constants/tts";
import { parseTtsConfigPatch } from "../tts/config";
import * as tts from "../tts/speaker";
import { assertInteger, assertString } from "./helpers";
import type { Binder } from "../rpc/types";

/**
 * Read-aloud channels. Every argument is validated here; the API key is only
 * ever accepted inbound (never returned — `tts:getState` carries a mask).
 */
export function registerTtsHandlers(bind: Binder): void {
  bind("tts:getState", () => tts.getState());

  bind("tts:updateConfig", (_ctx, patch: unknown) =>
    tts.updateConfig(parseTtsConfigPatch(patch)),
  );

  bind("tts:setKey", (_ctx, apiKey: unknown) => {
    const key = assertString(apiKey, "API key");
    if (key.length > TTS_MAX_API_KEY_LENGTH) {
      throw new Error("API key is too long.");
    }
    return tts.setKey(key);
  });

  bind("tts:clearKey", () => tts.clearKey());

  bind("tts:refreshCatalog", () => tts.refreshCatalog());

  bind("tts:preview", () => tts.preview());

  bind("tts:speakMessage", (_ctx, messageId: unknown) =>
    tts.speakMessage(assertInteger(messageId, "message id")),
  );

  bind("tts:stop", () => {
    tts.stop();
  });
}
