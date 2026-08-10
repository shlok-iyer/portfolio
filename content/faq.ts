import { profile } from "./profile";

/**
 * Hand-written answers to the questions that don't need a model.
 *
 * Roughly half of what a portfolio bot gets asked is "how do I reach you",
 * "where are you", "are you a real person". Paying for an LLM call to read a
 * field out of profile.ts is waste, and worse, a model can phrase it slightly
 * wrong. These answers are exact and free.
 *
 * TWO RULES FOR EDITING:
 *
 * 1. Every answer interpolates from `profile` rather than restating it. That
 *    is what makes it structurally impossible for a canned answer to
 *    contradict the dossier the model is working from.
 * 2. `tag` must be a real topic id from lib/ledger.ts. It is how the coverage
 *    ledger learns that this topic has been served, which is what stops the
 *    same canned text being replayed verbatim when someone asks twice.
 *
 * `exact` strings must already be in normalised form — lowercase, no
 * punctuation. There is a dev-time assertion in lib/faq.ts that will shout if
 * one isn't.
 */

export type FaqEntry = {
  id: string;
  /** Ledger topic this answer covers. */
  tag: string;
  /** Normalised full questions — matched with ===, O(1). */
  exact: string[];
  /** Keywords contributing to the fuzzy score. */
  any: string[];
  /** At least one must be present or the entry is skipped entirely. */
  require?: string[];
  answer: string;
};

export const FAQ: FaqEntry[] = [
  {
    id: "contact",
    tag: "contact",
    exact: [
      "how do i contact you",
      "how can i contact you",
      "what is your email",
      "whats your email",
      "your email",
      "email",
      "how do i reach you",
      "can i email you",
      "contact",
    ],
    any: ["email", "contact", "reach", "mail", "get", "touch", "hire"],
    require: ["email", "contact", "reach", "mail", "touch"],
    answer: `Email is best — ${profile.email}. I read everything that comes in and reply properly rather than through a bot. If it's urgent, my phone number is ${profile.phone}.`,
  },
  {
    id: "resume",
    tag: "contact",
    exact: [
      "can i see your resume",
      "do you have a resume",
      "where is your resume",
      "resume",
      "cv",
      "send me your resume",
    ],
    any: ["resume", "cv", "curriculum", "vitae", "pdf", "download"],
    require: ["resume", "cv", "curriculum", "vitae"],
    answer: `There's a PDF of my résumé linked from the contact sheet on this site. Everything in it is also what I'm answering from here, so ask me directly if that's faster — or email me at ${profile.email} and I'll send it over.`,
  },
  {
    id: "links",
    tag: "contact",
    exact: [
      "what is your github",
      "whats your github",
      "github",
      "do you have a github",
      "what is your linkedin",
      "whats your linkedin",
      "linkedin",
      "where can i find your code",
    ],
    any: ["github", "linkedin", "profile", "code", "repo", "repository"],
    require: ["github", "linkedin", "repo", "repository"],
    answer: `GitHub is ${profile.links.github} and LinkedIn is ${profile.links.linkedin}. Most of what I've built recently was inside company repos, so the public side doesn't show all of it — ask me about any project and I'll tell you what I actually did.`,
  },
  {
    id: "location",
    tag: "bio",
    exact: [
      "where are you based",
      "where are you located",
      "where do you live",
      "what is your location",
      "location",
      "are you in bangalore",
    ],
    any: ["where", "based", "located", "location", "live", "city", "bangalore", "bengaluru", "relocate"],
    require: ["where", "based", "located", "location", "live", "city", "bangalore", "bengaluru"],
    answer: `${profile.location}. I've done all my work and study here so far.`,
  },
  {
    id: "status",
    tag: "edu",
    exact: [
      "where did you study",
      "what did you study",
      "what is your education",
      "education",
      "what is your degree",
      "what is your cgpa",
      "are you a student",
      "which college",
    ],
    any: ["study", "studied", "college", "university", "degree", "education", "cgpa", "grade", "student", "graduate", "bms"],
    require: ["study", "studied", "college", "university", "degree", "education", "cgpa", "student", "graduate", "bms"],
    answer: `${profile.education[0].qualification} at ${profile.education[0].institution}, ${profile.education[0].period}, ${profile.education[0].result}.`,
  },
  {
    id: "looking",
    tag: "looking",
    exact: [
      "what are you looking for",
      "what are you looking for next",
      "what kind of role are you looking for",
      "what do you want to do next",
      "are you looking for a job",
      "are you available",
    ],
    any: ["looking", "next", "role", "job", "opportunity", "hiring", "want", "available", "position"],
    require: ["looking", "role", "job", "opportunity", "hiring", "available", "position", "next"],
    answer: profile.lookingFor,
  },
  {
    id: "identity",
    tag: "identity",
    exact: [
      "are you real",
      "are you a bot",
      "are you an ai",
      "am i talking to a real person",
      "is this a bot",
      "are you shlok",
      "are you actually shlok",
      "is this actually you",
    ],
    any: ["real", "bot", "ai", "human", "actually", "really", "person", "chatbot", "robot"],
    require: ["real", "bot", "ai", "human", "person", "chatbot", "robot"],
    answer: `No — I'm a bot answering from Shlok's résumé, in his voice. He reads anything you send to ${profile.email} himself. Ask me about his work and I'll answer from what he's written down.`,
  },
  {
    id: "seedling",
    tag: "exp:seedling-labs",
    exact: [
      "what did you do at seedling labs",
      "what did you do at seedling",
      "tell me about seedling labs",
      "seedling labs",
      "seedling",
    ],
    any: ["seedling", "labs", "internship", "intern", "sprout", "platform"],
    require: ["seedling", "sprout"],
    answer: `I was a ${profile.experience[0].title} at ${profile.experience[0].org} from ${profile.experience[0].period.replace(" – ", " to ")}. I built Sprout, an AI teaching suite — lesson plans, auto-grading, question papers, a YouTube transcript analyzer — that ended up with 200+ teachers using it across two schools.`,
  },
  {
    id: "token-cost",
    tag: "llm-cost",
    exact: [
      "how did you cut token usage by 90",
      "how did you cut token usage",
      "how did you reduce token usage",
      "tell me about the token optimisation",
      "how did you cut llm costs",
    ],
    any: ["token", "tokens", "cost", "costs", "90", "cut", "reduce", "optimise", "optimize", "prompt", "cache", "cheaper"],
    require: ["token", "tokens", "cost", "costs", "90", "prompt"],
    answer: `The system prompt was around 100K tokens and every request shipped all of it. I keyed the prompts to subject-based hash sets so a request only carries the slice it needs, which cut token usage by 90% and took both the API bill and the latency down with it.`,
  },
  {
    id: "hobbies",
    tag: "hobbies",
    exact: [
      "what are your hobbies",
      "what do you do for fun",
      "what are your interests",
      "hobbies",
      "what do you do outside work",
      "tell me about yourself outside work",
    ],
    any: ["hobbies", "hobby", "fun", "interests", "outside", "free", "time", "personal"],
    require: ["hobbies", "hobby", "fun", "interests", "outside"],
    /* Mirrors the "not recorded" branch in content/systemPrompt.ts. When
       profile.hobbies gets real values, DELETE this entry rather than
       rewriting it — two sources for one answer is how they drift apart. */
    answer: `I haven't written that down here, so I'd rather not guess at it. Email me at ${profile.email} and I'll tell you properly.`,
  },
];
