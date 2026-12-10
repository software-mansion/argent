import React from "react";
import { usePluginData } from "@docusaurus/useGlobalData";
import { ArrowUpRight, ThumbsUp } from "lucide-react";

import styles from "./styles.module.css";

type Votes = Record<string, number>;

type VoteData = {
  url: string;
  votes: Votes;
};

type Framework = {
  name: string;
  href: string;
  description: React.ReactNode;
};

type GitHubIssue = {
  number: number;
  reactions: Record<string, number>;
};

type ElementWithChildren = React.ReactElement<{ children?: React.ReactNode; href?: string }>;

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

function elementsIn(node: React.ReactNode): ElementWithChildren[] {
  return React.Children.toArray(node).filter(React.isValidElement) as ElementWithChildren[];
}

function asSentenceStart(node: React.ReactNode, index: number): React.ReactNode {
  if (index !== 0 || typeof node !== "string") {
    return node;
  }
  const text = node.replace(/^:\s*/, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function frameworkFrom(item: ElementWithChildren): Framework | undefined {
  const [link, ...rest] = React.Children.toArray(item.props.children);
  if (!React.isValidElement<{ children?: React.ReactNode; href?: string }>(link)) {
    return undefined;
  }
  return {
    name: textOf(link.props.children),
    href: link.props.href ?? "",
    description: rest.map(asSentenceStart),
  };
}

function frameworksIn(children: React.ReactNode): Framework[] {
  const list = elementsIn(children)[0];
  if (!list) {
    return [];
  }
  return elementsIn(list.props.children)
    .map(frameworkFrom)
    .filter((framework) => framework !== undefined);
}

function issueNumber(href: string): string {
  return href.split("/").pop() ?? "";
}

async function fetchVotes(url: string, signal: AbortSignal): Promise<Votes> {
  const response = await fetch(url, { signal, headers: { Accept: "application/vnd.github+json" } });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status}`);
  }
  const issues = (await response.json()) as GitHubIssue[];
  return Object.fromEntries(issues.map((issue) => [issue.number, issue.reactions["+1"]]));
}

function useVotes(): Votes {
  const { url, votes: bakedVotes } = usePluginData("argent/integration-votes") as VoteData;
  const [votes, setVotes] = React.useState(bakedVotes);

  React.useEffect(() => {
    const controller = new AbortController();
    fetchVotes(url, controller.signal)
      .then((liveVotes) => setVotes((current) => ({ ...current, ...liveVotes })))
      .catch(() => undefined);
    return () => controller.abort();
  }, [url]);

  return votes;
}

function voteLabel(count: number): string {
  return count === 1 ? "1 vote" : `${count} votes`;
}

function VoteCount({ count }: { count: number | undefined }): React.ReactElement | null {
  if (count === undefined) {
    return null;
  }
  return (
    <span className={styles.count} title={voteLabel(count)}>
      <ThumbsUp size={14} strokeWidth={2} aria-hidden="true" />
      <span className={styles.visuallyHidden}>{voteLabel(count)}</span>
      <span aria-hidden="true">{count}</span>
    </span>
  );
}

function FrameworkRow({ framework, count }: { framework: Framework; count: number | undefined }) {
  return (
    <li className={styles.row}>
      <span className={styles.text}>
        <span className={styles.name}>{framework.name}</span>
        <span className={styles.description}>{framework.description}</span>
      </span>
      <span className={styles.actions}>
        <VoteCount count={count} />
        <a
          className={styles.vote}
          href={framework.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`I want ${framework.name}: vote on GitHub (opens in a new tab)`}>
          I want this
          <ArrowUpRight size={14} strokeWidth={2.25} aria-hidden="true" />
        </a>
      </span>
    </li>
  );
}

/*
 * Wraps a Markdown list of `[Name](issue URL): description` items, so llms-full.txt keeps
 * the frameworks and their issues as plain text.
 */
export default function IntegrationVotes({
  children,
}: {
  children: React.ReactNode;
}): React.ReactElement {
  const votes = useVotes();

  return (
    <ul className={styles.list}>
      {frameworksIn(children).map((framework) => (
        <FrameworkRow
          key={framework.href}
          framework={framework}
          count={votes[issueNumber(framework.href)]}
        />
      ))}
    </ul>
  );
}
