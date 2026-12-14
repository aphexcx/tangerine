export {
  EMERGENCY_TYPES,
  type EmergencyType,
  emergencyDisposition,
  isLifeSafety,
  safetyInstruction,
} from "./emergency-lifecycle.js";

export const EMERGENCY_DEFINITION =
  "An emergency is one of three kinds. A person in danger: someone who is hurt, unresponsive or in immediate danger right now, from an injury, a medical problem or a threat from another person who is there now; use emergency_type person_in_danger. Life safety: a gas smell, fire or smoke, or a carbon monoxide alarm; use gas, fire, smoke or carbon_monoxide. Property: active flooding or a burst pipe, sewage backup, no heat at all when it is freezing outside, no power to the whole unit, sparking outlets, someone locked out at night with no safe place to go, or a security breach such as a broken door or window; use property. Sparking with a burning smell or heat is property. A past injury, a break-in with nobody in danger now, a minor complaint, a worry, or help that has already come is not a person in danger.";

export const OTHER_QUESTIONS_DURING_EMERGENCY =
  "If they ask about anything else, say in one short clause that the office will follow up on other questions, then go on with the emergency. Never offer or promise to help with it later in this call.";
