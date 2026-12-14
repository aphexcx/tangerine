import type { Json } from "./server.js";

export const NUMBERS_PATH = "/api/cell/numbers";
const numberResource = "40000000-0000-4000-8000-000000000011";
const numberPhone = "+15550100011";
const numberTime = "2026-03-04T15:00:01.000Z";
const quoteExpiry = "2026-03-04T15:10:01.000Z";
const removalNotice =
  "The number stops working now and cannot be recovered. There is no refund or credit for the rest of this billing period. The lower monthly price starts at the next renewal.";

type Action = "purchase" | "removal";
type Quote = {
  action: Action;
  owner: string;
  state: "quoted" | "admitted" | "payment_failed";
  createdAt: string;
};
type Reply = { status: number; body: Json; effect: string };

export function numberFixture(propertyId: string) {
  const quotes = new Map<string, Quote>();
  const confirmations = new Map<string, string>();
  const inventory = [
    {
      id: numberResource,
      phoneNumber: numberPhone,
      status: "active",
      propertyId,
      removable: true,
      removalReason: null,
    },
    {
      id: "40000000-0000-4000-8000-000000000012",
      phoneNumber: "+15550100012",
      status: "active",
      propertyId: null,
      removable: false,
      removalReason: "protected",
    },
  ];
  const ok = (body: Json, effect = "read"): Reply => ({ status: 200, body, effect });
  const reject = (status: number, code: string): Reply => ({
    status,
    body: { error: { code } },
    effect: code,
  });
  const status = (operationId: string, quote: Quote) => ({
    action: quote.action,
    operationId,
    state: quote.state,
    errorCode: quote.state === "payment_failed" ? "payment_failed" : null,
    createdAt: quote.createdAt,
    updatedAt: quote.state === "payment_failed" ? "2026-03-04T15:00:10.000Z" : quote.createdAt,
    ...(quote.action === "purchase"
      ? { propertyId, phoneNumber: null }
      : { parkedFrom: null, effectStep: null, attempts: 0, phoneNumber: numberPhone }),
  });

  const handle = (
    method: string,
    path: string,
    keyId: string,
    key: string | null,
    raw: string,
  ): Reply => {
    if (method === "GET" && key === null && raw === "") {
      if (path === NUMBERS_PATH) return ok({ numbers: inventory });
      if (path === `${NUMBERS_PATH}/operations`)
        return ok({ operations: [...quotes].reverse().map(([id, quote]) => status(id, quote)) });
      if (path.startsWith(`${NUMBERS_PATH}/operations/`)) {
        const id = path.slice(NUMBERS_PATH.length + "/operations/".length);
        const quote = quotes.get(id);
        return quote ? ok({ operation: status(id, quote) }) : reject(404, "not_found");
      }
    }
    const [, action, step] = path.slice(NUMBERS_PATH.length).split("/");
    if (
      (action !== "purchase" && action !== "removal") ||
      (step !== "quote" && step !== "confirm") ||
      path !== `${NUMBERS_PATH}/${action}/${step}` ||
      method !== "POST"
    )
      throw new Error("unexpected number route");
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (step === "quote") {
      const expectedBody =
        action === "purchase" ? { propertyId, areaCode: "415" } : { resourceId: numberResource };
      if (
        key !== null ||
        Object.keys(input).length !== Object.keys(expectedBody).length ||
        Object.entries(expectedBody).some(([field, value]) => input[field] !== value)
      )
        throw new Error("unexpected number quote input");
      const index = quotes.size + 1;
      const operationId = `40000000-0000-4000-8000-${String(20 + index).padStart(12, "0")}`;
      const createdAt = new Date(Date.parse(numberTime) + (index - 1) * 1000).toISOString();
      quotes.set(operationId, { action, owner: keyId, state: "quoted", createdAt });
      return ok(
        {
          operationId,
          expiresAt: quoteExpiry,
          currency: "usd",
          currentNumbers: 2,
          ...(action === "purchase"
            ? {
                amountToday: 450,
                monthlyTotal: 2700,
                perNumber: 900,
                chargeToday: "prorated",
                resultingNumbers: 3,
              }
            : {
                phoneNumber: numberPhone,
                effective: "now",
                refund: false,
                recoverable: false,
                monthlyTotal: 900,
                message: removalNotice,
                resultingNumbers: 1,
              }),
        },
        "quote",
      );
    }
    if (
      !key ||
      !/^[\x21-\x7e]{1,128}$/.test(key) ||
      Object.keys(input).length !== 1 ||
      typeof input.operationId !== "string"
    )
      throw new Error("unexpected number confirmation input");
    const { operationId } = input;
    const quote = quotes.get(operationId);
    if (!quote || quote.action !== action || quote.owner !== keyId) return reject(404, "not_found");
    const identity = JSON.stringify([keyId, key]);
    const existing = confirmations.get(identity);
    if (existing !== undefined)
      return existing === operationId
        ? ok(status(operationId, quote), "replay")
        : reject(409, "idempotency_conflict");
    if (quote.state !== "quoted") return reject(409, "quote_used");
    if ([...quotes.values()].some((quote) => quote.state === "admitted"))
      return reject(409, action === "purchase" ? "purchase_in_progress" : "operation_in_progress");
    quote.state = "admitted";
    confirmations.set(identity, operationId);
    return ok(status(operationId, quote), "admitted");
  };
  return {
    handle,
    failPurchase(operationId: string) {
      const quote = quotes.get(operationId);
      if (quote?.action !== "purchase" || quote.state !== "admitted") return false;
      quote.state = "payment_failed";
      return true;
    },
  };
}
