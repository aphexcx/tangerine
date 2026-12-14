export type RoutingSafetyFailure =
  | "provider_error"
  | "wrong_shape"
  | "max_tokens"
  | "not_json"
  | "refusal"
  | "unknown_stop";

export class RoutingSafetyError extends Error {
  constructor(readonly category: RoutingSafetyFailure) {
    super("Routing safety check failed");
  }
}
