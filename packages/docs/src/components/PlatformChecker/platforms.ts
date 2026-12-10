/*
 * Every fact here also appears in docs/fundamentals/supported-platforms.mdx.
 * Change both together: llms-full.txt and the search index read only the page text.
 */

export type Host = "macos" | "linux" | "windows";

export type FrameworkId = "react-native" | "expo" | "flutter" | "native" | "web";

export interface DocLink {
  label: string;
  to: string;
}

export interface Fact {
  /** `backticks` render as code. */
  text: string;
  links?: DocLink[];
}

export interface Device {
  id: string;
  label: string;
  /** How the summary names the device, for example "a physical iPhone". */
  name: string;
  hosts: Host[];
  /** Why the hosts missing from `hosts` cannot run this device. */
  unsupportedHost?: Fact;
  requirements: Fact[];
  hostRequirements?: Partial<Record<Host, Fact[]>>;
  limits?: Fact[];
  /** Shown for React Native and Expo apps. */
  reactNative?: Fact;
  docs?: DocLink[];
}

export interface Platform {
  id: string;
  label: string;
  /** Platforms with the same group share one choice and get a second row. */
  group?: string;
  section: DocLink;
  frameworks: FrameworkId[];
  requirements?: Fact[];
  limits?: Fact[];
  devices: Device[];
  docs?: DocLink[];
}

export const HOSTS: { id: Host; label: string }[] = [
  { id: "macos", label: "macOS" },
  { id: "linux", label: "Linux" },
  { id: "windows", label: "Windows" },
];

export const FRAMEWORKS: Record<FrameworkId, string> = {
  "react-native": "React Native",
  "expo": "Expo",
  "flutter": "Flutter",
  "native": "Native",
  "web": "Web",
};

export const NO_FRAMEWORK_SETUP: Fact = {
  text: "You need no extra setup for a framework.",
};

const ARGENT_CLOUD: DocLink = {
  label: "Argent Cloud",
  to: "/docs/cloud/fundamentals/getting-started",
};

const REACT_NATIVE_EXTRAS: Fact = {
  text: "For React Native apps, the agent can also debug JavaScript and profile React.",
  links: [
    { label: "Debugging", to: "/docs/features/debugging" },
    { label: "Profiling", to: "/docs/features/profiling" },
  ],
};

const ANDROID_TOOLS: Fact = {
  text: "Your computer needs the Android SDK Platform Tools. To start emulators, it also needs the Android Emulator package.",
};

const CLOUD_CLI: Fact = {
  text: "Argent includes the Argent Cloud CLI for macOS with Apple silicon and for Linux.",
};

const CLOUD_ON_WINDOWS: Partial<Record<Host, Fact[]>> = {
  windows: [{ text: "On Windows, install Argent in WSL." }],
};

const TV_REMOTE: Fact = {
  text: "The agent moves through a TV app with the arrow and select buttons of the remote. The agent does not use touch gestures on a TV.",
};

const IOS_SECTION: DocLink = { label: "iOS", to: "/docs/fundamentals/supported-platforms#ios" };
const ANDROID_SECTION: DocLink = {
  label: "Android",
  to: "/docs/fundamentals/supported-platforms#android",
};
const TV_SECTION: DocLink = { label: "TV", to: "/docs/fundamentals/supported-platforms#tv" };

