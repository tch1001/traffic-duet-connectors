import type { Arrival } from "./bus";

const CUSHION = 1; // minutes to spare at the stop
const HURRY = 0.6; // hurrying takes about 60% of the usual walking time
const WORTH_IT = 5; // minutes saved that make hurrying worthwhile

export interface Advice {
  verdict: "no_rush" | "leave_now" | "hurry" | "wait_for_later_bus" | "no_bus_you_can_catch";
  summary: string;
  leave_in_minutes: number | null;
}

const mins = (n: number) => `${n} minute${n === 1 ? "" : "s"}`;
const inMins = (n: number) => (n === 0 ? "now" : `in ${mins(n)}`);

/** Do they need to rush? Arrivals must be sorted, soonest first. */
export function advise(service: string, arrivals: Arrival[], walk: number): Advice {
  const easy = arrivals.find((a) => a.minutes >= walk + CUSHION);
  const dash = arrivals.find((a) => a !== easy && a.minutes >= Math.ceil(walk * HURRY));
  // Only a bus that comes before the comfortable one is a reason to hurry.
  const early = dash && (!easy || dash.minutes < easy.minutes) ? dash : undefined;

  if (early && (!easy || easy.minutes - early.minutes > WORTH_IT)) {
    const other = easy
      ? `If you miss it, the next one you can catch comes ${inMins(easy.minutes)}.`
      : "No later bus is listed yet.";
    return {
      verdict: "hurry",
      summary: `Hurry: the ${service} comes ${inMins(early.minutes)}${walk ? ` and the walk takes ${mins(walk)}` : ""}, so go now. ${other}`,
      leave_in_minutes: 0,
    };
  }
  if (!easy) {
    return {
      verdict: "no_bus_you_can_catch",
      summary: arrivals.length
        ? `You can't reach the stop in time for any ${service} listed now. The last one listed comes ${inMins(arrivals[arrivals.length - 1].minutes)}.`
        : `No ${service} is listed at this stop now.`,
      leave_in_minutes: null,
    };
  }
  const leave = easy.minutes - walk - CUSHION;
  const after = arrivals.find((a) => a.minutes > easy.minutes);
  const next = after ? ` The one after comes ${inMins(after.minutes)}.` : "";
  if (easy !== arrivals[0]) {
    return {
      verdict: "wait_for_later_bus",
      summary: `Don't rush for the ${service} coming ${inMins(arrivals[0].minutes)}. Take the one ${inMins(easy.minutes)} and leave ${inMins(leave)}.${next}`,
      leave_in_minutes: leave,
    };
  }
  return leave <= 2
    ? {
        verdict: "leave_now",
        summary: `Leave ${inMins(leave)}, at a normal pace: the ${service} comes ${inMins(easy.minutes)}.${next}`,
        leave_in_minutes: leave,
      }
    : {
        verdict: "no_rush",
        summary: `No rush: the ${service} comes ${inMins(easy.minutes)}, so leave ${inMins(leave)}.${next}`,
        leave_in_minutes: leave,
      };
}
