import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { z } from "zod";
import { SERVER_ACKNOWLEDGEMENTS, withoutServerAcknowledgements } from "../agent/speech.js";

const identifier = z.string().trim().min(1).max(100);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const interval = z
  .strictObject({ open: time, close: time })
  .refine((item) => item.open < item.close);
export const officeHoursSchema = z.strictObject({
  monday: z.array(interval).max(4),
  tuesday: z.array(interval).max(4),
  wednesday: z.array(interval).max(4),
  thursday: z.array(interval).max(4),
  friday: z.array(interval).max(4),
  saturday: z.array(interval).max(4),
  sunday: z.array(interval).max(4),
  closures: z.array(z.iso.date()).max(366),
});

export function ordinaryDestination(value: string): boolean {
  const phone = parsePhoneNumberFromString(value);
  return (
    !!phone &&
    phone.number === value &&
    phone.isValid() &&
    (phone.country === "US" || phone.country === "CA") &&
    ["FIXED_LINE", "MOBILE", "FIXED_LINE_OR_MOBILE"].includes(phone.getType() ?? "")
  );
}

export const routingSchema = z
  .strictObject({
    departments: z
      .array(
        z.strictObject({
          id: identifier,
          label: identifier,
          number: z
            .string()
            .refine(ordinaryDestination, "Destination must be an ordinary US or Canadian number"),
          officeHours: officeHoursSchema.optional(),
          showCallerNumber: z.boolean().optional(),
        }),
      )
      .max(20),
  })
  .superRefine((routing, ctx) => {
    if (new Set(routing.departments.map((item) => item.id)).size !== routing.departments.length)
      ctx.addIssue({
        code: "custom",
        path: ["departments"],
        message: "Department IDs must be unique",
      });
    if (
      new Set(routing.departments.map((item) => item.label.toLowerCase())).size !==
      routing.departments.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["departments"],
        message: "Department labels must be unique",
      });
  });

type Department = z.infer<typeof routingSchema>["departments"][number];

const normalize = (value: string) =>
  value
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
const agentText = (value: string) => normalize(withoutServerAcknowledgements(normalize(value)));
const initialOffers = (department: Department) => {
  const label = normalize(department.label);
  return [
    `would you like me to connect you to ${label}`,
    `would you like me to connect you to the ${label}`,
  ];
};
const clarificationQuestions = (department: Department) => {
  const label = normalize(department.label);
  return [
    `should i connect you to ${label} yes or no`,
    `should i connect you to the ${label} yes or no`,
  ];
};
const acknowledgementWords = Object.values(SERVER_ACKNOWLEDGEMENTS).map((phrase) =>
  normalize(phrase).split(" "),
);

function cutOffQuestion(content: string) {
  const text = agentText(content);
  const starts = [
    "",
    ...acknowledgementWords.flatMap((words) =>
      words.map((_word, count) => `${words.slice(0, count + 1).join(" ")} `),
    ),
  ];
  return starts.filter((start) => text.startsWith(start)).map((start) => text.slice(start.length));
}

function interruptedQuestion(department: Department, content: string) {
  const questions = [...initialOffers(department), ...clarificationQuestions(department)];
  return cutOffQuestion(content).some(
    (rest) =>
      rest.length > 0 &&
      questions.some((question) => question.length > rest.length && question.startsWith(rest)),
  );
}

export function departmentOffer(
  departments: z.infer<typeof routingSchema>["departments"],
  transcript: readonly { role: "agent" | "user"; content: string }[],
) {
  const answer = transcript.at(-1);
  const question = transcript.at(-2);
  if (answer?.role !== "user" || question?.role !== "agent") return null;
  const spoken = normalize(answer.content);
  const declines = (value: string) =>
    /\b(?:no|not|dont|do not|wait|actually|never mind|hold on|instead|but|first|cancel|rather|message|stop|later|different)\b/.test(
      value,
    );
  const declined = declines(spoken);
  const affirmative =
    spoken.split(" ").length <= 8 &&
    /^(?:yes|yeah|yep|yup|sure|ok|okay|please|correct|right|absolutely|go ahead|thats right|that would be great)(?: (?:please|thanks|thank you|go ahead|thatd be great|that would be great|great|absolutely|sure|okay|ok|yes|sounds good|id like that|connect me|connect me now))*$/.test(
      spoken,
    ) &&
    !declined;
  const earlier = transcript.slice(0, -2);
  const failedBefore = (department: Department) => {
    for (let index = earlier.length - 1; index >= 0; index -= 1) {
      const turn = earlier[index];
      if (!turn) break;
      if (turn.role === "user") {
        if (declines(normalize(turn.content))) return false;
        continue;
      }
      const text = agentText(turn.content);
      if (clarificationQuestions(department).includes(text)) return true;
      if (initialOffers(department).includes(text)) continue;
      return earlier[index + 1]?.role === "user" && interruptedQuestion(department, turn.content);
    }
    return false;
  };
  const text = agentText(question.content);
  const matches = departments.filter((department) =>
    [...initialOffers(department), ...clarificationQuestions(department)].includes(text),
  );
  const department = matches[0];
  if (matches.length === 1 && department) {
    const clarification = clarificationQuestions(department).includes(text);
    return {
      department,
      outcome: declined ? "declined" : affirmative ? "agreed" : "unclear",
      clarification: clarification || failedBefore(department),
    } as const;
  }
  if (
    matches.length ||
    declined ||
    spoken.split(" ").length > 8 ||
    /\b(?:what|when|where|why|how|who|which|can|could|do|does|is|are)\b/.test(spoken) ||
    !/^(?:yes|yeah|yep|yup|sure|ok|okay|please|correct|right|absolutely|go ahead)\b/.test(spoken)
  )
    return null;
  const cutClarification = cutOffQuestion(question.content).some(
    (rest) =>
      rest.length > 0 &&
      !departments.some((item) => initialOffers(item).some((offer) => offer.startsWith(rest))) &&
      departments.some((item) =>
        clarificationQuestions(item).some((clarification) => clarification.startsWith(rest)),
      ),
  );
  const candidates = departments
    .filter((item) => interruptedQuestion(item, question.content))
    .map((item) => ({ department: item, retried: cutClarification || failedBefore(item) }));
  return candidates.length ? ({ outcome: "interrupted", candidates } as const) : null;
}

export function confirmedDepartment(
  departments: z.infer<typeof routingSchema>["departments"],
  transcript: readonly { role: "agent" | "user"; content: string }[],
) {
  const offer = departmentOffer(departments, transcript);
  return offer?.outcome === "agreed" ? offer.department : null;
}

export function isOfficeOpen(
  hours: z.infer<typeof officeHoursSchema> | null,
  timezone: string,
  now: Date,
): boolean {
  if (!hours) return false;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const value = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value;
    const date = `${value("year")}-${value("month")}-${value("day")}`;
    const day = value("weekday")?.toLowerCase() as keyof Omit<
      z.infer<typeof officeHoursSchema>,
      "closures"
    >;
    const clock = `${value("hour")}:${value("minute")}`;
    if (hours.closures.includes(date) || !hours[day]) return false;
    return hours[day].some((item) => item.open <= clock && clock < item.close);
  } catch {
    return false;
  }
}
