import type { DesktopPort } from "./desktop.ts";
import { warn } from "./log.ts";
import type { SpeechEvent } from "./speech.ts";

/**
 * Types each recognized utterance at the current cursor position.
 * Speech that begins or ends while the session is locked is dropped instead of queued.
 */
export async function dictate(events: AsyncIterable<SpeechEvent>, desktop: DesktopPort,
  report: (message: string) => void = warn): Promise<void> {
  const lockedOnsets = new Set<number>();
  for await (const event of events) {
    if (event.type === "start") {
      if (await desktop.locked()) lockedOnsets.add(event.startedAt);
    } else if (event.text) {
      // The transcript arrives after a pause, so a lock can overtake speech that began earlier.
      if (lockedOnsets.delete(event.startedAt) || await desktop.locked()) continue;
      try {
        await desktop.type(event.text);
      } catch (cause) {
        const { message } = cause as Partial<Error>;
        report(`这段话没有输入，请手动处理：「${event.text}」（${message || String(cause)}）`);
      }
    }
  }
}
