import React from "react";
import { Check, Copy, FileText, X } from "lucide-react";
import { useDoc } from "@docusaurus/plugin-content-docs/client";

import styles from "./styles.module.css";

const STATES = ["idle", "copied", "failed"] as const;

type CopyState = (typeof STATES)[number];

const LABELS: Record<CopyState, string> = {
  idle: "Copy page",
  copied: "Copied",
  failed: "Copy failed",
};

const ICONS: Record<CopyState, typeof Copy> = { idle: Copy, copied: Check, failed: X };

function markdownUrl(permalink: string): string {
  return `${permalink.replace(/\/$/, "")}.md`;
}

async function fetchMarkdown(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  if (response.headers.get("content-type")?.includes("text/html")) {
    throw new Error(`${url} returned an HTML page`);
  }
  return response.text();
}

async function fetchMarkdownBlob(url: string): Promise<Blob> {
  return new Blob([await fetchMarkdown(url)], { type: "text/plain" });
}

function copyWithTextarea(text: string): void {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) {
    throw new Error("The browser refused to copy");
  }
}

/*
 * Safari allows a clipboard write only while the click is still being handled, so the
 * fetch goes into the ClipboardItem as a promise instead of being awaited first.
 */
async function copyMarkdown(url: string): Promise<void> {
  if (navigator.clipboard && typeof ClipboardItem !== "undefined") {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": fetchMarkdownBlob(url) })]);
    return;
  }
  const text = await fetchMarkdown(url);
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  copyWithTextarea(text);
}

export default function CopyPage(): React.ReactElement {
  const { metadata } = useDoc();
  const url = markdownUrl(metadata.permalink);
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
      await copyMarkdown(url);
      setState("copied");
    } catch {
      setState("failed");
    }
  };

  const Icon = ICONS[state];

  return (
    <div className={styles.bar}>
      <button
        type="button"
        className={styles.copy}
        title="Copy this page as Markdown to paste into your AI agent"
        onClick={() => void copy()}>
        <Icon size={16} strokeWidth={2} aria-hidden="true" />
        <span className={styles.labels} aria-live="polite">
          {STATES.map((labelState) => (
            <span
              key={labelState}
              className={labelState === state ? undefined : styles.hiddenLabel}>
              {LABELS[labelState]}
            </span>
          ))}
        </span>
      </button>
      <a
        className={styles.open}
        href={url}
        target="_blank"
        rel="noopener"
        title="Open as Markdown"
        aria-label="Open as Markdown">
        <FileText size={16} strokeWidth={2} aria-hidden="true" />
      </a>
    </div>
  );
}
