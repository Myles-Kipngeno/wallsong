// Words in lyrics that get an emoji when they're sung: love gets a heart, hug a
// hug, home a house, gun a pistol and so on. English plus some Swahili.
// Plurals and endings are handled (guns, homes, loving, hugging, cried), and
// "lovin'" style spellings too.

const GROUPS: Array<[string, string]> = [
  // Love and people
  ["❤️", "love lover lovers heart hearts darling sweetheart valentine upendo mapenzi moyo nakupenda"],
  ["💔", "heartbreak heartbroken breakup"],
  ["🤗", "hug cuddle embrace kumbatia"],
  ["💋", "kiss lips busu"],
  ["💍", "ring marry married wedding engaged"],
  ["🤝", "friend friends together trust homie"],
  ["👋", "goodbye bye hello hey"],
  ["🥀", "lonely alone"],
  // Feelings
  ["😢", "cry tears sad sorrow weep machozi"],
  ["😊", "smile happy joy"],
  ["😂", "laugh laughter"],
  ["😴", "sleep sleepy tired"],
  ["🤪", "crazy insane"],
  ["💭", "dream dreams think thought mind"],
  ["🥶", "cold freeze frozen"],
  ["😈", "devil demon sin sinner hell wicked"],
  ["😇", "angel heaven malaika"],
  ["🙏", "pray prayer god lord bless blessing amen mungu"],
  ["💯", "real truth honest"],
  ["👀", "eyes watching stare"],
  // Danger
  ["🔫", "gun pistol glock trigger bullet"],
  ["💀", "dead death die dying skull grave kill killer"],
  ["⚔️", "war battle sword"],
  ["🥊", "fight fighter punch"],
  ["🐍", "snake snakes"],
  // Money and status
  ["💰", "money cash rich dollar bank wealth pesa"],
  ["💸", "spend racks bands"],
  ["🤑", "millionaire billionaire"],
  ["💎", "diamond jewel jewels"],
  ["👑", "king queen crown royal royalty"],
  ["🏆", "win winner winning champion trophy victory"],
  ["🐐", "goat"],
  // Home and things
  ["🏠", "home house nyumbani nyumba"],
  ["🔑", "key keys"],
  ["🚪", "door"],
  ["🛏️", "bed"],
  ["📱", "phone call calling text simu"],
  ["📸", "camera picture photo"],
  ["🎬", "movie movies film"],
  ["🎁", "gift present"],
  ["☕", "coffee"],
  ["🔒", "lock locked"],
  ["🪞", "mirror"],
  // Party
  ["🎵", "song music melody sing singing tune wimbo"],
  ["🎤", "mic microphone"],
  ["🥁", "drum drums ngoma"],
  ["💃", "dance dancing dancer cheza"],
  ["🎉", "party celebrate celebration club sherehe"],
  ["🍷", "wine"],
  ["🍾", "champagne"],
  ["🥃", "whiskey whisky liquor tequila henny"],
  ["🍺", "beer"],
  ["🥂", "drink drinks cheers toast"],
  ["💨", "smoke smoking"],
  // Nature and sky
  ["🔥", "fire flame flames burn burning lit hot moto"],
  ["🧊", "ice"],
  ["❄️", "snow winter"],
  ["🌙", "moon moonlight mwezi"],
  ["🌃", "night nights tonight midnight usiku"],
  ["⭐", "star stars starlight nyota"],
  ["☀️", "sun sunshine sunny summer jua"],
  ["🌅", "sunrise dawn morning"],
  ["🌇", "sunset"],
  ["🌧️", "rain raining rainy mvua"],
  ["⛈️", "storm thunder"],
  ["⚡", "lightning electric power"],
  ["🌈", "rainbow"],
  ["🌊", "ocean sea wave waves tide"],
  ["🏖️", "beach"],
  ["🏝️", "island paradise"],
  ["💧", "water maji"],
  ["🌹", "rose roses"],
  ["🌸", "flower flowers bloom"],
  ["🍀", "luck lucky"],
  ["🌍", "world earth planet dunia"],
  ["☁️", "cloud clouds sky"],
  ["🦋", "butterfly butterflies"],
  ["🐺", "wolf wolves"],
  ["🦁", "lion simba"],
  ["🐶", "dog dogs"],
  // Moving
  ["🚗", "car cars drive driving ride riding gari"],
  ["🛣️", "road highway"],
  ["✈️", "plane fly flying flight jet"],
  ["🚀", "rocket space"],
  ["🏃", "run running runaway"],
  ["⏳", "forever waiting wait"],
  ["⏰", "clock"],
  ["🕊️", "peace freedom free"],
];

const LOOKUP = new Map<string, string>();
for (const [emoji, words] of GROUPS) for (const w of words.split(" ")) if (w) LOOKUP.set(w, emoji);

/** Plain lowercase letters, with apostrophes dropped ("lovin'" -> "lovin", "don't" -> "dont"). */
function clean(word: string): string {
  return word
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z]/g, "");
}

/** Possible dictionary forms of a sung word, most likely first. */
function forms(w: string): string[] {
  const out = [w];
  const add = (s: string) => {
    if (s.length >= 2) out.push(s);
  };
  // lovin -> loving
  if (w.endsWith("in")) add(`${w}g`);
  const base = w.endsWith("in") ? `${w}g` : w;
  if (base.endsWith("ies")) add(`${base.slice(0, -3)}y`);
  if (base.endsWith("ied")) add(`${base.slice(0, -3)}y`);
  if (base.endsWith("es")) add(base.slice(0, -2));
  if (base.endsWith("s") && !base.endsWith("ss")) add(base.slice(0, -1));
  for (const end of ["ing", "ed", "er"]) {
    if (!base.endsWith(end)) continue;
    const stem = base.slice(0, -end.length);
    add(stem);
    add(`${stem}e`); // loving -> love, danced -> dance
    // hugging -> hug, stopped -> stop
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) add(stem.slice(0, -1));
  }
  return out;
}

/** The emoji for a sung word, or null. */
export function emojiFor(word: string): string | null {
  const w = clean(word);
  if (w.length < 2) return null;
  for (const f of forms(w)) {
    const hit = LOOKUP.get(f);
    if (hit) return hit;
  }
  return null;
}
