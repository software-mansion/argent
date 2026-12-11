import React from "react";
import clsx from "clsx";
import { Check, Copy, Play, X } from "lucide-react";

import Video from "@site/src/components/Video";

import { PROMPT_CLIPS, type PromptClip } from "./clips";
import styles from "./styles.module.css";

type CopyState = "idle" | "copied" | "failed";

const COPY_LABELS: Record<CopyState, string> = {
  idle: "Copy prompt",
  copied: "Copied",
  failed: "Copy failed",
};

const COPY_ICONS: Record<CopyState, typeof Copy> = { idle: Copy, copied: Check, failed: X };

function textOf(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(textOf).join("");
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return textOf(node.props.children);
  }
  return "";
}

function promptsIn(children: React.ReactNode): string[] {
  const list = React.Children.toArray(children).find(
    React.isValidElement<{ children?: React.ReactNode }>
  );
  if (!list) {
    return [];
  }
  return React.Children.toArray(list.props.children)
    .filter(React.isValidElement)
    .map((item) => textOf(item).trim());
}

function useCopy(text: string): [CopyState, () => void] {
  const [state, setState] = React.useState<CopyState>("idle");

  React.useEffect(() => {
    if (state === "idle") {
      return undefined;
    }
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  };

  return [state, () => void copy()];
}

function CopyButton({ text }: { text: string }): React.ReactElement {
  const [state, copy] = useCopy(text);
  const Icon = COPY_ICONS[state];

  return (
    <>
      <button
        type="button"
        className={clsx(styles.copy, state === "copied" && styles.copied)}
        onClick={copy}
        aria-label={`${COPY_LABELS.idle}: ${text}`}
        title={COPY_LABELS[state]}>
        <Icon size={16} strokeWidth={2} aria-hidden="true" />
      </button>
      <span className={styles.status} aria-live="polite">
        {state === "idle" ? "" : COPY_LABELS[state]}
      </span>
    </>
  );
}

type PromptItemProps = {
  prompt: string;
  selected: boolean;
  onSelect: () => void;
};

function PromptItem({ prompt, selected, onSelect }: PromptItemProps): React.ReactElement {
  const hasClip = prompt in PROMPT_CLIPS;

  return (
    <li className={clsx(styles.item, selected && styles.selected)}>
      {hasClip ? (
        <button type="button" className={styles.prompt} aria-pressed={selected} onClick={onSelect}>
          <span className={styles.text}>{prompt}</span>
          <Play className={styles.play} size={14} strokeWidth={2.25} aria-hidden="true" />
        </button>
      ) : (
        <span className={styles.prompt}>
          <span className={styles.text}>{prompt}</span>
        </span>
      )}
      <CopyButton text={prompt} />
    </li>
  );
}

const CLIPS = Object.values(PROMPT_CLIPS);

function clipCaption(clip: PromptClip): string {
  return `${clip.caption} A real agent session on a demo app, with the waits cut.`;
}

/* Stacks every caption in one cell so switching clips keeps the height of the longest one. */
function CaptionStack({ current }: { current: PromptClip }): React.ReactElement {
  return (
    <span className={styles.captions}>
      {CLIPS.map((clip) => (
        <span
          key={clip.src}
          className={clsx(styles.caption, clip === current && styles.currentCaption)}>
          {clipCaption(clip)}
        </span>
      ))}
    </span>
  );
}

/* Wraps a Markdown list so the prompts stay plain text in llms-full.txt. */
export default function PromptList({ children }: { children: React.ReactNode }): React.JSX.Element {
  const prompts = promptsIn(children);
  const [selected, setSelected] = React.useState(() =>
    prompts.find((prompt) => prompt in PROMPT_CLIPS)
  );
  const clip = selected === undefined ? undefined : PROMPT_CLIPS[selected];

  return (
    <div className={clsx(styles.gallery, clip && styles.withPlayer)}>
      <ul className={styles.prompts}>
        {prompts.map((prompt) => (
          <PromptItem
            key={prompt}
            prompt={prompt}
            selected={prompt === selected}
            onSelect={() => setSelected(prompt)}
          />
        ))}
      </ul>
      {clip ? (
        <Video
          key={clip.src}
          src={clip.src}
          width={clip.width}
          height={clip.height}
          portrait
          caption={<CaptionStack current={clip} />}
          className={styles.player}
        />
      ) : null}
    </div>
  );
}
