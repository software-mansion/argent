export type PromptClip = {
  src: string;
  width: number;
  height: number;
  caption: string;
};

export const PROMPT_CLIPS: Record<string, PromptClip> = {
  "Boot an iOS simulator and launch my app.": {
    src: "/video/prompt-launch-app.mp4",
    width: 414,
    height: 900,
    caption: "The agent boots the simulator, builds and installs the app, and opens it.",
  },
  "Tap through the sign-up flow and tell me where it breaks.": {
    src: "/video/prompt-sign-up-flow.mp4",
    width: 414,
    height: 900,
    caption: "The agent fills in the sign-up form and gets an error on the password step.",
  },
  "Find out why the feed screen is slow.": {
    src: "/video/prompt-slow-feed.mp4",
    width: 414,
    height: 900,
    caption:
      "The agent starts the native profiler and scrolls the feed. Then it reads the profile.",
  },
};