export const PLATFORMS: Platform[] = [
  {
    id: "ios",
    label: "iOS",
    section: IOS_SECTION,
    frameworks: ["react-native", "expo", "flutter", "native"],
    devices: [
      {
        id: "simulator",
        label: "Simulator",
        name: "an iOS simulator",
        hosts: ["macos"],
        unsupportedHost: {
          text: "Argent drives iOS simulators on a Mac with Xcode. On a computer without Xcode, use iOS simulators on Argent Cloud.",
          links: [ARGENT_CLOUD],
        },
        requirements: [{ text: "Your Mac needs Xcode." }],
        reactNative: REACT_NATIVE_EXTRAS,
      },
      {
        id: "physical",
        label: "Physical iPhone",
        name: "a physical iPhone",
        hosts: ["macos"],
        unsupportedHost: {
          text: "Argent drives physical iPhones that you connect to your Mac in Xcode.",
        },
        requirements: [
          {
            text: "Connect the iPhone to your Mac with a cable or over the network in Xcode.",
          },
        ],
        limits: [
          { text: "The agent works in one app at a time." },
          {
            text: "Some simulator tools do not work, for example network capture and rotation on command.",
          },
          { text: "Physical iPads are not supported yet." },
        ],
        reactNative: REACT_NATIVE_EXTRAS,
        docs: [{ label: "Physical iOS devices", to: "/docs/features/physical-ios-devices" }],
      },
      {
        id: "cloud",
        label: "Argent Cloud",
        name: "an iOS simulator on Argent Cloud",
        hosts: ["macos", "linux", "windows"],
        requirements: [CLOUD_CLI],
        hostRequirements: CLOUD_ON_WINDOWS,
        limits: [
          {
            text: "On a hosted simulator, the agent cannot use all tools.",
            links: [
              {
                label: "What the agent does on a hosted simulator",
                to: "/docs/cloud/integrations/argent#what-the-agent-does-on-a-hosted-simulator",
              },
            ],
          },
        ],
        docs: [ARGENT_CLOUD],
      },
    ],
  },
  {
    id: "android",
    label: "Android",
    section: ANDROID_SECTION,
    frameworks: ["react-native", "expo", "flutter", "native"],
    devices: [
      {
        id: "emulator",
        label: "Emulator",
        name: "an Android emulator",
        hosts: ["macos", "linux", "windows"],
        requirements: [ANDROID_TOOLS],
        reactNative: REACT_NATIVE_EXTRAS,
      },
      {
        id: "physical",
        label: "Physical device",
        name: "a physical Android device",
        hosts: ["macos", "linux", "windows"],
        requirements: [
          { text: "Turn on USB debugging on the device." },
          { text: "Your computer needs the Android SDK Platform Tools." },
        ],
        reactNative: REACT_NATIVE_EXTRAS,
      },
      {
        id: "cloud",
        label: "Argent Cloud",
        name: "an Android emulator on Argent Cloud",
        hosts: ["macos", "linux", "windows"],
        requirements: [CLOUD_CLI],
        hostRequirements: CLOUD_ON_WINDOWS,
        limits: [
          {
            text: "Argent Cloud hosts Android emulators for organizations with Android access. To get access, join the waitlist.",
            links: [
              {
                label: "Android waitlist",
                to: "https://argent.swmansion.com/cloud/#android-waitlist",
              },
            ],
          },
        ],
        docs: [ARGENT_CLOUD],
      },
    ],
  },
  {
    id: "apple-tv",
    label: "Apple TV",
    group: "TV",
    section: TV_SECTION,
    frameworks: ["react-native", "expo", "native"],
    limits: [TV_REMOTE],
    devices: [
      {
        id: "simulator",
        label: "Simulator",
        name: "a tvOS simulator",
        hosts: ["macos"],
        unsupportedHost: { text: "Apple TV simulators need macOS with Xcode." },
        requirements: [{ text: "Your Mac needs Xcode. Xcode downloads tvOS when needed." }],
      },
    ],
  },
  {
    id: "android-tv",
    label: "Android TV",
    group: "TV",
    section: TV_SECTION,
    frameworks: ["react-native", "expo", "flutter", "native"],
    limits: [TV_REMOTE],
    devices: [
      {
        id: "emulator",
        label: "Emulator",
        name: "an Android TV emulator",
        hosts: ["macos", "linux", "windows"],
        requirements: [{ text: "Your computer needs the same tools as for Android." }],
      },
      {
        id: "physical",
        label: "Device",
        name: "an Android TV or Google TV device",
        hosts: ["macos", "linux", "windows"],
        requirements: [{ text: "Your computer needs the same tools as for Android." }],
      },
    ],
  },
  {
    id: "fire-tv",
    label: "Fire TV",
    group: "TV",
    section: TV_SECTION,
    frameworks: ["react-native"],
    limits: [TV_REMOTE],
    devices: [
      {
        id: "virtual",
        label: "Vega virtual device",
        name: "a Vega virtual device",
        hosts: ["macos", "linux"],
        unsupportedHost: { text: "The Vega SDK runs on macOS and Linux." },
        requirements: [
          { text: "Your computer needs the Vega SDK and the Android SDK Platform Tools." },
        ],
      },
      {
        id: "physical",
        label: "Fire TV device",
        name: "a Fire TV device on Vega OS",
        hosts: ["macos", "linux"],
        unsupportedHost: { text: "The Vega SDK runs on macOS and Linux." },
        requirements: [
          { text: "Your computer needs the Vega SDK and the Android SDK Platform Tools." },
        ],
      },
    ],
  },
  {
    id: "web",
    label: "Electron and web",
    section: {
      label: "Electron and web",
      to: "/docs/fundamentals/supported-platforms#electron-and-web",
    },
    frameworks: ["web", "react-native", "expo"],
    devices: [
      {
        id: "chromium",
        label: "Electron or Chromium",
        name: "Electron or a Chromium browser",
        hosts: ["macos", "linux", "windows"],
        requirements: [
          {
            text: "Start the browser or the app with the `--remote-debugging-port` option. Argent can also start your Electron app.",
          },
        ],
        reactNative: {
          text: "Argent controls the web build of a React Native or Expo app in Chrome or other Chromium browsers.",
        },
      },
    ],
  },
  {
    id: "mac",
    label: "Mac apps",
    section: { label: "Mac apps", to: "/docs/fundamentals/supported-platforms#mac-apps" },
    frameworks: ["native", "react-native"],
    devices: [
      {
        id: "mac",
        label: "Your Mac",
        name: "your Mac",
        hosts: ["macos"],
        unsupportedHost: { text: "Mac apps need macOS 14.4 or later." },
        requirements: [
          {
            text: "Argent controls your own Mac apps built with AppKit, SwiftUI, react-native-macos, or Mac Catalyst.",
          },
          { text: "Your Mac needs macOS 14.4 or later." },
        ],
        limits: [{ text: "Argent does not control Apple apps or “Designed for iPad” apps." }],
        reactNative: REACT_NATIVE_EXTRAS,
        docs: [{ label: "Mac apps", to: "/docs/features/mac-apps" }],
      },
    ],
  },
  {
    id: "harmonyos",
    label: "HarmonyOS",
    section: { label: "HarmonyOS", to: "/docs/fundamentals/supported-platforms#harmonyos" },
    frameworks: ["react-native", "flutter", "native"],
    requirements: [
      {
        text: "HarmonyOS support is experimental and off by default. To turn it on, run `argent enable harmonyos`.",
      },
    ],
    limits: [
      {
        text: "Some tools do not work, for example rotation, custom gestures, screen recording, profiling, and JavaScript debugging.",
      },
      { text: "To install an app, give the agent a single `.hap` file." },
    ],
    docs: [{ label: "Feature flags", to: "/docs/reference/configuration#feature-flags" }],
    devices: [
      {
        id: "emulator",
        label: "Emulator",
        name: "a DevEco Studio emulator",
        hosts: ["macos", "windows"],
        unsupportedHost: { text: "DevEco Studio runs on macOS and Windows." },
        requirements: [{ text: "Your computer needs DevEco Studio." }],
        limits: [
          {
            text: "Huawei offers the emulator image for download only in mainland China. Outside mainland China, you cannot create an emulator until you get an image.",
          },
        ],
      },
      {
        id: "physical",
        label: "Phone",
        name: "a HarmonyOS phone",
        hosts: ["macos", "linux", "windows"],
        requirements: [
          { text: "Turn on USB debugging on the phone." },
          {
            text: "Your computer needs DevEco Studio. For a phone only, `hdc` (the HarmonyOS device connector) is sufficient.",
          },
        ],
        hostRequirements: {
          linux: [{ text: "DevEco Studio runs on macOS and Windows. On Linux, use `hdc`." }],
        },
      },
    ],
  },
];
