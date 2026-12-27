// What this connector can do, once: Claude gets it in its instructions, and people get it from /help in the bot.
const ABILITIES: { what: string; ask: string; tools: string; maps?: true }[] = [
  { what: "Live bus times, and whether to hurry", ask: "When is the next 36 at stop 09048? I need 4 minutes to walk there.", tools: "next_bus" },
  { what: "Bus stops by name, road or around you", ask: "Which bus stops are near me?", tools: "find_bus_stops" },
  { what: "Bus routes, first and last buses, direct buses", ask: "When is the last 36 from Orchard?", tools: "bus_info" },
  { what: "The way there, step by step, with live times for the first bus and train alerts", ask: "How do I get from here to the Zoo?", tools: "compute_routes", maps: true },
  { what: "Train disruptions, crowded stations, lifts under maintenance", ask: "Is the Circle Line running? Is Bayfront crowded?", tools: "train_status" },
  { what: "Free car park lots, taxis, taxi stands, bicycle parking, road incidents, floods", ask: "Is there parking near Orchard station?", tools: "nearby_transport" },
  { what: "Places, opening hours, weather, places along a drive", ask: "Find a supermarket near Bayfront that is open now.", tools: "Google Maps tools", maps: true },
  { what: "Where you are, live as you walk, if you share it with the Telegram bot", ask: "Where am I, and where do I turn next?", tools: "my_location" },
  { what: "Ending your live location from Claude", ask: "Stop sharing my location.", tools: "stop_live_location" },
];
export const abilities = (maps: boolean, tools: boolean) =>
  ABILITIES.filter((a) => maps || !a.maps).map((a) => `- ${a.what}${tools ? ` (${a.tools})` : ""}: "${a.ask}"`).join("\n");
