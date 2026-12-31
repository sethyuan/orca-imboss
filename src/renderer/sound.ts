import {
  DEFAULT_NOTIFICATION_SOUND,
  NOTIFICATION_SOUND_OFF,
  sanitizeNotificationSound,
} from "@shared/constants/notification-sound";
import { SettingKeys } from "@shared/constants/settings";
import bellSound from "./assets/notify-bell.wav";
import chimeSound from "./assets/notify-chime.wav";
import knockSound from "./assets/notify-knock.wav";
import popSound from "./assets/notify-pop.wav";
import pulseSound from "./assets/notify-pulse.wav";
import notifySound from "./assets/notify.wav";

/** One URL per `NOTIFICATION_SOUND_OPTIONS` id; `off` has no entry. */
const SOUND_URLS: Readonly<Record<string, string>> = {
  classic: notifySound,
  bell: bellSound,
  chime: chimeSound,
  pop: popSound,
  knock: knockSound,
  pulse: pulseSound,
};

let selectedId = DEFAULT_NOTIFICATION_SOUND;
let lastPlay = 0;
let preview: HTMLAudioElement | null = null;

/** Apply the stored choice (`initAppStore` at startup, and every pick). */
export function applyNotificationSound(value: string | null | undefined): void {
  selectedId = sanitizeNotificationSound(value);
  // Turning the sound off must not leave an audition still ringing.
  if (selectedId === NOTIFICATION_SOUND_OFF) stopPreview();
}

/** Persist a pick and apply it right away. */
export async function setNotificationSound(value: string): Promise<void> {
  applyNotificationSound(value);
  await imb.settings.set(SettingKeys.NotificationSound, selectedId);
}

/**
 * Audition a sound from the settings page. Not throttled — pressing the button
 * twice must play twice — but it spends the notification throttle, so a real
 * message arriving right after a preview does not layer on top of it.
 */
export function previewNotificationSound(value?: string): void {
  const id = sanitizeNotificationSound(value ?? selectedId);
  if (id === NOTIFICATION_SOUND_OFF) return;
  const url = SOUND_URLS[id];
  if (!url) return;
  stopPreview();
  lastPlay = Date.now();
  preview = startAudio(url);
}

/**
 * Play the notification sound the boss picked. Throttled so a burst of inbound
 * messages (e.g. several agents replying at once) does not produce overlapping
 * audio; `"off"` plays nothing at all. Any playback failure is ignored — a
 * missing audio device must never break the chat UI.
 */
export function playNotificationSound(): void {
  const url = SOUND_URLS[selectedId];
  if (!url) return;
  const now = Date.now();
  if (now - lastPlay < 1000) return;
  lastPlay = now;
  stopPreview();
  startAudio(url);
}

function stopPreview(): void {
  if (preview === null) return;
  try {
    preview.pause();
  } catch {
    // A dead audio element has nothing to stop.
  }
  preview = null;
}

function startAudio(url: string): HTMLAudioElement | null {
  try {
    const audio = new Audio(url);
    void audio.play().catch(() => {});
    return audio;
  } catch {
    return null;
  }
}
