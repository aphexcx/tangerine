import type { Deps } from "../deps.js";

export const RECORDING_STATUS_PATH = "/twilio/recording-status";

export async function startRecording(
  deps: Pick<Deps, "twilio" | "config" | "log">,
  callSid: string,
): Promise<void> {
  try {
    if (!deps.twilio) throw new Error("Twilio provider is disabled");
    const recording = await deps.twilio.calls(callSid).recordings.create({
      recordingChannels: "dual",
      recordingStatusCallback: `${deps.config.PUBLIC_BASE_URL}${RECORDING_STATUS_PATH}`,
      recordingStatusCallbackEvent: ["completed"],
    });
    deps.log.info({ callSid, recordingSid: recording.sid }, "recording started");
  } catch (err) {
    deps.log.error({ err, callSid }, "failed to start recording");
  }
}
